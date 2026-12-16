import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { AgentHost } from '../src/agent-host.mjs';
import { testDirectory, waitFor } from './helpers.mjs';

// In-memory protocol transport: no engine binary, network, model or credentials.
function transport(history, { announceTurn = true, holdInitialize = false } = {}) {
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.requests = []; child.responses = [];
  const output = message => child.stdout.write(JSON.stringify(message) + '\n');
  child.reply = (request, result) => output({ id: request.id, result });
  child.notice = (method, params) => output({ method, params });
  child.approval = (id, turnId = 'control-turn') => output({ id, method: 'item/commandExecution/requestApproval', params: { threadId: 'control-thread', turnId, command: 'fixture only' } });
  child.releaseStart = () => child.reply(child.startRequest, { turn: { id: 'control-turn', status: 'inProgress', items: [] } });
  child.kill = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    for (const turn of history.turns) if (turn.status === 'inProgress') turn.status = 'interrupted';
    queueMicrotask(() => child.emit('exit', 0, null));
  };
  child.stdin = new Writable({
    write(chunk, encoding, callback) {
      for (const line of chunk.toString().trim().split('\n')) {
        const request = JSON.parse(line);
        if (!request.method) { child.responses.push(request); continue; }
        child.requests.push(request);
        switch (request.method) {
          case 'initialize': if (!holdInitialize) child.reply(request, {}); break;
          case 'initialized': break;
          case 'skills/list': child.reply(request, { data: [] }); break;
          case 'mcpServerStatus/list': child.reply(request, { data: [], nextCursor: null }); break;
          case 'thread/start': case 'thread/resume': child.reply(request, { thread: structuredClone(history) }); break;
          case 'turn/start': {
            child.startRequest = request;
            const turn = { id: 'control-turn', status: 'inProgress', items: [{ type: 'userMessage', id: 'control-user', clientId: request.params.clientUserMessageId, content: request.params.input }] };
            history.turns.push(turn);
            if (announceTurn) child.notice('turn/started', { threadId: history.id, turn });
            break;
          }
          case 'turn/interrupt': {
            const turn = history.turns.find(turn => turn.id === request.params.turnId);
            assert.ok(turn, 'interrupt must refer to a turn owned by this transport');
            turn.status = 'interrupted';
            child.reply(request, {});
            child.notice('turn/completed', { threadId: history.id, turn });
            break;
          }
          default: throw new Error(`Unexpected fixture method: ${request.method}`);
        }
      }
      callback();
    },
    final(callback) { child.kill(); callback(); },
  });
  return child;
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Control waited for the withheld submission response')), 1000); })]);
  } finally { clearTimeout(timer); }
}

async function setup(t, options = {}) {
  const root = await testDirectory(t);
  const history = { id: 'control-thread', modelProvider: 'bai_relay', turns: [] };
  const children = [];
  const host = await new AgentHost({ runtimeRoot: root, engineVerifier: async () => {}, transportFactory: async () => {
    const child = transport(history, options); children.push(child); return child;
  } }).init();
  t.after(() => host.close());
  const settings = { baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: path.join(root, 'workspace'), apiKey: 'fake-control-key-only' };
  await host.invoke('configure', settings);
  await host.invoke('connect'); await host.invoke('newThread');
  const input = { threadId: history.id, requestId: 'control-request', text: 'local protocol fixture only' };
  return { host, root, history, children, input, settings };
}

test('interrupt bypasses a withheld turn/start response, preserves terminal state and submission deduplication', async t => {
  const { host, children, input } = await setup(t);
  const child = children[0];
  const send = host.invoke('send', input);
  const duplicate = host.invoke('send', input);
  await waitFor(() => child.startRequest);
  child.approval(801);
  const oldToken = host.state().approvals[0].token;
  assert.equal(host.activeTurn, 'control-turn');
  await bounded(host.invoke('interrupt'));
  assert.equal(child.requests.filter(request => request.method === 'turn/interrupt').length, 1);
  assert.deepEqual(child.requests.find(request => request.method === 'turn/interrupt').params, { threadId: input.threadId, turnId: 'control-turn' });
  assert.equal(host.activeTurn, null);
  assert.equal(host.state().approvals.length, 0);
  child.approval(802);
  assert.ok(child.responses.find(response => response.id === 802 && response.error));
  child.releaseStart();
  assert.equal((await send).status, 'interrupted');
  assert.equal((await duplicate).duplicate, true);
  assert.equal(child.requests.filter(request => request.method === 'turn/start').length, 1);
  await assert.rejects(host.invoke('approve', { token: oldToken, decision: 'accept' }), /失效/);
});

