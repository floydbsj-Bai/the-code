import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { KnowledgeStore } from '../src/knowledge-store.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

test('explicit knowledge persists across restart and project/relay changes without mixing project scopes', async t => {
  const root = await testDirectory(t);
  const a = path.join(root, 'a'), b = path.join(root, 'b');
  const store = await new KnowledgeStore(root).init();
  await store.saveRules({ revision: 0, globalRules: '先核实再判断', personalization: '请用中文', projectRules: '项目甲约定' }, a);
  await store.saveMemory({ revision: 1, scope: 'global', text: '用户偏好简洁段落' }, a);
  await store.saveMemory({ revision: 2, scope: 'project', text: '甲项目使用 Node 24' }, a);
  const reopened = await new KnowledgeStore(root).init();
  assert.equal(reopened.view(a).projectRules, '项目甲约定');
  assert.equal(reopened.view(b).globalRules, '先核实再判断');
  assert.equal(reopened.view(b).personalization, '请用中文');
  assert.equal(reopened.view(b).projectRules, '');
  assert.equal(reopened.view(b).memories.length, 1);
  assert.ok(!reopened.context(b).instructions.includes('甲项目使用 Node 24'));
  assert.equal(reopened.view().workspace, null);
});

test('revision conflicts, wrong-scope edits and invalid input preserve the previous knowledge file', async t => {
  const root = await testDirectory(t);
  const store = await new KnowledgeStore(root).init();
  const workspace = path.join(root, 'a');
  await store.saveMemory({ revision: 0, scope: 'project', text: '原始记忆' }, workspace);
  const original = await fs.readFile(store.file, 'utf8');
  const id = store.view(workspace).memories[0].id;
  await assert.rejects(store.saveMemory({ revision: 0, scope: 'project', text: '过时写入' }, workspace), /已被更新/);
  await assert.rejects(store.saveMemory({ revision: 1, scope: 'global', id, text: '跨范围写入' }, workspace), /不属于/);
  await assert.rejects(store.saveRules({ revision: 1, personalization: '', globalRules: 'x'.repeat(6001), projectRules: '' }, workspace), /上限/);
  await assert.rejects(store.saveMemory({ revision: 1, scope: 'global', text: 'x'.repeat(801) }, workspace), /上限/);
  assert.equal(await fs.readFile(store.file, 'utf8'), original);
  await store.saveMemory({ revision: 1, scope: 'project', id, text: '修订记忆', enabled: false }, workspace);
  assert.equal(store.view(workspace).memories[0].version, 2);
  assert.ok(!store.context(workspace).instructions.includes('修订记忆'));
  await store.deleteMemory({ revision: 2, scope: 'project', id }, workspace);
  assert.equal(store.view(workspace).memories.length, 0);
  assert.ok(!(await fs.readFile(store.file, 'utf8')).includes('修订记忆'));
});

test('corrupt or linked knowledge is rejected without overwriting its source', async t => {
  const root = await testDirectory(t);
  const file = path.join(root, 'knowledge.json');
  await fs.writeFile(file, '{broken');
  await assert.rejects(new KnowledgeStore(root).init(), /无法读取/);
  assert.equal(await fs.readFile(file, 'utf8'), '{broken');
  await fs.rm(file);
  const target = path.join(root, 'target');
  await fs.mkdir(target);
  const linked = path.join(root, 'linked');
  await fs.symlink(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new KnowledgeStore(linked).init(), /链接或目录联接/);
  assert.deepEqual(await fs.readdir(target), []);
});

test('changing rules or memories affects the next turn of an already-loaded thread, never resends old work', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const threadId = host.state().activeThread;
  async function send() {
    const result = await host.invoke('send', { threadId, text: 'inspect-context', requestId: randomUUID() });
    await waitFor(() => !host.state().activeTurn);
    return { result, text: host.state().items.filter(i => i.role === 'assistant').at(-1).text };
  }
  await host.invoke('saveRules', { revision: 0, personalization: '喜欢中文解释', globalRules: '引用证据', projectRules: '每次先核对测试' });
  assert.equal(host.state().contextPending, true);
  const first = await send();
  assert.ok(first.text.includes('每次先核对测试'));
  assert.equal(host.state().contextPending, false);
  const item = host.state().items.find(i => i.role === 'user');
  await host.invoke('saveMemory', { revision: 1, scope: 'project', text: '用户确认记住的独特背景', source: { threadId, itemId: item.id } });
  const memory = host.state().knowledge.memories[0];
  assert.equal(memory.source.type, 'conversation'); assert.equal(memory.source.itemId, item.id);
  const second = await send();
  assert.ok(second.text.includes('用户确认记住的独特背景'));
  assert.deepEqual(second.result.context.memoryIds, [memory.id]);
  await host.invoke('deleteMemory', { revision: 2, scope: 'project', id: memory.id });
  const third = await send();
  assert.ok(!third.text.includes('用户确认记住的独特背景'));
  assert.equal(host.state().items.filter(i => i.role === 'user').length, 3);
  await host.invoke('disconnect'); await host.invoke('connect'); await host.invoke('resumeThread', { threadId });
  assert.equal(host.state().items.filter(i => i.role === 'user').length, 3);
  await assert.rejects(host.invoke('saveMemory', { revision: 3, scope: 'global', text: settings.apiKey }), /密钥/);
  await assert.rejects(host.invoke('saveMemory', { revision: 3, scope: 'global', text: '伪造来源', source: { threadId, itemId: 'not-present' } }), /来源/);
  assert.ok(!(await fs.readFile(path.join(root, 'knowledge.json'), 'utf8')).includes(settings.apiKey));
});

test('saving knowledge during a turn leaves that turn alone and applies to the following turn', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const threadId = host.state().activeThread;
  await host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
  const child = host.rpc.child;
  await host.invoke('saveMemory', { revision: 0, scope: 'global', text: '后续生效的偏好' });
  assert.equal(host.rpc.child, child); assert.ok(host.state().activeTurn);
  await host.invoke('interrupt'); await waitFor(() => !host.state().activeTurn);
  await host.invoke('send', { threadId, text: 'inspect-context', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  assert.ok(host.state().items.at(-1).text.includes('后续生效的偏好'));
  assert.notEqual(host.rpc.child, child);
});
