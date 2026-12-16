import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ProjectSnapshots } from '../src/project-snapshots.mjs';
import { testDirectory } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (cwd, ...args) => promisify(execFile)('git', ['-c', 'core.hooksPath=nonexistent-hooks', ...args], {
  cwd,
  windowsHide: true,
  env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
});

test('M1a refactor: project-snapshots uses native git write-tree, never invokes PowerShell, and skips massive ignored trees', async t => {
  const src = await fs.readFile(path.join(ROOT, 'src', 'project-snapshots.mjs'), 'utf8');
  assert.doesNotMatch(src, /powershell\.exe/i, 'project-snapshots.mjs must not spawn PowerShell');

  const base = await testDirectory(t);
  const project = path.join(base, 'repo');
  const runtime = path.join(base, 'runtime');
  await fs.mkdir(project);
  await git(project, 'init');
  await fs.writeFile(path.join(project, '.gitignore'), 'node_modules/\n');
  await fs.writeFile(path.join(project, 'app.mjs'), 'export const v = 1;\n');
  await git(project, 'add', '.gitignore', 'app.mjs');

  // Populate ignored node_modules with 300 nested files to confirm zero recursion into ignored subtrees
  for (let d = 0; d < 10; d++) {
    const dir = path.join(project, 'node_modules', `pkg-${d}`);
    await fs.mkdir(dir, { recursive: true });
    await Promise.all(Array.from({ length: 30 }, (_, i) => fs.writeFile(path.join(dir, `f-${i}.js`), `module.exports=${i};`)));
  }

  const store = await new ProjectSnapshots(runtime).init();
  const projectId = 'proj-' + randomUUID();
  const t0 = performance.now();
  const snap = await store.create({ projectId, root: project, task: { label: 'git-tree-check' } });
  const elapsedMs = Math.round(performance.now() - t0);

  assert.equal(snap.strategy, 'git-tree');
  assert.match(snap.gitTreeOid, /^[0-9a-f]{40}$/);
  assert.equal(snap.files, 2, 'only tracked/non-ignored files belong in git tree snapshot');

  // Verify real .git/index was never corrupted & file restores cleanly
  await fs.writeFile(path.join(project, 'app.mjs'), 'export const v = 2;\n');
  const preview = await store.preview({ id: snap.id, projectId, root: project });
  assert.deepEqual(preview.overwrite, ['app.mjs']);
  await store.restore({ id: snap.id, projectId, root: project, token: preview.token });
  assert.equal(await fs.readFile(path.join(project, 'app.mjs'), 'utf8'), 'export const v = 1;\n');
  assert.equal(await fs.readFile(path.join(project, 'node_modules', 'pkg-0', 'f-0.js'), 'utf8'), 'module.exports=0;');

  t.diagnostic(JSON.stringify({ elapsedMs, gitTreeOid: snap.gitTreeOid }));
});

