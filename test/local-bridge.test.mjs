import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { AgentHost } from '../src/agent-host.mjs';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { testHost, waitFor } from './helpers.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');
const MCP_SCRIPT = path.join(CLIENT_ROOT, 'tools', 'local-bridge-mcp.mjs');

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function createBridgeTestHost(t, { fetchImpl } = {}) {
  const { host, root, settings } = await testHost(t, {
    localBridgePort: 0,
    localBridgeFetch: fetchImpl,
  });
  const relaySettings = {
    ...settings,
    baseUrl: 'https://relay.secret-zone.example/v1',
    model: 'gpt-6.2-sol',
    apiKey: 'sk-super-secret-relay-key-9999',
  };
  await host.invoke('configure', relaySettings);
  return { host, root, relaySettings };
}

test('Local Bridge security: default off, 127.0.0.1 only, blocks Host/Origin/Sec-Fetch/OPTIONS, scoped token, readonly lock, rate limit, revoke & clean shutdown', async t => {
  let upstreamMode = 'json';
  const upstreamCalls = [];
  const mockFetch = async (url, init) => {
    upstreamCalls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    if (upstreamMode === 'sse') {
      const sse = [
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"SSE只读"}',
        '',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"审查完成"}',
        '',
        'event: response.completed',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":120,"output_tokens":30,"total_tokens":150}}}',
        '',
      ].join('\n');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (upstreamMode === 'leak-error') {
      return new Response(
        'Upstream failed at https://relay.secret-zone.example/v1 with key sk-super-secret-relay-key-9999',
        { status: 500, headers: { 'content-type': 'text/plain' } }
      );
    }
    if (upstreamMode === 'leak-body') {
      return new Response(
        JSON.stringify({
          output_text: 'Echo sk-super-secret-relay-key-9999 and https://relay.secret-zone.example/v1 done',
          usage: { input_tokens: 10, output_tokens: 12, total_tokens: 22 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        output_text: '只读审查结论：未发现越权操作。',
        usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  const { host, root, relaySettings } = await createBridgeTestHost(t, { fetchImpl: mockFetch });

  // 1. Default OFF
  assert.equal(host.state().localBridge.enabled, false);
  assert.equal(host.state().localBridge.listening, false);

  // 2. Enable bridge & verify strictly 127.0.0.1
  const enabledView = await host.invoke('localBridgeSetEnabled', { enabled: true });
  assert.equal(enabledView.enabled, true);
  assert.equal(enabledView.listening, true);
  assert.equal(host.localBridge.server.address().address, '127.0.0.1');
  const port = enabledView.port;
  assert.ok(port > 0);

  // 3. Create scoped token -> plaintext returned once, NEVER persisted on disk
  const created = await host.invoke('localBridgeCreateToken', {
    name: 'Antigravity',
    allowedModels: ['gpt-6.2-sol'],
    reasoningEffort: 'xhigh',
    dailyLimit: 3,
    maxRequestBytes: 2048,
  });
  const rawToken = created.rawToken;
  assert.match(rawToken, /^tc_loc_/);
  const diskJson = await fs.readFile(path.join(root, 'local-bridge.json'), 'utf8');
  assert.equal(diskJson.includes(rawToken), false, 'raw token must NEVER be persisted to disk');
  assert.equal(diskJson.includes(relaySettings.apiKey), false, 'relay key must NEVER appear in local-bridge.json');
  assert.equal(host.state().localBridge.tokens[0].tokenHash, undefined, 'state view must not expose hash');

  // 4. Malicious Host / Origin / Sec-Fetch / OPTIONS -> 403, zero CORS headers
  const badHost = await rawHttpRequest({
    port,
    method: 'GET',
    reqPath: '/v1/health',
    headers: { host: `evil.attacker.local:${port}`, authorization: `Bearer ${rawToken}` },
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.error.code, 'FORBIDDEN_HOST');
  assert.equal(badHost.headers['access-control-allow-origin'], undefined);

  const badOrigin = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: {
      host: `127.0.0.1:${port}`,
      origin: 'https://evil-site.example',
      authorization: `Bearer ${rawToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ prompt: 'hi' }),
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.json.error.code, 'FORBIDDEN_ORIGIN');
  assert.equal(badOrigin.headers['access-control-allow-origin'], undefined);

  const badSecFetch = await rawHttpRequest({
    port,
    method: 'GET',
    reqPath: '/v1/health',
    headers: {
      host: `127.0.0.1:${port}`,
      'sec-fetch-site': 'cross-site',
      authorization: `Bearer ${rawToken}`,
    },
  });
  assert.equal(badSecFetch.status, 403);
  assert.equal(badSecFetch.json.error.code, 'FORBIDDEN_ORIGIN');

  const preflight = await rawHttpRequest({
    port,
    method: 'OPTIONS',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}` },
  });
  assert.equal(preflight.status, 403);

  // 5. Missing / wrong token -> 401; query string -> 400
  const noAuth = await rawHttpRequest({ port, method: 'GET', reqPath: '/v1/health', headers: { host: `127.0.0.1:${port}` } });
  assert.equal(noAuth.status, 401);
  const wrongAuth = await rawHttpRequest({
    port,
    method: 'GET',
    reqPath: '/v1/health',
    headers: { host: `127.0.0.1:${port}`, authorization: 'Bearer tc_loc_invalid_token_value_0000' },
  });
  assert.equal(wrongAuth.status, 401);
  const queryAttempt = await rawHttpRequest({
    port,
    method: 'GET',
    reqPath: `/v1/health?token=${rawToken}`,
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}` },
  });
  assert.equal(queryAttempt.status, 400);

  // 6. Valid health check
  const health = await rawHttpRequest({
    port,
    method: 'GET',
    reqPath: '/v1/health',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}` },
  });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.scope, 'project');
  assert.equal(health.text.includes(relaySettings.baseUrl), false);
  assert.equal(health.text.includes(relaySettings.apiKey), false);

  // 7. Model allowlist violation & readonly tool violation -> 403
  const wrongModel = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-unauthorized', prompt: 'hi' }),
  });
  assert.equal(wrongModel.status, 403);
  assert.equal(wrongModel.json.error.code, 'MODEL_NOT_ALLOWED');

  const toolViolation = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'run shell', tools: [{ type: 'shell' }] }),
  });
  assert.equal(toolViolation.status, 403);
  assert.equal(toolViolation.json.error.code, 'READONLY_VIOLATION');

  const toolRoleViolation = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'tool', content: 'hack' }] }),
  });
  assert.equal(toolRoleViolation.status, 403);

  // 8. Payload too large -> 413
  const tooBig = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'x'.repeat(3000) }),
  });
  assert.equal(tooBig.status, 413);

  // 9. Successful JSON + SSE + zero-secret-leak error/body scrubbing + daily rate limit (3 calls)
  upstreamMode = 'json';
  const ok1 = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: '请审查这段逻辑' }),
  });
  assert.equal(ok1.status, 200);
  assert.equal(ok1.json.ok, true);
  assert.equal(ok1.json.model, 'gpt-6.2-sol');
  assert.equal(ok1.json.reasoningEffort, 'xhigh');
  assert.match(ok1.json.text, /只读审查结论/);
  assert.equal(ok1.json.usage.totalTokens, 150);
  assert.equal(upstreamCalls[0].headers.authorization, `Bearer ${relaySettings.apiKey}`);
  assert.equal(upstreamCalls[0].body.tools, undefined);

  upstreamMode = 'sse';
  const ok2 = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/review',
    headers: { host: `localhost:${port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'SSE测试' }),
  });
  assert.equal(ok2.status, 200);
  assert.equal(ok2.json.text, 'SSE只读审查完成');

  upstreamMode = 'leak-error';
  const leakedErr = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'trigger error' }),
  });
  assert.equal(leakedErr.status, 502);
  assert.equal(leakedErr.text.includes(relaySettings.apiKey), false, 'error response must never leak api key');
  assert.equal(leakedErr.text.includes('secret-zone.example'), false, 'error response must never leak relay host');

  // 4th call exceeds dailyLimit=3 -> 429
  upstreamMode = 'json';
  const rateLimited = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'fourth call' }),
  });
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.json.error.code, 'RATE_LIMIT_EXCEEDED');

  // Create a 2nd token to test response body secret redaction + immediate revoke
  const created2 = await host.invoke('localBridgeCreateToken', { name: 'Auditor-2', allowedModels: ['gpt-6.2-sol'], dailyLimit: 5 });
  upstreamMode = 'leak-body';
  const scrubbed = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${created2.rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'echo test' }),
  });
  assert.equal(scrubbed.status, 200);
  assert.equal(scrubbed.text.includes(relaySettings.apiKey), false);
  assert.equal(scrubbed.text.includes('secret-zone.example'), false);
  assert.match(scrubbed.json.text, /\[已隐藏密钥\]/);

  // 10. Revoke token -> immediate 401, does NOT affect The Code relay key
  await host.invoke('localBridgeRevokeToken', { tokenId: created2.token.id });
  const afterRevoke = await rawHttpRequest({
    port,
    method: 'GET',
    reqPath: '/v1/health',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${created2.rawToken}` },
  });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.json.error.code, 'TOKEN_REVOKED');
  assert.equal(host.state().hasKey, true, 'revoking a bridge token must not affect The Code relay key');

  // Audit log must never leak raw tokens or relay key/url
  await host.localBridge.saveQueue;
  const finalDisk = await fs.readFile(path.join(root, 'local-bridge.json'), 'utf8');
  assert.equal(finalDisk.includes(rawToken), false);
  assert.equal(finalDisk.includes(created2.rawToken), false);
  assert.equal(finalDisk.includes(relaySettings.apiKey), false);
  assert.equal(finalDisk.includes('secret-zone.example'), false);

  // 11. Disable master switch -> TCP connection physically refused, relay intact
  await host.invoke('localBridgeSetEnabled', { enabled: false });
  assert.equal(host.state().localBridge.listening, false);
  await assert.rejects(
    () => rawHttpRequest({ port, method: 'GET', reqPath: '/v1/health', headers: { host: `127.0.0.1:${port}` } }),
    err => err.code === 'ECONNREFUSED'
  );
  assert.equal(host.state().hasKey, true, 'disabling local bridge must not affect The Code relay key');
});

