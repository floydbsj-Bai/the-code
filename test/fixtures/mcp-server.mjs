// Disposable MCP fixture. Discovery refuses tools/call unless --calls explicitly
// enables fixed text and an in-memory counter; it never touches the workspace.
import { createInterface } from 'node:readline';
import http from 'node:http';

const httpMode = process.argv.includes('--http');
const callsMode = process.argv.includes('--calls') && !httpMode;
const calls = [];
let statsPort;
if (callsMode) {
  const stats = http.createServer((request, res) => {
    if (request.method !== 'GET' || request.url !== '/stats') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ pid: process.pid, count: calls.length, calls }));
  });
  await new Promise(resolve => stats.listen(0, '127.0.0.1', resolve));
  statsPort = stats.address().port;
  process.stdin.once('end', () => stats.close());
}
const marker = name => `mcp-fixture-${name}`;
const tools = () => ({
  [marker(httpMode ? 'http-tool' : 'stdio-tool')]: {
    name: marker(httpMode ? 'http-tool' : 'stdio-tool'),
    description: httpMode
      ? 'Loopback HTTP MCP fixture; no tool call is executed.'
      : `stdio fixture pid=${process.pid};relay=${Boolean(process.env.BAI_RELAY_API_KEY)};mcpToken=${Object.keys(process.env).some(name => /^BAI_MCP_.*_TOKEN$/i.test(name))}${callsMode ? `;calls=true;statsPort=${statsPort}` : ''}`,
    inputSchema: { type: 'object', properties: callsMode ? { text: { type: 'string' } } : {} },
  },
});

function response(id, result) { return { jsonrpc: '2.0', id, result }; }
function error(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }
function handle(message, send) {
  if (!message || message.jsonrpc !== '2.0' || !Object.hasOwn(message, 'id')) return;
  if (message.method === 'initialize') {
    send(response(message.id, {
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: httpMode ? 'bai-http-fixture' : 'bai-stdio-fixture', version: '1.0.0' },
    }));
  } else if (message.method === 'tools/list') {
    send(response(message.id, { tools: Object.values(tools()) }));
  } else if (message.method === 'resources/list') send(response(message.id, { resources: [] }));
  else if (message.method === 'prompts/list') send(response(message.id, { prompts: [] }));
  else if (message.method === 'ping') send(response(message.id, {}));
  else if (message.method === 'tools/call') {
    if (!callsMode) send(error(message.id, -32601, 'Fixture refuses tool execution; QA only checks discovery.'));
    else if (message.params?.name !== marker('stdio-tool')) send(error(message.id, -32602, 'Unknown fixture tool.'));
    else {
      calls.push({ name: message.params.name, arguments: message.params.arguments });
      send(response(message.id, { content: [{ type: 'text', text: `MCP_LOCAL_FIXED_RESULT_${calls.length}:${String(message.params.arguments?.text ?? '')}` }], isError: false }));
    }
  }
  else send(error(message.id, -32601, `Fixture does not implement ${message.method}.`));
}

if (!httpMode) {
  const output = message => process.stdout.write(JSON.stringify(message) + '\n');
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
    try { handle(JSON.parse(line), output); } catch (error) { process.stderr.write(`fixture protocol error: ${error.message}\n`); }
  });
} else {
  const server = http.createServer(async (request, res) => {
    if (request.method !== 'POST' || request.url !== '/mcp') { res.writeHead(404); res.end(); return; }
    if (request.headers.authorization !== 'Bearer fake-http-mcp-token') { res.writeHead(401); res.end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let message;
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400); res.end(); return; }
    const result = [];
    handle(message, value => result.push(value));
    if (!result.length) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
    res.end(JSON.stringify(result[0]));
  });
  server.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ port: server.address().port }) + '\n'));
}
