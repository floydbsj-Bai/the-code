import test from 'node:test';
import assert from 'node:assert/strict';
import { executionItemKey, projectExecutionItem, upsertExecutionItem, reduceExecutionNotification, finishExecutionTurn, hydrateExecutionItems } from '../src/execution-items.mjs';

const user = (id, clientId, text) => ({ id, type: 'userMessage', clientId, content: [{ type: 'text', text }] });
const command = (id, text, output, status = 'completed') => ({ id, type: 'commandExecution', command: text, aggregatedOutput: output, status, exitCode: status === 'completed' ? 0 : null });
const changes = text => [{ path: 'controlled.txt', kind: { type: 'update', move_path: null }, diff: text }];
const patch = (id, text, status = 'completed') => ({ id, type: 'fileChange', changes: changes(text), status });
const event = (items, turnId, method, params) => reduceExecutionNotification(items, method, { threadId: 'thread', ...(turnId ? { turnId } : {}), ...params });
const find = (items, turnId, id) => items.find(item => item.turnId === turnId && item.id === id);
const copy = value => structuredClone(value);

test('resumed history survives new-turn reuse of user, command and patch ids from the real packaged probe', () => {
  let items = hydrateExecutionItems({ id: 'thread', turns: [{ id: 'A', status: 'completed', items: [
    user('item-1', 'side-effect-request', 'SIDE_EFFECT once'), command('cmd', 'increment counter', 'counter=1'), patch('patch', 'A diff'),
  ] }] });
  const savedA = copy(items);
  items = event(items, 'B', 'item/started', { item: user('item-1', 'stop-request', 'STOP owned command') });
  items = event(items, 'B', 'item/completed', { item: user('item-1', 'stop-request', 'STOP owned command') });
  items = event(items, 'B', 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'B ready\n' });
  items = event(items, 'B', 'item/started', { item: command('cmd', 'wait before late write', null, 'inProgress') });
  items = event(items, 'B', 'item/fileChange/patchUpdated', { itemId: 'patch', changes: changes('B diff') });
  items = event(items, 'B', 'item/fileChange/outputDelta', { itemId: 'patch', delta: 'B patch output' });
  assert.deepEqual(copy(items.filter(item => item.turnId === 'A')), savedA);
  assert.equal(find(items, 'B', 'item-1').text, 'STOP owned command');
  assert.equal(find(items, 'B', 'cmd').output, 'B ready\n');
  assert.equal(find(items, 'B', 'cmd').command, 'wait before late write');
  assert.deepEqual(find(items, 'B', 'patch').changes, changes('B diff'));
  assert.equal(find(items, 'B', 'patch').output, 'B patch output');
  assert.equal(items.length, 6);
});

test('terminal state and late events affect the matching turn without freezing or completing a reused-id command', () => {
  let items = hydrateExecutionItems({ turns: [{ id: 'A', status: 'completed', items: [command('cmd', 'first command', 'A final')] }] });
  items = event(items, 'B', 'item/started', { item: command('cmd', 'second command', 'B ', 'inProgress') });
  items = event(items, 'A', 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'must not append' });
  items = event(items, 'A', 'item/started', { item: command('cmd', 'stale A', null, 'inProgress') });
  items = event(items, 'B', 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'running' });
  assert.equal(find(items, 'A', 'cmd').output, 'A final');
  assert.equal(find(items, 'B', 'cmd').output, 'B running');
  items = finishExecutionTurn(items, { id: 'A', status: 'completed', items: [command('cmd', 'first command', 'A authoritative')] });
  assert.equal(find(items, 'A', 'cmd').output, 'A authoritative');
  assert.equal(find(items, 'B', 'cmd').status, 'inProgress');
  items = finishExecutionTurn(items, { id: 'B', status: 'interrupted', items: [] });
  assert.equal(find(items, 'A', 'cmd').status, 'completed');
  assert.equal(find(items, 'B', 'cmd').status, 'interrupted');
});

