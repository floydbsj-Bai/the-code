import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { buildHistoryArchive } from '../src/history-import.mjs';
import { inspectHistoryArchive } from '../src/history-reader.mjs';
import { HistoryArchives } from '../src/history-archives.mjs';
import { ProfileStore } from '../src/profile-store.mjs';
import { createRuntimeSnapshot, restoreRuntimeSnapshot } from '../src/runtime-snapshot.mjs';
import { testDirectory, testHost } from './helpers.mjs';

const archiveId = () => 'ha-' + randomUUID().replaceAll('-', '');
const meta = (id = 'original-thread', overrides = {}) => ({ type: 'session_meta', payload: {
  id, timestamp: '2026-10-22T12:00:00Z', cwd: 'C:/source-project', model_provider: 'openai',
  creator_account_id: 'must-not-be-imported', base_instructions: { text: 'OLD APPROVAL MUST NOT EXECUTE' }, ...overrides,
} });
const msg = (role, text) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
const lines = records => records.map(record => typeof record === 'string' ? record : JSON.stringify(record)).join('\n') + '\n';
async function source(base, records = [meta(), msg('user', '中文归档接续任务'), msg('assistant', '保留来源再继续。')], name = 'rollout-test.jsonl', compressed = false) {
  const root = path.join(base, 'source'), folder = path.join(root, 'sessions', '2026', '10', '22');
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, name), bytes = Buffer.from(lines(records));
  await fs.writeFile(file, compressed ? zstdCompressSync(bytes) : bytes);
  return { root, file, bytes: await fs.readFile(file) };
}
async function build(t, records, options = {}) {
  const base = await testDirectory(t), input = await source(base, records, options.name, options.compressed);
  const id = archiveId(), destination = path.join(base, id);
  const manifest = await buildHistoryArchive({ sourceRoot: input.root, destination, id, ...options });
  return { base, input, id, destination, manifest, read: (operation, params) => inspectHistoryArchive({ root: destination, id }, operation, params) };
}

test('plain and streaming zstd archives retain provider and fingerprints, never import auth, rules or executable media', async t => {
  for (const compressed of [false, true]) {
    const f = await build(t, [meta(), msg('user', '<img src="https://bad.example" onerror="alert(1)">中文归档接续'),
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已记录' }, { type: 'input_image', image_url: 'file:///private/secret' }] } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: 'SHOULD_NOT_RUN' } },
    ], { name: compressed ? 'rollout-test.jsonl.zst' : 'rollout-test.jsonl', compressed });
    await fs.writeFile(path.join(f.input.root, 'auth.json'), 'FORBIDDEN_AUTH_CONTENT');
    const checked = await inspectHistoryArchive({ root: f.destination, id: f.id, verify: true });
    assert.equal(checked.manifest.rawSourcesCopied, false);
    assert.equal(checked.manifest.completeBackup, false);
    const search = await f.read('search', { query: '归档接续' });
    assert.equal(search.threads.length, 1); assert.equal(search.threads[0].provider, 'openai');
    assert.equal((await f.read('search', { query: '接续' })).threads.length, 1);
    const read = await f.read('read', { entryId: search.threads[0].entryId });
    assert.equal(read.messages.length, 2); assert.match(read.messages[0].text, /<img/);
    assert.match(read.messages[1].text, /未读取或导入附件/);
    assert.deepEqual(await fs.readFile(f.input.file), f.input.bytes);
    const db = await fs.readFile(path.join(f.destination, 'history.sqlite'));
    for (const text of ['must-not-be-imported', 'OLD APPROVAL MUST NOT EXECUTE', 'SHOULD_NOT_RUN', 'FORBIDDEN_AUTH_CONTENT', 'file:///private/secret']) assert.ok(!db.includes(Buffer.from(text)));
  }
});

