import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFiles, WORKSPACE_LIMITS } from '../src/workspace-files.mjs';

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'independent-files-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return fs.realpath(root);
}

test('workspace files list nested Chinese names and omit internal and credential surfaces', async t => {
  const root = await directory(t);
  for (const name of ['文档 空格', '.git', '.codex', '.codex-switcher', '.runtime', 'node_modules']) await fs.mkdir(path.join(root, name));
  for (const name of ['readme.md', '.env', '.env.local', 'auth.json', 'credentials.json', 'secret.txt', 'token.json', 'private.pem']) await fs.writeFile(path.join(root, name), 'fixture');
  await fs.writeFile(path.join(root, '文档 空格', '说明.md'), '中文内容');
  const files = new WorkspaceFiles(root);
  assert.deepEqual((await files.list()).entries.map(entry => entry.name), ['文档 空格', 'readme.md']);
  const nested = await files.list({ path: '文档 空格' });
  assert.deepEqual(nested.entries, [{ name: '说明.md', path: '文档 空格/说明.md', type: 'file' }]);
  assert.equal((await files.read({ path: '文档 空格\\说明.md' })).text, '中文内容');
});

test('workspace files retain BOM and CRLF and save only with the loaded byte revision', async t => {
  const root = await directory(t), target = path.join(root, '中文 文档.txt');
  const text = '\ufeff第一行\r\nsecond\r\n';
  await fs.writeFile(target, text);
  const files = new WorkspaceFiles(root);
  const loaded = await files.read({ path: '中文 文档.txt' });
  assert.equal(loaded.text, text);
  assert.equal(loaded.bytes, Buffer.byteLength(text));
  assert.match(loaded.revision, /^[a-f0-9]{64}$/);
  const saved = await files.write({ path: loaded.path, text: '\ufeff短\r\n', revision: loaded.revision });
  assert.equal(saved.text, '\ufeff短\r\n');
  assert.deepEqual(await fs.readFile(target), Buffer.from(saved.text));
  assert.notEqual(saved.revision, loaded.revision);
  assert.deepEqual(await files.read({ path: loaded.path }), saved);
});

test('workspace stale and concurrent writes do not silently overwrite newer edits', async t => {
  const root = await directory(t), target = path.join(root, 'a.txt');
  await fs.writeFile(target, 'initial');
  const files = new WorkspaceFiles(root), loaded = await files.read({ path: 'a.txt' });
  await fs.writeFile(target, 'external');
  await assert.rejects(files.write({ path: 'a.txt', text: 'stale', revision: loaded.revision }), { code: 'WORKSPACE_CONFLICT' });
  assert.equal(await fs.readFile(target, 'utf8'), 'external');
  const fresh = await files.read({ path: 'a.txt' });
  const results = await Promise.allSettled([
    files.write({ path: 'a.txt', text: 'winner', revision: fresh.revision }),
    files.write({ path: 'a.txt', text: 'loser', revision: fresh.revision }),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].reason.code, 'WORKSPACE_CONFLICT');
  assert.equal(await fs.readFile(target, 'utf8'), 'winner');
});

test('workspace replacement failure leaves original bytes intact and removes its temporary file', async t => {
  const root = await directory(t), target = path.join(root, 'preserved.txt');
  await fs.writeFile(target, 'original\r\n');
  const files = new WorkspaceFiles(root), loaded = await files.read({ path: 'preserved.txt' });
  const stub = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('simulated disk failure'), { code: 'ENOSPC' }); });
  try { await assert.rejects(files.write({ path: loaded.path, text: 'replacement', revision: loaded.revision }), { code: 'ENOSPC' }); }
  finally { stub.mock.restore(); }
  assert.equal(await fs.readFile(target, 'utf8'), 'original\r\n');
  assert.deepEqual(await fs.readdir(root), ['preserved.txt']);
});

test('workspace rejects hard-linked content for reads and writes', async t => {
  const root = await directory(t), outside = await directory(t);
  await fs.writeFile(path.join(outside, 'original.txt'), 'outside content');
  await fs.link(path.join(outside, 'original.txt'), path.join(root, 'linked.txt'));
  const files = new WorkspaceFiles(root);
  assert.equal((await files.list()).entries[0].type, 'blocked');
  await assert.rejects(files.read({ path: 'linked.txt' }), { code: 'WORKSPACE_HARDLINK' });
  await assert.rejects(files.write({ path: 'linked.txt', text: 'no', revision: 'a'.repeat(64) }), { code: 'WORKSPACE_HARDLINK' });
  assert.equal(await fs.readFile(path.join(outside, 'original.txt'), 'utf8'), 'outside content');
});

test('workspace temporary write failure leaves the opened original unmodified', async t => {
  const root = await directory(t), target = path.join(root, 'original.txt');
  await fs.writeFile(target, 'retain original');
  const files = new WorkspaceFiles(root), loaded = await files.read({ path: 'original.txt' });
  const originalOpen = fs.open;
  const openStub = t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (path.basename(args[0]).startsWith('.independent-save-')) t.mock.method(handle, 'writeFile', async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
    return handle;
  });
  try { await assert.rejects(files.write({ path: loaded.path, text: 'replacement', revision: loaded.revision }), { code: 'ENOSPC' }); }
  finally { openStub.mock.restore(); }
  assert.equal(await fs.readFile(target, 'utf8'), 'retain original');
  assert.deepEqual(await fs.readdir(root), ['original.txt']);
});

