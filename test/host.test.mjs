import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import { testHost, testDirectory, waitFor } from './helpers.mjs';

async function connected(t) {
  const data = await testHost(t);
  await data.host.invoke('configure', data.settings); await data.host.invoke('connect'); await data.host.invoke('newThread');
  return data;
}

test('initialize, stream UTF-8 text, hydrate a thread and deduplicate a submission', async t => {
  const { host, settings, root } = await connected(t);
  const id = host.state().activeThread;
  const input = { threadId: id, text: 'fixture test', requestId: randomUUID() };
  const [first, duplicate] = await Promise.all([host.invoke('send', input), host.invoke('send', input)]);
  assert.equal(first.turnId, duplicate.turnId); assert.equal(duplicate.duplicate, true);
  await waitFor(() => !host.state().activeTurn);
  const messages = host.state().items;
  assert.equal(messages.filter(item => item.role === 'user').length, 1);
  assert.equal(messages.find(item => item.role === 'assistant').text, '夹具中文答复 1');
  await host.invoke('resumeThread', { threadId: id });
  assert.equal(host.state().items.length, 2);
  await assert.rejects(host.invoke('send', { ...input, text: 'different text' }), /同一请求/);
  assert.ok(!JSON.stringify(host.state()).includes(settings.apiKey));
  assert.ok(!(await fs.readFile(path.join(root, 'profiles.json'), 'utf8')).includes(settings.apiKey));
});

test('hold tool approvals until an explicit decision and reject replayed approvals', async t => {
  const { host } = await connected(t);
  await host.invoke('send', { threadId: host.state().activeThread, text: 'approval', requestId: randomUUID() });
  await waitFor(() => host.state().approvals.length === 1);
  assert.ok(host.state().activeTurn);
  const { token } = host.state().approvals[0];
  await host.invoke('approve', { token, decision: 'decline' });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(host.state().items.at(-1).text, '夹具：本次审批已拒绝');
  await assert.rejects(host.invoke('approve', { token, decision: 'accept' }), /失效/);
});

