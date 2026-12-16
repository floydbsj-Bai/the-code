import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import { ProfileStore } from '../src/profile-store.mjs';
import { createRuntimeSnapshot, restoreRuntimeSnapshot } from '../src/runtime-snapshot.mjs';
import { LocalConversations, LOCAL_CONVERSATION_FILE, LOCAL_CONVERSATION_LIMITS, validateLocalConversationCache } from '../src/local-conversations.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

async function local(t, ids = ['thread-one']) {
  const root = await testDirectory(t), store = await new ProfileStore(root).init();
  const record = await store.configure({ baseUrl: 'https://fixture.example/v1', model: 'fixture-model', workspacePath: path.join(root, 'workspace') });
  for (const id of ids) await store.addThread(record, { id, modelProvider: 'bai_relay' });
  const reader = await new LocalConversations(store).init();
  t.after(() => reader.close());
  return { root, store, record, reader, file: path.join(store.profileRoot(record.id), LOCAL_CONVERSATION_FILE) };
}
async function localTwo(t) {
  const root = await testDirectory(t), store = await new ProfileStore(root).init();
  await fs.mkdir(path.join(root, 'workspace-a'), { recursive: true });
  await fs.mkdir(path.join(root, 'workspace-b'), { recursive: true });
  const a = await store.configure({ baseUrl: 'https://fixture.example/v1', model: 'fixture-model', workspacePath: path.join(root, 'workspace-a') });
  await store.addThread(a, { id: 'thread-one', modelProvider: 'bai_relay' });
  const b = await store.configure({ baseUrl: 'https://other.example/v1', model: 'other-model', workspacePath: path.join(root, 'workspace-b') });
  await store.addThread(b, { id: 'thread-two', modelProvider: 'bai_relay' });
  const reader = await new LocalConversations(store).init();
  t.after(() => reader.close());
  return { root, store, a, b, reader };
}

const message = (text, id = 'assistant-one') => ({ id, type: 'agentMessage', role: 'assistant', text });
const read = (f, threadId = 'thread-one') => f.reader.invoke('conversationRead', { profileId: f.record.id, threadId });

test('local cache and search preserve the turn identity of reused engine item ids', async t => {
  const f = await local(t);
  f.reader.observe(f.record, 'thread-one', [
    { ...message('earlier message', 'item-1'), turnId: 'old-turn' },
    { ...message('unique later needle', 'item-1'), turnId: 'new-turn' },
  ]);
  await f.reader.flush();
  const cold = await new LocalConversations(f.store).init();
  t.after(() => cold.close());
  const loaded = await cold.invoke('conversationRead', { profileId: f.record.id, threadId: 'thread-one' });
  assert.deepEqual(loaded.items.map(item => [item.id, item.turnId, item.text]), [
    ['item-1', 'old-turn', 'earlier message'], ['item-1', 'new-turn', 'unique later needle'],
  ]);
  const result = await cold.invoke('conversationSearch', { query: 'later needle' });
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].itemId, 'item-1');
  assert.equal(result.matches[0].turnId, 'new-turn');
});

test('收口2 聊天元数据按自身 projectId 取目录，存量无 projectId 回退当前项目', async t => {
  const f = await local(t);
  const projectA = f.record.projectId;
  const workspaceA = f.record.settings.workspacePath;
  assert.equal(f.record.threads[0].projectId, projectA);
  const workspaceB = path.join(f.root, 'workspace-b');
  await fs.mkdir(workspaceB);
  const record = await f.store.configure({ ...f.record.settings, workspacePath: workspaceB });
  assert.equal(record, f.record);
  assert.notEqual(record.projectId, projectA);
  const projectB = record.projectId;
  const actualB = record.settings.workspacePath;

  const checkMetadata = async (projectId, workspacePath) => {
    const catalog = await f.reader.invoke('conversationCatalog');
    const conversation = catalog.conversations.find(item => item.profileId === record.id && item.threadId === 'thread-one');
    assert.equal(conversation.projectId, projectId);
    assert.equal(conversation.workspacePath, workspacePath);
    const contents = await read(f);
    assert.equal(contents.projectId, projectId);
    assert.equal(contents.workspacePath, workspacePath);
  };
  await checkMetadata(projectA, workspaceA);

  delete record.threads[0].projectId;
  await f.store.save();
  await checkMetadata(projectB, actualB);
  const saved = JSON.parse(await fs.readFile(path.join(f.root, 'profiles.json'), 'utf8'));
  assert.equal(Object.hasOwn(saved.profiles[record.id].threads[0], 'projectId'), false);

  record.threads[0].projectId = 'missing-project';
  await f.store.save();
  await checkMetadata(projectB, actualB);
});

