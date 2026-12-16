import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import { ProfileStore } from '../src/profile-store.mjs';
import { CLIENT_METHODS } from '../src/rpc.mjs';
import { profileId, renderConfig, validateSettings } from '../src/policy.mjs';
import { testHost, waitFor } from './helpers.mjs';

// All engine work uses the explicit local protocol fixture and fake credentials.
// A relay model request, real credential or official account is never required.
async function connected(t, settings = {}) {
  const data = await testHost(t);
  await data.host.invoke('configure', { ...data.settings, ...settings });
  await data.host.invoke('connect');
  await data.host.invoke('newThread');
  return { ...data, threadId: data.host.state().activeThread };
}

function observeRpc(host) {
  const rpc = host.rpc, original = rpc.request.bind(rpc), calls = [];
  rpc.request = (method, params) => { calls.push({ method, params: structuredClone(params) }); return original(method, params); };
  return { rpc, original, calls };
}

async function readFixtureDirectory(host) {
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://relay.example/v1/models');
    assert.equal(options.method, 'GET');
    return Response.json({ data: [{ id: 'fixture-model', supported_reasoning_efforts: ['low', 'high', 'xhigh'] }] });
  };
  try { await host.invoke('relayModels', { baseUrl: host.state().settings.baseUrl, profileId: host.state().profileId }); }
  finally { globalThis.fetch = fetch; }
}

