// Runs the Trello cards in auto-reply/card-queue/jobs.json one after another with `claude -p`
// (instructions: auto-reply/card-queue/brief.md), in the backend_api checkout. After each card a
// short report goes to the owner's self-chat. Progress is kept in card-queue/state.json, so a
// restart skips finished cards. Stop: delete card-queue/run.pid's process, or `npm run auto-reply:stop -- card-queue`.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(ROOT, 'auto-reply', 'card-queue');
const BRIEF = path.join(DIR, 'brief.md');
const JOBS = path.join(DIR, 'jobs.json');
const STATE = path.join(DIR, 'state.json');
const LOCAL = (() => { try { return JSON.parse(readFileSync(path.join(ROOT, 'config.local.json'), 'utf8')); } catch { return {}; } })();
const WORK_DIR = process.env.CARD_QUEUE_DIR ?? LOCAL.cardQueueDir ?? process.cwd();
const TIMEOUT_MS = 90 * 60_000;
const PORT = Number(process.env.WHATSAPP_BRIDGE_PORT) || 47615;
const CLAUDE = existsSync(path.join(os.homedir(), '.local', 'bin', 'claude.exe'))
  ? path.join(os.homedir(), '.local', 'bin', 'claude.exe') : 'claude';

const log = (...a) => console.log(`[${new Date().toLocaleString('sv-SE')}]`, ...a);
writeFileSync(path.join(ROOT, 'auto-reply', 'card-queue.pid'), String(process.pid));

const allow = JSON.parse(readFileSync(path.join(ROOT, 'allowlist.json'), 'utf8')).contacts;
// The owner's own allowlist entry (matched against the linked account's number)
const myDigits = String(JSON.parse(readFileSync(path.join(ROOT, 'auth', 'creds.json'), 'utf8')).me?.id ?? '').split(/[:@]/)[0];
const SELF_KEY = Object.entries(allow).find(([, c]) => String(c.phone ?? '').replace(/\D/g, '') === myDigits)?.[0] ?? 'self';
if (!allow[SELF_KEY]) log(`warning: ${SELF_KEY} not in allowlist, reports only logged`);

let client = null;
async function report (text) {
  try {
    if (!client) {
      const token = readFileSync(path.join(ROOT, 'daemon-token'), 'utf8').trim();
      client = new Client({ name: 'whatsapp-card-queue', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } }
      }));
    }
    await client.callTool({ name: 'whatsapp_send', arguments: { contact: SELF_KEY, text: ('🤖 ' + text).slice(0, 3900) } });
  } catch (error) { client = null; log(`report failed: ${error.message}`); }
  log(`Report: ${text}`);
}

function runClaude (prompt) {
  return new Promise((resolve) => {
    const child = spawn(CLAUDE, ['-p', '--permission-mode', 'auto', '--append-system-prompt-file', BRIEF, '--output-format', 'json'],
      { cwd: WORK_DIR, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      let r; try { r = JSON.parse(out.trim().split('\n').at(-1)); } catch {}
      resolve(r ?? { is_error: true, result: `claude exited with ${code}: ${(err.trim() || out.trim()).slice(0, 400)}` });
    });
    child.stdin.end(prompt, 'utf8');
  });
}

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { done: {} };
const jobs = JSON.parse(readFileSync(JOBS, 'utf8'));
for (const job of jobs) {
  if (state.done[job.id]) continue;
  const started = Date.now();
  log(`Card ${job.id}: start`);
  const r = await runClaude(`Card job "${job.id}" from the owner's queue. Now: ${new Date().toISOString()}.\n\n<task>\n${job.task}\n</task>\n\nDo it now as your instructions describe, then end with the short report for Ali.`);
  const minutes = Math.round((Date.now() - started) / 60000);
  if (/hit your .*limit/i.test(String(r.result ?? ''))) {
    await report(`Card queue paused at card ${job.id}: usage limit reached (${String(r.result).trim().slice(0, 200)}). Send "resume the card queue" after it resets.`);
    process.exit(0);
  }
  state.done[job.id] = { at: new Date().toISOString(), ok: !r.is_error, minutes };
  writeFileSync(STATE, JSON.stringify(state, null, 2));
  await report(`${r.is_error ? 'Problem on' : 'Done:'} card ${job.id} (${minutes} min)\n\n${String(r.result ?? '').slice(0, 3500)}`);
}
await report('Card queue finished: all cards in the list were run.');
process.exit(0);
