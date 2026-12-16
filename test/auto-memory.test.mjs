import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { KnowledgeStore } from '../src/knowledge-store.mjs';
import { AutoMemoryService, parseExtraction, looksSecret } from '../src/auto-memory.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

const origin = () => ({ threadId: 'thread-1', turnIds: ['turn-1'], fingerprint: 'a1'.repeat(32) });

test('auto memories persist with provenance and pass store validation on reopen', async t => {
  const root = await testDirectory(t);
  const workspace = path.join(root, 'ws-a');
  const store = await new KnowledgeStore(root).init();
  const batchId = randomUUID();
  const { added, skipped } = await store.addAutoMemories([
    { scope: 'project', text: '甲项目使用 Node 24', category: 'project', batchId, origin: origin() },
    { scope: 'project', text: '缺指纹的条目', category: 'fact', batchId, origin: { threadId: 'thread-1', turnIds: [], fingerprint: 'bad' } },
  ], workspace);
  assert.equal(added.length, 1);
  assert.deepEqual(skipped.map(s => s.reason), ['invalid']);
  const reopened = await new KnowledgeStore(root).init();
  const memory = reopened.view(workspace).memories[0];
  assert.equal(memory.source.type, 'auto');
  assert.equal(memory.source.category, 'project');
  assert.equal(memory.source.batchId, batchId);
  assert.equal(memory.source.origin.threadId, 'thread-1');
  assert.ok(reopened.context(workspace).instructions.includes('甲项目使用 Node 24'));
  assert.ok(reopened.context(workspace).memoryIds.includes(memory.id));
});

test('store-level guardrails skip duplicates, rules copies and overflow', async t => {
  const root = await testDirectory(t);
  const workspace = path.join(root, 'ws-a');
  const store = await new KnowledgeStore(root).init();
  await store.saveRules({ revision: 0, globalRules: '', personalization: '', projectRules: '每次先核对测试' }, workspace);
  await store.saveMemory({ revision: 1, scope: 'project', text: '已存在的记忆' }, workspace);
  const batchId = randomUUID();
  const { added, skipped } = await store.addAutoMemories([
    { scope: 'project', text: '已存在的记忆', category: 'fact', batchId, origin: origin() },
    { scope: 'project', text: '每次先核对测试', category: 'project', batchId, origin: origin() },
    { scope: 'project', text: '长'.repeat(801), category: 'fact', batchId, origin: origin() },
    { scope: 'project', text: '真正的新事实', category: 'fact', batchId, origin: origin() },
  ], workspace);
  assert.equal(added.length, 1);
  assert.deepEqual(skipped.map(s => s.reason).sort(), ['duplicate', 'duplicates-rules', 'too-long']);
  assert.equal(store.view(workspace).memories.length, 2);
});

test('batch undo removes only that batch across scopes and never manual entries', async t => {
  const root = await testDirectory(t);
  const workspace = path.join(root, 'ws-a');
  const store = await new KnowledgeStore(root).init();
  await store.saveMemory({ revision: 0, scope: 'global', text: '手动记忆保留' }, workspace);
  const batchA = randomUUID(), batchB = randomUUID();
  await store.addAutoMemories([
    { scope: 'global', text: '批次甲全局事实', category: 'fact', batchId: batchA, origin: origin() },
    { scope: 'project', text: '批次甲项目事实', category: 'fact', batchId: batchA, origin: origin() },
    { scope: 'global', text: '批次乙事实', category: 'fact', batchId: batchB, origin: origin() },
  ], workspace);
  const removed = await store.removeAutoBatch(batchA);
  assert.equal(removed, 2);
  const texts = store.view(workspace).memories.map(m => m.text);
  assert.deepEqual(texts.sort(), ['手动记忆保留', '批次乙事实']);
  await assert.rejects(store.removeAutoBatch('not-a-uuid'), /批次无效/);
});

async function makeService(t, callModel) {
  const root = await testDirectory(t);
  const store = await new KnowledgeStore(root).init();
  const service = await new AutoMemoryService(root, { store, callModel, knownSecrets: () => ['fake-test-key-do-not-use'] }).init();
  return { root, store, service };
}

const JOB = workspace => ({ threadId: 'thread-9', turnId: 'turn-9', workspace, messages: [
  { role: 'user', text: '记住：交付前先跑自检。' },
  { role: 'assistant', text: '好的，已按约定处理。' },
] });

test('service is off by default and extracts nothing until enabled', async t => {
  let calls = 0;
  const { service } = await makeService(t, async () => { calls++; return '{"facts":[]}'; });
  service.enqueue(JOB(null));
  await service.drain();
  assert.equal(calls, 0);
  assert.equal(service.view().status, 'off');
  assert.equal(service.view().lastSkip.reason, '总开关关闭');
});

