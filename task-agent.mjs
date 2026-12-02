// Task bot: watches one contact's WhatsApp chat, or one group, for long task messages (e.g. what the Flutter
// developer's coding agent writes) and has a full Claude Code agent do each task in a project folder,
// with your own settings, skills, memory and MCP servers (Trello, WhatsApp), in "auto" permission mode.
// The agent commits (never pushes) and ticks Trello; its replies to the contact are queued in
// store/hussein-pending.json and sent after you write "push" in your self-chat (push-dev.mjs).
// A short report goes to your self-chat.
//
//   node task-agent.mjs dev-team               → run it on a group (normally started at login by auto-reply/start-bots.vbs)
//   node task-agent.mjs flutter-dev            → or on a one-to-one contact
//   node task-agent.mjs flutter-dev --dry-run  → print the tasks it would start, run nothing
//
// Settings: auto-reply/<key>.task.json (read on every check), instructions: auto-reply/<key>.task.md.
// Short messages, voice notes and photos are ignored (no Claude run), but shown to the agent as context
// when a real task runs. In a group, your own messages count as tasks too (setting includeOwnMessages).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, watch, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addPending } from './push-dev.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const KEY = args.find((a) => !a.startsWith('--')) ?? 'flutter-dev';
const DRY_RUN = args.includes('--dry-run');

const TIME_ZONE = process.env.WHATSAPP_TZ || 'Asia/Riyadh';
const CLAUDE = process.env.CLAUDE_BIN ??
  (existsSync(path.join(os.homedir(), '.local', 'bin', 'claude.exe'))
    ? path.join(os.homedir(), '.local', 'bin', 'claude.exe')
    : 'claude');
const PORT = Number(process.env.WHATSAPP_BRIDGE_PORT) || 47615;
const STORE_DIR = path.join(ROOT, 'store');
const STORE_FILE = path.join(STORE_DIR, 'messages.json');
const STATE_FILE = path.join(STORE_DIR, `task-agent-${KEY}.json`);
const BOT_DIR = path.join(ROOT, 'auto-reply');
const SETTINGS_FILE = path.join(BOT_DIR, `${KEY}.task.json`);
const PROMPT_FILE = path.join(BOT_DIR, `${KEY}.task.md`);
/** Stop it with: npm run auto-reply:stop -- <key>.task */
const PID_FILE = path.join(BOT_DIR, `${KEY}.task.pid`);

const DEFAULTS = {
  workDir: process.cwd(),
  /** A message counts as a task when it has at least this many characters... */
  minChars: 300,
  /** ...and at least this share of its letters are Latin (his coding agent writes English). */
  minLatinShare: 0.6,
  /** Wait this long after his last message, so a burst of messages is seen together. */
  quietSeconds: 60,
  timeoutMinutes: 60,
  contextMessages: 40,
  maxTasksPerDay: 15,
  model: null
};
const settings = () => {
  try { return { ...DEFAULTS, ...JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) }; } catch { return { ...DEFAULTS }; }
};

const log = (...a) => console.log(`[${new Date().toLocaleString('sv-SE', { timeZone: TIME_ZONE })}]`, ...a);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const formatTime = (ts) => new Date(ts * 1000).toLocaleString('sv-SE', { timeZone: TIME_ZONE, hour12: false });
mkdirSync(STORE_DIR, { recursive: true });

// ── One instance per contact ─────────────────────────────────
if (existsSync(PID_FILE)) {
  const pid = Number(readFileSync(PID_FILE, 'utf8'));
  let alive = false;
  try { process.kill(pid, 0); alive = pid !== process.pid; } catch {}
  if (alive) { console.error(`A bot for "${KEY}" already runs (pid ${pid}).`); process.exit(0); }
}
writeFileSync(PID_FILE, String(process.pid));
const cleanUp = () => {
  try { if (readFileSync(PID_FILE, 'utf8') === String(process.pid)) rmSync(PID_FILE); } catch {}
  process.exit(0);
};
process.on('SIGINT', cleanUp);
process.on('SIGTERM', cleanUp);

