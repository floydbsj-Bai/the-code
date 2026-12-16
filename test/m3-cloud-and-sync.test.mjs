import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { RemoteGatewayServer } from '../remote-gateway/server.mjs';
import { CloudStore, parseCronExpression, computeNextScheduleRun } from '../remote-gateway/cloud-store.mjs';
import { CloudBrain, isPublicIpAddress, validatePublicWebUrl, MAX_WEB_FETCH_BYTES } from '../remote-gateway/cloud-brain.mjs';
import { LocalBridge, acceptsEventStream } from '../src/local-bridge.mjs';
import { testDirectory, testHost, waitFor } from './helpers.mjs';

function reqRaw(url, { method = 'GET', token, headers = {}, body } = {}) {
  const payload = body !== undefined ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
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
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload && !headers['content-type'] ? { 'content-type': 'application/json' } : {}),
        ...(payload ? { 'content-length': payload.length } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeStreamingSseResponse(chunks, { delayMs = 15, usage = { input_tokens: 20, output_tokens: 15, total_tokens: 35 } } = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      for (const delta of chunks) {
        await new Promise(r => setTimeout(r, delayMs));
        controller.enqueue(encoder.encode(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta })}\n\n`));
      }
      await new Promise(r => setTimeout(r, delayMs));
      controller.enqueue(encoder.encode(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage } })}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('M3 24h Cloud Assistant: works offline, persists SQLite WAL across full restart, runs overdue schedules without skipping, enforces daily budget & blocks shell tools', async t => {
  const dataDir = await testDirectory(t);
  const mobileToken = 'mob_m3_' + 'a'.repeat(32);
  const nodeToken = 'nod_m3_' + 'b'.repeat(32);
  const cloudApiKey = 'sk-cloud-test-secret-only-9876543210';
  let llmCalls = 0;

  const mockCloudFetch = async (_url, init) => {
    llmCalls++;
    const payload = JSON.parse(init.body);
    const lastUser = [...(payload.input || [])].reverse().find(m => m.role === 'user')?.content?.[0]?.text || '';
    return makeStreamingSseResponse([`[云端第${llmCalls}次回复] `, `已处理：${lastUser.slice(0, 40)}`], { delayMs: 5 });
  };

  // --- Boot #1 (PC completely offline!) ---
  const gw1 = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir,
    cloudApiKey,
    cloudBaseUrl: 'https://cloud-llm.example.test/v1',
    cloudModel: 'cloud-mini-v1',
    cloudDailyLimit: 2,
    cloudFetch: mockCloudFetch,
    scheduleTickMs: 60_000, // trigger manually/startup for deterministic assertion
  });
  let cloudSessionId;
  let scheduleId;
  await gw1.start();
  try {
    const base1 = `http://127.0.0.1:${gw1.actualPort}`;

    // 1. Mobile UI HTML serves cleanly and shows cloud/PC tabs.
    const htmlRes = await reqRaw(`${base1}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text, /24h 云助手/);
    assert.match(htmlRes.text, /仅限电脑本机确认/);

    // 2. Create cloud session & chat while PC is offline.
    const createRes = await reqRaw(`${base1}/api/cloud/sessions`, {
      method: 'POST',
      token: mobileToken,
      body: { title: '离线云端调研' },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.session.ownerHost, 'cloud');
    cloudSessionId = createRes.body.session.id;

    // 3. Shell execution tool injection is strictly rejected (403) without consuming budget.
    const shellAttempt = await reqRaw(`${base1}/api/cloud/sessions/${encodeURIComponent(cloudSessionId)}/messages`, {
      method: 'POST',
      token: mobileToken,
      body: { prompt: 'run ls', tools: [{ type: 'shell', name: 'bash' }] },
    });
    assert.equal(shellAttempt.status, 403);
    assert.equal(shellAttempt.body.code, 'CLOUD_SHELL_FORBIDDEN');
    assert.equal(llmCalls, 0);

    // 4. Legitimate cloud turn #1 succeeds while PC is offline.
    const turn1 = await reqRaw(`${base1}/api/cloud/sessions/${encodeURIComponent(cloudSessionId)}/messages`, {
      method: 'POST',
      token: mobileToken,
      body: { prompt: '帮我整理今天的待办清单' },
    });
    assert.equal(turn1.status, 200);
    assert.match(turn1.body.assistantMessage.content, /\[云端第1次回复\]/);
    assert.equal(turn1.body.dailyUsage.usedToday, 1);
    assert.equal(turn1.body.dailyUsage.dailyLimit, 2);

    // 5. Enqueue a waiting_for_pc task while offline (persisted to pc_wait_queue in SQLite).
    const waitRes = await reqRaw(`${base1}/api/dispatch`, {
      method: 'POST',
      token: mobileToken,
      body: { projectPath: '/tmp/secret-proj', prompt: 'super secret prompt', permission: 'project' },
    });
    assert.equal(waitRes.status, 202);
    assert.equal(waitRes.body.status, 'waiting_for_pc');

    // 6. Schedule an OVERDUE cloud job (due 10 minutes ago — must NEVER be silently skipped by 1-minute window!).
    const overdueAt = Date.now() - 10 * 60_000;
    const schedCreate = await reqRaw(`${base1}/api/cloud/schedules`, {
      method: 'POST',
      token: mobileToken,
      body: {
        name: '晨间摘要（迟到也要执行）',
        prompt: '生成今日晨间摘要',
        schedule: { kind: 'interval', intervalMinutes: 60 },
        sessionId: cloudSessionId,
        nextRunAt: overdueAt,
      },
    });
    assert.equal(schedCreate.status, 201);
    scheduleId = schedCreate.body.schedule.id;
  } finally {
    // --- Full Gateway Restart ---
    await gw1.close();
  }

  // Verify SQLite file on disk never stores plaintext secrets.
  const sqliteBytes = await fs.readFile(path.join(dataDir, 'cloud-gateway.sqlite'));
  const sqliteAscii = sqliteBytes.toString('latin1');
  assert.equal(sqliteAscii.includes(cloudApiKey), false, 'SQLite must never store plaintext cloud API key');
  assert.equal(sqliteAscii.includes(mobileToken), false, 'SQLite must never store plaintext mobileToken');
  assert.equal(sqliteAscii.includes(nodeToken), false, 'SQLite must never store plaintext nodeToken');
  assert.equal(sqliteAscii.includes('super secret prompt'), false, 'pc_wait_queue must never store raw PC prompt');

  // --- Boot #2 on same dataDir (PC STILL offline!) ---
  const gw2 = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir,
    cloudApiKey,
    cloudBaseUrl: 'https://cloud-llm.example.test/v1',
    cloudModel: 'cloud-mini-v1',
    cloudDailyLimit: 2,
    cloudFetch: mockCloudFetch,
    scheduleTickMs: 60_000,
  });
  await gw2.start();
  try {
    const base2 = `http://127.0.0.1:${gw2.actualPort}`;

    // Overdue scheduled job runs automatically on startup even though it was 10 minutes overdue & PC is offline!
    await waitFor(() => gw2.store.getSchedule(scheduleId)?.runCount === 1, 5000);
    const schedList = await reqRaw(`${base2}/api/cloud/schedules`, { token: mobileToken });
    assert.equal(schedList.status, 200);
    const ranSched = schedList.body.schedules.find(s => s.id === scheduleId);
    assert.ok(ranSched);
    assert.equal(ranSched.runCount, 1);
    assert.equal(ranSched.lastStatus, 'ok');
    assert.match(ranSched.lastResult, /\[云端第2次回复\]/);
    assert.ok(ranSched.nextRunAt > Date.now(), 'nextRunAt must advance past now after catch-up execution');

    // Verify session messages and pc_wait_queue survived restart.
    const sessAfter = await reqRaw(`${base2}/api/cloud/sessions/${encodeURIComponent(cloudSessionId)}`, { token: mobileToken });
    assert.equal(sessAfter.status, 200);
    assert.equal(sessAfter.body.messages.length, 4); // turn1 user+assistant + schedule user+assistant

    const statusAfter = await reqRaw(`${base2}/api/status`, { token: mobileToken });
    assert.equal(statusAfter.status, 200);
    assert.equal(statusAfter.body.nodeOnline, false);
    assert.equal(statusAfter.body.waitingTasks.length, 1);
    assert.equal(statusAfter.body.waitingTasks[0].prompt, undefined);

    // Daily budget cap (2/2 already consumed across restart!) strictly blocks 3rd call with 429.
    const overBudget = await reqRaw(`${base2}/api/cloud/sessions/${encodeURIComponent(cloudSessionId)}/messages`, {
      method: 'POST',
      token: mobileToken,
      body: { prompt: '第3次调用应该触发每日上限' },
    });
    assert.equal(overBudget.status, 429);
    assert.equal(overBudget.body.code, 'CLOUD_DAILY_LIMIT_EXCEEDED');
    assert.equal(llmCalls, 2);
  } finally {
    await gw2.close();
  }
});

