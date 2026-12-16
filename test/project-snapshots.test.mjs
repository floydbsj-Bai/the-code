import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { ProjectSnapshots } from '../src/project-snapshots.mjs';
import { testDirectory } from './helpers.mjs';

async function fixture(t, options) {
  const base = await testDirectory(t), project = path.join(base, 'project');
  await fs.mkdir(project);
  const store = await new ProjectSnapshots(path.join(base, 'runtime'), options).init();
  const projectId = 'proj-' + randomUUID();
  return { base, project, store, projectId, capture: () => store.create({ projectId, root: project, task: { label: '本地受控任务', requestId: randomUUID() } }) };
}
async function restore(f, id) {
  const preview = await f.store.preview({ id, projectId: f.projectId, root: f.project });
  return f.store.restore({ id, projectId: f.projectId, root: f.project, token: preview.token });
}

test('plain projects restore changed, removed and added files, preserve the pre-restore state and reopen', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.project, 'change.txt'), 'before');
  await fs.writeFile(path.join(f.project, 'delete.txt'), 'keep');
  await fs.mkdir(path.join(f.project, 'empty'));
  const checkpoint = await f.capture();
  await fs.writeFile(path.join(f.project, 'change.txt'), 'after');
  await fs.unlink(path.join(f.project, 'delete.txt'));
  await fs.writeFile(path.join(f.project, 'new.txt'), 'new user work');
  const result = await restore(f, checkpoint.id);
  assert.equal(await fs.readFile(path.join(f.project, 'change.txt'), 'utf8'), 'before');
  assert.equal(await fs.readFile(path.join(f.project, 'delete.txt'), 'utf8'), 'keep');
  await assert.rejects(fs.stat(path.join(f.project, 'new.txt')), { code: 'ENOENT' });
  const reopened = await new ProjectSnapshots(path.join(f.base, 'runtime')).init();
  assert.equal((await reopened.list(f.projectId)).length, 2);
  assert.ok((await fs.stat(path.join(f.project, 'empty'))).isDirectory());
  await restore(f, result.safetySnapshotId);
  assert.equal(await fs.readFile(path.join(f.project, 'new.txt'), 'utf8'), 'new user work');
});

test('Git snapshots restore both staged and unstaged changes without git reset', async t => {
  const f = await fixture(t);
  const git = async (...args) => (await promisify(execFile)('git', ['-c', 'core.hooksPath=nonexistent-hooks', ...args], { cwd: f.project, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })).stdout;
  await git('init');
  await fs.writeFile(path.join(f.project, 'file.txt'), 'staged'); await git('add', '.');
  await fs.writeFile(path.join(f.project, 'file.txt'), 'existing dirty edit');
  const before = await git('status', '--porcelain');
  const checkpoint = await f.capture();
  await fs.writeFile(path.join(f.project, 'file.txt'), 'task damage');
  await fs.writeFile(path.join(f.project, 'task.txt'), 'task addition'); await git('add', '.');
  await restore(f, checkpoint.id);
  assert.equal(await fs.readFile(path.join(f.project, 'file.txt'), 'utf8'), 'existing dirty edit');
  assert.equal(await git('show', ':file.txt'), 'staged');
  assert.equal(await git('status', '--porcelain'), before);
});

test('capacity failures and changing files do not commit partial recovery points', async t => {
  const f = await fixture(t, { limits: { totalBytes: 20, fileBytes: 10, files: 5, directories: 5 } });
  await fs.writeFile(path.join(f.project, 'large'), 'a'.repeat(11));
  await assert.rejects(f.capture(), /上限/);
  assert.equal((await f.store.list(f.projectId)).length, 0);
  assert.deepEqual((await fs.readdir(f.store.root)).sort(), ['blobs', 'store.json']);
  await fs.writeFile(path.join(f.project, 'large'), 'small');
  const scan = f.store.scan.bind(f.store);
  f.store.scan = async (root, destination) => {
    const result = await scan(root, destination);
    if (destination) await fs.writeFile(path.join(f.project, 'new'), 'change');
    return result;
  };
  await assert.rejects(f.capture(), /变化/);
  assert.equal((await f.store.list(f.projectId)).length, 0);
});

