import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { testDirectory, testHost, waitFor } from './helpers.mjs';
import { LocalBridge, STABLE_MCP_SCRIPT_REL } from '../src/local-bridge.mjs';
import { createRuntimeSnapshot } from '../src/runtime-snapshot.mjs';

function httpJson(url, { method = 'GET', token, body } = {}) {
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('2.17 one-click client connect preserves unrelated MCP servers, backs up .bak, rotates managed token, and disconnects cleanly', async t => {
  const fakeHome = await testDirectory(t);
  const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
  const agyConfig = path.join(agyDir, 'mcp_config.json');
  await fs.mkdir(agyDir, { recursive: true });
  await fs.writeFile(agyConfig, JSON.stringify({
    mcpServers: {
      'other-tool': { command: 'node', args: ['other.mjs'], env: { API_KEY: 'OTHER_SECRET_XYZ' } },
    },
  }, null, 2), 'utf8');

  const { host } = await testHost(t, {
    localBridgePort: 0,
    bridgeClientsOptions: { homeDir: fakeHome, appDataDir: path.join(fakeHome, 'AppData', 'Roaming') },
  });

  const before = await host.invoke('localBridgeListClients');
  const agyBefore = before.clients.find(c => c.id === 'antigravity');
  assert.equal(agyBefore.installed, true);
  assert.equal(agyBefore.connected, false);
  assert.ok(!JSON.stringify(before).includes('OTHER_SECRET_XYZ'));

  const connected = await host.invoke('localBridgeConnectClient', { clientId: 'antigravity', scope: 'project', dailyLimit: 500 });
  assert.equal(connected.ok, true);
  assert.equal(connected.client.connected, true);
  assert.equal(connected.client.needsSync, false);
  assert.equal(connected.rawToken, undefined);

  const written = JSON.parse(await fs.readFile(agyConfig, 'utf8'));
  assert.equal(written.mcpServers['other-tool'].env.API_KEY, 'OTHER_SECRET_XYZ');
  assert.equal(written.mcpServers['thecode-local'].command, 'node');
  assert.ok(written.mcpServers['thecode-local'].args[0].endsWith('/bridge/local-bridge-mcp.mjs'));
  assert.match(written.mcpServers['thecode-local'].env.THECODE_LOCAL_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(written.mcpServers['thecode-local'].env.THECODE_LOCAL_TOKEN, /^tc_loc_/);
  const bak = JSON.parse(await fs.readFile(`${agyConfig}.bak`, 'utf8'));
  assert.equal(bak.mcpServers['thecode-local'], undefined);

  // Re-connect rotates the managed token and revokes the previous managed one.
  const firstTokenId = connected.token.id;
  const reconnected = await host.invoke('localBridgeConnectClient', { clientId: 'antigravity', scope: 'project', dailyLimit: 500 });
  assert.notEqual(reconnected.token.id, firstTokenId);
  const bridgeState = await host.invoke('localBridgeGetState');
  assert.ok(bridgeState.tokens.find(tk => tk.id === firstTokenId)?.revokedAt);

  // Disconnect removes only thecode-local and revokes the managed token.
  const disconnected = await host.invoke('localBridgeDisconnectClient', { clientId: 'antigravity' });
  assert.equal(disconnected.client.connected, false);
  const afterDisconnect = JSON.parse(await fs.readFile(agyConfig, 'utf8'));
  assert.equal(afterDisconnect.mcpServers['thecode-local'], undefined);
  assert.equal(afterDisconnect.mcpServers['other-tool'].env.API_KEY, 'OTHER_SECRET_XYZ');
  const bridgeAfter = await host.invoke('localBridgeGetState');
  assert.ok(bridgeAfter.tokens.find(tk => tk.id === reconnected.token.id)?.revokedAt);
});

test('2.17 one-click connect fails closed on corrupted JSON without overwriting or leaving orphan tokens', async t => {
  const fakeHome = await testDirectory(t);
  const cursorDir = path.join(fakeHome, '.cursor');
  const cursorConfig = path.join(cursorDir, 'mcp.json');
  await fs.mkdir(cursorDir, { recursive: true });
  await fs.writeFile(cursorConfig, '{ broken json', 'utf8');

  const { host } = await testHost(t, {
    localBridgePort: 0,
    bridgeClientsOptions: { homeDir: fakeHome, appDataDir: path.join(fakeHome, 'AppData', 'Roaming') },
  });

  const listed = await host.invoke('localBridgeListClients');
  const cursor = listed.clients.find(c => c.id === 'cursor');
  assert.ok(cursor.configError);

  await assert.rejects(
    host.invoke('localBridgeConnectClient', { clientId: 'cursor' }),
    /JSON 格式损坏/,
  );
  assert.equal(await fs.readFile(cursorConfig, 'utf8'), '{ broken json');
  const state = await host.invoke('localBridgeGetState');
  assert.equal(state.tokens.length, 0);

  // Whitespace-only existing file must also fail closed rather than silently overwriting as {}.
  await fs.writeFile(cursorConfig, '   \n\t ', 'utf8');
  await assert.rejects(
    host.invoke('localBridgeConnectClient', { clientId: 'cursor' }),
    /空白内容/,
  );
  assert.equal(await fs.readFile(cursorConfig, 'utf8'), '   \n\t ');
});

test('2.17 dynamic directory grant supports allow_and_add, allow_once, deny, timeout, and instantly blocks sensitive paths', async t => {
  const { host, root, settings } = await testHost(t, {
    localBridgePort: 0,
    enableDirectoryGrant: true,
    directoryGrantTimeoutMs: 500,
  });
  await host.invoke('configure', { ...settings, executionMode: 'project' });
  await host.invoke('connect');
  await host.invoke('localBridgeSetEnabled', { enabled: true });
  const { rawToken } = await host.invoke('localBridgeCreateToken', {
    name: 'Antigravity',
    scope: 'project',
    allowAllModels: true,
    allowDynamicEffort: true,
    dailyLimit: 50,
  });
  const baseUrl = (await host.invoke('localBridgeGetState')).baseUrl;

  // 1. Sensitive path (runtime root) is immediately rejected with 403 and NEVER opens a prompt.
  const sensitiveRes = await httpJson(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    token: rawToken,
    body: { projectPath: root, prompt: 'steal runtime', permission: 'read-only' },
  });
  assert.equal(sensitiveRes.status, 403);
  assert.equal(host.state().directoryGrants.length, 0);

  // 2. Deny decision returns 403.
  const dirDeny = await testDirectory(t);
  const denyPromise = httpJson(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    token: rawToken,
    body: { projectPath: dirDeny, prompt: 'read dir', permission: 'read-only' },
  });
  await waitFor(() => host.state().directoryGrants.length === 1);
  const denyGrant = host.state().directoryGrants[0];
  await host.invoke('resolveDirectoryGrant', { grantId: denyGrant.id, decision: 'deny' });
  const denyRes = await denyPromise;
  assert.equal(denyRes.status, 403);
  assert.match(denyRes.body.error.message, /拒绝/);

  // 3. Timeout fails closed with 403.
  const dirTimeout = await testDirectory(t);
  const timeoutRes = await httpJson(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    token: rawToken,
    body: { projectPath: dirTimeout, prompt: 'timeout test', permission: 'read-only' },
  });
  assert.equal(timeoutRes.status, 403);
  assert.match(timeoutRes.body.error.message, /超时/);

  // 4. allow_once runs session without adding to permanent project list, and supports status/message lookup.
  const dirOnce = await testDirectory(t);
  const projectsBeforeOnce = host.store.listProjectsView().length;
  const oncePromise = httpJson(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    token: rawToken,
    body: { projectPath: dirOnce, prompt: 'once run', permission: 'read-only' },
  });
  await waitFor(() => host.state().directoryGrants.length === 1);
  await host.invoke('resolveDirectoryGrant', { grantId: host.state().directoryGrants[0].id, decision: 'allow_once' });
  const onceRes = await oncePromise;
  assert.equal(onceRes.status, 201);
  assert.equal(host.store.listProjectsView().length, projectsBeforeOnce);
  const onceStatus = await httpJson(`${baseUrl}/v1/sessions/${onceRes.body.threadId}`, { method: 'GET', token: rawToken });
  assert.equal(onceStatus.status, 200);
  assert.equal(path.relative(onceStatus.body.projectPath, dirOnce), '');

  // 5. allow_and_add registers the project permanently so subsequent dispatches need no prompt.
  const dirAdd = await testDirectory(t);
  const addPromise = httpJson(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    token: rawToken,
    body: { projectPath: dirAdd, prompt: 'add and run', permission: 'read-only' },
  });
  await waitFor(() => host.state().directoryGrants.length === 1);
  await host.invoke('resolveDirectoryGrant', { grantId: host.state().directoryGrants[0].id, decision: 'allow_and_add' });
  const addRes = await addPromise;
  assert.equal(addRes.status, 201);
  assert.equal(host.store.listProjectsView().length, projectsBeforeOnce + 1);
  // Second dispatch to dirAdd succeeds immediately with zero prompts.
  const secondAddRes = await httpJson(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    token: rawToken,
    body: { projectPath: dirAdd, prompt: 'second run no prompt', permission: 'read-only' },
  });
  assert.equal(secondAddRes.status, 201);
  assert.equal(host.state().directoryGrants.length, 0);

  // 6. Unbinding an allow_once thread (projectId: null) clears its temporary once-grant even though both IDs are null;
  // moving another allow_once thread to a registered project also clears its temporary once-grant.
  const dirUnbind = await testDirectory(t);
  const unbindPromise = httpJson(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    token: rawToken,
    body: { projectPath: dirUnbind, prompt: 'once then unbind', permission: 'read-only' },
  });
  await waitFor(() => host.state().directoryGrants.length === 1);
  await host.invoke('resolveDirectoryGrant', { grantId: host.state().directoryGrants[0].id, decision: 'allow_once' });
  const unbindRes = await unbindPromise;
  assert.equal(unbindRes.status, 201);
  await waitFor(() => !host.runningTurns.has(unbindRes.body.threadId));
  await host.invoke('threadMoveProject', { threadId: unbindRes.body.threadId, projectId: null });
  assert.equal(host.directoryGrants.getOnceThread(unbindRes.body.threadId), null);

  const registeredProject = host.store.listProjectsView().find(p => path.relative(p.path, dirAdd) === '');
  await waitFor(() => !host.runningTurns.has(onceRes.body.threadId));
  await host.invoke('threadMoveProject', { threadId: onceRes.body.threadId, projectId: registeredProject.id });
  assert.equal(host.directoryGrants.getOnceThread(onceRes.body.threadId), null);
  assert.equal(path.relative(host.threadProjectContext(host.store.selected, onceRes.body.threadId).workspacePath, dirAdd), '');

  // 7. Switching connection epoch while waiting for directory grant cancels dispatch with 409.
  const dirSwitch = await testDirectory(t);
  const switchPromise = httpJson(`${baseUrl}/v1/sessions`, {
    method: 'POST',
    token: rawToken,
    body: { projectPath: dirSwitch, prompt: 'should cancel on reconnect', permission: 'read-only' },
  });
  await waitFor(() => host.state().directoryGrants.length === 1);
  const switchGrantId = host.state().directoryGrants[0].id;
  host.connectionEpoch++;
  await host.invoke('resolveDirectoryGrant', { grantId: switchGrantId, decision: 'allow_once' });
  const switchRes = await switchPromise;
  assert.equal(switchRes.status, 409);
  assert.match(switchRes.body.error.message, /连接或账号已切换/);
});