test('M3 PC/Phone Co-Viewing: no ownedThreads wall, live deltas + afterSeq replay, atomic single-winner approval, full/localOnly 403 ceiling, copy-snapshot & instant token revocation', async t => {
  const dataDir = await testDirectory(t);
  const mobileToken = 'mob_coview_' + 'a'.repeat(32);
  const nodeToken = 'nod_coview_' + 'b'.repeat(32);

  const gw = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir,
    sseHeartbeatMs: 200,
  });
  await gw.start();
  let sseCtrl = null;
  let host = null;
  try {
  const baseHttp = `http://127.0.0.1:${gw.actualPort}`;
  const wsUrl = `ws://127.0.0.1:${gw.actualPort}/ws/node`;

  // Start desktop host with a confirmed project and create BOTH a normal 'project' session and a 'full' session on PC.
  const projDir = await testDirectory(t);
  await fs.writeFile(path.join(projDir, 'app.js'), 'export const v = 1;\n', 'utf8');
  const hostBundle = await testHost(t, { localBridgePort: 0 });
  host = hostBundle.host;
  const settings = hostBundle.settings;
  await host.invoke('configure', { ...settings, workspacePath: projDir, executionMode: 'project' });
  await host.invoke('connect');
  await host.invoke('projectCreate', { name: 'co-view-proj', path: projDir });

  const pcSessionRes = await host.invoke('newThread', { permission: 'project' });
  const pcThreadId = pcSessionRes.activeThread;
  host.items.set(pcThreadId, [
    { id: 'u1', type: 'userMessage', role: 'user', text: '在电脑上发起的任务' },
    { id: 'a1', type: 'agentMessage', role: 'assistant', text: '已分析项目结构，准备修改 app.js。' },
  ]);

  const fullSessionRes = await host.invoke('newThread', { permission: 'full' });
  const fullThreadId = fullSessionRes.activeThread;
  host.items.set(fullThreadId, [
    { id: 'uf1', type: 'userMessage', role: 'user', text: '电脑本机高权限会话' },
    { id: 'af1', type: 'agentMessage', role: 'assistant', text: '机密高权限输出' },
  ]);

  // Connect PC outbound to gateway.
  await host.invoke('remoteNodeConfigure', {
    gatewayUrl: wsUrl,
    nodeToken,
    deviceName: 'Studio-PC',
    enabled: true,
  });
  await waitFor(() => gw.isNodeOnline());

  // 1. Phone lists ALL PC sessions (proving ownedThreads wall is gone!).
  const pcList = await reqRaw(`${baseHttp}/api/pc/sessions`, { token: mobileToken });
  assert.equal(pcList.status, 200);
  const listedNormal = pcList.body.sessions.find(s => s.id === pcThreadId);
  const listedFull = pcList.body.sessions.find(s => s.id === fullThreadId);
  assert.ok(listedNormal && listedNormal.remoteControlAllowed === true);
  assert.ok(listedFull && listedFull.remoteControlAllowed === false && listedFull.permission === 'full');

  // Phone views PC-created normal session cleanly.
  const pcDetail = await reqRaw(`${baseHttp}/api/pc/sessions/${encodeURIComponent(pcThreadId)}`, { token: mobileToken });
  assert.equal(pcDetail.status, 200);
  assert.equal(pcDetail.body.session.ownerHost, 'pc');
  assert.equal(pcDetail.body.items.length, 2);
  assert.match(pcDetail.body.reply, /准备修改 app\.js/);

  // 2. Live incremental deltas + reconnect `afterSeq` replay (and 'full' deltas MUST NOT leak!).
  const baselineSeq = (await reqRaw(`${baseHttp}/api/events`, { token: mobileToken })).body.latestSeq;
  const sseChunks = [];
  sseCtrl = new AbortController();
  const ssePromise = (async () => {
    let reader = null;
    try {
      const res = await fetch(`${baseHttp}/api/events/stream?afterSeq=${baselineSeq}&sessionId=${encodeURIComponent(pcThreadId)}`, {
        headers: { Authorization: `Bearer ${mobileToken}` },
        signal: sseCtrl.signal,
      });
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseChunks.push(decoder.decode(value, { stream: true }));
      }
    } catch { /* aborted intentionally */ }
    finally {
      await reader?.cancel?.().catch(() => {});
    }
  })();

  await new Promise(r => setTimeout(r, 60));
  host.emit('delta', { sequence: 1, deltaSequence: 1, threadId: pcThreadId, method: 'item/agentMessage/delta', params: { delta: '增量片段A-' } });
  host.emit('delta', { sequence: 2, deltaSequence: 2, threadId: fullThreadId, method: 'item/agentMessage/delta', params: { delta: 'FULL_SECRET_LEAK' } });
  host.emit('delta', { sequence: 3, deltaSequence: 3, threadId: pcThreadId, method: 'item/agentMessage/delta', params: { delta: '增量片段B' } });

  await waitFor(() => sseChunks.join('').includes('增量片段B'), 3000);
  sseCtrl.abort();
  await ssePromise;
  const liveSseText = sseChunks.join('');
  assert.match(liveSseText, /增量片段A-/);
  assert.match(liveSseText, /增量片段B/);
  assert.equal(liveSseText.includes('FULL_SECRET_LEAK'), false, 'full session deltas must NEVER stream remotely');

  // Reconnect catch-up replay with `afterSeq` returns exact missed events in strictly monotonic order.
  const replayAll = await reqRaw(`${baseHttp}/api/events?afterSeq=${baselineSeq}&sessionId=${encodeURIComponent(pcThreadId)}`, { token: mobileToken });
  assert.equal(replayAll.status, 200);
  const deltaEvents = replayAll.body.events.filter(e => e.kind === 'pc.delta');
  assert.equal(deltaEvents.length, 2);
  assert.ok(deltaEvents[1].seq > deltaEvents[0].seq);
  const replaySecondOnly = await reqRaw(`${baseHttp}/api/events?afterSeq=${deltaEvents[0].seq}&sessionId=${encodeURIComponent(pcThreadId)}`, { token: mobileToken });
  assert.equal(replaySecondOnly.body.events.length, 1);
  assert.equal(replaySecondOnly.body.events[0].payload.delta, '增量片段B');

  // Verify no 'full' deltas were persisted in gateway events at all.
  const fullEvents = await reqRaw(`${baseHttp}/api/events?afterSeq=${baselineSeq}&sessionId=${encodeURIComponent(fullThreadId)}`, { token: mobileToken });
  assert.equal(fullEvents.body.events.length, 0);

  // 3. Hard Security Ceiling on 'full' sessions & localOnly / outside_workspace approvals.
  for (const [method, endpoint, body] of [
    ['GET', `/api/pc/sessions/${encodeURIComponent(fullThreadId)}`, undefined],
    ['POST', `/api/pc/sessions/${encodeURIComponent(fullThreadId)}/message`, { prompt: 'hijack full' }],
    ['POST', `/api/pc/sessions/${encodeURIComponent(fullThreadId)}/steer`, { prompt: 'steer full' }],
    ['POST', `/api/pc/sessions/${encodeURIComponent(fullThreadId)}/stop`, {}],
    ['POST', '/api/dispatch', { projectPath: projDir, prompt: 'escalate', permission: 'full' }],
  ]) {
    const r = await reqRaw(`${baseHttp}${endpoint}`, { method, token: mobileToken, body });
    assert.equal(r.status, 403, `expected 403 for ${method} ${endpoint}, got ${r.status}`);
  }

  // Register synthetic approvals directly on host to verify classification + atomic single-winner lock.
  const responsesRecorded = [];
  const fakeRpc = {
    respondApproval(serverId, decisionPayload) {
      responsesRecorded.push({ serverId, decisionPayload });
    },
  };

  // 3a. Outside-workspace approval -> MUST be marked localOnly & blocked 403, left intact for PC.
  const outsideToken = `app-out-${randomUUID().slice(0, 8)}`;
  host.items.get(pcThreadId).push({
    id: 'fc-out-1',
    turnId: 'turn-1',
    type: 'fileChange',
    changes: [{ path: path.resolve(projDir, '..', 'escape.txt'), kind: { type: 'update' } }],
  });
  host.approvals.set(outsideToken, {
    token: outsideToken,
    rpc: fakeRpc,
    epoch: host.connectionEpoch,
    serverId: 'srv-out-1',
    method: 'item/fileChange/requestApproval',
    threadId: pcThreadId,
    turnId: 'turn-1',
    itemId: 'fc-out-1',
    grantRoot: path.resolve(projDir, '..'),
    reason: '写入项目外路径',
  });

  // 3b. Explicit localOnly approval -> MUST be blocked 403.
  const localOnlyToken = `app-loc-${randomUUID().slice(0, 8)}`;
  host.approvals.set(localOnlyToken, {
    token: localOnlyToken,
    rpc: fakeRpc,
    epoch: host.connectionEpoch,
    serverId: 'srv-loc-1',
    method: 'item/fileChange/requestApproval',
    threadId: pcThreadId,
    turnId: 'turn-1',
    itemId: 'fc-in-1',
    localOnly: true,
    risk: 'outside_workspace',
    reason: '锁定电脑本机审批',
  });

  // 3c. Approval belonging to a 'full' session -> MUST be blocked 403.
  const fullAppToken = `app-full-${randomUUID().slice(0, 8)}`;
  host.approvals.set(fullAppToken, {
    token: fullAppToken,
    rpc: fakeRpc,
    epoch: host.connectionEpoch,
    serverId: 'srv-full-1',
    method: 'item/fileChange/requestApproval',
    threadId: fullThreadId,
    turnId: 'turn-f1',
    itemId: 'fc-f1',
    reason: '完全访问会话审批',
  });

  // 3d. Legitimate in-workspace fileChange approval on 'project' session -> remote can single-shot approve!
  const inWsToken = `app-in-${randomUUID().slice(0, 8)}`;
  const liveRpc = host.rpc;
  host.items.get(pcThreadId).push({
    id: 'fc-in-1',
    turnId: 'turn-1',
    type: 'fileChange',
    changes: [{ path: path.join(projDir, 'app.js'), kind: { type: 'update' } }],
  });
  host.approvals.set(inWsToken, {
    token: inWsToken,
    rpc: liveRpc,
    epoch: host.connectionEpoch,
    serverId: 'srv-in-1',
    method: 'item/fileChange/requestApproval',
    threadId: pcThreadId,
    turnId: 'turn-1',
    itemId: 'fc-in-1',
    grantRoot: projDir,
    reason: '修改项目内 app.js',
  });

  // 3e. P0-1: Same itemId from a DIFFERENT turnId -> must be classified localOnly & blocked 403!
  const staleTurnToken = `app-turn-${randomUUID().slice(0, 8)}`;
  host.approvals.set(staleTurnToken, {
    token: staleTurnToken,
    rpc: liveRpc,
    epoch: host.connectionEpoch,
    serverId: 'srv-turn-mismatch',
    method: 'item/fileChange/requestApproval',
    threadId: pcThreadId,
    turnId: 'turn-999-different',
    itemId: 'fc-in-1',
    grantRoot: projDir,
    reason: '跨回合复用 itemId 审批',
  });

  // 3f. P0-1: Forged/stale rpc not matching host.isConnection -> rejected with 409!
  const staleRpcToken = `app-rpc-${randomUUID().slice(0, 8)}`;
  host.approvals.set(staleRpcToken, {
    token: staleRpcToken,
    rpc: fakeRpc,
    epoch: host.connectionEpoch,
    serverId: 'srv-stale-rpc',
    method: 'item/fileChange/requestApproval',
    threadId: pcThreadId,
    turnId: 'turn-1',
    itemId: 'fc-in-1',
    grantRoot: projDir,
    reason: '已失效连接上的审批',
  });

  const approvalsRes = await reqRaw(`${baseHttp}/api/pc/approvals`, { token: mobileToken });
  assert.equal(approvalsRes.status, 200);
  const byToken = new Map(approvalsRes.body.approvals.map(a => [a.token, a]));
  assert.equal(byToken.get(outsideToken).localOnly, true);
  assert.equal(byToken.get(outsideToken).canRemoteApprove, false);
  assert.equal(byToken.get(localOnlyToken).localOnly, true);
  assert.equal(byToken.get(fullAppToken).localOnly, true);
  assert.equal(byToken.get(staleTurnToken).localOnly, true);
  assert.equal(byToken.get(inWsToken).localOnly, false);
  assert.equal(byToken.get(inWsToken).canRemoteApprove, true);

  // Attempting remote approval on outside_workspace, localOnly, full session, stale turnId, or acceptForSession -> ALL 403!
  for (const [tok, decision] of [
    [outsideToken, 'accept'],
    [localOnlyToken, 'accept'],
    [fullAppToken, 'accept'],
    [fullAppToken, 'decline'],
    [staleTurnToken, 'accept'],
    [inWsToken, 'acceptForSession'],
  ]) {
    const blocked = await reqRaw(`${baseHttp}/api/pc/approvals/${encodeURIComponent(tok)}/resolve`, {
      method: 'POST',
      token: mobileToken,
      body: { decision },
    });
    assert.equal(blocked.status, 403, `expected 403 for ${tok}/${decision}, got ${blocked.status}`);
  }
  // Stale rpc fails host.isConnection with 409!
  const staleRpcRes = await reqRaw(`${baseHttp}/api/pc/approvals/${encodeURIComponent(staleRpcToken)}/resolve`, {
    method: 'POST',
    token: mobileToken,
    body: { decision: 'accept' },
  });
  assert.equal(staleRpcRes.status, 409);
  assert.equal(responsesRecorded.length, 0, 'blocked approvals must never invoke rpc.respondApproval');
  assert.equal(host.approvals.has(outsideToken), true, 'localOnly approvals must stay intact for PC user');
  assert.equal(host.approvals.has(inWsToken), true);

  // 4. Atomic single-winner race: simultaneous Phone + Phone + PC clicks execute respondApproval EXACTLY ONCE!
  const raceToken = `app-race-${randomUUID().slice(0, 8)}`;
  const raceResponses = [];
  const rpcRef = host.rpc;
  const origRespond = rpcRef.respondApproval.bind(rpcRef);
  rpcRef.respondApproval = (serverId, payload) => {
    raceResponses.push({ serverId, payload });
  };

  host.activeThread = pcThreadId;
  host.approvals.set(raceToken, {
    token: raceToken,
    rpc: rpcRef,
    epoch: host.connectionEpoch,
    serverId: 'srv-race-1',
    method: 'item/fileChange/requestApproval',
    threadId: pcThreadId,
    turnId: 'turn-1',
    itemId: 'fc-in-1',
    grantRoot: projDir,
    reason: '并发竞争测试',
  });

  let phoneWin1;
  let phoneWin2;
  let pcWin;
  try {
    [phoneWin1, phoneWin2, pcWin] = await Promise.allSettled([
      reqRaw(`${baseHttp}/api/pc/approvals/${encodeURIComponent(raceToken)}/resolve`, {
        method: 'POST',
        token: mobileToken,
        body: { decision: 'accept' },
      }),
      reqRaw(`${baseHttp}/api/pc/approvals/${encodeURIComponent(raceToken)}/resolve`, {
        method: 'POST',
        token: mobileToken,
        body: { decision: 'accept' },
      }),
      host.invoke('approve', { token: raceToken, decision: 'accept' }),
    ]);

    assert.equal(raceResponses.length, 1, 'atomic single-winner lock must execute respondApproval EXACTLY ONCE');
    const winners = [
      phoneWin1.status === 'fulfilled' && phoneWin1.value.status === 200,
      phoneWin2.status === 'fulfilled' && phoneWin2.value.status === 200,
      pcWin.status === 'fulfilled',
    ].filter(Boolean);
    assert.equal(winners.length, 1, 'exactly one caller may win the approval race');

    // Standalone remote approval of valid in-workspace file change succeeds cleanly on live host.rpc.
    const okApprove = await reqRaw(`${baseHttp}/api/pc/approvals/${encodeURIComponent(inWsToken)}/resolve`, {
      method: 'POST',
      token: mobileToken,
      body: { decision: 'accept' },
    });
    assert.equal(okApprove.status, 200);
    assert.equal(okApprove.body.result.winner, 'remote');
    assert.equal(raceResponses.length, 2);
    assert.deepEqual(raceResponses[1], { serverId: 'srv-in-1', payload: { decision: 'accept' } });
  } finally {
    rpcRef.respondApproval = origRespond;
  }

  // Clean up test approvals so disconnect doesn't complain.
  host.approvals.delete(outsideToken);
  host.approvals.delete(localOnlyToken);
  host.approvals.delete(fullAppToken);
  host.approvals.delete(staleTurnToken);
  host.approvals.delete(staleRpcToken);

  // 5. Copy-Snapshot Handoff (`pc -> cloud` and `cloud -> pc`) preserving single-owner semantics!
  const pcToCloud = await reqRaw(`${baseHttp}/api/sessions/${encodeURIComponent(pcThreadId)}/copy-snapshot`, {
    method: 'POST',
    token: mobileToken,
    body: { direction: 'pc_to_cloud' },
  });
  assert.equal(pcToCloud.status, 201);
  assert.equal(pcToCloud.body.ownerHost, 'cloud');
  assert.equal(pcToCloud.body.session.ownerHost, 'cloud');
  assert.equal(pcToCloud.body.session.sourceHost, 'pc');
  assert.equal(pcToCloud.body.session.sourceSessionId, pcThreadId);
  assert.ok(pcToCloud.body.messages.some(m => m.content.includes('在电脑上发起的任务')));

  // Copy from 'full' PC session -> strictly 403!
  const fullCopyBlocked = await reqRaw(`${baseHttp}/api/sessions/${encodeURIComponent(fullThreadId)}/copy-snapshot`, {
    method: 'POST',
    token: mobileToken,
    body: { direction: 'pc_to_cloud' },
  });
  assert.equal(fullCopyBlocked.status, 403);

  // Copy Cloud -> PC creates a brand-new PC-owned session (and blocks permission: 'full' with 403!).
  const cloudId = pcToCloud.body.session.id;
  const fullImportBlocked = await reqRaw(`${baseHttp}/api/sessions/${encodeURIComponent(cloudId)}/copy-snapshot`, {
    method: 'POST',
    token: mobileToken,
    body: { direction: 'cloud_to_pc', projectPath: projDir, permission: 'full' },
  });
  assert.equal(fullImportBlocked.status, 403);

  const cloudToPc = await reqRaw(`${baseHttp}/api/sessions/${encodeURIComponent(cloudId)}/copy-snapshot`, {
    method: 'POST',
    token: mobileToken,
    body: { direction: 'cloud_to_pc', projectPath: projDir, permission: 'project' },
  });
  assert.equal(cloudToPc.status, 201);
  assert.equal(cloudToPc.body.ownerHost, 'pc');
  assert.equal(cloudToPc.body.pcSession.ownerHost, 'pc');
  assert.equal(cloudToPc.body.pcSession.sourceHost, 'cloud');
  assert.equal(cloudToPc.body.pcSession.sourceSessionId, cloudId);
  assert.notEqual(cloudToPc.body.pcSession.threadId, pcThreadId, 'copy-snapshot must create a distinct single-owner session');
  const importedOnPc = await reqRaw(`${baseHttp}/api/pc/sessions/${encodeURIComponent(cloudToPc.body.pcSession.threadId)}`, { token: mobileToken });
  assert.equal(importedOnPc.status, 200);
  assert.ok(importedOnPc.body.items.length >= 2);

  // 6. Revoked token immediately disconnects PC node and blocks requests.
  gw.revokeNodeToken('nod_rotated_' + 'z'.repeat(32));
  await waitFor(() => !gw.isNodeOnline(), 3000);
  const afterNodeRevoke = await reqRaw(`${baseHttp}/api/pc/sessions`, { token: mobileToken });
  assert.equal(afterNodeRevoke.status, 503);

  gw.revokeMobileToken('mob_rotated_' + 'y'.repeat(32));
  const afterMobileRevoke = await reqRaw(`${baseHttp}/api/status`, { token: mobileToken });
  assert.equal(afterMobileRevoke.status, 401);
  } finally {
    sseCtrl?.abort();
    await host?.close?.();
    await gw.close();
  }
});

