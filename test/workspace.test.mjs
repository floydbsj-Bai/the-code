import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { testHost, testDirectory } from './helpers.mjs';
import { Workspace } from '../src/workspace.mjs';

test('local project opens without relay; stale project requests cannot save into a switched root', async t => {
  const { host, root } = await testHost(t);
  const first = path.join(root, '项目 一'), second = path.join(root, '项目 二');
  await fs.mkdir(first); await fs.mkdir(second);
  await fs.writeFile(path.join(first, 'hello.md'), '旧文件\r\n');
  await fs.writeFile(path.join(second, 'hello.md'), '其他项目\n');
  assert.equal(host.state().settings, null);
  // 未登记目录被 workspaceOpen 统一授权门禁拒绝
  await assert.rejects(host.invoke('workspaceOpen', { workspacePath: first }), /已登记项目/);
  await host.invoke('projectCreate', { name: '项目 一', path: first });
  await host.invoke('projectCreate', { name: '项目 二', path: second });
  const a = await host.invoke('workspaceOpen', { workspacePath: first });
  const read = await host.invoke('workspaceRead', { workspaceId: a.id, path: 'hello.md' });
  const list = await host.invoke('workspaceList', { workspaceId: a.id });
  assert.ok(list.entries.some(item => item.path === 'hello.md'));
  const write = await host.invoke('workspaceWrite', { workspaceId: a.id, path: 'hello.md', text: '保存成功\r\n', revision: read.revision });
  assert.equal(write.text, await fs.readFile(path.join(first, 'hello.md'), 'utf8'));
  const b = await host.invoke('workspaceOpen', { workspacePath: second });
  assert.notEqual(a.id, b.id);
  await assert.rejects(host.invoke('workspaceWrite', { workspaceId: a.id, path: 'hello.md', text: '不能覆盖', revision: write.revision }), /项目已改变/);
  assert.equal(await fs.readFile(path.join(second, 'hello.md'), 'utf8'), '其他项目\n');
  assert.equal(host.state().settings, null); assert.equal(host.state().hasKey, false);
  assert.equal(host.state().workspace.root, await fs.realpath(second));
});

test('project selection persists only root; relaunch creates a fresh request identity and no terminal', async t => {
  const root = await testDirectory(t), runtime = path.join(root, 'runtime'), project = path.join(root, 'project');
  await fs.mkdir(runtime); await fs.mkdir(project);
  const manager = await new Workspace(runtime).init();
  const a = await manager.invoke('workspaceOpen', { workspacePath: project }); await manager.close();
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(runtime, 'workspace-state.json'), 'utf8')), { schema: 1, root: await fs.realpath(project) });
  const restored = await new Workspace(runtime).init(); t.after(() => restored.close());
  assert.equal(restored.snapshot().root, a.root); assert.notEqual(restored.snapshot().id, a.id);
  assert.equal(restored.snapshot().terminal, null);
});

test('project path rejects credential roots and traversal; browsing during a task preserves execution identity', async t => {
  const { host, root } = await testHost(t);
  const privateRoot = path.join(root, '.codex'); await fs.mkdir(privateRoot);
  await assert.rejects(host.invoke('workspaceOpen', { workspacePath: privateRoot }), /业务项目/);
  await assert.rejects(host.invoke('workspaceOpen', { workspacePath: '.' }), /绝对路径/);
  const opened = await host.invoke('workspaceOpen', { workspacePath: path.join(root, 'workspace') });
  await assert.rejects(host.invoke('workspaceRead', { workspaceId: opened.id, path: '../outside.md' }));
  const projectTwo = path.join(root, 'project-two');
  await fs.mkdir(projectTwo);
  await host.invoke('projectCreate', { name: 'project-two', path: projectTwo });
  host.activeTurn = 'busy-test-turn';
  const before = { profile: host.state().profileId, thread: host.activeThread, turn: host.activeTurn, settings: host.state().settings };
  const switched = await host.invoke('workspaceOpen', { workspacePath: projectTwo });
  assert.equal(switched.root, await fs.realpath(projectTwo));
  assert.deepEqual({ profile: host.state().profileId, thread: host.activeThread, turn: host.activeTurn, settings: host.state().settings }, before);
  await assert.rejects(host.invoke('workspaceRead', { workspaceId: opened.id, path: 'hello.md' }), /项目已改变/);
  host.activeTurn = null;
  await assert.rejects(host.invoke('workspaceIrrelevant', {}), /不支持/);
});
