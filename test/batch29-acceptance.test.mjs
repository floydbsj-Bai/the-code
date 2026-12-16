import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { createPreviewServer } from '../src/http-preview.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { LocalBridge } from '../src/local-bridge.mjs';
import { AutoTitleService } from '../src/auto-title.mjs';
import { isWindows11MicaSupported, MICA_FALLBACK_BACKGROUND, resolveLaunchWindowOptions } from '../desktop/window-state.mjs';
import { FROZEN_ICON_IDS, FROZEN_ICONS, getFrozenIconSpec, renderFrozenIconSvgString } from '../ui-src/lib/icons.js';
import {
  fileBadgeOf,
  formatFriendlyFileError,
  highlightCodeLines,
  validateLocalWebPreviewUrl,
} from '../ui-src/lib/right-pane-utils.js';
import { testHost, waitFor } from './helpers.mjs';

const execFileAsync = promisify(execFile);
const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');
const MCP_SCRIPT = path.join(CLIENT_ROOT, 'tools', 'local-bridge-mcp.mjs');

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, res => {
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

test('Batch 2.9 unit: 12 frozen icons single source of truth & hexagon settings (no sun regression)', async () => {
  assert.deepEqual([...FROZEN_ICON_IDS], [
    'home', 'bot', 'memory', 'plugins', 'settings', 'sidebar',
    'search', 'menu', 'terminal', 'rightpane', 'git', 'dots',
  ]);
  assert.equal(Object.keys(FROZEN_ICONS).length, 12);

  for (const id of FROZEN_ICON_IDS) {
    const spec = getFrozenIconSpec(id);
    assert.equal(spec.viewBox, '0 0 24 24');
    assert.ok(spec.elements.length >= 2, `${id} must define valid SVG primitives`);
  }

  // Brand teal #0d9488 accent preserved on plugins (B), menu (A), git (A)
  for (const id of ['plugins', 'menu', 'git']) {
    assert.match(renderFrozenIconSvgString(id), /#0d9488/, `${id} must preserve brand teal accent`);
  }

  // Settings (C-柔角) must be rounded hexagonal nut, NEVER sun rays
  const settingsSvg = renderFrozenIconSvgString('settings');
  assert.match(settingsSvg, /M10\.4 4\.25a3\.2 3\.2 0 0 1 3\.2 0l4\.35 2\.52/);
  assert.doesNotMatch(settingsSvg, /M8 2v1\.4|3\.75 3\.75/);

  // Verify index.html & IconRail no longer contain old sun settings icon
  const indexHtml = await fs.readFile(path.join(CLIENT_ROOT, 'ui', 'index.html'), 'utf8');
  const iconRail = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'components', 'IconRail.jsx'), 'utf8');
  assert.doesNotMatch(indexHtml, /M8 2v1\.4/);
  assert.doesNotMatch(iconRail, /M8 2v1\.4/);
  assert.match(iconRail, /FrozenIcon/);

  // Verify no stale yellow-khaki hex remains in tokens/layout/components
  const tokensCss = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'tokens.css'), 'utf8');
  assert.doesNotMatch(tokensCss, /#f1f0eb|#e3e1d9|#e4e2da/i);
});

test('Batch 2.9 unit: Win11 Mica configuration, fallback neutral palette & no transparent:true', async () => {
  assert.equal(isWindows11MicaSupported('win32', '10.0.26300'), true);
  assert.equal(isWindows11MicaSupported('win32', '10.0.22621'), true);
  assert.equal(isWindows11MicaSupported('win32', '10.0.19045'), false);
  assert.equal(isWindows11MicaSupported('darwin', '23.0.0'), false);

  const win11Light = resolveLaunchWindowOptions({ platform: 'win32', release: '10.0.26300', theme: 'light' });
  assert.equal(win11Light.mica, true);
  assert.equal(win11Light.backgroundMaterial, 'mica');
  assert.equal(win11Light.backgroundColor, '#00000000');
  assert.equal(win11Light.fallbackBackground, MICA_FALLBACK_BACKGROUND.light);
  assert.equal(win11Light.fallbackBackground, '#f9f9fa');

  const win11Dark = resolveLaunchWindowOptions({ platform: 'win32', release: '10.0.26300', theme: 'dark' });
  assert.equal(win11Dark.backgroundMaterial, 'mica');
  assert.equal(win11Dark.backgroundColor, '#00000000');
  assert.equal(win11Dark.fallbackBackground, '#131312');

  const win10 = resolveLaunchWindowOptions({ platform: 'win32', release: '10.0.19045', theme: 'light' });
  assert.equal(win10.mica, false);
  assert.equal(win10.backgroundMaterial, undefined);
  assert.equal(win10.backgroundColor, '#f9f9fa');
  assert.equal(win10.fallbackBackground, '#f9f9fa');

  const mainSource = await fs.readFile(path.join(CLIENT_ROOT, 'desktop', 'main.mjs'), 'utf8');
  const winBlock = mainSource.match(/new BrowserWindow\(\{[\s\S]*?\}\);/)?.[0] ?? '';
  assert.match(winBlock, /backgroundMaterial:\s*'mica'/);
  assert.doesNotMatch(winBlock, /transparent\s*:\s*true/);
});

