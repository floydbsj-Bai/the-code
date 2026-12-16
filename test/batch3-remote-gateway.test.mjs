import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { RemoteGatewayServer } from '../remote-gateway/server.mjs';
import { RemoteNode, validateGatewayUrl } from '../src/host/remote-node.mjs';
import { LocalBridge } from '../src/local-bridge.mjs';
import { createRuntimeSnapshot } from '../src/runtime-snapshot.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

function reqJson(url, { method = 'GET', token, body } = {}) {
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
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

test('batch 3 gateway URL validation enforces wss:// for non-local hosts and rejects embedded credentials', () => {
  assert.equal(validateGatewayUrl('wss://gw.example.com/ws/node'), 'wss://gw.example.com/ws/node');
  assert.equal(validateGatewayUrl('ws://127.0.0.1:8787/ws/node'), 'ws://127.0.0.1:8787/ws/node');
  assert.throws(() => validateGatewayUrl('ws://gw.example.com/ws/node'), /wss:\/\//);
  assert.throws(() => validateGatewayUrl('wss://user:pass@gw.example.com/ws/node'), /内嵌账号/);
});

test('batch 3 end-to-end: offline waiting_for_pc, no auto-replay on reconnect, permission escalation blocked, remote dispatch & instant disconnect, snapshot excludes remote-node.json', async t => {
  const mobileToken = 'mob_' + 'a'.repeat(32);
  const nodeToken = 'nod_' + 'b'.repeat(32);
  const gw = new RemoteGatewayServer({ host: '127.0.0.1', port: 0, mobileToken, nodeToken });
  await gw.start();
  t.after(() => gw.close());
  const baseHttp = `http://127.0.0.1:${gw.actualPort}`;
  const wsUrl = `ws://127.0.0.1:${gw.actualPort}/ws/node`;

  // 0. Wrong mobile token and cross-token (nodeToken on mobile API) are strictly rejected with 401.
  const unauth = await reqJson(`${baseHttp}/api/status`, { token: 'wrong-token' });
  assert.equal(unauth.status, 401);
  const crossToken = await reqJson(`${baseHttp}/api/status`, { token: nodeToken });
  assert.equal(crossToken.status, 401);

  // 1. Reverse Case 1: when PC node is offline, mobile dispatch returns 202 waiting_for_pc (never claims executed).
  const projDir = await testDirectory(t);
  const offlineRes = await reqJson(`${baseHttp}/api/dispatch`, {
    method: 'POST',
    token: mobileToken,
    body: { projectPath: projDir, prompt: 'modify file while pc offline', permission: 'project' },
  });
  assert.equal(offlineRes.status, 202);
  assert.equal(offlineRes.body.status, 'waiting_for_pc');
  assert.match(offlineRes.body.message, /离线/);

  // Start The Code desktop host and connect outbound to VPS gateway.
  const { host, root, settings } = await testHost(t, { localBridgePort: 0 });
  await host.invoke('configure', { ...settings, workspacePath: projDir, executionMode: 'project' });
  await host.invoke('connect');
  await host.invoke('projectCreate', { name: 'demo-proj', path: projDir });

  const configured = await host.invoke('remoteNodeConfigure', {
    gatewayUrl: wsUrl,
    nodeToken,
    deviceName: 'Workstation-PC',
    enabled: true,
  });
  assert.equal(configured.connected, true);
  assert.equal(configured.hasToken, true);
  assert.ok(!JSON.stringify(configured).includes(nodeToken), 'view() must never expose raw nodeToken');
  await waitFor(() => gw.isNodeOnline());

  // 2. Reverse Case 2: reconnecting PC node NEVER auto-replays the offline waiting task.
  await new Promise(r => setTimeout(r, 150));
  assert.equal(host.runningTurns.size, 0);
  const statusOnline = await reqJson(`${baseHttp}/api/status`, { token: mobileToken });
  assert.equal(statusOnline.status, 200);
  assert.equal(statusOnline.body.nodeOnline, true);
  assert.equal(statusOnline.body.waitingTasks.length, 1);
  assert.equal(statusOnline.body.waitingTasks[0].prompt, undefined, 'VPS must not retain raw prompt text');
  assert.equal(statusOnline.body.waitingTasks[0].projectPath, undefined, 'VPS must not retain full local path');

  // 2.5 M3 co-viewing replaces ownedThreads wall: normal PC-created 'project' threads are accessible,
  // while 'full' permission threads remain strictly locked to PC-only (403).
  const localCreated = await host.invoke('newThread', {});
  const coViewStatus = await reqJson(`${baseHttp}/api/session/${encodeURIComponent(localCreated.activeThread)}`, { token: mobileToken });
  assert.equal(coViewStatus.status, 200);
  assert.equal(coViewStatus.body.result.threadId, localCreated.activeThread);
  const coViewStop = await reqJson(`${baseHttp}/api/session/stop`, {
    method: 'POST',
    token: mobileToken,
    body: { threadId: localCreated.activeThread },
  });
  assert.equal(coViewStop.status, 200);

  const fullCreated = await host.invoke('newThread', { permission: 'full' });
  const fullStatus = await reqJson(`${baseHttp}/api/session/${encodeURIComponent(fullCreated.activeThread)}`, { token: mobileToken });
  assert.equal(fullStatus.status, 403);
  const fullStop = await reqJson(`${baseHttp}/api/session/stop`, {
    method: 'POST',
    token: mobileToken,
    body: { threadId: fullCreated.activeThread },
  });
  assert.equal(fullStop.status, 403);

  // 3. Remote permission escalation to `full` is strictly rejected with 403.
  const escalateRes = await reqJson(`${baseHttp}/api/dispatch`, {
    method: 'POST',
    token: mobileToken,
    body: { projectPath: projDir, prompt: 'escalate me', permission: 'full' },
  });
  assert.equal(escalateRes.status, 403);

  // 4. Legitimate read-only remote dispatch, continue message (`send`), and `stop` succeed end-to-end.
  const okRes = await reqJson(`${baseHttp}/api/dispatch`, {
    method: 'POST',
    token: mobileToken,
    body: { projectPath: projDir, prompt: 'check repo status', permission: 'read-only' },
  });
  assert.equal(okRes.status, 201);
  assert.equal(okRes.body.status, 'dispatched');
  const threadId = okRes.body.result.threadId;
  assert.ok(threadId);
  await waitFor(() => !host.runningTurns.has(threadId));
  const polled = await reqJson(`${baseHttp}/api/session/${encodeURIComponent(threadId)}`, { token: mobileToken });
  assert.equal(polled.status, 200);
  assert.equal(polled.body.result.threadId, threadId);

  const sendRes = await reqJson(`${baseHttp}/api/session/message`, {
    method: 'POST',
    token: mobileToken,
    body: { threadId, prompt: 'follow up check' },
  });
  assert.equal(sendRes.status, 200);
  assert.equal(sendRes.body.result.threadId, threadId);
  await waitFor(() => !host.runningTurns.has(threadId));

  const stopRes = await reqJson(`${baseHttp}/api/session/stop`, {
    method: 'POST',
    token: mobileToken,
    body: { threadId },
  });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.body.result.ok, true);

  // 4.5 Re-pairing / rotating nodeToken immediately disconnects old token and blocks mismatched token;
  // once re-paired with matching token, non-'full' PC threads remain co-viewable without ownedThreads wall.
  await host.invoke('remoteNodeConfigure', {
    gatewayUrl: wsUrl,
    nodeToken: 'nod_' + 'c'.repeat(32),
    enabled: true,
  });
  await waitFor(() => !gw.isNodeOnline());
  const whileRevoked = await reqJson(`${baseHttp}/api/session/${encodeURIComponent(threadId)}`, { token: mobileToken });
  assert.equal(whileRevoked.status, 503);
  await host.invoke('remoteNodeConfigure', {
    gatewayUrl: wsUrl,
    nodeToken,
    enabled: true,
  });
  await waitFor(() => gw.isNodeOnline());
  const restoredStatus = await reqJson(`${baseHttp}/api/session/${encodeURIComponent(threadId)}`, { token: mobileToken });
  assert.equal(restoredStatus.status, 200);
  assert.equal(restoredStatus.body.result.threadId, threadId);

  // 5. Reverse Case 3: instant disconnect + forgetToken cuts off VPS gateway immediately.
  const disc = await host.invoke('remoteNodeDisconnect', { forgetToken: true });
  assert.equal(disc.connected, false);
  assert.equal(disc.enabled, false);
  assert.equal(disc.hasToken, false);
  await waitFor(() => !gw.isNodeOnline());
  const afterDisc = await reqJson(`${baseHttp}/api/dispatch`, {
    method: 'POST',
    token: mobileToken,
    body: { projectPath: projDir, prompt: 'after disconnect', permission: 'read-only' },
  });
  assert.equal(afterDisc.status, 202);
  assert.equal(afterDisc.body.status, 'waiting_for_pc');

  // 6. Runtime snapshot excludes remote-node.json and disk file never stores plaintext nodeToken.
  await host.close();
  const { host: snapHost, root: snapRoot, settings: snapSettings } = await testHost(t, { localBridgePort: 0 });
  await snapHost.invoke('configure', snapSettings);
  await snapHost.invoke('remoteNodeConfigure', { gatewayUrl: 'wss://gw.example.com/ws/node', nodeToken, enabled: false });
  await snapHost.close();
  const diskRaw = await fs.readFile(path.join(snapRoot, 'remote-node.json'), 'utf8');
  assert.ok(!diskRaw.includes(nodeToken), 'remote-node.json must never store plaintext nodeToken');
  const outBase = await testDirectory(t);
  const snap = await createRuntimeSnapshot({ runtimeRoot: snapRoot, destination: path.join(outBase, 'snap-b3') });
  assert.ok(snap.manifest.excluded.some(e => e.path === 'remote-node.json'));
});

test('batch 3 RemoteNode credentialCodec round-trip & forgetToken erases .bak so forgotten token never resurrects', async t => {
  const dir = await testDirectory(t);
  const mockCodec = {
    available: () => true,
    encrypt: value => Buffer.from(`enc:${Buffer.from(String(value), 'utf8').toString('hex')}`, 'utf8'),
    decrypt: buf => {
      const str = Buffer.from(buf).toString('utf8');
      assert.ok(str.startsWith('enc:'));
      return Buffer.from(str.slice(4), 'hex').toString('utf8');
    },
  };
  const secretToken = 'nod_' + 'z'.repeat(32);
  const node1 = new RemoteNode(null, { runtimeRoot: dir, credentialCodec: mockCodec });
  await node1.init();
  await node1.configure({ gatewayUrl: 'wss://gw.example.com/ws/node', nodeToken: secretToken, enabled: false });
  await node1.close();

  const raw1 = await fs.readFile(path.join(dir, 'remote-node.json'), 'utf8');
  assert.ok(!raw1.includes(secretToken), 'encrypted file must never contain plaintext token');
  assert.ok(raw1.includes('encryptedNodeToken'));

  // Reloading in a fresh instance restores the encrypted token.
  const node2 = new RemoteNode(null, { runtimeRoot: dir, credentialCodec: mockCodec });
  await node2.init();
  assert.equal(node2.view().hasToken, true);

  // Calling disconnect({ forgetToken: true }) must erase both primary token and .bak backup.
  await node2.disconnect({ forgetToken: true });
  await node2.close();
  await assert.rejects(() => fs.access(path.join(dir, 'remote-node.json.bak')));

  const node3 = new RemoteNode(null, { runtimeRoot: dir, credentialCodec: mockCodec });
  await node3.init();
  assert.equal(node3.view().hasToken, false);
  await node3.close();
});

test('batch 3 autoSyncOutdatedClients silently migrates old versioned bridge path on startup while preserving token and creating .bak', async t => {
  const runtimeDir = await testDirectory(t);
  const clientDir = await testDirectory(t);
  const mcpPath = path.join(clientDir, 'mcp_config.json');
  const existingToken = 'tc_loc_keep_this_secret_token_intact_12345';
  const initialConfig = {
    mcpServers: {
      other: { command: 'echo', args: ['hi'] },
      'thecode-local': {
        command: 'node',
        args: ['C:/Apps/TheCode/TheCode-0.2.0-thecode-batch217/resources/app/tools/local-bridge-mcp.mjs'],
        env: {
          THECODE_LOCAL_URL: 'http://127.0.0.1:47891',
          THECODE_LOCAL_TOKEN: existingToken,
        },
      },
    },
  };
  await fs.writeFile(mcpPath, JSON.stringify(initialConfig, null, 2) + '\n', 'utf8');

  // Seed enabled local-bridge.json so init() starts bridge and triggers autoSyncClients.
  await fs.writeFile(path.join(runtimeDir, 'local-bridge.json'), JSON.stringify({
    schema: 1,
    enabled: true,
    port: 0,
    tokens: [],
    logs: [],
  }, null, 2), 'utf8');

  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    autoSyncClients: true,
    bridgeClientsOptions: {
      clients: [{
        id: 'antigravity',
        name: 'Antigravity',
        detectDirs: [clientDir],
        configCandidates: [mcpPath],
        restartHint: 'restart',
      }],
    },
  });
  await bridge.init();
  t.after(() => bridge.close());

  const migrated = JSON.parse(await fs.readFile(mcpPath, 'utf8'));
  const expectedScript = path.join(runtimeDir, 'bridge', 'local-bridge-mcp.mjs').replace(/\\/g, '/');
  assert.equal(migrated.mcpServers['thecode-local'].args[0], expectedScript);
  assert.equal(migrated.mcpServers['thecode-local'].env.THECODE_LOCAL_TOKEN, existingToken);
  assert.deepEqual(migrated.mcpServers.other, { command: 'echo', args: ['hi'] });
  const bakRaw = await fs.readFile(`${mcpPath}.bak`, 'utf8');
  assert.ok(bakRaw.includes('TheCode-0.2.0-thecode-batch217'));
  const { clients } = await bridge.clients.list();
  assert.equal(clients[0].connected, true);
  assert.equal(clients[0].needsSync, false);
});
