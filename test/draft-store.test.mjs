import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DraftStore, DRAFT_LIMITS } from '../src/draft-store.mjs';

const profileA = 'p-' + 'a'.repeat(24);
const profileB = 'p-' + 'b'.repeat(24);
const revision = 'c'.repeat(64);
const sha = value => createHash('sha256').update(value).digest('hex');
const chat = (threadId = 'new', text = '中文草稿', profileId = profileA) => ({ kind: 'chat', profileId, threadId, text });
const fileDraft = (root, file = '文档/说明.md', text = '\ufeff第一行\r\n第二行\r\n') => ({ kind: 'file', root, path: file, text, revision });

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'independent-drafts-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return fs.realpath(root);
}

test('chat and multiline file drafts recover separately across reopen without opening business files', async t => {
  const root = await directory(t), runtime = path.join(root, 'runtime'), project = path.join(root, 'project');
  await fs.mkdir(project);
  const store = await new DraftStore(runtime).init();
  const inputs = [chat('new', '尚未发送\n保留空格  '), chat('thread_1', '已有会话草稿'), chat('new', '另一连接', profileB), fileDraft(project)];
  const saved = [];
  for (const input of inputs) saved.push(await store.save(input));
  assert.equal(new Set(saved.map(entry => entry.key)).size, 4);
  assert.equal(saved[0].key, sha(JSON.stringify({ kind: 'chat', profileId: profileA, threadId: 'new' })));
  assert.equal(saved[3].key, sha(JSON.stringify({ kind: 'file', root: project, path: '文档/说明.md' })));
  const reopened = await new DraftStore(runtime).init();
  assert.deepEqual(reopened.list(), store.list());
  for (const entry of saved) assert.deepEqual(reopened.list().find(item => item.key === entry.key), entry);
  assert.deepEqual(await fs.readdir(project), []);
  assert.equal(JSON.parse(await fs.readFile(path.join(runtime, 'drafts.json'), 'utf8')).schema, 1);
});

test('file drafts keep original revision through external disk changes and deletion only removes recovery data', async t => {
  const root = await directory(t), project = path.join(root, 'project'), runtime = path.join(root, 'runtime');
  await fs.mkdir(project);
  const target = path.join(project, 'readme.md');
  await fs.writeFile(target, 'original');
  const store = await new DraftStore(runtime).init();
  const saved = await store.save({ ...fileDraft(project, 'readme.md', '未保存修改\n第二行'), revision: sha('original') });
  await fs.writeFile(target, 'changed by another editor');
  const reopened = await new DraftStore(runtime).init();
  assert.equal(reopened.list()[0].revision, sha('original'));
  assert.equal(reopened.list()[0].text, '未保存修改\n第二行');
  assert.equal(await reopened.remove(saved.key), true);
  assert.equal(await reopened.remove(saved.key), false);
  assert.equal(await fs.readFile(target, 'utf8'), 'changed by another editor');
  assert.deepEqual((await new DraftStore(runtime).init()).list(), []);
});

test('saved identities are normalized and extra runtime/saved-text fields never persist', async t => {
  const root = await directory(t), store = await new DraftStore(path.join(root, 'runtime')).init();
  const saved = await store.save({ ...fileDraft(root, '文档\\说明.md'), savedText: 'do not persist', runtime: { apiKey: 'fake fixture' }, key: 'untrusted', updatedAt: 'untrusted' });
  assert.equal(saved.path, '文档/说明.md');
  assert.deepEqual(Object.keys(saved).sort(), ['key', 'kind', 'root', 'path', 'text', 'revision', 'updatedAt'].sort());
  const bytes = await fs.readFile(store.file, 'utf8');
  assert.doesNotMatch(bytes, /savedText|do not persist|apiKey|fake fixture|untrusted/);
  assert.deepEqual((await new DraftStore(store.root).init()).list(), [saved]);
});

test('save and list return detached copies and capture input before asynchronous persistence', async t => {
  const root = await directory(t), store = await new DraftStore(root).init(), input = chat();
  const operation = store.save(input);
  input.text = 'caller mutated';
  const saved = await operation;
  saved.text = 'mutated return';
  const list = store.list();
  assert.equal(list[0].text, '中文草稿');
  list[0].text = 'mutated list';
  list.pop();
  assert.equal(store.list()[0].text, '中文草稿');
  assert.equal((await new DraftStore(root).init()).list()[0].text, '中文草稿');
});