test('M3 Local Bridge: SSE & JSON keepalive heartbeats, resettable idle timeout past idle window, and >16KB unclipped session replies', async t => {
  const runtimeDir = await testDirectory(t);
  let fetchMode = 'slow-stream';

  const mockFetch = async (_url, init) => {
    if (fetchMode === 'stall') {
      // Never emits bytes; must abort cleanly on idle timeout.
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'AbortError' })), { once: true });
      });
    }
    // Emits chunks every 90ms for 450ms total — exceeds idleTimeoutMs=240ms if timer were fixed wall-clock!
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        for (let i = 1; i <= 4; i++) {
          await new Promise(r => setTimeout(r, 90));
          controller.enqueue(encoder.encode(`: upstream-heartbeat-${i}\n\n`));
          controller.enqueue(encoder.encode(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: `段${i}` })}\n\n`));
        }
        await new Promise(r => setTimeout(r, 40));
        controller.enqueue(encoder.encode(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 50, output_tokens: 40, total_tokens: 90 } } })}\n\n`));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const bridge = new LocalBridge(runtimeDir, {
    port: 0,
    idleTimeoutMs: 240,
    keepaliveIntervalMs: 35,
    resolveUpstream: () => ({
      baseUrl: 'https://relay.keepalive.example/v1',
      apiKey: 'sk-keepalive-test-key-00001111',
      defaultModel: 'gpt-6.2-sol',
    }),
    fetchImpl: mockFetch,
  });
  await bridge.init();
  let host2 = null;
  try {
    const view = await bridge.setEnabled({ enabled: true });
    const port = view.port;
    const { rawToken } = await bridge.createToken({ name: 'KeepaliveTester', dailyLimit: 20 });

    // 1. SSE mode: receives `: keepalive` heartbeats, survives > idleTimeoutMs because idle timer resets on every delta/heartbeat!
    fetchMode = 'slow-stream';
    const sseRes = await reqRaw(`http://127.0.0.1:${port}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      headers: { host: `127.0.0.1:${port}`, accept: 'text/event-stream' },
      body: { prompt: '深度推理测试', stream: true },
    });
    assert.equal(sseRes.status, 200);
    assert.match(String(sseRes.headers['content-type']), /text\/event-stream/);
    assert.match(sseRes.text, /: keepalive/);
    assert.match(sseRes.text, /event: delta/);
    assert.match(sseRes.text, /event: done/);
    assert.match(sseRes.text, /段1段2段3段4/);

    // 2. JSON chunked keepalive mode: leading spaces keep HTTP alive AND JSON.parse succeeds cleanly!
    const jsonKaRes = await reqRaw(`http://127.0.0.1:${port}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      headers: { host: `127.0.0.1:${port}` },
      body: { prompt: 'JSON 保活测试', keepalive: true },
    });
    assert.equal(jsonKaRes.status, 200);
    assert.ok(jsonKaRes.text.startsWith(' '), 'JSON keepalive mode must emit leading whitespace heartbeats');
    assert.equal(jsonKaRes.body.ok, true);
    assert.equal(jsonKaRes.body.text, '段1段2段3段4');

    // 3. Genuine silent stall STILL times out cleanly with 504 UPSTREAM_TIMEOUT.
    fetchMode = 'stall';
    const stallRes = await reqRaw(`http://127.0.0.1:${port}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      headers: { host: `127.0.0.1:${port}` },
      body: { prompt: 'silent stall' },
    });
    assert.equal(stallRes.status, 504);
    assert.equal(stallRes.body.error.code, 'UPSTREAM_TIMEOUT');

    // 4. Unclipped >16KB reply via Local Bridge GET /v1/sessions/:threadId (lifts 16,000-char ceiling!).
    const { host, settings } = await testHost(t, { localBridgePort: 0 });
    host2 = host;
    const projDir = await testDirectory(t);
    await host.invoke('configure', { ...settings, workspacePath: projDir, executionMode: 'project' });
    await host.invoke('connect');
    await host.invoke('projectCreate', { name: 'big-reply-proj', path: projDir });
    const { activeThread: bigThreadId } = await host.invoke('newThread', { permission: 'project' });
    const hugeReply = `HEAD_MARKER\n${'B'.repeat(28_000)}\nTAIL_MARKER`;
    host.items.set(bigThreadId, [
      { id: 'u-big', type: 'userMessage', role: 'user', text: 'output 28KB report' },
      { id: 'a-big', type: 'agentMessage', role: 'assistant', text: hugeReply },
    ]);

    const hostBridge = await host.invoke('localBridgeSetEnabled', { enabled: true });
    const { rawToken: sessionToken } = await host.invoke('localBridgeCreateToken', { name: 'BigReplyClient', scope: 'project' });
    const bigRes = await reqRaw(`http://127.0.0.1:${hostBridge.port}/v1/sessions/${encodeURIComponent(bigThreadId)}`, {
      method: 'GET',
      token: sessionToken,
      headers: { host: `127.0.0.1:${hostBridge.port}` },
    });
    assert.equal(bigRes.status, 200);
    assert.equal(bigRes.body.replyTruncated, false, 'Local Bridge session reply must NOT be clipped at 16,000 chars');
    assert.equal(bigRes.body.replyTotalLength, hugeReply.length);
    assert.equal(bigRes.body.reply.length, hugeReply.length);
    assert.ok(bigRes.body.reply.startsWith('HEAD_MARKER'));
    assert.ok(bigRes.body.reply.endsWith('TAIL_MARKER'));
  } finally {
    await host2?.close?.();
    await bridge.close();
  }
});


