import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readQuestions, encodeAnswers } from '../src/user-questions.mjs';
import { USER_INPUT_METHOD } from '../src/host/user-questions.mjs';
import { testHost, waitFor } from './helpers.mjs';

const ask = (id = 'order', extra = {}) => ({
  id, header: '命名', question: '文件名先写什么？', isOther: true, isSecret: false,
  options: [{ label: '日期', description: '按日期查找' }, { label: '项目', description: '按项目查找' }],
  ...extra,
});
const order = readQuestions('codex', [ask()]);
const send = (...answers) => encodeAnswers('codex', order, answers);
const response = (...answers) => ({ answers: { order: { answers } } });

test('a recommendation changes only the displayed title, never the submitted label or the default answer', () => {
  for (const option of [
    { label: '项目 (Recommended)' }, { label: '项目（推荐）' },
    { label: '项目 （RECOMMENDED） (推荐)  ' }, { label: '项目', recommended: true },
  ]) {
    const questions = readQuestions('codex', [ask('order', { options: [
      { label: '日期（按月）', description: '适合按月查找，推荐' }, option,
    ] })]);
    const [first, second] = questions[0].options;
    assert.equal(first.recommended, undefined);
    assert.equal(first.displayLabel, undefined);
    assert.equal(second.recommended, true);
    assert.equal(second.displayLabel, '项目');
    assert.throws(() => encodeAnswers('codex', questions, [{ id: 'order' }]), /请回答/);
    assert.deepEqual(encodeAnswers('codex', questions, [{ id: 'order', selected: [0] }]), response(first.label));
    assert.deepEqual(encodeAnswers('codex', questions, [{ id: 'order', selected: [1] }]), response(option.label));
  }
  assert.throws(() => readQuestions('codex', [ask('order', { options: [
    { label: '项目' }, { label: '项目 (Recommended)' },
  ] })]), /可见选项重名/);
});

test('Codex preserves the selected label and optional note, or just the user-provided alternative', () => {
  assert.deepEqual(send({ id: 'order', selected: [1] }), response('项目'));
  assert.deepEqual(send({ id: 'order', selected: [0], note: '不带年份\n月份两位' }),
    response('日期', 'user_note: 不带年份\n月份两位'));
  assert.deepEqual(send({ id: 'order', other: '先解释一下' }), response('None of the above', 'user_note: 先解释一下'));
  const free = readQuestions('codex', [ask('order', { isOther: false, options: null })]);
  assert.deepEqual(encodeAnswers('codex', free, [{ id: 'order', other: '自填' }]), response('user_note: 自填'));
  const fixed = readQuestions('codex', [ask('order', { isOther: false })]);
  assert.throws(() => encodeAnswers('codex', fixed, [{ id: 'order', other: '自填' }]));
});

test('IDs bind each answer even when submitted out of order, including object-property names', () => {
  const ids = ['order', 'constructor', '__proto__'];
  const prompts = readQuestions('codex', ids.map(id => ask(id)));
  const answers = ids.map((id, i) => ({ id, selected: [i % 2], note: String(i) }));
  const result = encodeAnswers('codex', prompts, [...answers].reverse());
  assert.deepEqual(Object.keys(result.answers), ids);
  for (const [i, id] of ids.entries()) {
    assert.deepEqual(result.answers[id].answers, [i % 2 ? '项目' : '日期', 'user_note: ' + i]);
  }
  assert.throws(() => encodeAnswers('codex', prompts, answers.slice(1)));
  assert.throws(() => encodeAnswers('codex', prompts, [answers[0], answers[0], answers[1]]));
});

test('no guessed recommendation, blank answer, mixed alternative, forged label or unsupported input', () => {
  for (const invalid of [
    { selected: [] }, { other: '  ' }, { note: '只写了备注' }, { selected: [1], other: '改名' },
    { selected: [0, 1] }, { selected: [1, 1] }, { selected: [-1] }, { selected: [2] },
    { selected: ['1'] }, { selected: [1.5] }, { selected: [1], decision: 'accept' },
    { selected: [1], label: '新选项' }, { other: 'a'.repeat(8193) }, { selected: [{}] },
    { other: 'a', note: 'b' }, { selected: [1], note: 42 }, { id: 'missing', selected: [0] },
  ]) assert.throws(() => send({ id: 'order', ...invalid }));
  for (const invalid of [
    [], [ask(), ask()], [ask('')], [ask('x', { isSecret: true })],
    [ask('x', { question: '  ' })], [ask('x', { multiSelect: true })],
    [ask('x', { options: [{ label: '重复' }, { label: '重复 ' }] })],
    [ask('x', { options: [{}] })], [ask('x', { options: [null] })],
  ]) assert.throws(() => readQuestions('codex', invalid));
  assert.throws(() => readQuestions('unknown', [ask()]));
});