test('event fallback avoids duplicate roles; duplicate thread IDs remain separate traceable file entries', async t => {
  const base = await testDirectory(t);
  const f = await source(base, [meta(), { type: 'event_msg', payload: { type: 'user_message', message: '同一条用户消息' } },
    msg('user', '同一条用户消息'), { type: 'event_msg', payload: { type: 'agent_message', message: '旧事件助手答复' } },
    { type: 'event_msg', payload: { type: 'user_message', message: '后续只有事件的用户记录' } },
    { type: 'event_msg', payload: { type: 'user_message', message: '同一条用户消息' } }]);
  await source(base, [meta(), msg('user', '另一个历史版本')], 'rollout-variant.jsonl');
  const id = archiveId(), destination = path.join(base, id);
  const manifest = await buildHistoryArchive({ sourceRoot: f.root, destination, id });
  assert.equal(manifest.threads, 2); assert.equal(manifest.messages, 5);
  const search = await inspectHistoryArchive({ root: destination, id }, 'search', { query: 'original-thread' });
  assert.equal(search.threads.length, 2);
  assert.ok(search.threads.every(thread => thread.warnings.some(warning => warning.includes('多个来源文件'))));
  const first = search.threads.find(item => item.title === '同一条用户消息');
  const read = await inspectHistoryArchive({ root: destination, id }, 'read', { entryId: first.entryId });
  assert.deepEqual(read.messages.map(item => item.text), ['同一条用户消息', '旧事件助手答复', '后续只有事件的用户记录', '同一条用户消息']);
});

test('titles skip injected AGENTS.md / environment preambles; search returns a highlighted snippet; old archives are re-titled on read', async t => {
  const agents = '# AGENTS.md instructions for C:/source-project\n\n<INSTRUCTIONS>\n全程中文。\n</INSTRUCTIONS>';
  const environment = '<environment_context>\n  <cwd>C:/source-project</cwd>\n</environment_context>';
  const f = await build(t, [meta(), msg('user', agents), msg('user', environment),
    msg('user', '把设备页的复选框换成开关\n并检查深色模式'), msg('assistant', '好的，先看设备页的开关样式。')]);
  const recent = (await f.read('search', {})).threads[0];
  assert.equal(recent.title, '把设备页的复选框换成开关');
  assert.equal(recent.summary, '并检查深色模式');
  assert.equal(recent.titleDerived, true);
  const hit = (await f.read('search', { query: '开关样式' })).threads[0];
  assert.deepEqual([hit.match.role, hit.match.hit], ['assistant', '开关样式']);
  const read = await f.read('read', { entryId: recent.entryId });
  assert.equal(read.thread.title, '把设备页的复选框换成开关');
  assert.deepEqual(read.messages.map(item => Boolean(item.injected)), [true, true, false, false]);
  // 新建档直接存真实请求作标题；旧版建档存的是前言，读取时仍按真实请求显示。
  const { DatabaseSync } = await import('node:sqlite');
  const file = path.join(f.destination, 'history.sqlite');
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('SELECT title FROM threads').get().title, '把设备页的复选框换成开关');
    db.prepare('UPDATE threads SET title=?').run(agents.replace(/\s+/g, ' ').slice(0, 120));
  } finally { db.close(); }
  assert.equal((await fs.stat(file)).size, f.manifest.databaseBytes, '模拟旧标题不应改变数据库大小');
  assert.equal((await f.read('search', {})).threads[0].title, '把设备页的复选框换成开关');
  const only = await build(t, [meta('preamble-only'), msg('user', agents), msg('assistant', '收到规则。')]);
  const fallback = (await only.read('search', {})).threads[0];
  assert.equal(fallback.titleDerived, false);
  assert.match(fallback.title, /^旧会话 · 2026-10-22$/);
  assert.match(fallback.summary, /没有找到你写的请求/);
});

test('live source mutation and cancellation during decompression never publish a partial archive', async t => {
  const base = await testDirectory(t), input = await source(base);
  // Race an actual mutation against the opened descriptor's first observation.
  const open = fs.open.bind(fs);
  const mockedOpen = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] === input.file) {
      const stat = handle.stat.bind(handle); let changed = false;
      t.mock.method(handle, 'stat', async () => {
        const result = await stat();
        if (!changed) { changed = true; const stamp = new Date(Date.now() + 2000); await fs.utimes(input.file, stamp, stamp); }
        return result;
      });
    }
    return handle;
  });
  const id = archiveId(), destination = path.join(base, id);
  await assert.rejects(buildHistoryArchive({ sourceRoot: input.root, destination, id }), /变化/);
  mockedOpen.mock.restore();
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  const controller = new AbortController();
  const cancelled = path.join(base, archiveId());
  await assert.rejects(buildHistoryArchive({ sourceRoot: input.root, destination: cancelled, id: archiveId(), signal: controller.signal,
    onProgress: () => controller.abort() }));
  await assert.rejects(fs.stat(cancelled), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(input.file), input.bytes);
});