test('stable versionless MCP script path survives portable upgrades without re-sync and refreshes script in place', async t => {
  const runtimeRoot = await testDirectory(t);
  const fakeHome = await testDirectory(t);
  const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
  const agyConfig = path.join(agyDir, 'mcp_config.json');
  await fs.mkdir(agyDir, { recursive: true });
  await fs.writeFile(agyConfig, JSON.stringify({ mcpServers: {} }, null, 2), 'utf8');

  const release217 = await testDirectory(t);
  const release218 = await testDirectory(t);
  await fs.mkdir(path.join(release217, 'tools'), { recursive: true });
  await fs.mkdir(path.join(release218, 'tools'), { recursive: true });
  await fs.writeFile(path.join(release217, 'tools', 'local-bridge-mcp.mjs'), '// bridge v2.17\n', 'utf8');
  await fs.writeFile(path.join(release218, 'tools', 'local-bridge-mcp.mjs'), '// bridge v2.18\n', 'utf8');

  const clientsOpts = { homeDir: fakeHome, appDataDir: path.join(fakeHome, 'AppData', 'Roaming') };
  const bridge217 = new LocalBridge(runtimeRoot, { clientRoot: release217, port: 0, bridgeClientsOptions: clientsOpts });
  t.after(() => bridge217.close());
  await bridge217.init();

  const stablePath = path.join(runtimeRoot, STABLE_MCP_SCRIPT_REL);
  // Disabled bridge with no tokens does not pollute runtimeRoot with an empty bridge/ dir on init.
  await assert.rejects(fs.lstat(stablePath), { code: 'ENOENT' });

  const connected = await bridge217.clients.connect({ clientId: 'antigravity', scope: 'project', dailyLimit: 500 });
  assert.equal(connected.ok, true);
  assert.equal(connected.client.needsSync, false);
  assert.equal(await fs.readFile(stablePath, 'utf8'), '// bridge v2.17\n');
  const portUsed = bridge217.actualPort;
  const written = JSON.parse(await fs.readFile(agyConfig, 'utf8'));
  assert.equal(written.mcpServers['thecode-local'].args[0], stablePath.replace(/\\/g, '/'));
  await bridge217.close();

  // Simulate upgrading to a new versioned portable folder (release218) sharing the same data root & port.
  const bridge218 = new LocalBridge(runtimeRoot, { clientRoot: release218, port: portUsed, bridgeClientsOptions: clientsOpts });
  t.after(() => bridge218.close());
  await bridge218.init();

  assert.equal(await fs.readFile(stablePath, 'utf8'), '// bridge v2.18\n');
  const listed = await bridge218.clients.list();
  const agy = listed.clients.find(c => c.id === 'antigravity');
  assert.equal(agy.connected, true);
  assert.equal(agy.needsSync, false);
  assert.equal(agy.configError, null);

  // If the stable script becomes stale or missing, inspectOne must flag needsSync: true even though config path matches.
  await fs.writeFile(stablePath, '// stale script\n', 'utf8');
  const staleAgy = (await bridge218.clients.list()).clients.find(c => c.id === 'antigravity');
  assert.equal(staleAgy.connected, true);
  assert.equal(staleAgy.needsSync, true);

  await fs.rm(stablePath, { force: true });
  const missingAgy = (await bridge218.clients.list()).clients.find(c => c.id === 'antigravity');
  assert.equal(missingAgy.connected, true);
  assert.equal(missingAgy.needsSync, true);
});

