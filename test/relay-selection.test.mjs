import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import { relayId } from '../src/host/relay-selection.mjs';
import { testHost, waitFor } from './helpers.mjs';

// Isolated synthetic profiles. A restart can reopen the same in-memory fixture.
function memoryCodec() {
  const values = new Map();
  return {
    available: () => true,
    encrypt(value) { const id = randomUUID(); values.set(id, value); return Buffer.from(id); },
    decrypt(bytes) { return values.get(bytes.toString()); },
  };
}

const home = 'https://a.example/v1', other = 'https://b.example/v1';
const a = { relayId: relayId(home), model: 'shared' };
const b = { relayId: relayId(other), model: 'shared' };

async function setup(t) {
  const credentialCodec = memoryCodec();
  const options = { enableRelaySelection: true, enableUserQuestions: true, credentialCodec };
  const { host, root, settings } = await testHost(t, options);
  const configure = (baseUrl, model) => host.invoke('configure', {
    ...settings, baseUrl, model, executionMode: 'read-only',
    apiKey: baseUrl === home ? 'dummy-local-alpha' : 'dummy-local-beta',
  });
  await configure(other, 'shared');
  await configure(home, 'special');
  const { profileId } = await configure(home, 'shared');
  const list = args => host.invoke('modelChoices', { profileId, ...args });
  const set = (choice, threadId) => host.invoke('setModelChoice', {
    profileId, scope: threadId ? 'thread' : 'default', threadId, choice,
  });
  const send = async (threadId, modelChoice, args = {}) => {
    const result = await host.invoke('send', { threadId, requestId: randomUUID(), text: 'local test', modelChoice, ...args });
    if (args.text !== 'wait-for-stop') await waitFor(() => !host.runningTurns.has(threadId));
    return result;
  };
  return { host, root, profileId, list, set, send, configure, options };
}

test('same model on two relays is two labelled choices, same endpoint with two profile defaults is one source', async t => {
  const { list, configure } = await setup(t);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('listing must stay offline'); });
  const result = await list();
  assert.equal(result.relays.length, 2);
  assert.equal(result.total, 3);
  assert.deepEqual(result.options.map(x => x.label).sort(), ['shared · a.example', 'shared · b.example', 'special · a.example']);
  assert.deepEqual((await list({ query: 'shared A.EXAMPLE' })).options.map(x => x.choice), [a]);
  assert.deepEqual((await list({ relayId: b.relayId })).options.map(x => x.choice), [b]);
  assert.doesNotMatch(JSON.stringify(result), /dummy-local|https:|workspacePath|apiKey/);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const { profileId } = await configure('https://a.example/other-path', 'shared');
  const distinct = await list({ profileId, query: 'shared a.example' });
  assert.equal(new Set(distinct.options.map(row => row.label)).size, 2);
  assert.doesNotMatch(JSON.stringify(distinct), /other-path/);
});

test('directory is opt-in per relay, paged, searchable, and a removed model never falls through to another relay', async t => {
  const { list, set, host } = await setup(t);
  const data = Array.from({ length: 1000 }, (_, i) => ({ id: 'extra-' + i, display_name: 'Name ' + i }));
  const lookup = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, other + '/models');
    return Response.json({ data });
  });
  const first = await list({ relayId: b.relayId, refresh: true });
  assert.deepEqual([first.total, first.options.length, first.nextOffset], [1000, 8, 8]);
  const mixed = await list({ limit: 2 });
  assert.equal(new Set(mixed.options.map(option => option.choice.relayId)).size, 2);
  assert.deepEqual((await list({ offset: mixed.nextOffset, limit: 2 })).options.map(o => o.choice.model), ['extra-1', 'shared']);
  const second = await list({ relayId: b.relayId, offset: first.nextOffset });
  assert.equal(second.options[0].choice.model, 'extra-8');
  const found = await list({ query: 'name 999 b.example' });
  assert.equal(found.total, 1);
  assert.equal(found.options[0].choice.model, 'extra-999');
  assert.equal(lookup.mock.callCount(), 1);
  await assert.rejects(set(b), /当前目录/);
  await set(found.options[0].choice);
  await host.invoke('connect');
  const { activeThread } = await host.invoke('newThread');
  data.pop();
  await list({ relayId: b.relayId, refresh: true });
  await assert.rejects(host.invoke('send', { threadId: activeThread, requestId: 'absent', text: 'no' }), /当前目录/);
  assert.equal(host.store.selected.submissions?.absent, undefined);
  assert.deepEqual(host.state().modelSelection.choice, found.options[0].choice);
  await assert.rejects(list({ refresh: true }), /筛选/);
  await assert.rejects(list({ limit: 2000 }), /筛选/);
  await assert.rejects(list({ offset: -1 }), /筛选/);
});

