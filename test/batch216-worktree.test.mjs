import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { WorkspaceGit, updateReviewedHead } from '../src/workspace-git.mjs';
import { waitFor } from './helpers.mjs';
import { change, fixture, git } from './worktree-fixture.mjs';

test('real linked worktree status and line diff reject forged, escaping and linked gitfiles', async t => {
  const { host, main, root } = await fixture(t);
  await change(main, 'tracked.txt', 'unsaved in main');
  const project = await host.invoke('worktreeCreate');
  assert.equal((await fs.lstat(path.join(project.path, '.git'))).isFile(), true);
  assert.equal((await host.invoke('worktreeList'))[0].id, project.id);
  assert.equal(await fs.readFile(path.join(project.path, 'tracked.txt'), 'utf8'), 'original\n');
  await change(project.path, 'tracked.txt', 'worktree changed');
  const workspace = new WorkspaceGit(project.path);
  const status = await workspace.status({ includeStats: true });
  assert.equal(status.branch, project.worktree.branch);
  assert.equal(status.added, 1);
  assert.match((await workspace.diff({ path: 'tracked.txt' })).diff, /-original\r?\n\+worktree changed/);
  assert.equal(await fs.readFile(path.join(main, 'tracked.txt'), 'utf8'), 'unsaved in main\n');

  const fake = path.join(root, 'fake');
  await fs.mkdir(fake);
  const fakeGit = path.join(fake, '.git');
  await fs.copyFile(path.join(project.path, '.git'), fakeGit);
  await assert.rejects(new WorkspaceGit(fake).status(), { code: 'GIT_BOUNDARY' });
  await fs.unlink(fakeGit);
  await fs.writeFile(fakeGit, `gitdir: ${path.join(main, '.git')}\n`);
  await assert.rejects(new WorkspaceGit(fake).status(), { code: 'GIT_BOUNDARY' });
  await fs.unlink(fakeGit);
  try { await fs.symlink(path.join(project.path, '.git'), fakeGit, 'file'); }
  catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    await fs.symlink(path.join(main, '.git'), fakeGit, 'junction');
  }
  await assert.rejects(new WorkspaceGit(fake).status(), { code: 'GIT_BOUNDARY' });
});

test('dirty and unmerged worktrees are retained, and force cannot remove an active worktree', async t => {
  const { host } = await fixture(t);
  const { id: projectId, path: cwd } = await host.invoke('worktreeCreate');
  await change(cwd, 'tracked.txt', 'unsaved');
  await assert.rejects(host.invoke('worktreeRemove', { projectId }), { code: 'WORKTREE_DIRTY' });
  assert.equal(await fs.readFile(path.join(cwd, 'tracked.txt'), 'utf8'), 'unsaved\n');
  git(cwd, 'add', 'tracked.txt');
  git(cwd, 'commit', '-qm', 'unmerged');
  await assert.rejects(host.invoke('worktreeRemove', { projectId }), { code: 'WORKTREE_UNMERGED' });
  await host.invoke('projectSwitch', { projectId });
  await host.invoke('connect');
  const { activeThread: threadId } = await host.invoke('newThread');
  const receipt = await host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
  assert.equal(receipt.projectSnapshotId, undefined);
  await assert.rejects(host.invoke('worktreeRemove', { projectId, force: true }), { code: 'WORKTREE_ACTIVE' });
  await host.invoke('interrupt', { threadId, expectedTurnId: receipt.turnId });
  await waitFor(() => !host.runningTurns.has(threadId));
  await host.invoke('worktreeRemove', { projectId, force: true });
  await assert.rejects(fs.stat(cwd), { code: 'ENOENT' });
});