test('manual bridge enable/createToken materializes stable script and runtime snapshot excludes it while rejecting unknown files under bridge/', async t => {
  const { host, root, settings } = await testHost(t, { localBridgePort: 0 });
  await host.invoke('configure', settings);
  const enabledState = await host.invoke('localBridgeSetEnabled', { enabled: true });
  assert.ok(enabledState.mcpScriptPath.endsWith(STABLE_MCP_SCRIPT_REL));
  const scriptContent = await fs.readFile(enabledState.mcpScriptPath, 'utf8');
  assert.ok(scriptContent.includes('thecode-local-bridge'));
  await host.close();

  const outBase = await testDirectory(t);
  const snap = await createRuntimeSnapshot({ runtimeRoot: root, destination: path.join(outBase, 'snap1') });
  assert.ok(snap.manifest.excluded.some(e => e.path === 'bridge/local-bridge-mcp.mjs'));

  // Any unknown file inside bridge/ must still be rejected fail-closed.
  await fs.writeFile(path.join(root, 'bridge', 'unexpected.txt'), 'nope', 'utf8');
  await assert.rejects(
    createRuntimeSnapshot({ runtimeRoot: root, destination: path.join(outBase, 'snap2') }),
    /unexpected\.txt/,
  );
});

test('stable MCP script sync fails closed if target path is a directory without minting orphan tokens', async t => {
  const runtimeRoot = await testDirectory(t);
  const fakeHome = await testDirectory(t);
  const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
  const agyConfig = path.join(agyDir, 'mcp_config.json');
  await fs.mkdir(agyDir, { recursive: true });
  await fs.writeFile(agyConfig, JSON.stringify({ mcpServers: {} }, null, 2), 'utf8');

  const releaseDir = await testDirectory(t);
  await fs.mkdir(path.join(releaseDir, 'tools'), { recursive: true });
  await fs.writeFile(path.join(releaseDir, 'tools', 'local-bridge-mcp.mjs'), '// bridge ok\n', 'utf8');

  const blockedTarget = path.join(runtimeRoot, STABLE_MCP_SCRIPT_REL);
  await fs.mkdir(blockedTarget, { recursive: true });

  const bridge = new LocalBridge(runtimeRoot, {
    clientRoot: releaseDir,
    port: 0,
    bridgeClientsOptions: { homeDir: fakeHome, appDataDir: path.join(fakeHome, 'AppData', 'Roaming') },
  });
  t.after(() => bridge.close());
  await bridge.init();

  await assert.rejects(
    bridge.clients.connect({ clientId: 'antigravity', scope: 'project', dailyLimit: 500 }),
    /不是普通文件/,
  );
  assert.equal(bridge.config.tokens.length, 0);
  assert.equal(await fs.readFile(agyConfig, 'utf8'), JSON.stringify({ mcpServers: {} }, null, 2));
});