async function bounded(promise, message = 'Harness control was blocked by a withheld response', timeout = 1000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

async function running(t) {
  const data = await connected(t);
  await data.host.invoke('send', { threadId: data.threadId, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => Boolean(data.host.state().activeTurn));
  return { ...data, turnId: data.host.state().activeTurn };
}

test('two conversations run concurrently with independent output, approval and stop', async t => {
  const { host, threadId: first, turnId: firstTurn } = await running(t);
  const { rpc, calls } = observeRpc(host);
  const second = (await host.invoke('newThread', { permission: 'read-only' })).activeThread;
  assert.notEqual(second, first);
  await host.invoke('send', { threadId: second, text: 'wait-for-stop', requestId: randomUUID() });
  const secondTurn = host.state().activeTurn;
  assert.equal(host.state().runningThreads.length, 2);
  assert.equal(host.rpc, rpc);
  assert.deepEqual(calls.filter(call => call.method === 'turn/start').map(call => call.params.threadId), [second]);
  host.serverRequest(host.store.selected, {
    id: 9081, method: 'item/commandExecution/requestApproval',
    params: { threadId: first, turnId: firstTurn, command: 'fixture-only' }
  });
  assert.deepEqual(host.state().approvalThreads, [first]);
  assert.deepEqual(host.state().approvals, []);
  const profileId = host.state().profileId;
  await host.invoke('openLocalThread', { profileId, threadId: first });
  assert.equal(host.state().activeTurn, firstTurn);
  assert.equal(host.state().approvals[0].threadId, first);
  await host.invoke('approve', { token: host.state().approvals[0].token, decision: 'decline' });
  await host.invoke('resumeThread', { threadId: second });
  await host.invoke('interrupt');
  await waitFor(() => host.state().runningThreads.length === 1);
  assert.equal(host.state().activeTurn, null);
  assert.equal(host.runningConversationCount, 1, 'Desktop quit still sees the background task');
  assert.deepEqual(calls.find(call => call.method === 'turn/interrupt').params, { threadId: second, turnId: secondTurn });
  await host.invoke('resumeThread', { threadId: first });
  assert.equal(host.state().activeTurn, firstTurn);
  assert.equal(host.state().items.filter(item => item.type === 'userMessage').length, 1);
});

async function fixtureHistory(host) {
  return new Map(JSON.parse(await fs.readFile(path.join(host.state().profileRoot, 'fixture-threads.json'), 'utf8')));
}

test('global conversation settings persist, apply across connections, and bypass a busy engine', async t => {
  const { host, settings, root, threadId } = await connected(t, { executionMode: 'read-only' });
  const { original, rpc, calls } = observeRpc(host);
  let releaseStart;
  rpc.request = async (method, params) => {
    if (method === 'turn/start' && !releaseStart) {
      calls.push({ method, params });
      await new Promise(resolve => { releaseStart = resolve; });
      return original(method, params);
    }
    return original(method, params);
  };
  const send = host.invoke('send', { threadId, text: 'first task', requestId: randomUUID() });
  await waitFor(() => releaseStart);
  try {
    const profileId = host.state().profileId;
    await bounded(Promise.all([
      host.invoke('conversationDefaults', { profileId, model: 'shared-model' }),
      host.invoke('conversationDefaults', { profileId, effort: 'max' }),
      host.invoke('conversationDefaults', { profileId, permission: 'project' }),
    ]));
    assert.equal(calls[0].params.sandboxPolicy.type, 'readOnly');
    assert.equal(host.effectiveModel(host.store.selected, threadId), 'shared-model');
    assert.equal(host.effectiveSettings(host.store.selected, threadId).executionMode, 'project');
  } finally { releaseStart(); await send; }
  await waitFor(() => !host.state().activeTurn);
  const second = (await host.invoke('newThread')).activeThread;
  const next = observeRpc(host);
  await host.invoke('send', { threadId: second, text: 'next task', requestId: randomUUID() });
  const dispatched = next.calls.find(call => call.method === 'turn/start').params;
  assert.equal(dispatched.model, 'shared-model');
  assert.equal(dispatched.effort, 'max');
  assert.equal(dispatched.sandboxPolicy.type, 'workspaceWrite');
  await host.invoke('disconnect');
  await host.invoke('configure', { ...settings, baseUrl: 'https://second.example/v1' });
  assert.equal(host.effectiveModel(host.store.selected), 'shared-model');
  const savedSettings = { model: 'shared-model', effort: 'max', permission: 'project' };
  const save = host.store.save.bind(host.store);
  host.store.save = async () => { throw new Error('fixture disk error'); };
  try {
    await assert.rejects(host.invoke('conversationDefaults', { profileId: host.state().profileId, permission: 'read-only' }), /fixture disk error/);
    assert.deepEqual(host.state().conversationDefaults, savedSettings);
  } finally { host.store.save = save; }
  assert.deepEqual((await new ProfileStore(root).init()).index.conversationDefaults, savedSettings);
});

test('automatic context compaction pauses steering until its item completes while preserving the active task', async t => {
  const { host, threadId, turnId } = await running(t);
  const record = host.store.selected;
  const params = { threadId, turnId, item: { id: 'auto-context-item', type: 'contextCompaction' } };
  host.notification(record, { method: 'item/started', params });
  assert.equal(host.state().harness.compaction.status, 'running');
  assert.equal(host.state().activeTurn, turnId);
  await assert.rejects(host.invoke('steer', { threadId, expectedTurnId: turnId, text: 'do not steer while compacting', requestId: randomUUID() }));
  host.notification(record, { method: 'item/completed', params });
  assert.equal(host.state().harness.compaction.status, 'completed');
  const receipt = await host.invoke('steer', { threadId, expectedTurnId: turnId, text: 'continue after compaction', requestId: randomUUID() });
  assert.equal(receipt.status, 'accepted');
  assert.equal(host.state().activeTurn, turnId);
});

test('harness settings validate numeric bounds and safe effort names without changing profile identity', async t => {
  const { settings } = await testHost(t);
  const { apiKey: _, ...base } = settings;
  const identity = profileId(validateSettings(base));
  for (const reasoningEffort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'custom-effort']) {
    const value = validateSettings({ ...base, reasoningEffort, contextWindow: 32000, autoCompactTokenLimit: 24000 });
    assert.equal(profileId(value), identity);
    assert.equal(value.reasoningEffort, reasoningEffort);
    const config = renderConfig(value);
    assert.doesNotMatch(config, /^model_reasoning_effort\s*=/m);
    assert.match(config, /^model_context_window = 32000$/m);
    assert.match(config, /^model_auto_compact_token_limit = 24000$/m);
  }
  for (const invalid of [
    { reasoningEffort: 'HIGH' }, { reasoningEffort: 'high effort' }, { reasoningEffort: 'high/effort' }, { reasoningEffort: 5 },
    ...[0, -1, 1.5, '32000', Number.MAX_SAFE_INTEGER + 1, Infinity].map(contextWindow => ({ contextWindow })),
    ...[0, -1, 1.5, '24000', Number.MAX_SAFE_INTEGER + 1, Infinity].map(autoCompactTokenLimit => ({ autoCompactTokenLimit })),
    { contextWindow: 32000, autoCompactTokenLimit: 32001 },
  ]) assert.throws(() => validateSettings({ ...base, ...invalid }), undefined, JSON.stringify(invalid));
  for (const limit of [1, Number.MAX_SAFE_INTEGER]) {
    const value = validateSettings({ ...base, contextWindow: limit, autoCompactTokenLimit: limit });
    assert.equal(value.contextWindow, limit);
    assert.equal(value.autoCompactTokenLimit, limit);
  }
  assert.equal(validateSettings({ ...base, autoCompactTokenLimit: 24000 }).autoCompactTokenLimit, 24000);
  const defaultConfig = renderConfig(validateSettings(base));
  assert.doesNotMatch(defaultConfig, /^model_(?:reasoning_effort|context_window)\s*=/m);
  assert.match(defaultConfig, /^model_auto_compact_token_limit = 160000$/m);
});

test('model preferences persist disconnected, preserve profile history, and explicit null clears overrides', async t => {
  const { host, root, settings, threadId } = await connected(t);
  const identity = host.state().profileId;
  await host.invoke('disconnect');
  await readFixtureDirectory(host);
  const preferences = { profileId: identity, reasoningEffort: 'xhigh', contextWindow: 64000, autoCompactTokenLimit: 48000 };
  await host.invoke('modelPreferences', preferences);
  assert.equal(host.state().phase, 'disconnected');
  assert.equal(host.state().profileId, identity);
  assert.equal(host.state().threads[0].id, threadId);
  assert.equal(host.state().profiles.length, 1);
  let store = await new ProfileStore(root).init();
  await store.assertProfile(store.selected);
  for (const key of ['reasoningEffort', 'contextWindow', 'autoCompactTokenLimit']) assert.equal(store.selected.settings[key], preferences[key]);
  await host.invoke('modelPreferences', { profileId: identity, reasoningEffort: 'high' });
  assert.equal(host.state().settings.reasoningEffort, 'high');
  assert.equal(host.state().settings.contextWindow, 64000, 'Omitted preference fields preserve their prior values');
  assert.equal(host.state().settings.autoCompactTokenLimit, 48000);
  await assert.rejects(host.invoke('modelPreferences', { ...preferences, profileId: 'p-000000000000000000000000' }));
  await assert.rejects(host.invoke('modelPreferences', { ...preferences, contextWindow: 30000, autoCompactTokenLimit: 48000 }));
  assert.equal(host.state().settings.contextWindow, 64000, 'Rejected preference updates must not partially mutate the saved settings');
  await host.invoke('modelPreferences', { profileId: identity, reasoningEffort: null, contextWindow: null, autoCompactTokenLimit: null });
  store = await new ProfileStore(root).init();
  await store.assertProfile(store.selected);
  for (const key of ['reasoningEffort', 'contextWindow', 'autoCompactTokenLimit']) assert.equal(store.selected.settings[key], undefined);
  assert.equal(store.selected.threads[0].id, threadId);
  const config = await fs.readFile(path.join(host.state().profileRoot, 'config.toml'), 'utf8');
  assert.doesNotMatch(config, /^model_(?:reasoning_effort|context_window)\s*=/m);
  assert.match(config, /^model_auto_compact_token_limit = 160000$/m);
  assert.ok(!(await fs.readFile(path.join(root, 'profiles.json'), 'utf8')).includes(settings.apiKey));
});

test('an exact legacy profile with saved reasoning opens the original conversation without applying unverified effort', async t => {
  const { host, threadId } = await connected(t, { reasoningEffort: 'high' });
  const profile = host.store.selected;
  const legacyConfig = renderConfig(profile.settings, [], { legacyReasoning: true });
  await host.invoke('send', { threadId, text: 'existing conversation before upgrade', requestId: randomUUID() });
  await waitFor(() => host.state().items.some(item => item.role === 'assistant' && item.status === 'completed'));
  await host.invoke('disconnect');
  const configPath = path.join(host.store.profileRoot(profile.id), 'config.toml');
  assert.match(legacyConfig, /^model_reasoning_effort = "high"$/m);
  await fs.writeFile(configPath, legacyConfig);

  await host.invoke('connect');
  await host.invoke('resumeThread', { threadId });
  assert.equal(host.state().profileId, profile.id);
  assert.equal(host.state().activeThread, threadId);
  assert.equal(host.state().settings.reasoningEffort, 'high');
  assert.ok(host.state().items.some(item => item.role === 'user' && item.text === 'existing conversation before upgrade'));
  assert.doesNotMatch(await fs.readFile(configPath, 'utf8'), /^model_reasoning_effort\s*=/m);
  const { calls } = observeRpc(host);
  await host.invoke('send', { threadId, text: 'continue after upgrade', requestId: randomUUID() });
  const turn = calls.find(({ method }) => method === 'turn/start');
  assert.ok(turn);
  assert.equal(Object.hasOwn(turn.params, 'effort'), false);
});

test('effort reaches the next turn and context overrides cold-resume the same owned thread', async t => {
  const { host, threadId } = await connected(t, { reasoningEffort: 'low' });
  await readFixtureDirectory(host);
  const identity = host.state().profileId, before = observeRpc(host);
  await host.invoke('modelPreferences', { profileId: identity, reasoningEffort: 'xhigh', contextWindow: null, autoCompactTokenLimit: null });
  assert.equal(host.rpc === before.rpc, true, 'A reasoning-only change can apply to the next turn without discarding the engine');
  await host.invoke('send', { threadId, text: 'preference fixture', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(before.calls.find(call => call.method === 'turn/start').params.effort, 'xhigh');
  await host.invoke('modelPreferences', { profileId: identity, reasoningEffort: 'high', contextWindow: 96000, autoCompactTokenLimit: 64000 });
  assert.equal(host.rpc !== before.rpc, true, 'Context metadata must be loaded by a fresh engine');
  assert.equal(host.state().phase, 'ready');
  assert.equal(host.state().profileId, identity);
  assert.equal(host.state().activeThread, threadId);
  assert.equal(host.state().threads.length, 1);
  assert.equal(host.state().items.filter(item => item.role === 'user').length, 1);
  assert.equal((await fixtureHistory(host)).get(threadId).turns.length, 1, 'Applying metadata must not submit historical messages again');
  const config = await fs.readFile(path.join(host.state().profileRoot, 'config.toml'), 'utf8');
  assert.doesNotMatch(config, /^model_reasoning_effort\s*=/m);
  assert.match(config, /^model_context_window = 96000$/m);
  assert.match(config, /^model_auto_compact_token_limit = 64000$/m);
  const after = observeRpc(host);
  await host.invoke('send', { threadId, text: 'after context update', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(after.calls.find(call => call.method === 'turn/start').params.effort, 'high');
});

test('clearing effort while connected restores engine defaults in the same thread without resending history', async t => {
  const { host, threadId } = await connected(t, { reasoningEffort: 'xhigh' });
  await readFixtureDirectory(host);
  await host.invoke('send', { threadId, requestId: randomUUID(), text: 'before clearing effort' });
  await waitFor(() => !host.state().activeTurn);
  const rpc = host.rpc, identity = host.state().profileId;
  await host.invoke('modelPreferences', { profileId: identity, reasoningEffort: null });
  assert.equal(host.rpc !== rpc, true, 'A warm engine may retain the prior effort; clearing it requires cold resume');
  assert.equal(host.state().activeThread, threadId);
  assert.equal(host.state().profileId, identity);
  assert.equal(host.state().settings.reasoningEffort, undefined);
  assert.equal((await fixtureHistory(host)).get(threadId).turns.length, 1);
  assert.doesNotMatch(await fs.readFile(path.join(host.state().profileRoot, 'config.toml'), 'utf8'), /^model_reasoning_effort\s*=/m);
  const { calls } = observeRpc(host);
  await host.invoke('send', { threadId, requestId: randomUUID(), text: 'after clearing effort' });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(calls.find(call => call.method === 'turn/start').params.effort == null, true);
});

test('model metadata keeps engine provenance and custom model IDs remain usable without invented support', async t => {
  const { host, threadId } = await connected(t, { model: 'my-custom-relay-model', reasoningEffort: 'xhigh' });
  const { calls } = observeRpc(host);
  await host.invoke('modelsRefresh', {});
  const catalog = host.state().harness.catalog;
  assert.equal(catalog.status, 'ready');
  assert.equal(catalog.source, 'engine-local');
  assert.equal(catalog.relayVerified, false);
  assert.equal(catalog.error, null);
  assert.equal(catalog.models.find(model => model.model === 'fixture-model').defaultReasoningEffort, 'medium');
  assert.deepEqual(catalog.models.find(model => model.model === 'fixture-limited').supportedReasoningEfforts.map(option => option.reasoningEffort), ['low', 'medium']);
  assert.deepEqual(catalog.models.find(model => model.model === 'fixture-model').inputModalities, ['text', 'image']);
  assert.ok(!catalog.models.some(model => model.model === 'my-custom-relay-model'));
  assert.equal(calls.filter(call => call.method === 'model/list').length, 1);
  assert.ok(!calls.some(call => /(?:account|auth|config|capabilities)/i.test(call.method)));
  catalog.models[0].supportedReasoningEfforts[0].description = 'consumer mutation';
  assert.notEqual(host.state().harness.catalog.models[0].supportedReasoningEfforts[0].description, 'consumer mutation');
  await host.invoke('send', { threadId, text: 'custom metadata fixture', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(host.state().settings.model, 'my-custom-relay-model');
  assert.equal(calls.find(call => call.method === 'turn/start').params.effort, undefined);
  assert.equal(calls.find(call => call.method === 'turn/start').params.model, 'my-custom-relay-model');
});

test('catalog refresh failure and stale refresh never disconnect or overwrite another connection', async t => {
  const { host, settings, threadId } = await connected(t);
  const { rpc, original } = observeRpc(host);
  rpc.request = (method, params) => method === 'model/list' ? Promise.reject(new Error('fixture metadata unavailable')) : original(method, params);
  await host.invoke('modelsRefresh', {}).catch(() => {});
  assert.equal(host.state().phase, 'ready');
  assert.equal(host.rpc === rpc, true);
  assert.equal(host.state().harness.catalog.status, 'error');
  assert.match(host.state().harness.catalog.error, /fixture metadata unavailable/);
  await host.invoke('send', { threadId, text: 'still usable', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  let release;
  rpc.request = (method, params) => method === 'model/list' ? new Promise(resolve => { release = resolve; }) : original(method, params);
  const refresh = host.invoke('modelsRefresh', {}).catch(() => null);
  await waitFor(() => release);
  assert.equal(host.state().harness.catalog.status, 'loading');
  await bounded(host.invoke('disconnect'));
  release({ data: [{ id: 'stale', model: 'stale', displayName: 'Stale', supportedReasoningEfforts: [], defaultReasoningEffort: 'low', inputModalities: ['text'] }], nextCursor: null });
  await refresh;
  await host.invoke('configure', { ...settings, model: 'next-profile' });
  assert.ok(!host.state().harness.catalog.models.some(model => model.model === 'stale'));
});

test('protocol allowlist admits harness methods while auth and configuration remain blocked', async t => {
  const { host } = await connected(t);
  for (const method of ['model/list', 'turn/steer', 'thread/compact/start']) assert.equal(CLIENT_METHODS.has(method), true, method);
  for (const method of ['account/login/start', 'account/read', 'config/read', 'config/value/write']) {
    assert.equal(CLIENT_METHODS.has(method), false, method);
    await assert.rejects(host.rpc.request(method, {}), /不允许/);
  }
});

test('steer requires the active owned turn and deduplicates accepted instructions on wire and history', async t => {
  const { host, threadId, turnId } = await running(t);
  const { calls } = observeRpc(host);
  const instruction = { threadId, expectedTurnId: turnId, requestId: randomUUID(), text: '再检查中文文件，不要结束当前任务。' };
  const originalRequestId = Object.entries(host.store.selected.submissions).find(([, submission]) => !submission.kind)[0];
  await assert.rejects(host.invoke('steer', { ...instruction, threadId: 'foreign-thread' }));
  await assert.rejects(host.invoke('steer', { ...instruction, expectedTurnId: 'another-turn' }));
  await assert.rejects(host.invoke('steer', { ...instruction, requestId: originalRequestId }));
  assert.equal(calls.filter(call => call.method === 'turn/steer').length, 0);
  const [first, duplicate] = await Promise.all([host.invoke('steer', instruction), host.invoke('steer', instruction)]);
  assert.equal(first.turnId, turnId);
  assert.equal(first.status, 'accepted');
  assert.equal(duplicate.duplicate, true);
  const wire = calls.filter(call => call.method === 'turn/steer');
  assert.equal(wire.length, 1);
  assert.deepEqual(wire[0].params, { threadId, expectedTurnId: turnId, clientUserMessageId: instruction.requestId, input: [{ type: 'text', text: instruction.text, text_elements: [] }] });
  await waitFor(() => host.state().items.some(item => item.clientId === instruction.requestId));
  assert.equal(host.state().items.filter(item => item.clientId === instruction.requestId).length, 1);
  await assert.rejects(host.invoke('steer', { ...instruction, text: 'different instruction' }));
  const history = (await fixtureHistory(host)).get(threadId);
  assert.equal(history.turns.length, 1);
  assert.equal(history.turns[0].items.filter(item => item.clientId === instruction.requestId).length, 1);
  const receipt = host.state().harness.steering.find(item => item.requestId === instruction.requestId);
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.expectedTurnId, turnId);
  await host.invoke('interrupt');
  await waitFor(() => !host.state().activeTurn);
  await assert.rejects(host.invoke('steer', { ...instruction, requestId: randomUUID() }));
  assert.equal(calls.filter(call => call.method === 'turn/steer').length, 1);
});

test('compact owns an idle thread, creates no user message, and duplicate request never starts a second compact turn', async t => {
  const { host, threadId } = await connected(t);
  const { calls } = observeRpc(host), requestId = randomUUID();
  await assert.rejects(host.invoke('compactThread', { threadId: 'foreign-thread', requestId }));
  assert.equal(calls.filter(call => call.method === 'thread/compact/start').length, 0);
  const [first, duplicate] = await Promise.all([host.invoke('compactThread', { threadId, requestId }), host.invoke('compactThread', { threadId, requestId })]);
  assert.ok(first);
  assert.equal(duplicate.duplicate, true);
  assert.equal(calls.filter(call => call.method === 'thread/compact/start').length, 1);
  assert.deepEqual(calls.find(call => call.method === 'thread/compact/start').params, { threadId });
  await waitFor(() => host.state().harness.compaction.status === 'completed');
  assert.equal(host.state().activeTurn, null);
  assert.equal(host.state().items.filter(item => item.role === 'user').length, 0);
  const turns = (await fixtureHistory(host)).get(threadId).turns;
  assert.equal(turns.length, 1);
  assert.equal(turns[0].items[0].type, 'contextCompaction');
  const again = await host.invoke('compactThread', { threadId, requestId });
  assert.equal(again.duplicate, true);
  assert.equal(calls.filter(call => call.method === 'thread/compact/start').length, 1);
});

test('compaction refuses an active task and settings cannot mutate a busy connection', async t => {
  const { host, threadId } = await running(t);
  const { calls } = observeRpc(host);
  await assert.rejects(host.invoke('compactThread', { threadId, requestId: randomUUID() }));
  await assert.rejects(host.invoke('modelPreferences', { profileId: host.state().profileId, reasoningEffort: 'high', contextWindow: null, autoCompactTokenLimit: null }));
  await assert.rejects(host.invoke('modelsRefresh', {}));
  assert.equal(calls.filter(call => call.method === 'thread/compact/start').length, 0);
  assert.equal(calls.filter(call => call.method === 'model/list').length, 0);
  await host.invoke('interrupt');
});

test('steer timeout persists an uncertain receipt and reopening never sends the instruction again', async t => {
  let reopened;
  t.after(async () => reopened?.close());
  const { host, root, settings, threadId, turnId } = await running(t);
  const input = { threadId, expectedTurnId: turnId, requestId: randomUUID(), text: '本次回包丢失，不应自动再次加入。' };
  const { rpc, original } = observeRpc(host);
  let attempts = 0;
  rpc.request = async (method, params) => {
    if (method !== 'turn/steer') return original(method, params);
    attempts++;
    await original(method, params); // The engine accepted it; only its response is lost.
    throw new Error('引擎请求超时：turn/steer。请断开后核对状态，避免重复执行。');
  };
  await host.invoke('steer', input).catch(() => {});
  const recorded = host.store.selected.submissions[input.requestId];
  assert.equal(recorded.kind, 'steer');
  assert.equal(recorded.status, 'uncertain');
  const duplicate = await host.invoke('steer', input);
  assert.equal(duplicate.status, 'uncertain');
  assert.equal(duplicate.duplicate, true);
  assert.equal(attempts, 1);
  assert.equal((await fixtureHistory(host)).get(threadId).turns[0].items.filter(item => item.clientId === input.requestId).length, 1);
  const transportFactory = host.transportFactory;
  await host.close();
  reopened = await new AgentHost({ runtimeRoot: root, transportFactory, engineVerifier: async () => {} }).init();
  const cold = reopened.store.selected.submissions[input.requestId];
  assert.equal(cold.status, 'uncertain');
  await reopened.invoke('configure', settings);
  await reopened.invoke('connect');
  const wire = observeRpc(reopened);
  await reopened.invoke('resumeThread', { threadId });
  assert.equal(wire.calls.filter(call => call.method === 'turn/steer').length, 0);
  assert.equal(reopened.state().items.filter(item => item.clientId === input.requestId).length, 1);
  assert.equal((await fixtureHistory(reopened)).get(threadId).turns.length, 1);
});

test('interrupt and disconnect bypass a pending steer and a late receipt cannot revive a stopped turn', async t => {
  for (const control of ['interrupt', 'disconnect']) await t.test(control, async t => {
    const { host, threadId, turnId } = await running(t);
    const { rpc, original } = observeRpc(host);
    let release, dispatched;
    const sent = new Promise(resolve => { dispatched = resolve; });
    rpc.request = async (method, params) => {
      if (method !== 'turn/steer') return original(method, params);
      const accepted = await original(method, params);
      dispatched();
      return new Promise(resolve => { release = () => resolve(accepted); });
    };
    const pending = host.invoke('steer', { threadId, expectedTurnId: turnId, requestId: randomUUID(), text: `pending ${control} fixture` });
    const settled = pending.catch(() => null);
    await sent;
    await bounded(host.invoke(control));
    await bounded(waitFor(() => !host.state().activeTurn));
    assert.equal(host.state().activeTurn, null);
    release();
    await settled;
    assert.equal(host.state().activeTurn, null);
    assert.equal(host.state().phase, control === 'disconnect' ? 'disconnected' : 'ready');
    assert.equal((await fixtureHistory(host)).get(threadId).turns.length, 1);
  });
});

test('target-turn completion and resume cannot prove a timed-out steer existed without its client message ID', async t => {
  const { host, threadId, turnId } = await running(t);
  const { rpc, original } = observeRpc(host);
  const requestId = randomUUID();
  rpc.request = (method, params) => method === 'turn/steer'
    ? Promise.reject(new Error('引擎请求超时：turn/steer。请断开后核对状态，避免重复执行。'))
    : original(method, params);
  const receipt = await host.invoke('steer', { threadId, expectedTurnId: turnId, requestId, text: 'not present in engine history' });
  assert.equal(receipt.status, 'uncertain');
  await host.invoke('interrupt');
  await waitFor(() => !host.state().activeTurn);
  const originalTurn = (await fixtureHistory(host)).get(threadId).turns.find(turn => turn.id === turnId);
  assert.equal(originalTurn.status, 'interrupted');
  assert.ok(!originalTurn.items.some(item => item.clientId === requestId));
  const stopped = host.store.selected.submissions[requestId];
  assert.equal(stopped.status, 'uncertain', 'Completion of the target turn cannot acknowledge an instruction with a lost response');
  assert.equal(stopped.reviewRequired, true);
  await host.invoke('disconnect');
  await host.invoke('connect');
  const after = observeRpc(host);
  await host.invoke('resumeThread', { threadId });
  const recovered = host.store.selected.submissions[requestId];
  assert.equal(recovered.foundInHistory, false, 'A steer history match requires its clientId; the target turn ID also identifies the original task');
  assert.equal(recovered.status, 'uncertain');
  assert.equal(recovered.reviewRequired, true);
  assert.equal(after.calls.filter(call => call.method === 'turn/steer').length, 0);
});

test('a steer response for another turn is uncertain and never rebinds active work', async t => {
  const { host, threadId, turnId } = await running(t);
  const { rpc, original } = observeRpc(host);
  const requestId = randomUUID();
  let attempts = 0;
  rpc.request = (method, params) => {
    if (method !== 'turn/steer') return original(method, params);
    attempts++;
    return Promise.resolve({ turnId: 'unexpected-turn' });
  };
  await host.invoke('steer', { threadId, expectedTurnId: turnId, requestId, text: 'wrong receipt fixture' }).catch(() => {});
  assert.equal(host.store.selected.submissions[requestId].status, 'uncertain');
  assert.ok(host.state().activeTurn === turnId || host.state().phase === 'disconnected');
  const duplicate = await host.invoke('steer', { threadId, expectedTurnId: turnId, requestId, text: 'wrong receipt fixture' });
  assert.equal(duplicate.duplicate, true);
  assert.equal(attempts, 1);
  assert.ok(!host.state().items.some(item => item.turnId === 'unexpected-turn'));
});

test('explicit engine rejection is recorded separately from uncertain steering and never retried', async t => {
  const { host, threadId, turnId } = await running(t);
  const { rpc, original } = observeRpc(host);
  const input = { threadId, expectedTurnId: turnId, requestId: randomUUID(), text: 'rejected steer fixture' };
  let attempts = 0;
  rpc.request = (method, params) => {
    if (method !== 'turn/steer') return original(method, params);
    attempts++;
    // The turn ended between the host precondition and the engine dispatch.
    host.notification(host.store.selected, { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
    return Promise.reject(Object.assign(new Error('fixture active turn does not match expectedTurnId'), { rpcCode: -32600 }));
  };
  await host.invoke('steer', input).catch(() => {});
  assert.equal(host.store.selected.submissions[input.requestId].status, 'rejected');
  assert.equal(host.state().activeTurn, null);
  assert.equal(host.state().phase, 'ready');
  assert.ok(!host.state().items.some(item => item.clientId === input.requestId));
  const duplicate = await host.invoke('steer', input);
  assert.equal(duplicate.status, 'rejected');
  assert.equal(duplicate.duplicate, true);
  assert.equal(attempts, 1);
});

test('explicit compaction rejection leaves an idle usable connection and deduplicates its request', async t => {
  const { host, threadId } = await connected(t);
  const { rpc, original } = observeRpc(host);
  const input = { threadId, requestId: randomUUID() };
  let attempts = 0;
  rpc.request = (method, params) => {
    if (method !== 'thread/compact/start') return original(method, params);
    attempts++;
    return Promise.reject(Object.assign(new Error('fixture compact not supported by model'), { rpcCode: -32600 }));
  };
  await host.invoke('compactThread', input).catch(() => {});
  assert.equal(host.store.selected.submissions[input.requestId].status, 'rejected');
  assert.equal(host.state().harness.compaction.status, 'failed');
  assert.equal(host.state().activeTurn, null);
  assert.equal(host.state().phase, 'ready');
  const duplicate = await host.invoke('compactThread', input);
  assert.equal(duplicate.status, 'rejected');
  assert.equal(duplicate.duplicate, true);
  assert.equal(attempts, 1);
  await host.invoke('send', { threadId, requestId: randomUUID(), text: 'after rejected compact' });
  await waitFor(() => !host.state().activeTurn);
  assert.equal((await fixtureHistory(host)).get(threadId).turns.length, 1);
});

test('a completed-before-reply compaction remains terminal and cannot accept steering as a user turn', async t => {
  const { host, threadId } = await connected(t);
  const { rpc, original, calls } = observeRpc(host);
  const record = host.store.selected;
  const item = { id: 'early-compaction-item', type: 'contextCompaction' };
  const turn = { id: 'early-compaction-turn', status: 'inProgress', items: [item] };
  let release;
  rpc.request = (method, params) => {
    if (method !== 'thread/compact/start') return original(method, params);
    calls.push({ method, params: structuredClone(params) });
    host.notification(record, { method: 'turn/started', params: { threadId, turn } });
    host.notification(record, { method: 'item/started', params: { threadId, turnId: turn.id, item } });
    return new Promise(resolve => { release = () => resolve({}); });
  };
  const pending = host.invoke('compactThread', { threadId, requestId: randomUUID() });
  await waitFor(() => release && host.state().harness.compaction.status === 'running');
  const compactTurn = host.state().activeTurn;
  assert.ok(compactTurn);
  const rejectedSteer = host.invoke('steer', { threadId, expectedTurnId: compactTurn, requestId: randomUUID(), text: 'must not enter maintenance turn' });
  await bounded(assert.rejects(rejectedSteer));
  assert.equal(calls.filter(call => call.method === 'turn/steer').length, 0);
  host.notification(record, { method: 'item/completed', params: { threadId, turnId: turn.id, item } });
  host.notification(record, { method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
  await waitFor(() => host.state().harness.compaction.status === 'completed');
  assert.equal(host.state().activeTurn, null);
  release();
  await pending;
  assert.equal(host.state().harness.compaction.status, 'completed');
  assert.equal(host.state().activeTurn, null);
  assert.equal(host.state().items.filter(item => item.role === 'user').length, 0);
});

test('compaction interrupted by engine exit persists uncertain across cold restart without replay', async t => {
  let reopened;
  t.after(async () => reopened?.close());
  const { host, root, threadId } = await connected(t);
  const { rpc, original } = observeRpc(host);
  const requestId = randomUUID();
  let entered;
  rpc.request = (method, params) => {
    if (method !== 'thread/compact/start') return original(method, params);
    // A process may exit after accepting maintenance, before publishing its ID.
    entered = true;
    return new Promise((_, reject) => { rpc.once('closed', message => reject(new Error(message))); });
  };
  const pending = host.invoke('compactThread', { threadId, requestId }).catch(() => null);
  await waitFor(() => entered);
  rpc.child.kill();
  await bounded(pending, 'Compaction did not settle after the fixture engine exited', 3000);
  await waitFor(() => host.state().phase === 'disconnected');
  assert.equal(host.store.selected.submissions[requestId].kind, 'compact');
  assert.equal(host.store.selected.submissions[requestId].status, 'uncertain');
  assert.equal(host.state().harness.compaction.status, 'uncertain');
  await host.close();
  reopened = await new AgentHost({ runtimeRoot: root }).init();
  assert.equal(reopened.store.selected.submissions[requestId].status, 'uncertain');
  assert.equal(reopened.state().harness.compaction.status, 'uncertain');
  assert.equal(reopened.state().items.filter(item => item.role === 'user').length, 0);
});
