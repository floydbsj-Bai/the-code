import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { testHost, testDirectory, waitFor } from './helpers.mjs';
import { ProfileStore } from '../src/profile-store.mjs';
import { AgentHost } from '../src/agent-host.mjs';

test('生产模式重新指向后基础工具仍按会话目录工作', async t => {
  const root = await testDirectory(t);
  const runtimeRoot = path.join(root, 'data');
  const dirA = path.join(root, 'workspace-a');
  const dirB = path.join(root, 'workspace-b');
  await fs.mkdir(dirA);
  await fs.mkdir(dirB);
  const workspaceA = await fs.realpath(dirA);
  const workspaceB = await fs.realpath(dirB);
  const host = new AgentHost({ runtimeRoot, engineVerifier: async () => {} });
  t.after(() => host.close());
  await host.init();
  await host.invoke('configure', {
    baseUrl: 'https://relay.example',
    model: 'fixture-model',
    workspacePath: dirA,
    apiKey: 'fake-repoint-key',
  });

  const workspaceServers = state => state.mcp.servers.filter(server => server.args?.includes('--workspace-root'));
  const before = host.state();
  const originalServers = workspaceServers(before);
  assert.ok(originalServers.length > 0);
  for (const server of originalServers) {
    assert.equal(server.args[server.args.indexOf('--workspace-root') + 1], '@session-cwd');
  }

  await host.invoke('projectRepoint', { projectId: before.currentProject.id, path: dirB });
  const after = host.state();
  assert.equal(after.settings.workspacePath, workspaceB);
  const refreshedServers = workspaceServers(after);
  assert.deepEqual(refreshedServers.map(server => server.id), originalServers.map(server => server.id));
  for (const server of refreshedServers) {
    assert.equal(server.args[server.args.indexOf('--workspace-root') + 1], '@session-cwd');
  }
  assert.ok(!JSON.stringify(after.mcp.servers).includes(workspaceA));
});

test('收口3 connect 在 requireExtensions 之前重新加载当前工作区扩展', async () => {
  const source = await fs.readFile(fileURLToPath(new URL('../src/agent-host.mjs', import.meta.url)), 'utf8');
  const connect = source.match(/  async connect\(\) \{([\s\S]*?)\n  requireConnection\(\) \{/);
  assert.ok(connect, '应能定位 connect 方法');
  const loadIndex = connect[1].indexOf('await this.loadExtensions()');
  const requireIndex = connect[1].indexOf('this.requireExtensions()');
  assert.ok(loadIndex >= 0, 'connect 必须等待 loadExtensions');
  assert.ok(requireIndex > loadIndex, 'loadExtensions 必须先于 requireExtensions');
});

test('P-01 宿主接口：新建项目立即成为当前项目，state 带项目列表与当前项目', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  const configured = host.state();
  const dirB = path.join(root, 'project-b');
  await fs.mkdir(dirB);
  const st = await host.invoke('projectCreate', { path: dirB });
  const actual = await fs.realpath(dirB);

  assert.equal(st.currentProject.path, actual);
  assert.equal(st.currentProject.isCurrent, true);
  assert.equal(st.projects.length, 2);
  assert.equal(st.settings.workspacePath, actual);
  assert.equal(st.profileId, configured.profileId);
});

test('收口2 切换当前项目后恢复旧聊天仍使用原项目目录与规则', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  const projectA = host.state().currentProject;
  const rulesA = 'ROUND3_PROJECT_A_RULE';
  const rulesB = 'ROUND3_PROJECT_B_RULE';
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: rulesA,
  });
  await host.invoke('connect');
  await host.invoke('newThread');
  const threadId = host.state().activeThread;
  const profileId = host.state().profileId;
  await host.invoke('disconnect');

  const dirB = path.join(root, 'project-b');
  await fs.mkdir(dirB);
  await host.invoke('projectCreate', { path: dirB });
  const projectB = host.state().currentProject;
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: rulesB,
  });
  await host.invoke('connect');
  await host.invoke('resumeThread', { threadId });

  // B1 起：跨项目恢复先把连接对齐到会话所属项目，当前项目随之为 A
  // （旧断言「仍为 B」固化的正是 B1 缺陷，已按关闭要求改判）。
  assert.equal(host.state().currentProject.id, projectA.id);
  const catalog = await host.invoke('conversationCatalog');
  const conversation = catalog.conversations.find(item => item.profileId === profileId && item.threadId === threadId);
  assert.equal(conversation.projectId, projectA.id);
  assert.equal(conversation.workspacePath, projectA.path);
  const options = host.threadOptions(host.store.selected, threadId);
  assert.equal(options.cwd, projectA.path);
  assert.ok(options.developerInstructions.includes(rulesA));
  assert.ok(!options.developerInstructions.includes(rulesB));
  assert.equal(host.state().contextPending, false);

  await host.invoke('send', { threadId, text: 'inspect-context', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  const reply = host.state().items.filter(item => item.role === 'assistant').map(item => item.text ?? '').join('\n');
  assert.ok(reply.includes(rulesA));
  assert.ok(!reply.includes(rulesB));
});

