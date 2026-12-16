import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { KnowledgeStore } from '../src/knowledge-store.mjs';
import { testDirectory } from './helpers.mjs';

const PROJECT_ID = 'proj-12345678-1234-4234-8234-123456789abc';

test('P-01 按项目分桶：换了路径，规则与记忆仍按项目 ID 取到', async t => {
  const root = await testDirectory(t);
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  const store = await new KnowledgeStore(root).init();

  await store.saveRules({
    revision: store.view().revision,
    globalRules: '',
    projectRules: '项目使用 Node.js。',
    personalization: ''
  }, a, PROJECT_ID);
  await store.saveMemory({
    revision: store.view().revision,
    scope: 'project',
    text: '项目使用原生 ESM。'
  }, a, undefined, PROJECT_ID);
  await store.saveMemory({
    revision: store.view().revision,
    scope: 'global',
    text: '回复使用中文。'
  }, a, undefined, PROJECT_ID);

  const revision = store.view().revision;
  const view = store.view(b, PROJECT_ID);
  assert.equal(view.projectRules, '项目使用 Node.js。');
  assert.deepEqual(view.memories.map(memory => [memory.scope, memory.text]), [
    ['global', '回复使用中文。'],
    ['project', '项目使用原生 ESM。']
  ]);

  const legacyView = store.view(b);
  assert.equal(legacyView.projectRules, '');
  assert.deepEqual(legacyView.memories.map(memory => [memory.scope, memory.text]), [
    ['global', '回复使用中文。']
  ]);
  assert.ok(store.context(b, PROJECT_ID).instructions.includes('项目使用原生 ESM。'));
  assert.equal(store.view().revision, revision);
  assert.equal(store.data.projects[PROJECT_ID].workspace, a);
  assert.equal(store.data.projects[PROJECT_ID].projectId, PROJECT_ID);
});

test('P-01 重新指向后规则与记忆仍在', async t => {
  const root = await testDirectory(t);
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  const store = await new KnowledgeStore(root).init();

  assert.deepEqual(await store.attachProject(PROJECT_ID, a), {
    migrated: false,
    droppedMemories: 0
  });
  await store.saveRules({
    revision: store.view().revision,
    globalRules: '',
    projectRules: '提交前运行测试。',
    personalization: ''
  }, a, PROJECT_ID);
  await store.saveMemory({
    revision: store.view().revision,
    scope: 'project',
    text: '测试使用 node:test。'
  }, a, undefined, PROJECT_ID);

  const before = store.view(a, PROJECT_ID);
  assert.deepEqual(await store.attachProject(PROJECT_ID, b), {
    migrated: false,
    droppedMemories: 0
  });
  assert.equal(store.view().revision, before.revision + 1);
  assert.equal(store.data.projects[PROJECT_ID].workspace, b);
  const after = store.view(b, PROJECT_ID);
  assert.equal(after.projectRules, before.projectRules);
  assert.deepEqual(after.memories, before.memories);

  const reopened = await new KnowledgeStore(root).init();
  assert.equal(reopened.data.projects[PROJECT_ID].workspace, b);
  assert.deepEqual(reopened.view(b, PROJECT_ID), after);

  const revision = reopened.view().revision;
  assert.deepEqual(await reopened.attachProject(PROJECT_ID, b), {
    migrated: false,
    droppedMemories: 0
  });
  assert.equal(reopened.view().revision, revision);
});

test('P-01 存量按路径分桶迁移到项目桶', async t => {
  const root = await testDirectory(t);
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  const store = await new KnowledgeStore(root).init();
  const oldKey = createHash('sha256')
    .update(process.platform === 'win32' ? a.toLowerCase() : a)
    .digest('hex');

  await store.saveRules({
    revision: store.view().revision,
    globalRules: '',
    projectRules: '保留现有接口。',
    personalization: ''
  }, a);
  await store.saveMemory({
    revision: store.view().revision,
    scope: 'project',
    text: '项目已有路径桶数据。'
  }, a);

  const before = store.view(a);
  assert.ok(Object.hasOwn(store.data.projects, oldKey));
  assert.deepEqual(await store.attachProject(PROJECT_ID, a), {
    migrated: true,
    droppedMemories: 0
  });
  assert.equal(store.view().revision, before.revision + 1);
  assert.equal(Object.hasOwn(store.data.projects, oldKey), false);
  assert.equal(store.data.projects[PROJECT_ID].projectId, PROJECT_ID);
  assert.equal(store.data.projects[PROJECT_ID].workspace, a);

  for (const workspace of [a, b]) {
    const view = store.view(workspace, PROJECT_ID);
    assert.equal(view.projectRules, before.projectRules);
    assert.deepEqual(view.memories, before.memories);
  }
  // 按路径读走兼容回退：物理桶已迁走（上方已断言旧 key 不存在），
  // 但按登记的 workspace 仍能找回项目桶的同一份内容——迁移前按路径
  // 读取的一方（如快照恢复校验）不因迁移而读空。
  assert.equal(store.view(a).projectRules, before.projectRules);
  assert.deepEqual(store.view(a).memories, before.memories);

  const reopened = await new KnowledgeStore(root).init();
  assert.equal(Object.hasOwn(reopened.data.projects, oldKey), false);
  for (const workspace of [a, b]) {
    const view = reopened.view(workspace, PROJECT_ID);
    assert.equal(view.projectRules, before.projectRules);
    assert.deepEqual(view.memories, before.memories);
  }

  const revision = reopened.view().revision;
  assert.deepEqual(await reopened.attachProject(PROJECT_ID, a), {
    migrated: false,
    droppedMemories: 0
  });
  assert.equal(reopened.view().revision, revision);
});

test('P-01 非法 projectId 被拒', async t => {
  const root = await testDirectory(t);
  const a = path.join(root, 'a');
  const store = await new KnowledgeStore(root).init();
  const revision = store.view().revision;

  assert.throws(() => store.view(a, 'not-a-project'), /项目 ID 无效/);
  await assert.rejects(store.saveMemory({
    revision,
    scope: 'project',
    text: '这条记忆不应保存。'
  }, a, undefined, 'not-a-project'), /项目 ID 无效/);
  await assert.rejects(store.attachProject('not-a-project', a), /项目 ID 无效/);

  assert.equal(store.view().revision, revision);
  assert.deepEqual(store.data.projects, {});
});
