import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WorkspaceGit } from '../src/workspace-git.mjs';

const execute = promisify(execFile);
async function git(root, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const nullFile = process.platform === 'win32' ? 'NUL' : os.devNull;
  return execute('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd: root, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullFile, GIT_CONFIG_SYSTEM: nullFile, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true });
}
async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'independent-git-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return fs.realpath(root);
}
async function repository(t) {
  const root = await directory(t);
  await git(root, 'init', '--initial-branch=main');
  await git(root, 'config', 'user.name', 'Disposable test');
  await git(root, 'config', 'user.email', 'fixture@example.invalid');
  await fs.writeFile(path.join(root, '修改 文件.txt'), 'base\n');
  await fs.writeFile(path.join(root, 'rename old.txt'), 'rename contents\n');
  await fs.mkdir(path.join(root, 'removed'));
  await fs.writeFile(path.join(root, 'removed', 'nested.txt'), 'deleted\n');
  await git(root, 'add', '.');
  // This is a throwaway fixture repository, never the application source repo.
  await git(root, 'commit', '-m', 'fixture baseline');
  return root;
}

test('workspace Git does not inherit an enclosing repository', async t => {
  const root = await repository(t), nested = path.join(root, 'nested');
  await fs.mkdir(nested);
  const result = await new WorkspaceGit(nested).status();
  assert.equal(result.available, false);
  assert.deepEqual(result.entries, []);
  assert.equal((await new WorkspaceGit(root).status()).branch, 'main');
});

test('workspace Git parses staged unstaged untracked Chinese space rename and deleted-directory paths', async t => {
  const root = await repository(t), workspace = new WorkspaceGit(root);
  await fs.writeFile(path.join(root, '修改 文件.txt'), 'staged\n');
  await git(root, 'add', '修改 文件.txt');
  await fs.writeFile(path.join(root, '修改 文件.txt'), 'unstaged\n');
  await git(root, 'mv', 'rename old.txt', '重命名 新.txt');
  await fs.mkdir(path.join(root, '新目录'));
  await fs.writeFile(path.join(root, '新目录', 'new 空格.md'), '新文件\n');
  await fs.rm(path.join(root, 'removed'), { recursive: true });
  await fs.writeFile(path.join(root, '.env'), 'not exposed');
  const status = await workspace.status();
  assert.equal(status.available, true);
  assert.equal(status.truncated, false);
  assert.deepEqual(status.entries.find(entry => entry.path === '修改 文件.txt'), { path: '修改 文件.txt', index: 'M', worktree: 'M' });
  assert.deepEqual(status.entries.find(entry => entry.path === '重命名 新.txt'), { path: '重命名 新.txt', originalPath: 'rename old.txt', index: 'R', worktree: ' ' });
  assert.ok(status.entries.some(entry => entry.path === 'removed/nested.txt' && entry.worktree === 'D'));
  assert.ok(status.entries.some(entry => entry.path === '新目录/new 空格.md' && entry.index === '?' && entry.worktree === '?'));
  assert.ok(!status.entries.some(entry => entry.path === '.env'));
  const unstaged = await workspace.diff({ path: '修改 文件.txt' });
  assert.match(unstaged.diff, /-staged\n\+unstaged/);
  const staged = await workspace.diff({ path: '修改 文件.txt', staged: true });
  assert.match(staged.diff, /-base\n\+staged/);
  assert.equal(staged.staged, true);
  assert.match((await workspace.diff({ path: '重命名 新.txt', staged: true })).diff, /\+rename contents/);
  assert.match((await workspace.diff({ path: 'removed/nested.txt' })).diff, /-deleted/);
  assert.match((await workspace.diff({ path: '新目录/new 空格.md' })).diff, /\+新文件/);
  assert.equal((await workspace.diff({ path: '新目录/new 空格.md', staged: true })).diff, '');
});

test('workspace Git untracked diff preserves missing newline and handles empty files', async t => {
  const root = await repository(t), workspace = new WorkspaceGit(root);
  await fs.writeFile(path.join(root, 'without-newline.txt'), 'last line');
  await fs.writeFile(path.join(root, 'empty.txt'), '');
  assert.match((await workspace.diff({ path: 'without-newline.txt' })).diff, /\+last line\n\\ No newline at end of file/);
  assert.doesNotMatch((await workspace.diff({ path: 'empty.txt' })).diff, /@@/);
});