test('B1 在 B 已连接时直接恢复 A 会话：当前项目、工具绑定与规则全部对齐到 A', async t => {
  // Run the portable Node protocol fixture while exercising production
  // foundation installation and workspace binding.
  let host;
  t.after(() => host?.close());
  const root = await testDirectory(t);
  const runtimeRoot = path.join(root, 'data');
  const fixture = fileURLToPath(new URL('./fixtures/app-server.mjs', import.meta.url));
  const transportFactory = ({ env, cwd }) => spawn(process.execPath, [fixture], {
    env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  host = new AgentHost({ runtimeRoot, transportFactory, engineVerifier: async () => {} });
  const loadExtensions = host.loadExtensions.bind(host);
  host.loadExtensions = async () => {
    host.transportFactory = null;
    try { return await loadExtensions(); }
    finally { host.transportFactory = transportFactory; }
  };
  await host.init();
  const dirA = path.join(root, 'workspace-a');
  await fs.mkdir(dirA);
  await host.invoke('configure', {
    baseUrl: 'https://relay.example',
    model: 'fixture-model',
    workspacePath: dirA,
    apiKey: 'fake-b1-key',
  });
  const projectA = host.state().currentProject;
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: 'B1_PROJECT_A_RULE',
  });
  await host.invoke('connect');
  await host.invoke('newThread');
  const threadId = host.state().activeThread;
  await host.invoke('disconnect');

  const dirB = path.join(root, 'project-b1');
  await fs.mkdir(dirB);
  await host.invoke('projectCreate', { path: dirB });
  const projectB = host.state().currentProject;
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: 'B1_PROJECT_B_RULE',
  });
  await host.invoke('connect');
  assert.equal(host.state().currentProject.id, projectB.id);
  const boundBefore = host.state().mcp.servers
    .filter(server => server.args?.includes('--workspace-root'))
    .map(server => server.args[server.args.indexOf('--workspace-root') + 1]);
  assert.ok(boundBefore.length > 0 && boundBefore.every(p => p === '@session-cwd'));

  // 关键组合：保持 B 的连接不先手动切项目，直接恢复 A 的会话
  const rpcBefore = host.rpc;
  await host.invoke('resumeThread', { threadId });
  assert.equal(host.rpc, rpcBefore, '内置工具按会话取目录，切项目不需要重启引擎');

  const st = host.state();
  assert.equal(st.currentProject.id, projectA.id);
  assert.equal(st.settings.workspacePath, projectA.path);
  const workspaceServers = st.mcp.servers.filter(server => server.args?.includes('--workspace-root'));
  assert.ok(workspaceServers.length > 0);
  for (const server of workspaceServers) {
    assert.equal(server.args[server.args.indexOf('--workspace-root') + 1], '@session-cwd');
  }
  assert.ok(!JSON.stringify(st.mcp.servers).includes(projectB.path), '工具参数中不得残留 B 目录');
  const options = host.threadOptions(host.store.selected, threadId);
  assert.equal(options.cwd, projectA.path);
  assert.ok(options.developerInstructions.includes('B1_PROJECT_A_RULE'));
  assert.ok(!options.developerInstructions.includes('B1_PROJECT_B_RULE'));

  await host.invoke('send', { threadId, text: 'inspect-context', requestId: randomUUID() });
  await waitFor(() => !host.state().activeTurn);
  const reply = host.state().items.filter(item => item.role === 'assistant').map(item => item.text ?? '').join('\n');
  assert.ok(reply.includes('B1_PROJECT_A_RULE'));
  assert.ok(!reply.includes('B1_PROJECT_B_RULE'));
});