test('corrupt JSON, inherited history, long messages and known credentials are marked; context is explicit and bounded', async t => {
  const fake = 'FAKE_CURRENT_RELAY_KEY_123456', f = await build(t, [meta('source-2', { history_base: { thread_id: 'parent', ordinal: 2 }, history_mode: 'paginated' }),
    msg('user', '你好 sk-12345678901234567890 ' + fake), '{incomplete JSON',
    msg('assistant', 'x'.repeat(65000)), msg('user', '小段中文')], { secrets: [fake] });
  const found = (await f.read('search', {})).threads[0];
  assert.ok(found.warnings.length >= 4);
  const result = await f.read('read', { entryId: found.entryId });
  assert.equal(result.messages[1].clipped, 1); assert.equal(result.messages[1].text.length, 64000);
  assert.ok(!JSON.stringify(result).includes(fake));
  const draft = await f.read('context', { entryId: found.entryId, ordinals: [2, 5] });
  assert.match(draft.text, /历史引用/); assert.match(draft.text, /sourceSha256/);
  assert.equal(draft.source.ordinals.length, 2); assert.match(draft.text, /当前任务：/);
  await assert.rejects(f.read('context', { entryId: found.entryId, ordinals: [4] }), /20000字符/);
  const db = await fs.readFile(path.join(f.destination, 'history.sqlite'));
  assert.ok(!db.includes(Buffer.from(fake))); assert.ok(!db.includes(Buffer.from('sk-12345678901234567890')));
});

test('truncated zstd and missing identity refuse to publish an archive and preserve the source', async t => {
  for (const failure of ['zstd', 'metadata']) {
    const base = await testDirectory(t), input = await source(base, failure === 'metadata' ? [msg('user', 'no meta')] : undefined,
      failure === 'zstd' ? 'rollout-invalid.jsonl.zst' : 'rollout-test.jsonl', failure === 'zstd');
    if (failure === 'zstd') { const bytes = await fs.readFile(input.file); await fs.writeFile(input.file, bytes.subarray(0, bytes.length - 7)); }
    const initial = await fs.readFile(input.file), id = archiveId(), destination = path.join(base, id);
    await assert.rejects(buildHistoryArchive({ sourceRoot: input.root, destination, id }));
    await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
    assert.deepEqual(await fs.readFile(input.file), initial);
  }
});