test('source identity is explicit, stale and unknown pairs cannot modify a choice or send, no credential fallback', async t => {
  const { host, list, set, profileId, send } = await setup(t);
  for (const value of ['shared', { model: 'shared' }, { ...a, apiKey: 'invalid' }, { ...a, relayId: 'unknown' },
    { ...a, model: 'invalid model' }, { ...a, relayId: 'r-' + '0'.repeat(24) }, { ...b, model: 'special' }]) {
    await assert.rejects(set(value));
  }
  await assert.rejects(host.invoke('setModelChoice', { profileId, scope: 'both', choice: a }));
  await assert.rejects(list({ profileId: 'outdated' }));
  await host.invoke('connect');
  const { activeThread: id } = await host.invoke('newThread', { modelChoice: b });
  await assert.rejects(send(id, a), /目标已改变/);
  await host.credentials.forget(other);
  const result = await list({ query: 'shared' });
  assert.equal(result.options.find(row => row.choice.relayId === b.relayId).available, false);
  await assert.rejects(send(id, b), /不可用/);
  assert.equal(host.state().items.length, 0);
  assert.deepEqual(host.state().modelSelection.choice, b);
  assert.equal(host.state().profileId, profileId);
});

test('pin wins over both defaults, reset follows global, restart retains both scopes and the original project', async t => {
  const { host, set, options, profileId, root, send } = await setup(t);
  await host.invoke('conversationDefaults', { profileId, model: 'legacy' });
  await host.invoke('connect');
  await set(a);
  const { activeThread: one, currentProject } = await host.invoke('newThread', { modelChoice: b });
  assert.deepEqual(host.state().modelSelection.choice, b);
  assert.equal(host.effectiveModel(host.store.selected, one), b.model);
  const { activeThread: two } = await host.invoke('newThread');
  assert.deepEqual(host.state().modelSelection.choice, a);
  const special = { ...a, model: 'special' };
  await set(special);
  assert.equal(host.effectiveModel(host.store.selected, one), b.model);
  assert.equal(host.effectiveModel(host.store.selected, two), special.model);
  assert.equal((await send(two, special)).relayId, a.relayId);
  await host.invoke('resumeThread', { threadId: one });
  assert.equal((await send(one, b)).relayId, b.relayId);
  assert.equal(host.state().currentProject.id, currentProject.id);
  assert.equal(host.state().profileId, profileId);
  await assert.rejects(host.invoke('setThreadModel', { threadId: one, model: 'legacy' }), /中转站/);
  await set(null, one);
  assert.equal(host.effectiveModel(host.store.selected, one), 'special');
  await set(b, one);
  await host.close();
  const reopened = await new AgentHost({ runtimeRoot: root, ...options }).init();
  try {
    assert.deepEqual(reopened.store.thread(reopened.store.selected, one).modelChoice, b);
    assert.deepEqual(reopened.store.index.defaultModelChoice, special);
    assert.equal(reopened.effectiveModel(reopened.store.selected, two), 'special');
    assert.equal(reopened.state().profileId, profileId);
    await reopened.invoke('setModelChoice', { profileId, scope: 'default', choice: null });
    assert.equal(reopened.effectiveModel(reopened.store.selected, two), 'legacy');
    assert.equal(reopened.effectiveModel(reopened.store.selected, one), 'shared');
  } finally { await reopened.close(); }
});