// ── Who: the contact, and your own self-chat for reports ─────
const allow = JSON.parse(readFileSync(path.join(ROOT, 'allowlist.json'), 'utf8')).contacts ?? {};
const contact = allow[KEY];
if (!contact || (!contact.group && !contact.phone)) { console.error(`"${KEY}" must be a contact or group in allowlist.json.`); process.exit(1); }
const NAME = contact.name ?? KEY;
/** A group: every member except you can post tasks; replies go to the group. */
const IS_GROUP = !!contact.group;
const digits = String(contact.phone ?? '').replace(/\D/g, '');
const creds = JSON.parse(readFileSync(path.join(ROOT, 'auth', 'creds.json'), 'utf8'));
const myDigits = String(creds.me?.id ?? '').split(/[:@]/)[0];
const SELF_KEY = Object.entries(allow).find(([, c]) => String(c.phone ?? '').replace(/\D/g, '') === myDigits)?.[0];

/** WhatsApp files a chat under the phone id or a hidden "LID"; Baileys keeps the link in auth/. */
function groupId () {
  const g = String(contact.group).trim();
  if (g.endsWith('@g.us')) return g;
  // store/groups.json (id → subject) is kept current by the daemon, renames included
  try {
    const groups = JSON.parse(readFileSync(path.join(STORE_DIR, 'groups.json'), 'utf8'));
    return Object.entries(groups).find(([, subject]) => String(subject).trim().toLowerCase() === g.toLowerCase())?.[0] ?? null;
  } catch { return null; }
}
function chatIds () {
  if (IS_GROUP) { const id = groupId(); return id ? [id] : []; }
  const ids = [`${digits}@s.whatsapp.net`];
  try {
    const lid = String(JSON.parse(readFileSync(path.join(ROOT, 'auth', `lid-mapping-${digits}.json`), 'utf8'))).replace(/\D/g, '');
    if (lid) ids.push(`${lid}@lid`);
  } catch {}
  return ids;
}
function conversation () {
  let data;
  try { data = JSON.parse(readFileSync(STORE_FILE, 'utf8')); } catch { return null; }
  const all = chatIds().flatMap((id) => data[id] ?? []);
  return [...new Map(all.map((m) => [m.id, m])).values()].sort((a, b) => a.ts - b.ts);
}

/** Voice notes and other audio: never a task, never sent to Claude (2026-12-02). */
const isVoice = (m) => /^\[(voice message|audio)\]/.test(String(m.text ?? '').trim());
/** Who can post tasks: the contact; in a group every member, and you too (not what the bridge sent). */
const canPostTasks = (m) => !m.bot && (!m.fromMe || (IS_GROUP && settings().includeOwnMessages !== false));

/** A long, mostly-English message from him: a task written by his coding agent. */
function isTask (m, s) {
  if (!canPostTasks(m) || isVoice(m) || !m.text || m.text.length < s.minChars || /^\[[^\]]+\]$/.test(m.text.trim())) return false;
  const latin = (m.text.match(/[A-Za-z]/g) ?? []).length;
  const arabic = (m.text.match(/[\u0600-\u06FF]/g) ?? []).length;
  return latin / Math.max(1, latin + arabic) >= s.minLatinShare;
}

// ── State ────────────────────────────────────────────────────
const state = existsSync(STATE_FILE)
  ? JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  : { lastHandledTs: 0, handledIds: [], skipTs: [], runs: [] };
state.skipTs ??= [];
state.runs ??= [];
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

// ── Daemon client ────────────────────────────────────────────
let client = null;
async function daemon () {
  if (client) return client;
  const tokenFile = path.join(ROOT, 'daemon-token');
  let started = false;
  for (let i = 0; i < 60; i++) {
    const token = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '';
    if (token) {
      const c = new Client({ name: `whatsapp-task-agent-${KEY}`, version: '1.0.0' });
      try {
        await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } }
        }));
        return (client = c);
      } catch {}
    }
    if (!started) {
      started = true;
      const out = openSync(path.join(ROOT, 'daemon.log'), 'a');
      spawn(process.execPath, [path.join(ROOT, 'daemon.mjs')], {
        cwd: ROOT, detached: true, windowsHide: true, stdio: ['ignore', out, out]
      }).unref();
    }
    await sleep(1000);
  }
  throw new Error('The WhatsApp bridge daemon did not start (see daemon.log).');
}
/** A short report to your own self-chat (tagged as a bot message, so the self-chat agent ignores it). */
async function report (text) {
  text = `🤖 ${NAME} bot: ${text}`;
  if (DRY_RUN || !SELF_KEY) { log(`Report: ${text}`); return; }
  for (let i = 0; i < text.length; i += 3900) {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await (await daemon()).callTool({ name: 'whatsapp_send', arguments: { contact: SELF_KEY, text: text.slice(i, i + 3900) } });
        const out = r.content?.map((c) => c.text).join(' ') ?? '';
        if (r.isError && /still connecting/i.test(out) && attempt < 10) { await sleep(5000); continue; }
        if (r.isError) log(`Report failed: ${out}`);
        break;
      } catch (error) {
        client = null;
        if (attempt >= 2) { log(`Report failed: ${error.message}`); break; }
      }
    }
  }
}

