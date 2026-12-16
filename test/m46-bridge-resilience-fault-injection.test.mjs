import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  LocalBridge,
  BRIDGE_MCP_TOOLS,
  mergeContinuationText,
  extractSafeTailAnchor,
  extractUsageFromResponseObject,
  formatUsageLine,
  sumUsage,
  buildReadonlyBodyFromMcpArgs,
} from '../src/local-bridge.mjs';
import { SqliteStore, SQLITE_DB_FILE } from '../src/v3/sqlite-store.mjs';
import { TheCodeDaemon } from '../src/v3/daemon.mjs';
import { createRuntimeSnapshot } from '../src/runtime-snapshot.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');
const MCP_SCRIPT = path.join(CLIENT_ROOT, 'tools', 'local-bridge-mcp.mjs');
const MOCK_UPSTREAM_ORIGIN = 'https://mock-fault-relay.example';
const MOCK_UPSTREAM_KEY = 'sk-m46-synthetic-relay-secret-987654321';

async function waitForAsync(predicate, timeout = 8000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeout}ms waiting for async condition`);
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

async function startFakeRelay(t, handler) {
  const state = { active: 0, aborted: 0, requests: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsedBody = null;
    try { parsedBody = rawBody ? JSON.parse(rawBody) : null; } catch {}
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
    const reqInfo = {
      index: state.requests.length + 1,
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: parsedBody,
      rawBody,
    };
    state.requests.push(reqInfo);
    try {
      await handler(req, res, reqInfo, state);
    } catch {
      if (!res.writableEnded && !res.destroyed) {
        try { res.writeHead(500); res.end('fake relay internal error'); } catch {}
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
      THECODE_LOCAL_AUTOSTART: '0',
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
  const rpc = async (id, method, params = {}, timeoutMs = 10_000) => {
    writeMsg({ jsonrpc: '2.0', id, method, params });
    await waitFor(() => responses.has(idKey(id)), timeoutMs);
    return responses.get(idKey(id));
  };

  return { child, responses, idKey, notifications, writeMsg, rpc };
}

async function allocateFreePort() {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

// ============================================================================
// FI-1: Mid-stream TCP RST -> L0 404 -> L2 auto-continuation with overlap dedup
//       + autoContinue:false preserving partialText for continue_readonly_job
// ============================================================================
test('FI-1: Mid-stream TCP RST falls back L0 404 -> L2 anchor continuation with exact overlap dedup & manual continue_readonly_job', { timeout: 25_000 }, async t => {
  // Direct unit check on surrogate-safe anchor & overlap merge
  const emojiBase = '前缀结论🚀尾部锚点';
  assert.equal(extractSafeTailAnchor(emojiBase, 5).isWellFormed?.() ?? true, true);
  const directMerge = mergeContinuationText('第一段锁机制与锚点去重', '锁机制与锚点去重，后续收口');
  assert.equal(directMerge.overlapChars, 8);
  assert.equal(directMerge.text, '第一段锁机制与锚点去重，后续收口');

  const runtimeDir = await testDirectory(t);
  const store = await new SqliteStore(runtimeDir, { enableDailyBackup: false }).init();
  t.after(() => store.close());

  let scenario = 'auto-l2';
  let postCount = 0;
  const relay = await startFakeRelay(t, async (req, res, info) => {
    if (req.method === 'GET' && req.url.startsWith('/v1/responses/')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'not_found', message: 'resume unsupported' } }));
      return;
    }
    postCount += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders?.();

    if (scenario === 'auto-l2' && postCount === 1) {
      res.write(`data: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: 'resp_fi1_auto' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 1, delta: '第一部分分析：核心架构边界已经校验完成。' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 2, delta: '第二部分结论：需要加强锁机制与锚点去重' })}\n\n`);
      setTimeout(() => res.destroy(), 20);
      return;
    }
    if (scenario === 'auto-l2' && postCount === 2) {
      // Verify continuation request contains the trailing anchor from attempt 1
      const lastUserText = info.body?.input?.at(-1)?.content?.[0]?.text || '';
      assert.match(lastUserText, /锁机制与锚点去重/);
      // Deliberately repeat trailing anchor text so mergeContinuationText must deduplicate it seamlessly
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '锁机制与锚点去重，并补充最终审计收口：全部通过。' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 50, output_tokens: 30, total_tokens: 80 } } })}\n\n`);
      res.end();
      return;
    }

    if (scenario === 'manual-half') {
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '半截保存正文：边界校验已完成' })}\n\n`);
      setTimeout(() => res.destroy(), 20);
      return;
    }
    if (scenario === 'manual-continue') {
      const lastUserText = info.body?.input?.at(-1)?.content?.[0]?.text || '';
      assert.match(lastUserText, /补充最终结论/);
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '校验已完成，手动续写收尾成功！' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 } } })}\n\n`);
      res.end();
    }
  });

  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    sqliteStore: store,
    enableBackgroundResume: true,
    retryDelaysMs: [20, 40],
    idleTimeoutMs: 5_000,
    resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: relay.fetchImpl,
  });
  t.after(() => bridge.close());
  await bridge.init();
  const bv = await bridge.setEnabled({ enabled: true });
  const { rawToken } = await bridge.createToken({ name: 'FI1-Tester', dailyLimit: 20 });

  // 1a. Automatic L0(404) -> L2 anchor continuation with exact overlap deduplication
  const autoRes = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: '请执行深度架构审计' },
  });
  assert.equal(autoRes.status, 200, `expected 200 after L2 auto-continue, got ${autoRes.status}: ${autoRes.text}`);
  assert.equal(
    autoRes.body.text,
    '第一部分分析：核心架构边界已经校验完成。第二部分结论：需要加强锁机制与锚点去重，并补充最终审计收口：全部通过。',
  );
  const l0Evt = autoRes.body.retryHistory.find(e => e.layer === 'L0' && e.action === 'resume_unsupported');
  const l2Evt = autoRes.body.retryHistory.find(e => e.layer === 'L2');
  assert.ok(l0Evt && l0Evt.httpStatus === 404, 'retryHistory must record L0 404 fallback');
  assert.ok(l2Evt, 'retryHistory must record L2 continuation');
  assert.equal(l2Evt.dedupOverlapChars, '锁机制与锚点去重'.length);
  assert.equal(bridge.inFlight, 0);

  // 1b. autoContinue: false preserves partialText + continuationId in SQLite, then continue_readonly_job completes via MCP
  scenario = 'manual-half';
  const halfRes = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: '只吐半截不要自动续写', autoContinue: false },
  });
  assert.equal(halfRes.status, 502);
  assert.equal(halfRes.body.error.code, 'UPSTREAM_STREAM_DISCONNECTED');
  assert.equal(halfRes.body.error.partialText, '半截保存正文：边界校验已完成');
  const savedJobId = halfRes.body.error.jobId;
  const savedContId = halfRes.body.error.continuationId;
  assert.match(savedJobId, /^rjob_/);
  assert.match(savedContId, /^cont_/);

  const dbRow = store.getBridgeJob(savedJobId);
  assert.equal(dbRow.partialText, '半截保存正文：边界校验已完成');
  assert.equal(dbRow.continuationId, savedContId);

  scenario = 'manual-continue';
  const mcp = spawnMcpClient(t, { baseUrl: bv.baseUrl, token: rawToken });
  await mcp.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fi1', version: '1.0' } });
  const contRpc = await mcp.rpc(2, 'tools/call', {
    name: 'continue_readonly_job',
    arguments: { jobId: savedJobId, continuationId: savedContId, extraInstruction: '补充最终结论' },
  });
  assert.equal(contRpc.result.isError, false, contRpc.result.content[0].text);
  const contPayload = JSON.parse(contRpc.result.content[0].text);
  assert.equal(contPayload.status, 'completed');
  assert.equal(contPayload.parentJobId, savedJobId);
  assert.equal(contPayload.text, '半截保存正文：边界校验已完成，手动续写收尾成功！');
  assert.equal(contPayload.retryHistory.find(e => e.layer === 'L2')?.dedupOverlapChars, '校验已完成'.length);
});