test('switch A to B and back in the same conversation, consent is destination-specific and no turn is replayed', async t => {
  const { host, set, send, profileId } = await setup(t);
  await host.invoke('connect');
  const { activeThread: id } = await host.invoke('newThread');
  await send(id, a, { text: 'message-one', requestId: 'once' });
  const first = host.conversationEngines.get(id);
  await set(b, id);
  assert.equal(host.state().modelSelection.historyChangesRelay, true);
  assert.equal(host.state().activeThread, id);
  assert.equal(host.state().items.length, 2);
  assert.equal((await send(id, b, { text: 'message-one', requestId: 'once' })).duplicate, true);
  await assert.rejects(send(id, b), /会话上下文/);
  await assert.rejects(send(id, b, { shareHistoryWith: a.relayId }), /会话上下文/);
  await assert.rejects(host.invoke('compactThread', { threadId: id, requestId: 'compact-refused' }), /会话上下文/);
  assert.equal(host.conversationEngines.get(id), first);
  const second = await send(id, b, { shareHistoryWith: b.relayId, text: 'message-two' });
  assert.equal(second.relayId, b.relayId);
  assert.equal(first.rpc.closed, true);
  assert.equal(host.conversationEngines.get(id).baseUrl, other);
  await send(id, b, { text: 'same relay' });
  assert.equal(host.state().modelSelection.historyChangesRelay, false);
  await set(null, id);
  await assert.rejects(send(id, a), /会话上下文/);
  await send(id, a, { shareHistoryWith: a.relayId, text: 'back' });
  assert.equal(host.state().profileId, profileId);
  assert.equal(host.state().activeThread, id);
  assert.equal(host.state().items.filter(item => item.role === 'user').length, 4);
  assert.equal(host.store.selected.threads.length, 1);
  assert.equal(host.conversationEngines.get(id).baseUrl, home);
  assert.equal(Object.keys(host.store.selected.submissions).length, 4);
});

test('a running turn stays on A while B works in parallel, targeted stop and the next choice remain independent', async t => {
  const { host, set, send } = await setup(t);
  await host.invoke('connect');
  await set(a);
  const { activeThread: one } = await host.invoke('newThread');
  await send(one, a, { text: 'wait-for-stop' });
  const first = host.conversationEngines.get(one);
  await set(b);
  assert.deepEqual(host.state().modelSelection.runningChoice, a);
  assert.deepEqual(host.state().modelSelection.choice, b);
  const { activeThread: two } = await host.invoke('newThread');
  await send(two, b, { text: 'wait-for-stop' });
  assert.equal(host.runningTurns.size, 2);
  assert.equal(host.conversationEngines.get(two).baseUrl, other);
  assert.equal(first.rpc.closed, false);
  await host.invoke('interrupt', { threadId: two, expectedTurnId: host.runningTurns.get(two) });
  await waitFor(() => !host.runningTurns.has(two));
  assert.equal(host.runningTurns.has(one), true);
  await host.invoke('resumeThread', { threadId: one });
  await host.invoke('interrupt', { threadId: one, expectedTurnId: host.runningTurns.get(one) });
  await waitFor(() => host.runningTurns.size === 0);
  assert.equal(first.rpc.closed, false);
  assert.equal(host.state().modelSelection.historyChangesRelay, true);
});

test('no implicit opt-in for a desktop without the new picker', async t => {
  const { host, settings } = await testHost(t);
  const { profileId } = await host.invoke('configure', settings);
  await assert.rejects(host.invoke('modelChoices', { profileId }), /尚未开启/);
  await assert.rejects(host.invoke('setModelChoice', { profileId, scope: 'default', choice: a }), /尚未开启/);
  assert.equal('modelSelection' in host.state(), false);
});

test('same request number on two active relay engines cannot replace the other conversation’s question', async t => {
  const { host, send } = await setup(t);
  await host.invoke('connect');
  const pending = [];
  for (const choice of [a, b]) {
    const { activeThread: threadId } = await host.invoke('newThread', { modelChoice: choice });
    await send(threadId, choice, { text: 'wait-for-stop' });
    const engine = host.conversationEngines.get(threadId);
    const sent = [];
    engine.rpc.respond = (id, result) => sent.push({ id, result });
    engine.rpc.emit('serverRequest', { id: 7, method: 'item/tool/requestUserInput', params: {
      threadId, turnId: host.runningTurns.get(threadId), itemId: 'local-choice',
      questions: [{ id: 'theme', header: '配色', question: '更喜欢哪种配色？', isOther: true, isSecret: false,
        options: [{ label: '青色', description: '浅色' }, { label: '紫色', description: '深色' }] }],
    } });
    pending.push({ threadId, sent, token: host.state().userQuestions[0].token });
  }
  assert.equal(host.state().questionThreads.length, 2);
  for (const [n, item] of pending.entries()) {
    await host.invoke('resumeThread', { threadId: item.threadId });
    await host.invoke('answerQuestions', { threadId: item.threadId, token: item.token, answers: [{ id: 'theme', selected: [n] }] });
    assert.deepEqual(item.sent, [{ id: 7, result: { answers: { theme: { answers: [n ? '紫色' : '青色'] } } } }]);
    assert.equal(host.state().questionThreads.length, 1 - n);
  }
});