test('B2 宿主 projectRemove：仍有会话引用的项目被拒并说明数量', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  const projectA = host.state().currentProject;
  await host.invoke('connect');
  await host.invoke('newThread');
  await host.invoke('disconnect');
  const dirB = path.join(root, 'project-b2');
  await fs.mkdir(dirB);
  await host.invoke('projectCreate', { path: dirB });
  assert.notEqual(host.state().currentProject.id, projectA.id);
  await assert.rejects(() => host.invoke('projectRemove', { projectId: projectA.id }), /仍被 1 条会话引用/);
  assert.ok(host.state().projects.some(p => p.id === projectA.id));
});

test('B2 会话所属项目登记缺失时恢复显式失败、不静默串项目', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  const projectA = host.state().currentProject;
  await host.invoke('connect');
  await host.invoke('newThread');
  const threadId = host.state().activeThread;
  await host.invoke('disconnect');
  const dirB = path.join(root, 'project-b2-orphan');
  await fs.mkdir(dirB);
  await host.invoke('projectCreate', { path: dirB });   // 连接已切到 B，会话仍属 A
  // 模拟登记残局：A 从索引消失、会话仍引用它（例如旧版本移除或手工改坏索引后）
  delete host.store.index.projects[projectA.id];
  await host.store.save();
  await host.invoke('connect');
  await assert.rejects(() => host.invoke('resumeThread', { threadId }), /项目登记已缺失/);
  // 当前项目仍是 B，没有被缺失登记的恢复动作改动
  assert.equal(host.state().currentProject.id, host.store.index.selectedProject);
});

test('P-01 宿主接口：重新指向后规则与记忆仍在', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  const projectId = host.state().currentProject.id;
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: '返工测试规则',
  });
  await host.invoke('saveMemory', {
    revision: host.state().knowledge.revision,
    scope: 'project',
    text: '返工测试记忆',
  });
  const dirB = path.join(root, 'project-b');
  await fs.mkdir(dirB);
  await host.invoke('projectRepoint', { projectId, path: dirB });
  const st = host.state();

  assert.equal(st.knowledge.projectRules, '返工测试规则');
  assert.ok(st.knowledge.memories.some(memory => memory.text === '返工测试记忆'));
  assert.equal(st.currentProject.path, await fs.realpath(dirB));
  assert.equal(st.currentProject.pathValid, true);
});

test('P-01 宿主接口：切换与改名', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  const originalPath = await fs.realpath(settings.workspacePath);
  const projectA = host.state().projects.find(project => project.path === originalPath);
  assert.ok(projectA);
  const dirB = path.join(root, 'project-b');
  await fs.mkdir(dirB);
  const created = await host.invoke('projectCreate', { path: dirB });
  const projectBId = created.currentProject.id;

  const switched = await host.invoke('projectSwitch', { projectId: projectA.id });
  assert.equal(switched.currentProject.id, projectA.id);
  assert.equal(switched.settings.workspacePath, originalPath);

  const renamed = await host.invoke('projectRename', {
    projectId: projectBId,
    name: '乙项目改名',
  });
  assert.equal(renamed.projects.find(project => project.id === projectBId)?.name, '乙项目改名');
});

test('P-01 state 如实报告项目路径失效', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const configured = host.state();
  await fs.rm(configured.settings.workspacePath, { recursive: true, force: true });
  const st = await host.invoke('state');

  assert.ok(st.currentProject);
  assert.equal(st.currentProject.id, configured.currentProject.id);
  assert.equal(st.currentProject.pathValid, false);
});