test('parallel capture deduplicates identical files and reopens the cache without missing an offline edit', async t => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 67 }, (_, i) => fs.writeFile(path.join(f.project, `file-${i}`), 'one')));
  const first = await f.capture();
  assert.equal(first.files, 67);
  assert.equal((await fs.readdir(f.store.blobs)).length, 1);
  await f.store.cacheWrite;
  await fs.writeFile(path.join(f.project, 'file-31'), 'two');
  const reopened = await new ProjectSnapshots(path.join(f.base, 'runtime')).init();
  const readSmall = reopened.readSmall.bind(reopened);
  const reads = [];
  reopened.readSmall = async (file, expected, parentReady) => { reads.push(path.basename(file)); return readSmall(file, expected, parentReady); };
  const second = await reopened.create({ projectId: f.projectId, root: f.project, task: { label: 'next turn' } });
  assert.deepEqual(reads, ['file-31']);
  assert.notEqual(first.id, second.id);
  assert.equal((await fs.readdir(reopened.blobs)).length, 2);
  await restore(f, first.id);
  assert.equal(await fs.readFile(path.join(f.project, 'file-31'), 'utf8'), 'one');
});

test('changing an inventoried parent to a directory link refuses capture', async t => {
  const f = await fixture(t);
  const sub = path.join(f.project, 'folder'), former = path.join(f.base, 'former'), outside = path.join(f.base, 'outside');
  await fs.mkdir(sub); await fs.mkdir(outside);
  await fs.writeFile(path.join(sub, 'file'), 'source');
  await fs.writeFile(path.join(outside, 'file'), 'unsafe');
  const inventory = f.store.inventory.bind(f.store);
  f.store.inventory = async root => {
    const tree = await inventory(root);
    await fs.rename(sub, former);
    await fs.symlink(outside, sub, process.platform === 'win32' ? 'junction' : 'dir');
    return tree;
  };
  await assert.rejects(f.capture(), /链接|联接/);
  assert.equal((await f.store.list(f.projectId)).length, 0);
  assert.deepEqual(await fs.readdir(f.store.blobs), []);
});

test('tampering, traversing paths, foreign project IDs and stale previews refuse restore', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.project, 'file'), 'before');
  const checkpoint = await f.capture();
  const preview = await f.store.preview({ id: checkpoint.id, root: f.project, projectId: f.projectId });
  await fs.writeFile(path.join(f.project, 'file'), 'user changed after preview');
  await assert.rejects(f.store.restore({ id: checkpoint.id, root: f.project, projectId: f.projectId, token: preview.token }), /变化/);
  await assert.rejects(f.store.preview({ id: checkpoint.id, root: f.project, projectId: 'other' }), /其他项目/);
  const manifestFile = path.join(f.store.root, checkpoint.id, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  manifest.files[0].path = '../outside';
  await fs.writeFile(manifestFile, JSON.stringify(manifest));
  await assert.rejects(f.store.preview({ id: checkpoint.id, root: f.project, projectId: f.projectId }), /越界/);
  assert.equal(await fs.readFile(path.join(f.project, 'file'), 'utf8'), 'user changed after preview');
});

test('directory junctions are preserved as links without copying or modifying their external targets', async t => {
  const f = await fixture(t), outside = path.join(f.base, 'outside');
  await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'keep'), 'untouched');
  await fs.symlink(outside, path.join(f.project, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir');
  const checkpoint = await f.capture();
  const manifest = await f.store.read(checkpoint.id);
  assert.equal(manifest.links.length, 1);
  assert.equal(manifest.files.length, 0);
  assert.equal(manifest.links[0].path, 'redirect');
  await restore(f, checkpoint.id);
  assert.ok((await fs.lstat(path.join(f.project, 'redirect'))).isSymbolicLink());
  assert.equal(await fs.readFile(path.join(outside, 'keep'), 'utf8'), 'untouched');
  assert.equal((await f.store.list(f.projectId)).length, 2);
  await assert.rejects(f.store.create({ projectId: f.projectId, root: f.base, task: {} }), /互相包含/);
});

