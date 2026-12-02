// Message store for the bridge: the text of recent messages per chat, so Claude can read
// chats and groups. Saved to store/messages.json (private, git-ignored) so it survives
// restarts; at most MAX_PER_CHAT messages are kept per chat.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './connect.mjs';

const STORE_DIR = path.join(ROOT, 'store');
const STORE_FILE = path.join(STORE_DIR, 'messages.json');
const MAX_PER_CHAT = 300;

/** chat id → Map(message id → { id, fromMe, participant, pushName, ts, text }) */
const store = new Map();

function load () {
  if (!existsSync(STORE_FILE)) return;
  try {
    const data = JSON.parse(readFileSync(STORE_FILE, 'utf8'));
    for (const [jid, list] of Object.entries(data)) {
      store.set(jid, new Map(list.map((m) => [m.id, m])));
    }
  } catch {
    // A broken file starts an empty store
  }
}
load();

let saveTimer = null;
function scheduleSave () {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      mkdirSync(STORE_DIR, { recursive: true });
      const data = Object.fromEntries([...store.entries()].map(([jid, map]) => [jid, [...map.values()]]));
      const tmp = STORE_FILE + '.tmp';
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, STORE_FILE);
    } catch {
      // Kept in memory; saved on the next change
    }
  }, 2000);
}

const toSeconds = (value) => Number(value?.toNumber?.() ?? value ?? 0) || 0;

/** Unwraps the containers WhatsApp puts around the real content. */
function unwrap (message) {
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ??
      m.viewOnceMessage?.message ??
      m.viewOnceMessageV2?.message ??
      m.viewOnceMessageV2Extension?.message ??
      m.documentWithCaptionMessage?.message ??
      m.editedMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

/** Readable text for a message, or undefined for things that are not messages (receipts, keys...). */
export function textOf (message) {
  const m = unwrap(message);
  if (!m) return undefined;
  const withCaption = (label, caption) => (caption ? `[${label}] ${caption}` : `[${label}]`);
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return withCaption('image', m.imageMessage.caption);
  if (m.videoMessage) return withCaption(m.videoMessage.gifPlayback ? 'gif' : 'video', m.videoMessage.caption);
  if (m.documentMessage) {
    const doc = m.documentMessage;
    return withCaption(`document: ${doc.fileName ?? doc.title ?? 'file'}`, doc.caption);
  }
  if (m.audioMessage) return m.audioMessage.ptt ? '[voice message]' : '[audio]';
  if (m.stickerMessage) return '[sticker]';
  if (m.locationMessage) {
    const l = m.locationMessage;
    return `[location] ${[l.name, l.address].filter(Boolean).join(', ')} (${l.degreesLatitude}, ${l.degreesLongitude})`.trim();
  }
  if (m.liveLocationMessage) return '[live location]';
  if (m.contactMessage) return `[contact] ${m.contactMessage.displayName ?? ''}`.trim();
  if (m.contactsArrayMessage) return `[contacts] ${m.contactsArrayMessage.displayName ?? ''}`.trim();
  const poll = m.pollCreationMessage ?? m.pollCreationMessageV2 ?? m.pollCreationMessageV3;
  if (poll) return `[poll] ${poll.name}: ${(poll.options ?? []).map((o) => o.optionName).join(' / ')}`;
  if (m.eventMessage) {
    const e = m.eventMessage;
    const when = e.startTime ? new Date(toSeconds(e.startTime) * 1000).toISOString() : '';
    return `[event] ${e.name ?? ''} ${when} ${e.description ?? ''}`.trim();
  }
  if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText;
  if (m.listResponseMessage?.title) return m.listResponseMessage.title;
  if (m.templateButtonReplyMessage?.selectedDisplayText) return m.templateButtonReplyMessage.selectedDisplayText;
  return undefined;
}

/** Adds (or updates) a message from history sync or a live update. */
export function noteMessage (msg) {
  const key = msg?.key;
  const jid = key?.remoteJid;
  if (!jid || !key.id || jid === 'status@broadcast' || jid.endsWith('@broadcast')) return;
  const m = msg.message;

  // An edit replaces the text of the original message
  const edit = m?.protocolMessage?.editedMessage ?? m?.editedMessage?.message?.protocolMessage?.editedMessage;
  const editedId = m?.protocolMessage?.key?.id ?? m?.editedMessage?.message?.protocolMessage?.key?.id;
  if (edit && editedId) {
    const original = store.get(jid)?.get(editedId);
    const text = textOf(edit);
    if (original && text) { original.text = text; original.edited = true; scheduleSave(); }
    return;
  }
  // A deleted ("revoked") message
  if (m?.protocolMessage?.type === 0 && m.protocolMessage.key?.id) {
    const original = store.get(jid)?.get(m.protocolMessage.key.id);
    if (original) { original.text = '[deleted]'; scheduleSave(); }
    return;
  }

  const text = textOf(m);
  if (!text) return;
  let map = store.get(jid);
  if (!map) { map = new Map(); store.set(jid, map); }
  const previous = map.get(key.id);
  map.set(key.id, {
    id: key.id,
    fromMe: Boolean(key.fromMe),
    participant: key.participant || msg.participant || undefined,
    pushName: msg.pushName || previous?.pushName || undefined,
    ts: toSeconds(msg.messageTimestamp) || previous?.ts || 0,
    text,
    ...(previous?.media ? { media: previous.media } : {}),
    ...(previous?.bot || sentByBridge.has(key.id) ? { bot: true } : {})
  });
  if (map.size > MAX_PER_CHAT) {
    const sorted = [...map.values()].sort((a, b) => a.ts - b.ts);
    for (const old of sorted.slice(0, map.size - MAX_PER_CHAT)) map.delete(old.id);
  }
  scheduleSave();
}

/**
 * Ids of messages this bridge sent (bots, Claude sessions). They are stored with `bot: true`, so the
 * self-chat agent can tell its own replies from the commands you type. The send can be stored just
 * before or just after its id is known, so both orders are handled.
 */
const sentByBridge = new Set();
export function markSentByBridge (id) {
  if (!id) return;
  sentByBridge.add(id);
  if (sentByBridge.size > 2000) sentByBridge.delete(sentByBridge.values().next().value);
  for (const map of store.values()) {
    const m = map.get(id);
    if (m && !m.bot) { m.bot = true; scheduleSave(); }
  }
}

/** Records where a message's downloaded media file was saved. */
export function setMedia (jid, id, file) {
  const m = store.get(jid)?.get(id);
  if (!m) return;
  m.media = file;
  scheduleSave();
}

/** Messages of a chat, oldest first. */
export function messagesOf (jid) {
  return [...(store.get(jid)?.values() ?? [])].sort((a, b) => a.ts - b.ts);
}

export function storedChatIds () {
  return [...store.keys()];
}