test('empty chat removes only its matching profile/thread while an empty file remains recoverable', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  const first = await store.save(chat());
  const other = await store.save(chat('new', 'another', profileB));
  const file = await store.save(fileDraft(root, 'empty.txt', ''));
  assert.equal(await store.save(chat('new', '\n  \t')), null);
  assert.deepEqual(store.list().map(entry => entry.key).sort(), [other.key, file.key].sort());
  assert.equal(await store.remove(first.key), false);
  assert.equal(store.list().find(entry => entry.key === file.key).text, '');
});

test('identity validation rejects cross-scope malformed IDs, unsafe paths and invalid file revisions', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  const invalid = [
    { ...chat(), profileId: 'official' }, { ...chat(), threadId: '../thread' }, { ...chat(), threadId: '' },
    { ...fileDraft(root), root: 'relative' }, { ...fileDraft(root), revision: 'not-sha256' },
    { ...fileDraft(root), path: '../outside' }, { ...fileDraft(root), path: '.codex/auth.json' },
    { ...fileDraft(root), path: 'a.txt:secret' }, { ...chat(), text: '\ud800' }, { ...chat(), kind: 'other' },
  ];
  for (const entry of invalid) await assert.rejects(store.save(entry));
  await assert.rejects(store.remove('../business-file'));
  assert.deepEqual(store.list(), []);
  await assert.rejects(fs.lstat(store.file), { code: 'ENOENT' });
});

test('per-draft UTF8 and character limits reject changes while preserving the prior draft', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  const saved = await store.save(chat('new', '字'.repeat(DRAFT_LIMITS.maxChatCharacters)));
  await assert.rejects(store.save(chat('new', '字'.repeat(DRAFT_LIMITS.maxChatCharacters + 1))), { code: 'DRAFT_LIMIT' });
  await store.save(fileDraft(root, 'bounded.txt', 'x'.repeat(DRAFT_LIMITS.maxFileBytes)));
  await assert.rejects(store.save(fileDraft(root, 'bounded.txt', '界'.repeat(Math.ceil(DRAFT_LIMITS.maxFileBytes / 3)))), { code: 'DRAFT_LIMIT' });
  assert.equal(store.list().find(entry => entry.key === saved.key).text, saved.text);
  assert.equal(store.list().find(entry => entry.kind === 'file').text.length, DRAFT_LIMITS.maxFileBytes);
});

test('entry count limit preserves existing recovery data and permits an update at capacity', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  await Promise.all(Array.from({ length: DRAFT_LIMITS.maxEntries }, (_, index) => store.save(chat('thread_' + index))));
  const bytes = await fs.readFile(store.file);
  await assert.rejects(store.save(chat('overflow')), { code: 'DRAFT_LIMIT' });
  assert.deepEqual(await fs.readFile(store.file), bytes);
  await store.save(chat('thread_0', 'updated at capacity'));
  assert.equal(store.list().length, DRAFT_LIMITS.maxEntries);
  assert.equal(store.list()[0].text, 'updated at capacity');
});

test('serialized UTF8 total limit preserves all earlier drafts instead of evicting them', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  for (let index = 0; index < 4; index++) await store.save(fileDraft(root, `file_${index}.txt`, 'x'.repeat(DRAFT_LIMITS.maxFileBytes - 2048)));
  const before = await fs.readFile(store.file);
  assert.ok(before.length < DRAFT_LIMITS.maxTotalBytes);
  await assert.rejects(store.save(chat('overflow', 'x'.repeat(DRAFT_LIMITS.maxChatCharacters))), { code: 'DRAFT_LIMIT' });
  assert.deepEqual(await fs.readFile(store.file), before);
  assert.equal(store.list().length, 4);
});

test('invalid JSON and damaged schema are preserved on init and subsequent writes', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  await store.save(chat());
  for (const bytes of ['{broken', '{"schema":2,"entries":[]}', '{"schema":1,"entries":[],"runtime":{}}']) {
    await fs.writeFile(store.file, bytes);
    const failed = new DraftStore(root);
    await assert.rejects(failed.init());
    await assert.rejects(failed.save(chat('replacement')));
    await assert.rejects(store.save(chat('replacement')));
    await assert.rejects(store.remove(store.list()[0].key));
    assert.equal(await fs.readFile(store.file, 'utf8'), bytes);
  }
});

