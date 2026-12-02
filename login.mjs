// Run once in a terminal:
//   npm run login                      -> shows a QR code to scan
//   npm run login -- +9665XXXXXXXX     -> shows an 8-character code instead
// In WhatsApp: Settings > Linked devices > Link a device (QR),
// or "Link with phone number instead" (code). It shows as "Chrome (Windows)".
import qrcode from 'qrcode-terminal';
import { connect } from './connect.mjs';

const pairingPhone = process.argv[2];
const status = (text) => console.log(`[${new Date().toLocaleTimeString()}] ${text}`);

status(pairingPhone ? `Asking WhatsApp for a pairing code for ${pairingPhone}...` : 'Waiting for the QR code...');
const sock = await connect({
  pairingPhone,
  onStatus: status,
  onQr: (qr) => {
    console.log('\nScan this in WhatsApp > Settings > Linked devices > Link a device (it refreshes every ~20s):\n');
    qrcode.generate(qr, { small: true });
  }
}).catch((error) => {
  status(`Login failed: ${error.message}`);
  process.exit(1);
});
status(`Linked as ${sock.user?.id?.split(':')[0] ?? 'your account'}. You can close this window.`);
// Give WhatsApp a moment to save the login, then exit
setTimeout(() => { sock.end(undefined); process.exit(0); }, 5000);