test('Claude and Qoder map the full question, preserve previews as text and encode multi-select differently', () => {
  const group = [
    ask('name', { multiSelect: true, options: [
      { label: '月份', preview: '<p>2026-12</p>' }, { label: '项目' },
    ] }),
    ask('format', { question: '文件格式？' }),
  ];
  for (const format of ['claude', 'qoder']) {
    const prompts = readQuestions(format, group);
    assert.equal(prompts[0].options[0].preview, '<p>2026-12</p>');
    assert.equal(prompts[0].allowNote, false);
    const answers = [{ id: 'q1', selected: [1, 0] }, { id: 'q2', other: '保持现状' }];
    assert.deepEqual(encodeAnswers(format, prompts, answers), { answers: {
      '文件名先写什么？': format === 'claude' ? ['项目', '月份'] : '项目, 月份', '文件格式？': '保持现状',
    } });
    assert.throws(() => encodeAnswers(format, prompts, [{ ...answers[0], note: '不要丢失' }, answers[1]]), /自填/);
    assert.throws(() => readQuestions(format, [ask('q1'), ask('q2')]), /重复/);
  }
  const ambiguous = readQuestions('qoder', [ask('q', { multiSelect: true, options: [{ label: 'A, B' }, { label: 'B' }] })]);
  assert.throws(() => encodeAnswers('qoder', ambiguous, [{ id: 'q1', selected: [0, 1] }]), /分隔符/);
});

async function open(t, enabled = true, text = 'wait-for-stop') {
  const { host, settings } = await testHost(t, { enableUserQuestions: enabled });
  await host.invoke('configure', { ...settings, executionMode: 'read-only' });
  await host.invoke('connect');
  const rpc = host.rpc;
  let config;
  const start = rpc.startThread.bind(rpc);
  rpc.startThread = p => { config = p.config; return start(p); };
  await host.invoke('newThread');
  const threadId = host.activeThread;
  await host.invoke('send', { threadId, text, requestId: randomUUID() });
  await waitFor(() => host.activeTurn && host.activeTurn !== 'starting');
  const turnId = host.activeTurn;
  const sent = [], rejected = [];
  rpc.respond = (id, result) => sent.push({ id, result });
  rpc.reject = id => rejected.push(id);
  const request = (id = 0, patch = {}) => rpc.emit('serverRequest', { method: USER_INPUT_METHOD, id,
    params: { threadId, turnId, itemId: 'ask' + id, questions: [ask()], isBlocking: false, ...patch } });
  const resolve = (requestId, id = threadId) => rpc.emit('notification', {
    method: 'serverRequest/resolved', params: { requestId, threadId: id } });
  const pending = () => host.state().userQuestions;
  const answer = (token, patch = {}) => host.invoke('answerQuestions',
    { threadId, token, answers: [{ id: 'order', selected: [1] }], ...patch });
  return { host, settings, rpc, threadId, turnId, sent, rejected, request, answer, pending, config, resolve };
}

test('unmodified clients keep the feature disabled and still reject unsupported requests', async t => {
  const { host, request, config, rejected, answer } = await open(t, false);
  assert.equal(config, undefined);
  request();
  assert.deepEqual(rejected, [0]);
  assert.equal(Object.hasOwn(host.state(), 'userQuestions'), false);
  await assert.rejects(answer('not-a-question'), /尚未启用/);
});

