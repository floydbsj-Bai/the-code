import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore, SQLITE_APPLICATION_ID, SQLITE_SCHEMA_VERSION, SQLITE_DB_FILE } from '../src/v3/sqlite-store.mjs';
import { importLegacyDataReadOnly, readLegacyCatalogMetadata } from '../src/v3/legacy-importer.mjs';
import { needsElectronRunAsNode } from '../src/v3/daemon-lock.mjs';
import { RelayCredentials } from '../src/relay-credentials.mjs';
import { fetchRelayModels, ANTHROPIC_PRESET_MODELS } from '../src/relay-models.mjs';
import { AutoTitleService } from '../src/auto-title.mjs';
import { ACP_PRESETS, resolveAcpLaunchSpec } from '../src/v3/acp-adapter.mjs';
import { resolveEffectiveEngineKind } from '../src/v3/engine-pool.mjs';
import {
  CodexAdapter,
  classifyApprovalRisk,
  resolveUnpackedPath,
  resolveSafeSpawnCwd,
} from '../src/v3/codex-adapter.mjs';
import { TheCodeDaemon } from '../src/v3/daemon.mjs';
import { V3_RPC_METHODS } from '../src/v3/protocol.mjs';
import { acquireRuntimeLock } from '../src/profile-store.mjs';
import { testDirectory } from './helpers.mjs';

function createAesTestCodec() {
  const key = randomBytes(32);
  return {
    available: () => true,
    encrypt(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), enc]);
    },
    decrypt(buf) {
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const enc = buf.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    },
  };
}

async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createFakeCodexChild(onClientMessage) {
  const child = new EventEmitter();
  child.pid = 0;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };

  let buf = '';
  const sendToAdapter = msg => {
    child.stdout.write(`${JSON.stringify(msg)}\n`);
  };
  child.stdin.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      onClientMessage(JSON.parse(line), sendToAdapter);
    }
  });
  child.stdin.on('end', () => {
    if (child.exitCode === null) {
      child.exitCode = 0;
      child.emit('exit', 0, null);
    }
  });
  return { child, sendToAdapter };
}