test('per-relay reasoning options, hidden history and auxiliary requests respect the selected destination', async t => {
  const { host, profileId, list, set, send } = await setup(t);
  t.mock.method(globalThis, 'fetch', async url => Response.json({
    data: [{ id: 'shared', supported_reasoning_efforts: [url === other + '/models' ? 'high' : 'low'] }],
  }));
  for (const choice of [a, b]) await list({ relayId: choice.relayId, refresh: true });
  const title = t.mock.method(host, 'scheduleAutoTitle', () => {});
  const memory = t.mock.method(host, 'enqueueAutoMemory', () => {});
  await host.invoke('connect');
  const { activeThread: threadId } = await host.invoke('newThread', { modelChoice: b });
  const preference = reasoningEffort => host.invoke('modelPreferences', { profileId, threadId, scope: 'conversation', model: b.model, reasoningEffort });
  await assert.rejects(preference('low'), /档位/);
  await preference('high');
  await send(threadId, b, { text: 'long enough for a local provisional title', requestId: '90' });
  assert.equal(title.mock.callCount(), 0);
  assert.equal(memory.mock.callCount(), 0);
  await set(a, threadId);
  await send(threadId, a, { text: 'go back', requestId: '1', shareHistoryWith: a.relayId });
  assert.equal(host.state().modelSelection.historyChangesRelay, false);
  await set(b, threadId);
  assert.equal(host.state().modelSelection.historyChangesRelay, true);
  const record = host.store.selected;
  // Simulate an imported session whose earlier messages exist only in the engine.
  delete host.store.thread(record, threadId).contextRelayId;
  record.submissions = {};
  host.items.delete(threadId);
  await assert.rejects(send(threadId, b, { text: 'history must be checked after resume' }), /会话上下文/);
  assert.equal(Object.keys(record.submissions).length, 0);
});

test('a source change keeps a draft on the original profile and project and preserves a pinned choice on fork', async t => {
  const { host, profileId, set, send } = await setup(t);
  await host.invoke('connect');
  const { activeThread: threadId, currentProject } = await host.invoke('newThread', { modelChoice: b });
  await send(threadId, b);
  const draft = { kind: 'chat', profileId, threadId, text: '尚未发送的内容', attachments: [] };
  await host.invoke('draftSave', draft);
  await set(a);
  await set(a, threadId);
  assert.equal(host.state().currentProject.id, currentProject.id);
  assert.ok(host.drafts.list().some(item => item.threadId === threadId && item.profileId === profileId && item.text === draft.text));
  await set(b, threadId);
  const fork = await host.invoke('threadFork', { threadId });
  assert.notEqual(fork.activeThread, threadId);
  assert.deepEqual(fork.modelSelection.choice, b);
  assert.equal(fork.modelSelection.pinned, true);
  assert.equal(fork.modelSelection.historyChangesRelay, false);
});

