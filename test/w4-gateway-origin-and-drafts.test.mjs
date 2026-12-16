import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseHTML } from 'linkedom';

import {
  connectWebSocket,
  validateWebSocketOrigin,
  validateWebSocketUpgradeHeaders,
} from '../remote-gateway/ws-lite.mjs';
import { RemoteGatewayServer } from '../remote-gateway/server.mjs';
import { DraftStore, DRAFT_LIMITS } from '../src/draft-store.mjs';
import { readingMessageTarget as legacyReadingMessageTarget } from '../ui/workflow.mjs';
import { readingMessageTarget as bundledReadingMessageTarget } from '../ui-src/lib/legacy-modules/workflow.js';
import { messageKey } from '../ui/messages.mjs';
import {
  bumpConversationDefaultsVersion,
  bumpDraftWorkspacesVersion,
  bumpRelayModelsVersion,
  conversationDefaultsVersionSignal,
  draftWorkspacesVersionSignal,
  extraChatDraftSignal,
  relayModelsVersionSignal,
  resetComposerStore,
  syncComposerFromHostState,
} from '../ui-src/store/composer-store.js';
import {
  appearanceVersionSignal,
  bumpAppearanceVersion,
  bumpNotificationPermission,
  componentsStateSignal,
  notificationPermissionSignal,
  pluginRuntimeSignal,
  providersSummarySignal,
  resetSettingsStore,
  settingsScopeSignal,
  settingsVersionSignal,
  syncSettingsFromHostState,
} from '../ui-src/store/settings-store.js';

function rawUpgradeRequest(port, { reqPath = '/ws/node', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const chunks = [];
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('raw upgrade timeout')), 3000);
    timer.unref?.();

    const lines = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ];

    socket.on('connect', () => {
      socket.write(lines.join('\r\n'));
    });
    socket.on('data', chunk => {
      chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      const headerEnd = raw.indexOf('\r\n\r\n');
      if (headerEnd !== -1) {
        const head = raw.slice(0, headerEnd);
        const statusMatch = /^HTTP\/1\.1\s+(\d{3})\s+([^\r\n]*)/.exec(head);
        finish(null, {
          status: statusMatch ? Number(statusMatch[1]) : 0,
          statusText: statusMatch ? statusMatch[2] : '',
          rawHead: head,
        });
      }
    });
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const statusMatch = /^HTTP\/1\.1\s+(\d{3})\s+([^\r\n]*)/.exec(raw);
      finish(null, {
        status: statusMatch ? Number(statusMatch[1]) : 0,
        statusText: statusMatch ? statusMatch[2] : '',
        rawHead: raw,
      });
    });
    socket.on('error', err => finish(err));
  });
}

function reqHttp(url, { method = 'GET', headers = {}, body } = {}) {
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      agent: false,
      headers: {
        connection: 'close',
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForCond(fn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.fail('waitForCond timed out');
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'w4-d1-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return fs.realpath(dir);
}

test('ws-lite validateWebSocketUpgradeHeaders strictly enforces Origin and RFC6455 headers', () => {
  const validKey = randomBytes(16).toString('base64');
  const baseHeaders = {
    upgrade: 'WebSocket',
    connection: 'keep-alive, Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': validKey,
  };

  // Valid without Origin
  assert.deepEqual(
    validateWebSocketUpgradeHeaders({ method: 'GET', headers: baseHeaders }, { rejectOrigin: true }),
    { ok: true, status: 101, key: validKey },
  );

  // Origin rejected when rejectOrigin=true without whitelist
  const rejOrigin = validateWebSocketUpgradeHeaders(
    { headers: { ...baseHeaders, origin: 'https://evil.example' } },
    { rejectOrigin: true },
  );
  assert.equal(rejOrigin.ok, false);
  assert.equal(rejOrigin.status, 403);
  assert.equal(rejOrigin.reason, 'Forbidden Origin');

  // Origin allowed only when exact-matched in allowedOrigins
  const allowOpt = { allowedOrigins: ['https://app.example.com'], rejectOrigin: true };
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, origin: 'https://APP.EXAMPLE.COM' } }, allowOpt).ok,
    true,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, origin: 'https://app.example.com/sub' } }, allowOpt).status,
    403,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, origin: 'https://app.example.com\\' } }, allowOpt).status,
    403,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, origin: 'null' } }, allowOpt).status,
    403,
  );
  assert.equal(
    validateWebSocketOrigin({ headers: { origin: 'https://other.example.com' } }, { allowedOrigins: ['https://app.example.com'] }).status,
    403,
  );

  // RFC6455 header errors -> 400
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, upgrade: 'h2c' } }).status,
    400,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, connection: 'keep-alive' } }).status,
    400,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, 'sec-websocket-version': '8' } }).status,
    400,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, 'sec-websocket-key': Buffer.from('short').toString('base64') } }).status,
    400,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, 'sec-websocket-key': 'not-valid-key-at-all!!!!' } }).status,
    400,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, 'sec-websocket-key': `${'A'.repeat(21)}B==` } }).status,
    400,
  );
  assert.equal(
    validateWebSocketUpgradeHeaders({ headers: { ...baseHeaders, 'sec-websocket-key': randomBytes(20).toString('base64') } }).status,
    400,
  );
});

