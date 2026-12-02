// "push" from your self-chat: pushes the backend repo's dev branch (auto-deploys dev-api), waits until the
// server runs the pushed commit, then sends the contact the replies the task bot queued for that work.
// Used by self-agent.mjs; no Claude involved, so nothing can block or change it.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
/** Machine-specific settings (paths, deploy server): config.local.json, not committed. See config.example.json. */
const LOCAL = (() => { try { return JSON.parse(readFileSync(path.join(ROOT, 'config.local.json'), 'utf8')); } catch { return {}; } })();
export const REPO = process.env.PUSH_REPO ?? LOCAL.pushRepo ?? process.cwd();
export const PENDING_FILE = path.join(ROOT, 'store', 'hussein-pending.json');
const PLINK = process.env.PLINK ?? 'C:\\Program Files\\PuTTY\\plink.exe';
const DROPLET = process.env.DEPLOY_HOST ?? LOCAL.deployHost;
const DEPLOY_DIR = process.env.DEPLOY_DIR ?? LOCAL.deployDir;
const PM2_APP = process.env.DEPLOY_PM2_APP ?? LOCAL.deployPm2App;
const DEPLOY_WAIT_MS = 15 * 60_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, timeout: 120_000, ...opts }, (error, stdout, stderr) =>
    resolve({ ok: !error, out: `${stdout}${stderr}`.trim() }));
});
const git = (...args) => run('git', ['-C', REPO, ...args]);

export function pending () {
  try { return JSON.parse(readFileSync(PENDING_FILE, 'utf8')); } catch { return []; }
}
export function addPending (item) {
  const list = pending();
  list.push({ created: new Date().toISOString(), ...item });
  writeFileSync(PENDING_FILE, JSON.stringify(list, null, 2));
}
const savePending = (list) => writeFileSync(PENDING_FILE, JSON.stringify(list, null, 2));

/** Is the deploy server running `sha`? */
async function deployed (sha) {
  const r = await run(PLINK, ['-batch', '-agent', '-ssh', DROPLET,
    `git -C ${DEPLOY_DIR} rev-parse HEAD; pm2 describe ${PM2_APP} | grep -m1 status`], { timeout: 30_000 });
  if (!r.ok) return { known: false, out: r.out };
  return { known: true, ok: r.out.includes(sha) && /online/.test(r.out), out: r.out };
}

/**
 * @param {(text: string) => Promise<void>} report  message to your self-chat
 * @param {(contact: string, text: string) => Promise<{ok: boolean, text: string}>} send  WhatsApp send
 */
export async function pushAndDeliver (report, send) {
  await git('fetch', 'origin', 'dev');
  const branch = (await git('rev-parse', '--abbrev-ref', 'HEAD')).out;
  if (branch !== 'dev') { await report(`Not pushed: backend_api is on branch "${branch}", not dev.`); return; }
  const ahead = (await git('log', '--oneline', 'origin/dev..dev')).out;
  const behind = (await git('log', '--oneline', 'dev..origin/dev')).out;
  if (behind) { await report(`Not pushed: origin/dev has commits this PC doesn't have:\n${behind}\nPull first.`); return; }

  const queue = pending();
  if (!ahead && queue.length === 0) { await report('Nothing to push and no queued replies.'); return; }

  if (ahead) {
    const pushed = await git('push', 'origin', 'dev');
    if (!pushed.ok) { await report(`Push failed:\n${pushed.out.slice(-800)}`); return; }
    const sha = (await git('rev-parse', 'HEAD')).out;
    await report(`Pushed to dev:\n${ahead}\nWaiting for dev-api to deploy it…`);

    // Wait for the auto-deploy before telling the contact it is live
    const until = Date.now() + DEPLOY_WAIT_MS;
    let state;
    for (;;) {
      await sleep(30_000);
      state = await deployed(sha);
      if (!state.known || state.ok || Date.now() > until) break;
    }
    if (!state.known) {
      await report(`Can't check the droplet (${state.out.slice(0, 200) || 'plink failed'}); load the key in Pageant. ` +
        `Queued replies are kept; send "push" again once it's deployed to send them.`);
      return;
    }
    if (!state.ok) {
      await report(`dev-api is not running ${sha.slice(0, 7)} after 15 min (deploy failed?). Queued replies are kept.`);
      return;
    }
    await report(`Live on dev-api (${sha.slice(0, 7)}).`);
  }

  // Send the queued replies, oldest first, English then Arabic
  let left = [...queue];
  let sentCount = 0;
  for (const item of queue) {
    for (const text of [item.en, item.ar].filter(Boolean)) {
      // Each reply goes back to the chat its task came from (older items: the default contact's chat)
      const r = await send(item.to || 'flutter-dev', text);
      if (!r.ok) {
        savePending(left);
        await report(`Sending to ${item.to || 'flutter-dev'} failed (${r.text.slice(0, 200)}); ${left.length} reply set(s) kept for the next "push".`);
        return;
      }
    }
    sentCount++;
    left = left.slice(1);
    savePending(left);
  }
  if (sentCount) await report(`Sent ${sentCount} queued update(s): ${queue.map((q) => q.title || 'update').join(', ')}.`);
}