test('uncertain send failure retires only the failing relay engine, blocks late events and reuse, and preserves parallel A and primary', async t => {
  const { host, send } = await setup(t);
  await host.invoke('connect');
  const primaryRpc = host.rpc;
  const { activeThread: one } = await host.invoke('newThread', { modelChoice: a });
  await send(one, a, { text: 'wait-for-stop' });
  const engineA = host.conversationEngines.get(one);
  const { activeThread: two } = await host.invoke('newThread', { modelChoice: b });
  const engineB = host.conversationEngines.get(two);
  engineB.rpc.startTurn = async () => ({ turn: {} });

  await assert.rejects(
    host.invoke('send', { threadId: two, requestId: 'uncertain-b', text: 'local test', modelChoice: b }),
    /任务 ID/,
  );
  assert.equal(engineB.rpc.closed, true);
  assert.equal(host.conversationEngines.get(two), undefined);
  assert.equal(host.conversationEngines.owns(engineB.rpc), false);
  assert.equal(host.runningTurns.has(two), false);
  assert.equal(host.store.selected.submissions['uncertain-b'].status, 'uncertain');
  assert.equal(host.store.selected.submissions['uncertain-b'].reviewRequired, true);
  assert.equal(host.phase, 'ready');
  assert.equal(host.rpc, primaryRpc);
  assert.equal(primaryRpc.closed, false);
  assert.equal(host.runningTurns.has(one), true);
  assert.equal(host.conversationEngines.get(one), engineA);
  assert.equal(engineA.rpc.closed, false);

  engineB.rpc.emit('notification', {
    method: 'turn/started',
    params: { threadId: two, turn: { id: 'late-turn-b', status: 'inProgress' } },
  });
  engineB.rpc.emit('serverRequest', {
    id: 99, method: 'item/commandExecution/requestApproval',
    params: { threadId: two, turnId: 'late-turn-b', itemId: 'late-item', command: 'echo stale' },
  });
  assert.equal(host.runningTurns.has(two), false);
  assert.equal(host.approvals.size, 0);

  await host.invoke('resumeThread', { threadId: two });
  const freshB = host.conversationEngines.get(two);
  assert.ok(freshB);
  assert.notEqual(freshB.rpc, engineB.rpc);
  assert.equal(await host.conversationEngines.release(two, engineB.rpc), false);
  assert.equal(host.conversationEngines.get(two), freshB);
  assert.equal(freshB.rpc.closed, false);
  await send(two, b, { text: 'after-recovery' });
  assert.equal(host.runningTurns.has(one), true);

  await host.invoke('resumeThread', { threadId: one });
  await host.invoke('interrupt', { threadId: one, expectedTurnId: host.runningTurns.get(one) });
  await waitFor(() => host.runningTurns.size === 0);

  // Single-session uncertain failure on a dedicated engine also retires only that engine, not the shared primary.
  await host.invoke('resumeThread', { threadId: two });
  const soloB = host.conversationEngines.get(two);
  soloB.rpc.startTurn = async () => ({ turn: {} });
  await assert.rejects(
    host.invoke('send', { threadId: two, requestId: 'uncertain-solo-b', text: 'solo fail', modelChoice: b }),
    /任务 ID/,
  );
  assert.equal(soloB.rpc.closed, true);
  assert.equal(host.conversationEngines.get(two), undefined);
  assert.equal(host.runningTurns.has(two), false);
  assert.equal(host.store.selected.submissions['uncertain-solo-b'].status, 'uncertain');
  assert.equal(host.phase, 'ready');
  assert.equal(host.rpc, primaryRpc);
  assert.equal(primaryRpc.closed, false);
});

test('uncertain compactThread failure retires only the failing relay engine without stalling B or disrupting A', async t => {
  const { host, send } = await setup(t);
  await host.invoke('connect');
  const primaryRpc = host.rpc;
  const { activeThread: one } = await host.invoke('newThread', { modelChoice: a });
  await send(one, a, { text: 'wait-for-stop' });
  const engineA = host.conversationEngines.get(one);
  const { activeThread: two } = await host.invoke('newThread', { modelChoice: b });
  await send(two, b, { text: 'seed-history' });
  const engineB = host.conversationEngines.get(two);
  engineB.rpc.compactThread = async () => { throw new Error('relay compact timeout'); };

  const receipt = await host.invoke('compactThread', { threadId: two, requestId: 'compact-uncertain-b' });
  assert.equal(receipt.status, 'uncertain');
  assert.equal(host.store.selected.submissions['compact-uncertain-b'].status, 'uncertain');
  assert.equal(host.store.selected.submissions['compact-uncertain-b'].reviewRequired, true);
  assert.equal(host.state().harness.compaction.status, 'uncertain');
  assert.equal(engineB.rpc.closed, true);
  assert.equal(host.conversationEngines.get(two), undefined);
  assert.equal(host.conversationEngines.owns(engineB.rpc), false);
  assert.equal(host.runningTurns.has(two), false);
  assert.equal(host.phase, 'ready');
  assert.equal(host.rpc, primaryRpc);
  assert.equal(host.runningTurns.has(one), true);
  assert.equal(engineA.rpc.closed, false);

  engineB.rpc.emit('notification', {
    method: 'turn/started',
    params: { threadId: two, turn: { id: 'late-compact-turn', status: 'inProgress' } },
  });
  assert.equal(host.runningTurns.has(two), false);

  await host.invoke('resumeThread', { threadId: two });
  assert.notEqual(host.conversationEngines.get(two)?.rpc, engineB.rpc);

  await host.invoke('resumeThread', { threadId: one });
  await host.invoke('interrupt', { threadId: one, expectedTurnId: host.runningTurns.get(one) });
  await waitFor(() => host.runningTurns.size === 0);
});