test('RemoteGateway /ws/node rejects Origin (403), x-mobile-token (401), and malformed RFC6455 (400) without kicking active node', async t => {
  const dataDir = await tempDir(t);
  const mobileToken = 'mob_w4_' + 'a'.repeat(32);
  const nodeToken = 'nod_w4_' + 'b'.repeat(32);

  const gw = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir,
    rpcTimeoutMs: 1000,
  });
  await gw.start();
  let realNode = null;
  let replacement = null;
  try {
    const port = gw.actualPort;
    const wsUrl = `ws://127.0.0.1:${port}/ws/node`;

    // Connect real desktop node cleanly via Authorization: Bearer (no Origin header)
    realNode = await connectWebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${nodeToken}` },
    });
    let realNodeClosed = false;
    realNode.on('close', () => { realNodeClosed = true; });
    realNode.sendJson({ type: 'hello', deviceName: 'Desktop-Test-Node', projects: [] });
    await waitForCond(() => gw.isNodeOnline() && gw.nodeMeta?.deviceName === 'Desktop-Test-Node');
    const activeSocketRef = gw.nodeSocket;

    const validKey = randomBytes(16).toString('base64');

    // 0. Path check (404) runs BEFORE Origin / auth / RFC6455 and MUST NOT kick active node
    const wrongPath = await rawUpgradeRequest(port, {
      reqPath: '/ws/other',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '8',
        'Sec-WebSocket-Key': 'bad',
        Origin: 'https://untrusted.example.test',
      },
    });
    assert.equal(wrongPath.status, 404);
    assert.equal(gw.nodeSocket, activeSocketRef);
    assert.equal(realNodeClosed, false);

    // 1a. Origin check (403) runs BEFORE auth even when token is omitted
    const withOriginNoToken = await rawUpgradeRequest(port, {
      reqPath: '/ws/node',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': validKey,
        Origin: 'https://untrusted.example.test',
      },
    });
    assert.equal(withOriginNoToken.status, 403);
    assert.equal(gw.nodeSocket, activeSocketRef);
    assert.equal(realNodeClosed, false);

    // 1b. Any Origin header on /ws/node is rejected with 403 and MUST NOT kick the online node
    const withOrigin = await rawUpgradeRequest(port, {
      reqPath: '/ws/node',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': validKey,
        Authorization: `Bearer ${nodeToken}`,
        Origin: 'https://untrusted.example.test',
      },
    });
    assert.equal(withOrigin.status, 403);
    assert.equal(gw.isNodeOnline(), true);
    assert.equal(gw.nodeSocket, activeSocketRef);
    assert.equal(realNodeClosed, false);

    // Even same-host Origin is rejected by default on /ws/node
    const withSameHostOrigin = await rawUpgradeRequest(port, {
      reqPath: '/ws/node',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': validKey,
        Authorization: `Bearer ${nodeToken}`,
        Origin: `http://127.0.0.1:${port}`,
      },
    });
    assert.equal(withSameHostOrigin.status, 403);
    assert.equal(gw.nodeSocket, activeSocketRef);

    // 2. Auth check (401) runs BEFORE RFC6455 and rejects x-mobile-token even if carrying valid nodeToken value without kicking online node
    const mobileHeaderReuse = await rawUpgradeRequest(port, {
      reqPath: '/ws/node',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '8',
        'Sec-WebSocket-Key': 'short-bad-key',
        'X-Mobile-Token': nodeToken,
      },
    });
    assert.equal(mobileHeaderReuse.status, 401);
    assert.equal(gw.nodeSocket, activeSocketRef);
    assert.equal(realNodeClosed, false);

    // 3. Malformed Sec-WebSocket-Key (400) with valid nodeToken MUST NOT kick online node
    const badKey = await rawUpgradeRequest(port, {
      reqPath: '/ws/node',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'short-bad-key',
        Authorization: `Bearer ${nodeToken}`,
      },
    });
    assert.equal(badKey.status, 400);
    assert.equal(gw.nodeSocket, activeSocketRef);
    assert.equal(realNodeClosed, false);

    // 4. Wrong Sec-WebSocket-Version (400) with valid nodeToken MUST NOT kick online node
    const badVersion = await rawUpgradeRequest(port, {
      reqPath: '/ws/node',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '8',
        'Sec-WebSocket-Key': validKey,
        Authorization: `Bearer ${nodeToken}`,
      },
    });
    assert.equal(badVersion.status, 400);
    assert.equal(gw.nodeSocket, activeSocketRef);
    assert.equal(realNodeClosed, false);

    // 5. Invalid Upgrade protocol (400) with valid nodeToken MUST NOT kick online node
    const badUpgrade = await rawUpgradeRequest(port, {
      reqPath: '/ws/node',
      headers: {
        Upgrade: 'h2c',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': validKey,
        Authorization: `Bearer ${nodeToken}`,
      },
    });
    assert.equal(badUpgrade.status, 400);
    assert.equal(gw.nodeSocket, activeSocketRef);
    assert.equal(realNodeClosed, false);

    // 6. Dedicated X-Node-Token header IS accepted and replaces the old node cleanly
    replacement = await connectWebSocket(wsUrl, {
      headers: { 'X-Node-Token': nodeToken },
    });
    await waitForCond(() => realNodeClosed === true && gw.isNodeOnline() && gw.nodeSocket !== activeSocketRef);
  } finally {
    realNode?.close();
    replacement?.close();
    await gw.close();
  }
});

