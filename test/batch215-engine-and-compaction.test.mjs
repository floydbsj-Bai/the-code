import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CLIENT_ROOT } from '../src/agent-host.mjs';
import { benchmarkEngine } from '../scripts/bench-engine.mjs';
import { DEFAULT_ENGINE_VERSION, enginePackageDirectory, OFFICIAL_ENTRY } from '../src/engine-support.mjs';
import { renderConfig } from '../src/policy.mjs';
import { makeRelayCard } from '../src/relay-compact.mjs';
import { LocalBridge } from '../src/local-bridge.mjs';
import { isBackgroundLaunch, startBackgroundServices } from '../desktop/startup-mode.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

const binary = path.join(enginePackageDirectory(CLIENT_ROOT), OFFICIAL_ENTRY);
const fixtureOfficial = process.platform === 'win32' && await fs.stat(binary).then(info => info.isFile(), () => false);

async function ready(t) {
  const { host, root, settings } = await testHost(t);
  await host.invoke('configure', { ...settings, executionMode: 'read-only' });
  await host.invoke('connect');
  const { activeThread: threadId } = await host.invoke('newThread');
  return { host, root, settings, threadId, record: host.store.selected };
}

test('2.15 reverse 1 and 4: official driver completes the same loopback Responses and compaction benchmark', {
  skip: !fixtureOfficial && 'Windows official engine cache is unavailable', timeout: 90000,
}, async t => {
  const result = await benchmarkEngine(binary, { crash: false });
  assert.equal(result.version, DEFAULT_ENGINE_VERSION);
  assert.equal(result.requests, 4);
  assert.equal(result.streamRecovery.requests, 2);
  assert.ok(result.compaction.completedMs > 0 && result.conversation.firstTextMs >= 0);
  t.diagnostic(JSON.stringify(result));
});

test('2.15 reverse 2: unsupported compaction is cached and hands off a redacted card without replay', async t => {
  const { host, root, settings, threadId, record } = await ready(t);
  const submit = (id, text) => host.invoke('send', { threadId: id, text, requestId: randomUUID() });
  await submit(threadId, 'Verify reports\n必须保留现有文件\nTODO: compare outputs');
  await waitFor(() => host.activeTurn === null);
  const items = host.items.get(threadId);
  items.push(
    { type: 'userMessage', text: `继续验证 api_key=${settings.apiKey} token=arbitrary-secret` },
    { type: 'reasoning', text: 'SECRET_CHAIN' },
    { type: 'fileChange', status: 'completed', changes: [{ path: 'src/report.mjs', diff: 'SECRET_DIFF' }] },
  );
  const rpc = host.rpc, request = rpc.request.bind(rpc), calls = [];
  rpc.request = (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/compact/start') {
      return Promise.reject(Object.assign(new Error('HTTP 404: item type "compaction" is not supported'), { rpcCode: -32600 }));
    }
    return request(method, params);
  };
  const original = structuredClone(items);
  const projectId = host.store.thread(record, threadId).projectId;
  const compact = id => host.invoke('compactThread', { threadId: id, requestId: randomUUID() });
  const receipt = await compact(threadId);
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.continuedThreadId, host.activeThread);
  assert.notEqual(host.activeThread, threadId);
  assert.equal(host.store.thread(record, host.activeThread).projectId, projectId);
  assert.deepEqual(host.items.get(threadId), original);
  assert.equal(host.activeTurn, null);
  assert.match(host.state().harness.compaction.notice, /已自动压缩并接续自上一会话/);
  const injected = calls.find(row => row.method === 'thread/start').params.developerInstructions;
  for (const pattern of [/当前目标/, /明确约束/, /已确认改动文件/, /剩余待办/, /src\/report\.mjs/, /compare outputs/]) assert.match(injected, pattern);
  for (const secret of [settings.apiKey, 'arbitrary-secret', 'SECRET_CHAIN', 'SECRET_DIFF']) assert.ok(!injected.includes(secret));
  assert.equal(await host.relayCompact.get('https://RELAY.example:443/v1/', settings.model), 'unsupported');
  assert.equal(await host.relayCompact.get(settings.baseUrl, 'other-model'), null);
  await host.relayCompact.remember(settings.baseUrl, 'other-model', 'supported');
  assert.match(await fs.readFile(path.join(root, 'relay-compact.json.bak'), 'utf8'), /unsupported/);
  const continued = host.activeThread;
  await compact(continued);
  assert.notEqual(host.activeThread, continued);
  assert.equal(calls.filter(row => row.method === 'thread/compact/start').length, 1);
  assert.equal(calls.filter(row => row.method === 'turn/start').length, 0);
  assert.match(host.threadOptions(record, host.activeThread).developerInstructions, /src\/report\.mjs/);
  await host.invoke('resumeThread', { threadId });
  assert.equal(host.activeThread, threadId);
});

test('2.15 reverse 2 and 3: distinct cold 504s roll over a long thread with zero extra host turn starts', async t => {
  const { host, settings, threadId, record } = await ready(t);
  const rpc = host.rpc, request = rpc.request.bind(rpc);
  const starts = [];
  rpc.request = (method, params) => {
    if (method !== 'turn/start') return request(method, params);
    const id = `fixture-504-${starts.length + 1}`;
    starts.push({ id, params });
    return Promise.resolve({ turn: { id, status: 'inProgress', items: [] } });
  };
  const fail = id => host.notification(record, { method: 'turn/completed', params: {
    threadId, turn: { id, status: 'failed', error: { message: '504 Gateway Timeout' } },
  } });
  for (let index = 0; index < 2; index++) {
    await host.invoke('send', { threadId, requestId: randomUUID(), text: `Continue ${index + 1} ` + 'x'.repeat(25000) });
    fail(starts.at(-1).id);
    if (index === 0) {
      fail(starts.at(-1).id);
      assert.equal(host.activeThread, threadId);
    }
  }
  await waitFor(() => host.activeThread !== threadId);
  assert.deepEqual(starts.map(start => start.params.threadId), [threadId, threadId]);
  assert.equal(host.store.thread(record, host.activeThread).continuedFrom, threadId);
  assert.equal(host.items.get(threadId).filter(item => item.type === 'userMessage').length, 2);
  assert.equal(await host.relayCompact.get(settings.baseUrl, settings.model), null);
  const config = renderConfig({ ...settings, executionMode: 'read-only' });
  assert.match(config, /^request_max_retries = 3$/m);
  assert.match(config, /^stream_max_retries = 4$/m);
  assert.equal(makeRelayCard(host.items.get(threadId), []).goal.length, 480);
});

test('2.15 background launch recognizes the exact switch, connects once and starts a loopback-only bridge', async t => {
  assert.equal(isBackgroundLaunch(['app', '--background']), true);
  for (const args of [[], ['--background=false'], ['--', '--background']]) assert.equal(isBackgroundLaunch(args), false);
  const root = await testDirectory(t);
  const bridge = new LocalBridge(root, { port: 0 });
  t.after(() => bridge.close());
  await bridge.init({ background: true });
  assert.equal(bridge.view().enabled, true);
  assert.equal(bridge.view().listening, true);
  assert.match(bridge.view().baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  const state = { settings: {}, hasKey: true, phase: 'disconnected' };
  let connects = 0;
  const host = { state: () => state, async connect() { connects++; state.phase = 'ready'; } };
  await startBackgroundServices(host, assert.fail);
  await startBackgroundServices(host, assert.fail);
  Object.assign(state, { phase: 'disconnected', chatPaused: true });
  await startBackgroundServices(host, assert.fail);
  assert.equal(connects, 1);
});