test('stop before turn/started retires the transport and requires explicit review without resubmission', async t => {
  const { host, children, root, input } = await setup(t, { announceTurn: false });
  const child = children[0];
  const send = host.invoke('send', input);
  const rejected = assert.rejects(send, /出现错误/);
  await waitFor(() => child.startRequest);
  assert.equal(host.activeTurn, 'starting');
  await bounded(host.invoke('interrupt'));
  await rejected;
  assert.equal(child.exitCode, 0);
  assert.ok(!child.requests.some(request => request.method === 'turn/interrupt'));
  const persisted = JSON.parse(await fs.readFile(path.join(root, 'profiles.json'), 'utf8'));
  assert.equal(persisted.profiles[persisted.selected].submissions[input.requestId].status, 'uncertain');
  assert.equal(host.phase, 'disconnected');
  child.notice('turn/started', { threadId: input.threadId, turn: { id: 'late-turn', status: 'inProgress' } });
  child.releaseStart();
  assert.equal(host.activeTurn, null);
  await host.invoke('connect'); await host.invoke('resumeThread', { threadId: input.threadId });
  assert.equal(host.state().pendingSubmissions[0].foundInHistory, true);
  await assert.rejects(host.invoke('send', { ...input, requestId: 'new-id' }), /同一条消息/);
  await host.invoke('reviewSubmission', { threadId: input.threadId, requestId: input.requestId });
  assert.equal((await host.invoke('send', input)).duplicate, true);
  assert.equal(children[1].requests.filter(request => request.method === 'turn/start').length, 0);
});

test('disconnect bypasses submission wait and invalidates queued sends, connects, notifications and approvals', async t => {
  const { host, children, input } = await setup(t);
  const oldRpc = host.rpc, oldEpoch = host.connectionEpoch, record = host.store.selected;
  const send = host.invoke('send', input);
  const rejected = assert.rejects(send, /出现错误/);
  await waitFor(() => children[0].startRequest);
  const queuedSend = assert.rejects(host.invoke('send', { ...input, requestId: 'stale-send' }), /连接已经改变/);
  const queuedConnect = assert.rejects(host.invoke('connect'), /连接已经改变/);
  await bounded(host.invoke('disconnect'));
  await Promise.all([rejected, queuedSend, queuedConnect]);
  await host.invoke('connect'); await host.invoke('resumeThread', { threadId: input.threadId });
  const currentRpc = host.rpc, sequence = host.sequence;
  oldRpc.emit('notification', { method: 'turn/started', params: { threadId: input.threadId, turn: { id: 'stale-turn', status: 'inProgress' } } });
  oldRpc.emit('notification', { method: 'error', params: { threadId: input.threadId, error: { message: 'stale failure' } } });
  host.serverRequest(record, { id: 888, method: 'item/fileChange/requestApproval', params: { threadId: input.threadId, turnId: 'stale-turn' } }, oldRpc, oldEpoch);
  children[0].releaseStart();
  assert.equal(host.sequence, sequence);
  assert.equal(host.rpc, currentRpc);
  assert.equal(host.activeTurn, null);
  assert.equal(host.state().approvals.length, 0);
  assert.equal(host.lastError, null);
  assert.ok(!children[1].responses.some(response => response.id === 888));
  assert.equal(children.length, 2);
});

test('draft flush and close complete while turn/start response is withheld', async t => {
  const { host, children, input } = await setup(t);
  const send = host.invoke('send', input);
  const rejected = assert.rejects(send, /出现错误/);
  await waitFor(() => children[0].startRequest);
  const identity = { kind: 'chat', profileId: host.store.selected.id, threadId: input.threadId };
  await bounded(host.invoke('draftSave', { ...identity, text: '关闭前的中文草稿' }));
  assert.equal((await bounded(host.invoke('draftList')))[0].text, '关闭前的中文草稿');
  await bounded(host.invoke('draftDelete', identity));
  assert.equal((await bounded(host.invoke('draftList'))).length, 0);
  const lastDraft = host.invoke('draftSave', { ...identity, text: 'pending local save' });
  await bounded(host.close());
  await Promise.all([lastDraft, rejected]);
  assert.equal(host.drafts.list()[0].text, 'pending local save');
  assert.equal(children[0].exitCode, 0);
  assert.equal(host.workspace.closed, true);
  assert.equal(host.rpc, null);
  await assert.rejects(host.invoke('connect'), /已经关闭/);
});