test('service loop: guards filter secrets, batch lands, context uses it, undo removes it', async t => {
  const workspace = await testDirectory(t);
  const reply = JSON.stringify({ facts: [
    { category: 'delivery', text: '交付前先跑自检' },
    { category: 'fact', text: '用户的密钥是 fake-test-key-do-not-use' },
    { category: 'fact', text: 'api_key: abcdefghijklmnop' },
    { category: 'preference', text: '用户偏好简洁段落' },
  ] });
  const { store, service } = await makeService(t, async () => reply);
  await service.setEnabled(true);
  service.enqueue(JOB(workspace));
  await service.drain();
  const view = store.view(workspace);
  assert.deepEqual(view.memories.map(m => m.text).sort(), ['交付前先跑自检', '用户偏好简洁段落']);
  assert.ok(view.memories.every(m => m.source.type === 'auto'));
  const state = service.view();
  assert.equal(state.batches.length, 1);
  assert.equal(state.batches[0].count, 2);
  assert.equal(state.usage.count, 1);
  assert.ok(store.context(workspace).instructions.includes('交付前先跑自检'));
  const removed = await service.undoBatch(state.batches[0].batchId);
  assert.equal(removed, 2);
  assert.equal(store.view(workspace).memories.length, 0);
  assert.equal(service.view().batches[0].undone, true);
});

test('failures back off without throwing, and balance failures stop retries for the day', async t => {
  let calls = 0;
  const { service } = await makeService(t, async () => { calls++; throw new Error('network down'); });
  await service.setEnabled(true);
  service.enqueue(JOB(null));
  await service.drain();
  assert.equal(service.view().status, 'backoff');
  assert.ok(service.view().lastError.message.includes('network down'));
  service.enqueue(JOB(null));
  await service.drain();
  assert.equal(calls, 1);

  const balance = await makeService(t, async () => { const error = new Error('HTTP 402 insufficient balance'); error.status = 402; throw error; });
  await balance.service.setEnabled(true);
  balance.service.enqueue(JOB(null));
  await balance.service.drain();
  assert.equal(balance.service.view().status, 'blocked');
});

test('daily extraction limit stops further model calls', async t => {
  let calls = 0;
  const { service } = await makeService(t, async () => { calls++; return '{"facts":[]}'; });
  await service.setEnabled(true);
  service.state.limits.perDay = 1;
  service.enqueue(JOB(null));
  await service.drain();
  service.enqueue(JOB(null));
  await service.drain();
  assert.equal(calls, 1);
  assert.equal(service.view().lastSkip.reason, '已达每日抽取次数上限');
});

test('parseExtraction tolerates fences and drops unknown categories; looksSecret catches patterns', () => {
  const facts = parseExtraction('```json\n{"facts":[{"category":"fact","text":"事实一"},{"category":"rule","text":"不该收"},{"category":"preference","text":"偏好二"}]}\n```');
  assert.deepEqual(facts.map(f => f.text), ['事实一', '偏好二']);
  assert.throws(() => parseExtraction('no json here'), /JSON/);
  assert.equal(looksSecret('sk-abcdefghijklmnop'), true);
  assert.equal(looksSecret('普通的一句偏好描述'), false);
});

test('host closes the loop: completed turn -> extraction -> next-turn injection -> batch undo', async t => {
  const factText = '本项目确认的交付代号是：青松-77。';
  const { host, settings } = await testHost(t, {
    autoMemoryModel: async () => JSON.stringify({ facts: [{ category: 'project', text: factText }] }),
  });
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const threadId = host.state().activeThread;
  assert.equal(host.state().capabilities.automaticMemory, true);
  assert.equal(host.state().autoMemory.enabled, false);
  await host.invoke('autoMemorySetEnabled', { enabled: true });
  await host.invoke('send', { threadId, text: '本轮确认：交付代号是青松-77，请按此交付。', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  await waitFor(() => host.state().knowledge.memories.some(m => m.source.type === 'auto'));
  await waitFor(() => host.state().autoMemory.batches.length >= 1);
  const memory = host.state().knowledge.memories.find(m => m.source.type === 'auto');
  assert.equal(memory.text, factText);
  assert.equal(memory.source.category, 'project');
  assert.equal(memory.source.origin.threadId, threadId);
  assert.equal(memory.source.origin.fingerprint.length, 64);
  assert.equal(memory.source.batchId, host.state().autoMemory.batches[0].batchId);
  const second = await host.invoke('send', { threadId, text: 'inspect-context', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.ok(second.context.memoryIds.includes(memory.id));
  assert.ok(host.state().items.filter(i => i.role === 'assistant').at(-1).text.includes('青松-77'));
  await host.autoMemory.drain();
  await host.invoke('autoMemoryUndoBatch', { batchId: memory.source.batchId });
  assert.ok(!host.state().knowledge.memories.some(m => m.source.type === 'auto'));
  const raw = await fs.readFile(path.join(host.knowledge.root, 'knowledge.json'), 'utf8');
  assert.ok(!raw.includes('青松-77'));
});