// ============================================================================
// FI-2: response.completed hang <=2s latch + tail RST immunity + mid-stream RST classification
// ============================================================================
test('FI-2: response.completed latches within bounded drain timeout, survives tail RST, and classifies pure mid-stream RST as UPSTREAM_STREAM_DISCONNECTED', { timeout: 25_000 }, async t => {
  const runtimeDir = await testDirectory(t);
  const store = await new SqliteStore(runtimeDir, { enableDailyBackup: false }).init();
  t.after(() => store.close());

  const holdTimers = new Set();
  t.after(() => { for (const id of holdTimers) clearTimeout(id); });

  let mode = 'completed-hang';
  const relay = await startFakeRelay(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders?.();
    if (mode === 'completed-hang') {
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '完整答案-已计费' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 } } })}\n\n`);
      // Deliberately hang 30s without closing TCP (hermes-agent#103864 bug!)
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 30_000);
        timer.unref?.();
        holdTimers.add(timer);
        res.once('close', () => { clearTimeout(timer); holdTimers.delete(timer); resolve(); });
      });
      return;
    }
    if (mode === 'completed-tail-rst') {
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '尾流RST免疫正文' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 12, output_tokens: 18, total_tokens: 30 } } })}\n\n`);
      setTimeout(() => res.destroy(), 20);
      return;
    }
    // pure mid-stream RST without response.completed
    res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '纯半截断流内容' })}\n\n`);
    setTimeout(() => res.destroy(), 20);
  });

  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    sqliteStore: store,
    completedDrainTimeoutMs: 250,
    idleTimeoutMs: 5_000,
    enableBackgroundResume: false,
    maxL1Retries: 0,
    maxL2Continuations: 0,
    resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: relay.fetchImpl,
  });
  t.after(() => bridge.close());
  await bridge.init();
  const bv = await bridge.setEnabled({ enabled: true });
  const { rawToken } = await bridge.createToken({ name: 'FI2-Tester', dailyLimit: 20 });

  // 2a. Completed + 30s hang -> returns 200 within bounded drain timeout and closes upstream socket!
  mode = 'completed-hang';
  const t0 = Date.now();
  const hangRes = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'completed then hang' },
  });
  const elapsed = Date.now() - t0;
  assert.equal(hangRes.status, 200);
  assert.equal(hangRes.body.text, '完整答案-已计费');
  assert.equal(hangRes.body.usage.totalTokens, 60);
  assert.ok(elapsed < 1500, `must return promptly within completedDrainTimeoutMs, took ${elapsed}ms`);
  await waitFor(() => relay.state.active === 0, 2000);
  assert.equal(bridge.inFlight, 0);

  // 2b. Completed + 20ms TCP RST -> immune to tail RST, returns 200!
  mode = 'completed-tail-rst';
  const rstOkRes = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'completed then tail rst' },
  });
  assert.equal(rstOkRes.status, 200);
  assert.equal(rstOkRes.body.text, '尾流RST免疫正文');
  assert.equal(rstOkRes.body.usage.totalTokens, 30);

  // 2c. Pure mid-stream RST without completion -> 502 UPSTREAM_STREAM_DISCONNECTED (NEVER UPSTREAM_INVALID_RESPONSE) + SQLite partial_text!
  mode = 'pure-rst';
  const dropRes = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'mid stream rst only', autoContinue: false },
  });
  assert.equal(dropRes.status, 502);
  assert.equal(dropRes.body.error.code, 'UPSTREAM_STREAM_DISCONNECTED');
  assert.notEqual(dropRes.body.error.code, 'UPSTREAM_INVALID_RESPONSE');
  const dbJob = store.getBridgeJob(dropRes.body.error.jobId);
  assert.equal(dbJob.partialText, '纯半截断流内容');
  assert.ok(dbJob.continuationId, 'interrupted/disconnected partial job must carry continuationId');
});

// ============================================================================
// FI-3: L1 backoff self-heal (503 -> 429 Retry-After:0 -> 200, quota +1)
//       + zero retries on all non-retryable codes (402, insufficient_quota, 400, 401, 403, 422, context_length_exceeded)
// ============================================================================
test('FI-3: L1 self-heals 503->429->200 charging quota only once, and strictly does 0 retries on 402/quota/400/401/403/422/context_length', { timeout: 25_000 }, async t => {
  const runtimeDir = await testDirectory(t);
  let mode = 'heal-seq';
  let seqStep = 0;
  let hitsThisCase = 0;

  const relay = await startFakeRelay(t, async (_req, res) => {
    hitsThisCase += 1;
    if (mode === 'heal-seq') {
      seqStep += 1;
      if (seqStep === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'server_error', message: 'temporarily unavailable' } }));
        return;
      }
      if (seqStep === 2) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'L1退避自愈成功' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { total_tokens: 42 } } })}\n\n`);
      res.end();
      return;
    }
    if (mode === 'silent-drop-then-ok') {
      if (hitsThisCase === 1) {
        res.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ output_text: '静默断连自愈成功', usage: { total_tokens: 15 } }));
      return;
    }
    const nonRetryMap = {
      'http-402': [402, { error: { code: 'payment_required', message: 'no credit' } }],
      'quota-429': [429, { error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'quota exhausted' } }],
      'http-400': [400, { error: { type: 'invalid_request_error', message: 'malformed prompt' } }],
      'http-401': [401, { error: { type: 'authentication_error', message: 'bad api key' } }],
      'http-403': [403, { error: { type: 'permission_error', message: 'forbidden' } }],
      'http-422': [422, { error: { type: 'invalid_request_error', message: 'unprocessable' } }],
      'ctx-len': [400, { error: { code: 'context_length_exceeded', type: 'invalid_request_error', message: 'too many tokens' } }],
    };
    const [status, body] = nonRetryMap[mode];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });

  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    retryDelaysMs: [30, 60],
    maxL1Retries: 2,
    idleTimeoutMs: 5_000,
    resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: relay.fetchImpl,
  });
  t.after(() => bridge.close());
  await bridge.init();
  const bv = await bridge.setEnabled({ enabled: true });
  const { rawToken } = await bridge.createToken({ name: 'FI3-Tester', dailyLimit: 50 });

  // 3a. 503 -> 429(Retry-After: 0) -> 200 self-heal, daily quota +1 only!
  mode = 'heal-seq';
  seqStep = 0;
  hitsThisCase = 0;
  const healed = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'self heal 503 and 429' },
  });
  assert.equal(healed.status, 200);
  assert.equal(healed.body.text, 'L1退避自愈成功');
  assert.equal(hitsThisCase, 3);
  assert.equal(bridge.view().tokens[0].usedToday, 1, 'L1 retries MUST charge daily quota only once');
  const l1Entries = healed.body.retryHistory.filter(e => e.layer === 'L1');
  assert.equal(l1Entries.length, 2);
  assert.equal(l1Entries[0].httpStatus, 503);
  assert.equal(l1Entries[1].httpStatus, 429);
  assert.ok(l1Entries[1].delayMs >= 200 && l1Entries[1].delayMs <= 5000, `Retry-After must be clamped to [200,5000]ms, got ${l1Entries[1].delayMs}`);

  // 3b. Silent pre-output disconnect -> L1 self-heal, quota +1 only (now 2 total)
  mode = 'silent-drop-then-ok';
  hitsThisCase = 0;
  const healedDrop = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'silent pre-output drop' },
  });
  assert.equal(healedDrop.status, 200);
  assert.equal(healedDrop.body.text, '静默断连自愈成功');
  assert.equal(hitsThisCase, 2);
  assert.equal(bridge.view().tokens[0].usedToday, 2);

  // 3c. Every non-retryable error MUST hit upstream strictly ONCE (0 retries!)
  for (const [caseKey, expectedStatus, expectedCode] of [
    ['http-402', 402, 'UPSTREAM_QUOTA_EXCEEDED'],
    ['quota-429', 402, 'UPSTREAM_QUOTA_EXCEEDED'],
    ['http-400', 502, 'UPSTREAM_ERROR'],
    ['http-401', 502, 'UPSTREAM_ERROR'],
    ['http-403', 502, 'UPSTREAM_ERROR'],
    ['http-422', 502, 'UPSTREAM_ERROR'],
    ['ctx-len', 502, 'UPSTREAM_ERROR'],
  ]) {
    mode = caseKey;
    hitsThisCase = 0;
    const res = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      body: { prompt: `non-retryable ${caseKey}` },
    });
    assert.equal(res.status, expectedStatus, `${caseKey}: expected HTTP ${expectedStatus}, got ${res.status}`);
    assert.equal(res.body.error.code, expectedCode, `${caseKey}: expected code ${expectedCode}, got ${res.body.error.code}`);
    assert.equal(hitsThisCase, 1, `${caseKey} MUST NEVER retry (expected 1 upstream hit, got ${hitsThisCase})`);
  }
});

