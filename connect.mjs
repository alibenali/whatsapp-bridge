// Opens a WhatsApp connection with the login saved in ./auth (created by login.mjs).
// Nothing here reads or stores chats: only the login keys are kept, in ./auth.
import makeWASocket, { DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, Browsers } from 'baileys';
import pino from 'pino';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const AUTH_DIR = path.join(ROOT, 'auth');

// Logs go to stderr (daemon.log when run as the daemon)
const logger = pino({ level: 'warn' }, pino.destination(2));

/**
 * Resolves with an open socket. Reconnects by itself when WhatsApp asks for a restart
 * (it does once right after the QR is scanned). Rejects when the login was removed.
 */
export function connect ({ onQr, onStatus, pairingPhone, onSocket } = {}) {
  return new Promise((resolve, reject) => {
    const start = async () => {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
      const sock = makeWASocket({
        auth: state,
        version,
        logger,
        // Shows as "Chrome (Windows)" in WhatsApp > Linked devices
        browser: Browsers.windows('Chrome'),
        // No full history and no "online" status. The small initial sync WhatsApp needs for a
        // stable session stays on; nothing from it is saved (only login keys go to ./auth).
        syncFullHistory: false,
        markOnlineOnConnect: false
      });
      sock.ev.on('creds.update', saveCreds);
      // Lets the caller listen to events from the very start (also after a reconnect)
      if (onSocket) onSocket(sock);

      // Link with a code instead of the QR: WhatsApp > Linked devices > Link with phone number
      let codeAsked = false;
      sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (onStatus) {
          const code = lastDisconnect?.error?.output?.statusCode;
          if (connection) onStatus(`connection: ${connection}${code ? ` (code ${code})` : ''}`);
        }
        if (qr && pairingPhone && !state.creds.registered && !codeAsked) {
          codeAsked = true;
          try {
            const pairCode = await sock.requestPairingCode(pairingPhone.replace(/\D/g, ''));
            onStatus?.(`PAIRING CODE: ${pairCode}`);
          } catch (error) {
            onStatus?.(`Could not get a pairing code: ${error?.message}`);
          }
          return;
        }
        if (qr && pairingPhone) return;
        if (qr) {
          if (onQr) onQr(qr);
          else {
            sock.end(undefined);
            reject(new Error('Not linked to WhatsApp yet. Run "npm run login" in the whatsapp-bridge folder first.'));
          }
        }
        if (connection === 'open') resolve(sock);
        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode;
          if (code === DisconnectReason.loggedOut) {
            reject(new Error('WhatsApp login was removed. Delete the auth folder and run "npm run login" again.'));
          } else {
            // 440 = another program took over this login: wait before taking it back, so two
            // copies don't knock each other off in a tight loop
            const wait = code === DisconnectReason.connectionReplaced ? 30000 : 1000;
            setTimeout(() => start().catch(reject), wait);
          }
        }
      });
    };
    start().catch(reject);
  });
}