test('W4-1: SQLite schema v2 -> v3 migration creates app_kv with backup, CRUD, prefix listing, and secret blocking', async t => {
  const root = await testDirectory(t);
  const dbPath = path.join(root, SQLITE_DB_FILE);

  // Create a synthetic schema v2 database without app_kv
  const v2 = new DatabaseSync(dbPath);
  v2.exec(`
    PRAGMA application_id = ${SQLITE_APPLICATION_ID};
    PRAGMA user_version = 2;
    CREATE TABLE providers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'openai-responses',
      base_url TEXT NOT NULL, wire_api TEXT NOT NULL DEFAULT 'responses', default_model TEXT,
      credential_ref TEXT, config_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE queue_jobs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'send',
      status TEXT NOT NULL DEFAULT 'queued', origin TEXT NOT NULL DEFAULT 'local',
      workspace_id TEXT, provider_id TEXT, config_generation INTEGER,
      permission_mode TEXT, model TEXT, reasoning_effort TEXT, payload_json TEXT NOT NULL,
      position INTEGER NOT NULL, error_text TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  v2.close();

  const knownSecret = ['sk', 'proj', 'SYNTHETIC_W4_KV_SECRET_12345'].join('-');
  const store = await new SqliteStore(root, {
    enableDailyBackup: false,
    knownSecrets: () => [knownSecret],
  }).init();
  t.after(() => store.close());

  assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), SQLITE_SCHEMA_VERSION);
  assert.equal(SQLITE_SCHEMA_VERSION, 3);
  const backups = await fs.readdir(store.backupsDir);
  assert.ok(backups.some(f => f.startsWith('pre-migrate-v2-to-v3-')), 'v2 -> v3 migration must create pre-migration backup');

  // CRUD & prefix listing
  assert.equal(store.getKv('missing', 'fallback-val'), 'fallback-val');
  store.setKv('ui.theme', { mode: 'soft-light' });
  store.setKv('ui.sidebar', { width: 260 });
  store.setKv('acp_configs', { agy: { command: 'agy', args: ['acp'] } });
  assert.deepEqual(store.getKv('ui.theme'), { mode: 'soft-light' });
  assert.deepEqual(store.listKv('ui.').map(e => e.key), ['ui.sidebar', 'ui.theme']);
  assert.equal(store.deleteKv('ui.sidebar'), true);
  assert.equal(store.deleteKv('ui.sidebar'), false);
  assert.equal(store.getKv('ui.sidebar'), null);

  // Strict zero-secret guard
  assert.throws(() => store.setKv('bad', { apiKey: knownSecret }), /严禁写入明文密钥/);
  const scrubbed = store.setKv('note', { text: `token=${knownSecret}` });
  assert.ok(!JSON.stringify(scrubbed).includes(knownSecret));
});

test('W4-2: legacy importer allowInPlaceReadOnly & readLegacyCatalogMetadata leave legacy files untouched', async t => {
  const root = await testDirectory(t);
  const profId = 'p-' + 'd'.repeat(24);
  const projId = 'proj-' + randomUUID();
  const sessDir = path.join(root, 'profiles', profId, 'sessions', '2026', '12', '16');
  await fs.mkdir(sessDir, { recursive: true });

  const profilesPayload = JSON.stringify({
    schema: 2,
    selected: profId,
    selectedProject: projId,
    conversationDefaults: { permission: 'project', autoSnapshot: 'writable' },
    defaultModelChoice: { relayId: 'r-' + '1'.repeat(24), model: 'gpt-6.3-astra' },
    chatPosition: { profileId: profId, projectId: projId, threadId: 'th-inplace' },
    projects: {
      [projId]: { id: projId, name: 'InPlaceRepo', createdAt: '2026-12-16T00:00:00.000Z', mounts: { local: path.join(root, 'repo') } },
    },
    profiles: {
      [profId]: {
        id: profId,
        projectId: projId,
        settings: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.3-astra', workspacePath: path.join(root, 'repo') },
        threads: [{ id: 'th-inplace', title: '原地只读迁移测试', projectId: projId }],
      },
    },
  }, null, 2);
  const profilesFile = path.join(root, 'profiles.json');
  await fs.writeFile(profilesFile, profilesPayload, 'utf8');
  const rolloutFile = path.join(sessDir, 'rollout-inplace.jsonl');
  const rolloutPayload = [
    JSON.stringify({ timestamp: '2026-12-16T01:00:00.000Z', type: 'session_meta', payload: { id: 'th-inplace', cwd: path.join(root, 'repo') } }),
    JSON.stringify({ timestamp: '2026-12-16T01:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '原地只读导入消息正文' } }),
  ].join('\n') + '\n';
  await fs.writeFile(rolloutFile, rolloutPayload, 'utf8');

  const shaBeforeProfiles = createHash('sha256').update(await fs.readFile(profilesFile)).digest('hex');
  const shaBeforeRollout = createHash('sha256').update(await fs.readFile(rolloutFile)).digest('hex');

  const store = await new SqliteStore(root, { enableDailyBackup: false }).init();
  t.after(() => store.close());

  // Default allowInPlaceReadOnly=false MUST still refuse overlapping roots
  await assert.rejects(
    importLegacyDataReadOnly({ sourceDataRoot: root, store }),
    /不能重叠/,
  );

  // Explicit allowInPlaceReadOnly=true imports cleanly without touching source files
  const report = await importLegacyDataReadOnly({ sourceDataRoot: root, store, allowInPlaceReadOnly: true });
  assert.equal(report.importedSessions, 1);
  assert.equal(store.getSessionMessages(`legacy-${profId}-th-inplace`)[0].text, '原地只读导入消息正文');

  // readLegacyCatalogMetadata extracts all non-secret catalog metadata read-only
  const meta = await readLegacyCatalogMetadata(root);
  assert.equal(meta.found, true);
  assert.equal(meta.selected, profId);
  assert.equal(meta.selectedProject, projId);
  assert.deepEqual(meta.conversationDefaults, { permission: 'project', autoSnapshot: 'writable' });
  assert.deepEqual(meta.defaultModelChoice, { relayId: 'r-' + '1'.repeat(24), model: 'gpt-6.3-astra' });
  assert.deepEqual(meta.chatPosition, { profileId: profId, projectId: projId, threadId: 'th-inplace' });

  // Verify zero mutation to original legacy files
  assert.equal(createHash('sha256').update(await fs.readFile(profilesFile)).digest('hex'), shaBeforeProfiles);
  assert.equal(createHash('sha256').update(await fs.readFile(rolloutFile)).digest('hex'), shaBeforeRollout);
});

test('W4-3: needsElectronRunAsNode detects packaged TheCode.exe beside resources/app.asar without misclassifying external node.exe', async t => {
  const root = await testDirectory(t);
  const pkgDir = path.join(root, 'packaged-app');
  await fs.mkdir(path.join(pkgDir, 'resources'), { recursive: true });
  await fs.writeFile(path.join(pkgDir, 'resources', 'app.asar'), 'stub');
  const exePath = path.join(pkgDir, 'TheCode.exe');

  assert.equal(needsElectronRunAsNode(exePath, { electronVersion: null }), true);
  assert.equal(needsElectronRunAsNode(path.join(root, 'electron.exe'), { electronVersion: null }), true);
  assert.equal(needsElectronRunAsNode(path.join(root, 'node.exe'), { electronVersion: null }), false);

  // R1-A: Under simulated Electron host (`electronVersion: '44.8.0'`), external `node.exe` MUST return false,
  // while `process.execPath` (case-insensitive on Windows) returns true.
  const externalNodeExe = process.execPath.toLowerCase() === 'c:\\nodejs\\node.exe'
    ? path.join(root, 'node.exe')
    : 'C:\\nodejs\\node.exe';
  assert.equal(needsElectronRunAsNode(externalNodeExe, { electronVersion: '44.8.0' }), false);
  assert.equal(needsElectronRunAsNode(path.join(root, 'node.exe'), { electronVersion: '44.8.0' }), false);
  assert.equal(needsElectronRunAsNode(process.execPath, { electronVersion: '44.8.0' }), true);
  if (process.platform === 'win32') {
    assert.equal(needsElectronRunAsNode(process.execPath.toUpperCase(), { electronVersion: '44.8.0' }), true);
  }
});

test('W4-4: RelayCredentials, fetchRelayModels, AutoTitleService, and ACP agy preset support open providers', async t => {
  // 1. ACP agy preset
  assert.equal(ACP_PRESETS.agy.id, 'agy');
  assert.equal(ACP_PRESETS.agy.label, 'Antigravity (agy acp)');
  assert.equal(ACP_PRESETS.agy.command, 'agy');
  assert.deepEqual(ACP_PRESETS.agy.args, ['acp']);
  assert.equal(ACP_PRESETS.agy.description, 'Antigravity ACP coding agent');
  const agySpec = resolveAcpLaunchSpec({ preset: 'agy' });
  assert.equal(agySpec.command, 'agy');
  assert.deepEqual(agySpec.args, ['acp']);
  assert.equal(resolveEffectiveEngineKind('codex', { kind: 'agy' }), 'acp');

  // 2. RelayCredentials persists official OpenAI and local loopback keys
  const root = await testDirectory(t);
  const codec = createAesTestCodec();
  const creds = await new RelayCredentials(root, codec).init();
  await creds.set('https://api.openai.com/v1', 'fake-openai-key-1234');
  await creds.set('http://localhost:11434/v1', 'fake-local-key-5678');
  const reloaded = await new RelayCredentials(root, codec).init();
  assert.equal(reloaded.get('https://api.openai.com/v1'), 'fake-openai-key-1234');
  assert.equal(reloaded.get('http://localhost:11434/v1'), 'fake-local-key-5678');

  // 3. fetchRelayModels across OpenAI, Ollama /api/tags fallback (no key), Anthropic preset fallback, Gemini header
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, headers: init.headers });
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      body: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(JSON.stringify(body)));
          ctrl.close();
        },
      }),
    });
    if (url === 'https://api.openai.com/v1/models') {
      return makeRes(200, { data: [{ id: 'gpt-6.3-astra', display_name: 'GPT Astra' }] });
    }
    if (url === 'http://localhost:11434/v1/models') {
      return makeRes(404, { error: 'not found' });
    }
    if (url === 'http://localhost:11434/api/tags') {
      return makeRes(200, { models: [{ name: 'qwen3:8b' }] });
    }
    if (url === 'https://api.anthropic.com/v1/models') {
      return makeRes(404, { error: 'unsupported' });
    }
    if (url === 'https://generativelanguage.googleapis.com/v1beta/models') {
      return makeRes(200, { models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] }] });
    }
    return makeRes(404, {});
  };

  const openaiCat = await fetchRelayModels({ baseUrl: 'https://api.openai.com/v1', apiKey: 'fake-openai-key-1234', fetchImpl: mockFetch });
  assert.equal(openaiCat.status, 'ready');
  assert.equal(openaiCat.models[0].id, 'gpt-6.3-astra');

  const ollamaCat = await fetchRelayModels({ baseUrl: 'http://localhost:11434/v1', apiKey: '', kind: 'ollama', fetchImpl: mockFetch });
  assert.equal(ollamaCat.status, 'ready');
  assert.equal(ollamaCat.source, 'ollama-tags');
  assert.equal(ollamaCat.models[0].id, 'qwen3:8b');

  const anthCat = await fetchRelayModels({ baseUrl: 'https://api.anthropic.com/v1', apiKey: 'fake-anth-key-1234', wireApi: 'anthropic', fetchImpl: mockFetch });
  assert.equal(anthCat.status, 'ready');
  assert.equal(anthCat.source, 'anthropic-preset');
  assert.equal(anthCat.models.length, ANTHROPIC_PRESET_MODELS.length);

  const gemCat = await fetchRelayModels({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'fake-gem-key-1234', wireApi: 'gemini', fetchImpl: mockFetch });
  assert.equal(gemCat.status, 'ready');
  assert.equal(gemCat.models[0].id, 'gemini-2.5-pro');
  assert.equal(seen.find(s => s.url.includes('generativelanguage')).headers['x-goog-api-key'], 'fake-gem-key-1234');

  // 4. AutoTitleService supports local key-less endpoint and official OpenAI
  const appliedTitles = [];
  const autoTitle = new AutoTitleService({
    resolveUpstream: id => id === 'local'
      ? { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', defaultModel: 'qwen3:8b', wireApi: 'responses' }
      : { baseUrl: 'https://api.openai.com/v1', apiKey: 'fake-openai-key-1234', defaultModel: 'gpt-6.3-astra', wireApi: 'responses' },
    fetchImpl: async url => ({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ output_text: url.includes('127.0.0.1') ? '本地模型自动标题' : '官方接口自动标题' }),
    }),
    applyTitle: async payload => { appliedTitles.push(payload); },
  });
  t.after(() => autoTitle.close());
  await autoTitle.schedule({ profileId: 'local', threadId: 't1', text: '帮我检查一下本地模型标题生成是否工作正常' });
  await autoTitle.schedule({ profileId: 'official', threadId: 't2', text: '帮我检查一下官方接口标题生成是否工作正常' });
  assert.deepEqual(appliedTitles.map(x => x.title), ['本地模型自动标题', '官方接口自动标题']);
});

test('W4-5: CodexAdapter ASAR unpacking, safe cwd, passthrough RPCs, notifications, userQuestion, elicitation, and resume fallback', async t => {
  const root = await testDirectory(t);

  // 1. ASAR unpacked path & safe cwd resolution
  const resourcesDir = path.join(root, 'resources');
  const unpackedBin = path.join(resourcesDir, 'app.asar.unpacked', 'engine', 'bin', 'codex-app-server.exe');
  await fs.mkdir(path.dirname(unpackedBin), { recursive: true });
  await fs.writeFile(unpackedBin, 'stub');
  const packedBin = path.join(resourcesDir, 'app.asar', 'engine', 'bin', 'codex-app-server.exe');
  assert.equal(resolveUnpackedPath(packedBin), unpackedBin);

  const safeFromAsar = resolveSafeSpawnCwd(path.join(resourcesDir, 'app.asar'), null);
  assert.ok(!safeFromAsar.toLowerCase().includes(`${path.sep}app.asar${path.sep}`) && !safeFromAsar.toLowerCase().endsWith(`${path.sep}app.asar`));

  // 2. Full mock JSON-RPC CodexAdapter test
  const workspaceDir = path.join(root, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
  const rpcCalls = [];
  const clientResponses = [];
  let sendToAdapter = null;
  let resumeAttempts = 0;

  const adapter = new CodexAdapter({
    id: 'codex-w4',
    binary: packedBin,
    codexHome: path.join(root, 'codex-home'),
    dataRoot: root,
    workspacePath: workspaceDir,
    provider: { baseUrl: 'https://api.openai.com/v1', wireApi: 'responses', defaultModel: 'gpt-6.3-astra' },
    apiKey: 'fake-codex-test-key-1234',
    transportFactory: async ({ cwd, binary }) => {
      assert.equal(binary, unpackedBin, 'CodexAdapter must resolve app.asar binary to app.asar.unpacked');
      assert.equal(cwd, workspaceDir);
      const fake = createFakeCodexChild((msg, send) => {
        if (!msg.method && Object.hasOwn(msg, 'id')) {
          clientResponses.push(msg);
          return;
        }
        rpcCalls.push(msg);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { serverInfo: { name: 'mock-codex' } } });
        } else if (msg.method === 'thread/resume') {
          resumeAttempts++;
          if (msg.params?.threadId === 'missing-rollout-thread') {
            send({ id: msg.id, error: { code: -32602, message: 'rollout file not found for thread' } });
          } else if (msg.params?.threadId === 'provider-changed-thread') {
            send({ id: msg.id, error: { code: -32602, message: 'model_provider mismatch: expected thecode_provider, got bai_relay' } });
          } else if (msg.params?.threadId === 'hard-auth-error') {
            send({ id: msg.id, error: { code: -32001, message: 'unauthorized api key' } });
          } else {
            send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
          }
        } else if (msg.method === 'thread/start') {
          send({ id: msg.id, result: { thread: { id: `fresh-thread-${rpcCalls.length}` } } });
        } else if (msg.method === 'thread/inject_items') {
          send({ id: msg.id, result: {} });
        } else if (msg.method === 'thread/compact/start') {
          send({ id: msg.id, result: { started: true, threadId: msg.params.threadId } });
        } else if (msg.method === 'thread/read') {
          send({ id: msg.id, result: { thread: { id: msg.params.threadId, turns: [] } } });
        } else if (msg.method === 'model/list') {
          send({ id: msg.id, result: { data: [{ id: 'gpt-6.3-astra' }] } });
        } else if (msg.method === 'skills/list') {
          send({ id: msg.id, result: { data: [{ cwd: msg.params.cwds[0], skills: [{ name: 'demo-skill' }] }] } });
        } else if (msg.method === 'mcpServerStatus/list') {
          send({ id: msg.id, result: { data: [{ name: 'demo-mcp', status: 'ready' }] } });
        }
      });
      sendToAdapter = fake.sendToAdapter;
      return fake.child;
    },
  });

  await adapter.start();
  t.after(() => adapter.stop());

  // ensureSession forwards developerInstructions, mcpServers, extraEnv, config + degrades safely on missing rollout / provider change
  const fallback1 = await adapter.ensureSession({
    externalThreadId: 'missing-rollout-thread',
    developerInstructions: 'Follow strict project rules.',
    mcpServers: [{ id: 'mc-demo', enabled: true, transport: 'http', url: 'https://mcp.example/rpc', tokenEnv: 'MCP_TOK' }],
    extraEnv: { MCP_TOK: 'ephemeral-mcp-token' },
    config: { 'features.default_mode_request_user_input': true },
  });
  assert.equal(fallback1.resumed, false);
  assert.equal(fallback1.fallbackFromThreadId, 'missing-rollout-thread');
  assert.ok(fallback1.externalThreadId.startsWith('fresh-thread-'));
  const startCall = rpcCalls.find(c => c.method === 'thread/start');
  assert.equal(startCall.params.developerInstructions, 'Follow strict project rules.');
  assert.equal(startCall.params.config['features.default_mode_request_user_input'], true);
  assert.equal(startCall.params.config['mcp_servers.mc-demo'].url, 'https://mcp.example/rpc');
  assert.equal(adapter.extraEnv.MCP_TOK, 'ephemeral-mcp-token');

  const fallback2 = await adapter.ensureSession({ externalThreadId: 'provider-changed-thread' });
  assert.equal(fallback2.resumed, false);
  assert.equal(fallback2.fallbackFromThreadId, 'provider-changed-thread');
  assert.equal(resumeAttempts, 2);

  // Non-resumable errors MUST NOT silently fallback
  await assert.rejects(adapter.ensureSession({ externalThreadId: 'hard-auth-error' }), /unauthorized/);

  // Passthrough methods
  const compacted = await adapter.compactThread({ externalThreadId: fallback1.externalThreadId });
  assert.equal(compacted.started, true);
  const readRes = await adapter.readThread({ externalThreadId: fallback1.externalThreadId, includeTurns: true });
  assert.equal(readRes.thread.id, fallback1.externalThreadId);
  assert.equal((await adapter.listModels()).data[0].id, 'gpt-6.3-astra');
  assert.equal((await adapter.listSkills({ cwds: [workspaceDir] })).data[0].skills[0].name, 'demo-skill');
  assert.equal((await adapter.listMcpServerStatus({ threadId: fallback1.externalThreadId })).data[0].name, 'demo-mcp');

  // Notifications forwarding
  const events = { tokenUsage: [], deltas: [], items: [], resolved: [], questions: [], approvals: [] };
  adapter.on('tokenUsage', ev => events.tokenUsage.push(ev));
  adapter.on('delta', ev => events.deltas.push(ev));
  adapter.on('item', ev => events.items.push(ev));
  adapter.on('serverRequestResolved', ev => events.resolved.push(ev));
  adapter.on('userQuestionRequest', ev => events.questions.push(ev));
  adapter.on('approvalRequest', ev => events.approvals.push(ev));

  sendToAdapter({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: fallback1.externalThreadId,
      turnId: 'turn-1',
      tokenUsage: {
        modelContextWindow: 128000,
        total: { totalTokens: 1000, inputTokens: 700, outputTokens: 300 },
        last: { totalTokens: 400, inputTokens: 300, outputTokens: 100 },
      },
    },
  });
  sendToAdapter({ method: 'item/started', params: { threadId: fallback1.externalThreadId, turnId: 'turn-1', item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi' } } });
  sendToAdapter({ method: 'item/plan/delta', params: { threadId: fallback1.externalThreadId, turnId: 'turn-1', itemId: 'plan-1', delta: '第一步：核对配置' } });
  sendToAdapter({ method: 'turn/diff/updated', params: { threadId: fallback1.externalThreadId, turnId: 'turn-1', diff: '--- a\n+++ b' } });
  sendToAdapter({ method: 'turn/plan/updated', params: { threadId: fallback1.externalThreadId, turnId: 'turn-1', explanation: '执行计划', plan: [{ step: '检查', status: 'inProgress' }] } });
  sendToAdapter({ method: 'serverRequest/resolved', params: { threadId: fallback1.externalThreadId, requestId: 501 } });

  // Server requests: userQuestionRequest + mcpServer/elicitation/request (forced localOnly: true)
  sendToAdapter({
    id: 701,
    method: 'item/tool/requestUserInput',
    params: { threadId: fallback1.externalThreadId, turnId: 'turn-1', itemId: 'ask-1', questions: [{ id: 'q1', question: '选择方案', options: [{ label: '方案A' }] }] },
  });
  sendToAdapter({
    id: 702,
    method: 'mcpServer/elicitation/request',
    params: { threadId: fallback1.externalThreadId, turnId: 'turn-1', serverName: 'mc-demo', mode: 'form', message: '调用外部 MCP 工具' },
  });

  await waitUntil(() => events.approvals.length === 1 && events.questions.length === 1 && events.resolved.length === 1);
  assert.equal(events.tokenUsage.length, 1);
  assert.equal(events.tokenUsage[0].usage.total.totalTokens, 1000);
  assert.ok(events.items.some(i => i.phase === 'started' && i.item.id === 'cmd-1'));
  assert.ok(events.items.some(i => i.phase === 'updated' && i.item.type === 'turnDiff'));
  assert.ok(events.items.some(i => i.phase === 'updated' && i.item.type === 'turnPlan'));
  assert.ok(events.deltas.some(d => d.kind === 'plan' && d.delta === '第一步：核对配置'));
  assert.equal(events.resolved[0].requestId, 501);

  // Reply to userQuestionRequest via respond()
  events.questions[0].respond({ answers: { q1: { answers: ['方案A'] } } });
  // Reply to mcpServer/elicitation/request via respondApproval() -> must send { action: 'accept', content: null, _meta: null }
  assert.equal(events.approvals[0].localOnly, true, 'MCP elicitation MUST be forced localOnly: true');
  const directRisk = await classifyApprovalRisk({ method: 'mcpServer/elicitation/request', params: {}, workspacePath: workspaceDir });
  assert.equal(directRisk.localOnly, true);
  adapter.respondApproval(702, 'approved');

  await waitUntil(() => clientResponses.length === 2);
  assert.deepEqual(clientResponses.find(r => r.id === 701).result, { answers: { q1: { answers: ['方案A'] } } });
  assert.deepEqual(clientResponses.find(r => r.id === 702).result, { action: 'accept', content: null, _meta: null });
});

test('W4-6: TheCodeDaemon embedded mode, open key persistence, app_kv acp_configs, resolvers, event forwarding, and all 10 new RPCs', async t => {
  // Verify all 10 new methods are registered in protocol.mjs
  for (const method of [
    'session.compact', 'session.fork', 'session.moveWorkspace', 'provider.models',
    'acp.config.list', 'acp.config.upsert', 'acp.config.delete',
    'question.resolve', 'engine.capabilities', 'engine.diagnostics',
  ]) {
    assert.ok(V3_RPC_METHODS.has(method), `V3_RPC_METHODS must include ${method}`);
  }

  const root = await testDirectory(t);
  const dataRoot = path.join(root, 'embedded-data');
  const wsADir = path.join(root, 'ws-a');
  const wsBDir = path.join(root, 'ws-b');
  await fs.mkdir(wsADir, { recursive: true });
  await fs.mkdir(wsBDir, { recursive: true });
  const codec = createAesTestCodec();

  // Hold host.lock externally (simulating Electron desktop main holding the runtime lock!)
  const externalUnlock = await acquireRuntimeLock(dataRoot);
  t.after(() => externalUnlock());

  const adapterCaptures = { acquireOpts: [], ensureOpts: [], questionReplies: [], compactCalls: [] };
  class W4MockCodexAdapter extends EventEmitter {
    kind = 'codex';
    constructor(opts) {
      super();
      this.id = opts.id;
      this.closed = true;
      adapterCaptures.acquireOpts.push({ mcpServers: opts.mcpServers, extraEnv: opts.extraEnv, apiKey: opts.apiKey });
    }
    async start() { this.closed = false; return this; }
    async ensureSession(params) {
      adapterCaptures.ensureOpts.push(params);
      return { externalThreadId: params.externalThreadId || 'ext-w4-thread-1' };
    }
    async startTurn({ externalThreadId, text }) {
      const engineTurnId = `eturn-${randomUUID().slice(0, 8)}`;
      setTimeout(() => {
        this.emit('turnStarted', { threadId: externalThreadId, engineTurnId });
        this.emit('item', { threadId: externalThreadId, engineTurnId, phase: 'started', item: { id: 'cmd-w4', type: 'commandExecution', command: 'echo ok' } });
        this.emit('tokenUsage', {
          threadId: externalThreadId,
          engineTurnId,
          usage: { total: { totalTokens: 512, inputTokens: 300, outputTokens: 212 } },
        });
        if (text === 'ask-user') {
          this.emit('userQuestionRequest', {
            serverId: 88,
            method: 'item/tool/requestUserInput',
            threadId: externalThreadId,
            engineTurnId,
            itemId: 'ask-item-1',
            params: {
              threadId: externalThreadId,
              turnId: engineTurnId,
              itemId: 'ask-item-1',
              questions: [{ id: 'q1', question: '确认继续？', options: [{ label: '继续' }], isOther: true }],
            },
            respond: payload => {
              adapterCaptures.questionReplies.push(payload);
              this.emit('serverRequestResolved', { threadId: externalThreadId, requestId: 88 });
              this.emit('delta', { threadId: externalThreadId, engineTurnId, itemId: 'ans-1', role: 'assistant', kind: 'agentMessage', field: 'text', delta: '收到回答并完成。' });
              this.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'completed' });
              return true;
            },
            reject: () => true,
          });
        } else {
          this.emit('delta', { threadId: externalThreadId, engineTurnId, itemId: 'msg-1', role: 'assistant', kind: 'agentMessage', field: 'text', delta: `回复:${text}` });
          this.emit('turnCompleted', { threadId: externalThreadId, engineTurnId, status: 'completed' });
        }
      }, 15);
      return { engineTurnId };
    }
    async compactThread({ externalThreadId }) {
      adapterCaptures.compactCalls.push(externalThreadId);
      return { compacted: true, externalThreadId };
    }
    async listSkills() { return { data: [{ skills: [{ name: 'w4-skill' }] }] }; }
    async listMcpServerStatus() { return { data: [{ name: 'w4-mcp', connected: true }] }; }
    async interruptTurn() {}
    respondApproval() {}
    async stop() { this.closed = true; this.emit('closed', 'stopped'); }
  }

  const daemon = await new TheCodeDaemon({
    dataRoot,
    manageRuntimeLock: false,
    enableHttpServer: false,
    credentialCodec: codec,
    enableDailyBackup: false,
    deltaFlushMs: 20,
    resolveMcpServers: async () => [{ id: 'mc-injected', enabled: true, transport: 'stdio', command: 'node', args: ['srv.mjs'] }],
    resolveDeveloperInstructions: async ({ workspacePath }) => `Workspace rules for ${path.basename(workspacePath)}`,
    resolveExtraEnv: async () => ({ INJECTED_DESKTOP_FLAG: 'yes-w4' }),
    fetchImpl: async url => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(ctrl) {
          const payload = url.includes('11434')
            ? { data: [{ id: 'llama3.2:latest' }] }
            : { data: [{ id: 'gpt-6.3-astra' }] };
          ctrl.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
          ctrl.close();
        },
      }),
    }),
    adapterFactory: opts => new W4MockCodexAdapter(opts),
  }).start();

  // Verify embedded mode skipped HTTP server & daemon.json
  assert.equal(daemon.actualPort, null);
  await assert.rejects(fs.stat(path.join(dataRoot, 'daemon.json')), { code: 'ENOENT' });

  const emittedEvents = [];
  const emittedTokenUsage = [];
  const emittedItems = [];
  const emittedQuestions = [];
  const emittedResolved = [];
  daemon.on('event', ev => emittedEvents.push(ev));
  daemon.on('tokenUsage', ev => emittedTokenUsage.push(ev));
  daemon.on('item', ev => emittedItems.push(ev));
  daemon.on('userQuestionRequest', ev => emittedQuestions.push(ev));
  daemon.on('serverRequestResolved', ev => emittedResolved.push(ev));

  // 1. Open provider persistence: official OpenAI WITH key + local Ollama WITHOUT key + local proxy WITH key
  const { provider: openaiProv } = await daemon.invoke('provider.upsert', {
    name: 'OpenAI Official',
    kind: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'responses',
    defaultModel: 'gpt-6.3-astra',
    apiKey: 'fake-official-openai-persisted-1234',
  });
  const { provider: ollamaProv } = await daemon.invoke('provider.upsert', {
    name: 'Local Ollama',
    kind: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    wireApi: 'responses',
    defaultModel: 'llama3.2:latest',
    apiKey: '',
  });
  const { provider: localKeyProv } = await daemon.invoke('provider.upsert', {
    name: 'Local Auth Proxy',
    kind: 'openai-responses',
    baseUrl: 'http://127.0.0.1:8081/v1',
    wireApi: 'responses',
    defaultModel: 'local-model',
    apiKey: 'fake-local-auth-key-9999',
  });
  assert.equal(daemon.credentials.get('https://api.openai.com/v1'), 'fake-official-openai-persisted-1234');
  assert.equal(daemon.credentials.get('http://127.0.0.1:8081/v1'), 'fake-local-auth-key-9999');
  assert.equal(ollamaProv.baseUrl, 'http://localhost:11434/v1');

  // 2. provider.models works for both official OpenAI (using persisted key) and key-less local Ollama
  const modelsOpenai = await daemon.invoke('provider.models', { providerId: openaiProv.id });
  assert.equal(modelsOpenai.status, 'ready');
  assert.equal(modelsOpenai.models[0].id, 'gpt-6.3-astra');
  const modelsOllama = await daemon.invoke('provider.models', { providerId: ollamaProv.id });
  assert.equal(modelsOllama.status, 'ready');
  assert.equal(modelsOllama.models[0].id, 'llama3.2:latest');

  // 3. acp.config.upsert / list / delete persist in app_kv['acp_configs']
  await daemon.invoke('acp.config.upsert', { key: 'agy', preset: 'agy', command: 'agy', args: ['acp'], extraEnv: { AGY_MODE: 'v3' } });
  await daemon.invoke('acp.config.upsert', { key: 'temp-acp', command: 'my-acp', args: ['--stdio'] });
  const acpList = await daemon.invoke('acp.config.list');
  assert.ok(acpList.presets.some(p => p.id === 'agy'));
  assert.equal(acpList.configsByKey.agy.command, 'agy');
  assert.equal(daemon.enginePool.acpConfigs.get('agy').command, 'agy');
  const delRes = await daemon.invoke('acp.config.delete', { key: 'temp-acp' });
  assert.equal(delRes.deleted, true);
  assert.equal(daemon.enginePool.acpConfigs.has('temp-acp'), false);

  // 4. Workspaces, session turn with resolver injections + event forwarding + question.resolve
  const { workspace: wsA } = await daemon.invoke('workspace.upsert', { name: 'WS-A', path: wsADir });
  const { workspace: wsB } = await daemon.invoke('workspace.upsert', { name: 'WS-B', path: wsBDir });
  const { session } = await daemon.invoke('session.create', { workspaceId: wsA.id, providerId: openaiProv.id, title: 'W4 主会话' });

  await daemon.invoke('session.send', { sessionId: session.id, text: 'ask-user' });
  await waitUntil(() => emittedQuestions.length === 1);
  assert.ok(emittedItems.some(i => i.phase === 'started' && i.item.id === 'cmd-w4'));
  assert.ok(emittedEvents.some(e => e.kind === 'item.started'));
  assert.ok(emittedEvents.some(e => e.kind === 'token.usage'));
  assert.ok(emittedEvents.some(e => e.kind === 'question.requested'));
  assert.equal(emittedTokenUsage[0].usage.total.totalTokens, 512);

  // Verify resolver injections reached EnginePool & CodexAdapter
  assert.equal(adapterCaptures.acquireOpts[0].mcpServers[0].id, 'mc-injected');
  assert.equal(adapterCaptures.acquireOpts[0].extraEnv.INJECTED_DESKTOP_FLAG, 'yes-w4');
  assert.equal(adapterCaptures.ensureOpts[0].developerInstructions, 'Workspace rules for ws-a');
  assert.equal(adapterCaptures.ensureOpts[0].config['features.default_mode_request_user_input'], true);

  // Resolve pending user question via question.resolve
  const qId = emittedQuestions[0].questionId;
  const qRes = await daemon.invoke('question.resolve', {
    questionId: qId,
    answers: [{ id: 'q1', selected: [0] }],
  });
  assert.equal(qRes.resolved, true);
  assert.equal(qRes.rejected, false);
  await waitUntil(async () => (await daemon.invoke('session.get', { sessionId: session.id })).session.status === 'idle');
  assert.deepEqual(adapterCaptures.questionReplies[0], { answers: { q1: { answers: ['继续'] } } });
  assert.ok(emittedResolved.some(r => r.requestId === 88));
  assert.ok(emittedEvents.some(e => e.kind === 'serverRequest.resolved'));

  // 5. session.compact
  const compactRes = await daemon.invoke('session.compact', { sessionId: session.id });
  assert.equal(compactRes.compacted, true);
  assert.deepEqual(adapterCaptures.compactCalls, ['ext-w4-thread-1']);

  // 6. engine.capabilities & engine.diagnostics
  const caps = await daemon.invoke('engine.capabilities', { engineKind: 'codex' });
  assert.deepEqual(caps.kinds, ['codex', 'acp', 'light-chat']);
  assert.equal(caps.selected.compact, true);
  assert.ok(caps.acpPresets.some(p => p.id === 'agy'));

  const diag = await daemon.invoke('engine.diagnostics', { sessionId: session.id });
  assert.equal(diag.acpConfigKeys.includes('agy'), true);
  assert.equal(diag.skills[0].skills[0].name, 'w4-skill');
  assert.equal(diag.mcpServers[0].name, 'w4-mcp');

  // 7. session.fork (copies history to fresh session with externalThreadId=null)
  const beforeMsgs = (await daemon.invoke('session.messages', { sessionId: session.id })).messages;
  assert.ok(beforeMsgs.length >= 2);
  const forkFull = await daemon.invoke('session.fork', { sessionId: session.id, title: '分支会话' });
  assert.equal(forkFull.session.title, '分支会话');
  assert.equal(forkFull.session.externalThreadId, null);
  assert.equal(forkFull.messageCount, beforeMsgs.length);
  const forkPartial = await daemon.invoke('session.fork', { sessionId: session.id, upToSeq: beforeMsgs[0].seq });
  assert.equal(forkPartial.messageCount, 1);

  // 8. session.moveWorkspace updates workspaceId, resets externalThreadId, and holds queued jobs
  daemon.store.enqueueJob({ sessionId: session.id, kind: 'send', origin: 'local', workspaceId: wsA.id, providerId: openaiProv.id, payload: { text: 'queued-before-move' } });
  const moved = await daemon.invoke('session.moveWorkspace', { sessionId: session.id, workspaceId: wsB.id });
  assert.equal(moved.workspaceId, wsB.id);
  assert.equal(moved.previousWorkspaceId, wsA.id);
  assert.equal(moved.session.externalThreadId, null);
  assert.equal(moved.heldJobs, 1);

  // 9. Remote origin boundary: all 10 new RPC methods are strictly local-only
  for (const method of [
    'session.compact', 'session.fork', 'session.moveWorkspace', 'provider.models',
    'acp.config.list', 'acp.config.upsert', 'acp.config.delete',
    'question.resolve', 'engine.capabilities', 'engine.diagnostics',
  ]) {
    await assert.rejects(
      daemon.invoke(method, {}, { origin: 'remote' }),
      /仅限电脑本机调用/,
      `remote origin must be rejected for ${method}`,
    );
  }

  await daemon.stop();

  // 10. Restart embedded daemon on the same dataRoot -> persisted OpenAI/local keys & app_kv['acp_configs'] auto-reload!
  const restarted = await new TheCodeDaemon({
    dataRoot,
    manageRuntimeLock: false,
    enableHttpServer: false,
    credentialCodec: codec,
    enableDailyBackup: false,
  }).start();
  t.after(() => restarted.stop());

  assert.equal(restarted.resolveProviderApiKey(restarted.store.getProvider(openaiProv.id)), 'fake-official-openai-persisted-1234');
  assert.equal(restarted.resolveProviderApiKey(restarted.store.getProvider(localKeyProv.id)), 'fake-local-auth-key-9999');
  assert.equal(restarted.enginePool.acpConfigs.get('agy')?.command, 'agy');
  assert.deepEqual(restarted.enginePool.acpConfigs.get('agy')?.args, ['acp']);
});
