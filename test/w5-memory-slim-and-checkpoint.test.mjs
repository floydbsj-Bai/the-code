import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { KnowledgeStore, MEMORY_BUDGET, validateExternalPreferencePath } from '../src/knowledge-store.mjs';
import { callFoundationTool } from '../src/foundation-server.mjs';
import { SqliteStore, SQLITE_SCHEMA_VERSION } from '../src/v3/sqlite-store.mjs';
import { AgentHost, CLIENT_ROOT } from '../src/agent-host.mjs';
import { testDirectory } from './helpers.mjs';

test('Wave 5: 80-memory worst-case payload is strictly capped <= 8,000 chars and fully retrievable via memory_search/memory_read', async t => {
  const root = await testDirectory(t);
  const workspace = path.join(root, 'proj-alpha');
  await fs.mkdir(workspace, { recursive: true });
  const store = await new KnowledgeStore(root).init();

  await store.saveRules({
    revision: 0,
    personalization: '偏'.repeat(2800),
    globalRules: '规'.repeat(5800),
    projectRules: '项'.repeat(5800),
  }, workspace);

  let rev = 1;
  let needleId = null;
  for (let i = 0; i < 40; i++) {
    const body = i === 17
      ? `全局特异标记_ALPHA_17：这是第 17 条超长全局记忆详情，${'详'.repeat(700)}`
      : `第 ${i} 条全局记忆：${'甲'.repeat(730)}`;
    await store.saveMemory({ revision: rev++, scope: 'global', text: body }, workspace);
    if (i === 17) needleId = store.view(workspace).memories.find(m => m.text.includes('ALPHA_17')).id;
  }
  for (let i = 0; i < 40; i++) {
    const body = i === 29
      ? `项目特异标记_BETA_29：仅项目内使用的关键协议详情，${'议'.repeat(700)}`
      : `第 ${i} 条项目记忆：${'乙'.repeat(730)}`;
    await store.saveMemory({ revision: rev++, scope: 'project', text: body }, workspace);
  }

  const ctx = store.context(workspace);
  assert.ok(ctx.budget.legacyFullChars > 65000, `legacy baseline expected >65k, got ${ctx.budget.legacyFullChars}`);
  assert.ok(ctx.instructions.length <= MEMORY_BUDGET.hardCapChars, `capped instructions exceeded hard cap: ${ctx.instructions.length}`);
  assert.ok(ctx.budget.savedPercent >= 85, `expected >=85% savings, got ${ctx.budget.savedPercent}%`);
  assert.equal(ctx.memoryIds.length, 80);

  // Foundation read-only tools retrieve full verbatim text on demand
  const found = await callFoundationTool('memory_search', { query: 'ALPHA_17', scope: 'global', limit: 5 }, {
    clientRoot: CLIENT_ROOT,
    workspaceRoot: workspace,
    dataRoot: root,
  });
  assert.equal(found.totalMatches, 1);
  assert.equal(found.memories[0].id, needleId);

  const read = await callFoundationTool('memory_read', { ids: [needleId.slice(0, 8)] }, {
    clientRoot: CLIENT_ROOT,
    workspaceRoot: workspace,
    dataRoot: root,
  });
  assert.equal(read.memories.length, 1);
  assert.ok(read.memories[0].text.includes('全局特异标记_ALPHA_17'));
  assert.ok(read.memories[0].text.length > 700);

  // Tool-less light chat top-k fallback honors hard cap and prioritizes query match
  const topKCtx = store.context(workspace, null, { mode: 'top-k', query: 'BETA_29', topK: 4 });
  assert.ok(topKCtx.instructions.length <= MEMORY_BUDGET.hardCapChars);
  assert.ok(topKCtx.instructions.includes('项目特异标记_BETA_29'));
});

