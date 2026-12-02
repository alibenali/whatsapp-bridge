# WhatsApp Bridge for Claude Code

An MCP server that lets [Claude Code](https://claude.com/claude-code) read and send WhatsApp messages **from your own account**. It links to WhatsApp as a linked device, like WhatsApp Web, using [Baileys](https://github.com/WhiskeySockets/Baileys). It also ships a few optional bots that hand WhatsApp messages to Claude Code agents.

- **MCP tools:** list recent chats, read a chat or group, send text, send files (PDFs, images, documents), look up contacts.
- **Allowlist:** Claude can only message the contacts and groups in `allowlist.json`.
- **One shared connection:** a single background daemon holds the WhatsApp session, so several Claude sessions can use it at the same time without logging each other out.
- **Optional bots:** an auto-reply bot for a contact, a task bot that runs coding tasks posted in a chat, and a "message yourself" command channel to a Claude agent on your PC.

> ⚠️ This uses an unofficial WhatsApp Web client. Automated messaging can break WhatsApp's terms of service and may get a number banned. Use it on your own account, keep the volume low, and only message people who expect it.

## How it works

```
Claude Code ──stdio──▶ server.mjs (proxy) ──HTTP, 127.0.0.1:47615──▶ daemon.mjs ──▶ WhatsApp
                                                                         │
                                         store/ (messages, contacts, groups, media)
                                                                         │
             auto-reply.mjs / task-agent.mjs / self-agent.mjs ◀──────────┘  (watch messages, run `claude -p`)
```

- `server.mjs` is the MCP server Claude Code starts. It is a small proxy: it starts `daemon.mjs` when it isn't running, then forwards tool calls to it.
- `daemon.mjs` keeps the WhatsApp connection open and serves MCP over HTTP on `127.0.0.1:47615`. Requests need the secret in `daemon-token`, which is created on first run. It logs to `daemon.log`.
- Messages are saved in `store/messages.json` (the last 300 per chat), so they survive restarts. Delete the file to clear them.

## Requirements

- Node.js 20 or newer
- Claude Code (the `claude` CLI)
- A WhatsApp account on a phone, to link the device

## Setup

1. **Install the dependencies:**
   ```bash
   npm install
   ```

2. **Link your WhatsApp** (once). The session is saved in `auth/`.
   - With a QR code: run `npm run login`, then on your phone open WhatsApp › Settings › Linked devices › Link a device.
   - With a pairing code: run `npm run login -- +<your number>`, choose "Link with phone number instead" on your phone, and type the 8-character code it prints.

   "Linked as …" means it worked. If the bridge is ever unlinked, it saves a fresh QR code as `link-qr.png`.

3. **Create your allowlist.** Copy `allowlist.example.json` to `allowlist.json` and add the contacts and groups Claude may message:
   ```json
   {
     "contacts": {
       "alice":  { "name": "Alice", "phone": "+15551234567" },
       "family": { "name": "Family", "group": "Family" }
     }
   }
   ```
   `npm run allowlist:all` adds every saved contact the bridge has seen. The previous list is kept in `allowlist.backup.json`.

4. **Register the MCP server with Claude Code:**
   ```bash
   claude mcp add whatsapp -- node /path/to/whatsapp-bridge/server.mjs
   ```

## MCP tools

| Tool | What it does |
| --- | --- |
| `whatsapp_recent_chats` | Lists recent chats and groups. |
| `whatsapp_read_chat` | Reads the latest messages of a chat or group, by name. |
| `whatsapp_contacts` | Lists the allowlisted contacts. |
| `whatsapp_send` | Sends a text to an allowlisted contact or group. For groups, `mentionAll` tags every member. `dryRun` shows the final text and who would be tagged, without sending. |
| `whatsapp_send_file` | Sends a file (PDF, image, document) with an optional caption. |

Claude Code asks for your permission before each send, unless you allow the tool.

## Optional bots

Each bot is a long-running Node script that watches `store/messages.json` and runs `claude -p` when a message arrives. Their prompts, workspaces, state and logs live in `auto-reply/`, which is gitignored.

### Auto-reply bot: `auto-reply.mjs`

```bash
node auto-reply.mjs <allowlist key> [--dry-run]
```

When that contact messages you, Claude does what they ask and replies from your account.

- **Sandboxed:** Claude can only read and write in `auto-reply/<key>-workspace`, and can search and read the web. It has no shell, no MCP servers and none of your own settings.
- **Files:** anything Claude saves in `outbox/` is sent to the contact (`.html` is printed to PDF with Chrome first). Photos and documents the contact sends are copied to `inbox/`.
- **Behaviour:** edit `auto-reply/<key>.md` to change how it answers. A default is written on the first run.
- **Limits:** it waits 10 s after the last message and runs at most 30 tasks an hour, 10 minutes each. You can tune this with `AUTO_REPLY_QUIET_SECONDS`, `AUTO_REPLY_MAX_PER_HOUR`, `AUTO_REPLY_CONTEXT`, `AUTO_REPLY_MODEL` and `AUTO_REPLY_TIMEOUT_MINUTES`.

### Task bot: `task-agent.mjs`

```bash
node task-agent.mjs <allowlist key> [--dry-run] [--since=<ISO time>]
```

This bot watches a contact or group for long task messages, such as the ones another developer's coding agent writes. It runs a full Claude Code agent for each task in a project folder, using your settings, skills and MCP servers in `auto` permission mode.

- The agent commits but never pushes.
- Its replies are queued until you send *push* in your self-chat (see below).
- Settings go in `auto-reply/<key>.task.json` (`workDir`, `minChars`, `minLatinShare`, `quietSeconds`, `timeoutMinutes`, `maxTasksPerDay`, `model`). Instructions go in `auto-reply/<key>.task.md`.

### Self-chat command channel: `self-agent.mjs`

```bash
node self-agent.mjs
```

This turns your WhatsApp "Message yourself" chat into a line to a Claude Code agent on your PC. Type a task there, and Claude does it and replies in the same chat.

- `/new` starts a fresh conversation. `/status` says whether the agent is busy.
- Photos and files you send are saved for the agent to read.
- Messages the bridge itself sends are marked `bot: true`, so the agent never answers its own replies.
- You can configure it with `SELF_AGENT_DIR`, `SELF_AGENT_MODEL`, `SELF_AGENT_PERMISSION_MODE` and `SELF_AGENT_TIMEOUT_MINUTES`.

Sending *push* in the self-chat runs `push-dev.mjs`, with no Claude involved. It pushes the backend repo's `dev` branch, waits until the deploy server runs that commit, then sends the queued task replies. The deploy settings are in `config.local.json`; copy `config.example.json` to create it.

### Card queue: `card-queue.mjs`

This runs a list of Trello cards (`auto-reply/card-queue/jobs.json`) one after another with `claude -p`. After each card, it sends a short report to your self-chat.

### Stopping bots

```bash
npm run auto-reply:stop -- <key>          # auto-reply bot
npm run auto-reply:stop -- <key>.task     # task bot
npm run auto-reply:stop -- self           # self-chat agent
```

On Windows, a `.vbs` launcher in the Startup folder (`shell:startup`) can start the bots at login with no window.

## Commands

| Command | What it does |
| --- | --- |
| `npm run login` | Links your WhatsApp account. |
| `npm run daemon` | Runs the daemon in the foreground. |
| `npm run stop` | Stops the daemon. The next tool call starts it again. |
| `npm run allowlist:all` | Adds all saved contacts to the allowlist. |
| `npm run auto-reply -- <key>` | Starts an auto-reply bot. |
| `npm run auto-reply:stop -- <key>` | Stops a bot. |

## Privacy

These files hold your account and personal data. They are gitignored, so never commit or share them:

- `auth/`: your WhatsApp session keys. Anyone with these files can use your account.
- `store/`: saved messages, contacts, group names and media.
- `allowlist.json`: your contacts' phone numbers.
- `auto-reply/`: bot prompts, workspaces and logs.
- `daemon-token`, `daemon.log` and `config.local.json`.

## Unlinking

1. Remove the server from Claude Code: `claude mcp remove whatsapp`.
2. On your phone, open WhatsApp › Settings › Linked devices, tap the bridge's entry, then **Log out**.
3. Delete `auth/`, and `store/` if you want to remove the saved messages too.

## License

ISC