test('linked sources, output overlap and existing output cannot replace or traverse other data', async t => {
  const base = await testDirectory(t), input = await source(base), id = archiveId();
  await assert.rejects(buildHistoryArchive({ sourceRoot: input.root, destination: path.join(input.root, 'inside'), id }), /重叠/);
  await fs.mkdir(path.join(base, id)); await fs.writeFile(path.join(base, id, 'keep'), 'keep');
  await assert.rejects(buildHistoryArchive({ sourceRoot: input.root, destination: path.join(base, id), id }));
  assert.equal(await fs.readFile(path.join(base, id, 'keep'), 'utf8'), 'keep');
  const link = path.join(input.root, 'archived_sessions');
  await fs.symlink(path.dirname(input.file), link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(buildHistoryArchive({ sourceRoot: input.root, destination: path.join(base, archiveId()), id }), /链接|联接/);
});

test('worker cancellation never publishes partial imports; offline queries and context never start an engine', async t => {
  const { host, root } = await testHost(t), input = await source(root);
  const result = await host.invoke('historyBuild', { sourceRoot: input.root, label: '本地资料' });
  const id = result.archives[0].id;
  const threads = await host.invoke('historySearch', { archiveId: id, query: '中文归档' });
  const read = await host.invoke('historyRead', { archiveId: id, entryId: threads.threads[0].entryId });
  const context = await host.invoke('historyContext', { archiveId: id, entryId: threads.threads[0].entryId, ordinals: [read.messages[0].ordinal] });
  assert.match(context.text, /中文归档/); assert.equal(host.rpc, null);
  assert.equal(host.state().profiles.length, 0); assert.equal(host.state().threads.length, 0);
  assert.equal(host.state().knowledge.memories.length, 0);
  // Pre-aborted build exercises the cleanup path without reading real history.
  const cancelled = path.join(root, archiveId());
  await assert.rejects(buildHistoryArchive({ sourceRoot: input.root, destination: cancelled, id: archiveId(), signal: AbortSignal.abort() }));
  await assert.rejects(fs.stat(cancelled), { code: 'ENOENT' });
  await fs.appendFile(path.join(host.history.root, id, 'history.sqlite'), 'tampered');
  await assert.rejects(host.invoke('historySearch', { archiveId: id, query: '中文' }), /改变/);
  assert.equal(host.state().lastError, null);
});

test('oversize records are skipped with a visible warning, search and message pages remain bounded', async t => {
  const records = [meta(), JSON.stringify(msg('user', 'x'.repeat(8 * 1024 * 1024 + 100)))];
  for (let index = 0; index < 45; index++) records.push(msg(index % 2 ? 'assistant' : 'user', '中文分页记录 ' + index));
  const f = await build(t, records, { name: 'rollout-large.jsonl.zst', compressed: true });
  const thread = (await f.read('search', { query: '中文分页' })).threads[0];
  assert.ok(thread.warnings.some(value => value.includes('超长单行')));
  assert.equal(thread.messages, 45);
  const first = await f.read('read', { entryId: thread.entryId });
  const second = await f.read('read', { entryId: thread.entryId, after: first.nextAfter });
  const last = await f.read('read', { entryId: thread.entryId, after: second.nextAfter });
  assert.equal(first.messages.length, 20); assert.equal(second.messages.length, 20); assert.equal(last.messages.length, 5);
  assert.equal(new Set([...first.messages, ...second.messages, ...last.messages].map(row => row.ordinal)).size, 45);
  assert.equal(last.nextAfter, null);
  await assert.rejects(f.read('search', { query: '中' }), /至少两个/);
  assert.equal((await f.read('search', { query: '" OR *' })).threads.length, 0);
});

test('concurrent builds are refused and cancelled workers do not disturb an existing ready archive', async t => {
  const base = await testDirectory(t), input = await source(base), store = await new HistoryArchives(path.join(base, 'runtime')).init();
  t.after(() => store.close());
  await store.invoke('historyBuild', { sourceRoot: input.root });
  const ready = store.view().archives[0].id;
  const build = store.invoke('historyBuild', { sourceRoot: input.root });
  const rejected = assert.rejects(build, /取消|中止/);
  await assert.rejects(store.invoke('historyBuild', { sourceRoot: input.root }), /另一份/);
  // Let preparation allocate its worker; no source or model is involved.
  while (!store.buildJob) await new Promise(resolve => setImmediate(resolve));
  await store.invoke('historyCancel', { scope: 'build' }); await rejected;
  assert.equal(store.view().archives.length, 1);
  assert.equal(store.view().archives[0].id, ready);
  assert.equal((await store.invoke('historySearch', { archiveId: ready, query: '中文归档' })).threads.length, 1);
});

test('archive fingerprints survive offline runtime snapshot and fresh restore without changing provider history', async t => {
  const root = await testDirectory(t), input = await source(root), runtime = path.join(root, 'runtime');
  const profiles = await new ProfileStore(runtime).init(); await profiles.save();
  const original = await new HistoryArchives(runtime).init();
  const id = (await original.invoke('historyBuild', { sourceRoot: input.root })).archives[0].id;
  await original.close();
  const snapshot = path.join(root, 'snapshot'), restored = path.join(root, 'restored');
  await createRuntimeSnapshot({ runtimeRoot: runtime, destination: snapshot });
  await restoreRuntimeSnapshot({ snapshotRoot: snapshot, destination: restored });
  const store = await new HistoryArchives(restored).init();
  try {
    const result = await store.invoke('historySearch', { archiveId: id, query: '中文' });
    assert.equal(result.threads[0].provider, 'openai');
  } finally { await store.close(); }
});