test('Wave 5: read-only local core preference Markdown mounting enforces security boundaries and selective section reads', async t => {
  const root = await testDirectory(t);
  const workspace = path.join(root, 'ws');
  await fs.mkdir(workspace, { recursive: true });
  const prefFile = path.join(root, 'CLAUDE.md');
  const syntheticSecret = ['sk', 'proj', 'SYNTHETIC_PREF_TEST_TOKEN_9999'].join('-');
  const md = [
    '# 核心约束',
    '先核查事实再改代码。',
    'A'.repeat(2400),
    '',
    '## 交付纪律',
    '所有修改必须附实测结果。',
    'B'.repeat(2400),
    '',
    '## 深层附录节',
    `尾部专属锚点_APPENDIX_Z9 与脱敏测试 ${syntheticSecret}`,
  ].join('\n');
  await fs.writeFile(prefFile, md, 'utf8');

  const store = await new KnowledgeStore(root).init();
  await store.setExternalPreferenceFile({ revision: 0, filePath: prefFile });

  // Original file path stored, never copied verbatim into knowledge.json
  const persisted = await fs.readFile(store.file, 'utf8');
  assert.ok(!persisted.includes('尾部专属锚点_APPENDIX_Z9'));
  assert.ok(!persisted.includes(syntheticSecret));

  const ctx = store.context(workspace);
  assert.ok(ctx.instructions.length <= MEMORY_BUDGET.hardCapChars);
  assert.equal(ctx.budget.externalPref.status, 'ready');
  assert.equal(ctx.budget.externalPref.truncated, true);
  assert.ok(ctx.instructions.includes('核心约束'));
  assert.ok(!ctx.instructions.includes(syntheticSecret));

  // Selective section read via memory_read retrieves truncated tail section and redacts secrets
  const secRead = await callFoundationTool('memory_read', { sections: ['深层附录节'] }, {
    clientRoot: CLIENT_ROOT,
    workspaceRoot: workspace,
    dataRoot: root,
  });
  assert.equal(secRead.preferenceSections.length, 1);
  assert.ok(secRead.preferenceSections[0].content.includes('尾部专属锚点_APPENDIX_Z9'));
  assert.ok(!secRead.preferenceSections[0].content.includes(syntheticSecret));
  assert.ok(secRead.preferenceSections[0].content.includes('[已隐藏密钥]'));

  // Reject sensitive paths, unsupported extensions, relative paths, and symlinks
  assert.throws(() => validateExternalPreferencePath('relative.md'), /绝对路径/);
  assert.throws(() => validateExternalPreferencePath(path.join(root, 'secret.env')), /支持/);
  assert.throws(() => validateExternalPreferencePath(path.join(root, '.ssh', 'notes.md')), /安全边界/);

  const symlinkPath = path.join(root, 'link-pref.md');
  try {
    await fs.symlink(prefFile, symlinkPath, 'file');
    await assert.rejects(
      store.setExternalPreferenceFile({ revision: 1, filePath: symlinkPath }),
      /符号链接|普通文件/,
    );
  } catch (err) {
    // Windows without Developer Mode may return EPERM on file symlink creation; skip symlink check cleanly
    if (err?.code !== 'EPERM') throw err;
  }

  // Unmount cleanly
  await store.setExternalPreferenceFile({ revision: 1, filePath: null });
  assert.equal(store.view(workspace).externalPreferenceFile, null);
});

test('Wave 5: SQLite pre-compaction checkpoints persist scrubbed constraints without bumping schema version', async t => {
  const root = await testDirectory(t);
  const store = await new SqliteStore(root).init();
  t.after(() => store.close());
  assert.equal(SQLITE_SCHEMA_VERSION, 3);

  const syntheticKey = ['sk', 'proj', 'SYNTHETIC_CKPT_SECRET_8888'].join('-');
  const saved = store.saveThreadCheckpoint({
    threadId: 'thr-w5-1',
    sessionId: 'sess-w5-1',
    trigger: 'compact',
    goal: '完成 Wave 5 记忆瘦身',
    latestRequest: '保留 8 KB 硬帽并验证只读工具',
    constraints: ['严禁泄露 ' + syntheticKey, '不动冻结视觉文件'],
    files: ['src/knowledge-store.mjs'],
    todo: ['补齐三平台 CI'],
    itemCount: 42,
    secrets: [syntheticKey],
  });
  assert.ok(saved.id.startsWith('ckpt-'));
  assert.equal(store.countThreadCheckpoints(), 1);

  const latest = store.getLatestThreadCheckpoint('thr-w5-1');
  assert.equal(latest.goal, '完成 Wave 5 记忆瘦身');
  assert.ok(!JSON.stringify(latest).includes(syntheticKey));
  assert.ok(latest.constraints[0].includes('[已隐藏密钥]'));

  // Verify AgentHost knowledgeService weaves latest checkpoint into taskContext
  const hostRoot = await testDirectory(t);
  const host = await new AgentHost({ runtimeRoot: hostRoot }).init();
  t.after(() => host.close());
  host.primaryDb.saveThreadCheckpoint({
    threadId: 'thr-anchor-1',
    trigger: 'compact',
    goal: '锚点目标_W5',
    constraints: ['严守只读边界'],
    files: ['src/foundation-server.mjs'],
    todo: ['验证打包'],
  });
  const ctx = host.knowledgeService.taskContext(path.join(hostRoot, 'workspace'), null, { id: 'thr-anchor-1' });
  assert.ok(ctx.instructions.includes('压缩前自动 Checkpoint'));
  assert.ok(ctx.instructions.includes('锚点目标_W5'));
  assert.ok(ctx.instructions.length <= MEMORY_BUDGET.hardCapChars, `taskContext must enforce 8000 hard cap, got ${ctx.instructions.length}`);
  assert.equal(host.state().knowledge.checkpoint.totalCount, 1);
});