test('workspace Git disables global config environment injection external diff and clean filters', async t => {
  const root = await repository(t), marker = path.join(root, 'executed.txt');
  const script = path.join(root, 'filter.cjs');
  await fs.writeFile(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'unsafe');process.stdin.pipe(process.stdout);`);
  const command = `"${process.execPath.replaceAll('\\', '/')}" "${script.replaceAll('\\', '/')}"`;
  await git(root, 'config', 'filter.fixture.clean', command);
  await git(root, 'config', 'filter.fixture.required', 'true');
  await git(root, 'config', 'diff.fixture.command', command);
  await git(root, 'config', 'diff.fixture.textconv', command);
  await git(root, 'config', 'core.fsmonitor', command);
  await fs.writeFile(path.join(root, '.gitattributes'), '*.txt filter=fixture diff=fixture\n');
  await fs.writeFile(path.join(root, '修改 文件.txt'), 'updated with filter\n');
  const previous = { GIT_EXTERNAL_DIFF: process.env.GIT_EXTERNAL_DIFF, GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT, GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0, PATH: process.env.PATH };
  Object.assign(process.env, { GIT_EXTERNAL_DIFF: command, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: command, PATH: root });
  try {
    const workspace = new WorkspaceGit(root);
    assert.equal((await workspace.status()).available, true);
    assert.match((await workspace.diff({ path: '修改 文件.txt' })).diff, /\+updated with filter/);
    await assert.rejects(fs.access(marker), { code: 'ENOENT' });
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('workspace Git refuses protected binary traversing and redirected paths', async t => {
  const root = await repository(t), outside = await directory(t), workspace = new WorkspaceGit(root);
  await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([65, 0, 66]));
  await fs.writeFile(path.join(outside, 'outside.txt'), 'outside');
  await fs.symlink(outside, path.join(root, 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const [input, code] of [['../outside', 'WORKSPACE_PATH'], ['.git/config', 'WORKSPACE_PROTECTED'], ['.env', 'WORKSPACE_PROTECTED'], ['binary.bin', 'WORKSPACE_BINARY'], ['junction/outside.txt', 'WORKSPACE_SYMLINK']]) await assert.rejects(workspace.diff({ path: input }), { code });
  assert.ok(!(await workspace.status()).entries.some(entry => entry.path.startsWith('junction')));
});

test('workspace Git refuses symlink Git roots and external gitdir files', async t => {
  const source = await repository(t), linked = await directory(t), gitfileRoot = await directory(t);
  await fs.symlink(path.join(source, '.git'), path.join(linked, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new WorkspaceGit(linked).status(), { code: 'GIT_BOUNDARY' });
  await fs.writeFile(path.join(gitfileRoot, '.git'), `gitdir: ${path.join(source, '.git')}\n`);
  await assert.rejects(new WorkspaceGit(gitfileRoot).status(), { code: 'GIT_BOUNDARY' });
});

test('workspace Git safely skips control-character path names in NUL status when the platform supports them', async t => {
  if (process.platform === 'win32') { t.skip('Windows file names cannot contain newline'); return; }
  const root = await repository(t), workspace = new WorkspaceGit(root);
  await fs.writeFile(path.join(root, 'line\nbreak.txt'), 'a');
  await fs.writeFile(path.join(root, 'after.txt'), 'b');
  const status = await workspace.status();
  assert.ok(status.entries.some(entry => entry.path === 'after.txt'));
  assert.ok(!status.entries.some(entry => entry.path.includes('\n')));
});

test('workspace Git bounds large tracked diffs and returns valid partial Unicode', async t => {
  const root = await repository(t), workspace = new WorkspaceGit(root);
  const target = path.join(root, '修改 文件.txt');
  await fs.writeFile(target, '旧'.repeat(699_049) + '\n');
  await git(root, 'add', '修改 文件.txt');
  await fs.writeFile(target, '新'.repeat(699_049) + '\n');
  const diff = await workspace.diff({ path: '修改 文件.txt' });
  assert.equal(diff.truncated, true);
  assert.ok(Buffer.byteLength(diff.diff) <= 4 * 1024 * 1024);
  assert.ok(!diff.diff.includes('\ufffd'));
});
