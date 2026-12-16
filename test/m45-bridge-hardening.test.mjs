import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { LocalBridge } from '../src/local-bridge.mjs';
import { testDirectory, waitFor } from './helpers.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');
const MCP_SCRIPT = path.join(CLIENT_ROOT, 'tools', 'local-bridge-mcp.mjs');
const MOCK_UPSTREAM_ORIGIN = 'https://mock-relay.example';
const MOCK_UPSTREAM_KEY = 'sk-m45-mock-secret-key-9876543210';

async function waitForAsync(predicate, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for async test condition');
}

function reqRaw(url, { method = 'GET', token, headers = {}, body } = {}) {
  const payload = body !== undefined ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      agent: false,
      headers: {
        connection: 'close',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload && !headers['content-type'] ? { 'content-type': 'application/json' } : {}),
        ...(payload ? { 'content-length': payload.length } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text.trim()); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startMockUpstream(t, handler) {
  const state = { active: 0, aborted: 0, requests: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let parsedBody = null;
    try { parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    state.active += 1;
    let closed = false;
    const onDone = () => {
      if (closed) return;
      closed = true;
      state.active = Math.max(0, state.active - 1);
      if (!res.writableFinished) state.aborted += 1;
    };
    res.once('close', onDone);
    res.once('finish', onDone);
    state.requests.push({ url: req.url, method: req.method, body: parsedBody });
    try {
      await handler(req, res, parsedBody, state);
    } catch {
      if (!res.writableEnded && !res.destroyed) {
        try { res.writeHead(500); res.end('internal mock error'); } catch {}
      }
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
  });
  const fetchImpl = (url, init) => {
    const mapped = String(url).replace(MOCK_UPSTREAM_ORIGIN, `http://127.0.0.1:${port}`);
    return globalThis.fetch(mapped, init);
  };
  return { server, port, state, fetchImpl };
}

function spawnMcpClient(t, { baseUrl, token, extraEnv = {} }) {
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      THECODE_LOCAL_URL: baseUrl,
      THECODE_LOCAL_TOKEN: token,
      THECODE_LOCAL_PROGRESS_INTERVAL_MS: '0',
      ...extraEnv,
    },
  });
  t.after(() => { try { child.kill(); } catch {} });

  const idKey = id => (typeof id === 'number' ? `n:${id}` : `s:${String(id)}`);
  const responses = new Map();
  const notifications = [];
  let buf = '';
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null) responses.set(idKey(msg.id), msg);
      else notifications.push(msg);
    }
  });

  const writeMsg = msg => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const rpc = async (id, method, params = {}) => {
    writeMsg({ jsonrpc: '2.0', id, method, params });
    await waitFor(() => responses.has(idKey(id)), 10_000);
    return responses.get(idKey(id));
  };

  return { child, responses, idKey, notifications, writeMsg, rpc };
}

test('M4.5 P0-1: Mid-stream SSE idle timeout reports 504 UPSTREAM_TIMEOUT (never 502), refunds quota & releases slot across JSON / keepalive / SSE modes', async t => {
  const runtimeDir = await testDirectory(t);
  const timers = new Set();
  t.after(() => { for (const id of timers) clearTimeout(id); });

  const upstream = await startMockUpstream(t, async (_req, res) => {
    // Emit HTTP 200 SSE headers + partial delta, then stall indefinitely!
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders?.();
    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: '前半段增量输出' })}\n\n`);
    await new Promise(resolve => {
      const keep = setTimeout(resolve, 30_000);
      keep.unref?.();
      timers.add(keep);
      res.once('close', () => { clearTimeout(keep); timers.delete(keep); resolve(); });
    });
  });

  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    idleTimeoutMs: 180,
    keepaliveIntervalMs: 30,
    resolveUpstream: () => ({
      baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
      apiKey: MOCK_UPSTREAM_KEY,
      defaultModel: 'gpt-6.2-sol',
    }),
    fetchImpl: upstream.fetchImpl,
  });
  t.after(() => bridge.close());
  await bridge.init();
  const view = await bridge.setEnabled({ enabled: true });
  const baseUrl = view.baseUrl;
  const { rawToken } = await bridge.createToken({ name: 'TimeoutVerifier', dailyLimit: 10 });

  // 1a. Plain JSON request stalls mid-stream -> HTTP 504 UPSTREAM_TIMEOUT, NOT 502!
  const jsonRes = await reqRaw(`${baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'plain mid-stream stall' },
  });
  assert.equal(jsonRes.status, 504, `expected 504 timeout, got ${jsonRes.status}: ${jsonRes.text}`);
  assert.equal(jsonRes.body.error.code, 'UPSTREAM_TIMEOUT');
  assert.equal(bridge.inFlight, 0, 'inFlight slot must return to 0 after timeout');
  await waitFor(() => upstream.state.active === 0, 2000);
  const log1 = bridge.view().logs[0];
  assert.equal(log1.status, 504, `log must record 504, got ${log1.status} (${log1.detail})`);
  assert.equal(log1.detail, '504 超时');
  assert.equal(bridge.view().tokens[0].usedToday, 0, 'timed-out request must refund daily quota');

  // 1b. Keepalive JSON mode stalls mid-stream -> leading spaces + { ok: false, status: 504, error.code: UPSTREAM_TIMEOUT }
  const kaRes = await reqRaw(`${baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'keepalive mid-stream stall', keepalive: true },
  });
  assert.equal(kaRes.status, 200);
  assert.ok(kaRes.text.startsWith(' '), 'keepalive mode must emit leading whitespace');
  assert.equal(kaRes.body.ok, false);
  assert.equal(kaRes.body.status, 504);
  assert.equal(kaRes.body.error.code, 'UPSTREAM_TIMEOUT');
  assert.equal(bridge.inFlight, 0);
  assert.equal(bridge.view().logs[0].status, 504);
  assert.equal(bridge.view().logs[0].detail, '504 超时');

  // 1c. SSE stream mode stalls mid-stream -> event: error with status 504 + UPSTREAM_TIMEOUT (never 502!)
  const sseRes = await reqRaw(`${baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    headers: { accept: 'text/event-stream' },
    body: { prompt: 'sse mid-stream stall', stream: true },
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.text, /event: error/);
  assert.match(sseRes.text, /"status":504/);
  assert.match(sseRes.text, /"UPSTREAM_TIMEOUT"/);
  assert.doesNotMatch(sseRes.text, /"status":502/);
  assert.equal(bridge.inFlight, 0);
  assert.equal(bridge.view().logs[0].status, 504);
  assert.equal(bridge.view().logs[0].detail, '504 超时');
});

