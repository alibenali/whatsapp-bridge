// Calls one tool of the running bridge daemon from the command line, for tools a Claude session
// does not list yet (its tool list is fixed when the session starts) or for quick tests.
//   node call-tool.mjs                       → lists the daemon's tools
//   node call-tool.mjs <tool> <json-file>    → calls <tool> with the arguments in <json-file>
// The daemon must be running (any whatsapp tool call or server.mjs starts it).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WHATSAPP_BRIDGE_PORT) || 47615;
const token = readFileSync(path.join(ROOT, 'daemon-token'), 'utf8').trim();

const client = new Client({ name: 'whatsapp-cli', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), {
  requestInit: { headers: { authorization: `Bearer ${token}` } }
}));

const [tool, argsFile] = process.argv.slice(2);
if (!tool) {
  const { tools } = await client.listTools();
  for (const t of tools) console.log(t.name);
} else {
  const args = argsFile ? JSON.parse(readFileSync(argsFile, 'utf8')) : {};
  const result = await client.callTool({ name: tool, arguments: args });
  for (const part of result.content ?? []) console.log(part.text ?? part);
  if (result.isError) process.exitCode = 1;
}
await client.close();
