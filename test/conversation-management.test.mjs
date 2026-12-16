import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ProfileStore } from '../src/profile-store.mjs';
import { LocalConversations, LOCAL_CONVERSATION_FILE } from '../src/local-conversations.mjs';
import { testDirectory } from './helpers.mjs';

async function local(t, ids = ['thread-one', 'thread-two']) {
  const root = await testDirectory(t), store = await new ProfileStore(root).init();
  const record = await store.configure({ baseUrl: 'https://fixture.example/v1', model: 'fixture-model', workspacePath: path.join(root, 'workspace') });
  for (const id of ids) await store.addThread(record, { id, modelProvider: 'bai_relay' });
  const reader = await new LocalConversations(store).init();
  t.after(() => reader.close());
  return { root, store, record, reader, file: path.join(store.profileRoot(record.id), LOCAL_CONVERSATION_FILE) };
}
const message = (text, id = 'assistant-one') => ({ id, type: 'agentMessage', role: 'assistant', text });
const catalog = f => f.reader.invoke('conversationCatalog');
const update = (f, threadId, changes) => f.reader.invoke('conversationUpdate', { profileId: f.record.id, threadId, ...changes });

test('conversation update renames, pins and archives with persistence', async t => {
  const f = await local(t);
  const renamed = await update(f, 'thread-two', { title: '  重要会话  ' });
  assert.equal(renamed.title, '重要会话');
  await update(f, 'thread-two', { pinned: true });
  await update(f, 'thread-one', { archived: true });
  const rows = (await catalog(f)).conversations;
  assert.deepEqual(rows.map(row => row.threadId), ['thread-two', 'thread-one'], 'pinned conversations sort first');
  assert.equal(rows[0].pinned, true); assert.equal(rows[0].archived, false);
  assert.equal(rows[1].archived, true); assert.equal(rows[1].pinned, false);
  const saved = JSON.parse(await fs.readFile(path.join(f.root, 'profiles.json'), 'utf8'));
  const threads = saved.profiles[f.record.id].threads;
  assert.equal(threads.find(item => item.id === 'thread-two').title, '重要会话');
  assert.equal(threads.find(item => item.id === 'thread-two').pinned, true);
  assert.equal(threads.find(item => item.id === 'thread-one').archived, true);
  await update(f, 'thread-two', { pinned: false });
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'profiles.json'), 'utf8')).profiles[f.record.id].threads.find(item => item.id === 'thread-two').pinned, undefined);
  await assert.rejects(update(f, 'thread-one', { title: '   ' }), /不能为空/);
  await assert.rejects(update(f, 'thread-one', { title: 'x', bogus: 1 }), /不支持的参数/);
  await assert.rejects(f.reader.invoke('conversationUpdate', { profileId: f.record.id, threadId: 'foreign', title: 'x' }), /不属于/);
});

test('conversation delete removes the index entry and its reading copy only', async t => {
  const f = await local(t);
  f.reader.observe(f.record, 'thread-one', [message('要删除的会话内容')]);
  f.reader.observe(f.record, 'thread-two', [message('保留的会话内容')]);
  await f.reader.flush();
  const result = await f.reader.invoke('conversationDelete', { profileId: f.record.id, threadId: 'thread-one' });
  assert.equal(result.deleted, true);
  assert.deepEqual((await catalog(f)).conversations.map(row => row.threadId), ['thread-two']);
  await assert.rejects(f.reader.invoke('conversationRead', { profileId: f.record.id, threadId: 'thread-one' }), /不属于/);
  const kept = await f.reader.invoke('conversationRead', { profileId: f.record.id, threadId: 'thread-two' });
  assert.equal(kept.availability, 'available');
  assert.ok(kept.items.some(item => item.text === '保留的会话内容'));
  const cache = JSON.parse(await fs.readFile(f.file, 'utf8'));
  assert.deepEqual(cache.entries.map(entry => entry.threadId), ['thread-two']);
  await assert.rejects(f.reader.invoke('conversationDelete', { profileId: f.record.id, threadId: 'thread-one' }), /不属于/);
});

test('conversation search finds cached content with a snippet and rejects short queries', async t => {
  const f = await local(t);
  f.reader.observe(f.record, 'thread-one', [message('这是一段包含独特关键词紫色河马的回复内容，用于全文搜索验证。')]);
  f.reader.observe(f.record, 'thread-two', [message('无关内容')]);
  await f.reader.flush();
  const { matches } = await f.reader.invoke('conversationSearch', { query: '紫色河马' });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].threadId, 'thread-one');
  assert.equal(matches[0].itemId, 'assistant-one');
  assert.match(matches[0].snippet, /紫色河马/);
  assert.ok(matches[0].matchCount >= 1);
  assert.deepEqual((await f.reader.invoke('conversationSearch', { query: '不存在的词' })).matches, []);
  await assert.rejects(f.reader.invoke('conversationSearch', { query: '紫' }), /2 到 200/);
  await assert.rejects(f.reader.invoke('conversationSearch', { query: '河马', extra: 1 }), /不支持的参数/);
});

test('cache stats and clear report and remove the local reading copies', async t => {
  const f = await local(t);
  f.reader.observe(f.record, 'thread-one', [message('缓存统计内容')]);
  await f.reader.flush();
  const stats = await f.reader.invoke('conversationCacheStats');
  assert.equal(stats.totalEntries, 1);
  assert.ok(stats.totalBytes > 0);
  const cleared = await f.reader.invoke('conversationCacheClear');
  assert.equal(cleared.totalEntries, 0);
  assert.equal(cleared.totalBytes, 0);
  await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
  const contents = await f.reader.invoke('conversationRead', { profileId: f.record.id, threadId: 'thread-one' });
  assert.equal(contents.availability, 'unavailable');
  assert.equal((await catalog(f)).conversations.length, 2, 'clearing copies never removes the conversations themselves');
});