test('Q5 已确认项目目录消失后重启与选择均不重建目录、仍可重新指向', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'ws-a');
  await fs.mkdir(ws);
  const dataRoot = path.join(root, 'data');
  const store = await new ProfileStore(dataRoot).init();
  const record = await store.configure({ baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: ws });
  const projectId = record.projectId;
  const workspacePath = record.settings.workspacePath;
  assert.equal(store.index.projects[projectId].workspaceConfirmed, true);

  await fs.rm(workspacePath, { recursive: true, force: true });
  const restarted = await new ProfileStore(dataRoot).init();
  await assert.rejects(fs.stat(workspacePath), { code: 'ENOENT' });
  const selected = await restarted.select(record.id);
  assert.equal(selected.id, record.id);
  assert.equal(restarted.index.selectedProject, projectId);
  await assert.rejects(fs.stat(workspacePath), { code: 'ENOENT' });

  const replacement = path.join(root, 'ws-b');
  await fs.mkdir(replacement);
  await restarted.repointProject(projectId, replacement);
  assert.equal(
    restarted.listProjectsView().find(project => project.id === projectId).path,
    await fs.realpath(replacement),
  );
  assert.equal(restarted.index.projects[projectId].workspaceConfirmed, true);
});

test('Q5 标记丢失且目录缺失时重启与选择均不重建、也不补标记', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'ws-a');
  await fs.mkdir(ws);
  const dataRoot = path.join(root, 'data');
  const store = await new ProfileStore(dataRoot).init();
  const record = await store.configure({ baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: ws });
  delete store.index.projects[record.projectId].workspaceConfirmed;
  await store.save();
  await fs.rm(record.settings.workspacePath, { recursive: true, force: true });

  const restarted = await new ProfileStore(dataRoot).init();
  await assert.rejects(fs.stat(record.settings.workspacePath), { code: 'ENOENT' });
  assert.equal(restarted.index.projects[record.projectId].workspaceConfirmed, undefined);
  assert.equal(restarted.index.selected, record.id);

  const selected = await restarted.select(record.id);
  assert.equal(selected.id, record.id);
  await assert.rejects(fs.stat(record.settings.workspacePath), { code: 'ENOENT' });
  assert.equal(restarted.index.projects[record.projectId].workspaceConfirmed, undefined);
});

test('Q5 默认项目就挂在 data\\workspace 时缺失不被 init 末尾重建', async t => {
  const root = await testDirectory(t);
  const dataRoot = path.join(root, 'data');
  const store = await new ProfileStore(dataRoot).init();
  const defaultWorkspace = path.join(dataRoot, 'workspace');
  assert.equal((await fs.stat(defaultWorkspace)).isDirectory(), true);
  const record = await store.configure({ baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: defaultWorkspace });
  assert.equal(store.index.projects[record.projectId].mounts.local, await fs.realpath(defaultWorkspace));

  await fs.rm(defaultWorkspace, { recursive: true, force: true });
  const restarted = await new ProfileStore(dataRoot).init();
  await assert.rejects(fs.stat(defaultWorkspace), { code: 'ENOENT' });
  assert.equal(restarted.index.selected, record.id);
});

test('Q5 无项目挂载时 data\\workspace 脚手架在重启时照常建出', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'ws-a');
  await fs.mkdir(ws);
  const dataRoot = path.join(root, 'data');
  const store = await new ProfileStore(dataRoot).init();
  await store.configure({ baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: ws });
  const defaultWorkspace = path.join(dataRoot, 'workspace');
  assert.equal((await fs.stat(defaultWorkspace)).isDirectory(), true);

  await fs.rm(defaultWorkspace, { recursive: true, force: true });
  await new ProfileStore(dataRoot).init();
  assert.equal((await fs.stat(defaultWorkspace)).isDirectory(), true);
});

test('Q5 同名普通文件顶替目录时宿主如实报告失效', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const configured = host.state();
  await fs.rm(configured.currentProject.path, { recursive: true, force: true });
  await fs.writeFile(configured.currentProject.path, 'not a directory');

  const st = host.state();
  assert.equal(st.currentProject.pathValid, false);
  assert.equal(host.readProjectPathValidity().get(configured.currentProject.id), false);
});

test('Q5 旧项目无标记但目录尚在时 init 补记并持久化', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'ws-a');
  await fs.mkdir(ws);
  const dataRoot = path.join(root, 'data');
  const store = await new ProfileStore(dataRoot).init();
  const record = await store.configure({ baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: ws });
  delete store.index.projects[record.projectId].workspaceConfirmed;
  await store.save();

  const restarted = await new ProfileStore(dataRoot).init();
  assert.equal(restarted.index.projects[record.projectId].workspaceConfirmed, true);
  const onDisk = JSON.parse(await fs.readFile(path.join(dataRoot, 'profiles.json'), 'utf8'));
  assert.equal(onDisk.projects[record.projectId].workspaceConfirmed, true);

  await fs.rm(record.settings.workspacePath, { recursive: true, force: true });
  const restartedAgain = await new ProfileStore(dataRoot).init();
  await assert.rejects(fs.stat(record.settings.workspacePath), { code: 'ENOENT' });
});

