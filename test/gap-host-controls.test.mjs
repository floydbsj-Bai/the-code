import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { testHost, waitFor } from './helpers.mjs';

async function connected(t) {
  const { host, root, settings } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('connect');
  await host.invoke('newThread');
  return { host, root, settings };
}

test('session approval grant auto-accepts later approvals in the same thread until disconnect', async t => {
  const { host } = await connected(t);
  const record = host.store.selected, threadId = host.state().activeThread;
  const responses = [];
  const originalRespond = host.rpc.respond.bind(host.rpc);
  host.rpc.respond = (id, result) => { responses.push({ id, result }); };
  host.serverRequest(record, { id: 2001, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: 'turn-a', itemId: 'cmd-1', command: 'echo one' } });
  assert.equal(host.state().approvals.length, 1);
  const token = host.state().approvals[0].token;
  await host.invoke('approve', { token, decision: 'acceptForSession' });
  assert.deepEqual(responses, [{ id: 2001, result: { decision: 'accept' } }]);
  host.serverRequest(record, { id: 2002, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: 'turn-a', itemId: 'cmd-2', command: 'echo two' } });
  assert.equal(host.state().approvals.length, 0, 'second approval in the granted thread never reaches the UI');
  assert.deepEqual(responses.at(-1), { id: 2002, result: { decision: 'accept' } });
  assert.equal(host.sessionApprovals.size, 1);
  host.rpc.respond = originalRespond;
  await host.invoke('disconnect');
  assert.equal(host.sessionApprovals.size, 0, 'the grant is scoped to the live session and cleared on disconnect');
});

test('setThreadModel persists a per-thread override and clears it again', async t => {
  const { host, root } = await connected(t);
  const threadId = host.state().activeThread;
  await host.invoke('setThreadModel', { threadId, model: 'fixture-other-model' });
  assert.equal(host.state().threads.find(item => item.id === threadId).model, 'fixture-other-model');
  const saved = JSON.parse(await fs.readFile(path.join(root, 'profiles.json'), 'utf8'));
  assert.equal(Object.values(saved.profiles)[0].threads.find(item => item.id === threadId).model, 'fixture-other-model');
  await host.invoke('setThreadModel', { threadId, model: null });
  assert.equal(host.state().threads.find(item => item.id === threadId).model, undefined);
  await assert.rejects(host.invoke('setThreadModel', { threadId: 'foreign-thread', model: 'x' }), /不属于/);
  await assert.rejects(host.invoke('setThreadModel', { threadId, model: '   ' }), /无效/);
});

test('send conveys a selected photo and retains it in the original user message', async t => {
  const { host, root } = await connected(t);
  const threadId = host.state().activeThread;
  const note = path.join(root, 'note.txt'), picture = path.join(root, 'pic.png');
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAADklEQVR4nGP4z8DAAMQACf4B/4PiLjgAAAAASUVORK5CYII=';
  await fs.writeFile(note, '附件正文'); await fs.writeFile(picture, Buffer.from(base64, 'base64'));
  const requests = [];
  const originalRequest = host.rpc.request.bind(host.rpc);
  host.rpc.request = (method, params) => { if (method === 'turn/start') requests.push(params); return originalRequest(method, params); };
  await host.invoke('send', { threadId, text: '请看附件', requestId: randomUUID(), attachments: [{ path: note }, { path: picture }] });
  await waitFor(() => !host.state().activeTurn);
  host.rpc.request = originalRequest;
  assert.equal(requests.length, 1);
  const input = requests[0].input;
  assert.deepEqual(input[0], { type: 'text', text: '请看附件', text_elements: [] });
  assert.ok(input.some(item => item.type === 'image' && item.url === `data:image/png;base64,${base64}`));
  assert.ok(input.some(item => item.type === 'text' && item.text.includes(note)), 'other files travel as an explicit readable path note');
  const echoed = host.state().items.find(item => item.role === 'user');
  assert.equal(echoed.images[0].url, `data:image/png;base64,${base64}`);
  assert.match(echoed.text, /请看附件/);
  assert.ok(echoed.text.includes(note), 'the hydrated user item keeps the attachment note with the file path');
  await assert.rejects(host.invoke('send', { threadId, text: 'x', requestId: randomUUID(), attachments: [{ path: path.join(root, 'missing.txt') }] }), /附件文件不存在/);
  await assert.rejects(host.invoke('send', { threadId, text: 'x', requestId: randomUUID(), attachments: Array.from({ length: 9 }, () => ({ path: note })) }), /最多添加 8 个/);
});
