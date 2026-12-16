import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { testHost, testDirectory } from './helpers.mjs';
import { assertSafeAbsolutePath, readBounded, validateWorkspacePath } from '../src/workspace-files.mjs';
import { Workspace } from '../src/workspace.mjs';
import { ProfileStore, MAX_ENGINE_TRUST_SECTIONS } from '../src/profile-store.mjs';
import { LocalBridge, parseResponsesPayload } from '../src/local-bridge.mjs';
import { AutoTitleService } from '../src/auto-title.mjs';
import { normalizeDesktopPrefs, MICA_FALLBACK_BACKGROUND } from '../desktop/window-state.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');
const MCP_SCRIPT = path.join(CLIENT_ROOT, 'tools', 'local-bridge-mcp.mjs');

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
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

test('P0-1: HTML/SVG preview isolation, active web origins, !details.frame deny & zero-side-effect windowOpenHandler', async () => {
  const main = await fs.readFile(path.join(CLIENT_ROOT, 'desktop', 'main.mjs'), 'utf8');
  const rightPane = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'components', 'RightPane.jsx'), 'utf8');
  const indexHtml = await fs.readFile(path.join(CLIENT_ROOT, 'ui', 'index.html'), 'utf8');

  assert.match(indexHtml, /frame-src 'self' thecode-preview: http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
  assert.match(main, /protocol\.registerSchemesAsPrivileged/);
  assert.match(main, /session\.defaultSession\.protocol\.handle\(HTML_PREVIEW_SCHEME/);
  assert.match(main, /connect-src 'none'/);
  assert.match(main, /script-src 'unsafe-inline'/);
  assert.match(main, /if \(!details\.frame \|\| !mainFrame \|\| !sameWebContents\) \{ callback\(\{ cancel: true \}\); return; \}/);
  assert.match(main, /isActiveWebPreviewOrigin\(details\.url\)/);
  assert.match(main, /contents\.setWindowOpenHandler\(\(\) => \{ return \{ action: 'deny' \}; \}\)/);
  assert.doesNotMatch(main, /setWindowOpenHandler[\s\S]{0,200}openExternal/);

  // .svg rendered via restricted data:image/svg+xml img, not HTML srcdoc
  assert.match(rightPane, /data:image\/svg\+xml;base64,/);
  assert.match(rightPane, /id="right-svg-preview-img"/);
  assert.match(rightPane, /registerHtmlPreview/);
  assert.match(rightPane, /setWebPreviewOrigins/);
});