test('workspace rechecks external edits after flushing its replacement and keeps the external version', async t => {
  const root = await directory(t), target = path.join(root, 'original.txt');
  await fs.writeFile(target, 'original');
  const files = new WorkspaceFiles(root), loaded = await files.read({ path: 'original.txt' });
  const originalOpen = fs.open;
  const openStub = t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (path.basename(args[0]).startsWith('.independent-save-')) {
      const originalSync = handle.sync.bind(handle);
      t.mock.method(handle, 'sync', async () => { await originalSync(); await fs.writeFile(target, 'external while flushing'); });
    }
    return handle;
  });
  try { await assert.rejects(files.write({ path: loaded.path, text: 'replacement', revision: loaded.revision }), { code: 'WORKSPACE_CONFLICT' }); }
  finally { openStub.mock.restore(); }
  assert.equal(await fs.readFile(target, 'utf8'), 'external while flushing');
  assert.deepEqual(await fs.readdir(root), ['original.txt']);
});

test('workspace paths reject traversal absolute Windows aliases ADS and protected names', async t => {
  const root = await directory(t), files = new WorkspaceFiles(root);
  for (const input of ['../outside', 'folder/../a', 'C:/private.txt', '/etc/passwd', '\\\\server\\share', 'file.txt:secret', 'a\0.txt', 'a\n.txt', 'a//b', 'a./b', 'a /b', 'NUL', 'CON.txt', '.git/config', '.codex/auth.json', '.env.production', 'folder/credentials.json']) {
    await assert.rejects(files.read({ path: input }), error => ['WORKSPACE_PATH', 'WORKSPACE_PROTECTED'].includes(error.code), input);
  }
  await assert.rejects(files.write({ path: 'new.txt', text: 'new', revision: 'a'.repeat(64) }), { code: 'ENOENT' });
  await assert.rejects(files.read({ path: '' }), { code: 'WORKSPACE_PATH' });
});

test('workspace rejects binary invalid UTF8 overlimit and invalid replacement text', async t => {
  const root = await directory(t), files = new WorkspaceFiles(root);
  await fs.writeFile(path.join(root, 'binary'), Buffer.from([65, 0, 66]));
  await fs.writeFile(path.join(root, 'invalid'), Buffer.from([0xc3, 0x28]));
  await fs.writeFile(path.join(root, 'large'), Buffer.alloc(WORKSPACE_LIMITS.maxFileBytes + 1, 65));
  await fs.writeFile(path.join(root, 'valid'), 'ok');
  for (const [input, code] of [['binary', 'WORKSPACE_BINARY'], ['invalid', 'WORKSPACE_ENCODING'], ['large', 'WORKSPACE_SIZE']]) await assert.rejects(files.read({ path: input }), { code });
  const loaded = await files.read({ path: 'valid' });
  await assert.rejects(files.write({ path: 'valid', text: '\ud800', revision: loaded.revision }), { code: 'WORKSPACE_ENCODING' });
  await assert.rejects(files.write({ path: 'valid', text: 'a\0b', revision: loaded.revision }), { code: 'WORKSPACE_BINARY' });
  await assert.rejects(files.write({ path: 'valid', text: 'x'.repeat(WORKSPACE_LIMITS.maxFileBytes + 1), revision: loaded.revision }), { code: 'WORKSPACE_SIZE' });
  assert.equal(await fs.readFile(path.join(root, 'valid'), 'utf8'), 'ok');
});

test('workspace refuses directory junctions and traversing them even inside the root', async t => {
  const root = await directory(t), outside = await directory(t);
  await fs.writeFile(path.join(outside, 'visible.txt'), 'outside');
  await fs.mkdir(path.join(root, 'real'));
  await fs.writeFile(path.join(root, 'real', 'a.txt'), 'inside');
  await fs.symlink(outside, path.join(root, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.symlink(path.join(root, 'real'), path.join(root, 'inside-link'), process.platform === 'win32' ? 'junction' : 'dir');
  const files = new WorkspaceFiles(root);
  assert.equal((await files.list()).entries.find(entry => entry.name === 'outside-link').type, 'blocked');
  for (const input of ['outside-link/visible.txt', 'inside-link/a.txt']) {
    await assert.rejects(files.read({ path: input }), { code: 'WORKSPACE_SYMLINK' });
    await assert.rejects(files.write({ path: input, text: 'no', revision: 'a'.repeat(64) }), { code: 'WORKSPACE_SYMLINK' });
  }
  await assert.rejects(new WorkspaceFiles(path.join(root, 'outside-link')).list(), { code: 'WORKSPACE_SYMLINK' });
  assert.equal(await fs.readFile(path.join(outside, 'visible.txt'), 'utf8'), 'outside');
});

test('workspace rejects a symlink file when the platform permits creating one', async t => {
  const root = await directory(t);
  await fs.writeFile(path.join(root, 'original.txt'), 'source');
  try { await fs.symlink(path.join(root, 'original.txt'), path.join(root, 'link.txt'), 'file'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('OS does not allow this user to create file symlinks'); return; } throw error; }
  const files = new WorkspaceFiles(root);
  await assert.rejects(files.read({ path: 'link.txt' }), { code: 'WORKSPACE_SYMLINK' });
});

test('workspace listing reports its bounded result rather than reading an unbounded directory', async t => {
  const root = await directory(t);
  await Promise.all(Array.from({ length: WORKSPACE_LIMITS.maxEntries + 1 }, (_, index) => fs.writeFile(path.join(root, `file-${index}.txt`), '')));
  const listing = await new WorkspaceFiles(root).list();
  assert.equal(listing.entries.length, WORKSPACE_LIMITS.maxEntries);
  assert.equal(listing.truncated, true);
});