// ── Claude ───────────────────────────────────────────────────
function runClaude (prompt, s) {
  const claudeArgs = [
    '-p',
    '--permission-mode', 'auto',
    '--append-system-prompt-file', PROMPT_FILE,
    '--output-format', 'json',
    ...(s.model ? ['--model', s.model] : [])
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE, claudeArgs, { cwd: s.workDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill(), s.timeoutMinutes * 60_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      let result;
      try { result = JSON.parse(out.trim().split('\n').at(-1)); } catch {}
      if (result) resolve(result);
      else reject(new Error(`claude exited with ${code}: ${(err.trim() || out.trim()).slice(0, 500)}`));
    });
    child.stdin.end(prompt, 'utf8');
  });
}

function taskPrompt (task, messages, s) {
  const upTo = messages.filter((m) => m.ts <= task.ts).slice(-s.contextMessages);
  const transcript = upTo
    .map((m) => `[${formatTime(m.ts)}] ${m.fromMe ? (m.bot ? 'Ali (sent by a bot)' : 'Ali (owner)') : (IS_GROUP ? m.pushName || 'member' : NAME)}: ${m.id === task.id ? '<<THE TASK, see below>>' : m.text}`)
    .join('\n');
  const from = task.fromMe
    ? `Ali (the owner) in the WhatsApp group ${NAME}`
    : IS_GROUP ? `${task.pushName || 'a member'} in the WhatsApp group ${NAME}` : `${NAME} on WhatsApp`;
  return `New task from ${from} (allowlist key "${KEY}"), sent ${formatTime(task.ts)}. Now: ${formatTime(Date.now() / 1000)}.\n\n` +
    `<task>\n${task.text}\n</task>\n\n` +
    `Recent chat for context (oldest first; voice notes cannot be heard):\n<chat>\n${transcript}\n</chat>\n\n` +
    'Do this task now as described in your instructions, then end with the short report for the owner.';
}

// ── Main loop ────────────────────────────────────────────────
function pendingTasks (messages, s) {
  const handled = new Set(state.handledIds);
  const skip = new Set(state.skipTs);
  return messages.filter((m) => m.ts > state.lastHandledTs && !handled.has(m.id) && !skip.has(m.ts) && isTask(m, s));
}
function markHandled (m) {
  state.handledIds = [...state.handledIds, m.id].slice(-200);
  saveState();
}

let busy = false;
let again = false;
let timer = null;