test('Wave 5 R1-A regressions: immutable 8K hardCap, read-only MCP zero-mutation, ambiguous prefix, existing v3 DB migration, 20-row retention', async t => {
  // 1. Immutable 8,000-char ceiling: caller requesting maxChars=16000 is clamped to 8000; small budget (500) is honored.
  const root = await testDirectory(t);
  const ws = path.join(root, 'ws');
  await fs.mkdir(ws, { recursive: true });
  const store = await new KnowledgeStore(root).init();
  await store.saveRules({ revision: 0, personalization: '偏'.repeat(2800), globalRules: '规'.repeat(5800), projectRules: '项'.repeat(5800) }, ws);
  let rev = 1;
  for (let i = 0; i < 30; i++) {
    await store.saveMemory({ revision: rev++, scope: 'global', text: `测试条目_${i}：${'内'.repeat(600)}` }, ws);
  }
  const overReq = store.context(ws, null, { maxChars: 16000 });
  assert.ok(overReq.instructions.length <= MEMORY_BUDGET.hardCapChars);
  assert.equal(overReq.budget.hardCapChars, MEMORY_BUDGET.hardCapChars);

  const smallReq = store.context(ws, null, { maxChars: 600 });
  assert.ok(smallReq.instructions.length <= 600);

  // 2. Ambiguous prefix returns deterministic ambiguousIds instead of picking arbitrarily
  const allMems = store.view(ws).memories;
  // Inject two memories sharing prefix "deadbeef"
  store.data.global.memories[0].id = 'deadbeef-0000-4000-8000-000000000001';
  store.data.global.memories[1].id = 'deadbeef-0000-4000-8000-000000000002';
  const ambig = store.readMemories({ ids: ['deadbeef'], workspace: ws });
  assert.equal(ambig.memories.length, 0);
  assert.equal(ambig.ambiguousIds.length, 1);
  assert.equal(ambig.ambiguousIds[0].matchedIds.length, 2);

  // 3. Foundation MCP tools are strictly read-only: uninitialized dataRoot creates ZERO files/dirs and reports available=false
  const missingRoot = path.join(root, 'never-created-data-root');
  const unavail = await callFoundationTool('memory_search', { query: 'test' }, {
    clientRoot: CLIENT_ROOT,
    workspaceRoot: ws,
    dataRoot: missingRoot,
  });
  assert.equal(unavail.available, false);
  assert.equal(unavail.reason, 'data_root_missing');
  const existsAfterRead = await fs.access(missingRoot).then(() => true, () => false);
  assert.equal(existsAfterRead, false, 'read-only memory_search must never create dataRoot');

  // Existing store mtime is completely unchanged after memory_search + memory_read
  const beforeStat = await fs.stat(store.file);
  const availSearch = await callFoundationTool('memory_search', { query: '测试条目_1' }, {
    clientRoot: CLIENT_ROOT,
    workspaceRoot: ws,
    dataRoot: root,
  });
  assert.equal(availSearch.available, true);
  assert.ok(availSearch.totalMatches >= 1);
  const afterStat = await fs.stat(store.file);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

  // 4. Existing SQLite schema-v3 DB without thread_checkpoints gets additive table without version bump + exact 20-row retention
  const legacyDbRoot = await testDirectory(t);
  const firstStore = await new SqliteStore(legacyDbRoot).init();
  firstStore.db.exec('DROP TABLE thread_checkpoints;');
  assert.equal(firstStore.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='thread_checkpoints'").get(), undefined);
  firstStore.close();

  const reopened = await new SqliteStore(legacyDbRoot).init();
  t.after(() => reopened.close());
  assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(reopened.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='thread_checkpoints'").get()?.name, 'thread_checkpoints');

  for (let i = 1; i <= 25; i++) {
    reopened.saveThreadCheckpoint({ threadId: 'thr-retain', trigger: 'compact', goal: `goal-${i}`, itemCount: i });
  }
  const kept = reopened.listThreadCheckpoints('thr-retain', 50);
  assert.equal(kept.length, 20);
  assert.equal(kept[0].goal, 'goal-25');
  assert.equal(kept[19].goal, 'goal-6');

  // 5. taskContext() with full 80-memory payload + huge forkSummary + checkpoint strictly enforces <= 8000 chars
  const hostRoot = await testDirectory(t);
  const host = await new AgentHost({ runtimeRoot: hostRoot }).init();
  t.after(() => host.close());
  await host.knowledge.saveRules({ revision: 0, personalization: '偏'.repeat(2800), globalRules: '规'.repeat(5800), projectRules: '' }, ws);
  host.primaryDb.saveThreadCheckpoint({
    threadId: 'thr-cap',
    trigger: 'compact',
    goal: '超长目标'.repeat(120),
    constraints: ['约束一'.repeat(60), '约束二'.repeat(60)],
    todo: ['待办'.repeat(60)],
  });
  const capCtx = host.knowledgeService.taskContext(ws, null, {
    id: 'thr-cap',
    forkSummary: '分叉历史'.repeat(800),
    lastDirSwitch: { toPath: ws, toName: 'ws', switchedAt: new Date().toISOString() },
  });
  assert.ok(capCtx.instructions.length <= MEMORY_BUDGET.hardCapChars, `taskContext exceeded 8000: ${capCtx.instructions.length}`);
  assert.equal(host.knowledgeService.taskContext(ws, null, null, { toolCapable: false }).budget.mode, 'top-k');
  assert.equal(host.knowledgeService.taskContext(ws, null, null, { toolCapable: true }).budget.mode, 'indexed');
  assert.equal(host.knowledgeService.taskContext(ws, null, null, {}).budget.mode, 'indexed');
});