test('tampered identities, duplicates and extra stored fields fail closed without rewriting', async t => {
  const root = await directory(t), store = await new DraftStore(root).init(), saved = await store.save(chat());
  for (const entries of [[{ ...saved, key: 'd'.repeat(64) }], [saved, saved], [{ ...saved, savedText: 'unexpected' }], [{ ...saved, updatedAt: 'yesterday' }]]) {
    const bytes = JSON.stringify({ schema: 1, entries });
    await fs.writeFile(store.file, bytes);
    await assert.rejects(new DraftStore(root).init(), { code: 'DRAFT_STATE' });
    assert.equal(await fs.readFile(store.file, 'utf8'), bytes);
  }
});

test('invalid UTF8 state bytes are preserved instead of silently replacing damaged draft text', async t => {
  const root = await directory(t), store = await new DraftStore(root).init(), saved = await store.save(chat());
  const bytes = Buffer.from(JSON.stringify({ schema: 1, entries: [{ ...saved, text: 'X' }] }));
  bytes[bytes.indexOf('"text":"X"') + 8] = 0xff;
  await fs.writeFile(store.file, bytes);
  await assert.rejects(new DraftStore(root).init(), { code: 'DRAFT_STATE' });
  await assert.rejects(store.save(chat('replacement')), { code: 'DRAFT_STATE' });
  assert.deepEqual(await fs.readFile(store.file), bytes);
});

test('hard-linked draft states are rejected before reading or replacing another file', async t => {
  const root = await directory(t), runtime = path.join(root, 'runtime'), target = path.join(root, 'outside.json');
  const store = await new DraftStore(runtime).init();
  await fs.writeFile(target, '{"schema":1,"entries":[]}');
  await fs.link(target, store.file);
  await assert.rejects(new DraftStore(runtime).init(), { code: 'DRAFT_STORAGE' });
  await assert.rejects(store.save(chat()), { code: 'DRAFT_STORAGE' });
  await assert.rejects(store.remove('d'.repeat(64)), { code: 'DRAFT_STORAGE' });
  assert.equal(await fs.readFile(target, 'utf8'), '{"schema":1,"entries":[]}');
});

test('directory junctions in the runtime path are rejected', async t => {
  const root = await directory(t), outside = path.join(root, 'outside'), linked = path.join(root, 'linked');
  await fs.mkdir(outside);
  await fs.symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new DraftStore(linked).init(), /链接|联接/);
  assert.deepEqual(await fs.readdir(outside), []);
});

test('draft state symlinks are rejected when the platform permits creating them', async t => {
  const root = await directory(t), runtime = path.join(root, 'runtime'), target = path.join(root, 'outside.json');
  await fs.mkdir(runtime);
  await fs.writeFile(target, '{"schema":1,"entries":[]}');
  try { await fs.symlink(target, path.join(runtime, 'drafts.json'), 'file'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('OS does not allow file symlinks for this user'); return; } throw error; }
  await assert.rejects(new DraftStore(runtime).init(), /链接|联接/);
  assert.equal(await fs.readFile(target, 'utf8'), '{"schema":1,"entries":[]}');
});

test('parallel saves and removals across store instances serialize and reload without lost updates', async t => {
  const root = await directory(t), first = await new DraftStore(root).init(), second = await new DraftStore(root).init();
  const original = await first.save(chat('remove-me'));
  const tasks = Array.from({ length: 20 }, (_, index) => (index % 2 ? first : second).save(chat('thread_' + index, '草稿 ' + index)));
  tasks.splice(8, 0, second.remove(original.key));
  tasks.push(first.save(chat('same-thread', 'first version')), second.save(chat('same-thread', 'last version')));
  await Promise.all(tasks);
  const reopened = await new DraftStore(root).init(), entries = reopened.list();
  assert.equal(entries.length, 21);
  assert.equal(entries.some(entry => entry.key === original.key), false);
  for (let index = 0; index < 20; index++) assert.equal(entries.find(entry => entry.threadId === 'thread_' + index).text, '草稿 ' + index);
  assert.equal(entries.find(entry => entry.threadId === 'same-thread').text, 'last version');
});

test('atomic replace failure keeps previous bytes and the in-memory snapshot, and the next operation can recover', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  await store.save(chat());
  const before = await fs.readFile(store.file), snapshot = store.list();
  const rename = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' }); });
  try { await assert.rejects(store.save(chat('new', 'replacement')), { code: 'ENOSPC' }); }
  finally { rename.mock.restore(); }
  assert.deepEqual(await fs.readFile(store.file), before);
  assert.deepEqual(store.list(), snapshot);
  assert.deepEqual(await fs.readdir(root), ['drafts.json']);
  await store.save(chat('new', 'working again'));
  assert.equal(store.list()[0].text, 'working again');
});