test('M1a R1-regressions: Git snapshot preserves raw CRLF bytes under .gitattributes, restores empty dirs & file<->dir swaps, keeps ignored siblings untouched, survives missing staged git objects, and blocks HEAD mismatch', async t => {
  const base = await testDirectory(t);
  const project = path.join(base, 'repo');
  const runtime = path.join(base, 'runtime');
  await fs.mkdir(project);
  await git(project, 'init');
  await git(project, 'config', 'user.email', 'test@example.com');
  await git(project, 'config', 'user.name', 'Test User');

  // 1. CRLF raw bytes under `* text=auto` (P0-08) + empty dir (P1-26) + ignored sibling under tracked dir (P1-27)
  await fs.writeFile(path.join(project, '.gitattributes'), '* text=auto\n');
  await fs.writeFile(path.join(project, '.gitignore'), '*.log\n');
  await fs.mkdir(path.join(project, 'src'));
  await fs.mkdir(path.join(project, 'empty-dir'));
  const crlfBytes = Buffer.from('line1\r\nline2\r\n', 'utf8');
  await fs.writeFile(path.join(project, 'src', 'crlf.txt'), crlfBytes);
  await fs.writeFile(path.join(project, 'src', 'swap.txt'), 'original-file-content');
  await fs.writeFile(path.join(project, 'src', 'cache.log'), 'preexisting-ignored-sibling');
  await git(project, 'add', '.gitattributes', '.gitignore', 'src/crlf.txt', 'src/swap.txt');
  await git(project, 'commit', '-m', 'init');

  // Stage a change that differs from working tree to test staged-only object preservation (P1-28)
  await fs.writeFile(path.join(project, 'src', 'staged.txt'), 'staged-only-v1');
  await git(project, 'add', 'src/staged.txt');
  const { stdout: stagedInfo } = await git(project, 'ls-files', '--stage', 'src/staged.txt');
  const stagedOid = stagedInfo.trim().split(/\s+/)[1];
  assert.match(stagedOid, /^[0-9a-f]{40}$/);
  await fs.writeFile(path.join(project, 'src', 'staged.txt'), 'worktree-v2');

  const store = await new ProjectSnapshots(runtime).init();
  const projectId = 'proj-' + randomUUID();
  const snap = await store.create({ projectId, root: project, task: { label: 'git-r1-checks' } });

  // Simulate real `git add` + `git gc --prune=now`: advance index to worktree-v2 so stagedOid becomes unreferenced,
  // then ACTUALLY DELETE the loose Git object to prove restore() genuinely rebuilds it from checkpoint blobs! (Section VI gap #1)
  await git(project, 'add', 'src/staged.txt');
  const looseObjPath = path.join(project, '.git', 'objects', stagedOid.slice(0, 2), stagedOid.slice(2));
  await fs.chmod(looseObjPath, 0o666).catch(() => {});
  await fs.unlink(looseObjPath);
  await assert.rejects(git(project, 'cat-file', '-e', stagedOid), 'staged loose object must genuinely be absent before restore');

  // Mutate everything: convert CRLF to LF, delete empty-dir, add new empty dir, swap swap.txt into a directory!
  await fs.writeFile(path.join(project, 'src', 'crlf.txt'), 'line1\nline2\n');
  await fs.rmdir(path.join(project, 'empty-dir'));
  await fs.mkdir(path.join(project, 'added-empty-dir'));
  await fs.unlink(path.join(project, 'src', 'swap.txt'));
  await fs.mkdir(path.join(project, 'src', 'swap.txt'));
  await fs.writeFile(path.join(project, 'src', 'swap.txt', 'child.txt'), 'nested');

  const preview = await store.preview({ id: snap.id, projectId, root: project });
  assert.ok(preview.overwrite.includes('src/crlf.txt'), 'CRLF -> LF byte change MUST be detected by raw SHA-256 preview');
  assert.ok(!preview.remove.includes('src/cache.log'), 'pre-existing ignored sibling src/cache.log MUST NOT be scheduled for deletion');
  assert.ok(preview.recreateDirs.includes('empty-dir'), 'deleted empty-dir must be scheduled for recreation');
  assert.ok(preview.removeDirs.includes('added-empty-dir'), 'added empty-dir must be scheduled for removal');

  // Verify external .git/index.lock is NEVER deleted when restore refuses on EEXIST! (P0-09 A)
  const extLock = path.join(project, '.git', 'index.lock');
  await fs.writeFile(extLock, 'owned-by-other-git-process');
  await assert.rejects(
    store.restore({ id: snap.id, projectId, root: project, token: preview.token }),
    /index\.lock/,
  );
  assert.equal(await fs.readFile(extLock, 'utf8'), 'owned-by-other-git-process', 'external .git/index.lock MUST NOT be deleted!');
  await fs.unlink(extLock);

  // Verify directory->file swap refuses when directory contains an uncaptured ignored file! (P0-09 C)
  const uncapturedIgnored = path.join(project, 'src', 'swap.txt', 'secret.log');
  await fs.writeFile(uncapturedIgnored, 'must-not-lose-ignored-child');
  const pWithIgnoredChild = await store.preview({ id: snap.id, projectId, root: project });
  await assert.rejects(
    store.restore({ id: snap.id, projectId, root: project, token: pWithIgnoredChild.token }),
    /忽略或超大文件/,
  );
  assert.equal(await fs.readFile(uncapturedIgnored, 'utf8'), 'must-not-lose-ignored-child', 'ignored file inside conflicting dir must stay intact');
  await fs.unlink(uncapturedIgnored);

  const previewClean = await store.preview({ id: snap.id, projectId, root: project });
  await store.restore({ id: snap.id, projectId, root: project, token: previewClean.token });

  // Verify exact raw CRLF bytes restored, empty-dir recreated, added-empty-dir removed, swap.txt restored as file, ignored cache.log untouched, AND deleted staged Git object rebuilt!
  assert.deepEqual(await fs.readFile(path.join(project, 'src', 'crlf.txt')), crlfBytes, 'raw CRLF bytes must restore byte-for-byte');
  assert.equal((await fs.lstat(path.join(project, 'empty-dir'))).isDirectory(), true);
  await assert.rejects(fs.lstat(path.join(project, 'added-empty-dir')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(project, 'src', 'swap.txt'), 'utf8'), 'original-file-content');
  assert.equal(await fs.readFile(path.join(project, 'src', 'cache.log'), 'utf8'), 'preexisting-ignored-sibling');
  const { stdout: rebuiltStaged } = await git(project, 'cat-file', '-p', stagedOid);
  assert.equal(rebuiltStaged, 'staged-only-v1', 'missing staged Git object MUST be genuinely rebuilt from checkpoint blobs');

  // Verify HEAD mismatch refuses blind full index overwrite (P1-28)
  await fs.writeFile(path.join(project, 'new-commit.txt'), 'commit2');
  await git(project, 'add', 'new-commit.txt');
  await git(project, 'commit', '-m', 'second');
  const pAfterCommit = await store.preview({ id: snap.id, projectId, root: project });
  await assert.rejects(
    store.restore({ id: snap.id, projectId, root: project, token: pAfterCommit.token }),
    /新的提交或分支切换/,
  );
});
