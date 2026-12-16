import assert from 'node:assert/strict';
import test from 'node:test';
import { shortcutEdit, shortcutPair } from '../src/worktree-shortcuts.mjs';
import { filterSettingsSearch } from '../ui-src/lib/settings-catalog.js';
import {
  canJoin, conflictActions, conflictSides, reviewRequest, reviewScope, reviewTasks, sameReview,
} from '../ui-src/lib/worktree-review.js';

function project(id, target = 'main', main = 'D:\\Project') {
  return {
    id, path: 'D:\\worktrees\\' + id, name: id + ' · 12345678',
    worktree: { main, targetBranch: 'refs/heads/' + target, branch: 'thecode/' + id },
  };
}

test('the review lists only sibling checkouts, uses clear names and keeps prepared copies separate', () => {
  const a = project('a'), b = project('b'), copy = project('trial');
  const other = project('other', 'dev');
  copy.worktree.trial = {
    commit: 'integrated', sources: [{ projectId: a.id }, { projectId: b.id }],
    bindings: [{ projectId: a.id, key: 'Ctrl+K' }, { projectId: b.id, key: 'Ctrl+J' }],
  };
  const projects = [
    { name: '桌面助手', path: 'D:\\Project', id: 'root' }, a, b, copy, other,
    project('unrelated', 'main', 'D:\\Project two'), { ...project('missing'), pathValid: false },
  ];
  const scope = reviewScope('d:/PROJECT/', projects, [{ projectId: 'a', title: '会话搜索' }]);
  assert.equal(scope.destination, '桌面助手');
  assert.deepEqual(scope.options.map(p => p.id), ['a', 'b', 'trial', 'other']);
  assert.equal(scope.label('a'), '会话搜索');
  assert.equal(scope.label('b'), b.name);
  assert.equal(canJoin([a], b), true);
  assert.equal(canJoin([a], other), false);
  assert.equal(canJoin([copy], b), false);
  assert.equal(canJoin([a], copy), false);
  assert.equal(canJoin(Array(64).fill(a), b), false);
  assert.deepEqual(reviewScope(a.path, projects).options.map(p => p.id), ['a', 'b', 'trial']);
  const selected = { tasks: [{ projectId: copy.id }], tip: 'integrated' };
  const result = reviewTasks(selected, scope);
  assert.deepEqual(result.rows.map(row => row.key), ['Ctrl+K', 'Ctrl+J']);
  assert.equal(reviewTasks({ ...selected, tip: 'new-fix' }, scope).bindings, null);
});

test('a manual confirmation is bound to a target and an ordered exact batch, never to the open file', () => {
  const review = {
    head: 'base', targetBranch: 'main', tree: 'combined', tips: ['first', 'second'], conflict: false,
    tasks: [{ projectId: 'alpha' }, { projectId: 'beta' }], choices: [], shortcuts: null,
  };
  const expected = { head: review.head, tips: review.tips, tree: review.tree, projectIds: ['alpha', 'beta'] };
  assert.deepEqual(reviewRequest(review), expected);
  assert.deepEqual(reviewRequest(review, { side: 'left', tree: 'trial-only' }), { ...expected, resolution: 'left', tree: 'trial-only' });
  assert.deepEqual(reviewRequest(review, { projectId: 'beta' }), { ...expected, keepShortcutFor: 'beta' });
  assert.ok(sameReview(review, { ...review, selectedFile: 'test.txt', diff: 'changed view' }));
  for (const change of [
    { head: 'new-base' }, { targetBranch: 'dev' }, { tree: 'new-tree' }, { tips: ['first', 'updated'] },
    { tasks: [...review.tasks].reverse() }, { conflict: true }, { choices: [{ side: 'left', tree: 'test' }] },
    { shortcuts: [{ projectId: 'beta', key: 'Ctrl+F' }] },
  ]) assert.equal(sameReview(review, { ...review, ...change }), false);
});

test('conflict choices adopt literal short actions only if both values can be read in full', () => {
  const review = {
    conflictProjectId: 'second', selectedFile: '入口.txt', choices: [{ side: 'left' }, { side: 'right' }],
    tasks: [{ projectId: 'first', files: ['入口.txt'] }, { projectId: 'second', files: ['入口.txt'] }],
    conflictDiff: '--- a/入口.txt\n+++ b/入口.txt\n@@ -1 +1 @@\n-打开会话搜索\n+打开设置\n',
  };
  assert.deepEqual(conflictSides(review, id => id), { left: 'first', right: 'second' });
  assert.deepEqual(conflictActions(review), { left: '打开会话搜索', right: '打开设置' });
  for (const change of [
    { truncated: true }, { choices: [] }, { selectedFile: 'example.ts' },
    { conflictDiff: review.conflictDiff + '+另一行\n' },
    { conflictDiff: review.conflictDiff.replace('打开设置', 'run("settings")') },
  ]) assert.equal(conflictActions({ ...review, ...change }), null);
});

test('shortcut recognition rejects guesses, surrounding edits, source code and incomplete evidence', async () => {
  const json = (chord, enabled) => JSON.stringify({ enabled, accelerator: chord });
  assert.deepEqual(shortcutEdit('action.json', json('Alt+F', true), json('Alt+J', true)),
    { file: 'action.json', previous: 'Alt+F', key: 'Alt+J' });
  for (const args of [
    ['a.json', json('Ctrl+A', false), json('Ctrl+K', true)],
    ['a.js', 'Ctrl+A', 'Ctrl+K'], ['README.txt', 'Use Ctrl+A', 'Use Ctrl+K'],
    ['a.txt', 'Alt+A', 'alt+a'], ['a.txt', 'Alt+A\n', 'Alt+J'],
    ['a.json', '{"hotkey":"Ctrl+A","keybinding":"Alt+T"}', '{"hotkey":"Ctrl+K","keybinding":"Alt+T"}'],
  ]) assert.equal(shortcutEdit(...args), null);
  assert.equal(await shortcutPair({ tasks: [{}, {}], diff: '+Ctrl+K', truncated: true },
    () => assert.fail('no blob read for a truncated summary')), null);
  assert.ok(filterSettingsSearch('并行 上限').some(entry => entry.id === 'write-concurrency'));
});
