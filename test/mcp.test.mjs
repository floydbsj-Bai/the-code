import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { McpStore, mcpTokenEnv, validateMcpServer } from '../src/mcp-store.mjs';
import { renderConfig } from '../src/policy.mjs';
import { testDirectory, testHost } from './helpers.mjs';

const httpServer = () => ({ name: '本机测试', transport: 'http', url: 'http://127.0.0.1:43210/mcp', auth: 'bearer', enabled: false });
test('MCP config validates transports and never accepts embedded credentials, inherited env or arbitrary config', () => {
  for (const input of [
    { ...httpServer(), url: 'https://user:pass@host.example/mcp' },
    { ...httpServer(), url: 'https://host.example/mcp?token=secret' },
    { ...httpServer(), url: 'http://remote.example/mcp' },
    { ...httpServer(), url: 'https://chatgpt.com/mcp' },
    { ...httpServer(), env: { BAI_RELAY_API_KEY: 'parent' } },
    { ...httpServer(), auth: 'oauth' },
    { name: 'local', transport: 'stdio', enabled: false, command: 'node', args: [] },
    { name: 'local', transport: 'stdio', enabled: false, command: process.execPath, args: ['--token', 'secret'] },
    { name: 'local', transport: 'stdio', enabled: false, command: process.execPath, args: ['${BAI_RELAY_API_KEY}'] },
  ]) assert.throws(() => validateMcpServer(input));
  const valid = validateMcpServer(httpServer());
  assert.match(mcpTokenEnv(valid.id), /^BAI_MCP_[A-F0-9]{16}_TOKEN$/);
});

test('MCP revisions survive restart; failed edits leave prior declaration and generated config unchanged', async t => {
  const root = await testDirectory(t);
  const store = await new McpStore(root).init();
  await assert.rejects(store.save({ server: { ...httpServer(), enabled: true }, revision: 0 }), /先停用/);
  await store.save({ server: httpServer(), revision: 0 });
  const initial = store.view();
  await assert.rejects(store.save({ server: { ...initial.servers[0], env_vars: ['BAI_RELAY_API_KEY'] }, revision: 1 }), /不支持/);
  const other = await new McpStore(root).init();
  await other.save({ server: { ...initial.servers[0], enabled: true }, revision: 1 });
  await assert.rejects(store.remove({ id: initial.servers[0].id, revision: 1 }), /已变化/);
  assert.equal(store.view().servers[0].enabled, true);
  const config = renderConfig({ baseUrl: 'https://relay.example/v1', model: 'demo', executionMode: 'read-only' }, other.config());
  assert.match(config, /mcp_oauth_credentials_store = "file"/);
  assert.match(config, /default_tools_approval_mode = "prompt"/);
  assert.match(config, /bearer_token_env_var = "BAI_MCP_[A-F0-9]{16}_TOKEN"/);
  assert.ok(!config.includes('env_vars'));
});

test('host scopes MCP tokens to profile and memory, clears on target edit, and rejects edits while engine is live', async t => {
  const { host, settings, root } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('mcpSave', { server: httpServer(), revision: 0 });
  let server = host.state().mcp.servers[0];
  const id = server.id;
  await assert.rejects(host.invoke('mcpSetToken', { id, token: settings.apiKey }), /不要复用/);
  const token = 'fake-mcp-private-memory-value';
  await host.invoke('mcpSetToken', { id, token });
  assert.equal(host.state().mcp.servers[0].tokenPresent, true);
  assert.ok(!JSON.stringify(host.state()).includes(token));
  host.setIssue(new Error(`failure ${token}`));
  assert.ok(!host.state().lastError.includes(token));
  await host.invoke('mcpSave', { server: { ...server, enabled: true }, revision: 1 });
  await host.invoke('connect');
  assert.equal(host.rpc.child.spawnargs[0], process.execPath);
  await assert.rejects(host.invoke('mcpRemove', { id, revision: 2 }), /先停止任务并断开/);
  await host.invoke('disconnect');
  server = host.state().mcp.servers[0];
  await host.invoke('mcpSave', { server: { ...server, url: 'https://another.example/mcp' }, revision: 2 });
  assert.equal(host.state().mcp.servers[0].tokenPresent, false);
  await assert.rejects(host.invoke('connect'), /填写本次运行/);
  await host.invoke('mcpSetToken', { id, token });
  const original = host.state().profileId;
  await host.invoke('configure', { ...settings, model: 'other', apiKey: '' });
  assert.equal(host.state().mcp.servers.length, 0);
  await host.invoke('selectProfile', { profileId: original });
  assert.equal(host.state().mcp.servers[0].tokenPresent, false);
  async function allText(dir) {
    const texts = [];
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) texts.push(...await allText(file)); else texts.push(await fs.readFile(file, 'utf8'));
    }
    return texts;
  }
  assert.ok(!(await allText(root)).join('\n').includes(token));
});

test('host refuses stale MCP/config state and foreign OAuth credentials before spawning', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  const configFile = path.join(host.state().profileRoot, 'config.toml');
  const config = await fs.readFile(configFile, 'utf8');
  await fs.appendFile(configFile, '\n# foreign config\n');
  await assert.rejects(host.invoke('mcpSave', { server: httpServer(), revision: 0 }), /外部修改/);
  assert.equal(host.state().mcp.servers.length, 0);
  await fs.writeFile(configFile, config);
  await fs.writeFile(path.join(host.state().profileRoot, '.credentials.json'), '{}');
  await assert.rejects(host.invoke('connect'), /OAuth/);
});

test('only configured MCP tool approval empty forms enter the approval UI; URL and arbitrary forms are rejected', async t => {
  const { host, settings } = await testHost(t);
  await host.invoke('configure', settings);
  await host.invoke('mcpSave', { server: { ...httpServer(), auth: 'none' }, revision: 0 });
  const server = host.state().mcp.servers[0];
  await host.invoke('mcpSave', { server: { ...server, enabled: true }, revision: 1 });
  await host.invoke('connect'); await host.invoke('newThread');
  host.activeTurn = 'mcp-turn';
  const sent = [];
  const originalRespond = host.rpc.respond.bind(host.rpc), originalReject = host.rpc.reject.bind(host.rpc);
  host.rpc.respond = (id, result) => sent.push({ id, result });
  host.rpc.reject = id => sent.push({ id, rejected: true });
  const params = { threadId: host.activeThread, turnId: 'mcp-turn', serverName: server.id, mode: 'form', message: 'Run fixture?', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'echo', tool_params: { text: 'demo' } }, requestedSchema: { type: 'object', properties: {} } };
  for (const [id, change] of [[1, { mode: 'url', url: 'https://login.example/' }], [2, { serverName: 'foreign' }], [3, { requestedSchema: { type: 'object', properties: { password: { type: 'string' } } } }], [4, { turnId: 'old-turn' }]]) host.serverRequest(host.store.selected, { id, method: 'mcpServer/elicitation/request', params: { ...params, ...change } });
  assert.equal(host.state().approvals.length, 0);
  host.serverRequest(host.store.selected, { id: 5, method: 'mcpServer/elicitation/request', params });
  assert.equal(host.state().approvals.length, 1);
  await host.invoke('approve', { token: host.state().approvals[0].token, decision: 'accept' });
  assert.deepEqual(sent.at(-1), { id: 5, result: { action: 'accept', content: null, _meta: null } });
  assert.ok(sent.slice(0, 4).every(s => s.rejected));
  host.rpc.respond = originalRespond; host.rpc.reject = originalReject; host.activeTurn = null;
});
