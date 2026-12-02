// Stops a running auto-reply watcher:  node auto-reply-stop.mjs <key>
import { readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const key = process.argv[2];
if (!key) { console.error('Usage: node auto-reply-stop.mjs <key>'); process.exit(1); }
const pidFile = path.join(ROOT, 'auto-reply', `${key}.pid`);
if (!existsSync(pidFile)) { console.log(`No watcher for "${key}" is running.`); process.exit(0); }
const pid = Number(readFileSync(pidFile, 'utf8'));
try { process.kill(pid); console.log(`Stopped the "${key}" watcher (pid ${pid}).`); } catch { console.log(`It was not running.`); }
rmSync(pidFile, { force: true });