test('preview is side-effect free and merge protects dirty, changed and conflicting main', async t => {
  const { host, main } = await fixture(t);
  const { id: projectId, path: cwd, worktree } = await host.invoke('worktreeCreate');
  await change(cwd, 'tracked.txt', 'worktree edit', true);
  await change(main, 'main.txt', 'main edit', true);
  const head = git(main, 'rev-parse', 'HEAD');
  const count = git(main, 'count-objects', '-v');
  const preview = await host.invoke('worktreePreviewMerge', { projectId });
  assert.deepEqual([preview.targetBranch, preview.commitCount, preview.files, preview.conflict], ['main', 1, ['tracked.txt'], false]);
  assert.equal(git(main, 'count-objects', '-v'), count);
  assert.equal(git(main, 'rev-parse', 'HEAD'), head);
  assert.equal(git(main, 'status', '--porcelain'), '');
  await assert.rejects(host.invoke('worktreeMerge', { projectId, head: 'changed' }), { code: 'WORKTREE_CHANGED' });
  const merged = await host.invoke('worktreeMerge', { projectId, head: preview.head, tip: preview.tip });
  assert.equal(git(main, 'rev-parse', 'HEAD'), merged.head);
  assert.equal(git(main, 'rev-parse', 'HEAD^2'), git(main, 'rev-parse', worktree.branch));
  assert.equal(await fs.readFile(path.join(main, 'tracked.txt'), 'utf8'), 'worktree edit\n');
  await host.invoke('worktreeRemove', { projectId });
  await assert.rejects(fs.stat(cwd), { code: 'ENOENT' });

  const conflict = await host.invoke('worktreeCreate');
  await change(conflict.path, 'tracked.txt', 'topic conflict', true);
  await change(main, 'tracked.txt', 'main conflict', true);
  const conflictHead = git(main, 'rev-parse', 'HEAD');
  assert.equal((await host.invoke('worktreePreviewMerge', { projectId: conflict.id })).conflict, true);
  await assert.rejects(host.invoke('worktreeMerge', { projectId: conflict.id }), { code: 'WORKTREE_CONFLICT' });
  assert.equal(git(main, 'rev-parse', 'HEAD'), conflictHead);
  assert.equal(git(main, 'status', '--porcelain'), '');
  assert.equal(await fs.readFile(path.join(main, 'tracked.txt'), 'utf8'), 'main conflict\n');
  await change(main, 'tracked.txt', 'dirty main');
  await assert.rejects(host.invoke('worktreePreviewMerge', { projectId: conflict.id }), { code: 'WORKTREE_DIRTY' });
  await assert.rejects(host.invoke('worktreeMerge', { projectId: conflict.id }), { code: 'WORKTREE_DIRTY' });
});

test('review and merge both reject residual edits, including changes after review, without dropping files', async t => {
  const { host, main } = await fixture(t);
  const { id: projectId, path: cwd } = await host.invoke('worktreeCreate');
  const original = git(main, 'rev-parse', 'HEAD');
  const preview = () => host.invoke('worktreePreviewMerge', { projectId });
  await change(cwd, 'tracked.txt', 'first part', true);
  const { head, tip } = await preview();
  const merge = () => host.invoke('worktreeMerge', { projectId, head, tip });
  for (const step of ['unstaged', 'staged', 'new']) {
    if (step === 'unstaged') await change(cwd, 'tracked.txt', 'second part');
    if (step === 'staged') git(cwd, 'add', 'tracked.txt');
    if (step === 'new') {
      git(cwd, 'commit', '-qm', 'second part');
      await change(cwd, 'new.txt', 'not tracked');
    }
    const status = git(cwd, 'status', '--porcelain');
    await assert.rejects(preview(), { code: 'WORKTREE_DIRTY' });
    await assert.rejects(merge(), { code: 'WORKTREE_DIRTY' });
    assert.equal(git(main, 'rev-parse', 'HEAD'), original);
    assert.equal(git(cwd, 'status', '--porcelain'), status);
    assert.equal(await fs.readFile(path.join(cwd, 'tracked.txt'), 'utf8'), 'second part\n');
  }
  assert.equal(await fs.readFile(path.join(cwd, 'new.txt'), 'utf8'), 'not tracked\n');
  git(cwd, 'add', 'new.txt');
  git(cwd, 'commit', '-qm', 'include new file');
  await assert.rejects(merge(), { code: 'WORKTREE_CHANGED' });
  await assert.rejects(host.invoke('worktreeMerge', { projectId }), { code: 'WORKTREE_CHANGED' });
  const ready = await preview();
  await host.invoke('worktreeMerge', { projectId, head: ready.head, tip: ready.tip });
  assert.equal(await fs.readFile(path.join(main, 'tracked.txt'), 'utf8'), 'second part\n');
  assert.equal(await fs.readFile(path.join(main, 'new.txt'), 'utf8'), 'not tracked\n');
});

test('a running source writer blocks a clean merge, read-only analysis can stay, removal waits for both', async t => {
  const { host, main } = await fixture(t);
  const { id: projectId, path: cwd } = await host.invoke('worktreeCreate');
  await change(cwd, 'tracked.txt', 'finished', true);
  const { head, tip } = await host.invoke('worktreePreviewMerge', { projectId });
  await host.invoke('projectSwitch', { projectId });
  await host.invoke('connect');
  const start = async analysis => {
    const { activeThread: threadId } = await host.invoke('newThread', { analysis });
    const { turnId } = await host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
    return async () => {
      await host.invoke('resumeThread', { threadId });
      await host.invoke('interrupt', { threadId, expectedTurnId: turnId });
      await waitFor(() => !host.runningTurns.has(threadId));
    };
  };
  const stopWriter = await start(false);
  const stopReader = await start(true);
  await assert.rejects(host.invoke('worktreePreviewMerge', { projectId }), { code: 'WORKTREE_ACTIVE' });
  await assert.rejects(host.invoke('worktreeMerge', { projectId, head, tip }), { code: 'WORKTREE_ACTIVE' });
  assert.equal(git(main, 'rev-parse', 'HEAD'), head);
  await stopWriter();
  await host.invoke('worktreeMerge', { projectId, head, tip });
  assert.equal(git(main, 'rev-parse', 'HEAD'), tip);
  assert.equal(host.runningTurns.size, 1);
  await assert.rejects(host.invoke('worktreeRemove', { projectId }), { code: 'WORKTREE_ACTIVE' });
  await stopReader();
});