test('M4.5 P0-2: MCP notifications/cancelled immediately kills upstream & frees slot, plus SSE progressToken notifications and JSON keepalive error surfacing', { timeout: 25_000 }, async t => {
  const runtimeDir = await testDirectory(t);
  const timers = new Set();
  t.after(() => { for (const id of timers) clearTimeout(id); });

  const upstream = await startMockUpstream(t, async (_req, res, body) => {
    const prompt = body?.input?.[0]?.content?.[0]?.text || '';
    if (prompt.includes('HOLD_UNTIL_CANCEL')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders?.();
      res.write(': upstream-thinking\n\n');
      await new Promise(resolve => {
        const keep = setTimeout(resolve, 30_000);
        keep.unref?.();
        timers.add(keep);
        res.once('close', () => { clearTimeout(keep); timers.delete(keep); resolve(); });
      });
      return;
    }
    if (prompt.includes('STALL_TIMEOUT')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders?.();
      res.write(': stall-start\n\n');
      await new Promise(resolve => {
        const keep = setTimeout(resolve, 30_000);
        keep.unref?.();
        timers.add(keep);
        res.once('close', () => { clearTimeout(keep); timers.delete(keep); resolve(); });
      });
      return;
    }
    // Slow multi-chunk SSE stream so keepalive / progress notifications fire!
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders?.();
    for (const piece of ['第一段-', '第二段-', '完成！']) {
      await new Promise(r => setTimeout(r, 45));
      if (res.destroyed) return;
      res.write(': upstream-hb\n\n');
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: piece })}\n\n`);
    }
    res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 15, output_tokens: 10, total_tokens: 25 } } })}\n\n`);
    res.end();
  });

  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    idleTimeoutMs: 260,
    keepaliveIntervalMs: 30,
    resolveUpstream: () => ({
      baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
      apiKey: MOCK_UPSTREAM_KEY,
      defaultModel: 'gpt-6.2-sol',
    }),
    fetchImpl: upstream.fetchImpl,
  });
  t.after(() => bridge.close());
  await bridge.init();
  const view = await bridge.setEnabled({ enabled: true });
  const { rawToken } = await bridge.createToken({ name: 'McpHardeningClient', dailyLimit: 20 });

  const mcp = spawnMcpClient(t, { baseUrl: view.baseUrl, token: rawToken });
  const initRes = await mcp.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
  assert.equal(initRes.result.serverInfo.name, 'thecode-local-bridge');
  mcp.writeMsg({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // Verify tools/list preserves all 9 original tools + adds continue_readonly_job (10 total).
  const listRes = await mcp.rpc(2, 'tools/list');
  const names = listRes.result.tools.map(tool => tool.name).sort();
  assert.deepEqual(names, [
    'ask_readonly',
    'cancel_readonly_job',
    'continue_readonly_job',
    'dispatch_session',
    'get_readonly_job',
    'get_session_status',
    'list_models',
    'review_readonly',
    'send_session_message',
    'start_readonly_job',
  ]);

  // 2a. Start ask_readonly -> wait for upstream active & bridge inFlight=1 -> send notifications/cancelled!
  const abortedBefore = upstream.state.aborted;
  mcp.writeMsg({
    jsonrpc: '2.0',
    id: 101,
    method: 'tools/call',
    params: { name: 'ask_readonly', arguments: { prompt: 'HOLD_UNTIL_CANCEL please' } },
  });
  await waitFor(() => upstream.state.active === 1 && bridge.inFlight === 1, 5000);

  mcp.writeMsg({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 101, reason: 'user aborted' },
  });

  // Upstream connection MUST abort promptly and bridge concurrency slot MUST return to 0!
  await waitFor(() => upstream.state.active === 0 && bridge.inFlight === 0, 3000);
  assert.ok(upstream.state.aborted > abortedBefore, 'upstream HTTP connection must be aborted on MCP cancel');
  await waitFor(() => bridge.view().logs[0]?.status === 499, 2000);
  assert.equal(bridge.view().logs[0].detail, '499 调用方取消');
  assert.equal(bridge.view().tokens[0].usedToday, 0, 'pre-output cancel must refund daily quota');

  // Verify cancelled request id=101 NEVER produces a response on stdout.
  const pingRes = await mcp.rpc(102, 'ping');
  assert.deepEqual(pingRes.result, {});
  assert.equal(mcp.responses.has(mcp.idKey(101)), false, 'MCP must NOT write response for cancelled request');

  // 2b. ask_readonly WITH _meta.progressToken uses SSE stream and emits notifications/progress!
  const progBefore = mcp.notifications.length;
  const sseCall = await mcp.rpc(103, 'tools/call', {
    name: 'ask_readonly',
    arguments: { prompt: 'stream with progress' },
    _meta: { progressToken: 'tok-progress-42' },
  });
  assert.equal(sseCall.result.isError, false);
  assert.ok(sseCall.result.content[0].text.startsWith('第一段-第二段-完成！'));
  assert.match(sseCall.result.content[0].text, /\[tokens:.*总计 25\]/);
  const progNotifs = mcp.notifications
    .slice(progBefore)
    .filter(n => n.method === 'notifications/progress' && n.params?.progressToken === 'tok-progress-42');
  assert.ok(progNotifs.length >= 2, `expected >= 2 progress notifications, got ${progNotifs.length}`);
  assert.equal(progNotifs[0].params.progress, 1);

  // 2c. review_readonly WITHOUT progressToken uses JSON keepalive and parses leading whitespace cleanly!
  const kaCall = await mcp.rpc(104, 'tools/call', {
    name: 'review_readonly',
    arguments: { content: 'const x = 1;', focus: '边界检查' },
  });
  assert.equal(kaCall.result.isError, false);
  assert.ok(kaCall.result.content[0].text.startsWith('第一段-第二段-完成！'));
  assert.match(kaCall.result.content[0].text, /\[tokens:.*总计 25\]/);

  // 2d. ask_readonly WITHOUT progressToken facing 504 timeout over keepalive 200-wire MUST surface isError: true!
  const timeoutCall = await mcp.rpc(105, 'tools/call', {
    name: 'ask_readonly',
    arguments: { prompt: 'STALL_TIMEOUT' },
  });
  assert.equal(timeoutCall.result.isError, true, 'keepalive { ok: false, status: 504 } must surface as MCP error');
  assert.match(timeoutCall.result.content[0].text, /超时/);
  assert.equal(bridge.inFlight, 0);

  // 2e. Strict JSON-RPC ID type semantics + SSE progressToken mid-stream cancellation!
  const sseAbortBefore = upstream.state.aborted;
  mcp.writeMsg({
    jsonrpc: '2.0',
    id: 106,
    method: 'tools/call',
    params: {
      name: 'ask_readonly',
      arguments: { prompt: 'HOLD_UNTIL_CANCEL sse mode' },
      _meta: { progressToken: 0 },
    },
  });
  await waitFor(() => upstream.state.active === 1 && bridge.inFlight === 1, 5000);
  // String '106' MUST NOT cancel numeric id 106!
  mcp.writeMsg({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: '106' },
  });
  await new Promise(r => setTimeout(r, 60));
  assert.equal(upstream.state.active, 1, 'string requestId must NOT cancel numeric id');
  assert.equal(bridge.inFlight, 1);

  // Matching numeric requestId 106 cancels it immediately!
  mcp.writeMsg({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 106 },
  });
  await waitFor(() => upstream.state.active === 0 && bridge.inFlight === 0, 3000);
  assert.ok(upstream.state.aborted > sseAbortBefore, 'SSE upstream must abort immediately on MCP cancel');
  const pingAfterSseCancel = await mcp.rpc(107, 'ping');
  assert.deepEqual(pingAfterSseCancel.result, {});
  assert.equal(mcp.responses.has(mcp.idKey(106)), false, 'cancelled SSE request must never reply on stdout');
});