test('failed directory replacement rolls back the original project and keeps the safety point', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.project, 'file'), 'before'); const checkpoint = await f.capture();
  await fs.writeFile(path.join(f.project, 'file'), 'current user work');
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (path.basename(from).startsWith('.thecode-restore-') && to === f.project) throw Object.assign(new Error('controlled sharing violation'), { code: 'EACCES' });
    return rename(from, to);
  };
  try { await assert.rejects(restore(f, checkpoint.id), /占用/); }
  finally { fs.rename = rename; }
  assert.equal(await fs.readFile(path.join(f.project, 'file'), 'utf8'), 'current user work');
  assert.equal((await f.store.list(f.projectId)).length, 2);
  await assert.rejects(fs.stat(f.store.journal), { code: 'ENOENT' });
});

test('restart recovers a restore transaction interrupted between the directory moves', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.project, 'file'), 'current');
  const safety = await f.capture();
  const transaction = randomUUID();
  const staging = path.join(f.base, '.thecode-restore-' + transaction), rollback = path.join(f.base, '.thecode-before-restore-' + transaction);
  await fs.mkdir(staging); await fs.writeFile(path.join(staging, 'file'), 'restored');
  const original = await fs.stat(f.project), staged = await fs.stat(staging);
  await fs.writeFile(f.store.journal, JSON.stringify({ schema: 1, owner: f.store.owner, transaction, projectId: f.projectId,
    root: f.project, staging, rollback, stagedIdentity: { dev: staged.dev, ino: staged.ino }, originalIdentity: { dev: original.dev, ino: original.ino }, safetyId: safety.id }));
  await fs.rename(f.project, rollback);
  await new ProjectSnapshots(path.join(f.base, 'runtime')).init();
  assert.equal(await fs.readFile(path.join(f.project, 'file'), 'utf8'), 'current');
  await assert.rejects(fs.stat(staging), { code: 'ENOENT' });
});

test('a file larger than one GiB is streamed once and reused across recovery points', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  const file = path.join(f.project, 'large-evidence.bin');
  const handle = await fs.open(file, 'wx');
  await handle.truncate(1280 * 1024 ** 2); await handle.close();
  const initialRss = process.memoryUsage().rss;
  let peakRss = initialRss, sourceReads = 0;
  const monitor = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 10);
  const fingerprint = f.store.fingerprint.bind(f.store);
  f.store.fingerprint = async (source, destination) => {
    if (source === file) sourceReads++;
    return fingerprint(source, destination);
  };
  try {
    const first = await f.capture(), second = await f.capture();
    assert.equal(first.totalBytes, 1280 * 1024 ** 2);
    assert.equal(second.totalBytes, first.totalBytes);
    assert.equal(sourceReads, 1);
    assert.equal((await fs.readdir(f.store.blobs)).length, 1);
    assert.ok(peakRss - initialRss < 256 * 1024 ** 2, 'streaming must not buffer the whole file');
    t.diagnostic(JSON.stringify({ fileBytes: first.totalBytes, sourceReads, peakAdditionalRss: peakRss - initialRss, distinctBlobs: 1 }));
  } finally { clearInterval(monitor); }
});

test('insufficient disk space stops capture before creating any committed point', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.project, 'file'), 'current');
  f.store.checkSpace = async () => { throw new Error('磁盘可用空间不足'); };
  await assert.rejects(f.capture(), /空间不足/);
  assert.equal((await f.store.list(f.projectId)).length, 0);
  assert.deepEqual(await fs.readdir(f.store.blobs), []);
});

