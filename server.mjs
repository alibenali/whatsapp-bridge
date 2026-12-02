// What Claude Code runs as the MCP server `whatsapp` (stdio). It holds no WhatsApp connection:
// it forwards every tool call to the one shared daemon (daemon.mjs, HTTP on 127.0.0.1), and
// starts that daemon in the background when it is not running. This way any number of Claude
// sessions and scheduled runs share a single WhatsApp connection instead of fighting over it.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, openSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WHATSAPP_BRIDGE_PORT) || 47615;
const URL_ = new URL(`http://127.0.0.1:${PORT}/mcp`);
const TOKEN_FILE = path.join(ROOT, 'daemon-token');
const LOG_FILE = path.join(ROOT, 'daemon.log');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readToken = () => (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, 'utf8').trim() : '');

/** Starts daemon.mjs detached (it outlives this session), logging to daemon.log. */
function startDaemon () {
  const log = openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'daemon.mjs')], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: process.env
  });
  child.unref();
}

let client = null;
/** A connected MCP client for the daemon, starting the daemon if needed. */
async function daemon () {
  if (client) return client;
  let started = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    const token = readToken();
    if (token) {
      const c = new Client({ name: 'whatsapp-proxy', version: '1.0.0' });
      try {
        await c.connect(new StreamableHTTPClientTransport(URL_, {
          requestInit: { headers: { authorization: `Bearer ${token}` } }
        }));
        client = c;
        return client;
      } catch {
        // Not running, or an old token: start it (once) and try again
      }
    }
    if (!started) { startDaemon(); started = true; }
    await sleep(500);
  }
  throw new Error(`The WhatsApp bridge daemon did not start. See ${LOG_FILE}.`);
}

/** Runs fn against the daemon; once more with a fresh connection if the daemon was restarted. */
async function withDaemon (fn) {
  try {
    return await fn(await daemon());
  } catch (error) {
    client = null;
    try {
      return await fn(await daemon());
    } catch (again) {
      return { isError: true, content: [{ type: 'text', text: `WhatsApp bridge: ${again?.message ?? again}` }] };
    }
  }
}

const server = new Server({ name: 'whatsapp-bridge', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const result = await withDaemon((c) => c.listTools());
  if (result.isError) throw new Error(result.content[0].text);
  return { tools: result.tools };
});

server.setRequestHandler(CallToolRequestSchema, async (request) =>
  withDaemon((c) => c.callTool({ name: request.params.name, arguments: request.params.arguments ?? {} }))
);

await server.connect(new StdioServerTransport());
