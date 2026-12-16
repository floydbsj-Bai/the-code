import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { USER_INPUT_METHOD } from '../src/host/user-questions.mjs';
import { testHost, waitFor } from './helpers.mjs';
import { mountQuestionRenderer } from './question-renderer.mjs';

const question = {
  id: 'order', header: '文件名', question: '按什么顺序排？', isOther: true,
  options: [{ label: '项目在前', description: '项目在前的示例' },
    { label: '月份在前 (Recommended)', description: '按月份对账' }],
};

test('built conversation keeps recommendations optional, submits once, and keeps drafts and receipts in their own thread', async t => {
  const { host, settings } = await testHost(t, { enableUserQuestions: true });
  await host.invoke('configure', { ...settings, executionMode: 'read-only' });
  await host.invoke('connect');
  const start = async () => {
    await host.invoke('newThread');
    const threadId = host.activeThread;
    await host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
    await waitFor(() => host.activeTurn && host.activeTurn !== 'starting');
    return { threadId, turnId: host.activeTurn };
  };
  const a = await start();
  const { query, all, type, click, replies } = await mountQuestionRenderer(t, host);
  const sent = [];
  host.rpc.respond = (id, body) => sent.push({ id, body });
  const ask = (id, target, prompt = question) => host.rpc.emit('serverRequest', {
    method: USER_INPUT_METHOD, id, params: { ...target, itemId: 'ask-' + id, questions: [prompt], isBlocking: false },
  });
  const show = () => waitFor(() => query('.question-card') && !query('.question-card').closest('[hidden]'));
  ask(1, a);
  await show();
  assert.deepEqual(all('.question-choice-name').map(el => el.textContent), ['项目在前', '月份在前（推荐）']);
  assert.equal(query('.question-choice[aria-pressed=true]'), null);
  assert.ok(!query('.question-lane').textContent.includes('让 AI 决定'));
  assert.ok(query('.question-entry').hidden);
  assert.equal(replies.length, 0);

  click('.question-expand');
  click('.question-choice', 0);
  type('.question-text', '保留原文件格式');
  const input = query('.question-text');
  host.publish();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(input, query('.question-text'));
  assert.equal(input.value, '保留原文件格式');
  click('.question-later');
  const b = await start();
  await waitFor(() => !query('.question-card'));
  assert.equal(replies.length, 0);
  ask(2, b, { ...question, options: [{ label: '按季度' }, { label: '按周' }] });
  await show();
  assert.equal(query('.question-recommended'), null);
  assert.equal(query('.question-text').value, '');
  const first = query('.question-choice');
  first.click(); first.click();
  await waitFor(() => !query('.question-card') && query('#messages')?.textContent.includes('文件名 · 按季度'));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].threadId, b.threadId);
  assert.deepEqual(sent[0], { id: 2, body: { answers: { order: { answers: ['按季度'] } } } });
  await host.invoke('resumeThread', { threadId: a.threadId });
  await waitFor(() => query('.question-resume') && !query('.question-resume').hidden);
  assert.doesNotMatch(query('#messages').textContent, /按季度/);
  click('.question-resume');
  assert.equal(query('.question-text').value, '保留原文件格式');
  assert.equal(query('.question-choice[aria-pressed=true]').textContent, '项目在前项目在前的示例');
  click('.question-send');
  await waitFor(() => !query('.question-card') && query('#messages')?.textContent.includes('文件名 · 项目在前，保留原文件格式'));
  assert.equal(replies.length, 2);
  assert.equal(replies[1].threadId, a.threadId);
  assert.deepEqual(sent[1], { id: 1, body: { answers: { order: { answers: ['项目在前', 'user_note: 保留原文件格式'] } } } });
  assert.ok(!host.state().items.some(item => item.type === 'questionReply'));
  type('#message-input', '已有草稿');
  all('#messages button').find(button => button.textContent === '补充').click();
  assert.match(query('#message-input').value, /^已有草稿[\s\S]*保留原文件格式/);
  const withFollowup = query('#message-input').value;
  all('#messages button').find(button => button.textContent === '补充').click();
  assert.equal(query('#message-input').value, withFollowup);
  assert.equal(replies.length, 2);

  ask(3, a);
  await show();
  const stale = query('.question-choice');
  host.rpc.emit('notification', { method: 'serverRequest/resolved', params: { requestId: 3, threadId: a.threadId } });
  await waitFor(() => !query('.question-card'));
  stale.click();
  assert.equal(replies.length, 2);

  // A rejection before the transport write is safe to fix or retry. A second
  // outstanding request must remain independent even within the same turn.
  ask(4, a);
  ask(5, a, { ...question, header: '格式', question: '文件格式呢？' });
  await waitFor(() => all('.question-card').length === 2);
  const answer = host.userQuestions.answer.bind(host.userQuestions);
  host.userQuestions.answer = () => { throw Error('模拟提交失败'); };
  click('.question-expand');
  click('.question-choice', 1);
  type('.question-text', '只到月份');
  click('.question-send');
  await waitFor(() => query('.question-error')?.textContent.includes('模拟提交失败'));
  assert.equal(sent.length, 2);
  assert.equal(query('.question-text').value, '只到月份');
  assert.equal(query('.question-choice[aria-pressed=true] .question-choice-name').textContent, '月份在前（推荐）');
  assert.equal(all('.question-text')[1].value, '');
  host.userQuestions.answer = answer;
  click('.question-send');
  await waitFor(() => all('.question-card').length === 1);
  assert.equal(query('.question-title').textContent, '文件格式呢？');
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], { id: 4, body: { answers: { order: { answers: ['月份在前 (Recommended)', 'user_note: 只到月份'] } } } });
  assert.equal(replies.length, 4);

  // A failed transport write is different. The old controls must retire and
  // the error still has to be visible after their removal.
  let writes = 0;
  host.rpc.respond = () => { writes++; throw Error('模拟连接中断'); };
  const finalButton = query('.question-choice');
  finalButton.click();
  await waitFor(() => !query('.question-card'));
  await waitFor(() => query('#toast:not([hidden])')?.textContent.includes('送达尚未确认'));
  finalButton.click();
  assert.equal(writes, 1);
  assert.equal(replies.length, 5);
  assert.doesNotMatch(query('#messages').textContent, /格式 · 项目在前/);
});