test('cross-profile reading remains local while another task runs and survives a cold host', async t => {
  const { host, root, settings } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const a = { profileId: host.state().profileId, threadId: host.state().activeThread };
  await host.invoke('send', { threadId: a.threadId, text: '项目甲的已观察文字', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  await host.invoke('disconnect');
  await host.invoke('configure', { ...settings, model: 'fixture-second-model' });
  await host.invoke('connect'); await host.invoke('newThread');
  const b = { profileId: host.state().profileId, threadId: host.state().activeThread };
  assert.equal(a.threadId, b.threadId, 'fixture deliberately reuses the thread ID across profiles');
  await host.invoke('send', { threadId: b.threadId, text: 'wait-for-stop', requestId: randomUUID() });
  await waitFor(() => Boolean(host.state().activeTurn));
  const before = host.state(), rpc = host.rpc, key = host.apiKey, epoch = host.connectionEpoch;
  const request = rpc.request; rpc.request = () => { throw new Error('reading must never make an RPC request'); };
  const oldQueue = host.queue; host.queue = new Promise(() => {});
  const catalog = await host.invoke('conversationCatalog');
  assert.equal(catalog.conversations.length, 2);
  assert.deepEqual(new Set(catalog.conversations.map(item => item.profileId)), new Set([a.profileId, b.profileId]));
  const contents = await host.invoke('conversationRead', a);
  assert.equal(contents.availability, 'available'); assert.equal(contents.partial, true);
  assert.match(contents.notice, /不是完整历史/);
  assert.ok(contents.items.some(item => item.text === '项目甲的已观察文字'));
  assert.ok(!contents.items.some(item => item.text === 'wait-for-stop'));
  contents.items[0].text = 'caller mutation';
  assert.ok(!(await host.invoke('conversationRead', a)).items.some(item => item.text === 'caller mutation'));
  const after = host.state();
  for (const field of ['profileId', 'activeThread', 'activeTurn', 'phase', 'approvals', 'items', 'issue', 'pendingSubmissions']) assert.deepEqual(after[field], before[field]);
  assert.equal(host.rpc, rpc); assert.equal(host.apiKey, key); assert.equal(host.connectionEpoch, epoch);
  rpc.request = request; host.queue = oldQueue;
  await host.invoke('interrupt'); await waitFor(() => !host.state().activeTurn);
  await host.close();
  const cold = await new AgentHost({ runtimeRoot: root, transportFactory: () => { throw new Error('cold reading must not start a transport'); } }).init();
  t.after(() => cold.close());
  assert.equal(cold.state().phase, 'disconnected'); assert.equal(cold.state().hasKey, false);
  assert.ok((await cold.invoke('conversationRead', a)).items.some(item => item.text === '项目甲的已观察文字'));
  const second = await cold.invoke('conversationRead', b);
  assert.ok(second.items.some(item => item.text === 'wait-for-stop'));
  assert.ok(!second.items.some(item => item.text === '项目甲的已观察文字'));
  assert.equal(cold.state().activeThread, null); assert.equal(cold.rpc, null);
  await cold.close();
});

test('uncached indexed threads are honest and reject foreign IDs, path parameters and changed ownership', async t => {
  const f = await local(t);
  const contents = await read(f);
  assert.equal(contents.availability, 'unavailable'); assert.equal(contents.reason, 'not-cached'); assert.deepEqual(contents.items, []);
  assert.match(contents.notice, /尚无.*阅读副本/);
  assert.equal((await f.reader.invoke('conversationCatalog')).conversations[0].readAvailability, 'unavailable');
  await assert.rejects(f.reader.invoke('conversationRead', { profileId: f.record.id, threadId: '../auth.json' }), /不属于/);
  await assert.rejects(f.reader.invoke('conversationRead', { profileId: f.record.id, threadId: 'foreign-thread' }), /不属于/);
  await assert.rejects(f.reader.invoke('conversationRead', { profileId: '__proto__', threadId: 'thread-one' }), /不属于/);
  await assert.rejects(f.reader.invoke('conversationRead', { profileId: f.record.id }), /有效的会话/);
  await assert.rejects(f.reader.invoke('conversationRead', { profileId: f.record.id, threadId: 'thread-one', path: '/auth.json' }), /不支持的参数/);
  await assert.rejects(f.reader.invoke('conversationCatalog', { path: '/auth.json' }), /不支持的参数/);
  await fs.writeFile(path.join(f.store.profileRoot(f.record.id), 'auth.json'), 'SYNTHETIC_FOREIGN_AUTH_MUST_NOT_BE_READ');
  assert.equal((await read(f)).availability, 'unavailable', 'local reader does not open auth/config to read an owned conversation');
  const marker = path.join(f.store.profileRoot(f.record.id), 'bai-profile.json');
  const modified = JSON.parse(await fs.readFile(marker, 'utf8')); modified.product = 'foreign';
  await fs.writeFile(marker, JSON.stringify(modified));
  await assert.rejects(read(f), /归属无效/);
});

test('stream snapshots coalesce, remove credentials before persistence and expose bounded partial content', async t => {
  const f = await local(t), secret = 'synthetic-secret-for-this-fixture-only';
  let changes = 0; f.reader.on('change', () => changes++);
  for (let i = 0; i < 100; i++) f.reader.observe(f.record, 'thread-one', [message(`${i}: ${secret}; Authorization: Bearer synthetic-bearer; api_key=synthetic-key`)], [secret]);
  assert.equal(f.reader.pending.size, 1); assert.equal(changes, 0);
  await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
  const projected = await read(f);
  assert.ok(!JSON.stringify(projected).includes(secret)); assert.ok(!JSON.stringify(projected).includes('synthetic-bearer')); assert.ok(!JSON.stringify(projected).includes('synthetic-key'));
  await f.reader.flush(); assert.equal(changes, 1);
  const serialized = await fs.readFile(f.file, 'utf8');
  assert.match(serialized, /99:/); assert.ok(!serialized.includes(secret));
  const items = Array.from({ length: LOCAL_CONVERSATION_LIMITS.items + 20 }, (_, i) => ({ ...message('中文'.repeat(LOCAL_CONVERSATION_LIMITS.text), `item-${i}`),
    output: '输出'.repeat(LOCAL_CONVERSATION_LIMITS.text), apiKey: 'raw-object-field-must-be-discarded', arguments: { dangerous: 'raw-tool-arguments-must-be-discarded' } }));
  f.reader.observe(f.record, 'thread-one', items, []); await f.reader.flush();
  const bounded = await read(f), file = await fs.readFile(f.file);
  assert.equal(bounded.truncated, true); assert.ok(bounded.items.length < LOCAL_CONVERSATION_LIMITS.items);
  assert.ok(file.length <= LOCAL_CONVERSATION_LIMITS.profileBytes);
  assert.ok(!file.includes(Buffer.from('raw-object-field-must-be-discarded'))); assert.ok(!file.includes(Buffer.from('raw-tool-arguments-must-be-discarded')));
  assert.ok(bounded.items.every(item => item.text.length <= LOCAL_CONVERSATION_LIMITS.text));
  validateLocalConversationCache(JSON.parse(file), f.record);
});

test('structured execution records retain text, plans and file kinds without replaying tools', async t => {
  const f = await local(t);
  const items = [
    { id: 'command', type: 'commandExecution', text: 'node check', command: 'node check', cwd: '/fixture', output: '通过', status: 'completed', exitCode: 0, durationMs: 23 },
    { id: 'files', type: 'fileChange', status: 'completed', changes: [{ path: '旧.txt', kind: { type: 'update', move_path: '新.txt' }, diff: '-旧\n+新' }] },
    { id: 'plan', type: 'turnPlan', explanation: '本机夹具', plan: [{ step: '核对', status: 'completed' }], status: 'completed' },
  ];
  f.reader.observe(f.record, 'thread-one', items); await f.reader.flush();
  const cold = await new LocalConversations(f.store).init(); t.after(() => cold.close());
  const result = await cold.invoke('conversationRead', { profileId: f.record.id, threadId: 'thread-one' });
  assert.deepEqual(result.items, items.map(item => ({ ...item, role: 'activity' })));
  const changed = JSON.parse(await fs.readFile(f.file)); changed.entries[0].items[0].arguments = { forbidden: true };
  assert.throws(() => validateLocalConversationCache(changed, f.record), /无效/);
});

test('cache I/O failure stays visible in legacy JSON mode, while primaryDb sole-writer mode skips bai-local-read.json entirely', async t => {
  // 1. Legacy mode without primaryDb: cache I/O failure stays visible and preserves existing object on disk.
  const f = await local(t);
  await fs.mkdir(f.file);
  f.reader.observe(f.record, 'thread-one', [message('旧版缓存失败测试')]);
  await f.reader.flush();
  assert.match(f.reader.view().error, /执行任务不受影响/);
  assert.equal((await fs.lstat(f.file)).isDirectory(), true);
  await fs.rmdir(f.file);
  f.reader.observe(f.record, 'thread-one', [message('障碍清除后可恢复写入')]);
  await f.reader.flush();
  assert.equal(f.reader.view().error, null);
  assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8')).entries.length, 1);

  // 2. V3 SQLite sole-writer mode (AgentHost with primaryDb): NEVER creates or writes bai-local-read.json,
  //    even during live turns, flushes, or conversationDelete — while preserving read-only legacy fallback.
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const legacyFile = path.join(host.store.profileRoot(host.state().profileId), LOCAL_CONVERSATION_FILE);
  await fs.mkdir(legacyFile);
  const result = await host.invoke('send', { threadId: host.state().activeThread, text: '单库模式不写旧缓存文件', requestId: randomUUID() });
  assert.ok(result.turnId); await waitFor(() => !host.state().activeTurn);
  await host.localConversations.flush();
  assert.equal(host.state().localConversations.error, null);
  assert.equal(host.state().lastError, null);
  assert.ok(host.state().items.some(item => item.text === '夹具中文答复 1'));
  assert.equal((await fs.lstat(legacyFile)).isDirectory(), true, 'primaryDb mode must leave legacy path untouched');
  await fs.rmdir(legacyFile);
  host.localConversations.observe(host.store.selected, host.state().activeThread, [...host.state().items], host.secrets());
  await host.localConversations.flush();
  await assert.rejects(fs.stat(legacyFile), { code: 'ENOENT' }, 'primaryDb mode must NEVER create bai-local-read.json');
  const readBack = await host.invoke('conversationRead', { profileId: host.state().profileId, threadId: host.state().activeThread });
  assert.equal(readBack.availability, 'available');
  assert.ok(readBack.items.some(item => item.text === '夹具中文答复 1'));

  // 3. One-time read-only recovery from pre-existing legacy bai-local-read.json + deleteConversation does not rewrite it.
  const legacyOnlyThread = 'legacy-readonly-thread-01';
  const record = host.store.selected;
  await host.store.addThread(record, { id: legacyOnlyThread, modelProvider: 'bai_relay' });
  const legacyPayload = JSON.stringify({
    schema: 1,
    product: 'bai-independent-local-read',
    profileId: record.id,
    entries: [{
      threadId: legacyOnlyThread,
      observedAt: '2026-12-01T00:00:00.000Z',
      truncated: false,
      items: [{ id: 'leg-1', type: 'agentMessage', role: 'assistant', text: '旧缓存一次性只读回捞内容' }],
    }],
  }, null, 2) + '\n';
  await fs.writeFile(legacyFile, legacyPayload, 'utf8');
  host.localConversations.profiles.delete(record.id);
  const recovered = await host.invoke('conversationRead', { profileId: record.id, threadId: legacyOnlyThread });
  assert.equal(recovered.availability, 'available');
  assert.equal(recovered.items[0].text, '旧缓存一次性只读回捞内容');
  await host.invoke('conversationDelete', { profileId: record.id, threadId: legacyOnlyThread });
  assert.equal(await fs.readFile(legacyFile, 'utf8'), legacyPayload, 'deleteConversation in primaryDb mode must NOT rewrite bai-local-read.json');
});

test('hard links and linked profile directories cannot become local reading sources', async t => {
  const f = await local(t);
  f.reader.observe(f.record, 'thread-one', [message('own snapshot')]); await f.reader.flush();
  const outside = path.join(f.root, 'outside-cache.json'); await fs.rename(f.file, outside); await fs.link(outside, f.file);
  const contents = await read(f); assert.equal(contents.availability, 'unavailable'); assert.equal(contents.reason, 'cache-error');
  assert.ok(!JSON.stringify(contents.items).includes('own snapshot'));
  f.reader.observe(f.record, 'thread-one', [message('must not overwrite linked target')]); await f.reader.flush();
  assert.match(await fs.readFile(outside, 'utf8'), /own snapshot/);
  assert.ok(!(await fs.readFile(outside, 'utf8')).includes('must not overwrite'));
  await fs.unlink(f.file);
  const profileRoot = f.store.profileRoot(f.record.id), moved = path.join(f.root, 'moved-profile'); await fs.rename(profileRoot, moved);
  await fs.symlink(moved, profileRoot, 'junction');
  await assert.rejects(read(f), /链接|联接/);
});

test('corrupt and externally changed cache files remain intact, and all-profile pending review is visible', async t => {
  const f = await local(t, ['thread-one', 'thread-old']);
  f.reader.observe(f.record, 'thread-one', [message('original')]); await f.reader.flush();
  f.record.submissions = { fixture: { threadId: 'thread-old', status: 'uncertain', reviewRequired: true } };
  const catalog = await f.reader.invoke('conversationCatalog');
  assert.equal(catalog.conversations.find(item => item.threadId === 'thread-old').pendingReview, true);
  await fs.writeFile(f.file, '{"broken":');
  f.reader.observe(f.record, 'thread-one', [message('in-memory remains readable')]); await f.reader.flush();
  assert.equal(await fs.readFile(f.file, 'utf8'), '{"broken":'); assert.match(f.reader.view().error, /保留原文件/);
  const cold = await new LocalConversations(f.store).init(); t.after(() => cold.close());
  const result = await cold.invoke('conversationRead', { profileId: f.record.id, threadId: 'thread-one' });
  assert.equal(result.availability, 'unavailable'); assert.equal(result.reason, 'cache-error');
  cold.observe(f.record, 'thread-one', [message('cannot replace corrupt file')]); await cold.flush();
  assert.equal(await fs.readFile(f.file, 'utf8'), '{"broken":');
});

test('per-profile retention evicts older snapshots with an honest unavailable result', async t => {
  const ids = Array.from({ length: LOCAL_CONVERSATION_LIMITS.threads + 3 }, (_, i) => `thread-${i}`);
  const f = await local(t, ids);
  for (let i = 0; i < ids.length; i++) {
    f.reader.observe(f.record, ids[i], [message(`fragment-${i}`)]);
    // Deterministic observation times make the retention boundary explicit.
    f.reader.pending.get(`${f.record.id}/${ids[i]}`).observedAt = new Date(1700000000000 + i).toISOString();
    if (i % 16 === 15) await f.reader.flush();
  }
  await f.reader.flush();
  assert.equal(JSON.parse(await fs.readFile(f.file)).entries.length, LOCAL_CONVERSATION_LIMITS.threads);
  assert.equal((await read(f, ids[0])).availability, 'unavailable');
  assert.equal((await read(f, ids.at(-1))).availability, 'available');
  assert.equal((await f.reader.invoke('conversationCatalog')).conversations.length, ids.length, 'retention never deletes thread metadata');
});

test('bounded Unicode snapshots survive offline runtime backup and restore, with cache ownership validated', async t => {
  const base = await testDirectory(t), runtime = path.join(base, 'runtime'), workspace = path.join(base, 'project');
  await fs.mkdir(workspace);
  const store = await new ProfileStore(runtime).init();
  const record = await store.configure({ baseUrl: 'https://fixture.example/v1', model: 'fixture-model', workspacePath: workspace });
  await store.addThread(record, { id: 'thread-backup', modelProvider: 'bai_relay' });
  const folder = path.join(store.profileRoot(record.id), 'sessions', '2026', '10', '23'); await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'rollout-fixture.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'thread-backup', model_provider: 'bai_relay', cwd: workspace } }) + '\n');
  const reader = await new LocalConversations(store).init();
  // Emoji straddle the UTF-16 character boundary and must still round-trip.
  reader.observe(record, 'thread-backup', [message('中'.repeat(LOCAL_CONVERSATION_LIMITS.text - 1) + '😀')]); await reader.close();
  const snapshotRoot = path.join(base, 'snapshot'), destination = path.join(base, 'restored');
  const result = await createRuntimeSnapshot({ runtimeRoot: runtime, destination: snapshotRoot });
  assert.ok(result.manifest.files.some(file => file.path === `profiles/${record.id}/${LOCAL_CONVERSATION_FILE}`));
  await restoreRuntimeSnapshot({ snapshotRoot, destination });
  const restored = await new ProfileStore(destination).init(), cold = await new LocalConversations(restored).init();
  const contents = await cold.invoke('conversationRead', { profileId: record.id, threadId: 'thread-backup' });
  assert.equal(contents.availability, 'available'); assert.equal(contents.truncated, true); assert.equal(contents.items[0].text.isWellFormed(), true);
  await cold.close();
  const file = path.join(store.profileRoot(record.id), LOCAL_CONVERSATION_FILE), invalid = JSON.parse(await fs.readFile(file));
  invalid.entries[0].threadId = 'foreign-thread'; await fs.writeFile(file, JSON.stringify(invalid));
  await assert.rejects(createRuntimeSnapshot({ runtimeRoot: runtime, destination: path.join(base, 'invalid-snapshot') }), /无效/);
  assert.equal((await fs.readFile(path.join(destination, 'profiles', record.id, LOCAL_CONVERSATION_FILE), 'utf8')).includes('foreign-thread'), false);
});

test('a synchronous observation flood has a fixed backlog and an explicit preservation warning', async t => {
  const ids = Array.from({ length: LOCAL_CONVERSATION_LIMITS.pendingThreads + 4 }, (_, i) => `burst-${i}`), f = await local(t, ids);
  for (const id of ids) f.reader.observe(f.record, id, [message(id)]);
  assert.equal(f.reader.pending.size, LOCAL_CONVERSATION_LIMITS.pendingThreads);
  assert.ok(f.reader.observed.size <= LOCAL_CONVERSATION_LIMITS.pendingThreads * 2);
  assert.match(f.reader.view().error, /较早片段未保存/);
  await f.reader.flush();
  assert.equal((await read(f, ids[0])).availability, 'unavailable');
  assert.equal((await read(f, ids.at(-1))).availability, 'available');
  assert.ok((await fs.stat(f.file)).size <= LOCAL_CONVERSATION_LIMITS.profileBytes);
});

test('oversized on-disk caches fail before loading and repeated reads do not churn state', async t => {
  const f = await local(t);
  await fs.writeFile(f.file, ''); await fs.truncate(f.file, LOCAL_CONVERSATION_LIMITS.profileBytes + 1);
  const cold = await new LocalConversations(f.store).init();
  let changes = 0; cold.on('change', () => changes++);
  for (let i = 0; i < 3; i++) {
    const result = await cold.invoke('conversationRead', { profileId: f.record.id, threadId: 'thread-one' });
    assert.equal(result.availability, 'unavailable'); assert.equal(result.reason, 'cache-error');
  }
  assert.equal(changes, 0);
  cold.observe(f.record, 'thread-one', [message('must preserve original oversized file')]); await cold.close();
  assert.equal((await fs.stat(f.file)).size, LOCAL_CONVERSATION_LIMITS.profileBytes + 1);
});

test('cache stats contract matches the settings UI call shape and consumed fields', async t => {
  const f = await localTwo(t);
  f.reader.observe(f.a, 'thread-one', [message('甲档案的副本内容')]);
  f.reader.observe(f.b, 'thread-two', [message('乙档案的副本内容')]);
  await f.reader.flush();
  // The settings page invokes with no parameters and renders totals plus a
  // per-profile breakdown, so the result must carry exactly those fields.
  const stats = await f.reader.invoke('conversationCacheStats', {});
  assert.equal(stats.profiles.length, 2);
  assert.equal(stats.totalEntries, 2);
  assert.ok(stats.totalBytes > 0);
  for (const profile of stats.profiles) {
    assert.equal(typeof profile.profileId, 'string');
    assert.equal(typeof profile.entries, 'number');
    assert.equal(typeof profile.bytes, 'number');
  }
  assert.equal(stats.profiles.reduce((sum, profile) => sum + profile.entries, 0), stats.totalEntries);
  assert.equal(stats.profiles.reduce((sum, profile) => sum + profile.bytes, 0), stats.totalBytes);
  await assert.rejects(f.reader.invoke('conversationCacheStats', { profileId: f.a.id }), /不支持的参数/);
});

test('cache clear accepts the UI per-profile shape and keeps the no-arg clear-all shape', async t => {
  const f = await localTwo(t);
  f.reader.observe(f.a, 'thread-one', [message('甲档案的副本内容')]);
  f.reader.observe(f.b, 'thread-two', [message('乙档案的副本内容')]);
  await f.reader.flush();
  // The settings page passes the current profileId: only that profile clears.
  const afterOne = await f.reader.invoke('conversationCacheClear', { profileId: f.a.id });
  assert.equal(afterOne.profiles.find(profile => profile.profileId === f.a.id).entries, 0);
  assert.equal(afterOne.profiles.find(profile => profile.profileId === f.b.id).entries, 1);
  assert.equal(afterOne.totalEntries, 1);
  assert.equal((await f.reader.invoke('conversationRead', { profileId: f.a.id, threadId: 'thread-one' })).availability, 'unavailable');
  assert.equal((await f.reader.invoke('conversationRead', { profileId: f.b.id, threadId: 'thread-two' })).availability, 'available');
  await assert.rejects(f.reader.invoke('conversationCacheClear', { profileId: 'p-000000000000000000000000' }), /不属于/);
  await assert.rejects(f.reader.invoke('conversationCacheClear', { profileId: f.b.id, extra: true }), /不支持的参数/);
  // No argument still clears every profile.
  const afterAll = await f.reader.invoke('conversationCacheClear', {});
  assert.equal(afterAll.totalEntries, 0);
  assert.ok(afterAll.profiles.every(profile => profile.entries === 0));
});

test('known relay keys cannot leak through newly generated titles after a cold restart', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings); await host.invoke('connect'); await host.invoke('newThread');
  const identity = { profileId: host.state().profileId, threadId: host.state().activeThread };
  await host.invoke('send', { threadId: identity.threadId, text: `${settings.apiKey} 是合成测试凭据`, requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn); await host.close();
  assert.ok(!(await fs.readFile(path.join(root, 'profiles.json'), 'utf8')).includes(settings.apiKey));
  const cold = await new AgentHost({ runtimeRoot: root, transportFactory: () => { throw new Error('no engine during reading'); } }).init();
  const catalog = await cold.invoke('conversationCatalog'), contents = await cold.invoke('conversationRead', identity);
  assert.ok(!JSON.stringify(catalog).includes(settings.apiKey)); assert.ok(!JSON.stringify(contents).includes(settings.apiKey));
  await cold.close();
});

test('search contract matches the sidebar UI call shape and consumed hit fields', async t => {
  const f = await local(t);
  f.reader.observe(f.record, 'thread-one', [message('独特的检索词出现在这段副本里')]);
  await f.reader.flush();
  // The sidebar invokes with { query } only and renders result.matches; every
  // field the hit row and its click-to-locate handler consume must be present.
  const result = await f.reader.invoke('conversationSearch', { query: '独特的检索词' });
  assert.equal(result.matches.length, 1);
  const [match] = result.matches;
  for (const field of ['profileId', 'threadId', 'title', 'workspacePath', 'model', 'host', 'itemId', 'snippet']) assert.ok(field in match, field);
  assert.equal(match.profileId, f.record.id);
  assert.equal(match.threadId, 'thread-one');
  assert.equal(match.itemId, 'assistant-one');
  assert.match(match.snippet, /独特的检索词/);
  // The host keeps rejecting extra parameters; the UI no longer sends limit.
  await assert.rejects(f.reader.invoke('conversationSearch', { query: '独特的检索词', limit: 20 }), /不支持的参数/);
});