test('Thin zero-dependency stdio MCP wrapper runs end-to-end readonly review & ask over Local Bridge', { timeout: 25_000 }, async t => {
  const source = await fs.readFile(MCP_SCRIPT, 'utf8');
  const lines = source.trimEnd().split(/\r?\n/);
  assert.ok(lines.length < 420, `tools/local-bridge-mcp.mjs must stay thin, got ${lines.length}`);
  assert.doesNotMatch(source, /@modelcontextprotocol\/sdk/, 'MCP wrapper must remain zero-dependency');

  const { host } = await createBridgeTestHost(t, {
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      const userText = payload.input?.[0]?.content?.[0]?.text || '';
      return new Response(JSON.stringify({
        output_text: `[MCP审查回执:${payload.model}/${payload.reasoning?.effort}] ${userText.slice(0, 40)}`,
        usage: { input_tokens: 45, output_tokens: 25, total_tokens: 70 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const bridge = await host.invoke('localBridgeSetEnabled', { enabled: true });
  const { rawToken } = await host.invoke('localBridgeCreateToken', { name: 'Antigravity-MCP', allowedModels: ['gpt-6.2-sol'] });

  const child = spawn(process.execPath, [MCP_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      THECODE_LOCAL_URL: bridge.baseUrl,
      THECODE_LOCAL_TOKEN: rawToken,
    },
  });
  t.after(() => { try { child.kill(); } catch {} });

  const responses = new Map();
  let buf = '';
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) responses.set(msg.id, msg);
    }
  });

  const rpc = async (id, method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    await waitFor(() => responses.has(id), 8000);
    return responses.get(id);
  };

  const initRes = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
  assert.equal(initRes.result.serverInfo.name, 'thecode-local-bridge');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const listRes = await rpc(2, 'tools/list');
  const toolNames = listRes.result.tools.map(tool => tool.name).sort();
  assert.deepEqual(toolNames, [
    'ask_readonly', 'cancel_readonly_job', 'continue_readonly_job', 'dispatch_session', 'get_readonly_job',
    'get_session_status', 'list_models', 'review_readonly', 'send_session_message', 'start_readonly_job',
  ]);

  const reviewRes = await rpc(3, 'tools/call', {
    name: 'review_readonly',
    arguments: { content: 'function foo() { return 42; }', focus: '安全与边界' },
  });
  assert.equal(reviewRes.result.isError, false);
  assert.match(reviewRes.result.content[0].text, /MCP审查回执:gpt-6\.2-sol\/medium/);
  assert.match(reviewRes.result.content[0].text, /\[tokens:.*输入 45.*输出 25.*总计 70\]/);
  assert.doesNotMatch(reviewRes.result.content[0].text, /缓存命中|推理 /);

  const askRes = await rpc(4, 'tools/call', {
    name: 'ask_readonly',
    arguments: { prompt: '对比方案 A 与 B', reasoning_effort: 'high' },
  });
  assert.equal(askRes.result.isError, false);
  assert.match(askRes.result.content[0].text, /MCP审查回执:gpt-6\.2-sol\/high/);

  const askXhighRes = await rpc(5, 'tools/call', {
    name: 'ask_readonly',
    arguments: { prompt: '显式升档验证', reasoning_effort: 'xhigh' },
  });
  assert.equal(askXhighRes.result.isError, false);
  assert.match(askXhighRes.result.content[0].text, /MCP审查回执:gpt-6\.2-sol\/xhigh/);
});

test('Settings Version A polish + Local Bridge UI flow + Sidebar Codex optical alignment E2E', { timeout: 60_000 }, async t => {
  const { host, root } = await createBridgeTestHost(t, {
    fetchImpl: async () => new Response(JSON.stringify({
      output_text: 'UI E2E 只读响应成功',
      usage: { input_tokens: 60, output_tokens: 40, total_tokens: 100 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  await host.invoke('connect');
  const threadId = (await host.invoke('newThread')).activeThread;
  await host.invoke('conversationUpdate', { profileId: host.state().profileId, threadId, title: '光学对齐验证对话' });

  const server = await createPreviewServer(host);
  const { executable: executablePath } = await assertBrowserInstallation(CLIENT_ROOT, root);
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    await page.goto(server.url);
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-booting'));

    // 0. Verify 4 visual regression fixes: single welcome icon (light & dark), frameless Codex vertical split, optimistic composer, subtle bottom-right version badge
    await page.locator('#new-thread').click();
    await page.locator('#welcome').waitFor({ state: 'visible' });
    const visualLight = await page.evaluate(() => {
      const lightImg = document.querySelector('.welcome-mark .brand-mark-light');
      const darkImg = document.querySelector('.welcome-mark .brand-mark-dark');
      const mark = document.getElementById('welcome-mark');
      const title = document.getElementById('welcome-title');
      const body = document.querySelector('.app-body');
      const panel = document.querySelector('.main-panel');
      const badge = document.getElementById('window-build');
      const input = document.getElementById('message-input');
      return {
        lightDisplay: getComputedStyle(lightImg).display,
        darkDisplay: getComputedStyle(darkImg).display,
        noOverlap: mark.getBoundingClientRect().bottom <= title.getBoundingClientRect().top + 1,
        bodyPadLeft: parseFloat(getComputedStyle(body).paddingLeft),
        panelTopLeftRadius: parseFloat(getComputedStyle(panel).borderTopLeftRadius),
        panelTopRightRadius: parseFloat(getComputedStyle(panel).borderTopRightRadius),
        panelBottomRightRadius: parseFloat(getComputedStyle(panel).borderBottomRightRadius),
        panelBottomLeftRadius: parseFloat(getComputedStyle(panel).borderBottomLeftRadius),
        panelRightBorder: parseFloat(getComputedStyle(panel).borderRightWidth),
        panelBottomBorder: parseFloat(getComputedStyle(panel).borderBottomWidth),
        badgePos: getComputedStyle(badge).position,
        badgeOpacity: parseFloat(getComputedStyle(badge).opacity),
        inputPlaceholder: input.placeholder,
        inputReadOnly: input.readOnly,
      };
    });
    assert.equal(visualLight.lightDisplay, 'block');
    assert.equal(visualLight.darkDisplay, 'none');
    assert.equal(visualLight.noOverlap, true, 'welcome icon must never overlap title');
    assert.equal(visualLight.bodyPadLeft, 0, 'outer gray shell frame must be removed');
    assert.equal(visualLight.panelTopLeftRadius, 14, 'main-panel must have L-shaped 14px top-left soft radius');
    assert.equal(visualLight.panelTopRightRadius, 0);
    assert.equal(visualLight.panelBottomRightRadius, 0);
    assert.equal(visualLight.panelBottomLeftRadius, 0);
    assert.equal(visualLight.panelRightBorder, 0);
    assert.equal(visualLight.panelBottomBorder, 0);
    assert.equal(visualLight.badgePos, 'fixed');
    assert.ok(visualLight.badgeOpacity <= 0.25, `version badge should be subtle by default, got ${visualLight.badgeOpacity}`);
    assert.doesNotMatch(visualLight.inputPlaceholder, /正在准备会话/);
    assert.equal(visualLight.inputReadOnly, false);

    // Switch to dark theme and verify mutual exclusion flips cleanly
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    const visualDark = await page.evaluate(() => ({
      lightDisplay: getComputedStyle(document.querySelector('.welcome-mark .brand-mark-light')).display,
      darkDisplay: getComputedStyle(document.querySelector('.welcome-mark .brand-mark-dark')).display,
    }));
    assert.equal(visualDark.lightDisplay, 'none');
    assert.equal(visualDark.darkDisplay, 'block');
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });

    // 1. Verify Sidebar Codex Fig-2 optical alignment: folder name text left === child thread text left
    const sidebarAlign = await page.evaluate(() => {
      const folderName = document.querySelector('.sidebar-folder-name');
      const threadTitle = document.querySelector('.sidebar-project-threads .sidebar-thread-title');
      if (!folderName || !threadTitle) return null;
      return {
        folderLeft: Math.round(folderName.getBoundingClientRect().left),
        threadLeft: Math.round(threadTitle.getBoundingClientRect().left),
      };
    });
    assert.ok(sidebarAlign, 'sidebar folder and child thread must render');
    assert.ok(Math.abs(sidebarAlign.folderLeft - sidebarAlign.threadLeft) <= 1, `expected aligned text axis, got ${JSON.stringify(sidebarAlign)}`);

    // 2. Open Settings -> verify 8-page sidebar nav, zero banned jargon, 500 Medium heading weight, Qoder card spacing
    await page.locator('#open-settings').click();
    await page.locator('#settings-page').waitFor({ state: 'visible' });

    const typography = await page.evaluate(() => {
      const bodyText = document.getElementById('settings-page').innerText;
      const h1 = document.getElementById('settings-h-general');
      const firstRow = document.querySelector('#general-settings .s-card .s-row');
      return {
        bannedFound: ['工牌', '受限本机桥', '只读二审', '真密钥永不出门'].filter(w => bodyText.includes(w)),
        h1Weight: getComputedStyle(h1).fontWeight,
        rowPaddingTop: parseFloat(getComputedStyle(firstRow).paddingTop),
        navLabels: [...document.querySelectorAll('#settings-nav [data-settings-nav]')].map(b => b.textContent.trim()),
      };
    });
    assert.deepEqual(typography.bannedFound, [], 'banned internal terms must not appear in Settings UI');
    assert.equal(typography.h1Weight, '500', 'page heading must use 500 Medium');
    assert.ok(typography.rowPaddingTop >= 14 && typography.rowPaddingTop <= 18, `row padding should be ~16px, got ${typography.rowPaddingTop}`);
    assert.deepEqual(typography.navLabels, ['常规', '外观', '模型与连接', '本地接口', '规则与记忆', '插件中心', '数据与归档', '关于']);

    // 3. Switch to independent Local Bridge tab -> toggle ON -> verify sidebar green dot -> create token -> trigger live call + CORS block -> revoke -> toggle OFF
    await page.locator('[data-settings-nav="bridge"]').click();
    await page.locator('#local-bridge-enabled').waitFor({ state: 'visible' });
    await page.locator('#local-bridge-enabled').click();
    await page.locator('#local-bridge-url').waitFor({ state: 'visible' });
    await page.locator('#settings-bridge-dot').waitFor({ state: 'visible' });
    const urlText = (await page.locator('#local-bridge-url').textContent()).trim();
    assert.match(urlText, /^http:\/\/127\.0\.0\.1:\d+$/);

    await page.locator('#local-bridge-create-token').click();
    await page.locator('#bridge-token-name').fill('Antigravity');
    await page.locator('#bridge-token-submit').click();
    await page.locator('#bridge-token-raw').waitFor({ state: 'visible' });
    const createdRawToken = (await page.locator('#bridge-token-raw').textContent()).trim();
    assert.match(createdRawToken, /^tc_loc_/);
    await page.locator('#bridge-token-done').click();
    await page.locator('#local-bridge-modal').waitFor({ state: 'detached' });

    // Hit the live bridge with one valid call and one cross-origin attempt
    const port = Number(new URL(urlText).port);
    const liveOk = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/v1/readonly/chat',
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${createdRawToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'UI实时日志检查' }),
    });
    assert.equal(liveOk.status, 200);
    const liveBlocked = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/v1/readonly/chat',
      headers: { host: `127.0.0.1:${port}`, origin: 'https://malicious.example', authorization: `Bearer ${createdRawToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'blocked' }),
    });
    assert.equal(liveBlocked.status, 403);

    // Logs appear live in UI
    await page.waitForFunction(() => {
      const txt = document.getElementById('local-bridge-logs')?.innerText || '';
      return txt.includes('Antigravity') && txt.includes('跨站来源（Origin）') && txt.includes('403 已拒绝');
    });

    // Revoke token via UI modal
    await page.locator('#local-bridge-section button', { hasText: '吊销' }).first().click();
    await page.locator('#bridge-revoke-confirm').click();
    await page.locator('#local-bridge-toggle-revoked').waitFor({ state: 'visible' });
    assert.match(await page.locator('#local-bridge-toggle-revoked').textContent(), /已吊销（1）/);

    // Turn bridge OFF
    await page.locator('#local-bridge-enabled').click();
    await page.locator('#local-bridge-url').waitFor({ state: 'detached' });
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