test('Batch 2.9 unit: RightPane utils sanitize ENOENT stacks, validate loopback URLs & highlight code safely', () => {
  const friendly = formatFriendlyFileError(
    new Error("Error invoking remote method 'agent:invoke': Error: ENOENT: no such file or directory, lstat 'C:\\proj\\missing.html'"),
    'missing.html'
  );
  assert.equal(friendly.missing, true);
  assert.equal(friendly.title, '文件已移动或删除');
  assert.doesNotMatch(`${friendly.title} ${friendly.detail}`, /Error invoking remote method|ENOENT|agent:invoke|lstat/);

  // Loopback validation
  assert.equal(validateLocalWebPreviewUrl('http://127.0.0.1:5173/demo').ok, true);
  assert.equal(validateLocalWebPreviewUrl('localhost:3000').url, 'http://localhost:3000/');
  assert.equal(validateLocalWebPreviewUrl('https://example.com').ok, false);
  assert.equal(validateLocalWebPreviewUrl('file:///C:/Windows/win.ini').ok, false);
  assert.equal(validateLocalWebPreviewUrl('http://192.168.1.5:8080').ok, false);
  assert.equal(validateLocalWebPreviewUrl('http://127.0.0.1:47891/v1/health', { blockedPorts: [47891] }).ok, false);

  // Code highlighter escapes HTML & highlights tokens
  const lines = highlightCodeLines('const x = "<script>alert(1)</script>";\n// note', '.js');
  assert.equal(lines.length, 2);
  assert.match(lines[0].html, /tok-kw/);
  assert.match(lines[0].html, /&lt;script&gt;/);
  assert.equal(lines[0].html.includes('<script>'), false);
  assert.match(lines[1].html, /tok-cm/);

  // ReDoS regression: unclosed /* across 50k chars finishes instantaneously
  const t0 = Date.now();
  const redosLines = highlightCodeLines('/*'.repeat(25000), '.js');
  assert.equal(redosLines.length, 1);
  assert.ok(Date.now() - t0 < 250, 'highlightCodeLines must not suffer ReDoS on unclosed block comments');

  assert.equal(fileBadgeOf('总回执.md').tone, 'md');
  assert.equal(fileBadgeOf('logo.png').tone, 'img');
});