// ============================================================================
// FI-4: Cross-restart SQLite job recovery + zero secrets + cross-token 403
//       + MCP single-flight autostart backoff (zero ECONNREFUSED)
//       + dynamic notifications/tools/list_changed
// ============================================================================
test('FI-4: Cross-restart SQLite recovery & continue, single-flight MCP autostart backoff zero ECONNREFUSED, and notifications/tools/list_changed', { timeout: 30_000 }, async t => {
  // --- 4a. Daemon/Bridge restart recovers interrupted job from SQLite with zero secret leakage ---
  const runtimeDir = await testDirectory(t);
  const store = await new SqliteStore(runtimeDir, { enableDailyBackup: false }).init();
  t.after(() => store.close());

  const holdTimers = new Set();
  t.after(() => { for (const id of holdTimers) clearTimeout(id); });
  let phase = 'before-restart';

  const relay = await startFakeRelay(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders?.();
    if (phase === 'before-restart') {
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: `重启前已吐半截正文-key=${MOCK_UPSTREAM_KEY}-断点` })}\n\n`);
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 30_000);
        timer.unref?.();
        holdTimers.add(timer);
        res.once('close', () => { clearTimeout(timer); holdTimers.delete(timer); resolve(); });
      });
      return;
    }
    res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '断点-重启后续写完成！' })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { total_tokens: 33 } } })}\n\n`);
    res.end();
  });

  const bridge1 = new LocalBridge(runtimeDir, {
    port: 0,
    sqliteStore: store,
    idleTimeoutMs: 10_000,
    resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: relay.fetchImpl,
  });
  await bridge1.init();
  const bv1 = await bridge1.setEnabled({ enabled: true });
  const tokA = await bridge1.createToken({ name: 'OwnerA', dailyLimit: 20 });
  const tokB = await bridge1.createToken({ name: 'OtherB', dailyLimit: 20 });

  const started = await reqRaw(`${bv1.baseUrl}/v1/readonly/jobs`, {
    method: 'POST',
    token: tokA.rawToken,
    body: { prompt: '跨重启持久化测试' },
  });
  assert.equal(started.status, 202);
  const jobId = started.body.jobId;
  await waitForAsync(() => bridge1.readonlyJobs.get(jobId)?.partialText?.includes('重启前已吐半截正文'), 4000);

  // Close bridge1 cleanly (simulating daemon restart: purgeHistory=false -> SQLite retains interrupted job!)
  await bridge1.close();

  // Start bridge2 against the SAME runtimeDir & SAME SqliteStore
  phase = 'after-restart';
  let dynamicTools = [...BRIDGE_MCP_TOOLS];
  const bridge2 = new LocalBridge(runtimeDir, {
    port: 0,
    sqliteStore: store,
    idleTimeoutMs: 10_000,
    getMcpTools: () => dynamicTools,
    resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: relay.fetchImpl,
  });
  t.after(() => bridge2.close());
  await bridge2.init();
  const bv2 = bridge2.view();
  assert.equal(bv2.listening, true);

  // Cross-token GET and continue MUST return 403!
  const crossGet = await reqRaw(`${bv2.baseUrl}/v1/readonly/jobs/${jobId}`, { token: tokB.rawToken });
  assert.equal(crossGet.status, 403);
  const crossCont = await reqRaw(`${bv2.baseUrl}/v1/readonly/jobs/${jobId}/continue`, { method: 'POST', token: tokB.rawToken, body: {} });
  assert.equal(crossCont.status, 403);

  // Owner Token A retrieves persisted interrupted job + partialText + continuationId
  const ownerGet = await reqRaw(`${bv2.baseUrl}/v1/readonly/jobs/${jobId}`, { token: tokA.rawToken });
  assert.equal(ownerGet.status, 200);
  assert.equal(ownerGet.body.status, 'interrupted');
  assert.match(ownerGet.body.partialText, /重启前已吐半截正文/);
  assert.equal(ownerGet.body.partialText.includes(MOCK_UPSTREAM_KEY), false, 'persisted partialText must redact secret');
  assert.match(ownerGet.body.continuationId, /^cont_/);

  // Verify raw SQLite database file contains ZERO raw relay API key or raw bridge tokens
  store.checkpoint('TRUNCATE');
  const rawDbBytes = await fs.readFile(path.join(runtimeDir, SQLITE_DB_FILE));
  assert.equal(rawDbBytes.includes(Buffer.from(MOCK_UPSTREAM_KEY)), false, 'SQLite must never persist raw upstream key');
  assert.equal(rawDbBytes.includes(Buffer.from(tokA.rawToken)), false, 'SQLite must never persist raw bridge token');

  // Owner Token A finishes continuation via MCP continue_readonly_job + tests notifications/tools/list_changed!
  const mcp2 = spawnMcpClient(t, { baseUrl: bv2.baseUrl, token: tokA.rawToken });
  const init2 = await mcp2.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fi4', version: '1.0' } });
  assert.equal(init2.result.capabilities?.tools?.listChanged, true);

  const listV1 = await mcp2.rpc(2, 'tools/list');
  assert.equal(listV1.result.tools.length, 10);

  const contCall = await mcp2.rpc(3, 'tools/call', {
    name: 'continue_readonly_job',
    arguments: { jobId, continuationId: ownerGet.body.continuationId },
  });
  assert.equal(contCall.result.isError, false);
  const contData = JSON.parse(contCall.result.content[0].text);
  assert.equal(contData.status, 'completed');
  assert.match(contData.text, /重启前已吐半截正文.*断点-重启后续写完成！/);

  // --- 4c. Dynamic backend tool change triggers notifications/tools/list_changed without restarting MCP ---
  dynamicTools = [
    ...BRIDGE_MCP_TOOLS,
    { name: 'synthetic_hot_tool', description: '热更新探测工具', inputSchema: { type: 'object', properties: {} } },
  ];
  const notifsBefore = mcp2.notifications.length;
  const triggerRes = await mcp2.rpc(4, 'tools/call', { name: 'list_models', arguments: {} });
  assert.equal(triggerRes.result.isError, false);
  await waitFor(
    () => mcp2.notifications.slice(notifsBefore).some(n => n.method === 'notifications/tools/list_changed'),
    3000,
  );
  const listV2 = await mcp2.rpc(5, 'tools/list');
  assert.equal(listV2.result.tools.length, 11);
  assert.ok(listV2.result.tools.some(tool => tool.name === 'synthetic_hot_tool'));

  // --- 4b. MCP single-flight autostart + exponential backoff zero ECONNREFUSED on 3 concurrent requests ---
  const bootDir = await testDirectory(t);
  const freePort = await allocateFreePort();
  const bootToken = 'tc_loc_fi4_autostart_synthetic_token_9876543210';
  const spawnsLog = path.join(bootDir, 'spawns.log');
  const pidFile = path.join(bootDir, 'daemon.pid');
  const fakeDaemonScript = path.join(bootDir, 'test-autostart-daemon.mjs');
  const launcherFile = path.join(bootDir, 'launcher.json');

  await fs.writeFile(fakeDaemonScript, [
    "import fs from 'node:fs';",
    "import http from 'node:http';",
    `const PORT = ${freePort};`,
    `const TOKEN = ${JSON.stringify(bootToken)};`,
    `fs.appendFileSync(${JSON.stringify(spawnsLog)}, process.pid + '\\n');`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    'const tools = [{ name: "list_models", description: "models", inputSchema: { type: "object", properties: {} } }];',
    'const ver = "bootv10000000001";',
    'setTimeout(() => {',
    '  const srv = http.createServer(async (req, res) => {',
    '    for await (const _ of req) {}',
    '    const hdrs = { "Content-Type": "application/json", "X-TheCode-Tools-Version": ver };',
    '    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401, hdrs); res.end(JSON.stringify({ ok: false })); return; }',
    '    if (req.url === "/v1/health") { res.writeHead(200, hdrs); res.end(JSON.stringify({ ok: true, toolsVersion: ver })); return; }',
    '    if (req.url === "/v1/mcp/tools") { res.writeHead(200, hdrs); res.end(JSON.stringify({ ok: true, toolsVersion: ver, tools })); return; }',
    '    res.writeHead(200, hdrs); res.end(JSON.stringify({ ok: true, text: JSON.stringify({ ok: true, booted: true }) }));',
    '  });',
    '  srv.listen(PORT, "127.0.0.1");',
    '  setTimeout(() => process.exit(0), 20_000).unref();',
    '}, 220);',
  ].join('\n'), 'utf8');

  await fs.writeFile(launcherFile, JSON.stringify({
    schema: 1,
    mode: 'node-daemon',
    execPath: process.execPath,
    args: [fakeDaemonScript],
    envFlags: {},
    dataRoot: bootDir,
    port: freePort,
    updatedAt: new Date().toISOString(),
  }, null, 2), 'utf8');

  t.after(async () => {
    try {
      const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
      if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid);
    } catch {}
  });

  const mcpBoot = spawnMcpClient(t, {
    baseUrl: `http://127.0.0.1:${freePort}`,
    token: bootToken,
    extraEnv: {
      THECODE_LOCAL_AUTOSTART: '1',
      THECODE_LOCAL_LAUNCHER: launcherFile,
      THECODE_LOCAL_BOOT_TIMEOUT_MS: '8000',
    },
  });
  await mcpBoot.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'boot', version: '1.0' } });

  // Fire 3 concurrent requests while nothing is listening on freePort yet!
  const [r1, r2, r3] = await Promise.all([
    mcpBoot.rpc(10, 'tools/list'),
    mcpBoot.rpc(11, 'tools/call', { name: 'list_models', arguments: {} }),
    mcpBoot.rpc(12, 'tools/call', { name: 'list_models', arguments: {} }),
  ]);
  assert.equal(r1.result.tools[0].name, 'list_models');
  assert.equal(r2.result.isError, false);
  assert.equal(r3.result.isError, false);
  const spawnLines = (await fs.readFile(spawnsLog, 'utf8')).trim().split(/\r?\n/).filter(Boolean);
  assert.equal(spawnLines.length, 1, `single-flight bootPromise must spawn daemon exactly ONCE, got ${spawnLines.length}`);

  // Also verify TheCodeDaemon optional LocalBridge hosting + launcher.json + runtime-snapshot compatibility
  const daemonDir = await testDirectory(t);
  const daemon = new TheCodeDaemon({
    dataRoot: daemonDir,
    clientRoot: CLIENT_ROOT,
    port: 0,
    manageRuntimeLock: false,
    enableHttpServer: false,
    enableLocalBridge: true,
    localBridgePort: 0,
    localBridgeOptions: {
      background: true,
      launcherSpec: {
        mode: 'node-daemon',
        execPath: process.execPath,
        args: [path.join(CLIENT_ROOT, 'src', 'v3', 'daemon-entry.mjs'), '--data-root', daemonDir],
        envFlags: {},
        dataRoot: daemonDir,
      },
    },
  });
  await daemon.start();
  assert.equal(daemon.info().localBridge.listening, true);
  const launcherWritten = JSON.parse(await fs.readFile(path.join(daemonDir, 'bridge', 'launcher.json'), 'utf8'));
  assert.equal(launcherWritten.schema, 1);
  assert.equal(launcherWritten.port, daemon.localBridge.actualPort);
  await daemon.stop();

  // Snapshot excludes bridge/launcher.json, components/, and handles non-empty extensions/
  await fs.mkdir(path.join(daemonDir, 'components'), { recursive: true });
  await fs.writeFile(path.join(daemonDir, 'components', 'cache.bin'), 'stub', 'utf8');
  await fs.mkdir(path.join(daemonDir, 'extensions'), { recursive: true });
  await fs.writeFile(path.join(daemonDir, 'extensions', 'bai-mcp.json'), JSON.stringify({ schema: 1, revision: 0, servers: [] }), 'utf8');
  const snapOut = await testDirectory(t);
  const snap = await createRuntimeSnapshot({ runtimeRoot: daemonDir, destination: path.join(snapOut, 'snap') });
  assert.ok(snap.manifest.excluded.some(e => e.path === 'bridge/launcher.json'));
  assert.ok(snap.manifest.excluded.some(e => e.path === 'components'));
  assert.ok(snap.manifest.files.some(f => f.path === 'extensions/bai-mcp.json'));
});