test('two linked writers and a reader survive a lower cap, memory pressure and stopping either writer', async t => {
  const GiB = 1024 ** 3;
  let free = 8 * GiB;
  const { host, main } = await fixture(t, { memoryBudget: { free: () => free } });
  await host.invoke('setWriteConcurrency', { setting: 2 });
  const a = await host.invoke('worktreeCreate');
  const b = await host.invoke('worktreeCreate');
  await host.invoke('connect');
  const open = async (projectId, analysis = false) => {
    await host.invoke('projectSwitch', { projectId });
    return (await host.invoke('newThread', { analysis })).activeThread;
  };
  const send = threadId => host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
  const stop = async ({ threadId, turnId }) => {
    await host.invoke('resumeThread', { threadId });
    await host.invoke('interrupt', { threadId, expectedTurnId: turnId });
    await waitFor(() => !host.runningTurns.has(threadId));
  };
  const first = await send(await open(a.id));
  await assert.rejects(send(await open(a.id)), { code: 'WORKSPACE_BUSY' });
  const next = await open(b.id);
  free = GiB;
  await assert.rejects(send(next), /内存不足/);
  assert.equal(host.state().writeConcurrency.blocked, 'memory');
  free = 8 * GiB;
  const second = await send(next);
  const reader = await send(await open(b.id, true));
  assert.equal(host.runningTurns.size, 3);
  assert.equal(host.state().writeConcurrency.running, 2);
  for (const [turn, project, text] of [[first, a, 'a'], [second, b, 'b']]) {
    const exec = host.runningExecution.get(turn.threadId);
    assert.equal(exec.workspacePath, project.path);
    await change(exec.workspacePath, 'tracked.txt', text);
  }
  assert.equal(await fs.readFile(path.join(main, 'tracked.txt'), 'utf8'), 'original\n');
  await host.invoke('setWriteConcurrency', { setting: 1 });
  assert.equal(host.runningTurns.size, 3);
  assert.equal(host.state().writeConcurrency.blocked, 'limit');
  await stop(first);
  assert.equal(host.runningTurns.get(second.threadId), second.turnId);
  assert.equal(host.state().writeConcurrency.blocked, 'limit');
  assert.equal(await fs.readFile(path.join(a.path, 'tracked.txt'), 'utf8'), 'a\n');
  assert.equal(await fs.readFile(path.join(b.path, 'tracked.txt'), 'utf8'), 'b\n');
  await stop(second);
  assert.equal(host.state().writeConcurrency.blocked, null);
  assert.equal(host.runningTurns.size, 1);
  await stop(reader);
});

test('a later conflicting task cannot partially land an earlier one, and a stale batch cannot be applied', async t => {
  const { host, main, root } = await fixture(t);
  const a = await host.invoke('worktreeCreate');
  const b = await host.invoke('worktreeCreate');
  await change(a.path, 'tracked.txt', 'left', true);
  await change(b.path, 'tracked.txt', 'right', true);
  const projectIds = [a.id, b.id];
  const snapshot = () => [main, a.path, b.path].map(dir => [
    git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain'), git(dir, 'show', 'HEAD:tracked.txt'),
  ]);
  const original = snapshot();
  const objects = git(main, 'count-objects', '-v');
  const preview = await host.invoke('worktreePreviewMerge', { projectIds });
  assert.equal(preview.conflict, true);
  assert.equal(preview.conflictProjectId, b.id);
  assert.deepEqual(preview.overlap, ['tracked.txt']);
  assert.deepEqual(preview.conflictFiles, ['tracked.txt']);
  assert.equal(preview.selectedFile, 'tracked.txt');
  assert.match(preview.conflictDiff, /-left\r?\n\+right/);
  assert.doesNotMatch(preview.conflictDiff, /<<<<<<<|>>>>>>>/);
  assert.equal(preview.tree, null);
  assert.equal(preview.diff, null);
  await assert.rejects(host.invoke('worktreeMerge', { projectIds, ...preview }), { code: 'WORKTREE_CONFLICT' });
  assert.deepEqual(snapshot(), original);
  assert.equal(git(main, 'count-objects', '-v'), objects);
  assert.equal((await fs.readdir(path.join(root, 'chat-workspaces'))).some(name => name.startsWith('merge-preview-')), false);
  await change(b.path, 'tracked.txt', 'original', true);
  await change(b.path, 'right.txt', 'right', true);
  const ok = await host.invoke('worktreePreviewMerge', { projectIds });
  assert.equal(ok.conflict, false);
  await assert.rejects(host.invoke('worktreeMerge', { projectIds: [b.id, a.id], ...ok }), { code: 'WORKTREE_CHANGED' });
  await assert.rejects(host.invoke('worktreeMerge', { projectIds, ...ok, tree: undefined }), { code: 'WORKTREE_CHANGED' });
  await change(b.path, 'later.txt', 'uncommitted');
  await assert.rejects(host.invoke('worktreeMerge', { projectIds, ...ok }), { code: 'WORKTREE_DIRTY' });
  assert.equal(git(main, 'rev-parse', 'HEAD'), original[0][0]);
  assert.equal(await fs.readFile(path.join(b.path, 'later.txt'), 'utf8'), 'uncommitted\n');
});