test('Batch 2.9 backend: stateless workspaceList, image preview & structured missing-file ENOENT response', async t => {
  const { host, settings, root } = await testHost(t);
  const projDir = path.join(root, 'eco-proj');
  await fs.mkdir(path.join(projDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(projDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(projDir, '.env'), 'SECRET=1\n');
  await fs.writeFile(path.join(projDir, 'src', 'index.js'), 'export const answer = 42;\n');
  // 1x1 transparent PNG
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
  await fs.writeFile(path.join(projDir, 'pixel.png'), pngBytes);

  await host.invoke('configure', { ...settings, workspacePath: projDir });

  // 1. Stateless workspaceList works without workspaceOpen / workspaceId and hides protected entries
  const rootList = await host.invoke('workspaceList', { root: projDir, path: '' });
  const names = rootList.entries.map(e => e.name);
  assert.ok(names.includes('src'));
  assert.ok(names.includes('pixel.png'));
  assert.equal(names.includes('.env'), false);
  assert.equal(names.includes('.git'), false);

  const subList = await host.invoke('workspaceList', { root: projDir, path: 'src' });
  assert.deepEqual(subList.entries.map(e => e.path), ['src/index.js']);

  // 2. Image preview returns safe base64 dataUrl
  const imgPreview = await host.invoke('workspaceFilePreview', { root: projDir, path: 'pixel.png' });
  assert.equal(imgPreview.missing, false);
  assert.equal(imgPreview.kind, 'image');
  assert.equal(imgPreview.mime, 'image/png');
  assert.match(imgPreview.dataUrl, /^data:image\/png;base64,/);

  // 3. Missing in-project file returns structured missing response instead of throwing ENOENT stack
  const missingPreview = await host.invoke('workspaceFilePreview', { root: projDir, path: '鹦鹉骑自行车.html' });
  assert.equal(missingPreview.missing, true);
  assert.equal(missingPreview.code, 'ENOENT');
  assert.equal(missingPreview.path, '鹦鹉骑自行车.html');
  assert.ok(missingPreview.parentDir);

  // 4. Protected file & traversal still strictly rejected
  await assert.rejects(() => host.invoke('workspaceFilePreview', { root: projDir, path: '.env' }), /受保护/);
  await assert.rejects(() => host.invoke('workspaceFilePreview', { root: projDir, path: '../outside.txt' }), /路径/);
});

test('Batch 2.9 Local Bridge: default allowAllModels + dynamic effort + GET /v1/models + MCP list_models + legacy token compatibility', { timeout: 25_000 }, async t => {
  const upstreamCalls = [];
  const mockFetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol' },
          { id: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra' },
          { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const payload = JSON.parse(init.body);
    upstreamCalls.push(payload);
    return new Response(JSON.stringify({
      output_text: `[FREE:${payload.model}/${payload.reasoning?.effort}] ok`,
      usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const { host, root, settings } = await testHost(t, {
    localBridgePort: 0,
    localBridgeFetch: mockFetch,
  });
  await host.invoke('configure', {
    ...settings,
    baseUrl: 'https://relay.free-model.example/v1',
    model: 'gpt-6.2-sol',
    apiKey: 'sk-secret-free-bridge-1234',
  });
  const enabled = await host.invoke('localBridgeSetEnabled', { enabled: true });
  const port = enabled.port;

  // 1. Default created token (no allowedModels specified) => allowAllModels: true + allowDynamicEffort: true
  const freeCreated = await host.invoke('localBridgeCreateToken', {
    name: 'Free-Caller',
    reasoningEffort: 'xhigh',
    dailyLimit: 20,
  });
  assert.equal(freeCreated.token.allowAllModels, true);
  assert.equal(freeCreated.token.allowDynamicEffort, true);

  // Can freely switch models & effort dynamically; upstream must send stream: true
  const call1 = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${freeCreated.rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6.2-astra', reasoning_effort: 'low', prompt: 'test dynamic' }),
  });
  assert.equal(call1.status, 200);
  assert.equal(call1.json.model, 'gpt-6.2-astra');
  assert.equal(call1.json.reasoningEffort, 'low');
  assert.match(call1.json.text, /\[FREE:gpt-6\.2-astra\/low\]/);
  assert.equal(upstreamCalls[0].stream, true, 'local bridge must send stream: true for Codex relay compatibility');

  // Log records actual model + reasoningEffort + durationMs
  const latestLog = host.state().localBridge.logs[0];
  assert.equal(latestLog.model, 'gpt-6.2-astra');
  assert.equal(latestLog.reasoningEffort, 'low');
  assert.ok(Number.isFinite(latestLog.durationMs));

  // 2. GET /v1/models returns available models with zero credential leak
  const modelsRes = await rawHttpRequest({
    port,
    method: 'GET',
    reqPath: '/v1/models',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${freeCreated.rawToken}` },
  });
  assert.equal(modelsRes.status, 200);
  assert.equal(modelsRes.json.ok, true);
  assert.equal(modelsRes.json.allowAllModels, true);
  assert.deepEqual(modelsRes.json.models.map(m => m.id), ['gpt-6.2-sol', 'gpt-6.2-astra', 'claude-opus-4-6']);
  assert.equal(modelsRes.text.includes('sk-secret-free-bridge-1234'), false);
  assert.equal(modelsRes.text.includes('relay.free-model.example'), false);

  // 3. Legacy stored token (without allowAllModels field) preserves strict whitelist & can be upgraded via updateToken
  const legacyCreated = await host.invoke('localBridgeCreateToken', {
    name: 'Legacy-Scoped',
    allowedModels: ['gpt-6.2-sol'],
    reasoningEffort: 'high',
  });
  assert.equal(legacyCreated.token.allowAllModels, false);

  const blockedLegacy = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${legacyCreated.rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-4-6', prompt: 'should block' }),
  });
  assert.equal(blockedLegacy.status, 403);
  assert.equal(blockedLegacy.json.error.code, 'MODEL_NOT_ALLOWED');

  // Upgrade legacy token via localBridgeUpdateToken
  await host.invoke('localBridgeUpdateToken', {
    tokenId: legacyCreated.token.id,
    allowAllModels: true,
  });
  const unblockedLegacy = await rawHttpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${legacyCreated.rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-4-6', reasoning_effort: 'medium', prompt: 'now allowed' }),
  });
  assert.equal(unblockedLegacy.status, 200);
  assert.match(unblockedLegacy.json.text, /\[FREE:claude-opus-4-6\/medium\]/);

  // 4. Cold reload verifies persisted legacy token without allowAllModels stays scoped
  await host.localBridge.saveQueue;
  const rawDisk = JSON.parse(await fs.readFile(path.join(root, 'local-bridge.json'), 'utf8'));
  const clonedLegacy = { ...rawDisk.tokens[0] };
  delete clonedLegacy.allowAllModels;
  clonedLegacy.allowedModels = ['gpt-6.2-sol'];
  await fs.writeFile(path.join(root, 'local-bridge.json'), JSON.stringify({ ...rawDisk, enabled: false, tokens: [clonedLegacy] }, null, 2));
  const reloadedBridge = await new LocalBridge(root, { port: 0 }).init();
  t.after(() => reloadedBridge.close());
  assert.equal(reloadedBridge.view().tokens[0].allowAllModels, false);

  // 5. Thin zero-dependency MCP wrapper exposes list_models + async readonly jobs & calls it end-to-end
  const mcpSource = await fs.readFile(MCP_SCRIPT, 'utf8');
  assert.ok(mcpSource.trimEnd().split(/\r?\n/).length < 420, 'MCP remains a thin zero-dependency transport adapter');
  assert.doesNotMatch(mcpSource, /@modelcontextprotocol\/sdk/);

  const child = spawn(process.execPath, [MCP_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, THECODE_LOCAL_URL: enabled.baseUrl, THECODE_LOCAL_TOKEN: freeCreated.rawToken },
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
  await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
  const toolsList = await rpc(2, 'tools/list');
  assert.deepEqual(toolsList.result.tools.map(x => x.name).sort(), [
    'ask_readonly', 'cancel_readonly_job', 'continue_readonly_job', 'dispatch_session', 'get_readonly_job',
    'get_session_status', 'list_models', 'review_readonly', 'send_session_message', 'start_readonly_job',
  ]);

  const listModelsRes = await rpc(3, 'tools/call', { name: 'list_models', arguments: {} });
  assert.equal(listModelsRes.result.isError, false);
  const parsedModels = JSON.parse(listModelsRes.result.content[0].text);
  assert.deepEqual(parsedModels.models.map(m => m.id), ['gpt-6.2-sol', 'gpt-6.2-astra', 'claude-opus-4-6']);

  const askDyn = await rpc(4, 'tools/call', {
    name: 'ask_readonly',
    arguments: { prompt: 'hello', model: 'gpt-6.2-astra', reasoning_effort: 'medium' },
  });
  assert.equal(askDyn.result.isError, false);
  assert.match(askDyn.result.content[0].text, /\[FREE:gpt-6\.2-astra\/medium\]/);

  // Non-object JSON-RPC stdin line (e.g. `null`) must not crash MCP server
  child.stdin.write('null\n');
  const afterNull = await rpc(5, 'tools/list');
  assert.deepEqual(afterNull.result.tools, toolsList.result.tools);
});

test('Batch 2.9 hardening: SSE error frame returns 502, /v1/models cache deduplicates upstream & AutoTitle sends stream: true', async t => {
  let modelsUpstreamHits = 0;
  let autoTitlePayload = null;
  const mockFetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/models')) {
      modelsUpstreamHits += 1;
      return new Response(JSON.stringify({ data: [{ id: 'gpt-6.2-sol' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const payload = JSON.parse(init.body);
    if (payload.input?.[0]?.content?.[0]?.text === 'trigger-sse-fail') {
      return new Response(
        'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"message":"upstream pool busy"}}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      );
    }
    autoTitlePayload = payload;
    return new Response(
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"自动短标题"}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  };

  const { host, settings } = await testHost(t, { localBridgePort: 0, localBridgeFetch: mockFetch });
  await host.invoke('configure', {
    ...settings,
    baseUrl: 'https://relay.hardening.example/v1',
    model: 'gpt-6.2-sol',
    apiKey: 'sk-hardening-secret-key-9999',
  });
  const enabled = await host.invoke('localBridgeSetEnabled', { enabled: true });
  const created = await host.invoke('localBridgeCreateToken', { name: 'Hardening', dailyLimit: 20 });

  // 1. SSE error frame must NOT return 200 OK
  const failRes = await rawHttpRequest({
    port: enabled.port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${enabled.port}`, authorization: `Bearer ${created.rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'trigger-sse-fail' }),
  });
  assert.equal(failRes.status, 502);
  assert.equal(failRes.json.error.code, 'UPSTREAM_ERROR');

  // 2. GET /v1/models caches within 60s TTL (2nd request hits cache, not upstream)
  const m1 = await rawHttpRequest({
    port: enabled.port,
    method: 'GET',
    reqPath: '/v1/models',
    headers: { host: `127.0.0.1:${enabled.port}`, authorization: `Bearer ${created.rawToken}` },
  });
  const m2 = await rawHttpRequest({
    port: enabled.port,
    method: 'GET',
    reqPath: '/v1/models',
    headers: { host: `127.0.0.1:${enabled.port}`, authorization: `Bearer ${created.rawToken}` },
  });
  assert.equal(m1.status, 200);
  assert.equal(m2.status, 200);
  assert.equal(modelsUpstreamHits, 1, '/v1/models must cache upstream catalog within TTL');

  // 3. AutoTitleService sends stream: true and parses SSE response cleanly
  let applied = null;
  const autoTitle = new AutoTitleService({
    resolveUpstream: () => ({ baseUrl: 'https://relay.hardening.example/v1', apiKey: 'sk-hardening-secret-key-9999', defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: mockFetch,
    applyTitle: async ({ title }) => { applied = title; },
  });
  await autoTitle.schedule({ profileId: 'p1', threadId: 't1', text: '帮我把右侧面板的多标签预览和本地桥接口一起做完整' });
  assert.equal(autoTitlePayload?.stream, true, 'AutoTitleService must send stream: true');
  assert.equal(applied, '自动短标题');
});

test('Batch 2.9 E2E: frozen icons, compact bottom bar + aligned version badge, multi-tab RightPane, friendly ENOENT, chat cards & free-model Local Bridge UI', { timeout: 60_000 }, async t => {
  const { host, settings, root } = await testHost(t, { localBridgePort: 0 });
  const repoDir = path.join(root, 'batch29-demo');
  await fs.mkdir(path.join(repoDir, 'ui-src'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'ui-src', 'RightPane.jsx'), 'export function RightPane() {\n  const ok = "crystal";\n  return ok;\n}\n');
  await fs.writeFile(path.join(repoDir, '总回执.md'), '# 批次 2.9 总回执\n\n- 12 枚冻结图标已收口\n- 右侧多标签内容生态已就绪\n');
  await fs.writeFile(path.join(repoDir, 'demo.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  ));
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  await fs.appendFile(path.join(repoDir, 'ui-src', 'RightPane.jsx'), '// updated line\n');

  // Local loopback test web server for lightweight sandbox preview
  const webServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1 id="local-web-ok">Loopback Preview Live</h1></body></html>');
  });
  await new Promise(resolve => webServer.listen(0, '127.0.0.1', resolve));
  const localWebUrl = `http://127.0.0.1:${webServer.address().port}/`;
  t.after(() => new Promise(resolve => webServer.close(resolve)));

  await host.invoke('configure', { ...settings, workspacePath: repoDir, model: 'gpt-6.2-sol' });
  await host.invoke('connect');
  const threadId = (await host.invoke('newThread')).activeThread;
  const mdPath = path.join(repoDir, '总回执.md').replace(/\\/g, '/');
  const missingPath = path.join(repoDir, '鹦鹉骑自行车.html').replace(/\\/g, '/');
  await host.invoke('conversationUpdate', { profileId: host.state().profileId, threadId, title: '右侧内容生态实测' });
  host.items.set(threadId, [
    { id: 'u1', turnId: 'turn-1', role: 'user', text: '把右侧生态做好' },
    {
      id: 'fc1',
      turnId: 'turn-1',
      role: 'activity',
      type: 'fileChange',
      status: 'completed',
      changes: [
        { path: path.join(repoDir, 'ui-src', 'RightPane.jsx'), kind: 'update', diff: '@@ -1,3 +1,4 @@\n export function RightPane() {\n+  // updated line\n }' },
      ],
    },
    {
      id: 'a1',
      turnId: 'turn-1',
      role: 'assistant',
      text: `已完成改造，查看产物：[总回执.md](<${mdPath}>) 和缺失示例 [鹦鹉骑自行车.html](<${missingPath}>)。`,
    },
  ]);
  host.publish();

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
    await page.locator('#chip-git-branch').waitFor({ state: 'visible' });

    // 1. Verify frozen icons, hexagon settings icon, compact bottom bar & exact vertical baseline alignment with #window-build
    const layoutMetrics = await page.evaluate(() => {
      const settingsIcon = document.querySelector('#open-settings svg[data-frozen-icon="settings"]');
      const menuIcon = document.querySelector('#titlebar-menu-btn svg[data-frozen-icon="menu"]');
      const pluginsIcon = document.querySelector('#nav-extensions svg[data-frozen-icon="plugins"]');
      const gitIcon = document.querySelector('#chip-git-branch svg[data-frozen-icon="git"]');
      const metaBar = document.querySelector('.composer-meta-bar');
      const chipDevice = document.getElementById('chip-device');
      const badge = document.getElementById('window-build');
      const metaRect = metaBar.getBoundingClientRect();
      const deviceRect = chipDevice.getBoundingClientRect();
      const badgeRect = badge.getBoundingClientRect();
      return {
        settingsHasHex: Boolean(settingsIcon && settingsIcon.innerHTML.includes('M10.4 4.25a3.2 3.2 0 0 1 3.2 0l4.35 2.52')),
        menuHasTeal: Boolean(menuIcon && menuIcon.innerHTML.includes('#0d9488')),
        pluginsHasTeal: Boolean(pluginsIcon && pluginsIcon.innerHTML.includes('#0d9488')),
        gitHasTeal: Boolean(gitIcon && gitIcon.innerHTML.includes('#0d9488')),
        metaBarHeight: Math.round(metaRect.height),
        badgeBottomGap: Math.round(window.innerHeight - badgeRect.bottom),
        badgeRightGap: Math.round(window.innerWidth - badgeRect.right),
        noCollisionWithDevice: badgeRect.left >= deviceRect.right + 16,
      };
    });
    assert.equal(layoutMetrics.settingsHasHex, true, 'settings button must use hexagonal nut icon');
    assert.equal(layoutMetrics.menuHasTeal, true, 'menu button must use brand teal 3-bar icon');
    assert.equal(layoutMetrics.pluginsHasTeal, true, 'plugins button must use brand teal + icon');
    assert.equal(layoutMetrics.gitHasTeal, true, 'git branch button must use brand teal node icon');
    assert.ok(layoutMetrics.metaBarHeight <= 30, `bottom meta bar height should be <= 30px, got ${layoutMetrics.metaBarHeight}`);
    assert.ok(layoutMetrics.badgeBottomGap >= 2 && layoutMetrics.badgeBottomGap <= 6, `version badge must sit snugly near bottom-right corner, bottomGap=${layoutMetrics.badgeBottomGap}`);
    assert.ok(layoutMetrics.badgeRightGap >= 8 && layoutMetrics.badgeRightGap <= 14, `version badge right gap should be 8-14px, got ${layoutMetrics.badgeRightGap}`);
    assert.equal(layoutMetrics.noCollisionWithDevice, true, 'version badge must not collide with left meta bar');

    // 2. Verify conversation artifact card & turn-end aggregate edit card
    const artifactCard = page.locator('#messages .chat-artifact-card', { hasText: '总回执.md' });
    await artifactCard.waitFor({ state: 'visible' });
    const summary = page.locator('#messages .turn-summary');
    await summary.waitFor({ state: 'visible' });
    assert.match(await summary.innerText(), /已编辑 1 个文件/);

    // Click artifact card -> opens Markdown preview in RightPane, toggle Render / Source
    await artifactCard.click();
    await page.locator('#right-pane').waitFor({ state: 'visible' });
    await page.locator('#right-file-view .right-preview-markdown').waitFor({ state: 'visible' });
    await page.locator('#right-file-view button', { hasText: '源码' }).click();
    await page.locator('#right-file-view .right-code-viewer .code-line').first().waitFor({ state: 'visible' });

    // Click missing artifact card -> renders friendly empty-state card with ZERO raw ENOENT / IPC stack
    await page.locator('#messages .chat-artifact-card', { hasText: '鹦鹉骑自行车.html' }).click();
    await page.locator('#right-missing-card').waitFor({ state: 'visible' });
    const missingText = await page.locator('#right-pane').innerText();
    assert.match(missingText, /文件已移动或删除/);
    assert.doesNotMatch(missingText, /Error invoking remote method|ENOENT|agent:invoke/);
    await page.locator('#right-missing-card button', { hasText: '关闭标签' }).click();
    await page.locator('#right-missing-card').waitFor({ state: 'detached' });

    // 3. Explorer tree expands ui-src & opens RightPane.jsx with line numbers + syntax highlight + VS Code button
    await page.locator('#right-tab-explorer').click();
    await page.locator('[data-tree-path="ui-src"]').click();
    await page.locator('[data-tree-path="ui-src/RightPane.jsx"]').click();
    await page.locator('#right-file-view .right-code-viewer .tok-kw').first().waitFor({ state: 'visible' });
    await page.locator('#right-file-view button', { hasText: 'VS Code 打开' }).waitFor({ state: 'visible' });

    // Image preview from Explorer
    await page.locator('#right-tab-explorer').click();
    await page.locator('[data-tree-path="demo.png"]').click();
    await page.locator('#right-file-view img.right-preview-image').waitFor({ state: 'visible' });

    // 4. Local web preview tab (+ menu -> 本地网页预览) blocks external URL & loads loopback URL + full-width expand (⤢)
    await page.locator('#right-plus-btn').click();
    await page.locator('#right-plus-web').click();
    await page.locator('#right-web-url-input').fill('https://example.com');
    await page.locator('#right-web-go').click();
    await page.locator('#right-web-error').waitFor({ state: 'visible' });
    await page.locator('#right-web-url-input').fill(localWebUrl);
    await page.locator('#right-web-go').click();
    await page.locator('#right-web-iframe').waitFor({ state: 'visible' });

    await page.locator('#right-expand-toggle').click();
    assert.equal(await page.locator('.workspace-split.is-right-expanded').count(), 1);
    await page.locator('#right-expand-toggle').click();
    assert.equal(await page.locator('.workspace-split.is-right-expanded').count(), 0);

    // 5. Click [审阅] on turn summary -> opens RightPane Diff tab
    await summary.locator('.turn-summary-review-btn').click();
    await page.locator('#right-diff-view').waitFor({ state: 'visible' });

    // 6. Settings -> Local Bridge create token defaults to 不限模型 · 动态推理 with collapsed whitelist
    await page.locator('#open-settings').click();
    await page.locator('[data-settings-nav="bridge"]').click();
    await page.locator('#local-bridge-enabled').click();
    await page.locator('#local-bridge-create-token').click();
    await page.locator('#local-bridge-modal').waitFor({ state: 'visible' });
    assert.match(await page.locator('#local-bridge-modal').innerText(), /不限模型 · 动态推理/);
    assert.equal(await page.locator('#bridge-token-adv-body').count(), 0, 'model whitelist must be collapsed by default');
    await page.locator('#bridge-token-submit').click();
    await page.locator('#bridge-token-raw').waitFor({ state: 'visible' });
    await page.locator('#bridge-token-done').click();
    assert.match(await page.locator('#local-bridge-section').innerText(), /不限模型 · 动态推理/);

    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});