test('pending question survives text and snapshots; no timeout or default can authorize anything', async t => {
  const { host, rpc, config, request, pending, answer, sent, threadId, turnId } = await open(t);
  assert.deepEqual(config, { 'features.default_mode_request_user_input': true });
  request(0, { autoResolutionMs: 1 });
  const [view] = pending();
  assert.equal(view.isBlocking, false);
  assert.deepEqual(host.state().questionThreads, [threadId]);
  assert.deepEqual(host.state().approvals, []);
  view.questions[0].options[1].label = '篡改后的选项';
  request(0);
  rpc.emit('notification', { method: 'item/agentMessage/delta', params: {
    threadId, turnId, itemId: 'update', delta: '原问题还没有回答。',
  } });
  await new Promise(resolve => setTimeout(resolve, 12));
  assert.equal(pending().length, 1);
  assert.equal(pending()[0].questions[0].options[1].label, '项目');
  assert.equal(pending()[0].token, view.token);
  assert.deepEqual(sent, []);
  await assert.rejects(answer(view.token, { answers: [] }), /没有回答/);
  await assert.rejects(answer(view.token, { decision: 'accept' }), /失效/);
  assert.equal(host.state().lastError, null);
  const completed = await Promise.allSettled([answer(view.token), answer(view.token)]);
  assert.deepEqual(completed.map(x => x.status), ['fulfilled', 'rejected']);
  assert.deepEqual(sent, [{ id: 0, result: response('项目') }]);
  request(0);
  assert.deepEqual(pending(), []);
});

test('switching threads hides the prompt without losing it; a delayed click cannot answer the wrong turn', async t => {
  const { host, request, pending, answer, sent, threadId } = await open(t);
  request('zero');
  const [{ token }] = pending();
  await host.invoke('newThread');
  assert.deepEqual(pending(), []);
  assert.deepEqual(host.state().questionThreads, [threadId]);
  await assert.rejects(answer(token), /失效/);
  await host.invoke('resumeThread', { threadId });
  assert.equal(pending()[0].token, token);
  await answer(token);
  assert.equal(sent[0].id, 'zero');
});

test('server resolution is limited to its own thread and request; old cards cannot reappear', async t => {
  const { request, resolve, pending, answer, sent } = await open(t);
  request(0); request(1, { isBlocking: true });
  const [first, second] = pending();
  assert.equal(second.isBlocking, true);
  resolve(0, 'other-thread');
  assert.equal(pending().length, 2);
  resolve(0); request(0);
  assert.deepEqual(pending(), [second]);
  await assert.rejects(answer(first.token), /失效/);
  await answer(second.token);
  assert.equal(sent.length, 1);
});

test('wrong task, malformed inputs, background runs and private fields never open a card', async t => {
  const { host, request, rejected, pending, threadId, answer, settings, sent } = await open(t);
  request(1, { threadId: 'elsewhere' }); request(2, { turnId: 'other-turn' });
  request(3, { questions: [ask('invalid', { isSecret: true })] });
  request(4, { questions: [ask(), ask()] });
  host.backgroundSessions.set(threadId, { permission: 'read-only' });
  try { request(5); } finally { host.backgroundSessions.delete(threadId); }
  assert.deepEqual(rejected, [1, 2, 3, 4, 5]);
  assert.deepEqual(pending(), []);
  request(6); const [{ token }] = pending();
  await assert.rejects(answer(token, { answers: [{ id: 'order', other: settings.apiKey }] }), /私密/);
  assert.equal(sent.length, 0);
  assert.equal(pending().length, 1);
});

test('Codex also uses the question method for app grants and installs, never expose these as preferences', async t => {
  const { host, request, pending, threadId, sent, rejected, answer } = await open(t);
  host.sessionApprovals.add(threadId);
  const closed = { isOther: false, options: [{ label: 'Allow' }, { label: 'Cancel' }] };
  const cases = [
    [ask('mcp_tool_call_approval_1', closed)],
    [ask('skill_mcp_dependency_install', { isOther: false })],
    [ask('new-request', closed)],
    [ask('unclassified', { isOther: undefined })],
    [ask('unclassified', { options: null })],
    [ask('order'), ask('codex-mcp-conversation-grant-example')],
    [ask('mcp_tool_call_approval_2')],
    [ask('skill_mcp_dependency_install')],
  ];
  for (const [id, questions] of cases.entries()) request(id, { questions, isBlocking: true });
  assert.deepEqual(pending(), []);
  assert.deepEqual(host.state().approvals, []);
  assert.deepEqual(rejected, cases.map((_, i) => i));
  assert.deepEqual(sent, []);
  // Plan-mode questions also block. Match the engine's shape, not translated labels or blocking alone.
  request(20, { questions: [ask('order', { question: '请选文件名' })], isBlocking: true });
  await answer(pending()[0].token);
  assert.deepEqual(sent, [{ id: 20, result: response('项目') }]);
});

