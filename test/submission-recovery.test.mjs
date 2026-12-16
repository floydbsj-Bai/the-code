import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import { testHost } from './helpers.mjs';

test('lost turn response cannot execute again under a new ID after host restart', async t => {
  let reopened;
  t.after(async () => reopened?.close()); // Close its cwd before testHost removes the runtime.
  const { host, root, settings } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const threadId = host.state().activeThread;
  const requestId = randomUUID();
  const text = 'accepted-before-response-loss';
  await assert.rejects(host.invoke('send', { threadId, requestId, text }), /出现错误/);
  assert.equal(host.store.selected.submissions[requestId].status, 'uncertain');
  const transportFactory = host.transportFactory;
  await host.close();
  reopened = await new AgentHost({ runtimeRoot: root, transportFactory, engineVerifier: async () => {} }).init();
  await reopened.invoke('configure', settings); await reopened.invoke('connect');
  await reopened.invoke('resumeThread', { threadId });
  assert.equal(reopened.state().pendingSubmissions.length, 0);
  await assert.rejects(reopened.invoke('send', { threadId, requestId: randomUUID(), text }), /同一条消息/);
  const duplicate = await reopened.invoke('send', { threadId, requestId, text });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, 'completed');
  const profile = reopened.store.profileRoot(reopened.store.selected.id);
  const history = JSON.parse(await fs.readFile(path.join(profile, 'fixture-threads.json'), 'utf8'));
  assert.equal(history[0][1].turns.length, 1);
  assert.equal(reopened.state().items.filter(item => item.role === 'user').length, 1);
});

test('missing history match allows new messages after intent review without replaying the old task', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const threadId = host.state().activeThread, requestId = randomUUID();
  await assert.rejects(host.invoke('send', { threadId, requestId, text: 'exit-during-turn' }), /出现错误/);
  assert.equal(host.state().lastSubmissionError, true);
  await host.invoke('connect'); await host.invoke('resumeThread', { threadId });
  assert.equal(host.state().pendingSubmissions[0].foundInHistory, false);
  await assert.rejects(host.invoke('send', { threadId, requestId: randomUUID(), text: 'exit-during-turn' }), /同一条消息/);
  await assert.rejects(host.invoke('send', { threadId, requestId: randomUUID(), text: 'another task' }), /待核对/);
  await host.invoke('acknowledgeIntentReview', { threadId });
  await host.invoke('send', { threadId, requestId: randomUUID(), text: 'another task' });
  assert.equal(host.state().lastSubmissionError, false);
  const duplicate = await host.invoke('send', { threadId, requestId, text: 'exit-during-turn' });
  assert.equal(duplicate.duplicate, true);
});