test('M4.5 P1-3: Async readonly jobs support concurrent start/poll with >200KiB unclipped text, cancel, cross-token isolation, bounded history/TTL & close() cleanup', { timeout: 25_000 }, async t => {
  const runtimeDir = await testDirectory(t);
  const timers = new Set();
  t.after(() => { for (const id of timers) clearTimeout(id); });

  const hugePayloadText = `LONG_HEAD\n${'A'.repeat(220_000)}\nLONG_TAIL`;

  const upstream = await startMockUpstream(t, async (_req, res, body) => {
    const prompt = body?.input?.[0]?.content?.[0]?.text || '';
    if (prompt.includes('HANG_JOB')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders?.();
      res.write(': long-job-thinking\n\n');
      await new Promise(resolve => {
        const keep = setTimeout(resolve, 30_000);
        keep.unref?.();
        timers.add(keep);
        res.once('close', () => { clearTimeout(keep); timers.delete(keep); resolve(); });
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders?.();
    await new Promise(r => setTimeout(r, 40));
    if (res.destroyed) return;
    let outText = `JOB_OK:${prompt.slice(0, 32)}:${body.model}/${body.reasoning?.effort}`;
    if (prompt.includes('HUGE_OUTPUT')) {
      outText = `${hugePayloadText} secret=${MOCK_UPSTREAM_KEY}`;
    }
    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: outText })}\n\n`);
    res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 200, total_tokens: 300 } } })}\n\n`);
    res.end();
  });

  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    idleTimeoutMs: 5_000,
    keepaliveIntervalMs: 30,
    resolveUpstream: () => ({
      baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
      apiKey: MOCK_UPSTREAM_KEY,
      defaultModel: 'gpt-6.2-sol',
    }),
    fetchImpl: upstream.fetchImpl,
  });
  t.after(() => bridge.close());
  await bridge.init();
  const view = await bridge.setEnabled({ enabled: true });
  const baseUrl = view.baseUrl;

  const tokenA = await bridge.createToken({ name: 'TokenA', dailyLimit: 50 });
  const tokenB = await bridge.createToken({ name: 'TokenB', dailyLimit: 50 });

  const mcpA = spawnMcpClient(t, { baseUrl, token: tokenA.rawToken });
  await mcpA.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });

  const callTool = async (id, name, args) => {
    const res = await mcpA.rpc(id, 'tools/call', { name, arguments: args });
    return res.result;
  };

  // 3a. Concurrent start_readonly_job (3 jobs in parallel: ask + review + huge >200KiB output)
  const [start1, start2, start3] = await Promise.all([
    callTool(10, 'start_readonly_job', { prompt: 'parallel task 1', mode: 'ask', reasoning_effort: 'high' }),
    callTool(11, 'start_readonly_job', { content: 'function audit() {}', focus: '并发竞态', mode: 'review', reasoning_effort: 'xhigh' }),
    callTool(12, 'start_readonly_job', { prompt: 'HUGE_OUTPUT test' }),
  ]);
  assert.equal(start1.isError, false);
  assert.equal(start2.isError, false);
  assert.equal(start3.isError, false);

  const j1 = JSON.parse(start1.content[0].text);
  const j2 = JSON.parse(start2.content[0].text);
  const j3 = JSON.parse(start3.content[0].text);
  for (const j of [j1, j2, j3]) {
    assert.equal(j.ok, true);
    assert.match(j.jobId, /^rjob_[a-f0-9]{32}$/);
    assert.equal(j.status, 'running');
    assert.ok(typeof j.createdAt === 'string');
  }

  // Poll until all 3 jobs complete
  let pollSeq = 20;
  const pollUntilDone = async jobId => {
    let last = null;
    await waitForAsync(async () => {
      const r = await callTool(++pollSeq, 'get_readonly_job', { jobId });
      assert.equal(r.isError, false);
      last = JSON.parse(r.content[0].text);
      return last.status !== 'running';
    }, 5000);
    return last;
  };

  const [done1, done2, done3] = await Promise.all([
    pollUntilDone(j1.jobId),
    pollUntilDone(j2.jobId),
    pollUntilDone(j3.jobId),
  ]);
  assert.equal(done1.status, 'completed');
  assert.match(done1.text, /JOB_OK:parallel task 1:gpt-6\.2-sol\/high/);
  assert.equal(done1.truncated, false);
  assert.equal(done1.textBytes, Buffer.byteLength(done1.text, 'utf8'));
  assert.equal(done1.error, null);
  assert.equal(done2.status, 'completed');
  assert.match(done2.text, /JOB_OK:function audit\(\) \{\}[\s\S]*:gpt-6\.2-sol\/xhigh/);
  assert.equal(done2.truncated, false);
  assert.equal(done3.status, 'completed');
  assert.equal(done3.truncated, false);
  assert.equal(done3.textBytes, Buffer.byteLength(done3.text, 'utf8'));
  assert.ok(done3.text.startsWith('LONG_HEAD\n'), 'long job output must preserve head');
  assert.ok(done3.text.includes('LONG_TAIL'), 'long job output >200KiB must NOT be truncated');
  assert.ok(done3.text.length > 220_000, `expected >220,000 chars, got ${done3.text.length}`);
  assert.equal(done3.text.includes(MOCK_UPSTREAM_KEY), false, 'job output must redact upstream secrets');
  assert.match(done3.text, /\[已隐藏密钥\]/);
  assert.equal(bridge.inFlight, 0);

  // 3b. Cross-token isolation: Token B MUST NOT read or cancel Token A's job!
  const crossGet = await reqRaw(`${baseUrl}/v1/readonly/jobs/${j1.jobId}`, {
    method: 'GET',
    token: tokenB.rawToken,
  });
  assert.ok(crossGet.status === 403 || crossGet.status === 404, `cross-token GET must return 403/404, got ${crossGet.status}`);
  assert.equal(crossGet.text.includes('JOB_OK'), false);

  const crossCancel = await reqRaw(`${baseUrl}/v1/readonly/jobs/${j1.jobId}/cancel`, {
    method: 'POST',
    token: tokenB.rawToken,
  });
  assert.ok(crossCancel.status === 403 || crossCancel.status === 404, `cross-token cancel must return 403/404, got ${crossCancel.status}`);

  // Invalid jobId rejected cleanly via both MCP and HTTP; readonly violation blocked on POST /v1/readonly/jobs
  const badMcpJob = await callTool(80, 'get_readonly_job', { jobId: '../secret' });
  assert.equal(badMcpJob.isError, true);
  const badHttpJob = await reqRaw(`${baseUrl}/v1/readonly/jobs/invalid_job_id`, { method: 'GET', token: tokenA.rawToken });
  assert.equal(badHttpJob.status, 400);
  const toolInject = await reqRaw(`${baseUrl}/v1/readonly/jobs`, {
    method: 'POST',
    token: tokenA.rawToken,
    body: { prompt: 'hack', tools: [{ type: 'shell' }] },
  });
  assert.equal(toolInject.status, 403);
  assert.equal(toolInject.body.error.code, 'READONLY_VIOLATION');

  // 3c. cancel_readonly_job aborts running job immediately, stops upstream & releases concurrency slot!
  const abortedBefore = upstream.state.aborted;
  const hangStart = await callTool(90, 'start_readonly_job', { prompt: 'HANG_JOB cancel me' });
  assert.equal(hangStart.isError, false);
  const hangJob = JSON.parse(hangStart.content[0].text);
  await waitFor(() => upstream.state.active === 1 && bridge.inFlight === 1, 3000);

  // Token B cannot cancel Token A's running job!
  const crossCancelRunning = await reqRaw(`${baseUrl}/v1/readonly/jobs/${hangJob.jobId}/cancel`, {
    method: 'POST',
    token: tokenB.rawToken,
  });
  assert.ok(crossCancelRunning.status === 403 || crossCancelRunning.status === 404);
  assert.equal(bridge.inFlight, 1, 'unauthorized cancel must not stop owner job');

  // Owner Token A cancels via MCP tool cancel_readonly_job
  const cancelRes = await callTool(91, 'cancel_readonly_job', { jobId: hangJob.jobId });
  assert.equal(cancelRes.isError, false);
  const cancelledBody = JSON.parse(cancelRes.content[0].text);
  assert.equal(cancelledBody.status, 'cancelled');
  assert.equal(cancelledBody.cancelled, true);
  await waitFor(() => bridge.inFlight === 0 && upstream.state.active === 0 && upstream.state.aborted > abortedBefore, 3000);

  const afterCancelGet = await callTool(92, 'get_readonly_job', { jobId: hangJob.jobId });
  assert.equal(afterCancelGet.isError, false);
  assert.equal(JSON.parse(afterCancelGet.content[0].text).status, 'cancelled');

  // 3d. Bounded history (cap + TTL eviction) and close() aborts all running jobs!
  const boundedDir = await testDirectory(t);
  const boundedBridge = new LocalBridge(boundedDir, {
    port: 0,
    idleTimeoutMs: 5_000,
    maxReadonlyJobsHistory: 2,
    readonlyJobTtlMs: 600,
    resolveUpstream: () => ({
      baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
      apiKey: MOCK_UPSTREAM_KEY,
      defaultModel: 'gpt-6.2-sol',
    }),
    fetchImpl: upstream.fetchImpl,
  });
  t.after(() => boundedBridge.close());
  await boundedBridge.init();
  const bv = await boundedBridge.setEnabled({ enabled: true });
  const { rawToken: bTok } = await boundedBridge.createToken({ name: 'BoundedTester', dailyLimit: 50 });

  const jobIds = [];
  for (let i = 1; i <= 3; i++) {
    const cr = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs`, {
      method: 'POST',
      token: bTok,
      body: { prompt: `quick-${i}` },
    });
    assert.equal(cr.status, 202);
    jobIds.push(cr.body.jobId);
    await waitForAsync(async () => {
      const st = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs/${cr.body.jobId}`, { token: bTok });
      return st.body?.status === 'completed';
    }, 3000);
  }
  assert.equal(boundedBridge.readonlyJobs.size, 2, 'finished job history must be capped at maxReadonlyJobsHistory');
  const evictedRes = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs/${jobIds[0]}`, { token: bTok });
  assert.equal(evictedRes.status, 404);

  // Wait past TTL (600ms) -> remaining finished jobs auto-evict!
  await waitFor(() => boundedBridge.readonlyJobs.size === 0, 2500);

  // 3e. Async readonly job hitting mid-stream idle timeout records 504 UPSTREAM_TIMEOUT (not 502) and frees slot!
  const timeoutDir = await testDirectory(t);
  const timeoutBridge = new LocalBridge(timeoutDir, {
    port: 0,
    idleTimeoutMs: 160,
    resolveUpstream: () => ({
      baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
      apiKey: MOCK_UPSTREAM_KEY,
      defaultModel: 'gpt-6.2-sol',
    }),
    fetchImpl: upstream.fetchImpl,
  });
  t.after(() => timeoutBridge.close());
  await timeoutBridge.init();
  const tv = await timeoutBridge.setEnabled({ enabled: true });
  const { rawToken: tTok } = await timeoutBridge.createToken({ name: 'JobTimeoutTester', dailyLimit: 10 });
  const stalledJobRes = await reqRaw(`${tv.baseUrl}/v1/readonly/jobs`, {
    method: 'POST',
    token: tTok,
    body: { prompt: 'HANG_JOB until idle timeout' },
  });
  assert.equal(stalledJobRes.status, 202);
  let timedOutJob = null;
  await waitForAsync(async () => {
    const r = await reqRaw(`${tv.baseUrl}/v1/readonly/jobs/${stalledJobRes.body.jobId}`, { token: tTok });
    timedOutJob = r.body;
    return timedOutJob?.status !== 'running';
  }, 3000);
  assert.equal(timedOutJob.status, 'failed');
  assert.equal(timedOutJob.error.status, 504);
  assert.equal(timedOutJob.error.code, 'UPSTREAM_TIMEOUT');
  assert.equal(timeoutBridge.inFlight, 0);
  assert.equal(timeoutBridge.view().logs[0].status, 504);
  assert.equal(timeoutBridge.view().tokens[0].usedToday, 0, 'timed-out async job must refund daily quota');
  await timeoutBridge.close();

  // Start a hanging job and call bridge.close() -> running job MUST be aborted cleanly!
  const closeAbortedBefore = upstream.state.aborted;
  const hangBeforeClose = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs`, {
    method: 'POST',
    token: bTok,
    body: { prompt: 'HANG_JOB until bridge close' },
  });
  assert.equal(hangBeforeClose.status, 202);
  await waitFor(() => upstream.state.active === 1 && boundedBridge.inFlight === 1, 3000);

  await boundedBridge.close();
  assert.equal(boundedBridge.inFlight, 0, 'bridge.close() must release all running job slots');
  await waitFor(() => upstream.state.active === 0 && upstream.state.aborted > closeAbortedBefore, 3000);
  assert.equal(boundedBridge.readonlyJobs.size, 0, 'close() must clear transient job history from memory');
  assert.equal(boundedBridge.view().logs[0].status, 499);
  assert.equal(boundedBridge.view().logs[0].detail, '499 接口关闭');
});