test('P0-2: Windows path boundary rejects UNC/device/ADS/control chars before I/O, unified allowedRoots & workspaceId revocation', async t => {
  const badPaths = [
    '\\\\evil-server\\share\\file',
    '//evil-server/share/file',
    '\\\\?\\C:\\Windows\\System32',
    '\\\\.\\PhysicalDrive0',
    'C:\\projects\\app\\file.txt:hiddenstream',
    'C:\\projects\\app\x00bad',
    'C:\\projects\\app\nbad',
  ];
  for (const p of badPaths) {
    assert.throws(() => assertSafeAbsolutePath(p), /路径|绝对/, `must reject before I/O: ${p}`);
  }

  const { host, root } = await testHost(t);
  const projA = path.join(root, 'projA');
  const projB = path.join(root, 'projB');
  const unreg = path.join(root, 'unregistered');
  await fs.mkdir(projA);
  await fs.mkdir(projB);
  await fs.mkdir(unreg);
  await fs.writeFile(path.join(projA, 'a.txt'), 'hello A', 'utf8');
  await fs.writeFile(path.join(projB, 'b.txt'), 'hello B', 'utf8');

  // Unregistered directory rejected by workspaceOpen, resolveDirectRoot, terminalStart
  await assert.rejects(host.invoke('workspaceOpen', { workspacePath: unreg }), /已登记项目/);
  await assert.rejects(host.invoke('workspaceList', { root: unreg }), /已登记项目/);
  await assert.rejects(host.invoke('terminalStart', { root: unreg }), /已登记项目/);

  // Register projA and projB -> workspaceOpen succeeds
  await host.invoke('projectCreate', { name: 'A', path: projA });
  const createdB = await host.invoke('projectCreate', { name: 'B', path: projB });
  const projBId = createdB.projects.find(p => path.normalize(p.path).toLowerCase() === path.normalize(projB).toLowerCase())?.id;
  assert.ok(projBId);

  const wsB = await host.invoke('workspaceOpen', { workspacePath: projB });
  assert.equal((await host.invoke('workspaceRead', { workspaceId: wsB.id, path: 'b.txt' })).text, 'hello B');

  // Revoke projB -> old workspaceId immediately invalidated
  await host.invoke('projectRemove', { projectId: projBId });
  await assert.rejects(host.invoke('workspaceRead', { workspaceId: wsB.id, path: 'b.txt' }), /项目已改变|授权已撤销/);
  assert.equal(host.workspace.snapshot(), null);

  // init() restoration skips unauthorized saved root
  const runtime2 = path.join(root, 'ws-init-test');
  await fs.mkdir(runtime2);
  await fs.writeFile(path.join(runtime2, 'workspace-state.json'), JSON.stringify({ schema: 1, root: unreg }), 'utf8');
  const wsRestored = await new Workspace(runtime2, { allowedRoots: () => [projA] }).init();
  t.after(() => wsRestored.close());
  assert.equal(wsRestored.snapshot(), null);

  // desktop/main.mjs terminal fallback spawns powershell.exe directly without cmd /c start
  const main = await fs.readFile(path.join(CLIENT_ROOT, 'desktop', 'main.mjs'), 'utf8');
  assert.doesNotMatch(main, /'\/c',\s*'start'/);
  assert.match(main, /openExternalApp\(ps,\s*\['-NoLogo',\s*'-NoExit'\]/);
});

test('P0-3: ProfileStore trust_level enforces ownership, rejects duplicates, normalizes CRLF, never copies tampered base, and LRU-bounds >256 sections', async t => {
  const root = await testDirectory(t);
  const dataRoot = path.join(root, 'data');
  const proj1 = path.join(root, 'p1');
  const rogue = path.join(root, 'rogue-unregistered');
  await fs.mkdir(dataRoot, { recursive: true });
  await fs.mkdir(proj1, { recursive: true });
  await fs.mkdir(rogue, { recursive: true });

  const store = await new ProfileStore(dataRoot).init();
  const record = await store.configure({
    baseUrl: 'https://relay.example.com/v1',
    model: 'gpt-6.2-sol',
    workspacePath: proj1,
    executionMode: 'project',
  });
  const configPath = path.join(store.profileRoot(record.id), 'config.toml');
  const baseToml = await fs.readFile(configPath, 'utf8');
  const realProj1 = await fs.realpath(proj1);
  const realRogue = await fs.realpath(rogue);

  // 1. Unauthorized project path in trust_level is rejected
  await fs.writeFile(configPath, `${baseToml}\n[projects.'${realRogue}']\ntrust_level = "trusted"\n`, 'utf8');
  await assert.rejects(() => store.assertProfile(record), /引擎配置被外部修改/);

  // 2. Duplicate normalized path header is rejected
  await fs.writeFile(
    configPath,
    `${baseToml}\n[projects.'${realProj1}']\ntrust_level = "trusted"\n\n[projects.'${realProj1.toLowerCase()}']\ntrust_level = "untrusted"\n`,
    'utf8'
  );
  await assert.rejects(() => store.assertProfile(record), /引擎配置被外部修改/);

  // 3. CRLF in baseToml does NOT cause false-positive self-lock
  const crlfBase = baseToml.replace(/\n/g, '\r\n');
  await fs.writeFile(configPath, `${crlfBase}\r\n[projects.'${realProj1}']\r\ntrust_level = "trusted"\r\n`, 'utf8');
  await store.assertProfile(record);

  // 4. writeManagedConfig NEVER copies trust sections from a tampered base
  const tamperedBase = baseToml.replace('sandbox_mode = "workspace-write"', 'sandbox_mode = "danger-full-access"');
  await fs.writeFile(configPath, `${tamperedBase}\n[projects.'${realProj1}']\ntrust_level = "trusted"\n`, 'utf8');
  await store.writeManagedConfig(record);
  const rewritten = await fs.readFile(configPath, 'utf8');
  assert.doesNotMatch(rewritten, /\[projects\./, 'must not copy trust sections from tampered base');
  await store.assertProfile(record);

  // 5. > 256 trust sections under registered project subdirs are LRU-bounded to 256 without self-lock
  const manySections = [];
  for (let i = 0; i < MAX_ENGINE_TRUST_SECTIONS + 15; i++) {
    manySections.push(`[projects.'${path.join(realProj1, `sub-${i}`)}']\ntrust_level = "trusted"\n`);
  }
  await fs.writeFile(configPath, `${baseToml}\n${manySections.join('\n')}`, 'utf8');
  await store.writeManagedConfig(record);
  const bounded = await fs.readFile(configPath, 'utf8');
  const count = (bounded.match(/^\[projects\./gm) ?? []).length;
  assert.equal(count, MAX_ENGINE_TRUST_SECTIONS);
  assert.ok(!bounded.includes('sub-0'), 'oldest sections pruned by LRU');
  assert.ok(bounded.includes(`sub-${MAX_ENGINE_TRUST_SECTIONS + 14}`), 'newest sections retained');
  await store.assertProfile(record);
});

test('P0-4: Light Mica cascade unblocked, runtime micaActive gate & dark fallback aligned', async () => {
  const indexHtml = await fs.readFile(path.join(CLIENT_ROOT, 'ui', 'index.html'), 'utf8');
  assert.doesNotMatch(indexHtml, /appearance-preview\.css|workspace\.css|history\.css/);

  const tokensCss = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'tokens.css'), 'utf8');
  const familiarIdx = tokensCss.indexOf(':root[data-design=familiar][data-theme=light]');
  const micaIdx = tokensCss.indexOf(':root[data-mica=true]');
  assert.ok(familiarIdx > 0 && micaIdx > familiarIdx, 'Mica rule must cascade after design palettes');

  assert.equal(normalizeDesktopPrefs({ theme: 'light' }).background, MICA_FALLBACK_BACKGROUND.light);
  assert.equal(normalizeDesktopPrefs({ theme: 'dark' }).background, MICA_FALLBACK_BACKGROUND.dark);

  const main = await fs.readFile(path.join(CLIENT_ROOT, 'desktop', 'main.mjs'), 'utf8');
  assert.match(main, /const micaSnippet = micaActive/);
  assert.match(main, /contents\.on\('dom-ready'/);
});

test('P1-1: LocalBridge port conflict fail-closed, SSE truncation/error/reasoning/finalResponse/quota protection & thin MCP hardening', async t => {
  // 1. Port conflict fail-closed (never silently binds random port)
  const blocker = http.createServer((_req, res) => res.end('occupied'));
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const busyPort = blocker.address().port;

  const root = await testDirectory(t);
  const bridgeBusyPort = new LocalBridge(root, { port: busyPort });
  t.after(() => bridgeBusyPort.close());
  await assert.rejects(() => bridgeBusyPort.setEnabled({ enabled: true }), /已被其他进程占用/);
  assert.equal(bridgeBusyPort.listening, false);
  assert.equal(bridgeBusyPort.actualPort, null);
  assert.equal(bridgeBusyPort.config.enabled, false);
  assert.match(bridgeBusyPort.lastError, /已被其他进程占用/);

  // 2. parseResponsesPayload: rejects truncated SSE, bare {"error":...}, skips reasoning, prefers finalResponse
  assert.throws(
    () => parseResponsesPayload('data: {"type":"response.output_text.delta","delta":"partial"}\n\n', 'text/event-stream'),
    err => err.code === 'UPSTREAM_STREAM_TRUNCATED'
  );
  assert.throws(
    () => parseResponsesPayload('data: {"error":{"code":"server_error","type":"api_error"}}\n\n', 'text/event-stream'),
    err => err.code === 'UPSTREAM_STREAM_ERROR'
  );
  const parsedFinal = parseResponsesPayload([
    'data: {"type":"response.output_text.delta","delta":"片段"}',
    'data: {"type":"response.completed","response":{"output":[{"type":"reasoning","text":"秘密思维链不应泄漏"},{"type":"message","content":[{"type":"output_text","text":"完整正式回复"}]}],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
    '',
  ].join('\n'), 'text/event-stream');
  assert.equal(parsedFinal.text, '完整正式回复');
  assert.equal(parsedFinal.text.includes('思维链'), false);
  assert.equal(parsedFinal.usage.totalTokens, 15);

  // 3. End-to-end LocalBridge: SSE error & truncated stream do NOT deduct daily quota
  let mode = 'bare-error';
  const bridge = new LocalBridge(root, {
    port: 0,
    resolveUpstream: () => ({ baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-test-key-1234567890', defaultModel: 'gpt-6.2-sol' }),
    fetchImpl: async () => {
      if (mode === 'bare-error') {
        return new Response('data: {"error":{"code":"overloaded","type":"server_error"}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (mode === 'failed') {
        return new Response('data: {"type":"response.failed","response":{"error":{"code":"failed"}}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (mode === 'truncated') {
        return new Response('data: {"type":"response.output_text.delta","delta":"cut off"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response([
        'data: {"type":"response.completed","response":{"output":[{"type":"reasoning","text":"HIDDEN"},{"type":"message","content":[{"type":"output_text","text":"OK-FINAL"}]}],"usage":{"total_tokens":9}}}',
        '',
      ].join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await bridge.init();
  t.after(() => bridge.close());
  const view = await bridge.setEnabled({ enabled: true });
  const { rawToken } = await bridge.createToken({ name: 'QuotaTest', dailyLimit: 1 });
  const callChat = () => rawHttpRequest({
    port: view.port,
    method: 'POST',
    reqPath: '/v1/readonly/chat',
    headers: { host: `127.0.0.1:${view.port}`, authorization: `Bearer ${rawToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'test' }),
  });

  mode = 'bare-error';
  assert.equal((await callChat()).status, 502);
  assert.equal(bridge.view().tokens[0].usedToday, 0, 'bare error frame must not deduct quota');

  mode = 'failed';
  assert.equal((await callChat()).status, 502);
  assert.equal(bridge.view().tokens[0].usedToday, 0, 'response.failed must not deduct quota');

  mode = 'truncated';
  const truncRes = await callChat();
  assert.equal(truncRes.status, 502);
  assert.equal(truncRes.json.error.code, 'UPSTREAM_STREAM_TRUNCATED');
  assert.equal(bridge.view().tokens[0].usedToday, 0, 'truncated SSE must not deduct quota');

  mode = 'ok';
  const okRes = await callChat();
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.text, 'OK-FINAL');
  assert.equal(bridge.view().tokens[0].usedToday, 1);

  // 4. Thin MCP handles params: null without crashing & rejects invalid JSON / premature close
  const badBridge = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let parsedCall = null;
    try { parsedCall = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    if (req.url === '/v1/models' || (req.url === '/v1/mcp/call' && parsedCall?.name === 'list_models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-valid-json{');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
    res.write('{"text":"cut');
    res.destroy();
  });
  await new Promise(resolve => badBridge.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => badBridge.close(resolve)));

  const mcpProc = spawn(process.execPath, [MCP_SCRIPT], {
    env: {
      ...process.env,
      THECODE_LOCAL_URL: `http://127.0.0.1:${badBridge.address().port}`,
      THECODE_LOCAL_TOKEN: 'tc_loc_dummy_token_for_mcp_test_1234',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { mcpProc.kill(); } catch {} });

  const responses = new Map();
  let buf = '';
  mcpProc.stdout.setEncoding('utf8');
  mcpProc.stdout.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      responses.get(msg.id)?.(msg);
    }
  });
  const rpcCall = msg => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP timeout for id=${msg.id}`)), 5000);
    responses.set(msg.id, res => { clearTimeout(timer); responses.delete(msg.id); resolve(res); });
    mcpProc.stdin.write(JSON.stringify(msg) + '\n');
  });

  const initRes = await rpcCall({ jsonrpc: '2.0', id: 1, method: 'initialize', params: null });
  assert.equal(initRes.result.serverInfo.name, 'thecode-local-bridge');
  const invalidJsonRes = await rpcCall({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_models', arguments: null } });
  assert.equal(invalidJsonRes.result.isError, true);
  assert.match(invalidJsonRes.result.content[0].text, /无效的 JSON/);
  const prematureRes = await rpcCall({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ask_readonly', arguments: { prompt: 'hi' } } });
  assert.equal(prematureRes.result.isError, true);
});

test('P1-2: readBounded distinguishes in-limit growth (WORKSPACE_CONFLICT) vs over-limit (WORKSPACE_SIZE), allowMissingLeaf leaf-only, terminal workspaceId binding & drain-on-close', async t => {
  const root = await testDirectory(t);
  const filePath = path.join(root, 'grow.txt');
  await fs.writeFile(filePath, '0123456789ABCDEF', 'utf8'); // 16 bytes

  // In-limit growth: expectedSize=5, limit=100, actual=16 -> WORKSPACE_CONFLICT (not WORKSPACE_SIZE)
  const h1 = await fs.open(filePath, 'r');
  try {
    await assert.rejects(
      () => readBounded(h1, 100, 'too big', 5),
      err => err.code === 'WORKSPACE_CONFLICT'
    );
  } finally { await h1.close(); }

  // Over-limit growth: expectedSize=5, limit=10, actual=16 -> WORKSPACE_SIZE
  const h2 = await fs.open(filePath, 'r');
  try {
    await assert.rejects(
      () => readBounded(h2, 10, 'too big', 5),
      err => err.code === 'WORKSPACE_SIZE'
    );
  } finally { await h2.close(); }

  // validateWorkspacePath({ allowMissingLeaf: true }) only allows missing leaf, not missing ancestor
  const leafOk = await validateWorkspacePath(root, 'new-leaf.txt', { allowMissingLeaf: true });
  assert.equal(leafOk.stat, null);
  await assert.rejects(
    () => validateWorkspacePath(root, 'missing-dir/new-leaf.txt', { allowMissingLeaf: true }),
    err => err.code === 'ENOENT'
  );

  // terminalWrite / Resize / Stop require workspaceId (never fall back to this.current.terminal when missing)
  const runtime = path.join(root, 'rt');
  await fs.mkdir(runtime);
  const ws = await new Workspace(runtime).init();
  t.after(() => ws.close());
  await ws.invoke('workspaceOpen', { workspacePath: root });
  await assert.rejects(() => ws.invoke('terminalWrite', { id: 'any', data: 'x' }), /项目已改变/);
  await assert.rejects(() => ws.invoke('terminalResize', { id: 'any', cols: 80, rows: 24 }), /项目已改变/);
  await assert.rejects(() => ws.invoke('terminalStop', { id: 'any' }), /项目已改变/);
});

test('P1-3: AutoTitle profileId isolation & generation-safe cleanup; AgentHost conversationDelete clears scoped maps & turnStates', async t => {
  // 1. AutoTitleService passes profileId to resolveUpstream and protects inFlight map across abortAll + reschedule
  const seenProfileIds = [];
  let releaseFirst;
  const firstCall = new Promise(resolve => { releaseFirst = resolve; });
  const applied = [];
  const svc = new AutoTitleService({
    resolveUpstream: profileId => {
      seenProfileIds.push(profileId);
      return { baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-key-1234567890', defaultModel: 'gpt-6.2-sol' };
    },
    fetchImpl: async (_url, { signal }) => {
      if (seenProfileIds.length === 1) {
        await firstCall;
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(JSON.stringify({ output_text: '精准短标题' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    applyTitle: async entry => applied.push(entry),
  });

  const p1 = svc.schedule({ profileId: 'p-111111111111111111111111', threadId: 't1', text: '这是一段足够长的首条用户消息用于测试自动短标题生成' });
  svc.abortAll();
  const p2 = svc.schedule({ profileId: 'p-111111111111111111111111', threadId: 't1', text: '这是第二代足够长的首条用户消息用于验证代际防误删逻辑' });
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.deepEqual(seenProfileIds, ['p-111111111111111111111111', 'p-111111111111111111111111']);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].title, '精准短标题');
  svc.close();

  // 2. AgentHost conversationDelete removes `${profileId}/${tid}` from tokenUsage/requestOutcomes & deletes turnStates
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const record = host.store.selected;
  const tid = 'thread_cleanup_210';
  record.threads.unshift({ id: tid, title: '待删对话', createdAt: new Date().toISOString(), projectId: record.projectId });
  await host.store.save();
  const scopedKey = `${record.id}/${tid}`;
  host.tokenUsage.set(scopedKey, { total: { totalTokens: 42 } });
  host.requestOutcomes.set(scopedKey, 'completed');
  host.turnStates.set(tid, { status: 'done' });
  await host.invoke('conversationDelete', { profileId: record.id, threadId: tid });
  assert.equal(host.tokenUsage.has(scopedKey), false);
  assert.equal(host.requestOutcomes.has(scopedKey), false);
  assert.equal(host.turnStates.has(tid), false);
});

test('UI micro-polishes (item 9) & repo dead-code slimming (item 10)', async () => {
  const tokensCss = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'tokens.css'), 'utf8');
  const layoutCss = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'layout.css'), 'utf8');
  const componentsManifest = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', 'components.css'), 'utf8');
  const moduleCssParts = [componentsManifest];
  for (const m of componentsManifest.matchAll(/@import\s+['"]\.\/([^'"]+)['"]\s*;/g)) {
    moduleCssParts.push(await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'styles', ...m[1].split('/')), 'utf8'));
  }
  const componentsCss = moduleCssParts.join('\n');
  const settingsPage = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'pages', 'SettingsPage.jsx'), 'utf8');
  const settingsIcons = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'components', 'SettingsIcons.jsx'), 'utf8');
  const iconRail = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'components', 'IconRail.jsx'), 'utf8');
  const appStore = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'store', 'app-store.js'), 'utf8');
  const extensionsJs = await fs.readFile(path.join(CLIENT_ROOT, 'ui', 'extensions.mjs'), 'utf8');
  const pkgJson = JSON.parse(await fs.readFile(path.join(CLIENT_ROOT, 'package.json'), 'utf8'));

  // 3 UI micro-polishes
  assert.match(tokensCss, /--user-bubble:\s*#f3f3f2;/);
  assert.match(tokensCss, /--user-bubble:\s*#262624;/);
  assert.doesNotMatch(tokensCss, /--user-bubble:\s*#eef4fd/);
  assert.match(layoutCss, /\.window-build\s*\{[\s\S]*?right:\s*10px;[\s\S]*?bottom:\s*3px;/);
  assert.match(componentsCss, /\.composer \.send-button:disabled\s*\{[^}]*cursor:\s*default;/);

  // Settings effort choices + IconRail + disposeApp
  assert.doesNotMatch(settingsPage, /conversationDefault\('effort'\)\s*\?\?\s*'high'/);
  assert.match(settingsPage, /跟随默认/);
  assert.match(iconRail, /if \(page === 'conversation'\) exitComposingNew\(\);/);
  assert.match(appStore, /appListenersAbort\?\.abort\(\)/);
  assert.doesNotMatch(appStore, /pageHistorySignal/);

  // Extensions aligned to frozen icons, SettingsIcons dead branches removed
  assert.match(extensionsJs, /getFrozenIconSpec/);
  assert.doesNotMatch(settingsIcons, /\bbrain:\s*\(/);
  assert.doesNotMatch(settingsIcons, /\bgrid:\s*\(/);
  assert.doesNotMatch(settingsIcons, /\bsearch:\s*\(/);

  // Dead CSS & themes cleaned while preserving dusk & @preact/preset-vite
  assert.doesNotMatch(tokensCss, /data-design=(?:signal|orbit|quiet)/);
  assert.match(tokensCss, /data-design=dusk/);
  assert.doesNotMatch(componentsCss, /\.appearance-swatch/);
  assert.ok(pkgJson.devDependencies['@preact/preset-vite']);

  // Dead files removed
  const removedFiles = [
    'ui/workspace.mjs',
    'ui/workspace.css',
    'ui/history.mjs',
    'ui/history.css',
    'ui/usage-view.mjs',
    'ui-src/components/DiffDrawer.jsx',
  ];
  for (const rel of removedFiles) {
    await assert.rejects(fs.stat(path.join(CLIENT_ROOT, rel)), { code: 'ENOENT' }, `dead file must be removed: ${rel}`);
  }
  const scriptEntries = await fs.readdir(path.join(CLIENT_ROOT, 'scripts'));
  assert.equal(scriptEntries.some(name => /\.bak(?:[-.]|$)/i.test(name)), false, 'stale .bak files must remain removed from scripts/');
});

test('Gate 1 cross-model review fixes: CSP sandbox, reserved Win paths, SSE edge cases & no self-lock after projectRemove', async t => {
  // 1. Desktop main hardening
  const mainSrc = await fs.readFile(path.join(CLIENT_ROOT, 'desktop', 'main.mjs'), 'utf8');
  assert.match(mainSrc, /HTML_PREVIEW_CSP\s*=\s*"sandbox allow-scripts;/);
  assert.match(mainSrc, /if \(!details\.frame \|\| !mainFrame \|\| !sameWebContents\)/);
  assert.match(mainSrc, /event\.senderFrame === window\.webContents\.mainFrame/);

  // 2. Windows reserved device names & trailing dot/space rejected before I/O
  if (process.platform === 'win32') {
    assert.throws(() => assertSafeAbsolutePath('C:\\tmp\\CON'), { code: 'WORKSPACE_PATH' });
    assert.throws(() => assertSafeAbsolutePath('C:\\tmp\\NUL.txt'), { code: 'WORKSPACE_PATH' });
    assert.throws(() => assertSafeAbsolutePath('C:\\tmp\\trailing.'), { code: 'WORKSPACE_PATH' });
    assert.throws(() => assertSafeAbsolutePath('C:\\tmp\\trailing '), { code: 'WORKSPACE_PATH' });
  }

  // 3. SSE parser edge cases (string error, malformed JSON + [DONE], incomplete status, usage tail frame preservation)
  assert.throws(
    () => parseResponsesPayload('data: {"error":"rate_limit_exceeded"}\n\ndata: [DONE]\n\n', 'text/event-stream'),
    err => err?.code === 'UPSTREAM_STREAM_ERROR' && err.upstreamCode === 'rate_limit_exceeded'
  );
  assert.throws(
    () => parseResponsesPayload('data: {broken-json\n\ndata: [DONE]\n\n', 'text/event-stream'),
    err => err?.code === 'UPSTREAM_INVALID_RESPONSE'
  );
  assert.throws(
    () => parseResponsesPayload('data: {"type":"response.completed","response":{"status":"incomplete","output":[]}}\n\n', 'text/event-stream'),
    err => err?.code === 'UPSTREAM_STREAM_ERROR'
  );
  const preserved = parseResponsesPayload([
    'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"summary_text","text":"HIDDEN_SUMMARY"},{"type":"output_text","text":"KEEP_THIS"}]}]}}',
    '',
    'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n'), 'text/event-stream');
  assert.equal(preserved.text, 'KEEP_THIS');
  assert.equal(preserved.usage.totalTokens, 20);

  // 4. Removing a project with existing trust section in config.toml must prune it and NOT self-lock assertProfile()
  const { host, root } = await testHost(t);
  const projA = path.join(root, 'projA');
  const projB = path.join(root, 'projB');
  await fs.mkdir(projA, { recursive: true });
  await fs.mkdir(projB, { recursive: true });
  await host.invoke('configure', { baseUrl: 'https://relay.example.com/v1', model: 'gpt-6.2-sol', workspacePath: projA, apiKey: 'sk-test-1234567890' });
  const projAEntry = host.store.listProjectsView().find(p => path.normalize(p.path).toLowerCase() === path.normalize(projA).toLowerCase());
  await host.invoke('projectCreate', { name: 'ProjB', path: projB });
  const projBEntry = host.store.listProjectsView().find(p => path.normalize(p.path).toLowerCase() === path.normalize(projB).toLowerCase());
  await host.invoke('projectSwitch', { projectId: projAEntry.id });
  const record = host.store.selected;
  const configPath = path.join(host.store.profileRoot(record.id), 'config.toml');
  const baseToml = await fs.readFile(configPath, 'utf8');
  await fs.writeFile(configPath, `${baseToml}\n[projects.'${projB}']\ntrust_level = "trusted"\n`, 'utf8');
  await host.store.assertProfile(record); // valid while ProjB exists
  await host.invoke('projectRemove', { projectId: projBEntry.id });
  await host.store.assertProfile(host.store.selected); // must NOT self-lock after ProjB is removed
  const afterToml = await fs.readFile(configPath, 'utf8');
  assert.equal(afterToml.includes(projB), false, 'removed project trust section should be pruned from config.toml');

  // 5. No duplicate bridge-revoke-cancel ID in SettingsPage
  const settingsPage = await fs.readFile(path.join(CLIENT_ROOT, 'ui-src', 'pages', 'SettingsPage.jsx'), 'utf8');
  assert.equal((settingsPage.match(/id="bridge-revoke-cancel"/g) || []).length, 1);
});