test('interruption and disconnect invalidate references, no retry after transport uncertainty', async t => {
  const { host, rpc, threadId, turnId, request, answer, pending, sent } = await open(t);
  request(); const [{ token }] = pending();
  rpc.respond = () => { throw new Error('simulated transport failure'); };
  await assert.rejects(answer(token), /尚未确认/);
  await assert.rejects(answer(token), /失效/);
  request(2);
  const [next] = pending();
  await host.invoke('interrupt', { threadId, expectedTurnId: turnId });
  await waitFor(() => !host.activeTurn);
  assert.deepEqual(pending(), []);
  await assert.rejects(answer(next.token), /失效/);
  await host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
  const later = host.activeTurn;
  request(3, { turnId: later }); const [last] = pending();
  await host.invoke('disconnect');
  assert.deepEqual(pending(), []);
  await assert.rejects(answer(last.token), /失效/);
  assert.deepEqual(sent, []);
});

test('a clarification and command approval cannot substitute for one another, even in one turn', async t => {
  const { host, request, answer, sent, pending, threadId } = await open(t, true, 'approval');
  await waitFor(() => host.state().approvals.length === 1);
  const [approval] = host.state().approvals;
  request(9000); // Already the transport ID of the outstanding command.
  assert.deepEqual(pending(), []);
  request(6);
  const [question] = pending();
  await assert.rejects(answer(approval.token), /失效/);
  await assert.rejects(host.invoke('approve', { token: question.token, decision: 'acceptForSession' }), /审批已经失效/);
  assert.equal(host.sessionApprovals.has(threadId), false);
  await answer(question.token, { answers: [{ id: 'order', other: '同意' }] });
  assert.deepEqual(sent, [{ id: 6, result: response('None of the above', 'user_note: 同意') }]);
  assert.deepEqual(host.state().approvals, [approval]);
  assert.equal(host.sessionApprovals.has(threadId), false);
});

test('a request ID already tied to a question cannot also create or auto-accept a command approval', async t => {
  const { host, rpc, request, answer, sent, pending, threadId, turnId, rejected } = await open(t);
  request(0);
  const [{ token }] = pending();
  const collision = () => rpc.emit('serverRequest', { id: 0, method: 'item/commandExecution/requestApproval',
    params: { threadId, turnId, itemId: 'separate-command', command: 'example' } });
  collision();
  assert.deepEqual(host.state().approvals, []);
  host.sessionApprovals.add(threadId);
  collision();
  assert.deepEqual(sent, []);
  await answer(token);
  collision();
  assert.deepEqual(sent, [{ id: 0, result: response('项目') }]);
  assert.deepEqual(rejected, []);
});

test('two running foreground tasks retain only their own answers and cannot swap tokens', async t => {
  const { host, request, answer, pending, threadId, sent } = await open(t);
  request(40);
  const [a] = pending();
  await host.invoke('newThread');
  const other = host.activeThread;
  await host.invoke('send', { threadId: other, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => host.activeTurn && host.activeTurn !== 'starting');
  request(41, { threadId: other, turnId: host.activeTurn, itemId: a.itemId });
  const [b] = pending();
  assert.notEqual(a.token, b.token);
  assert.deepEqual(host.state().questionThreads, [threadId, other]);
  await assert.rejects(answer(a.token, { threadId: other }), /失效/);
  await assert.rejects(answer(b.token), /失效/);
  await answer(b.token, { threadId: other, answers: [{ id: 'order', selected: [0] }] });
  assert.deepEqual(host.state().questionThreads, [threadId]);
  await host.invoke('resumeThread', { threadId });
  await answer(a.token);
  assert.deepEqual(sent, [{ id: 41, result: response('日期') }, { id: 40, result: response('项目') }]);
});

test('a failed interrupt hides a question temporarily, a duplicate item cannot create a new decision', async t => {
  const { host, rpc, request, answer, pending, threadId, turnId, sent, rejected } = await open(t);
  request(11);
  const [view] = pending();
  request(12, { itemId: view.itemId });
  assert.deepEqual(rejected, [12]);
  assert.equal(pending().length, 1);
  let fail;
  rpc.interruptTurn = () => new Promise((_, reject) => { fail = reject; });
  const stop = host.invoke('interrupt', { threadId, expectedTurnId: turnId });
  assert.deepEqual(pending(), []);
  await assert.rejects(answer(view.token), /失效/);
  fail(new Error('模拟停止失败'));
  await assert.rejects(stop, /模拟停止失败/);
  assert.equal(pending()[0].token, view.token);
  await answer(view.token);
  request(13, { itemId: view.itemId });
  assert.deepEqual(rejected, [12, 13]);
  assert.equal(sent.length, 1);
});