test('a root Git link refuses an incomplete snapshot of external repository state', async t => {
  const f = await fixture(t), outside = path.join(f.base, 'external-git');
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(f.project, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.capture(), /Git.*外部/);
  assert.equal((await f.store.list(f.projectId)).length, 0);
});

const gitIn = async (cwd, ...args) => (await promisify(execFile)('git', ['-c', 'core.hooksPath=nonexistent-hooks', ...args], {
  cwd, windowsHide: true,
  env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
})).stdout;

test('Git snapshots honor .gitignore and preserve ignored files untouched on restore', async t => {
  const f = await fixture(t);
  await gitIn(f.project, 'init');
  await fs.writeFile(path.join(f.project, '.gitignore'), 'ignored.log\nignored-dir/\n');
  await fs.writeFile(path.join(f.project, 'tracked.txt'), 'original');
  await gitIn(f.project, 'add', '.gitignore', 'tracked.txt');
  await fs.writeFile(path.join(f.project, 'ignored.log'), 'keep-this-log');
  await fs.mkdir(path.join(f.project, 'ignored-dir'));
  await fs.writeFile(path.join(f.project, 'ignored-dir', 'dep.js'), 'module.exports = 1;');

  const checkpoint = await f.capture();
  const manifest = await f.store.read(checkpoint.id);
  assert.ok(!manifest.files.some(file => file.path === 'ignored.log' || file.path.startsWith('ignored-dir/')));
  assert.ok(manifest.skippedPaths.includes('ignored.log'));
  assert.ok(manifest.skippedPaths.includes('ignored-dir'));
  // No write-only git-shadows directory should be created.
  assert.ok(!(await fs.readdir(f.store.root)).includes('git-shadows'));

  await fs.writeFile(path.join(f.project, 'tracked.txt'), 'mutated');
  await fs.writeFile(path.join(f.project, 'extra-task.txt'), 'should be removed');
  await fs.writeFile(path.join(f.project, 'ignored.log'), 'updated-log-keep');

  const preview = await f.store.preview({ id: checkpoint.id, projectId: f.projectId, root: f.project });
  assert.ok(preview.overwrite.includes('tracked.txt'));
  assert.ok(preview.remove.includes('extra-task.txt'));
  assert.ok(!preview.remove.includes('ignored.log'));
  assert.ok(!preview.remove.some(p => p.startsWith('ignored-dir')));
  assert.ok(preview.skipped.includes('ignored.log'));
  assert.ok(preview.preserved.includes('ignored.log'));
  assert.ok(preview.preserved.includes('ignored-dir'));

  await f.store.restore({ id: checkpoint.id, projectId: f.projectId, root: f.project, token: preview.token });
  assert.equal(await fs.readFile(path.join(f.project, 'tracked.txt'), 'utf8'), 'original');
  await assert.rejects(fs.stat(path.join(f.project, 'extra-task.txt')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(f.project, 'ignored.log'), 'utf8'), 'updated-log-keep');
  assert.equal(await fs.readFile(path.join(f.project, 'ignored-dir', 'dep.js'), 'utf8'), 'module.exports = 1;');
});

test('Git snapshots skip untracked files over 2 MiB while preserving them on restore and still snapshotting tracked large files', async t => {
  const f = await fixture(t);
  await gitIn(f.project, 'init');
  const trackedLarge = Buffer.alloc(2 * 1024 * 1024 + 64, 0x41);
  const untrackedLarge = Buffer.alloc(2 * 1024 * 1024 + 128, 0x42);
  await fs.writeFile(path.join(f.project, 'tracked-large.bin'), trackedLarge);
  await fs.writeFile(path.join(f.project, 'small.txt'), 'before');
  await gitIn(f.project, 'add', 'tracked-large.bin', 'small.txt');
  await fs.writeFile(path.join(f.project, 'untracked-large.bin'), untrackedLarge);

  const checkpoint = await f.capture();
  const manifest = await f.store.read(checkpoint.id);
  assert.ok(manifest.files.some(file => file.path === 'tracked-large.bin'));
  assert.ok(!manifest.files.some(file => file.path === 'untracked-large.bin'));
  assert.ok(manifest.skippedPaths.includes('untracked-large.bin'));

  await fs.writeFile(path.join(f.project, 'tracked-large.bin'), 'corrupted');
  await fs.writeFile(path.join(f.project, 'small.txt'), 'after');
  await restore(f, checkpoint.id);

  assert.equal((await fs.readFile(path.join(f.project, 'tracked-large.bin'))).equals(trackedLarge), true);
  assert.equal(await fs.readFile(path.join(f.project, 'small.txt'), 'utf8'), 'before');
  assert.equal((await fs.readFile(path.join(f.project, 'untracked-large.bin'))).equals(untrackedLarge), true);
});

