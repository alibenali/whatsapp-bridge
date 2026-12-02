// Stops the shared WhatsApp bridge daemon (the next Claude tool call starts it again).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PID_FILE = path.join(ROOT, 'daemon.pid');

if (!existsSync(PID_FILE)) {
  console.log('The bridge daemon is not running (no daemon.pid).');
} else {
  const pid = Number(readFileSync(PID_FILE, 'utf8'));
  try {
    process.kill(pid);
    console.log(`Stopped the bridge daemon (pid ${pid}).`);
  } catch {
    console.log(`No process ${pid}; it had already stopped.`);
  }
  rmSync(PID_FILE, { force: true });
  rmSync(path.join(ROOT, 'daemon-token'), { force: true });
}