// ============================================================================
// FI-5: Sync wait window -> still_running + jobId (never aborts upstream)
//       + L0 background:true + starting_after zero-loss resume
//       + L0 400 unsupported cache auto-downgrade
// ============================================================================
test('FI-5: Sync wait window returns still_running+jobId cleanly, L0 starting_after resumes zero-loss, and unsupported background:true caches downgrade', { timeout: 25_000 }, async t => {
  // --- 5a. Sync wait window downgrade to still_running + jobId ---
  {
    const dir = await testDirectory(t);
    const store = await new SqliteStore(dir, { enableDailyBackup: false }).init();
    t.after(() => store.close());

    const relay = await startFakeRelay(t, async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders?.();
      await new Promise(r => setTimeout(r, 40));
      if (res.destroyed) return;
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '前段思考-' })}\n\n`);
      await new Promise(r => setTimeout(r, 450));
      if (res.destroyed) return;
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '最终完整结论！' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { total_tokens: 88 } } })}\n\n`);
      res.end();
    });

    const bridge = new LocalBridge(dir, {
      port: 0,
      sqliteStore: store,
      syncWaitTimeoutMs: 250,
      idleTimeoutMs: 5_000,
      resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
      fetchImpl: relay.fetchImpl,
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'FI5-SyncWindow', dailyLimit: 20 });

    const mcp = spawnMcpClient(t, { baseUrl: bv.baseUrl, token: rawToken });
    await mcp.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fi5', version: '1.0' } });

    const t0 = Date.now();
    const askRes = await mcp.rpc(2, 'tools/call', {
      name: 'ask_readonly',
      arguments: { prompt: 'long reasoning beyond sync window' },
    });
    const elapsed = Date.now() - t0;
    assert.equal(askRes.result.isError, false);
    assert.ok(elapsed < 1000, `sync window should return ~250ms, took ${elapsed}ms`);
    const handle = JSON.parse(askRes.result.content[0].text);
    assert.equal(handle.status, 'still_running');
    assert.match(handle.jobId, /^rjob_/);
    assert.match(handle.partialText, /前段思考-/);
    assert.ok(handle.hint);
    assert.equal(relay.state.aborted, 0, 'exceeding sync wait window MUST NOT abort upstream!');

    // Poll via get_readonly_job until background task completes
    let finalJob = null;
    let seq = 10;
    await waitForAsync(async () => {
      const r = await mcp.rpc(++seq, 'tools/call', { name: 'get_readonly_job', arguments: { jobId: handle.jobId } });
      finalJob = JSON.parse(r.result.content[0].text);
      return finalJob.status === 'completed';
    }, 5000);
    assert.equal(finalJob.text, '前段思考-最终完整结论！');
    assert.equal(finalJob.usage.totalTokens, 88);
    assert.equal(bridge.inFlight, 0);
  }

  // --- 5b. L0 background:true + starting_after=3 zero-loss resume & deduplication ---
  {
    const dir = await testDirectory(t);
    let resumeGetUrl = null;
    const relay = await startFakeRelay(t, async (req, res, info) => {
      if (req.method === 'POST' && req.url === '/v1/responses') {
        assert.equal(info.body.background, true);
        assert.equal(info.body.store, true);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.flushHeaders?.();
        res.write(`data: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: 'resp_l0_99' } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 1, delta: 'A-' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 2, delta: 'B-' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 3, delta: 'C-' })}\n\n`);
        setTimeout(() => res.destroy(), 20);
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/v1/responses/resp_l0_99')) {
        resumeGetUrl = req.url;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.flushHeaders?.();
        // Deliberately replay seq 2 and 3 to prove skipUpToSeq deduplication!
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 2, delta: 'B-' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 3, delta: 'C-' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 4, delta: 'D-' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', sequence_number: 5, delta: 'E' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.completed', sequence_number: 6, response: { id: 'resp_l0_99', status: 'completed', usage: { total_tokens: 55 } } })}\n\n`);
        res.end();
      }
    });

    const bridge = new LocalBridge(dir, {
      port: 0,
      enableBackgroundResume: true,
      idleTimeoutMs: 5_000,
      resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
      fetchImpl: relay.fetchImpl,
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'FI5-L0', dailyLimit: 20 });

    const res = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      body: { prompt: 'L0 cursor resume test' },
    });
    assert.equal(res.status, 200);
    assert.equal(resumeGetUrl, '/v1/responses/resp_l0_99?stream=true&starting_after=3');
    assert.equal(res.body.text, 'A-B-C-D-E', 'L0 starting_after resume must deduplicate seq<=3 with zero loss');
    assert.ok(res.body.retryHistory.some(e => e.layer === 'L0' && e.action === 'resume_stream' && e.startingAfter === 3));
  }

  // --- 5c. Relay rejecting background:true with 400 caches downgrade so 2nd request omits background ---
  {
    const dir = await testDirectory(t);
    const seenBodies = [];
    const relay = await startFakeRelay(t, async (_req, res, info) => {
      seenBodies.push(info.body);
      if (info.body?.background === true) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'unsupported_parameter', param: 'background', message: 'background is not supported' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ output_text: `DOWNGRADE_OK_${seenBodies.length}`, usage: { total_tokens: 10 } }));
    });

    const bridge = new LocalBridge(dir, {
      port: 0,
      enableBackgroundResume: true,
      resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
      fetchImpl: relay.fetchImpl,
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'FI5-Downgrade', dailyLimit: 20 });

    const req1 = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, { method: 'POST', token: rawToken, body: { prompt: 'first' } });
    assert.equal(req1.status, 200);
    assert.equal(req1.body.text, 'DOWNGRADE_OK_2');
    assert.equal(seenBodies[0].background, true);
    assert.equal(seenBodies[1].background, undefined);
    assert.equal(seenBodies[1].store, false);
    assert.ok(req1.body.retryHistory.some(e => e.layer === 'L0' && e.action === 'downgrade_background'));

    // Second request MUST NOT send background:true (uses cached unsupported state, 1 hit only)
    const req2 = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, { method: 'POST', token: rawToken, body: { prompt: 'second' } });
    assert.equal(req2.status, 200);
    assert.equal(seenBodies.length, 3);
    assert.equal(seenBodies[2].background, undefined);
    assert.equal(seenBodies[2].store, false);
  }
});

// ============================================================================
// FI-6: Millisecond notifications/cancelled kills upstream (zero orphan billing)
//       + DirectoryGrants trusted roots whitelist, hard blacklist, symlink/pseudo-prefix/full block
//       + headless/tray instant 403 NEEDS_PROJECT_GRANT (<200ms, never hangs 60s)
// ============================================================================
test('FI-6: Mid-stream notifications/cancelled kills upstream with zero orphans, and DirectoryGrants enforces whitelist/blacklist/headless-tray instant NEEDS_PROJECT_GRANT', { timeout: 25_000 }, async t => {
  // --- 6a. Mid-stream notifications/cancelled kills upstream promptly with ZERO L2 orphan continuation ---
  {
    const dir = await testDirectory(t);
    const holdTimers = new Set();
    t.after(() => { for (const id of holdTimers) clearTimeout(id); });

    const relay = await startFakeRelay(t, async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders?.();
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '正在吐字中-准备取消' })}\n\n`);
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 30_000);
        timer.unref?.();
        holdTimers.add(timer);
        res.once('close', () => { clearTimeout(timer); holdTimers.delete(timer); resolve(); });
      });
    });

    const bridge = new LocalBridge(dir, {
      port: 0,
      idleTimeoutMs: 10_000,
      resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
      fetchImpl: relay.fetchImpl,
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'FI6-Cancel', dailyLimit: 20 });

    const mcp = spawnMcpClient(t, { baseUrl: bv.baseUrl, token: rawToken });
    await mcp.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fi6', version: '1.0' } });

    mcp.writeMsg({
      jsonrpc: '2.0',
      id: 77,
      method: 'tools/call',
      params: { name: 'ask_readonly', arguments: { prompt: 'stream then cancel mid-output' }, _meta: { progressToken: 'pt-77' } },
    });
    await waitFor(() => relay.state.active === 1 && bridge.inFlight === 1, 4000);

    const cancelStart = Date.now();
    mcp.writeMsg({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 77, reason: 'stop billing' } });
    await waitFor(() => relay.state.active === 0 && bridge.inFlight === 0, 2000);
    const cancelMs = Date.now() - cancelStart;
    assert.ok(cancelMs < 1000, `cancel must kill upstream rapidly, took ${cancelMs}ms`);
    assert.ok(relay.state.aborted >= 1);

    // Wait briefly and verify ZERO orphan continuation requests were fired & ZERO stdout reply for id=77
    await new Promise(r => setTimeout(r, 120));
    assert.equal(relay.state.requests.length, 1, 'cancelled request MUST NOT spawn orphan L1/L2 retries');
    const pingRes = await mcp.rpc(78, 'ping');
    assert.deepEqual(pingRes.result, {});
    assert.equal(mcp.responses.has(mcp.idKey(77)), false, 'cancelled request must produce zero stdout reply');
  }

  // --- 6b. DirectoryGrants trusted root whitelist, hard blacklist, symlink/pseudo-prefix/full block, headless/tray instant NEEDS_PROJECT_GRANT ---
  {
    let uiMode = 'headless';
    const trayNotifications = [];
    const { host, root, settings } = await testHost(t, {
      localBridgePort: 0,
      enableDirectoryGrant: true,
      directoryGrantTimeoutMs: 60_000, // 60s timeout proves headless/tray never waits!
      directoryGrantGetUiMode: () => uiMode,
      directoryGrantOnNotification: info => {
        trayNotifications.push(info);
        return true;
      },
    });
    await host.invoke('configure', { ...settings, executionMode: 'project' });
    await host.invoke('connect');
    await host.invoke('localBridgeSetEnabled', { enabled: true });
    const projToken = await host.invoke('localBridgeCreateToken', { name: 'FI6-Proj', scope: 'project', dailyLimit: 50 });
    const fullToken = await host.invoke('localBridgeCreateToken', { name: 'FI6-Full', scope: 'full', dailyLimit: 50 });
    const baseUrl = (await host.invoke('localBridgeGetState')).baseUrl;

    const sandboxBase = await testDirectory(t);
    const trustedRoot = path.join(sandboxBase, 'Projects');
    const trustedSub = path.join(trustedRoot, 'app-alpha');
    const evilSibling = path.join(sandboxBase, 'ProjectsEvil');
    const outsideDir = path.join(sandboxBase, 'OtherDir');
    const dotSshInside = path.join(trustedRoot, '.ssh');
    const linkedInside = path.join(trustedRoot, 'linked-outside');
    await fs.mkdir(trustedSub, { recursive: true });
    await fs.mkdir(evilSibling, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(dotSshInside, { recursive: true });
    await fs.symlink(outsideDir, linkedInside, process.platform === 'win32' ? 'junction' : 'dir');

    // Configure trusted workspace root via localBridgeSetTrustedRoots
    const updatedBridge = await host.invoke('localBridgeSetTrustedRoots', { roots: [trustedRoot] });
    assert.equal(updatedBridge.trustedWorkspaceRoots.length, 1);

    // 1) Whitelisted subdirectory with read-only / project auto-grants rapidly (<200ms grant, 201 dispatch)
    const tGrant0 = Date.now();
    const okSub = await reqRaw(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      token: projToken.rawToken,
      body: { projectPath: trustedSub, prompt: 'trusted subdir ok', permission: 'read-only' },
    });
    assert.equal(okSub.status, 201, `expected 201 auto-grant for trusted subdir, got ${okSub.status}: ${okSub.text}`);
    assert.equal(host.state().directoryGrants.length, 0);
    await waitFor(() => !host.runningTurns.has(okSub.body.threadId), 4000);
    assert.ok(Date.now() - tGrant0 < 4000);

    // 2) Pseudo-prefix sibling (ProjectsEvil) MUST NOT match Projects -> instant 403 NEEDS_PROJECT_GRANT in headless!
    const tEvil = Date.now();
    const evilRes = await reqRaw(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      token: projToken.rawToken,
      body: { projectPath: evilSibling, prompt: 'pseudo prefix attack', permission: 'read-only' },
    });
    assert.equal(evilRes.status, 403);
    assert.equal(evilRes.body.error.code, 'NEEDS_PROJECT_GRANT');
    assert.equal(evilRes.body.error.notified, false);
    assert.ok(Date.now() - tEvil < 500, 'headless un-whitelisted path must fail fast (<500ms), never hang 60s');

    // 3) Symlink/junction inside trustedRoot MUST be blocked immediately (403, NOT NEEDS_PROJECT_GRANT auto-bypass)
    const linkRes = await reqRaw(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      token: projToken.rawToken,
      body: { projectPath: linkedInside, prompt: 'symlink escape', permission: 'read-only' },
    });
    assert.equal(linkRes.status, 403);

    // 4) Protected segment .ssh inside trustedRoot AND runtimeRoot MUST be rejected immediately (403)
    const sshRes = await reqRaw(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      token: projToken.rawToken,
      body: { projectPath: dotSshInside, prompt: 'read ssh', permission: 'read-only' },
    });
    assert.equal(sshRes.status, 403);
    assert.notEqual(sshRes.body.error.code, 'NEEDS_PROJECT_GRANT');

    const rtRes = await reqRaw(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      token: projToken.rawToken,
      body: { projectPath: root, prompt: 'read runtime', permission: 'read-only' },
    });
    assert.equal(rtRes.status, 403);
    assert.notEqual(rtRes.body.error.code, 'NEEDS_PROJECT_GRANT');

    // 5) permission: 'full' MUST NEVER auto-grant even inside trustedRoot!
    const fullRes = await reqRaw(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      token: fullToken.rawToken,
      body: { projectPath: trustedSub, prompt: 'full access inside trusted root', permission: 'full' },
    });
    assert.equal(fullRes.status, 403);
    assert.equal(fullRes.body.error.code, 'NEEDS_PROJECT_GRANT');

    // 6) Tray mode on un-whitelisted outsideDir -> instant 403 NEEDS_PROJECT_GRANT + exactly 1 notification!
    uiMode = 'tray';
    const tTray = Date.now();
    const trayRes = await reqRaw(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      token: projToken.rawToken,
      body: { projectPath: outsideDir, prompt: 'tray mode grant check', permission: 'read-only' },
    });
    assert.equal(trayRes.status, 403);
    assert.equal(trayRes.body.error.code, 'NEEDS_PROJECT_GRANT');
    assert.equal(trayRes.body.error.notified, true);
    assert.ok(trayRes.body.error.suggestedAction);
    assert.equal(trayNotifications.length, 1, 'tray mode must trigger exactly one grant notification');
    assert.ok(Date.now() - tTray < 500, 'tray mode must fail fast (<500ms), never hang 60s');
  }
});