test('unsupported server requests cannot trigger account login', async t => {
  const { host } = await connected(t);
  await host.invoke('send', { threadId: host.state().activeThread, text: 'unsupported-request', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.equal(host.state().approvals.length, 0);
  assert.equal(host.state().items.at(-1).text, '夹具：本次审批已拒绝');
  await assert.rejects(host.invoke('account/login/start'), /不支持/);
  await assert.rejects(host.rpc.request('account/login/start', {}), /不允许/);
});

test('interrupt the active turn, forbid changing route mid-connection and guard thread ownership', async t => {
  const { host, settings } = await connected(t);
  await assert.rejects(host.invoke('configure', { ...settings, baseUrl: 'https://other.example/v1' }), /先断开/);
  await assert.rejects(host.invoke('resumeThread', { threadId: 'foreign-thread' }), /不属于/);
  await host.invoke('send', { threadId: host.state().activeThread, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => Boolean(host.state().activeTurn));
  await host.invoke('interrupt'); await waitFor(() => !host.state().activeTurn);
  await host.invoke('disconnect');
  await host.invoke('configure', { ...settings, model: 'other-model', apiKey: '' });
  assert.equal(host.state().hasKey, true); // Same exact endpoint reuses the active relay key.
  assert.equal(host.state().threads.length, 0);
  await host.invoke('configure', { ...settings, baseUrl: 'https://other.example/v1', apiKey: '' });
  await assert.rejects(host.invoke('connect'), /填写密钥/);
});

test('process exit rejects pending work and records uncertain submissions without automatic retry', async t => {
  const { host } = await connected(t);
  const input = { threadId: host.state().activeThread, text: 'exit-during-turn', requestId: randomUUID() };
  await assert.rejects(host.invoke('send', input), /出现错误/);
  assert.equal(host.state().phase, 'disconnected'); assert.equal(host.state().activeTurn, null);
  const recorded = host.store.selected.submissions[input.requestId];
  assert.equal(recorded.status, 'uncertain');
});

test('production host fails visibly when the dedicated engine is absent', async t => {
  const root = await testDirectory(t);
  const host = await new AgentHost({ runtimeRoot: root, enginePath: path.join(root, 'missing-bai-agent.exe') }).init();
  t.after(() => host.close());
  await host.invoke('configure', { baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: path.join(root, 'workspace'), apiKey: 'fake-only' });
  await assert.rejects(host.invoke('connect'), /尚未构建/);
  assert.equal(host.state().phase, 'disconnected'); assert.equal(host.state().engineAvailable, false);
  assert.match(host.state().lastError, /尚未构建/);
});

test('structured command, file and plan notifications survive host publication and history recovery', async t => {
  const { host } = await connected(t);
  const record = host.store.selected, threadId = host.state().activeThread;
  const notify = (method, params) => host.notification(record, { method, params: { threadId, turnId: 'structured-turn', ...params } });
  notify('item/commandExecution/outputDelta', { itemId: 'command', delta: '中文检查结果' });
  const cmd = { id: 'command', type: 'commandExecution', command: 'node check.mjs', cwd: record.settings.workspacePath, processId: 'process-2', status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null };
  notify('item/started', { item: cmd });
  const changes = [{ path: '中文.txt', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-旧\n+新' }];
  notify('item/fileChange/patchUpdated', { itemId: 'file', changes });
  notify('turn/plan/updated', { explanation: '检查并更新', plan: [{ step: '运行检查', status: 'inProgress' }] });
  notify('turn/diff/updated', { diff: 'diff --git a/中文.txt b/中文.txt' });
  const done = { ...cmd, status: 'completed', exitCode: 0, durationMs: 57 };
  notify('turn/completed', { turn: { id: 'structured-turn', status: 'completed', items: [done, { id: 'file', type: 'fileChange', changes, status: 'completed' }] } });
  notify('item/commandExecution/outputDelta', { itemId: 'command', delta: '迟到输出' });
  const state = host.state();
  assert.equal(state.items.find(i => i.id === 'command').output, '中文检查结果');
  assert.equal(state.items.find(i => i.id === 'command').durationMs, 57);
  assert.equal(state.items.find(i => i.id === 'command').processId, 'process-2');
  assert.deepEqual(state.items.find(i => i.id === 'file').changes, changes);
  assert.equal(state.items.find(i => i.type === 'turnPlan').status, 'completed');
  assert.equal(state.items.find(i => i.type === 'turnDiff').output, 'diff --git a/中文.txt b/中文.txt');
  assert.equal(Object.getOwnPropertySymbols(state.items[0]).length, 0);
  state.items.find(i => i.id === 'file').changes[0].diff = 'consumer mutation';
  assert.equal(host.state().items.find(i => i.id === 'file').changes[0].diff, changes[0].diff);
  host.hydrate({ id: threadId, turns: [{ id: 'structured-turn', status: 'completed', items: [done, { id: 'file', type: 'fileChange', changes, status: 'completed' }] }] });
  assert.equal(host.state().items.find(i => i.id === 'command').output, '中文检查结果');
  assert.equal(host.state().items.find(i => i.type === 'turnPlan').plan[0].step, '运行检查');
  assert.deepEqual(host.state().items.find(i => i.id === 'file').changes, changes);
});

test('file approval publishes correlation and grant root without inventing a patch or accepting automatically', async t => {
  const { host } = await connected(t);
  const record = host.store.selected, threadId = host.state().activeThread;
  const responses = [];
  const originalRespond = host.rpc.respond.bind(host.rpc);
  host.rpc.respond = (id, result) => { responses.push({ id, result }); };
  host.serverRequest(record, { id: 1001, method: 'item/fileChange/requestApproval', params: { threadId, turnId: 'turn-file', itemId: 'file-approval', grantRoot: 'C:\\项目\\输出', reason: '需要写入目录' } });
  const approval = host.state().approvals[0];
  assert.equal(approval.turnId, 'turn-file');
  assert.equal(approval.itemId, 'file-approval');
  assert.equal(approval.grantRoot, 'C:\\项目\\输出');
  assert.equal(approval.reason, '需要写入目录');
  assert.ok(!Object.hasOwn(approval, 'changes'));
  assert.equal(responses.length, 0);
  await host.invoke('approve', { token: approval.token, decision: 'decline' });
  assert.deepEqual(responses, [{ id: 1001, result: { decision: 'decline' } }]);
  host.rpc.respond = originalRespond;
});

test('a delayed resume response cannot reopen a completed turn or let its delayed events clear another task', async t => {
  const { host } = await connected(t);
  const record = host.store.selected, threadId = host.state().activeThread;
  const originalRequest = host.rpc.request.bind(host.rpc);
  let resumeResponse, resumeRequested;
  const requested = new Promise(resolve => { resumeRequested = resolve; });
  host.rpc.request = (method, params) => {
    if (method !== 'thread/resume') return originalRequest(method, params);
    resumeRequested();
    return new Promise(resolve => { resumeResponse = resolve; });
  };
  const pending = host.invoke('resumeThread', { threadId });
  await requested;
  host.notification(record, { method: 'turn/completed', params: { threadId, turn: { id: 'old-turn', status: 'completed', items: [] } } });
  resumeResponse({ thread: { id: threadId, modelProvider: 'bai_relay', turns: [{ id: 'old-turn', status: 'inProgress', items: [] }] } });
  await pending;
  assert.equal(host.state().activeTurn, null);
  host.activeTurn = 'new-turn';
  host.notification(record, { method: 'turn/started', params: { threadId, turn: { id: 'old-turn', status: 'inProgress' } } });
  host.notification(record, { method: 'turn/completed', params: { threadId, turn: { id: 'old-turn', status: 'completed', items: [] } } });
  host.notification(record, { method: 'item/agentMessage/delta', params: { threadId, turnId: 'old-turn', itemId: 'late-message', delta: 'late' } });
  assert.equal(host.state().activeTurn, 'new-turn');
  assert.ok(!host.state().items.some(item => item.id === 'late-message'));
  host.activeTurn = null;
  host.rpc.request = originalRequest;
});
