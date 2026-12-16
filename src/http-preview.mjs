import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AgentHost, CLIENT_ROOT, RUNTIME_ROOT } from './agent-host.mjs';
import { acquireRuntimeLock } from './profile-store.mjs';

const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/preference-command.mjs', ['preference-command.mjs', 'text/javascript; charset=utf-8']],
  ['/workflow.mjs', ['workflow.mjs', 'text/javascript; charset=utf-8']],
  ['/draft-persistence.mjs', ['draft-persistence.mjs', 'text/javascript; charset=utf-8']],
  ['/appearance.mjs', ['appearance.mjs', 'text/javascript; charset=utf-8']],
  ['/conversation-find.mjs', ['conversation-find.mjs', 'text/javascript; charset=utf-8']],
  ['/conversation-find.css', ['conversation-find.css', 'text/css; charset=utf-8']],
  ['/quick-connect.mjs', ['quick-connect.mjs', 'text/javascript; charset=utf-8']],
  ['/relay-models.mjs', ['relay-models.mjs', 'text/javascript; charset=utf-8']],
  ['/quick-connect.css', ['quick-connect.css', 'text/css; charset=utf-8']],
  ['/messages.mjs', ['messages.mjs', 'text/javascript; charset=utf-8']],
  ['/markdown.mjs', ['markdown.mjs', 'text/javascript; charset=utf-8']],
  ['/keymap.mjs', ['keymap.mjs', 'text/javascript; charset=utf-8']],
  ['/vendor/markdown-it.mjs', ['vendor/markdown-it.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/brand-mark.png', ['brand-mark.png', 'image/png']],
  ['/brand-mark-dark.png', ['brand-mark-dark.png', 'image/png']],
  ['/extensions.mjs', ['extensions.mjs', 'text/javascript; charset=utf-8']],
  ['/extensions.css', ['extensions.css', 'text/css; charset=utf-8']],
  ['/vendor/terminal.mjs', ['vendor/terminal.mjs', 'text/javascript; charset=utf-8']],
  ['/vendor/xterm.mjs', ['vendor/xterm.mjs', 'text/javascript; charset=utf-8']],
  ['/vendor/addon-fit.mjs', ['vendor/addon-fit.mjs', 'text/javascript; charset=utf-8']],
  ['/vendor/xterm.css', ['vendor/xterm.css', 'text/css; charset=utf-8']],
]);
for (const design of ['familiar']) for (const theme of ['light', 'dark']) {
  const file = `assets/themes/${design}-${theme}.png`;
  ASSETS.set('/' + file, [file, 'image/png']);
}
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'nonce-independent-terminal-style'; style-src-attr 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self' thecode-preview: http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export async function createPreviewServer(host, { token = randomBytes(32).toString('hex') } = {}) {
  const connections = new Set();
  let origin;
  const server = http.createServer(async (req, res) => {
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');
    // Exact Host and Origin checks prevent DNS rebinding and cross-origin browser calls.
    if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) return json(403, { error: '来源无效。' });
    const asset = ASSETS.get(req.url);
    if (asset && req.method === 'GET') {
      try { const content = await fs.readFile(path.join(CLIENT_ROOT, 'ui', asset[0])); res.setHeader('Content-Type', asset[1]); res.end(content); }
      catch { json(500, { error: '界面文件缺失。' }); }
      return;
    }
    if (!req.url?.startsWith('/api/')) return json(404, { error: '未找到。' });
    const supplied = req.headers['x-agent-token'];
    if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(token) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) return json(401, { error: '本地访问凭证无效，请重新打开启动地址。' });
    if (req.url === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      const send = state => {
        if (res.writableEnded || res.destroyed) return;
        if (res.writableLength > 2 * 1024 * 1024) { res.destroy(); return; }
        res.write(`data: ${JSON.stringify(state)}\n\n`);
      };
      const sendDelta = delta => {
        if (res.writableEnded || res.destroyed) return;
        if (res.writableLength > 2 * 1024 * 1024) { res.destroy(); return; }
        res.write(`event: delta\ndata: ${JSON.stringify(delta)}\n\n`);
      };
      const heartbeat = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': heartbeat\n\n'); }, 15000);
      const cleanup = () => {
        clearInterval(heartbeat);
        host.off('state', send);
        host.off('delta', sendDelta);
        connections.delete(entry);
      };
      const entry = { res, cleanup };
      send(host.state()); host.on('state', send); host.on('delta', sendDelta); connections.add(entry);
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    if (req.url === '/api/invoke' && req.method === 'POST') {
      if (req.headers['content-type'] !== 'application/json') return json(415, { error: '需要 JSON 请求。' });
      const chunks = []; let bytes = 0;
      try {
        // Image submissions can contain up to 24 MiB of base64, plus text and JSON.
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 26 * 1024 * 1024) { json(413, { error: '请求过大。' }); req.destroy(); return; } chunks.push(chunk); }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = await host.invoke(body.method, body.params);
        json(200, { result });
      } catch (error) { json(400, { error: error instanceof SyntaxError ? '请求格式无效。' : error.message }); }
      return;
    }
    return json(404, { error: '未找到。' });
  });
  server.requestTimeout = 45000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, token, url: `${origin}/#${token}`,
    async close() {
      for (const entry of [...connections]) { entry.cleanup(); entry.res.end(); }
      connections.clear();
      server.closeIdleConnections();
      // Preview shutdown is an explicit teardown; do not let an abandoned SSE/fetch
      // keep the process alive after the local UI has gone away.
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function main() {
  const unlock = await acquireRuntimeLock(RUNTIME_ROOT);
  let host, preview;
  try { host = await new AgentHost().init(); preview = await createPreviewServer(host); }
  catch (error) { await host?.close(); await unlock(); throw error; }
  console.log(`独立 Agent 本地预览：${preview.url}`);
  console.log('仅监听本机。按 Ctrl+C 退出；本次会话密钥不会保存到文件。');
  let closing = false;
  const close = async () => {
    if (closing) return; closing = true;
    await preview.close(); await host.close(); await unlock();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { close().then(() => process.exit(0), () => process.exit(1)); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