test('conflicting preferences only materialize in a reviewed trial and preserve both originals', async t => {
  const { host, main } = await fixture(t);
  const a = await host.invoke('worktreeCreate');
  const b = await host.invoke('worktreeCreate');
  await change(a.path, 'tracked.txt', 'left', true);
  await change(b.path, 'tracked.txt', 'right', true);
  await change(a.path, 'a.txt', 'a', true);
  await change(b.path, 'b.txt', 'b', true);
  const projectIds = [a.id, b.id];
  const review = await host.invoke('worktreePreviewMerge', { projectIds });
  assert.deepEqual(review.choices.map(item => item.side), ['left', 'right']);
  const trial = [];
  for (const { side, tree } of review.choices) {
    const args = { projectIds, head: review.head, tips: review.tips, tree, resolution: side };
    await assert.rejects(host.invoke('worktreeMerge', args), { code: 'WORKTREE_INPUT' });
    await assert.rejects(host.invoke('worktreePrepareMerge', { ...args, tree: review.head }), { code: 'WORKTREE_CHANGED' });
    const copy = await host.invoke('worktreePrepareMerge', args);
    trial.push(copy);
    assert.equal(copy.worktree.trial.resolution, side);
    assert.equal(git(copy.path, 'rev-parse', 'HEAD^{tree}'), tree);
    assert.equal(git(copy.path, 'show', 'HEAD:tracked.txt'), side);
    assert.equal(git(copy.path, 'show', 'HEAD:a.txt'), 'a');
    assert.equal(git(copy.path, 'show', 'HEAD:b.txt'), 'b');
    assert.equal(git(main, 'rev-parse', 'HEAD'), review.head);
  }
  const projectId = trial[1].id;
  const ready = await host.invoke('worktreePreviewMerge', { projectId });
  assert.equal(ready.conflict, false);
  await host.invoke('worktreeMerge', { projectId, ...ready });
  assert.equal(git(main, 'show', 'HEAD:tracked.txt'), 'right');
  assert.equal(git(a.path, 'show', 'HEAD:tracked.txt'), 'left');
  assert.equal(git(b.path, 'show', 'HEAD:tracked.txt'), 'right');
  assert.equal(git(trial[0].path, 'show', 'HEAD:tracked.txt'), 'left');
});

test('file removal, binary and multiple conflicts do not offer a blanket preference', async t => {
  const { host, main } = await fixture(t);
  const a = await host.invoke('worktreeCreate');
  const b = await host.invoke('worktreeCreate');
  git(a.path, 'rm', '--quiet', 'tracked.txt');
  git(a.path, 'commit', '-qm', 'remove');
  await change(b.path, 'tracked.txt', 'changed', true);
  const projectIds = [a.id, b.id];
  const preview = () => host.invoke('worktreePreviewMerge', { projectIds });
  const deletion = await preview();
  assert.ok(deletion.conflict);
  assert.deepEqual(deletion.choices, []);
  for (const [project, name] of [[a, 'A'], [b, 'B']]) {
    await change(project.path, 'tracked.txt', name + '\0binary');
    git(project.path, 'add', '--', 'tracked.txt');
    git(project.path, 'commit', '-qm', 'binary ' + name);
  }
  const binary = await preview();
  assert.ok(binary.conflict);
  assert.deepEqual(binary.choices, []);
  await change(a.path, 'tracked.txt', 'A', true);
  await change(b.path, 'tracked.txt', 'B', true);
  await change(a.path, 'new.txt', 'added by A', true);
  await change(b.path, 'new.txt', 'added by B', true);
  const multi = await preview();
  assert.deepEqual(multi.conflictFiles.sort(), ['new.txt', 'tracked.txt']);
  assert.deepEqual(multi.choices, []);
  await assert.rejects(host.invoke('worktreePrepareMerge', { projectIds, ...multi, resolution: 'right' }), { code: 'WORKTREE_CONFLICT' });
  assert.equal(git(main, 'show', 'HEAD:tracked.txt'), 'original');
});

