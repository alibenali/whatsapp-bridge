// Adds every saved WhatsApp contact (store/contacts.json, written by server.mjs) to
// allowlist.json. Existing entries are kept; numbers already in the list are skipped.
// A copy of the previous list is saved as allowlist.backup.json.
// Run: npm run allowlist:all
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONTACTS = path.join(ROOT, 'store', 'contacts.json');
const ALLOWLIST = path.join(ROOT, 'allowlist.json');

if (!existsSync(CONTACTS)) {
  console.error('No store/contacts.json yet. Start Claude Code (the bridge saves contacts after connecting).');
  process.exit(1);
}
const contacts = JSON.parse(readFileSync(CONTACTS, 'utf8'));
const list = existsSync(ALLOWLIST) ? JSON.parse(readFileSync(ALLOWLIST, 'utf8')) : { contacts: {} };
list.contacts ??= {};
if (existsSync(ALLOWLIST)) copyFileSync(ALLOWLIST, path.join(ROOT, 'allowlist.backup.json'));

const digits = (phone) => String(phone ?? '').replace(/\D/g, '');
const have = new Set(Object.values(list.contacts).map((c) => digits(c.phone)).filter(Boolean));

/** Readable key from the name: latin letters/digits, else the name itself (Arabic keys work too). */
function keyFor (name) {
  const latin = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = latin || name.trim().replace(/\s+/g, '-');
  let key = base || 'contact';
  for (let i = 2; list.contacts[key]; i++) key = `${base}-${i}`;
  return key;
}

let added = 0;
for (const [number, name] of Object.entries(contacts).sort((a, b) => a[1].localeCompare(b[1]))) {
  if (have.has(number)) continue;
  list.contacts[keyFor(name)] = { name, phone: '+' + number };
  have.add(number);
  added++;
}
writeFileSync(ALLOWLIST, JSON.stringify(list, null, 2) + '\n');
console.log(`Added ${added} contacts. allowlist.json now has ${Object.keys(list.contacts).length} entries (previous list in allowlist.backup.json).`);
