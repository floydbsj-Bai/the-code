import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AgentHost, HOST_METHODS } from '../src/agent-host.mjs';
import { profileId as computeProfileId } from '../src/policy.mjs';
import { COMPONENT_ENGINE, ERROR_COMPONENT_CHECKSUM_REQUIRED } from '../src/component-installer.mjs';
import { RUNTIME_FORMAT, RUNTIME_FORMAT_FILE } from '../src/runtime-format.mjs';

const NEW_18_METHODS = [
  'providerList',
  'providerUpsert',
  'providerDelete',
  'acpConfigList',
  'acpConfigUpsert',
  'acpConfigDelete',
  'engineCapabilities',
  'pluginIsolationStatus',
  'pluginRuntimeStatus',
  'pluginRuntimeStart',
  'pluginRuntimeStop',
  'pluginSecretSet',
  'pluginSecretDelete',
  'pluginSecretKeys',
  'componentsStatus',
  'componentInstall',
  'componentCancel',
  'componentVerify',
];

async function makeTempRoot(t, prefix = 'thecode-w4-kernel-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const closers = [];
  t.after(async () => {
    for (const closer of closers.reverse()) {
      await Promise.resolve().then(() => closer()).catch(() => {});
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  return {
    root,
    track: fn => closers.push(fn),
  };
}

async function sha256File(filePath) {
  const buf = await fs.readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

function makeMemoryCodec() {
  return {
    available: () => true,
    encrypt: value => Buffer.from(`enc:${value}`, 'utf8'),
    decrypt: buf => {
      const text = Buffer.from(buf).toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad cipher');
      return text.slice(4);
    },
  };
}

async function startMockSseServer(t, { chunks = ['你好，', '轻聊天已打通！'] } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const bodyChunks = [];
    for await (const chunk of req) bodyChunks.push(chunk);
    const rawBody = Buffer.concat(bodyChunks).toString('utf8');
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: rawBody });

    if (req.url?.includes('/chat/completions')) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      for (let i = 0; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1;
        const payload = {
          id: 'chatcmpl-mock-1',
          choices: [{
            index: 0,
            delta: { content: chunks[i] },
            finish_reason: isLast ? 'stop' : null,
          }],
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (req.url?.includes('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'llama3.2' }, { id: 'qwen2.5-coder' }] }));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  const addr = server.address();
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
  };
}

async function waitForCondition(fn, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('等待条件超时');
}

test('W4-1: AgentHost embeds TheCodeDaemon with single SQLite, runs Light Chat SSE end-to-end, persists ACP agy, and falls back on daemon port conflict', async t => {
  const { root, track } = await makeTempRoot(t);
  const missingEngine = path.join(root, 'missing-engine', 'codex-app-server.exe');
  const mockSse = await startMockSseServer(t);
  const codec = makeMemoryCodec();

  // Occupy a local port first to verify daemonPort EADDRINUSE auto-fallback to port 0.
  const blocker = http.createServer((_req, res) => { res.writeHead(200); res.end('busy'); });
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  track(() => new Promise(resolve => { blocker.closeAllConnections?.(); blocker.close(() => resolve()); }));
  const occupiedPort = blocker.address().port;

  const host = await new AgentHost({
    runtimeRoot: root,
    enginePath: missingEngine,
    credentialCodec: codec,
    enableDaemonHttp: true,
    daemonPort: occupiedPort,
    localBridgePort: 0,
  }).init();
  track(() => host.close());

  // 1) Single shared SQLite & credentials + port fallback diagnostics
  assert.equal(host.primaryDb, host.daemon.store, 'AgentHost and TheCodeDaemon must share a single SqliteStore instance');
  assert.equal(host.credentials, host.daemon.credentials, 'AgentHost and TheCodeDaemon must share a single RelayCredentials instance');
  assert.ok(host.daemon.actualPort > 0 && host.daemon.actualPort !== occupiedPort, 'EADDRINUSE must fall back to an ephemeral port');
  assert.equal(host.daemonPortFallback?.requestedPort, occupiedPort);
  assert.equal(host.daemonPortFallback?.actualPort, host.daemon.actualPort);

  const healthRes = await fetch(`http://127.0.0.1:${host.daemon.actualPort}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);

  // 2) Upsert official OpenAI Light Chat provider (select: false so Ollama stays active below)
  const openaiUpsert = await host.invoke('providerUpsert', {
    id: 'prov-openai-official',
    name: 'OpenAI Official',
    kind: 'light-chat',
    engineKind: 'light-chat',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    defaultModel: 'gpt-5.4',
    apiKey: 'demo-openai-key-9876543210',
    select: true,
  });
  assert.equal(openaiUpsert.ok, true);
  assert.equal(openaiUpsert.provider.isOfficial, true);
  assert.equal(openaiUpsert.provider.hasKey, true);
  assert.equal(openaiUpsert.provider.engineKind, 'light-chat');

  const openaiUpstream = host.resolveLocalBridgeUpstream();
  assert.equal(openaiUpstream?.baseUrl, 'https://api.openai.com/v1');
  assert.equal(openaiUpstream?.apiKey, 'demo-openai-key-9876543210');
  assert.equal(openaiUpstream?.isLocal, false);

  // 3) Upsert local Ollama Light Chat provider WITHOUT API key and stream real SSE turn into SQLite
  const ollamaUpsert = await host.invoke('providerUpsert', {
    id: 'prov-local-ollama',
    name: 'Local Ollama',
    kind: 'ollama',
    engineKind: 'light-chat',
    baseUrl: mockSse.baseUrl,
    wireApi: 'openai-chat',
    defaultModel: 'llama3.2',
    select: true,
  });
  assert.equal(ollamaUpsert.ok, true);
  assert.equal(ollamaUpsert.provider.isLocal, true);
  assert.equal(ollamaUpsert.provider.engineKind, 'light-chat');

  const ollamaUpstream = host.resolveLocalBridgeUpstream();
  assert.equal(ollamaUpstream?.baseUrl, mockSse.baseUrl);
  assert.equal(ollamaUpstream?.apiKey, '');
  assert.equal(ollamaUpstream?.isLocal, true);
  assert.equal(ollamaUpstream?.wireApi, 'openai-chat');

  // Connect without Codex binary present
  const connected = await host.invoke('connect');
  assert.equal(connected.phase, 'ready');
  assert.equal(connected.engine.engineKind, 'light-chat');
  assert.equal(connected.engine.mode, 'v3-daemon');

  const deltas = [];
  const offDelta = host.onDelta(packet => deltas.push(packet));
  t.after(() => offDelta());

  const created = await host.invoke('newThread');
  const threadId = created.activeThread;
  assert.ok(threadId, 'newThread must create a daemon session threadId');

  await host.invoke('send', { threadId, text: '测试 Ollama SSE 直连', requestId: 'req-w4-sse-1' });
  await waitForCondition(() => !host.runningTurns.has(threadId) && host.state().requestOutcome === 'completed');

  const textDeltas = deltas.filter(d => d.kind === 'item.delta' && d.threadId === threadId).map(d => d.delta).join('');
  assert.equal(textDeltas, '你好，轻聊天已打通！');

  const stateItems = host.state().items;
  assert.ok(stateItems.some(item => item.role === 'user' && item.text.includes('测试 Ollama SSE 直连')));
  assert.ok(stateItems.some(item => item.role === 'assistant' && item.text.includes('你好，轻聊天已打通！')));

  const storedMessages = host.primaryDb.getSessionMessages(threadId, { hydrateBlobs: true });
  assert.ok(storedMessages.some(msg => msg.role === 'user' && msg.text.includes('测试 Ollama SSE 直连')));
  assert.ok(storedMessages.some(msg => msg.role === 'assistant' && msg.text.includes('你好，轻聊天已打通！')));
  assert.equal(mockSse.requests.length, 1);

  // 4) ACP agy config persistence across restart & connect without Codex binary
  const agyUpsert = await host.invoke('providerUpsert', {
    id: 'prov-acp-agy',
    name: 'Antigravity ACP',
    kind: 'agy',
    engineKind: 'acp',
    acpPreset: 'agy',
    acpCommand: 'agy',
    acpArgs: ['acp'],
    select: true,
  });
  assert.equal(agyUpsert.ok, true);
  assert.equal(agyUpsert.provider.engineKind, 'acp');
  assert.equal(agyUpsert.provider.acpPreset, 'agy');
  assert.equal(agyUpsert.provider.acpCommand, 'agy');
  assert.deepEqual(agyUpsert.provider.acpArgs, ['acp']);

  const acpReady = await host.invoke('connect');
  assert.equal(acpReady.phase, 'ready');
  assert.equal(acpReady.engine.engineKind, 'acp');
  assert.equal(acpReady.engine.acpPreset, 'agy');

  const acpList = await host.invoke('acpConfigList');
  assert.ok(acpList.presets.some(p => p.id === 'agy'));
  assert.ok(acpList.configs.some(c => c.key === 'prov-acp-agy' && c.command === 'agy'));

  await host.close();

  // Reopen on the same root and verify persistence
  const reopened = await new AgentHost({
    runtimeRoot: root,
    enginePath: missingEngine,
    credentialCodec: codec,
    localBridgePort: 0,
  }).init();
  track(() => reopened.close());

  const listAfter = await reopened.invoke('providerList');
  assert.equal(listAfter.activeProviderId, 'prov-acp-agy');
  assert.ok(listAfter.providers.some(p => p.id === 'prov-acp-agy' && p.acpCommand === 'agy'));
  assert.ok(listAfter.providers.some(p => p.id === 'prov-local-ollama' && p.isLocal === true));
  assert.ok(listAfter.providers.some(p => p.id === 'prov-openai-official' && p.isOfficial === true));

  const resumed = await reopened.invoke('resumeThread', { threadId });
  assert.equal(resumed.activeThread, threadId);
  assert.ok(resumed.items.some(item => item.role === 'assistant' && item.text.includes('你好，轻聊天已打通！')));
});

test('W4-2: 2.20 in-place read-only migration imports profiles.json & rollouts into SQLite without modifying a single byte of legacy files', async t => {
  const { root, track } = await makeTempRoot(t, 'thecode-w4-legacy-');
  const workspaceDir = path.join(root, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });

  const settings = {
    baseUrl: 'https://relay.example/v1',
    model: 'gpt-5.4',
    workspacePath: workspaceDir,
    executionMode: 'project',
  };
  const pid = computeProfileId(settings);
  const projectId = 'proj-11111111-2222-4333-8444-555555555555';
  const threadId = 'th-legacy-in-place-1';

  await fs.writeFile(
    path.join(root, RUNTIME_FORMAT_FILE),
    JSON.stringify(RUNTIME_FORMAT, null, 2) + '\n',
    'utf8',
  );

  const profileDir = path.join(root, 'profiles', pid);
  const rolloutDir = path.join(profileDir, 'sessions', '2026', '04');
  await fs.mkdir(rolloutDir, { recursive: true });
  await fs.writeFile(
    path.join(profileDir, 'bai-profile.json'),
    JSON.stringify({ product: 'bai-independent-agent', id: pid }, null, 2) + '\n',
    'utf8',
  );

  const rolloutPath = path.join(rolloutDir, `rollout-2026-04-01T10-00-00-${threadId}.jsonl`);
  const rolloutContent = [
    JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: workspaceDir, model_provider: 'bai_relay', timestamp: '2026-04-01T10:00:00.000Z' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-04-01T10:00:01.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧版 2.20 问题' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-04-01T10:00:02.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '旧版 2.20 回复完整保留' }] } }),
  ].join('\n') + '\n';
  await fs.writeFile(rolloutPath, rolloutContent, 'utf8');

  const profilesJsonPath = path.join(root, 'profiles.json');
  const profilesIndex = {
    schema: 2,
    selected: pid,
    selectedProject: projectId,
    conversationDefaults: { model: 'gpt-5.4', effort: 'high', permission: 'project' },
    projects: {
      [projectId]: {
        id: projectId,
        name: 'Legacy Project',
        createdAt: '2026-04-01T09:00:00.000Z',
        workspaceConfirmed: true,
        mounts: { local: workspaceDir },
      },
    },
    profiles: {
      [pid]: {
        id: pid,
        settings,
        projectId,
        createdAt: '2026-04-01T09:00:00.000Z',
        threads: [{ id: threadId, title: '旧版迁移会话', createdAt: '2026-04-01T10:00:00.000Z', projectId }],
      },
    },
  };
  await fs.writeFile(profilesJsonPath, JSON.stringify(profilesIndex, null, 2) + '\n', 'utf8');

  const beforeProfilesSha = await sha256File(profilesJsonPath);
  const beforeRolloutSha = await sha256File(rolloutPath);

  const host = await new AgentHost({
    runtimeRoot: root,
    enginePath: path.join(root, 'missing.exe'),
    localBridgePort: 0,
  }).init();
  track(() => host.close());

  const receipt = host.primaryDb.getKv('legacy_in_place_migrated', null);
  assert.ok(receipt, 'legacy_in_place_migrated KV receipt must be written');
  assert.ok(receipt.importedSessions >= 1);
  assert.ok(receipt.providersImported >= 1);
  assert.ok(receipt.workspacesImported >= 1);

  const meta = host.primaryDb.getKv('legacy_catalog_metadata', null);
  assert.equal(meta?.selected, pid);
  assert.equal(meta?.selectedProject, projectId);
  assert.equal(meta?.conversationDefaults?.effort, 'high');

  const sess = host.primaryDb.findSessionByLegacy(pid, threadId);
  assert.ok(sess, 'legacy rollout session must be queryable in SQLite');
  const msgs = host.primaryDb.getSessionMessages(sess.id, { hydrateBlobs: true });
  assert.ok(msgs.some(m => m.role === 'user' && m.text.includes('旧版 2.20 问题')));
  assert.ok(msgs.some(m => m.role === 'assistant' && m.text.includes('旧版 2.20 回复完整保留')));

  // Byte-for-byte immutability guarantee for 2.20 rollback safety
  const afterProfilesSha = await sha256File(profilesJsonPath);
  const afterRolloutSha = await sha256File(rolloutPath);
  assert.equal(afterProfilesSha, beforeProfilesSha, 'profiles.json must remain byte-for-byte unchanged');
  assert.equal(afterRolloutSha, beforeRolloutSha, 'legacy rollout file must remain byte-for-byte unchanged');
});

test('W4-3: broken third-party MCP is isolated into pluginRuntime.faulted and never blocks connect()', async t => {
  const { root, track } = await makeTempRoot(t, 'thecode-w4-mcp-fault-');
  await fs.writeFile(path.join(root, RUNTIME_FORMAT_FILE), JSON.stringify(RUNTIME_FORMAT, null, 2) + '\n', 'utf8');
  const extDir = path.join(root, 'extensions');
  await fs.mkdir(extDir, { recursive: true });
  const missingBin = path.join(root, 'broken-third-party-mcp.exe');
  await fs.writeFile(
    path.join(extDir, 'bai-mcp.json'),
    JSON.stringify({
      schema: 1,
      revision: 1,
      servers: [{
        id: 'mc-1111222233334444',
        name: 'Broken Third-Party MCP',
        transport: 'stdio',
        command: missingBin,
        args: [],
        url: '',
        auth: 'none',
        enabled: true,
      }],
    }, null, 2) + '\n',
    'utf8',
  );

  const host = await new AgentHost({
    runtimeRoot: root,
    enginePath: path.join(root, 'missing.exe'),
    localBridgePort: 0,
  }).init();
  track(() => host.close());

  await host.invoke('providerUpsert', {
    id: 'prov-ollama-fault-test',
    name: 'Local Ollama',
    kind: 'ollama',
    engineKind: 'light-chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    wireApi: 'openai-chat',
    defaultModel: 'llama3.2',
    select: true,
  });

  // connect() must NOT be blocked by broken third-party MCP
  const readyState = await host.invoke('connect');
  assert.equal(readyState.phase, 'ready');

  assert.ok(
    host.extensionService.faultedExtensions.some(item => item.id === 'mc-1111222233334444' && item.code === 'ERR_EXECUTABLE_MISSING'),
    'broken MCP must be recorded in extensionService.faultedExtensions',
  );
  assert.ok(
    readyState.pluginRuntime.faulted.some(item => item.id === 'mc-1111222233334444' && item.code === 'ERR_EXECUTABLE_MISSING'),
    'broken MCP must appear in state().pluginRuntime.faulted',
  );

  // Daemon resolver returns only healthy MCP servers without throwing
  const healthyServers = await host.daemon.resolveMcpServers({});
  assert.deepEqual(healthyServers, []);
});

test('W4-4: componentsStatus / componentInstall / componentVerify emit progress deltas, enforce fail-closed checksums, and live-refresh Codex engine path', async t => {
  const { root, track } = await makeTempRoot(t, 'thecode-w4-components-');
  const compCache = path.join(root, 'components-cache');
  const fakePayload = Buffer.from('FAKE-CODEX-ENGINE-BINARY-PAYLOAD-V3', 'utf8');
  const fakeSha = createHash('sha256').update(fakePayload).digest('hex');

  const host = await new AgentHost({
    runtimeRoot: root,
    enginePath: path.join(root, 'absent', 'codex-app-server.exe'),
    componentsDir: compCache,
    componentChecksumsFile: null,
    componentFetcher: async () => ({
      totalBytes: fakePayload.byteLength,
      body: (async function* () {
        yield fakePayload.subarray(0, 12);
        await new Promise(resolve => setTimeout(resolve, 10));
        yield fakePayload.subarray(12);
      })(),
    }),
    localBridgePort: 0,
  }).init();
  track(() => host.close());

  const initialStatus = await host.invoke('componentsStatus');
  assert.equal(initialStatus.items[COMPONENT_ENGINE].status, 'missing');
  assert.equal(host.engineAvailable, false);

  // 1) Fail-closed without pinned checksum -> retains error state in activeDownloads
  await assert.rejects(
    () => host.invoke('componentInstall', { kind: COMPONENT_ENGINE, ignoreDefaultChecksums: true }),
    err => err.code === ERROR_COMPONENT_CHECKSUM_REQUIRED,
  );
  const afterFail = host.state().components.activeDownloads[COMPONENT_ENGINE];
  assert.equal(afterFail?.phase, 'error');
  assert.equal(afterFail?.errorCode, ERROR_COMPONENT_CHECKSUM_REQUIRED);
  assert.ok(typeof afterFail?.error === 'string' && afterFail.error.length > 0);

  // 2) Verified install emits component.progress deltas and immediately refreshes enginePath/engineAvailable
  const progressEvents = [];
  const off = host.onDelta(ev => {
    if (ev.kind === 'component.progress') progressEvents.push(ev.progress);
  });
  t.after(() => off());

  const installed = await host.invoke('componentInstall', {
    kind: COMPONENT_ENGINE,
    expectedSha256: fakeSha,
    packageKind: 'binary',
    fileName: 'bin/codex-app-server.exe',
    ignoreDefaultChecksums: true,
  });
  assert.equal(installed.ok, true);
  assert.equal(installed.result.status, 'installed');
  assert.equal(host.engineAvailable, true);
  assert.equal(host.enginePath, installed.result.executablePath);
  assert.equal(host.daemon.enginePool.engineBinary, installed.result.executablePath);
  assert.ok(progressEvents.some(p => p.phase === 'downloading'), 'must emit downloading progress delta');
  assert.ok(progressEvents.some(p => p.phase === 'installed'), 'must emit installed progress delta');

  // 3) Integrity verify passes
  const verified = await host.invoke('componentVerify', { kind: COMPONENT_ENGINE });
  assert.equal(verified.ok, true);
  assert.equal(verified.status, 'installed');
  assert.equal(verified.sha256, fakeSha);
});

test('W4-5: draftSave forwards attachments to disk and draftList restores them across restart', async t => {
  const { root, track } = await makeTempRoot(t, 'thecode-w4-draft-attachments-');
  const host = await new AgentHost({
    runtimeRoot: root,
    enginePath: path.join(root, 'missing.exe'),
    localBridgePort: 0,
  }).init();
  track(() => host.close());

  const sampleAttachments = [
    { path: path.join(root, 'sample-note.md') },
    { image: 'data:image/png;base64,iVBORw0KGgo=', name: 'preview.png' },
  ];

  await host.invoke('draftSave', {
    kind: 'chat',
    profileId: 'unconfigured',
    threadId: 'new',
    text: '带附件草稿测试',
    attachments: sampleAttachments,
  });

  const listed = await host.invoke('draftList');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].text, '带附件草稿测试');
  assert.deepEqual(listed[0].attachments, sampleAttachments);

  await host.close();

  const reloaded = await new AgentHost({
    runtimeRoot: root,
    enginePath: path.join(root, 'missing.exe'),
    localBridgePort: 0,
  }).init();
  track(() => reloaded.close());

  const restored = await reloaded.invoke('draftList');
  assert.equal(restored.length, 1);
  assert.deepEqual(restored[0].attachments, sampleAttachments);
});

test('W4-6: desktop/main.mjs blocks port 47892, allowlists daemon-entry.mjs & all 18 new IPC methods, exposes chooseChecksumsFile, and removes blocking missing-engine dialog', async () => {
  const main = await fs.readFile(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  const preload = await fs.readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');

  // 1) All 18 new methods in HOST_METHODS and desktop/main.mjs whitelist
  for (const method of NEW_18_METHODS) {
    assert.ok(HOST_METHODS.has(method), `HOST_METHODS missing ${method}`);
    assert.ok(main.includes(`'${method}'`), `desktop/main.mjs missing whitelisted method ${method}`);
  }

  // 2) blockedLocalPreviewPorts blocks 47892 & host?.daemon?.actualPort
  const blockedBlock = main.match(/function blockedLocalPreviewPorts\(\)\s*\{[\s\S]*?\}/);
  assert.ok(blockedBlock, 'blockedLocalPreviewPorts must exist');
  assert.ok(blockedBlock[0].includes('47892'), 'blockedLocalPreviewPorts must block 47892');
  assert.ok(blockedBlock[0].includes('host?.daemon?.actualPort'), 'blockedLocalPreviewPorts must block host?.daemon?.actualPort');

  // 3) --thecode-run-as-node allows src/v3/daemon-entry.mjs
  assert.ok(main.includes("'v3', 'daemon-entry.mjs'"), '--thecode-run-as-node must allowlist src/v3/daemon-entry.mjs');

  // 4) chooseChecksumsFile IPC & preload exposure + componentsDir in open-path
  assert.ok(main.includes("ipcMain.handle('agent:choose-checksums-file'"));
  assert.ok(preload.includes("chooseChecksumsFile: () => ipcRenderer.invoke('agent:choose-checksums-file')"));
  assert.ok(main.includes('components?.componentsDir'), 'agent:open-path must allow componentsDir');

  // 5) Missing engine startup does NOT pop a blocking dialog.showMessageBox
  const missingIdx = main.indexOf('if (!host.engineAvailable && !backgroundLaunch)');
  assert.ok(missingIdx >= 0, 'missing engine startup block must exist');
  const missingSection = main.slice(missingIdx, main.indexOf('\n}', missingIdx) + 2);
  assert.ok(missingSection.includes("log.warn('engine.missing'"), 'missing engine startup must log warning');
  assert.equal(missingSection.includes('showMessageBox'), false, 'missing engine startup must not pop blocking showMessageBox');
});