test('M3 Security & Hardening Regressions (P0-2/P0-3/P0-4/P0-5, P1-1..P1-9, P2-15..P2-18)', async t => {
  // --- P0-3: Complete IPv4/IPv6 SSRF + DNS lookup + redirect + bounded streaming web fetch ---
  for (const blockedIp of [
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '224.0.0.1', '240.0.0.1', '0.0.0.0',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:10.0.0.5', '::ffff:7f00:1',
    'fe80::1', 'febf::1', 'fc00::1', 'fd12::1', '64:ff9b::1', 'ff02::1',
  ]) {
    assert.equal(isPublicIpAddress(blockedIp), false, `must block non-public IP ${blockedIp}`);
  }
  assert.equal(isPublicIpAddress('93.184.216.34'), true);
  assert.equal(isPublicIpAddress('2606:2800:220:1:248:1893:25c8:1946'), true);

  for (const blockedUrl of [
    'https://localhost./secret',
    'https://sub.localhost./secret',
    'https://metadata.google.internal./computeMetadata/v1/',
    'https://[::ffff:127.0.0.1]/admin',
    'https://[febf::1]/link-local',
    'https://[64:ff9b::127.0.0.1]/nat64',
    'http://93.184.216.34/plain-http',
  ]) {
    assert.throws(() => validatePublicWebUrl(blockedUrl), /禁止|仅支持/, `must block URL ${blockedUrl}`);
  }

  // DNS rebinding / private resolution + redirect blocking + bounded streaming read
  const ssrfStore = new CloudStore({ dbPath: ':memory:' }).init();
  t.after(() => ssrfStore.close());

  const dnsPrivateBrain = new CloudBrain({
    store: ssrfStore,
    apiKey: 'sk-test-cloud-key-99990000',
    baseUrl: 'https://cloud.example.test/v1',
    dnsLookup: async () => [{ address: '10.20.30.40', family: 4 }],
    fetchImpl: async () => { throw new Error('fetch must not be called when DNS resolves to private IP'); },
  });
  await assert.rejects(() => dnsPrivateBrain.fetchPublicWeb('https://rebind.example.test/page'), err => err.code === 'SSRF_DNS_BLOCKED');

  const redirectBrain = new CloudBrain({
    store: ssrfStore,
    apiKey: 'sk-test-cloud-key-99990000',
    baseUrl: 'https://cloud.example.test/v1',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } }),
  });
  await assert.rejects(() => redirectBrain.fetchPublicWeb('https://pub.example.test/redir'), err => err.code === 'SSRF_REDIRECT_BLOCKED');

  let webChunksRead = 0;
  const boundedBrain = new CloudBrain({
    store: ssrfStore,
    apiKey: 'sk-test-cloud-key-99990000',
    baseUrl: 'https://cloud.example.test/v1',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async () => {
      const encoder = new TextEncoder();
      const bigChunk = encoder.encode('Z'.repeat(64 * 1024));
      const stream = new ReadableStream({
        pull(controller) {
          webChunksRead++;
          controller.enqueue(bigChunk);
          if (webChunksRead >= 200) controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
    },
  });
  const webRes = await boundedBrain.fetchPublicWeb('https://pub.example.test/huge');
  assert.ok(webChunksRead <= Math.ceil(MAX_WEB_FETCH_BYTES / (64 * 1024)) + 1, `streaming reader must cancel early, read ${webChunksRead} chunks`);
  assert.ok(webRes.text.length <= 12_000);

  // --- P1-3 & P1-9: Cross-chunk secret redaction + truncated SSE detection + no quota refund after output ---
  const brainSecret = 'sk-split-secret-token-ABCDEF123456';
  const splitStore = new CloudStore({ dbPath: ':memory:' }).init();
  t.after(() => splitStore.close());
  let streamScenario = 'split-secret';
  const splitBrain = new CloudBrain({
    store: splitStore,
    apiKey: brainSecret,
    baseUrl: 'https://cloud-split.example.test/v1',
    dailyLimit: 3,
    fetchImpl: async () => {
      const encoder = new TextEncoder();
      if (streamScenario === 'split-secret') {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: `${'A'.repeat(160)} sk-split-sec` })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ret-token-ABCDEF123456 done' })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 10 } } })}\n\n`));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Truncated SSE after emitting partial delta (missing response.completed / [DONE])
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'partial output before drop' })}\n\n`));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  const streamedDeltas = [];
  const splitRes = await splitBrain.complete({
    messages: [{ role: 'user', content: 'echo' }],
    onDelta: d => streamedDeltas.push(d),
  });
  const joinedDeltas = streamedDeltas.join('');
  assert.equal(joinedDeltas.includes(brainSecret), false, 'split secret must NEVER leak across SSE delta chunks');
  assert.equal(joinedDeltas.includes('sk-split-sec'), false, 'partial secret prefix must stay buffered inside overlap window');
  assert.match(joinedDeltas, /\[已隐藏密钥\]/);
  assert.equal(splitRes.text.includes(brainSecret), false);
  assert.equal(splitStore.getDailyUsage().callCount, 1);

  // Truncated SSE after partial output -> throws UPSTREAM_STREAM_TRUNCATED AND does NOT refund daily call quota!
  streamScenario = 'truncated-after-output';
  await assert.rejects(
    () => splitBrain.complete({ messages: [{ role: 'user', content: 'drop' }] }),
    err => err.code === 'UPSTREAM_STREAM_TRUNCATED',
  );
  assert.equal(splitStore.getDailyUsage().callCount, 2, 'quota must NOT be refunded after partial output was received');

  // --- P1-4 & P2-17: >500 messages recent retrieval, snapshot metadata, case-insensitive secret keys, Cron 1-7 & leap day ---
  const store500 = new CloudStore({ dbPath: ':memory:' }).init();
  t.after(() => store500.close());
  assert.throws(
    () => store500.createSession({ title: 'bad', meta: { APIKEY: 'leaked-upper' } }),
    /严禁存储明文凭据/,
  );
  assert.throws(
    () => store500.saveSchedule({ name: 'bad-sess', prompt: 'hi', schedule: { kind: 'daily', time: '09:00' }, sessionId: 'nonexistent-session' }),
    /不存在/,
  );
  const cron17 = parseCronExpression('0 9 * * 1-7');
  assert.equal(cron17.dows.size, 7);
  assert.ok(cron17.dows.has(0) && cron17.dows.has(6));
  const leapNext = computeNextScheduleRun('cron', { cron: '0 0 29 2 *' }, Date.UTC(2025, 0, 1));
  assert.ok(leapNext !== null, 'cron leap-day search must find Feb 29 across multi-year span');
  assert.equal(new Date(leapNext).getDate(), 29);
  assert.equal(new Date(leapNext).getMonth(), 1);

  const bigSess = store500.createSession({ title: '长会话测试' });
  for (let i = 1; i <= 505; i++) {
    store500.appendMessage(bigSess.id, { role: i % 2 ? 'user' : 'assistant', content: `MSG_${i}` });
  }
  const recent10 = store500.listRecentMessages(bigSess.id, { limit: 10 });
  assert.equal(recent10.length, 10);
  assert.equal(recent10[0].content, 'MSG_496');
  assert.equal(recent10[9].content, 'MSG_505');
  const snap505 = store500.exportSessionSnapshot(bigSess.id, { maxMessages: 50 });
  assert.equal(snap505.truncated, true);
  assert.equal(snap505.originalCount, 505);
  assert.equal(snap505.exportedCount, 50);
  assert.equal(snap505.messages.at(-1).content, 'MSG_505');

  // --- P0-5, P1-5, P1-6: Malformed URL/URI 400, per-session turn mutex, resync_required SSE ---
  const dataDir = await testDirectory(t);
  const mobileToken = 'mob_hard_' + 'a'.repeat(32);
  const nodeToken = 'nod_hard_' + 'b'.repeat(32);
  const turnOrder = [];
  const gw = new RemoteGatewayServer({
    host: '127.0.0.1',
    port: 0,
    mobileToken,
    nodeToken,
    dataDir,
    cloudApiKey: 'sk-mutex-test-key-00001111',
    cloudBaseUrl: 'https://mutex.example.test/v1',
    cloudDailyLimit: 20,
    cloudFetch: async (_url, init) => {
      const payload = JSON.parse(init.body);
      const last = [...(payload.input || [])].reverse().find(m => m.role === 'user')?.content?.[0]?.text || '';
      turnOrder.push(`start:${last}`);
      await new Promise(r => setTimeout(r, 40));
      turnOrder.push(`end:${last}`);
      return makeStreamingSseResponse([`reply:${last}`], { delayMs: 2 });
    },
    scheduleTickMs: 60_000,
  });
  await gw.start();
  let host = null;
  try {
    const base = `http://127.0.0.1:${gw.actualPort}`;

    // P0-5: Invalid URI encoding returns 400 cleanly (never throws/500).
    const badUri = await reqRaw(`${base}/api/cloud/sessions/%E0%A4%A`, { token: mobileToken });
    assert.equal(badUri.status, 400);

    // P0-5: Malformed WebSocket upgrade with bogus Host/URL gets 400 without crashing server.
    const rawUpgradeStatus = await new Promise((resolve, reject) => {
      const sock = net.connect(gw.actualPort, '127.0.0.1', () => {
        sock.write('GET http://[::1 HTTP/1.1\r\nHost: bad host\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
      let out = '';
      sock.on('data', d => { out += d.toString('utf8'); });
      sock.on('end', () => resolve(out));
      sock.on('close', () => resolve(out));
      sock.on('error', reject);
    });
    assert.match(rawUpgradeStatus, /HTTP\/1\.1 400/);

    // P1-5: Concurrent sends to the SAME cloud session serialize strictly (start:T1 -> end:T1 -> start:T2 -> end:T2).
    const sRes = await reqRaw(`${base}/api/cloud/sessions`, { method: 'POST', token: mobileToken, body: { title: '并发锁' } });
    const lockSessId = sRes.body.session.id;
    const [r1, r2] = await Promise.all([
      reqRaw(`${base}/api/cloud/sessions/${lockSessId}/messages`, { method: 'POST', token: mobileToken, body: { prompt: 'T1' } }),
      reqRaw(`${base}/api/cloud/sessions/${lockSessId}/messages`, { method: 'POST', token: mobileToken, body: { prompt: 'T2' } }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.deepEqual(turnOrder, ['start:T1', 'end:T1', 'start:T2', 'end:T2']);

    // P1-6: Pruned afterSeq triggers `event: resync_required`.
    const e1 = gw.emitEvent({ scope: 'gateway', kind: 'test.e', payload: { n: 1 } });
    const e2 = gw.emitEvent({ scope: 'gateway', kind: 'test.e', payload: { n: 2 } });
    const e3 = gw.emitEvent({ scope: 'gateway', kind: 'test.e', payload: { n: 3 } });
    gw.store.db.prepare('DELETE FROM cloud_events WHERE seq < ?').run(e3.seq);
    const resyncCtrl = new AbortController();
    const resyncText = await (async () => {
      const res = await fetch(`${base}/api/events/stream?afterSeq=${e1.seq}`, {
        headers: { Authorization: `Bearer ${mobileToken}` },
        signal: resyncCtrl.signal,
      });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let acc = '';
      while (!acc.includes('resync_required') || !acc.includes(`"seq":${e3.seq}`)) {
        const { done, value } = await reader.read();
        if (done) break;
        acc += dec.decode(value, { stream: true });
      }
      resyncCtrl.abort();
      await reader.cancel().catch(() => {});
      return acc;
    })();
    assert.ok(e2.seq > e1.seq);
    assert.match(resyncText, /event: resync_required/);

    // --- P1-1, P0-2, P0-4, P1-2, P1-8 on RemoteNode ---
    const projDir = await testDirectory(t);
    const hostBundle = await testHost(t, { localBridgePort: 0 });
    host = hostBundle.host;
    await host.invoke('configure', { ...hostBundle.settings, workspacePath: projDir, executionMode: 'project' });
    await host.invoke('connect');
    await host.invoke('projectCreate', { name: 'hard-proj', path: projDir });

    // P1-1: When remoteNode is disabled, ZERO 'delta' listeners are attached to host!
    assert.equal(host.listenerCount('delta'), 0, 'disabled RemoteNode must not attach delta listener');

    const { activeThread: tid } = await host.invoke('newThread', { permission: 'project' });
    await host.invoke('remoteNodeConfigure', {
      gatewayUrl: `ws://127.0.0.1:${gw.actualPort}/ws/node`,
      nodeToken,
      enabled: true,
    });
    await waitFor(() => gw.isNodeOnline());
    assert.equal(host.listenerCount('delta'), 1, 'connected RemoteNode attaches delta listener');

    // P0-4: M2 item.delta forwarded; reasoning / item.upsert / empty delta filtered out!
    const beforeDeltaSeq = (await reqRaw(`${base}/api/events`, { token: mobileToken })).body.latestSeq;
    host.emitDelta({ kind: 'item.delta', profileId: host.store.selected.id, threadId: tid, turnId: 't1', itemId: 'i1', itemType: 'agentMessage', method: 'item/agentMessage/delta', delta: 'M2可见正文' });
    host.emitDelta({ kind: 'item.delta', profileId: host.store.selected.id, threadId: tid, turnId: 't1', itemId: 'r1', itemType: 'reasoning', method: 'item/reasoning/textDelta', delta: 'SECRET_REASONING' });
    host.emitDelta({ kind: 'item.upsert', profileId: host.store.selected.id, threadId: tid, turnId: 't1', itemId: 'i1', delta: null });
    host.emitDelta({ kind: 'item.delta', profileId: host.store.selected.id, threadId: tid, turnId: 't1', itemId: 'i1', itemType: 'agentMessage', method: 'item/agentMessage/delta', delta: '' });

    await waitFor(() => gw.store.eventsSince({ afterSeq: beforeDeltaSeq, sessionId: tid }).length >= 1, 2000);
    await new Promise(r => setTimeout(r, 40));
    const gotDeltas = gw.store.eventsSince({ afterSeq: beforeDeltaSeq, sessionId: tid }).filter(e => e.kind === 'pc.delta');
    assert.equal(gotDeltas.length, 1);
    assert.equal(gotDeltas[0].payload.delta, 'M2可见正文');
    assert.equal(gotDeltas[0].payload.turnId, 't1');

    // P0-2: Remote steer on thread with sessionApprovals is blocked 403!
    host.runningTurns.set(tid, 'turn-live-1');
    host.sessionApprovals.add(tid);
    const steerBlocked = await reqRaw(`${base}/api/pc/sessions/${encodeURIComponent(tid)}/steer`, {
      method: 'POST',
      token: mobileToken,
      body: { prompt: 'steer on sessionApprovals' },
    });
    assert.equal(steerBlocked.status, 403);
    assert.equal(steerBlocked.body.code, 'REMOTE_APPROVAL_SESSION_SCOPE_FORBIDDEN');
    host.sessionApprovals.delete(tid);
    host.runningTurns.delete(tid);

    // P1-2: >1.2 MiB thread item stays below 1 MiB WS frame cap without dropping PC node!
    host.items.set(tid, [
      { id: 'u-huge', type: 'userMessage', role: 'user', text: 'dump huge' },
      { id: 'a-huge', type: 'agentMessage', role: 'assistant', text: 'X'.repeat(1_200_000) },
    ]);
    const hugeGet = await reqRaw(`${base}/api/pc/sessions/${encodeURIComponent(tid)}`, { token: mobileToken });
    assert.equal(hugeGet.status, 200);
    assert.equal(hugeGet.body.itemsTruncated, true);
    assert.equal(gw.isNodeOnline(), true, 'oversized thread must NEVER disconnect WebSocket');

    const hugeSnap = await reqRaw(`${base}/api/sessions/${encodeURIComponent(tid)}/copy-snapshot`, {
      method: 'POST',
      token: mobileToken,
      body: { direction: 'export_only' },
    });
    assert.equal(hugeSnap.status, 200);
    assert.equal(hugeSnap.body.snapshot.truncated, true);
    assert.equal(gw.isNodeOnline(), true);

    // P1-2: ws-lite sendJson on oversized frame returns false WITHOUT closing connection!
    assert.equal(gw.nodeSocket.sendJson({ giant: 'Q'.repeat(1_100_000) }), false);
    assert.equal(gw.isNodeOnline(), true);

    // P2-18: background.formatReply limit <= 0 & UTF-16 surrogate pair safety!
    const zeroReply = host.background.formatReply([{ type: 'agentMessage', text: 'hello' }], 0);
    assert.equal(zeroReply.text, '');
    assert.equal(zeroReply.truncated, true);
    const emojiStr = '🚀'.repeat(40); // 80 UTF-16 code units
    const emojiSlice = host.background.formatReply([{ type: 'agentMessage', text: emojiStr }], 15);
    assert.equal(emojiSlice.truncated, true);
    // Verify no lone surrogate at string boundary
    assert.equal(emojiSlice.text.isWellFormed?.() ?? true, true);

    // P1-1: Disconnecting detaches 'delta' listener immediately!
    await host.invoke('remoteNodeDisconnect', {});
    assert.equal(host.listenerCount('delta'), 0, 'disconnected RemoteNode must detach delta listener');
  } finally {
    await host?.close?.();
    await gw.close();
  }

  // --- P1-3, P1-7, P2-18 on LocalBridge: cross-chunk redaction, Accept q=0, body timeout, hard timeout ---
  assert.equal(acceptsEventStream('text/event-stream;q=0, application/json'), false);
  assert.equal(acceptsEventStream('application/json, text/event-stream;q=0.5'), true);

  const bridgeDir = await testDirectory(t);
  const bridgeSecret = 'sk-bridge-split-secret-XYZ987654';
  let bridgeMode = 'split-secret';
  const bridge = new LocalBridge(bridgeDir, {
    port: 0,
    idleTimeoutMs: 500,
    hardTimeoutMs: 260,
    bodyReadTimeoutMs: 180,
    keepaliveIntervalMs: 30,
    resolveUpstream: () => ({
      baseUrl: 'https://relay.hard.example/v1',
      apiKey: bridgeSecret,
      defaultModel: 'gpt-6.2-sol',
    }),
    fetchImpl: async (_url, init) => {
      const encoder = new TextEncoder();
      if (bridgeMode === 'split-secret') {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: `${'P'.repeat(160)} sk-bridge-split-` })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'secret-XYZ987654 end' })}\n\n`));
            c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } })}\n\n`));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      // Endless slow-drip upstream that resets idle timeout every 40ms -> MUST be cut by hardTimeoutMs=260ms!
      const stream = new ReadableStream({
        async start(c) {
          for (let i = 0; i < 40; i++) {
            if (init.signal?.aborted) { try { c.error(new Error('timeout')); } catch {} return; }
            await new Promise(r => setTimeout(r, 40));
            try { c.enqueue(encoder.encode(`: drip-${i}\n\n`)); } catch { return; }
          }
          try { c.close(); } catch {}
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  await bridge.init();
  try {
    const bv = await bridge.setEnabled({ enabled: true });
    const bPort = bv.port;
    const { rawToken } = await bridge.createToken({ name: 'HardBridge', dailyLimit: 20 });

    // P1-3: Cross-chunk secret NEVER leaks in LocalBridge SSE stream!
    bridgeMode = 'split-secret';
    const bSse = await reqRaw(`http://127.0.0.1:${bPort}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      headers: { host: `127.0.0.1:${bPort}`, accept: 'text/event-stream' },
      body: { prompt: 'split', stream: true },
    });
    assert.equal(bSse.status, 200);
    assert.equal(bSse.text.includes(bridgeSecret), false, 'LocalBridge SSE must never leak split secret');
    assert.equal(bSse.text.includes('sk-bridge-split-'), false);
    assert.match(bSse.text, /\[已隐藏密钥\]/);

    // P2-18: Accept: text/event-stream;q=0 returns JSON, not SSE!
    const qZeroRes = await reqRaw(`http://127.0.0.1:${bPort}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      headers: { host: `127.0.0.1:${bPort}`, accept: 'text/event-stream;q=0, application/json' },
      body: { prompt: 'json please' },
    });
    assert.equal(qZeroRes.status, 200);
    assert.match(String(qZeroRes.headers['content-type']), /application\/json/);
    assert.equal(qZeroRes.body.ok, true);

    // P1-7: Hard total timeout cap terminates endless slow-drip stream & releases concurrency slot!
    bridgeMode = 'drip';
    const dripRes = await reqRaw(`http://127.0.0.1:${bPort}/v1/readonly/chat`, {
      method: 'POST',
      token: rawToken,
      headers: { host: `127.0.0.1:${bPort}`, accept: 'text/event-stream' },
      body: { prompt: 'endless drip', stream: true },
    });
    assert.equal(dripRes.status, 200);
    assert.match(dripRes.text, /UPSTREAM_TIMEOUT/);
    assert.equal(bridge.inFlight, 0, 'inFlight concurrency slot must be released after hard timeout');

    // P1-7: Slow request body times out with 408 REQUEST_TIMEOUT!
    const slowBodyStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: bPort,
        path: '/v1/readonly/chat',
        method: 'POST',
        agent: false,
        headers: {
          host: `127.0.0.1:${bPort}`,
          authorization: `Bearer ${rawToken}`,
          'content-type': 'application/json',
          'content-length': '100',
        },
      }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', () => resolve(408));
      req.write('{"prompt":'); // stall without finishing body
    });
    assert.equal(slowBodyStatus, 408);
  } finally {
    await bridge.close();
  }
});