test('preview describes the actual combined tree, including non-overlapping edits to one file', async t => {
  const { host, main, root } = await fixture(t);
  const lines = ['first', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'last'];
  await change(main, 'tracked.txt', lines.join('\n'), true);
  const a = await host.invoke('worktreeCreate');
  const b = await host.invoke('worktreeCreate');
  const c = await host.invoke('worktreeCreate');
  await change(a.path, 'tracked.txt', lines.with(0, 'first A').join('\n'), true);
  await change(b.path, 'tracked.txt', lines.with(-1, 'last B').join('\n'), true);
  await change(c.path, 'C.txt', 'feature C', true);
  await change(main, 'original.txt', 'unrelated', true);
  const projectIds = [a.id, b.id, c.id];
  const before = git(main, 'rev-parse', 'HEAD');
  const objects = git(main, 'count-objects', '-v');
  const preview = await host.invoke('worktreePreviewMerge', { projectIds });
  assert.equal(preview.conflict, false);
  assert.equal(preview.commitCount, 3);
  assert.deepEqual(preview.overlap, ['tracked.txt']);
  assert.deepEqual(preview.files, ['C.txt', 'tracked.txt']);
  assert.match(preview.diff, /\+first A/);
  assert.match(preview.diff, /\+last B/);
  assert.match(preview.diff, /\+feature C/);
  assert.doesNotMatch(preview.diff, /unrelated/);
  assert.equal(preview.truncated, false);
  const file = await host.invoke('worktreePreviewMerge', { projectIds, file: 'C.txt' });
  assert.match(file.diff, /\+feature C/);
  assert.doesNotMatch(file.diff, /first A|last B/);
  await assert.rejects(host.invoke('worktreePreviewMerge', { projectIds, file: 'original.txt' }), { code: 'WORKTREE_INPUT' });
  assert.equal(git(main, 'count-objects', '-v'), objects);
  assert.equal(git(main, 'rev-parse', 'HEAD'), before);
  assert.equal((await fs.readdir(path.join(root, 'chat-workspaces'))).length, 3);
  const applied = await host.invoke('worktreeMerge', { projectIds, ...preview });
  assert.equal(applied.previousHead, before);
  assert.equal(applied.head, git(main, 'rev-parse', 'HEAD'));
  assert.equal(preview.tree, git(main, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(git(main, 'status', '--porcelain'), '');
  for (const tip of [before, ...preview.tips]) git(main, 'merge-base', '--is-ancestor', tip, 'HEAD');
  assert.equal(await fs.readFile(path.join(main, 'tracked.txt'), 'utf8'), lines.with(0, 'first A').with(-1, 'last B').join('\n') + '\n');
  assert.equal(await fs.readFile(path.join(main, 'C.txt'), 'utf8'), 'feature C\n');
  await assert.rejects(host.invoke('worktreeMerge', { projectIds, ...preview }), { code: 'WORKTREE_CHANGED' });
  for (const invalid of [[], [a.id, a.id], Array.from({ length: 65 }, (_, i) => String(i))]) {
    await assert.rejects(host.invoke('worktreePreviewMerge', { projectIds: invalid }), { code: 'WORKTREE_INPUT' });
  }
});

test('a real integration checkout exposes a shortcut collision without updating main, and stale trials cannot land', async t => {
  const { host, main } = await fixture(t);
  const shortcuts = dir => ['search.txt', 'settings.txt'].map(file => readFileSync(path.join(dir, file), 'utf8').trim());
  const passes = dir => new Set(shortcuts(dir)).size === 2;
  await change(main, 'search.txt', 'Ctrl+F', true);
  await change(main, 'settings.txt', 'Ctrl+J', true);
  const a = await host.invoke('worktreeCreate');
  const b = await host.invoke('worktreeCreate');
  await change(a.path, 'search.txt', 'Ctrl+K', true);
  await change(b.path, 'settings.txt', 'Ctrl+K', true);
  assert.ok(passes(a.path) && passes(b.path));
  const projectIds = [a.id, b.id];
  const review = await host.invoke('worktreePreviewMerge', { projectIds });
  assert.equal(review.conflict, false);
  assert.deepEqual(review.overlap, []);
  assert.deepEqual(review.shortcuts, [
    { projectId: a.id, file: 'search.txt', previous: 'Ctrl+F', key: 'Ctrl+K' },
    { projectId: b.id, file: 'settings.txt', previous: 'Ctrl+J', key: 'Ctrl+K' },
  ]);
  const keep = { projectIds, ...review, keepShortcutFor: a.id };
  await assert.rejects(host.invoke('worktreeMerge', keep), { code: 'WORKTREE_INPUT' });
  await assert.rejects(host.invoke('worktreePrepareMerge', { ...keep, keepShortcutFor: 'other' }), { code: 'WORKTREE_CHANGED' });
  const indexes = () => [main, a.path, b.path].map(dir => readFileSync(path.resolve(dir, git(dir, 'rev-parse', '--git-path', 'index'))));
  const originalIndexes = indexes();
  const one = await host.invoke('worktreePrepareMerge', keep);
  const two = await host.invoke('worktreePrepareMerge', { ...keep, keepShortcutFor: b.id });
  assert.deepEqual(indexes(), originalIndexes);
  assert.deepEqual(shortcuts(one.path), ['Ctrl+K', 'Ctrl+J']);
  assert.deepEqual(shortcuts(two.path), ['Ctrl+F', 'Ctrl+K']);
  assert.deepEqual(one.worktree.trial.bindings, [{ projectId: a.id, key: 'Ctrl+K' }, { projectId: b.id, key: 'Ctrl+J' }]);
  assert.deepEqual(shortcuts(main), ['Ctrl+F', 'Ctrl+J']);
  assert.deepEqual(shortcuts(a.path), ['Ctrl+K', 'Ctrl+J']);
  assert.deepEqual(shortcuts(b.path), ['Ctrl+F', 'Ctrl+K']);
  const trial = await host.invoke('worktreePrepareMerge', { projectIds, ...review });
  const projectId = trial.id;
  assert.equal(git(trial.path, 'rev-parse', 'HEAD^{tree}'), review.tree);
  assert.equal(git(main, 'rev-parse', 'HEAD'), review.head);
  assert.deepEqual(shortcuts(main), ['Ctrl+F', 'Ctrl+J']);
  assert.equal(passes(trial.path), false);
  assert.deepEqual(shortcuts(trial.path), ['Ctrl+K', 'Ctrl+K']);
  await assert.rejects(host.invoke('worktreePrepareMerge', { projectId }), { code: 'WORKTREE_INPUT' });
  await assert.rejects(host.invoke('worktreePreviewMerge', { projectIds: [a.id, projectId] }), { code: 'WORKTREE_INPUT' });
  await change(trial.path, 'settings.txt', 'Ctrl+J', true);
  assert.ok(passes(trial.path));
  assert.deepEqual(shortcuts(b.path), ['Ctrl+F', 'Ctrl+K']);
  const ready = await host.invoke('worktreePreviewMerge', { projectId });
  assert.equal(ready.conflict, false);
  const oldTrial = await host.invoke('worktreePrepareMerge', { projectIds, ...review });
  await host.invoke('worktreeMerge', { projectId, head: ready.head, tip: ready.tip });
  assert.ok(passes(main));
  assert.deepEqual(shortcuts(main), ['Ctrl+K', 'Ctrl+J']);
  assert.equal(git(main, 'rev-parse', 'HEAD^{tree}'), ready.tree);
  await assert.rejects(host.invoke('worktreePreviewMerge', { projectId: oldTrial.id }), { code: 'WORKTREE_CHANGED' });
  assert.equal(git(main, 'status', '--porcelain'), '');
  assert.deepEqual(shortcuts(oldTrial.path), ['Ctrl+K', 'Ctrl+K']);
});

test('shortcut trial restores only a verified binding and declines ambiguous JSON changes', async t => {
  const { host, main } = await fixture(t);
  const json = (key, other = false) => JSON.stringify({ shortcut: key, other });
  await change(main, '搜索.json', json('Alt+F'), true);
  await change(main, '设置.json', json('Alt+J'), true);
  const a = await host.invoke('worktreeCreate');
  const b = await host.invoke('worktreeCreate');
  await change(a.path, '搜索.json', json('Alt+T'), true);
  await change(b.path, '设置.json', json('Alt+T'), true);
  await change(b.path, '设置功能.txt', '保留新功能', true);
  const projectIds = [a.id, b.id];
  const preview = () => host.invoke('worktreePreviewMerge', { projectIds });
  const review = await preview();
  assert.match(review.diff, /\+\+\+ b\/搜索.json/);
  const copy = await host.invoke('worktreePrepareMerge', { projectIds, ...review, keepShortcutFor: a.id });
  assert.equal(git(copy.path, 'show', 'HEAD:设置功能.txt'), '保留新功能');
  assert.equal(git(copy.path, 'show', 'HEAD:设置.json'), json('Alt+J'));
  assert.equal(git(copy.path, 'show', 'HEAD:搜索.json'), json('Alt+T'));
  await change(b.path, '设置.json', json('Alt+T', true), true);
  const ambiguous = await preview();
  assert.equal(ambiguous.shortcuts, null);
  await assert.rejects(host.invoke('worktreePrepareMerge', { projectIds, ...ambiguous, keepShortcutFor: a.id }), { code: 'WORKTREE_CHANGED' });
  assert.equal(git(b.path, 'show', 'HEAD:设置.json'), json('Alt+T', true));
});

test('merge preserves repository signing requirements and catches a last-moment checkout at the same commit', async t => {
  const { host, main } = await fixture(t);
  const { id: projectId, path: cwd } = await host.invoke('worktreeCreate');
  await change(cwd, 'tracked.txt', 'approved', true);
  const review = await host.invoke('worktreePreviewMerge', { projectId });
  git(main, 'config', 'merge.verifySignatures', 'true');
  await assert.rejects(host.invoke('worktreeMerge', { projectId, ...review }), { code: 'WORKTREE_SIGNATURE' });
  assert.equal(git(main, 'config', '--get', 'merge.verifySignatures'), 'true');
  assert.equal(git(main, 'rev-parse', 'HEAD'), review.head);
  git(main, 'config', '--unset', 'merge.verifySignatures');
  const manager = host.projectService.worktrees;
  const original = manager.reviewedResult.bind(manager);
  manager.reviewedResult = async (...args) => {
    const inputs = await original(...args);
    git(main, 'switch', '-q', '-c', 'other');
    return inputs;
  };
  await assert.rejects(host.invoke('worktreeMerge', { projectId, ...review }), { code: 'WORKTREE_CHANGED' });
  assert.equal(git(main, 'rev-parse', 'main'), review.head);
  assert.equal(git(main, 'rev-parse', 'other'), review.head);
  assert.equal(git(main, 'status', '--porcelain'), '');
  assert.equal(readFileSync(path.join(main, 'tracked.txt'), 'utf8'), 'original\n');
});

test('Git holds the confirmed branch during checkout and releases the lock on abort', async t => {
  const { host, main } = await fixture(t);
  const { id: projectId, path: cwd } = await host.invoke('worktreeCreate');
  await change(cwd, 'tracked.txt', 'approved', true);
  const preview = await host.invoke('worktreePreviewMerge', { projectId });
  const repo = await new WorkspaceGit(main).repository();
  git(main, 'branch', 'other');
  await assert.rejects(updateReviewedHead(repo, preview.tip, preview.head, () => assert.fail('stale version')), { code: 'WORKTREE_CHANGED' });
  await assert.rejects(updateReviewedHead(repo, preview.head, preview.tip, async () => {
    assert.throws(() => git(main, 'switch', '-q', 'other'), /cannot lock ref|HEAD\.lock|locked/i);
    assert.equal(git(main, 'symbolic-ref', '--short', 'HEAD'), 'main');
    throw new Error('test abort');
  }), /test abort/);
  git(main, 'switch', '-q', 'other');
  git(main, 'switch', '-q', 'main');
  assert.equal(git(main, 'rev-parse', 'main'), preview.head);
  assert.equal(git(main, 'status', '--porcelain'), '');
  await host.invoke('worktreeMerge', { projectId, ...preview });
  assert.equal(git(main, 'rev-parse', 'main'), preview.tip);
  assert.equal(git(main, 'rev-parse', 'other'), preview.head);
  assert.equal(git(main, 'status', '--porcelain'), '');
});

test('ignored files and directories are retained before the fast-forward writes any path', async t => {
  const { host, main } = await fixture(t);
  const { id: projectId, path: cwd } = await host.invoke('worktreeCreate');
  await change(cwd, 'tracked.txt', 'approved', true);
  await change(cwd, 'occupied', 'target', true);
  const preview = await host.invoke('worktreePreviewMerge', { projectId });
  const merge = () => host.invoke('worktreeMerge', { projectId, ...preview });
  const local = path.join(main, 'occupied');
  await fs.appendFile(path.join(main, '.git', 'info', 'exclude'), '\noccupied\n');
  await fs.writeFile(local, 'ignored local contents');
  assert.equal(git(main, 'status', '--porcelain'), '');
  await assert.rejects(merge(), { code: 'WORKTREE_DIRTY' });
  assert.equal(await fs.readFile(local, 'utf8'), 'ignored local contents');
  await fs.rename(local, path.join(main, 'kept.txt'));
  await fs.appendFile(path.join(main, '.git', 'info', 'exclude'), 'kept.txt\n');
  await fs.mkdir(local);
  await fs.writeFile(path.join(local, 'important.txt'), 'retained');
  await assert.rejects(merge(), { code: 'WORKTREE_DIRTY' });
  assert.equal(await fs.readFile(path.join(local, 'important.txt'), 'utf8'), 'retained');
  assert.equal(await fs.readFile(path.join(main, 'tracked.txt'), 'utf8'), 'original\n');
  assert.equal(git(main, 'rev-parse', 'main'), preview.head);
  assert.equal(git(main, 'status', '--porcelain'), '');
});

test('removing a clean checkout cannot silently discard ignored local work', async t => {
  const { host, main } = await fixture(t);
  await change(main, '.gitignore', 'local-only/', true);
  const p = await host.invoke('worktreeCreate');
  await fs.mkdir(path.join(p.path, 'local-only'));
  const file = path.join(p.path, 'local-only', 'work.txt');
  await fs.writeFile(file, 'untracked local work');
  assert.equal(git(p.path, 'status', '--porcelain'), '');
  await assert.rejects(host.invoke('worktreeRemove', { projectId: p.id }), { code: 'WORKTREE_DIRTY' });
  assert.equal(await fs.readFile(file, 'utf8'), 'untracked local work');
  assert.ok((await host.invoke('worktreeList')).some(item => item.id === p.id));
});

test('memory pressure defers only the extra scheduled writer and the same turn survives recovery', async t => {
  const GiB = 1024 ** 3;
  let free = GiB;
  const { host } = await fixture(t, { heavySlots: 2, memoryBudget: { free: () => free } });
  const project = await host.invoke('worktreeCreate');
  let now = Date.now();
  host.automations.clock = () => now;
  const { rules: [rule] } = await host.invoke('automationSave', {
    name: 'Memory test', prompt: 'scheduled task', permission: 'project', projectId: project.id,
    schedule: { kind: 'interval', hours: 1 },
  });
  await host.invoke('connect');
  const { activeThread: threadId } = await host.invoke('newThread');
  const receipt = await host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
  now = rule.nextRun;
  await host.automations.tick();
  assert.equal(host.automations.running.size, 0);
  assert.match(host.automations.data.inbox[0].summary, /内存不足.*延后/);
  now += 60_000;
  await host.automations.tick();
  assert.equal(host.automations.data.inbox.length, 1);
  free = 4 * GiB;
  now += 60_000;
  await host.automations.tick();
  await waitFor(() => host.automations.data.inbox[0].status === 'completed', 10_000);
  assert.equal(host.runningTurns.get(threadId), receipt.turnId);
  await host.invoke('interrupt', { threadId, expectedTurnId: receipt.turnId });
  await waitFor(() => !host.runningTurns.has(threadId));
});

test('a scheduled writer in another worktree defers while the default single slot is full and resumes later', async t => {
  const { host } = await fixture(t, { memoryBudget: { free: () => 1024 ** 3 } });
  const project = await host.invoke('worktreeCreate');
  let now = Date.now();
  host.automations.clock = () => now;
  const { rules: [rule] } = await host.invoke('automationSave', {
    name: 'Scheduled worktree', prompt: 'scheduled task', permission: 'project', projectId: project.id,
    schedule: { kind: 'interval', hours: 1 },
  });
  await host.invoke('connect');
  const { activeThread: threadId } = await host.invoke('newThread');
  const receipt = await host.invoke('send', { threadId, text: 'wait-for-stop', requestId: randomUUID() });
  const second = (await host.invoke('newThread', { firstSend: true, workspace: 'worktree' })).activeThread;
  await assert.rejects(host.invoke('send', { threadId: second, text: 'wait-for-stop', requestId: randomUUID() }), { code: 'HEAVY_SLOT_BUSY' });
  now = rule.nextRun;
  await host.automations.tick();
  assert.equal(host.runningTurns.size, 1);
  assert.equal(host.automations.running.size, 0);
  assert.match((await host.invoke('automationList')).inbox[0].summary, /写入任务槽已满.*延后/);
  now += 60_000;
  await host.automations.tick();
  assert.equal((await host.invoke('automationList')).inbox.length, 1);
  await host.invoke('resumeThread', { threadId });
  await host.invoke('interrupt', { threadId, expectedTurnId: receipt.turnId });
  await waitFor(() => !host.runningTurns.has(threadId));
  now += 60_000;
  await host.automations.tick();
  await waitFor(() => host.automations.data.inbox[0].status === 'completed', 10_000);
  assert.equal(host.automations.data.inbox.filter(item => item.status === 'error').length, 0);
});