async function check () {
  if (busy) { again = true; return; }
  busy = true;
  try {
    if (state.pauseUntil && Date.now() < state.pauseUntil) return; // waiting out a usage limit
    const s = settings();
    const messages = conversation();
    if (!messages) return;
    const tasks = pendingTasks(messages, s);
    if (tasks.length === 0) return;

    // His agent may send several messages in a row: wait until he is quiet
    const newestFromHim = Math.max(...messages.filter((m) => canPostTasks(m) && !isVoice(m)).map((m) => m.ts)) * 1000;
    const wait = newestFromHim + s.quietSeconds * 1000 - Date.now();
    if (wait > 0) { clearTimeout(timer); timer = setTimeout(check, wait + 500); return; }

    const task = tasks[0];
    const dayAgo = Date.now() - 86_400_000;
    state.runs = state.runs.filter((t) => t > dayAgo);
    if (state.runs.length >= s.maxTasksPerDay) {
      log(`Daily limit (${s.maxTasksPerDay}) reached; waiting.`);
      clearTimeout(timer); timer = setTimeout(check, state.runs[0] + 86_400_000 - Date.now() + 1000);
      return;
    }

    log(`Task from ${NAME} (${formatTime(task.ts)}): ${task.text.slice(0, 200).replace(/\s+/g, ' ')}…`);
    if (DRY_RUN) { log('Dry run: not starting it.'); markHandled(task); again = true; return; }

    // Mark first: a task that makes Claude fail is reported, not retried forever
    markHandled(task);
    state.runs.push(Date.now());
    // Kept while the run lasts: if the bot is stopped mid-run, the next start retries it (once)
    const tries = state.inProgress?.id === task.id ? state.inProgress.tries + 1 : 1;
    state.inProgress = { id: task.id, tries };
    saveState();
    const started = Date.now();
    let result;
    try {
      result = await runClaude(taskPrompt(task, messages, s), s);
    } catch (error) {
      log(`Error: ${error.message}`);
      await report(`the task from ${formatTime(task.ts)} failed: ${error.message.slice(0, 500)}`);
      return;
    } finally {
      state.inProgress = null;
      saveState();
    }
    const minutes = Math.round((Date.now() - started) / 60000);
    let text = String(result.result ?? result.subtype ?? '').trim();
    // Out of usage: put the task back and try again later instead of losing it
    if (result.is_error && /hit your .*limit|usage limit|rate limit/i.test(text)) {
      state.handledIds = state.handledIds.filter((id) => id !== task.id);
      state.pauseUntil = Date.now() + 30 * 60_000;
      saveState();
      log(`Usage limit (${text}); retrying this task in 30 min.`);
      await report(`hit the usage limit on the task from ${formatTime(task.ts)}; I'll retry it in 30 min. (${text})`);
      clearTimeout(timer); timer = setTimeout(check, 30 * 60_000 + 1000);
      return;
    }
    // Replies about work that still has to be pushed: queued, sent by "push" in your self-chat
    const block = (tag) => text.match(new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`))?.[1]?.trim();
    const en = block('hussein-en');
    const ar = block('hussein-ar');
    if (en || ar) {
      addPending({ title: block('title') || `task ${formatTime(task.ts)}`, en, ar, taskTs: task.ts, to: KEY });
      text = text.replace(/<(hussein-en|hussein-ar|title)>[\s\S]*?<\/\1>/g, '').trim() +
        `\n\nReplies to ${NAME} are queued: send "push" to deploy and send them.`;
    }
    log(`Done in ${minutes} min${result.is_error ? ' (error)' : ''}: ${text}`);
    await report(`${result.is_error ? 'problem with' : 'done:'} task from ${formatTime(task.ts)} (${minutes} min)\n\n${text.slice(0, 3500)}`);
    again = true; // next task, if any
  } catch (error) {
    log(`Error: ${error.message}`);
  } finally {
    busy = false;
    if (again) { again = false; setImmediate(check); }
  }
}

await daemon();
const sinceArg = args.find((a) => a.startsWith('--since='));
if (!existsSync(STATE_FILE) || sinceArg) {
  // First start: only tasks after --since=<ISO time> (default: now)
  state.lastHandledTs = sinceArg ? Math.floor(new Date(sinceArg.slice(8)).getTime() / 1000) : Math.floor(Date.now() / 1000);
}
if (state.inProgress) {
  // The last run was cut off (bot stopped or PC restarted): do it again, but only once
  if (state.inProgress.tries < 2) {
    state.handledIds = state.handledIds.filter((id) => id !== state.inProgress.id);
    log('The last task was interrupted; retrying it.');
  } else {
    log('The last task was interrupted twice; giving up on it.');
    state.inProgress = null;
  }
}
saveState();
if (IS_GROUP && chatIds().length === 0) log(`Group "${contact.group}" is not in store/groups.json yet; waiting for it.`);
log(`Watching ${NAME} for tasks (${chatIds().length} chat id(s)), working in ${settings().workDir}${DRY_RUN ? ', DRY RUN' : ''}.`);

let debounce = null;
watch(STORE_DIR, (event, file) => {
  if (file && file !== 'messages.json') return;
  clearTimeout(debounce);
  debounce = setTimeout(check, 300);
});
check();