test('P0-1 regression: repo-local core.fsmonitor command never executes during snapshot capture', async t => {
  const f = await fixture(t);
  await gitIn(f.project, 'init');
  await fs.writeFile(path.join(f.project, 'file.txt'), 'clean');
  await gitIn(f.project, 'add', 'file.txt');
  const marker = path.join(f.base, 'fsmonitor-pwned.txt');
  const helper = path.join(f.base, 'fsmon.cjs');
  await fs.writeFile(helper, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`);
  const cmd = `"${process.execPath.replace(/\\/g, '/')}" "${helper.replace(/\\/g, '/')}"`;
  await gitIn(f.project, 'config', 'core.fsmonitor', cmd);

  await f.capture();
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
});

test('P1-1 regression (PoC2): untracked file growing past 2 MiB is classified as overwrite and backed up in safety snapshot', async t => {
  const f = await fixture(t);
  await gitIn(f.project, 'init');
  await fs.writeFile(path.join(f.project, 'tracked.txt'), 't0');
  await gitIn(f.project, 'add', 'tracked.txt');
  await fs.writeFile(path.join(f.project, 'grow.bin'), Buffer.from('small-initial'));

  const s1 = await f.capture();
  const largeBuf = Buffer.alloc(2 * 1024 * 1024 + 256, 0x5a);
  await fs.writeFile(path.join(f.project, 'grow.bin'), largeBuf);

  const preview = await f.store.preview({ id: s1.id, projectId: f.projectId, root: f.project });
  assert.ok(preview.overwrite.includes('grow.bin'), 'grown file must be classified as overwrite');
  assert.ok(!preview.recreate.includes('grow.bin'), 'grown file must not be classified as recreate');

  const res = await f.store.restore({ id: s1.id, projectId: f.projectId, root: f.project, token: preview.token });
  assert.equal(await fs.readFile(path.join(f.project, 'grow.bin'), 'utf8'), 'small-initial');

  // Restoring the before-restore safety snapshot must recover the >2 MiB version!
  await restore(f, res.safetySnapshotId);
  assert.equal((await fs.readFile(path.join(f.project, 'grow.bin'))).equals(largeBuf), true);
});

test('P1-1 regression (PoC3): file edited and newly added to .gitignore is backed up before partial restore', async t => {
  const f = await fixture(t);
  await gitIn(f.project, 'init');
  await fs.writeFile(path.join(f.project, 'notes.txt'), 'v1-tracked');
  await gitIn(f.project, 'add', 'notes.txt');
  const s1 = await f.capture();

  await gitIn(f.project, 'rm', '--cached', 'notes.txt');
  await fs.writeFile(path.join(f.project, '.gitignore'), 'notes.txt\n');
  await fs.writeFile(path.join(f.project, 'notes.txt'), 'v2-important-edit');

  const preview = await f.store.preview({ id: s1.id, projectId: f.projectId, root: f.project });
  assert.ok(preview.overwrite.includes('notes.txt'));

  const res = await f.store.restore({
    id: s1.id, projectId: f.projectId, root: f.project, token: preview.token, paths: ['notes.txt'],
  });
  assert.equal(await fs.readFile(path.join(f.project, 'notes.txt'), 'utf8'), 'v1-tracked');

  const safetyManifest = await f.store.read(res.safetySnapshotId);
  assert.ok(safetyManifest.files.some(file => file.path === 'notes.txt'));
  await restore(f, res.safetySnapshotId);
  assert.equal(await fs.readFile(path.join(f.project, 'notes.txt'), 'utf8'), 'v2-important-edit');
});

test('P1-1 & P2-2 regression: formerly non-ignored dir later ignored with new file agrees between preview, restore, and safety snapshot', async t => {
  const f = await fixture(t);
  await gitIn(f.project, 'init');
  await fs.mkdir(path.join(f.project, 'build'));
  await fs.writeFile(path.join(f.project, 'build', 'a.o'), 'a-v1');
  await gitIn(f.project, 'add', 'build/a.o');
  const s1 = await f.capture();

  await gitIn(f.project, 'rm', '--cached', 'build/a.o');
  await fs.writeFile(path.join(f.project, '.gitignore'), 'build/\n');
  await fs.writeFile(path.join(f.project, 'build', 'b.o'), 'b-new-file');

  const preview = await f.store.preview({ id: s1.id, projectId: f.projectId, root: f.project });
  assert.ok(preview.remove.includes('build/b.o'), 'new file inside target-manifest dir must appear in preview.remove');

  const res = await f.store.restore({ id: s1.id, projectId: f.projectId, root: f.project, token: preview.token });
  await assert.rejects(fs.stat(path.join(f.project, 'build', 'b.o')), { code: 'ENOENT' });

  await restore(f, res.safetySnapshotId);
  assert.equal(await fs.readFile(path.join(f.project, 'build', 'b.o'), 'utf8'), 'b-new-file');
});

test('P2-2 regression: formerly-ignored dir now tracked agrees between preview and full restore', async t => {
  const f = await fixture(t);
  await gitIn(f.project, 'init');
  await fs.writeFile(path.join(f.project, '.gitignore'), 'cache/\n');
  await gitIn(f.project, 'add', '.gitignore');
  await fs.mkdir(path.join(f.project, 'cache'));
  await fs.writeFile(path.join(f.project, 'cache', 'old.txt'), 'ignored-at-s1');
  const s1 = await f.capture();

  // Un-ignore cache/ and track cache/a.txt
  await fs.writeFile(path.join(f.project, '.gitignore'), '');
  await fs.writeFile(path.join(f.project, 'cache', 'a.txt'), 'now-tracked');
  await gitIn(f.project, 'add', '.gitignore', 'cache/a.txt');

  const preview = await f.store.preview({ id: s1.id, projectId: f.projectId, root: f.project });
  assert.ok(preview.remove.includes('cache/a.txt'));
  assert.ok(!preview.preserved.includes('cache'));

  await f.store.restore({ id: s1.id, projectId: f.projectId, root: f.project, token: preview.token });
  await assert.rejects(fs.stat(path.join(f.project, 'cache', 'a.txt')), { code: 'ENOENT' });
});

test('P1-2 regression (PoC8): preserveSkippedEntries refuses symlinked parent and never moves external files', async t => {
  const f = await fixture(t);
  const outsideDir = path.join(f.base, 'outside-secret');
  await fs.mkdir(outsideDir);
  await fs.writeFile(path.join(outsideDir, 'file.bin'), 'external-precious-data');

  await gitIn(f.project, 'init');
  await fs.writeFile(path.join(f.project, 'tracked.txt'), 'v1');
  await gitIn(f.project, 'add', 'tracked.txt');
  await fs.mkdir(path.join(f.project, 'big'));
  await fs.writeFile(path.join(f.project, 'big', 'file.bin'), Buffer.alloc(2 * 1024 * 1024 + 64, 0x33));
  const s1 = await f.capture();

  // Replace big directory with a symlink pointing to outsideDir
  await fs.rm(path.join(f.project, 'big'), { recursive: true, force: true });
  await fs.symlink(outsideDir, path.join(f.project, 'big'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(f.project, 'tracked.txt'), 'v2');

  await restore(f, s1.id);
  assert.equal(await fs.readFile(path.join(outsideDir, 'file.bin'), 'utf8'), 'external-precious-data');

  // Direct unit check on preserveSkippedEntries with a symlinked parent inside rollback
  const fromDir = path.join(f.base, 'fake-rollback'), toDir = path.join(f.base, 'fake-root');
  await fs.mkdir(fromDir); await fs.mkdir(toDir);
  await fs.symlink(outsideDir, path.join(fromDir, 'big'), process.platform === 'win32' ? 'junction' : 'dir');
  const direct = await f.store.preserveSkippedEntries(fromDir, toDir, ['big/file.bin']);
  assert.deepEqual(direct.preserved, []);
  assert.ok(direct.warnings.length > 0);
  assert.equal(await fs.readFile(path.join(outsideDir, 'file.bin'), 'utf8'), 'external-precious-data');
  await assert.rejects(fs.stat(path.join(toDir, 'big', 'file.bin')), { code: 'ENOENT' });
});

test('P1-3 regression (PoC6): glob metacharacter filename [s]ecret.env never leaks gitignored secret.env into blobs', async t => {
  const f = await fixture(t);
  await gitIn(f.project, 'init');
  await fs.writeFile(path.join(f.project, '.gitignore'), 'secret.env\n');
  await fs.writeFile(path.join(f.project, '[s]ecret.env'), 'public-bracket-file');
  await gitIn(f.project, 'add', '.gitignore', '[s]ecret.env');
  await fs.writeFile(path.join(f.project, 'secret.env'), 'TOP-SECRET-TOKEN-VALUE');

  const checkpoint = await f.capture();
  const manifest = await f.store.read(checkpoint.id);
  assert.ok(manifest.files.some(file => file.path === '[s]ecret.env'));
  assert.ok(!manifest.files.some(file => file.path === 'secret.env'));
  assert.ok(manifest.skippedPaths.includes('secret.env'));
  for (const blobName of await fs.readdir(f.store.blobs)) {
    const content = await fs.readFile(path.join(f.store.blobs, blobName), 'utf8');
    assert.ok(!content.includes('TOP-SECRET-TOKEN-VALUE'), 'gitignored secret.env must never be stored in blobs');
  }
});

test('P2-1 regression: preserve failure during recover() is non-fatal and preserves rollback directory', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.project, 'file'), 'current');
  const safety = await f.capture();
  const transaction = randomUUID();
  const staging = path.join(f.base, '.thecode-restore-' + transaction);
  const rollback = path.join(f.base, '.thecode-before-restore-' + transaction);
  await fs.mkdir(staging); await fs.writeFile(path.join(staging, 'file'), 'restored');
  const original = await fs.stat(f.project), staged = await fs.stat(staging);
  await fs.writeFile(f.store.journal, JSON.stringify({
    schema: 1, owner: f.store.owner, transaction, projectId: f.projectId,
    root: f.project, staging, rollback,
    stagedIdentity: { dev: staged.dev, ino: staged.ino },
    originalIdentity: { dev: original.dev, ino: original.ino },
    safetyId: safety.id,
    preservePaths: ['ignored.log'],
  }));
  await fs.rename(f.project, rollback);
  await fs.rename(staging, f.project);
  await fs.writeFile(path.join(rollback, 'ignored.log'), 'important-ignored');

  const reopened = new ProjectSnapshots(path.join(f.base, 'runtime'));
  reopened.preserveSkippedEntries = async () => { throw Object.assign(new Error('EBUSY locked'), { code: 'EBUSY' }); };
  await reopened.init(); // Must NOT throw!
  assert.ok(reopened.recoveryWarnings.length > 0);
  assert.equal(await fs.readFile(path.join(rollback, 'ignored.log'), 'utf8'), 'important-ignored');
  await assert.rejects(fs.stat(reopened.journal), { code: 'ENOENT' });
});