test('Q5 全新数据根首启自动建默认工作目录且正常启动', async t => {
  const root = await testDirectory(t);
  const dataRoot = path.join(root, 'fresh-data');
  const store = await new ProfileStore(dataRoot).init();
  assert.equal(store.index.selected, null);
  assert.equal((await fs.stat(path.join(dataRoot, 'workspace'))).isDirectory(), true);
});

test('Q5 运行中目录失效自动推送且状态稳定时不重复推送', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const configured = host.state();
  const states = [];
  const listener = state => states.push(state);
  host.on('state', listener);
  t.after(() => host.off('state', listener));

  await fs.rm(configured.currentProject.path, { recursive: true, force: true });
  await waitFor(() => states.some(state =>
    state.currentProject?.id === configured.currentProject.id
    && state.currentProject.pathValid === false));
  const count = states.length;
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(states.length, count);
});

test('Q5 生产模式启动时允许已选项目的工作目录缺失', async t => {
  const root = await testDirectory(t);
  const dataRoot = path.join(root, 'data');
  const ws = path.join(root, 'proj-a');
  await fs.mkdir(ws);
  const store = await new ProfileStore(dataRoot).init();
  await store.configure({ baseUrl: 'https://relay.example/v1', model: 'fixture-model', workspacePath: ws });
  await fs.rm(ws, { recursive: true, force: true });

  const host = new AgentHost({ runtimeRoot: dataRoot, engineVerifier: async () => {} });
  try {
    await host.init();
    assert.equal(host.state().currentProject.pathValid, false);
  } finally {
    await host.close();
  }
});

test('Q5 失效项目重新指向后规则与记忆仍可读回', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  const projectId = host.state().currentProject.id;
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: 'Q5 返工测试规则',
  });
  await host.invoke('saveMemory', {
    revision: host.state().knowledge.revision,
    scope: 'project',
    text: 'Q5 返工测试记忆',
  });
  await fs.rm(host.state().currentProject.path, { recursive: true, force: true });
  assert.equal(host.state().currentProject.pathValid, false);

  const dirB = path.join(root, 'project-b');
  await fs.mkdir(dirB);
  await host.invoke('projectRepoint', { projectId, path: dirB });
  const st = host.state();

  assert.equal(st.currentProject.pathValid, true);
  assert.equal(st.knowledge.projectRules, 'Q5 返工测试规则');
  assert.ok(st.knowledge.memories.some(memory => memory.text === 'Q5 返工测试记忆'));
});

test('收口附带修复 规则页数据源：切换项目后 state 规则跟随当前项目，两桶互不污染', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  const projectA = host.state().currentProject;
  const rulesA = '项目 A 的规则原文，仅属于 A。';
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: rulesA,
  });
  assert.equal(host.state().knowledge.projectRules, rulesA);

  const dirB = path.join(root, 'project-b-rules');
  await fs.mkdir(dirB);
  const created = await host.invoke('projectCreate', { path: dirB });
  const projectB = created.currentProject;
  assert.ok(projectB && projectB.id !== projectA.id);
  assert.equal(host.state().knowledge.projectRules, '');
  assert.equal(host.state().knowledge.workspace, await fs.realpath(dirB));

  const rulesB = '项目 B 的规则原文，仅属于 B。';
  await host.invoke('saveRules', {
    revision: host.state().knowledge.revision,
    personalization: '',
    globalRules: '',
    projectRules: rulesB,
  });
  assert.equal(host.state().knowledge.projectRules, rulesB);

  const switched = await host.invoke('projectSwitch', { projectId: projectA.id });
  assert.equal(switched.currentProject.id, projectA.id);
  assert.equal(host.state().knowledge.projectRules, rulesA);

  await host.invoke('projectSwitch', { projectId: projectB.id });
  assert.equal(host.state().knowledge.projectRules, rulesB);
});