test('forgetting credentials bypasses submission wait without letting a queued draft save the forgotten key', async t => {
  const { host, children, input, settings } = await setup(t);
  const send = host.invoke('send', input);
  const rejected = assert.rejects(send, /出现错误/);
  await waitFor(() => children[0].startRequest);
  const draft = host.invoke('draftSave', { kind: 'chat', profileId: host.store.selected.id, threadId: input.threadId, text: settings.apiKey });
  const refused = assert.rejects(draft, /密钥/);
  await bounded(host.invoke('forgetKey'));
  await Promise.all([rejected, refused]);
  assert.equal(host.state().hasKey, false);
  assert.equal(host.apiKey, '');
  assert.equal(host.drafts.list().length, 0);
  await assert.rejects(host.invoke('connect'), /填写密钥/);
});

test('a start response for a different turn is left uncertain and cannot replace the observed turn', async t => {
  const { host, children, input } = await setup(t);
  const child = children[0];
  const send = host.invoke('send', input);
  const rejected = assert.rejects(send, /回执与运行回合不一致/);
  await waitFor(() => child.startRequest);
  child.reply(child.startRequest, { turn: { id: 'foreign-turn', status: 'inProgress' } });
  await rejected;
  assert.equal(host.phase, 'disconnected');
  assert.equal(host.activeTurn, null);
  assert.equal(host.store.selected.submissions[input.requestId].status, 'uncertain');
  assert.match(host.lastError, /回执与运行回合不一致/);
});

test('a late submission response or failure cannot disconnect or reopen a replacement connection', async t => {
  for (const fail of [false, true]) {
    const { host, children, input } = await setup(t);
    const oldRpc = host.rpc;
    const original = oldRpc.request.bind(oldRpc);
    let release;
    oldRpc.request = (method, params) => method === 'turn/start' ? new Promise((resolve, reject) => { release = () => fail ? reject(new Error('late failure')) : resolve({ turn: { id: 'stale-turn', status: 'inProgress' } }); }) : original(method, params);
    const send = host.invoke('send', input);
    const rejected = assert.rejects(send, /出现错误/);
    await waitFor(() => release);
    await bounded(host.invoke('disconnect'));
    // Deliberately overlap the retired call to exercise the ownership guards,
    // independent of AppServerRpc's usual immediate rejection on stop.
    await host.connect();
    const replacement = host.rpc;
    host.activeTurn = 'replacement-turn';
    release(); await rejected;
    assert.equal(host.rpc, replacement);
    assert.equal(host.phase, 'ready');
    assert.equal(host.activeTurn, 'replacement-turn');
    assert.equal(host.lastError, null);
    assert.equal(host.store.selected.submissions[input.requestId].status, 'uncertain');
    assert.equal(children[1].exitCode, null);
    await host.close();
  }
});

test('late initialize and transport creation cannot revive a disconnected or replacement connection', async t => {
  const { host, history, children } = await setup(t);
  await host.invoke('disconnect');
  const delayed = transport(history, { holdInitialize: true });
  host.transportFactory = async () => delayed;
  const connecting = host.invoke('connect');
  const rejected = assert.rejects(connecting, /断开|连接已经改变/);
  await waitFor(() => delayed.requests.some(request => request.method === 'initialize'));
  await bounded(host.invoke('disconnect'));
  await rejected;
  let deliverChild;
  host.transportFactory = () => new Promise(resolve => { deliverChild = resolve; });
  const creation = host.invoke('connect');
  const creationRejected = assert.rejects(creation, /连接已经改变/);
  await waitFor(() => deliverChild);
  await bounded(host.invoke('disconnect'));
  host.transportFactory = async () => { const child = transport(history); children.push(child); return child; };
  await host.connect();
  const replacement = host.rpc;
  const lateChild = transport(history);
  deliverChild(lateChild);
  await creationRejected;
  delayed.reply(delayed.requests.find(request => request.method === 'initialize'), {});
  assert.equal(host.rpc, replacement);
  assert.equal(host.phase, 'ready');
  assert.equal(host.lastError, null);
  assert.equal(lateChild.exitCode, 0);
  assert.equal(lateChild.requests.length, 0);
});