test('RemoteGateway /ws/node and HTTP /api/* honor explicit allowedOrigins and same-host Origin protection', async t => {
  const dataDirA = await tempDir(t);
  const dataDirB = await tempDir(t);
  const dataDirC = await tempDir(t);
  const mobileToken = 'mob_orig_' + 'a'.repeat(32);
  const nodeToken = 'nod_orig_' + 'b'.repeat(32);

  // Case A: explicit allowedOrigins whitelist
  const gwAllow = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir: dataDirA,
    allowedOrigins: 'https://trusted.example.test, https://second.example.test/',
    rpcTimeoutMs: 1000,
  });
  await gwAllow.start();
  let allowedWs = null;
  try {
    const portA = gwAllow.actualPort;
    const baseA = `http://127.0.0.1:${portA}`;
    const wsA = `ws://127.0.0.1:${portA}/ws/node`;

    // Whitelisted Origin succeeds on /ws/node
    allowedWs = await connectWebSocket(wsA, {
      headers: {
        Authorization: `Bearer ${nodeToken}`,
        Origin: 'https://trusted.example.test',
      },
    });
    allowedWs.on('text', raw => {
      const msg = JSON.parse(raw);
      if (msg.type === 'rpc_request') {
        allowedWs.sendJson({ type: 'rpc_response', id: msg.id, ok: true, result: { projects: [] } });
      }
    });
    await waitForCond(() => gwAllow.isNodeOnline());
    const allowedSockRef = gwAllow.nodeSocket;

    // Non-whitelisted Origin rejected with 403 on /ws/node and does not kick active node
    const deniedWs = await rawUpgradeRequest(portA, {
      reqPath: '/ws/node',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        Authorization: `Bearer ${nodeToken}`,
        Origin: 'https://blocked.example.test',
      },
    });
    assert.equal(deniedWs.status, 403);
    assert.equal(gwAllow.nodeSocket, allowedSockRef);

    // HTTP /api/* with explicit allowedOrigins
    const apiAllowed = await reqHttp(`${baseA}/api/status`, {
      headers: {
        Authorization: `Bearer ${mobileToken}`,
        Origin: 'https://second.example.test',
      },
    });
    assert.equal(apiAllowed.status, 200);
    assert.equal(apiAllowed.body?.nodeOnline, true);

    const apiBlocked = await reqHttp(`${baseA}/api/status`, {
      headers: {
        Authorization: `Bearer ${mobileToken}`,
        Origin: 'https://blocked.example.test',
      },
    });
    assert.equal(apiBlocked.status, 403);
    assert.equal(apiBlocked.body?.code, 'FORBIDDEN_ORIGIN');

    // No Origin header still passes cleanly (Node/curl/tests)
    const apiNoOrigin = await reqHttp(`${baseA}/api/status`, {
      headers: { Authorization: `Bearer ${mobileToken}` },
    });
    assert.equal(apiNoOrigin.status, 200);
  } finally {
    allowedWs?.close();
    await gwAllow.close();
  }

  // Case B: default same-host mode (no allowedOrigins) + trustProxy=false
  const gwDefault = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir: dataDirB,
    allowedOrigins: null,
    trustProxy: false,
  });
  await gwDefault.start();
  try {
    const baseB = `http://127.0.0.1:${gwDefault.actualPort}`;
    const sameOriginRes = await reqHttp(`${baseB}/api/status`, {
      headers: {
        Authorization: `Bearer ${mobileToken}`,
        Origin: baseB,
      },
    });
    assert.equal(sameOriginRes.status, 200);

    const crossOriginRes = await reqHttp(`${baseB}/api/status`, {
      headers: {
        Authorization: `Bearer ${mobileToken}`,
        Origin: 'https://evil-site.example.test',
      },
    });
    assert.equal(crossOriginRes.status, 403);
    assert.equal(crossOriginRes.body?.code, 'FORBIDDEN_ORIGIN');

    const crossOriginPostRes = await reqHttp(`${baseB}/api/dispatch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mobileToken}`,
        Origin: 'https://evil-site.example.test',
      },
      body: { prompt: 'hello', permission: 'read-only' },
    });
    assert.equal(crossOriginPostRes.status, 403);
    assert.equal(crossOriginPostRes.body?.code, 'FORBIDDEN_ORIGIN');

    // Spoofed X-Forwarded-Host ignored when trustProxy=false
    const spoofedFwdRes = await reqHttp(`${baseB}/api/status`, {
      headers: {
        Authorization: `Bearer ${mobileToken}`,
        Origin: 'https://proxy.example.test',
        'X-Forwarded-Host': 'proxy.example.test',
      },
    });
    assert.equal(spoofedFwdRes.status, 403);
  } finally {
    await gwDefault.close();
  }

  // Case C: trustProxy=true honors valid X-Forwarded-Host
  const gwProxy = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir: dataDirC,
    allowedOrigins: null,
    trustProxy: true,
  });
  await gwProxy.start();
  try {
    const baseC = `http://127.0.0.1:${gwProxy.actualPort}`;
    const validFwdRes = await reqHttp(`${baseC}/api/status`, {
      headers: {
        Authorization: `Bearer ${mobileToken}`,
        Origin: 'https://proxy.example.test',
        'X-Forwarded-Host': 'proxy.example.test',
      },
    });
    assert.equal(validFwdRes.status, 200);

    const mismatchedFwdRes = await reqHttp(`${baseC}/api/status`, {
      headers: {
        Authorization: `Bearer ${mobileToken}`,
        Origin: 'https://other.example.test',
        'X-Forwarded-Host': 'proxy.example.test',
      },
    });
    assert.equal(mismatchedFwdRes.status, 403);
  } finally {
    await gwProxy.close();
  }
});

