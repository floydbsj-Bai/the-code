import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFiles } from '../src/workspace-files.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-crud-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, files: new WorkspaceFiles(root) };
}

test('create makes files and directories exclusively', async t => {
  const { root, files } = await fixture(t);
  assert.deepEqual(await files.create({ path: 'notes.txt', kind: 'file' }), { path: 'notes.txt', type: 'file' });
  assert.equal((await fs.stat(path.join(root, 'notes.txt'))).size, 0);
  assert.deepEqual(await files.create({ path: 'docs', kind: 'directory' }), { path: 'docs', type: 'directory' });
  assert.deepEqual(await files.create({ path: 'docs/inner.txt', kind: 'file' }), { path: 'docs/inner.txt', type: 'file' });
  await assert.rejects(files.create({ path: 'notes.txt', kind: 'file' }), /已经存在/);
  await assert.rejects(files.create({ path: 'gone/inner.txt', kind: 'file' }), /ENOENT|不存在/);
  await assert.rejects(files.create({ path: '.env', kind: 'file' }), /受保护/);
  await assert.rejects(files.create({ path: 'x.txt', kind: 'symlink' }), /无效/);
});

test('rename moves files and directories but never onto an existing name or into itself', async t => {
  const { root, files } = await fixture(t);
  await files.create({ path: 'a.txt', kind: 'file' });
  await files.create({ path: 'dir', kind: 'directory' });
  await files.create({ path: 'dir/b.txt', kind: 'file' });
  assert.deepEqual(await files.rename({ path: 'a.txt', newPath: 'renamed.txt' }), { path: 'renamed.txt', type: 'file' });
  assert.deepEqual(await files.rename({ path: 'dir', newPath: 'moved' }), { path: 'moved', type: 'directory' });
  assert.ok(await fs.stat(path.join(root, 'moved', 'b.txt')));
  await assert.rejects(files.rename({ path: 'renamed.txt', newPath: 'moved/b.txt' }), /已经存在/);
  await assert.rejects(files.rename({ path: 'moved', newPath: 'moved/inner' }), /子目录/);
  await assert.rejects(files.rename({ path: 'renamed.txt', newPath: 'renamed.txt' }), /相同/);
  await assert.rejects(files.rename({ path: '../escape.txt', newPath: 'x.txt' }), /相对路径|不支持/);
});

test('remove deletes files and empty directories only', async t => {
  const { root, files } = await fixture(t);
  await files.create({ path: 'a.txt', kind: 'file' });
  await files.create({ path: 'empty', kind: 'directory' });
  await files.create({ path: 'full', kind: 'directory' });
  await files.create({ path: 'full/b.txt', kind: 'file' });
  assert.deepEqual(await files.remove({ path: 'a.txt' }), { path: 'a.txt', removed: true });
  assert.deepEqual(await files.remove({ path: 'empty' }), { path: 'empty', removed: true });
  await assert.rejects(files.remove({ path: 'full' }), /不是空的/);
  await assert.rejects(files.remove({ path: 'missing.txt' }), /ENOENT|不存在/);
  assert.ok(await fs.stat(path.join(root, 'full', 'b.txt')), 'non-empty directory content is untouched');
});