// ============================================================================
// FI-7: T0 Privacy (default store:false & no background:true) + Default medium effort
//       + Cache/Reasoning Token Observability + Prefix Stabilization & promptCacheKey
// ============================================================================
test('FI-7: Default store:false privacy guard, default medium effort, cache/reasoning token observability, stable review prefix & promptCacheKey pass-through', { timeout: 25_000 }, async t => {
  const runtimeDir = await testDirectory(t);
  const store = await new SqliteStore(runtimeDir, { enableDailyBackup: false }).init();
  t.after(() => store.close());

  const upstreamPayloads = [];
  let rstOnce = true;
  const relay = await startFakeRelay(t, async (_req, res, info) => {
    upstreamPayloads.push(info.body);
    const userText = info.body?.input?.[0]?.content?.[0]?.text || '';
    if (userText.includes('TRIGGER_L2_PRIVACY') && rstOnce) {
      rstOnce = false;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders?.();
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '隐私测试半截正文' })}\n\n`);
      setTimeout(() => res.destroy(), 15);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders?.();
    const outText = userText.includes('TRIGGER_L2_PRIVACY')
      ? '半截正文，已完成续写！'
      : `OK:${info.body?.reasoning?.effort}:${info.body?.prompt_cache_key || 'none'}`;
    res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: outText })}\n\n`);
    res.write(`data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        status: 'completed',
        usage: {
          input_tokens: 1200,
          input_tokens_details: { cached_tokens: 900, cache_write_tokens: 150 },
          output_tokens: 340,
          output_tokens_details: { reasoning_tokens: 210 },
          total_tokens: 1540,
        },
      },
    })}\n\n`);
    res.end();
  });

  // Construct LocalBridge with DEFAULT options (no enableBackgroundResume specified!)
  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    sqliteStore: store,
    resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: relay.fetchImpl,
  });
  t.after(() => bridge.close());
  await bridge.init();
  assert.equal(bridge.enableBackgroundResume, false, 'T0 privacy: enableBackgroundResume must default to false (opt-in only)');

  const bv = await bridge.setEnabled({ enabled: true });
  const { rawToken, token } = await bridge.createToken({ name: 'FI7-Privacy', dailyLimit: 50 });
  assert.equal(token.reasoningEffort, 'medium', 'default token reasoningEffort must be medium');

  // 1) Default REST call: strictly store:false, no background:true, default effort='medium', full token breakdown in JSON + logs + SQLite
  const restRes = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: '默认隐私与token观测测试', promptCacheKey: 'proj:thecode/audit-v1' },
  });
  assert.equal(restRes.status, 200);
  assert.equal(restRes.body.reasoningEffort, 'medium');
  assert.equal(restRes.body.text, 'OK:medium:proj:thecode/audit-v1');
  assert.deepEqual(restRes.body.usage, {
    inputTokens: 1200,
    outputTokens: 340,
    totalTokens: 1540,
    cachedInputTokens: 900,
    cacheWriteInputTokens: 150,
    reasoningOutputTokens: 210,
  });
  assert.equal(upstreamPayloads[0].store, false, 'T0 privacy: default call must strictly send store: false');
  assert.equal(upstreamPayloads[0].background, undefined, 'T0 privacy: default call must NOT send background: true');
  assert.equal(upstreamPayloads[0].prompt_cache_key, 'proj:thecode/audit-v1');

  const log0 = bridge.view().logs[0];
  assert.equal(log0.cachedInputTokens, 900);
  assert.equal(log0.cacheWriteInputTokens, 150);
  assert.equal(log0.reasoningOutputTokens, 210);

  const dbJob = store.getBridgeJob(restRes.body.jobId);
  assert.equal(dbJob.usage.cachedInputTokens, 900);
  assert.equal(dbJob.usage.cacheWriteInputTokens, 150);
  assert.equal(dbJob.usage.reasoningOutputTokens, 210);

  // 2) Default L2 local continuation ALSO stays strictly store:false & no background:true
  const l2Res = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'TRIGGER_L2_PRIVACY' },
  });
  assert.equal(l2Res.status, 200);
  assert.equal(l2Res.body.text, '隐私测试半截正文，已完成续写！');
  for (const bodySent of upstreamPayloads.slice(1, 3)) {
    assert.equal(bodySent.store, false);
    assert.equal(bodySent.background, undefined);
  }

  // 3) Invalid promptCacheKey rejected with 400
  const badKeyRes = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
    method: 'POST',
    token: rawToken,
    body: { prompt: 'hi', promptCacheKey: 'x'.repeat(129) },
  });
  assert.equal(badKeyRes.status, 400);
  assert.equal(badKeyRes.body.error.code, 'INVALID_PROMPT_CACHE_KEY');

  // 4) MCP review_readonly keeps top-level instructions BYTE-FOR-BYTE IDENTICAL across different focus values,
  //    moves focus to the tail of user input, passes promptCacheKey, prints cache/reasoning tokens in receipt,
  //    and honors explicit reasoning_effort='xhigh' upgrade.
  const mcp = spawnMcpClient(t, { baseUrl: bv.baseUrl, token: rawToken });
  await mcp.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fi7', version: '1.0' } });

  const idxBeforeReviews = upstreamPayloads.length;
  const rev1 = await mcp.rpc(2, 'tools/call', {
    name: 'review_readonly',
    arguments: { content: 'export function a() { return 1; }', focus: '安全边界与路径逃逸', promptCacheKey: 'review:prefix-stable' },
  });
  const rev2 = await mcp.rpc(3, 'tools/call', {
    name: 'review_readonly',
    arguments: { content: 'export function a() { return 1; }', focus: '并发竞态与锁释放', promptCacheKey: 'review:prefix-stable', reasoning_effort: 'xhigh' },
  });
  assert.equal(rev1.result.isError, false);
  assert.equal(rev2.result.isError, false);
  const p1 = upstreamPayloads[idxBeforeReviews];
  const p2 = upstreamPayloads[idxBeforeReviews + 1];
  assert.equal(p1.instructions, p2.instructions, 'top-level instructions must be byte-for-byte identical across different review focus values');
  assert.equal(p1.instructions.includes('安全边界与路径逃逸'), false, 'focus must NOT be injected into top-level instructions');
  assert.equal(p2.instructions.includes('并发竞态与锁释放'), false, 'focus must NOT be injected into top-level instructions');
  assert.ok(p1.input[0].content[0].text.endsWith('安全边界与路径逃逸'), 'focus must be placed at the end of user message');
  assert.ok(p2.input[0].content[0].text.endsWith('并发竞态与锁释放'), 'focus must be placed at the end of user message');
  assert.equal(p1.reasoning.effort, 'medium');
  assert.equal(p2.reasoning.effort, 'xhigh');
  assert.equal(p1.prompt_cache_key, 'review:prefix-stable');
  assert.equal(p1.store, false);
  assert.equal(p1.background, undefined);
  assert.match(rev1.result.content[0].text, /\[tokens: gpt-6\.2-sol\/medium \| 输入 1200 \| 缓存命中 900 \| 缓存写入 150 \| 输出 340 \| 推理 210 \| 总计 1540\]/);
  assert.match(rev2.result.content[0].text, /\[tokens: gpt-6\.2-sol\/xhigh \| 输入 1200 \| 缓存命中 900 \| 缓存写入 150 \| 输出 340 \| 推理 210 \| 总计 1540\]/);

  // 5) start_readonly_job supports promptCacheKey & get_readonly_job exposes usage + usageSummary
  const jobStart = await mcp.rpc(4, 'tools/call', {
    name: 'start_readonly_job',
    arguments: { prompt: 'async cache key check', promptCacheKey: 'async:job-key-1' },
  });
  assert.equal(jobStart.result.isError, false);
  const jobId = JSON.parse(jobStart.result.content[0].text).jobId;
  let polled = null;
  let pollId = 100;
  await waitForAsync(async () => {
    const g = await mcp.rpc(++pollId, 'tools/call', { name: 'get_readonly_job', arguments: { jobId } });
    polled = JSON.parse(g.result.content[0].text);
    return polled.status === 'completed';
  }, 4000);
  assert.equal(polled.usage.cachedInputTokens, 900);
  assert.equal(polled.usage.cacheWriteInputTokens, 150);
  assert.equal(polled.usage.reasoningOutputTokens, 210);
  assert.match(polled.usageSummary, /缓存命中 900/);
  assert.equal(upstreamPayloads.at(-1).prompt_cache_key, 'async:job-key-1');
  assert.equal(upstreamPayloads.at(-1).store, false);

  // 6) R1-04/R1-05: Distinguish explicit 0 vs unreported null in usage extraction, summation, logs & formatting,
  //    plus safe-integer overflow protection.
  const unreportedUsage = extractUsageFromResponseObject({
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
  });
  assert.deepEqual(unreportedUsage, {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    cachedInputTokens: null,
    cacheWriteInputTokens: null,
    reasoningOutputTokens: null,
  });
  const unreportedLine = formatUsageLine(unreportedUsage, { model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
  assert.equal(unreportedLine, '[tokens: gpt-6.2-sol/medium | 输入 100 | 输出 50 | 总计 150]');

  const explicitZeroUsage = extractUsageFromResponseObject({
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 50,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 150,
    },
  });
  assert.deepEqual(explicitZeroUsage, {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    cachedInputTokens: 0,
    cacheWriteInputTokens: null,
    reasoningOutputTokens: 0,
  });
  const explicitZeroLine = formatUsageLine(explicitZeroUsage, { model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
  assert.equal(explicitZeroLine, '[tokens: gpt-6.2-sol/medium | 输入 100 | 缓存命中 0 | 输出 50 | 推理 0 | 总计 150]');

  const overflowUsage = extractUsageFromResponseObject({
    usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 10 },
  });
  assert.equal(overflowUsage.inputTokens, Number.MAX_SAFE_INTEGER);
  assert.equal(overflowUsage.outputTokens, 10);
  assert.equal(overflowUsage.totalTokens, null, 'unsafe integer sum must not overflow into non-safe totalTokens');

  const summedNulls = sumUsage(unreportedUsage, unreportedUsage);
  assert.equal(summedNulls.cachedInputTokens, null);
  assert.equal(summedNulls.cacheWriteInputTokens, null);
  assert.equal(summedNulls.reasoningOutputTokens, null);
  assert.equal(summedNulls.totalTokens, 300);

  const summedWithZero = sumUsage(unreportedUsage, explicitZeroUsage);
  assert.equal(summedWithZero.cachedInputTokens, 0);
  assert.equal(summedWithZero.cacheWriteInputTokens, null);
  assert.equal(summedWithZero.reasoningOutputTokens, 0);

  const summedOverflow = sumUsage(
    { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1, totalTokens: null, cachedInputTokens: null, cacheWriteInputTokens: null, reasoningOutputTokens: null },
    { inputTokens: 5, outputTokens: 2, totalTokens: null, cachedInputTokens: null, cacheWriteInputTokens: null, reasoningOutputTokens: null },
  );
  assert.equal(summedOverflow.inputTokens, null);
  assert.equal(summedOverflow.totalTokens, null);
});