test('DraftStore persists file and image attachments across restarts, preserves attachment-only drafts, and enforces security caps', async t => {
  const dir = await tempDir(t);
  const profileA = 'p-' + 'a'.repeat(24);
  const store = await new DraftStore(dir).init();

  const pngTiny = `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`;
  const webpTiny = `data:image/webp;base64,${Buffer.from('fake-webp-bytes').toString('base64')}`;

  // 1. Text + file + image attachments persist cleanly
  const withTextAndAtt = await store.save({
    kind: 'chat',
    profileId: profileA,
    threadId: 'thread_att_1',
    text: '请看这张截图和文件',
    attachments: [
      { path: 'docs/spec.md' },
      { image: pngTiny, name: 'screenshot.png' },
    ],
  });
  assert.deepEqual(withTextAndAtt.attachments, [
    { path: 'docs/spec.md' },
    { image: pngTiny, name: 'screenshot.png' },
  ]);

  // 2. Attachment-only draft (blank text) MUST NOT be deleted and MUST survive restart
  const onlyAtt = await store.save({
    kind: 'chat',
    profileId: profileA,
    threadId: 'thread_att_only',
    text: '   ',
    attachments: [
      { image: webpTiny },
      { path: 'src/index.mjs' },
    ],
  });
  assert.ok(onlyAtt);
  assert.equal(onlyAtt.attachments.length, 2);

  // 3. Legacy draft with no attachments omits `attachments` key
  const plainDraft = await store.save({
    kind: 'chat',
    profileId: profileA,
    threadId: 'thread_plain',
    text: '普通纯文本草稿',
    attachments: [],
  });
  assert.equal(Object.hasOwn(plainDraft, 'attachments'), false);

  // Full restart reload check
  const reopened = await new DraftStore(dir).init();
  const reloadedList = reopened.list();
  assert.equal(reloadedList.length, 3);
  assert.deepEqual(
    reloadedList.find(e => e.threadId === 'thread_att_1')?.attachments,
    withTextAndAtt.attachments,
  );
  assert.deepEqual(
    reloadedList.find(e => e.threadId === 'thread_att_only')?.attachments,
    onlyAtt.attachments,
  );
  assert.equal(
    Object.hasOwn(reloadedList.find(e => e.threadId === 'thread_plain'), 'attachments'),
    false,
  );

  // 4. Clearing attachments on an empty-text draft removes the draft
  const cleared = await reopened.save({
    kind: 'chat',
    profileId: profileA,
    threadId: 'thread_att_only',
    text: '',
    attachments: [],
  });
  assert.equal(cleared, null);
  assert.equal(reopened.list().some(e => e.threadId === 'thread_att_only'), false);

  // 5. Validation & security cap errors (clear Chinese messages)
  // > 8 attachments
  await assert.rejects(
    reopened.save({
      kind: 'chat',
      profileId: profileA,
      threadId: 'thread_err',
      text: 'x',
      attachments: Array.from({ length: DRAFT_LIMITS.maxAttachments + 1 }, (_, i) => ({ path: `file_${i}.txt` })),
    }),
    err => err.code === 'DRAFT_LIMIT' && /8/.test(err.message),
  );

  // Path containing NUL control char
  await assert.rejects(
    reopened.save({
      kind: 'chat',
      profileId: profileA,
      threadId: 'thread_err',
      text: '',
      attachments: [{ path: 'bad\0path.txt' }],
    }),
    err => err.code === 'DRAFT_INPUT' && /控制字符/.test(err.message),
  );

  // Path exceeding 1024 chars
  await assert.rejects(
    reopened.save({
      kind: 'chat',
      profileId: profileA,
      threadId: 'thread_err',
      text: '',
      attachments: [{ path: 'a'.repeat(1025) }],
    }),
    err => err.code === 'DRAFT_LIMIT' && /1024/.test(err.message),
  );

  // Unsupported MIME data URL (e.g. svg+xml)
  await assert.rejects(
    reopened.save({
      kind: 'chat',
      profileId: profileA,
      threadId: 'thread_err',
      text: '',
      attachments: [{ image: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` }],
    }),
    err => err.code === 'DRAFT_INPUT' && /图片附件/.test(err.message),
  );

  // Single image exceeding 4 MiB
  const over4MiBPrefix = 'data:image/png;base64,';
  const over4MiBPayload = 'A'.repeat(4 * 1024 * 1024);
  await assert.rejects(
    reopened.save({
      kind: 'chat',
      profileId: profileA,
      threadId: 'thread_err',
      text: '',
      attachments: [{ image: over4MiBPrefix + over4MiBPayload }],
    }),
    err => err.code === 'DRAFT_LIMIT' && /4 MiB/.test(err.message),
  );

  // Total attachments across drafts exceeding 8 MiB
  const img3MiB = `data:image/jpeg;base64,${'A'.repeat(3 * 1024 * 1024)}`;
  await reopened.save({ kind: 'chat', profileId: profileA, threadId: 'big_1', text: '', attachments: [{ image: img3MiB }] });
  await reopened.save({ kind: 'chat', profileId: profileA, threadId: 'big_2', text: '', attachments: [{ image: img3MiB }] });
  await assert.rejects(
    reopened.save({ kind: 'chat', profileId: profileA, threadId: 'big_3', text: '', attachments: [{ image: img3MiB }] }),
    err => err.code === 'DRAFT_LIMIT' && /8 MiB/.test(err.message),
  );

  // Non-chat drafts reject non-empty attachments
  await assert.rejects(
    reopened.save({
      kind: 'form',
      formId: 'rules',
      scopeId: 'shared',
      text: '',
      attachments: [{ path: 'docs/spec.md' }],
    }),
    err => err.code === 'DRAFT_INPUT' && /聊天草稿/.test(err.message),
  );

  // Reject malformed base64, non-canonical base64 padding, dual path+image fields (even when undefined), non-data URLs, and unknown fields
  for (const badAtt of [
    { path: 'docs/a.md', image: pngTiny },
    { image: 'https://example.test/pic.png' },
    { image: 'data:image/png;base64,not-valid-b64!' },
    { image: 'data:image/png;base64,AB==' },
    { image: 'data:image/png;base64,AAB=' },
    { image: 'data:image/jpeg;base64,AAAAAB==' },
    { image: 'data:image/webp;base64,AAAAAAB=' },
    { path: 'docs/a.md', extra: 1 },
  ]) {
    await assert.rejects(
      reopened.save({ kind: 'chat', profileId: profileA, threadId: 'thread_err', text: 'x', attachments: [badAtt] }),
      { code: 'DRAFT_INPUT' },
    );
  }

  // Dual presence of `path` and `image` keys (even with undefined value) is consistently rejected
  for (const dualAtt of [
    { path: 'docs/a.md', image: undefined },
    { image: pngTiny, path: undefined },
  ]) {
    await assert.rejects(
      reopened.save({ kind: 'chat', profileId: profileA, threadId: 'thread_err', text: 'x', attachments: [dualAtt] }),
      err => err.code === 'DRAFT_INPUT' && /不能同时包含 path 和 image/.test(err.message),
    );
  }

  // Canonical 1-byte (`==`) and 2-byte (`=`) base64 padding remains accepted
  const canonicalPadDraft = await reopened.save({
    kind: 'chat',
    profileId: profileA,
    threadId: 'thread_canonical_pad',
    text: '',
    attachments: [
      { image: 'data:image/png;base64,AA==' },
      { image: 'data:image/png;base64,AAA=' },
    ],
  });
  assert.equal(canonicalPadDraft.attachments.length, 2);

  // Tampered stored attachments fail closed with DRAFT_STATE without overwriting file
  const tamperedDir = await tempDir(t);
  const tamperedStore = await new DraftStore(tamperedDir).init();
  const baseEntry = await tamperedStore.save({ kind: 'chat', profileId: profileA, threadId: 'tamper_1', text: 'ok', attachments: [{ path: 'a.txt' }] });
  for (const badEntries of [
    [{ ...baseEntry, attachments: [] }],
    [{ ...baseEntry, attachments: [{ image: 'data:image/svg+xml;base64,PHN2Zy8+' }] }],
    [{ ...baseEntry, attachments: [{ image: 'data:image/png;base64,AB==' }] }],
    [{ ...baseEntry, attachments: [{ path: 'a.txt', extra: true }] }],
  ]) {
    const raw = JSON.stringify({ schema: 1, entries: badEntries });
    await fs.writeFile(tamperedStore.file, raw);
    await assert.rejects(new DraftStore(tamperedDir).init(), { code: 'DRAFT_STATE' });
    assert.equal(await fs.readFile(tamperedStore.file, 'utf8'), raw);
  }
});

test('readingMessageTarget locates nested article.message inside M2 .message-list-window across both workflow modules', () => {
  const { document } = parseHTML(`
    <html><body>
      <div id="messages">
        <div class="message-virtual-spacer message-virtual-spacer-top"></div>
        <div class="message-list-window">
          <article class="message user" data-key='${messageKey({ id: 'item-1', turnId: 'turn-1' })}' data-id="item-1">First</article>
          <article class="message assistant" data-key='${messageKey({ id: 'item-1', turnId: 'turn-2' })}' data-id="item-1">Second</article>
          <article class="message assistant" data-key="legacy-unique-key" data-id="legacy-unique">Third</article>
        </div>
        <div class="message-virtual-spacer message-virtual-spacer-bottom"></div>
      </div>
    </body></html>
  `);
  const container = document.getElementById('messages');

  for (const readingMessageTarget of [legacyReadingMessageTarget, bundledReadingMessageTarget]) {
    const exactTurnHit = readingMessageTarget(container, { itemId: 'item-1', turnId: 'turn-2' });
    assert.ok(exactTurnHit);
    assert.equal(exactTurnHit.textContent, 'Second');

    // Missing turnId with turn specified still returns null
    assert.equal(readingMessageTarget(container, { itemId: 'item-1', turnId: 'missing' }), null);

    // Ambiguous raw itemId without turnId still returns null
    assert.equal(readingMessageTarget(container, { itemId: 'item-1' }), null);

    // Unambiguous raw itemId succeeds
    const uniqueRaw = readingMessageTarget(container, { itemId: 'legacy-unique' });
    assert.ok(uniqueRaw);
    assert.equal(uniqueRaw.textContent, 'Third');

    // Explicit key & prefix match
    assert.equal(readingMessageTarget(container, { key: 'legacy-unique-key' })?.textContent, 'Third');
    assert.equal(readingMessageTarget(container, { key: 'legacy-unique-' })?.textContent, 'Third');

    // Index fallback
    assert.equal(readingMessageTarget(container, { index: 0 })?.textContent, 'First');
    assert.equal(readingMessageTarget(container, { index: 99 }), null);
  }
});

test('Wave 4 Phase 1 store micro-signals and stripped components eliminate renderTickSignal cleanly', async () => {
  resetComposerStore();
  resetSettingsStore();

  // Composer store micro-signals & helpers
  assert.equal(relayModelsVersionSignal.value, 0);
  assert.equal(conversationDefaultsVersionSignal.value, 0);
  assert.equal(draftWorkspacesVersionSignal.value, 0);
  assert.equal(extraChatDraftSignal.value, null);
  assert.equal(bumpRelayModelsVersion(), 1);
  assert.equal(bumpConversationDefaultsVersion(), 1);
  assert.equal(bumpDraftWorkspacesVersion(), 1);

  syncComposerFromHostState({
    profileId: 'p1',
    conversationDefaults: { model: 'm-1' },
    harness: { relayCatalog: { models: ['m-1'] } },
  });
  assert.equal(conversationDefaultsVersionSignal.value, 2);
  assert.equal(relayModelsVersionSignal.value, 2);

  // Settings store micro-signals & syncSettingsFromHostState change detection
  assert.equal(appearanceVersionSignal.value, 0);
  assert.equal(notificationPermissionSignal.value, 0);
  assert.equal(settingsScopeSignal.value, 'global');
  assert.equal(providersSummarySignal.value, null);
  assert.equal(pluginRuntimeSignal.value, null);
  assert.equal(componentsStateSignal.value, null);
  assert.equal(bumpAppearanceVersion(), 1);
  assert.equal(bumpNotificationPermission(), 1);

  const verBefore = settingsVersionSignal.value;
  syncSettingsFromHostState({
    profileId: 'p1',
    providersSummary: { count: 2 },
    pluginRuntime: { active: 1 },
    componentsState: { ready: true },
  });
  assert.equal(settingsVersionSignal.value, verBefore + 1);
  assert.deepEqual(providersSummarySignal.value, { count: 2 });
  assert.deepEqual(pluginRuntimeSignal.value, { active: 1 });
  assert.deepEqual(componentsStateSignal.value, { ready: true });

  // Identical snapshot does not spuriously bump settingsVersionSignal
  syncSettingsFromHostState({
    profileId: 'p1',
    providersSummary: { count: 2 },
    pluginRuntime: { active: 1 },
    componentsState: { ready: true },
  });
  assert.equal(settingsVersionSignal.value, verBefore + 1);

  // Verify all 7 target components no longer import or subscribe to renderTickSignal
  const strippedFiles = [
    'ui-src/components/Sidebar.jsx',
    'ui-src/components/RightPane.jsx',
    'ui-src/components/Topbar.jsx',
    'ui-src/components/TaskMonitor.jsx',
    'ui-src/components/BottomTerminal.jsx',
    'ui-src/components/IconRail.jsx',
    'ui-src/pages/KnowledgePage.jsx',
  ];
  for (const rel of strippedFiles) {
    const src = await fs.readFile(new URL(`../${rel}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\brenderTickSignal\b/, `${rel} must not reference renderTickSignal`);
  }

  // IconRail comments must not retain personal honorific markers
  const iconRailSrc = await fs.readFile(new URL('../ui-src/components/IconRail.jsx', import.meta.url), 'utf8');
  const personalMarker = new RegExp(['\u767d', '(?:\u4eb2\u5b9a|\u62cd\u677f)'].join(''));
  assert.doesNotMatch(iconRailSrc, personalMarker, 'IconRail.jsx must not retain personal comments');
});