test('M4.5 R1-review regressions: cancel/completion slot alignment, typed numeric vs string MCP IDs, >1MiB CJK+emoji truncation metadata, stopServer cleanup, malformed SSE delta & non-bridge AbortError', { timeout: 25_000 }, async t => {
  // --- 1. [P1-1] Cancel holds inFlight until runJob() finally settles & never lets late completion overwrite cancelled ---
  {
    const dir = await testDirectory(t);
    let releaseUpstream = null;
    let seenSignal = null;
    const bridge = new LocalBridge(dir, {
      port: 0,
      idleTimeoutMs: 5_000,
      resolveUpstream: () => ({
        baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
        apiKey: MOCK_UPSTREAM_KEY,
        defaultModel: 'gpt-6.2-sol',
      }),
      fetchImpl: async (_url, init) => {
        seenSignal = init.signal;
        // Deliberately wait for explicit manual release even after signal aborts, then resolve with full text!
        await new Promise(resolve => { releaseUpstream = resolve; });
        return new Response(JSON.stringify({
          output_text: 'LATE_COMPLETION_MUST_NOT_OVERWRITE_CANCELLED',
          usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'CancelRaceTester', dailyLimit: 10 });

    const created = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs`, {
      method: 'POST',
      token: rawToken,
      body: { prompt: 'slow cancel race' },
    });
    assert.equal(created.status, 202);
    await waitFor(() => releaseUpstream !== null && bridge.inFlight === 1, 2000);

    const cancelRes = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs/${created.body.jobId}/cancel`, {
      method: 'POST',
      token: rawToken,
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.status, 'cancelled');
    assert.equal(cancelRes.body.cancelled, true);
    assert.equal(seenSignal.aborted, true, 'cancel() must abort upstream signal immediately');
    assert.equal(seenSignal.reason?.message, 'client-aborted');

    // CRITICAL P1-1: Upstream has NOT finished yet -> inFlight slot MUST remain held (1), NOT prematurely released!
    assert.equal(bridge.inFlight, 1, 'inFlight must stay 1 until runJob() finally finishes');

    // Now upstream finishes late with a full completion payload -> MUST NOT overwrite cancelled, and finally releases slot!
    releaseUpstream();
    await waitFor(() => bridge.inFlight === 0, 2000);
    const afterRace = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs/${created.body.jobId}`, { token: rawToken });
    assert.equal(afterRace.status, 200);
    assert.equal(afterRace.body.status, 'cancelled');
    assert.equal(afterRace.body.text, '');
    assert.equal(afterRace.body.error.code, 'CLIENT_ABORTED');
  }

  // --- 2. [P1-2] Concurrent numeric id=1 vs string id="1" in MCP: cancelling "1" MUST leave numeric 1 intact ---
  {
    const dir = await testDirectory(t);
    const pendingReleases = new Map();
    const bridge = new LocalBridge(dir, {
      port: 0,
      idleTimeoutMs: 5_000,
      keepaliveIntervalMs: 30,
      resolveUpstream: () => ({
        baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
        apiKey: MOCK_UPSTREAM_KEY,
        defaultModel: 'gpt-6.2-sol',
      }),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const prompt = body.input?.[0]?.content?.[0]?.text || '';
        const tag = prompt.includes('TAG_NUM') ? 'num' : 'str';
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
          pendingReleases.set(tag, () => resolve(new Response(JSON.stringify({
            output_text: `REPLY_${tag.toUpperCase()}`,
            usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
          }), { status: 200, headers: { 'content-type': 'application/json' } })));
        });
      },
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'TypedIdTester', dailyLimit: 10 });

    const mcp = spawnMcpClient(t, { baseUrl: bv.baseUrl, token: rawToken });
    await mcp.rpc(999, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });

    // Verify tool descriptions accurately mention 1 MiB + truncated/textBytes
    const toolsRes = await mcp.rpc(998, 'tools/list');
    const getJobTool = toolsRes.result.tools.find(tool => tool.name === 'get_readonly_job');
    const startJobTool = toolsRes.result.tools.find(tool => tool.name === 'start_readonly_job');
    assert.match(getJobTool.description, /1 MiB/);
    assert.match(getJobTool.description, /truncated/);
    assert.match(getJobTool.description, /textBytes/);
    assert.match(startJobTool.description, /1 MiB/);

    // Fire numeric id: 1 AND string id: "1" concurrently
    mcp.writeMsg({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_readonly', arguments: { prompt: 'TAG_NUM' } } });
    mcp.writeMsg({ jsonrpc: '2.0', id: '1', method: 'tools/call', params: { name: 'ask_readonly', arguments: { prompt: 'TAG_STR' } } });
    await waitFor(() => pendingReleases.has('num') && pendingReleases.has('str') && bridge.inFlight === 2, 3000);

    // Cancel ONLY string id "1"
    mcp.writeMsg({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1' } });
    await waitFor(() => bridge.inFlight === 1, 3000);

    // Release numeric id 1 -> MUST succeed while string id "1" never replies!
    pendingReleases.get('num')();
    await waitFor(() => mcp.responses.has(mcp.idKey(1)), 3000);
    assert.equal(mcp.responses.get(mcp.idKey(1)).result.isError, false);
    assert.ok(mcp.responses.get(mcp.idKey(1)).result.content[0].text.startsWith('REPLY_NUM'));
    const pingAfter = await mcp.rpc(997, 'ping');
    assert.deepEqual(pingAfter.result, {});
    assert.equal(mcp.responses.has(mcp.idKey('1')), false, 'cancelled string id "1" must never reply');
    assert.equal(bridge.inFlight, 0);
  }

  // --- 3. [P1-3] >1 MiB Chinese + emoji surrogate-pair boundary returns truncated:true, exact textBytes & valid UTF-16/UTF-8 ---
  // --- 4. [P2-1] stopServer() (setEnabled:false) clears retained job history & prune timer immediately ---
  {
    const dir = await testDirectory(t);
    // Construct a string that puts a 4-byte emoji surrogate pair right across the 1 MiB (1,048,576 byte) boundary:
    // 349,524 * '中' (3 bytes each) = 1,048,572 bytes; then '汉' (3 bytes -> 1,048,575) + '🚀' (4 bytes -> crosses 1,048,576!) + trailing text!
    const boundaryText = `${'中'.repeat(349_524)}汉🚀边界之后🚀中文尾巴`;
    const originalBytes = Buffer.byteLength(boundaryText, 'utf8');
    assert.ok(originalBytes > 1_048_576, `expected > 1 MiB payload, got ${originalBytes}`);

    const bridge = new LocalBridge(dir, {
      port: 0,
      idleTimeoutMs: 5_000,
      resolveUpstream: () => ({
        baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
        apiKey: MOCK_UPSTREAM_KEY,
        defaultModel: 'gpt-6.2-sol',
      }),
      fetchImpl: async () => new Response(JSON.stringify({
        output_text: boundaryText,
        usage: { input_tokens: 10, output_tokens: 500, total_tokens: 510 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'BoundaryTester', dailyLimit: 10 });

    const created = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs`, {
      method: 'POST',
      token: rawToken,
      body: { prompt: 'overflow 1 MiB with CJK and emoji' },
    });
    assert.equal(created.status, 202);
    let doneJob = null;
    await waitForAsync(async () => {
      const r = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs/${created.body.jobId}`, { token: rawToken });
      doneJob = r.body;
      return doneJob?.status === 'completed';
    }, 5000);
    assert.equal(doneJob.truncated, true, 'output exceeding 1 MiB must explicitly report truncated: true');
    assert.equal(doneJob.textBytes, originalBytes, 'textBytes must preserve exact original UTF-8 byte count');
    const returnedBytes = Buffer.byteLength(doneJob.text, 'utf8');
    assert.ok(returnedBytes <= 1_048_576 && returnedBytes === 1_048_575, `expected exact 1,048,575 well-formed bytes before 🚀, got ${returnedBytes}`);
    assert.equal(doneJob.text.isWellFormed?.() ?? true, true, 'truncated text must never contain lone UTF-16 surrogates');
    assert.equal(Buffer.from(doneJob.text, 'utf8').toString('utf8'), doneJob.text);
    assert.equal(doneJob.text.endsWith('汉'), true, 'truncation must stop cleanly right before the boundary-straddling emoji');

    // [P2-1] Disabling bridge (stopServer) clears historical jobs & timer immediately
    assert.equal(bridge.readonlyJobs.size, 1);
    await bridge.setEnabled({ enabled: false });
    assert.equal(bridge.readonlyJobs.size, 0, 'stopServer() must clear historical jobs');
    assert.equal(bridge.readonlyJobPruneTimer, null, 'stopServer() must clear prune timer');
    const restarted = await bridge.setEnabled({ enabled: true });
    const afterRestart = await reqRaw(`${restarted.baseUrl}/v1/readonly/jobs/${created.body.jobId}`, { token: rawToken });
    assert.equal(afterRestart.status, 404, 'pre-stop job must not survive stopServer()');
  }

  // --- 5. [P2-2] MCP SSE malformedDelta guard: fails if done lacks authoritative text; succeeds if done has authoritative text ---
  {
    let sseCase = 'malformed-no-done-text';
    const fakeBridge = http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (sseCase === 'malformed-no-done-text') {
        res.write('event: delta\ndata: {"delta":"前半"}\n\n');
        res.write('event: delta\ndata: {broken-json\n\n');
        res.write('event: done\ndata: {"ok":true}\n\n');
      } else {
        res.write('event: delta\ndata: {"delta":123}\n\n');
        res.write('event: done\ndata: {"ok":true,"text":"权威完整正文"}\n\n');
      }
      res.end();
    });
    await new Promise(resolve => fakeBridge.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => fakeBridge.close(resolve)));
    const fakeUrl = `http://127.0.0.1:${fakeBridge.address().port}`;

    const mcp = spawnMcpClient(t, { baseUrl: fakeUrl, token: 'tc_loc_dummy_token_for_sse_test_1234' });
    await mcp.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });

    sseCase = 'malformed-no-done-text';
    const badSse = await mcp.rpc(2, 'tools/call', {
      name: 'ask_readonly',
      arguments: { prompt: 'bad delta without done.text' },
      _meta: { progressToken: 'p-bad' },
    });
    assert.equal(badSse.result.isError, true, 'malformed SSE delta without authoritative done.text must fail explicitly');
    assert.match(badSse.result.content[0].text, /解析失败/);

    sseCase = 'malformed-with-done-text';
    const okSse = await mcp.rpc(3, 'tools/call', {
      name: 'ask_readonly',
      arguments: { prompt: 'bad delta with authoritative done.text' },
      _meta: { progressToken: 'p-ok' },
    });
    assert.equal(okSse.result.isError, false);
    assert.equal(okSse.result.content[0].text, '权威完整正文');
  }

  // --- 6. [P2-3] Non-bridge generic AbortError / ABORT_ERR is NOT misclassified as 504 timeout (classified as 502 UPSTREAM_ABORTED) ---
  {
    const dir = await testDirectory(t);
    let errMode = 'dom-abort';
    const bridge = new LocalBridge(dir, {
      port: 0,
      idleTimeoutMs: 5_000,
      resolveUpstream: () => ({
        baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`,
        apiKey: MOCK_UPSTREAM_KEY,
        defaultModel: 'gpt-6.2-sol',
      }),
      fetchImpl: async () => {
        if (errMode === 'dom-abort') {
          throw new DOMException('upstream aborted internally', 'AbortError');
        }
        const stream = new ReadableStream({
          start(c) {
            c.error(Object.assign(new Error('upstream stream reset'), { code: 'ABORT_ERR' }));
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'AbortClassifyTester', dailyLimit: 10 });

    // Sync /v1/readonly/chat with non-bridge DOMException AbortError -> 502 UPSTREAM_ABORTED (NOT 504!)
    errMode = 'dom-abort';
    const syncRes = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      body: { prompt: 'upstream generic abort' },
    });
    assert.equal(syncRes.status, 502, `non-bridge AbortError must NOT be misclassified as 504, got ${syncRes.status}`);
    assert.equal(syncRes.body.error.code, 'UPSTREAM_ABORTED');
    assert.equal(bridge.view().logs[0].status, 502);
    assert.equal(bridge.view().logs[0].detail, '502 上游中断');
    assert.equal(bridge.inFlight, 0);

    // Async /v1/readonly/jobs with mid-stream non-bridge ABORT_ERR -> failed 502 UPSTREAM_ABORTED (NOT 504!)
    errMode = 'stream-abort-err';
    const jobCreate = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs`, {
      method: 'POST',
      token: rawToken,
      body: { prompt: 'upstream stream ABORT_ERR' },
    });
    assert.equal(jobCreate.status, 202);
    let failedJob = null;
    await waitForAsync(async () => {
      const r = await reqRaw(`${bv.baseUrl}/v1/readonly/jobs/${jobCreate.body.jobId}`, { token: rawToken });
      failedJob = r.body;
      return failedJob?.status !== 'running';
    }, 3000);
    assert.equal(failedJob.status, 'failed');
    assert.equal(failedJob.error.status, 502);
    assert.equal(failedJob.error.code, 'UPSTREAM_ABORTED');
    assert.equal(bridge.inFlight, 0);
  }
});