// ============================================================================
// M01-M15: mergeContinuationText threshold, whitespace, surrogate & maxWindow matrix
// ============================================================================
test('M01-M15: mergeContinuationText enforces 4-code-point non-whitespace threshold and safe maxWindow normalization', () => {
  // M01-M05: Natural-language 1-3 char coincidences, newline repetition, and single emoji MUST NOT be deleted
  assert.deepEqual(mergeContinuationText('非常', '非常重要'), { text: '非常非常重要', added: '非常重要', overlapChars: 0 });
  assert.deepEqual(mergeContinuationText('哈哈', '哈哈！'), { text: '哈哈哈哈！', added: '哈哈！', overlapChars: 0 });
  assert.deepEqual(mergeContinuationText('A\n', '\nB'), { text: 'A\n\nB', added: '\nB', overlapChars: 0 });
  assert.deepEqual(mergeContinuationText('😀', '😀'), { text: '😀😀', added: '😀', overlapChars: 0 });
  assert.deepEqual(mergeContinuationText('A😀', '😀B'), { text: 'A😀😀B', added: '😀B', overlapChars: 0 });

  // M06-M07: 2 emojis (4 UTF-16 units but only 2 code points) & 3 CJK chars (<4 code points) MUST NOT be deleted
  assert.deepEqual(mergeContinuationText('前文😀😀', '😀😀后文'), { text: '前文😀😀😀😀后文', added: '😀😀后文', overlapChars: 0 });
  assert.deepEqual(mergeContinuationText('前文锚点一', '锚点一后文'), { text: '前文锚点一锚点一后文', added: '锚点一后文', overlapChars: 0 });

  // M08: Long pure-whitespace overlap MUST NOT be deduplicated
  assert.deepEqual(mergeContinuationText('A   \n\t   ', '   \n\t   B'), { text: 'A   \n\t      \n\t   B', added: '   \n\t   B', overlapChars: 0 });

  // M09-M12: maxWindow normalization (0 disables dedup; 2.5 / NaN / negative fall back safely to 512)
  assert.deepEqual(mergeContinuationText('前缀锚点ABCDEFG', '锚点ABCDEFG后缀', 0), {
    text: '前缀锚点ABCDEFG锚点ABCDEFG后缀',
    added: '锚点ABCDEFG后缀',
    overlapChars: 0,
  });
  assert.deepEqual(mergeContinuationText('前缀锚点ABCDEFG', '锚点ABCDEFG后缀', 2.5), {
    text: '前缀锚点ABCDEFG后缀',
    added: '后缀',
    overlapChars: 9,
  });
  assert.deepEqual(mergeContinuationText('前缀锚点ABCDEFG', '锚点ABCDEFG后缀', Number.NaN), {
    text: '前缀锚点ABCDEFG后缀',
    added: '后缀',
    overlapChars: 9,
  });
  assert.deepEqual(mergeContinuationText('前缀锚点ABCDEFG', '锚点ABCDEFG后缀', -10), {
    text: '前缀锚点ABCDEFG后缀',
    added: '后缀',
    overlapChars: 9,
  });

  // M13: maxWindow > 4096 is clamped to 4096
  const bigChunk = 'x'.repeat(5000);
  const clamped = mergeContinuationText(bigChunk, bigChunk, 100_000);
  assert.equal(clamped.overlapChars, 4096);
  assert.equal(clamped.added.length, 904);

  // M14-M15: Explicit >=4 code-point non-whitespace replay (CJK, 4 emojis, mixed anchor) deduplicates cleanly
  assert.deepEqual(mergeContinuationText('前缀锚点一二', '锚点一二后缀'), {
    text: '前缀锚点一二后缀',
    added: '后缀',
    overlapChars: 4,
  });
  assert.deepEqual(mergeContinuationText('头😀😀😀😀', '😀😀😀😀尾'), {
    text: '头😀😀😀😀尾',
    added: '尾',
    overlapChars: 8,
  });
  assert.deepEqual(mergeContinuationText('第一段锚点ABCDEFG', '锚点ABCDEFG，最终结论'), {
    text: '第一段锚点ABCDEFG，最终结论',
    added: '，最终结论',
    overlapChars: 9,
  });
});