test('history item-N renumbering correlates a live user by clientId within its turn without duplicating it', () => {
  const previous = [projectExecutionItem(user('item-1', 'request-B', 'B stop'), { turnId: 'B', phase: 'completed' })];
  const thread = { turns: [
    { id: 'A', status: 'completed', items: [user('item-1', 'request-A', 'A side effect')] },
    { id: 'B', status: 'completed', items: [user('item-7', 'request-B', 'B stop')] },
  ] };
  const items = hydrateExecutionItems(thread, previous, new Set(previous.map(executionItemKey)));
  assert.deepEqual(items.map(({ turnId, clientId, text }) => ({ turnId, clientId, text })), [
    { turnId: 'A', clientId: 'request-A', text: 'A side effect' },
    { turnId: 'B', clientId: 'request-B', text: 'B stop' },
  ]);
  assert.equal(items.filter(item => item.clientId === 'request-B').length, 1);
  const cold = hydrateExecutionItems(thread);
  assert.deepEqual(items.map(({ turnId, text, status }) => ({ turnId, text, status })), cold.map(({ turnId, text, status }) => ({ turnId, text, status })));
});

test('a repeated clientId in another known turn does not merge unrelated user messages', () => {
  let items = [projectExecutionItem(user('old-id', 'same-client', 'A user'), { turnId: 'A', phase: 'completed' })];
  items = upsertExecutionItem(items, projectExecutionItem(user('new-id', 'same-client', 'B user'), { turnId: 'B', phase: 'completed' }));
  assert.equal(items.length, 2);
  assert.deepEqual(items.map(item => item.text), ['A user', 'B user']);
});

test('resume live markers preserve only the matching turn when two completed commands reuse an id', () => {
  const previous = [
    projectExecutionItem(command('cmd', 'A command', 'A newest'), { turnId: 'A', phase: 'completed' }),
    projectExecutionItem(command('cmd', 'B command', 'B stale'), { turnId: 'B', phase: 'completed' }),
  ];
  const thread = { turns: [
    { id: 'A', status: 'completed', items: [command('cmd', 'A command', 'A older snapshot')] },
    { id: 'B', status: 'completed', items: [command('cmd', 'B command', 'B authoritative snapshot')] },
  ] };
  const items = hydrateExecutionItems(thread, previous, new Set([executionItemKey(previous[0])]));
  assert.equal(items.length, 2);
  assert.equal(find(items, 'A', 'cmd').output, 'A newest');
  assert.equal(find(items, 'B', 'cmd').output, 'B authoritative snapshot');
});

test('ambiguous notifications without a turn cannot guess between reused raw ids', () => {
  let items = hydrateExecutionItems({ turns: ['A', 'B'].map(id => ({ id, status: 'inProgress', items: [command('cmd', `${id} command`, `${id} output`, 'inProgress'), patch('patch', `${id} diff`, 'inProgress')] })) });
  const before = copy(items);
  for (const [method, params] of [
    ['item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'ambiguous' }],
    ['item/fileChange/patchUpdated', { itemId: 'patch', changes: changes('ambiguous') }],
    ['item/fileChange/outputDelta', { itemId: 'patch', delta: 'ambiguous' }],
    ['item/started', { item: command('cmd', 'ambiguous start', null, 'inProgress') }],
    ['item/completed', { item: command('cmd', 'ambiguous completed', 'wrong') }],
  ]) items = event(items, null, method, params);
  assert.deepEqual(copy(items), before);
});

test('server user acknowledgement replaces only its optimistic local user and preserves the other draft', () => {
  let items = [
    { id: 'local-request-A', type: 'userMessage', role: 'user', text: 'A user' },
    { id: 'local-request-B', type: 'userMessage', role: 'user', text: 'B user' },
  ];
  items = event(items, 'A', 'item/completed', { item: user('item-1', 'request-A', 'A user') });
  assert.equal(items.length, 2);
  assert.equal(items.filter(item => item.text === 'A user').length, 1);
  assert.equal(items.find(item => item.text === 'A user').clientId, 'request-A');
  assert.equal(items.find(item => item.text === 'B user').id, 'local-request-B');
  items = event(items, 'B', 'item/completed', { item: user('item-1', 'request-B', 'B user') });
  assert.deepEqual(items.map(item => [item.turnId, item.text]), [['A', 'A user'], ['B', 'B user']]);
});

test('a raw tool id resembling a local request cannot be consumed as an optimistic user', () => {
  const commandItem = projectExecutionItem(command('local-request-A', 'original tool', 'tool final'), { turnId: 'earlier', phase: 'completed' });
  const items = event([commandItem], 'A', 'item/completed', { item: user('server-user', 'request-A', 'A user') });
  assert.equal(items.length, 2);
  assert.equal(find(items, 'earlier', 'local-request-A').output, 'tool final');
  assert.equal(find(items, 'A', 'server-user').text, 'A user');
});