test('unconfigured chat drafts use the reserved scope and only ever hold the new thread', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  const saved = await store.save({ kind: 'chat', profileId: 'unconfigured', threadId: 'new', text: '连接还没配好时写下的' });
  assert.equal(saved.key, sha(JSON.stringify({ kind: 'chat', profileId: 'unconfigured', threadId: 'new' })));
  await assert.rejects(store.save({ kind: 'chat', profileId: 'unconfigured', threadId: 'thread_1', text: 'x' }), { code: 'DRAFT_SCOPE' });
  await assert.rejects(store.save({ kind: 'chat', profileId: 'unconfigured', threadId: 'new ' , text: 'x' }), { code: 'DRAFT_SCOPE' });
  const reopened = await new DraftStore(root).init();
  assert.deepEqual(reopened.list(), [saved]);
  assert.equal(await reopened.save({ kind: 'chat', profileId: 'unconfigured', threadId: 'new', text: '  ' }), null);
  assert.deepEqual(reopened.list(), []);
});

test('form drafts round-trip as JSON objects under their own quota and size cap', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  const payload = { baseUrl: 'https://relay.example/v1', model: 'm1', workspacePath: 'D:\\work', executionMode: 'project', rememberKey: true, reasoningEffort: '', contextWindow: '', autoCompactTokenLimit: '' };
  const form = (formId, scopeId, text = JSON.stringify(payload)) => ({ kind: 'form', formId, scopeId, text });
  const saved = await store.save(form('settings', profileA));
  assert.equal(saved.key, sha(JSON.stringify({ kind: 'form', formId: 'settings', scopeId: profileA })));
  assert.deepEqual(Object.keys(saved).sort(), ['key', 'kind', 'formId', 'scopeId', 'text', 'updatedAt'].sort());
  const reopened = await new DraftStore(root).init();
  assert.deepEqual(reopened.list(), [saved]);
  assert.deepEqual(JSON.parse(reopened.list()[0].text), payload);
  // Identity and payload validation.
  await assert.rejects(store.save(form('unknown', 'shared')), { code: 'DRAFT_SCOPE' });
  await assert.rejects(store.save(form('settings', 'bad scope!')), { code: 'DRAFT_SCOPE' });
  await assert.rejects(store.save(form('rules', 'shared', '[1,2]')), { code: 'DRAFT_INPUT' });
  await assert.rejects(store.save(form('rules', 'shared', '"text"')), { code: 'DRAFT_INPUT' });
  await assert.rejects(store.save(form('rules', 'shared', '{broken')), { code: 'DRAFT_INPUT' });
  await assert.rejects(store.save(form('rules', 'shared', JSON.stringify({ blob: 'x'.repeat(DRAFT_LIMITS.maxFormBytes) }))), { code: 'DRAFT_LIMIT' });
  // Form quota is separate from the global entry cap: eight forms fit, the ninth is refused, updates still work.
  for (let index = 0; index < DRAFT_LIMITS.maxFormEntries - 1; index++) await store.save(form('mcp', `${profileA}:srv${index}`, '{"name":"x"}'));
  assert.equal(store.list().filter(entry => entry.kind === 'form').length, DRAFT_LIMITS.maxFormEntries);
  await assert.rejects(store.save(form('import', profileA, '{"source":"D:\\\\x"}')), { code: 'DRAFT_LIMIT' });
  await store.save(form('settings', profileA, JSON.stringify({ ...payload, model: 'm2' })));
  assert.equal(JSON.parse(store.list().find(entry => entry.formId === 'settings').text).model, 'm2');
  // Saving blank text removes exactly that form draft.
  assert.equal(await store.save(form('settings', profileA, '   ')), null);
  assert.equal(store.list().some(entry => entry.formId === 'settings'), false);
});

test('tampered form entries in the state file fail closed without rewriting', async t => {
  const root = await directory(t), store = await new DraftStore(root).init();
  const saved = await store.save({ kind: 'form', formId: 'rules', scopeId: 'shared', text: '{"personalization":"x"}' });
  for (const entries of [[{ ...saved, scopeId: 'elsewhere' }], [{ ...saved, extra: 1 }], [{ ...saved, text: '[1]' }]]) {
    const bytes = JSON.stringify({ schema: 1, entries });
    await fs.writeFile(store.file, bytes);
    await assert.rejects(new DraftStore(root).init(), { code: 'DRAFT_STATE' });
    assert.equal(await fs.readFile(store.file, 'utf8'), bytes);
  }
});