// ============================================================================
// R1-07/08/09/10: MCP arg validation & alias priority + out-of-order toolsVersion monotonicity
// ============================================================================
test('R1 hardening: buildReadonlyBodyFromMcpArgs rejects non-string objects & normalizes aliases, and MCP observeToolsVersion prevents out-of-order oscillation', { timeout: 20_000 }, async t => {
  // 1) Unit checks for buildReadonlyBodyFromMcpArgs
  assert.throws(() => buildReadonlyBodyFromMcpArgs({ content: { bad: 1 } }, true), err => err.httpStatus === 400 && err.code === 'INVALID_CONTENT');
  assert.throws(() => buildReadonlyBodyFromMcpArgs({ prompt: { bad: 1 } }, false), err => err.httpStatus === 400 && err.code === 'INVALID_PROMPT');
  assert.throws(() => buildReadonlyBodyFromMcpArgs({ prompt: 'ok', system: ['bad'] }, false), err => err.httpStatus === 400 && err.code === 'INVALID_SYSTEM');
  assert.throws(() => buildReadonlyBodyFromMcpArgs({ content: 'ok', focus: 42 }, true), err => err.httpStatus === 400 && err.code === 'INVALID_FOCUS');

  const reviewFallback = buildReadonlyBodyFromMcpArgs({ content: '', prompt: '回退审查目标', focus: '并发安全' }, true);
  assert.equal(reviewFallback.prompt, '回退审查目标\n\n[审查侧重] 并发安全');

  const aliasCheck = buildReadonlyBodyFromMcpArgs({
    prompt: 'hello',
    reasoningEffort: 'high',
    reasoning_effort: 'low',
    promptCacheKey: 'camel:key',
    prompt_cache_key: 'snake:key',
    syncWaitMs: 0,
    autoContinue: false,
  }, false);
  assert.equal(aliasCheck.reasoningEffort, 'high');
  assert.equal(aliasCheck.promptCacheKey, 'camel:key');
  assert.equal(aliasCheck.syncWaitMs, 0);
  assert.equal(aliasCheck.autoContinue, false);

  const emptyAndNullAlias = buildReadonlyBodyFromMcpArgs({
    prompt: 'hello',
    reasoningEffort: '',
    reasoning_effort: 'xhigh',
    promptCacheKey: null,
    prompt_cache_key: 'snake:fallback',
  }, false);
  assert.equal(emptyAndNullAlias.reasoningEffort, 'xhigh');
  assert.equal(emptyAndNullAlias.promptCacheKey, 'snake:fallback');

  const omittedEmptyEffort = buildReadonlyBodyFromMcpArgs({
    prompt: 'hello',
    reasoningEffort: '',
    promptCacheKey: null,
  }, false);
  assert.equal('reasoningEffort' in omittedEmptyEffort, false);
  assert.equal('promptCacheKey' in omittedEmptyEffort, false);

  // 2) HTTP /v1/mcp/call returns clean 400 instead of coercing [object Object]
  const runtimeDir = await testDirectory(t);
  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: async () => new Response(JSON.stringify({ output_text: 'unused' }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  t.after(() => bridge.close());
  await bridge.init();
  const bv = await bridge.setEnabled({ enabled: true });
  const { rawToken } = await bridge.createToken({ name: 'R1-ArgValidator', dailyLimit: 20 });

  const badMcpRes = await reqRaw(`${bv.baseUrl}/v1/mcp/call`, {
    method: 'POST',
    token: rawToken,
    body: { name: 'review_readonly', arguments: { content: { oops: true } } },
  });
  assert.equal(badMcpRes.status, 400);
  assert.equal(badMcpRes.body.error.code, 'INVALID_CONTENT');

  // 3) tools/local-bridge-mcp.mjs: concurrent out-of-order HTTP responses must NEVER oscillate toolsVersion
  const mcpToken = 'tc_loc_r1_tools_ver_monotonic_token_0123456789';
  let slowRelease = null;
  let callIndex = 0;
  const mockSrv = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.headers.authorization !== `Bearer ${mcpToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    if (req.url === '/v1/mcp/tools') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-thecode-tools-version': 'ver-A' });
      res.end(JSON.stringify({ ok: true, toolsVersion: 'ver-A', tools: [{ name: 'list_models', description: 'm', inputSchema: { type: 'object', properties: {} } }] }));
      return;
    }
    callIndex += 1;
    if (callIndex === 1) {
      // Slow request #1 carries older version 'ver-A' and finishes AFTER fast request #2 ('ver-B')
      await new Promise(resolve => { slowRelease = resolve; });
      res.writeHead(200, { 'content-type': 'application/json', 'x-thecode-tools-version': 'ver-A' });
      res.end(JSON.stringify({ ok: true, toolsVersion: 'ver-A', text: 'slow-1' }));
      return;
    }
    // Fast request #2 and follow-up #3 carry newer version 'ver-B'
    res.writeHead(200, { 'content-type': 'application/json', 'x-thecode-tools-version': 'ver-B' });
    res.end(JSON.stringify({ ok: true, toolsVersion: 'ver-B', text: `fast-${callIndex}` }));
  });
  await new Promise(resolve => mockSrv.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    slowRelease?.();
    mockSrv.closeAllConnections?.();
    await new Promise(resolve => mockSrv.close(() => resolve()));
  });

  const mcp = spawnMcpClient(t, { baseUrl: `http://127.0.0.1:${mockSrv.address().port}`, token: mcpToken });
  await mcp.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r1', version: '1.0' } });
  // Seed baseline ver-A
  await mcp.rpc(2, 'tools/list');
  const notifsStart = mcp.notifications.filter(n => n.method === 'notifications/tools/list_changed').length;

  // Dispatch req #1 (slow, ver-A) first, wait until server receives it, then dispatch req #2 (fast, ver-B)
  const pSlow = mcp.rpc(10, 'tools/call', { name: 'list_models', arguments: {} });
  await waitFor(() => slowRelease !== null, 3000);
  const rFast = await mcp.rpc(11, 'tools/call', { name: 'list_models', arguments: {} });
  assert.equal(rFast.result.content[0].text, 'fast-2');

  // Now release slow req #1 returning stale ver-A, followed by req #3 returning ver-B
  slowRelease();
  const rSlow = await pSlow;
  assert.equal(rSlow.result.content[0].text, 'slow-1');
  const rThird = await mcp.rpc(12, 'tools/call', { name: 'list_models', arguments: {} });
  assert.equal(rThird.result.content[0].text, 'fast-3');

  const changedNotifs = mcp.notifications.filter(n => n.method === 'notifications/tools/list_changed').length - notifsStart;
  assert.equal(changedNotifs, 1, `out-of-order responses must emit exactly 1 list_changed notification, got ${changedNotifs}`);
});

// ============================================================================
// R2 final-round polish: bounded reader.cancel on done-marker + boot generation isolation
// ============================================================================
test('R2 final hardening: hanging reader.cancel on done-marker stays bounded, and bootPromise generation detaches synchronously on last-waiter cancel', { timeout: 25_000 }, async t => {
  // 1) Hanging reader.cancel() after response.completed + [DONE] MUST return latched result within bounded timeout
  {
    const dir = await testDirectory(t);
    let cancelCalls = 0;
    let attemptAbortedBeforeCancel = false;

    const customFetch = async (_url, init = {}) => {
      const encoder = new TextEncoder();
      const payload = encoder.encode(
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '已完成正文' })}\n\n`
        + `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`
        + 'data: [DONE]\n\n',
      );
      let emitted = false;
      const body = {
        getReader() {
          return {
            async read() {
              if (!emitted) {
                emitted = true;
                return { done: false, value: payload };
              }
              return new Promise(() => {}); // Never settles if reader isn't exited
            },
            cancel() {
              cancelCalls += 1;
              attemptAbortedBeforeCancel = Boolean(init.signal?.aborted);
              return new Promise(() => {}); // Deliberately hangs forever!
            },
            releaseLock() {},
          };
        },
      };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream; charset=utf-8' }),
        body,
      };
    };

    const bridge = new LocalBridge(dir, {
      port: 0,
      completedDrainTimeoutMs: 120,
      resolveUpstream: () => ({ baseUrl: `${MOCK_UPSTREAM_ORIGIN}/v1`, apiKey: MOCK_UPSTREAM_KEY, defaultModel: 'gpt-6.2-sol' }),
      fetchImpl: customFetch,
    });
    t.after(() => bridge.close());
    await bridge.init();
    const bv = await bridge.setEnabled({ enabled: true });
    const { rawToken } = await bridge.createToken({ name: 'R2-BoundedCancel', dailyLimit: 20 });

    const t0 = Date.now();
    const res = await reqRaw(`${bv.baseUrl}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      body: { prompt: 'bounded cancel test' },
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.equal(res.body.text, '已完成正文');
    assert.equal(cancelCalls, 1);
    assert.equal(attemptAbortedBeforeCancel, true, 'attemptController must abort BEFORE reader.cancel()');
    assert.ok(elapsed < 1500, `bounded reader.cancel must return rapidly, took ${elapsed}ms`);
  }

  // 2) Last waiter cancelling ensureBridgeBooted detaches currentBoot synchronously so immediate next request boots cleanly
  {
    const dir = await testDirectory(t);
    const probeSrv = http.createServer();
    await new Promise(resolve => probeSrv.listen(0, '127.0.0.1', resolve));
    const freePort = probeSrv.address().port;
    await new Promise(resolve => probeSrv.close(() => resolve()));

    const bootToken = 'tc_loc_r2_boot_gen_isolation_token_0123456789';
    const spawnLog = path.join(dir, 'spawns.log');
    const pidFile = path.join(dir, 'daemon.pid');
    const gateFile = path.join(dir, 'allow-listen.flag');
    const mockDaemonScript = path.join(dir, 'gen-daemon.mjs');
    const launcherFile = path.join(dir, 'launcher.json');

    await fs.writeFile(mockDaemonScript, `
      import http from 'node:http';
      import fs from 'node:fs';
      fs.appendFileSync(${JSON.stringify(spawnLog)}, process.pid + '\\n');
      const port = ${freePort};
      const token = ${JSON.stringify(bootToken)};
      const gate = ${JSON.stringify(gateFile)};
      const pidPath = ${JSON.stringify(pidFile)};
      // Wait until test writes gateFile so first waiter can cancel mid-boot, then listen for second generation
      const waitGate = async () => {
        const deadline = Date.now() + 8000;
        while (!fs.existsSync(gate) && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 40));
        }
      };
      await waitGate();
      const srv = http.createServer((req, res) => {
        if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end('{}'); return; }
        if (req.url === '/v1/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return; }
        if (req.url === '/v1/mcp/tools') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, tools: [{ name: 'list_models', description: 'm', inputSchema: { type: 'object', properties: {} } }] })); return; }
        res.writeHead(404); res.end('{}');
      });
      srv.on('error', () => process.exit(0));
      srv.listen(port, '127.0.0.1', () => {
        fs.writeFileSync(pidPath, String(process.pid));
        setTimeout(() => process.exit(0), 12000).unref();
      });
    `, 'utf8');
    await fs.writeFile(launcherFile, JSON.stringify({
      schema: 1, mode: 'node-daemon', execPath: process.execPath, args: [mockDaemonScript], port: freePort, envFlags: {},
    }), 'utf8');

    t.after(async () => {
      try {
        const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
        if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid);
      } catch {}
    });

    const mcp = spawnMcpClient(t, {
      baseUrl: `http://127.0.0.1:${freePort}`,
      token: bootToken,
      extraEnv: {
        THECODE_LOCAL_AUTOSTART: '1',
        THECODE_LOCAL_LAUNCHER: launcherFile,
        THECODE_LOCAL_BOOT_TIMEOUT_MS: '6000',
      },
    });
    await mcp.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r2', version: '1.0' } });

    // Start request A (only waiter), let it trigger first boot attempt, then cancel A AND immediately send request B!
    mcp.writeMsg({ jsonrpc: '2.0', id: 101, method: 'tools/list' });
    await waitForAsync(async () => {
      try { return (await fs.readFile(spawnLog, 'utf8')).trim().length > 0; } catch { return false; }
    }, 3000);
    mcp.writeMsg({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 101 } });
    // Immediately send independent request B in the very next frame + open gate so daemon binds
    const pB = mcp.rpc(102, 'tools/list');
    await fs.writeFile(gateFile, 'go', 'utf8');

    const resB = await pB;
    assert.equal(resB.result?.tools?.[0]?.name, 'list_models', 'Request B must NOT inherit Request A cancellation');
    assert.equal(mcp.responses.has(mcp.idKey(101)), false, 'Cancelled request A must emit no response');
  }
});
