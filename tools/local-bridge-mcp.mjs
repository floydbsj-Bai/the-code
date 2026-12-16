#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BRIDGE_URL = (process.env.THECODE_LOCAL_URL || 'http://127.0.0.1:47891').replace(/\/+$/, '');
const TOKEN = (process.env.THECODE_LOCAL_TOKEN || '').trim();
const AUTOSTART = process.env.THECODE_LOCAL_AUTOSTART !== '0';
const LAUNCHER_OVERRIDE = (process.env.THECODE_LOCAL_LAUNCHER || '').trim();
const MAX_RES_BYTES = 8 * 1024 * 1024;
const clampEnv = (name, min, max, fallback) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= min ? Math.min(max, n) : fallback; };
const TOTAL_TIMEOUT_MS = clampEnv('THECODE_LOCAL_TIMEOUT_MS', 500, 1_800_000, 315_000);
const BOOT_TIMEOUT_MS = clampEnv('THECODE_LOCAL_BOOT_TIMEOUT_MS', 200, 10_000, 10_000);
const PROGRESS_INTERVAL_MS = clampEnv('THECODE_LOCAL_PROGRESS_INTERVAL_MS', 0, 60_000, 1_000);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const inFlightReqs = new Map();
let lastToolsVersion = null, lastToolsVersionSeq = 0, requestSeqCounter = 0;
let currentBoot = null;

const reqKey = id => (typeof id === 'number' && Number.isFinite(id) ? `n:${id}` : typeof id === 'string' ? `s:${id}` : null);
const send = msg => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function isConnRefused(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.code === 'ECONNREFUSED') return true;
  if (err.cause && isConnRefused(err.cause)) return true;
  return Array.isArray(err.errors) && err.errors.some(isConnRefused);
}

function observeToolsVersion(headers, bodyVersion = null, reqSeq = ++requestSeqCounter) {
  const rawHdr = typeof headers?.get === 'function' ? headers.get('x-thecode-tools-version') : headers?.['x-thecode-tools-version'];
  const hdr = typeof rawHdr === 'string' ? rawHdr.trim() : '';
  const ver = hdr || (typeof bodyVersion === 'string' ? bodyVersion.trim() : '');
  if (!ver) return;
  const seq = Number.isSafeInteger(reqSeq) && reqSeq > 0 ? reqSeq : ++requestSeqCounter;
  if (seq < lastToolsVersionSeq) return;
  lastToolsVersionSeq = seq;
  if (lastToolsVersion !== null && lastToolsVersion !== ver) {
    lastToolsVersion = ver;
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  } else if (lastToolsVersion === null) {
    lastToolsVersion = ver;
  }
}

function createTracker() {
  let cancelResolve;
  const cancelPromise = new Promise(r => { cancelResolve = r; });
  const listeners = new Set();
  const tracker = {
    cancelled: false, cancelPromise,
    onCancel(fn) {
      if (tracker.cancelled) { try { fn(); } catch {} return () => {}; }
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    abort() {
      if (tracker.cancelled) return;
      tracker.cancelled = true; cancelResolve();
      for (const fn of [...listeners]) { try { fn(); } catch {} }
      listeners.clear();
    },
  };
  return tracker;
}

function abortAllInFlight() {
  for (const tracker of inFlightReqs.values()) { try { tracker.abort(); } catch {} }
  inFlightReqs.clear();
  if (currentBoot) { const b = currentBoot; currentBoot = null; b.aborted = true; try { b.ctrl.abort(); } catch {} }
}
process.on('SIGINT', () => { abortAllInFlight(); process.exit(0); });
process.on('SIGTERM', () => { abortAllInFlight(); process.exit(0); });

function parseLoopbackTarget(endpoint) {
  if (!TOKEN) throw new Error('未设置环境变量 THECODE_LOCAL_TOKEN。');
  let parsed;
  try { parsed = new URL(`${BRIDGE_URL}${endpoint}`); } catch { throw new Error('THECODE_LOCAL_URL 格式无效。'); }
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.pathname !== endpoint || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
    throw new Error('THECODE_LOCAL_URL 仅允许本机 HTTP 回环地址。');
  }
  return parsed;
}

function assertNoSymlinkChain(absPath) {
  const resolved = path.resolve(absPath);
  const root = path.parse(resolved).root;
  let cursor = root;
  for (const part of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error('启动描述符路径含符号链接，已拒绝拉起。');
  }
  return resolved;
}

function readValidatedLauncher(targetPort) {
  const launcherPath = LAUNCHER_OVERRIDE || path.join(SCRIPT_DIR, 'launcher.json');
  if (!path.isAbsolute(launcherPath)) throw new Error('启动描述符路径必须为绝对路径。');
  const safePath = assertNoSymlinkChain(launcherPath);
  const st = fs.lstatSync(safePath);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('启动描述符不是普通文件。');
  const spec = JSON.parse(fs.readFileSync(safePath, 'utf8'));
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || spec.schema !== 1 || !['electron-background', 'node-daemon'].includes(spec.mode)) {
    throw new Error('启动描述符格式或模式无效。');
  }
  if (typeof spec.execPath !== 'string' || !path.isAbsolute(spec.execPath)) throw new Error('可执行文件路径无效。');
  const execSafe = assertNoSymlinkChain(spec.execPath);
  if (!fs.statSync(execSafe).isFile()) throw new Error('可执行文件不存在。');
  const args = Array.isArray(spec.args) ? spec.args.map(String) : null;
  if (!args || args.some(a => a.includes('\0'))) throw new Error('启动参数无效。');
  const specPort = Number(spec.port);
  if (Number.isSafeInteger(specPort) && specPort > 0 && Number(targetPort) !== specPort) {
    throw new Error(`启动描述符端口（${specPort}）与目标端口（${targetPort}）不匹配。`);
  }
  const envFlags = {};
  if (spec.envFlags && typeof spec.envFlags === 'object' && !Array.isArray(spec.envFlags)) {
    for (const [k, v] of Object.entries(spec.envFlags)) {
      if (typeof k === 'string' && typeof v === 'string' && !/(?:key|token|secret|pass|auth|cookie|credential)/i.test(k)) envFlags[k] = v;
    }
  }
  return { execPath: execSafe, args, envFlags };
}

function probeHealthOnce(parsed, signal, timeoutMs = 800) {
  return new Promise(resolve => {
    const budget = Math.max(1, Math.min(800, Math.floor(timeoutMs)));
    if (signal?.aborted || budget <= 0) return resolve(false);
    let done = false, wallTimer = null;
    const finish = ok => { if (!done) { done = true; clearTimeout(wallTimer); signal?.removeEventListener('abort', onAbort); resolve(ok); } };
    const reqSeq = ++requestSeqCounter;
    const req = http.request({
      hostname: parsed.hostname, port: parsed.port || 80, path: '/v1/health', method: 'GET',
      headers: { authorization: `Bearer ${TOKEN}` }, timeout: budget,
    }, res => {
      observeToolsVersion(res.headers, null, reqSeq); res.resume();
      res.on('end', () => finish(res.statusCode >= 200 && res.statusCode < 300));
      res.on('error', () => finish(false));
    });
    const onAbort = () => { req.destroy(); finish(false); };
    wallTimer = setTimeout(onAbort, budget); wallTimer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', onAbort); req.on('error', () => finish(false)); req.end();
  });
}

function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    t.unref?.(); signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function ensureBridgeBooted(parsed, tracker) {
  if (!AUTOSTART) throw new Error('本地接口未运行且已禁用自动拉起。');
  if (tracker?.cancelled) throw Object.assign(new Error('cancelled'), { cancelled: true });
  let boot = currentBoot && !currentBoot.aborted && !currentBoot.ctrl.signal.aborted ? currentBoot : null;
  if (!boot) {
    const ctrl = new AbortController(), state = { ctrl, waiters: 0, aborted: false, promise: null };
    state.promise = (async () => {
      const spec = readValidatedLauncher(Number(parsed.port || 80));
      let spawnErr = null;
      const failSpawn = () => { if (spawnErr) throw new Error(`自动拉起本地接口进程失败：${spawnErr.message || spawnErr.code || 'spawn error'}`); };
      const child = spawn(spec.execPath, spec.args, { detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, ...spec.envFlags } });
      child.on('error', err => { spawnErr = err; }); child.unref();
      const deadline = Date.now() + BOOT_TIMEOUT_MS, delays = [100, 200, 400, 600, 800, 1000];
      for (let step = 0; !ctrl.signal.aborted; step++) {
        failSpawn();
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        if (await probeHealthOnce(parsed, ctrl.signal, Math.min(800, rem))) return true;
        failSpawn();
        const waitMs = Math.min(delays[Math.min(step, delays.length - 1)], Math.max(0, deadline - Date.now()));
        if (waitMs <= 0) break;
        await sleepAbortable(waitMs, ctrl.signal);
      }
      failSpawn();
      const finalRem = deadline - Date.now();
      if (!ctrl.signal.aborted && finalRem > 0 && await probeHealthOnce(parsed, ctrl.signal, Math.min(800, finalRem))) return true;
      throw new Error('自动拉起 The Code 本地接口超时，请检查服务是否可用。');
    })().finally(() => { if (currentBoot === state) currentBoot = null; });
    state.promise.catch(() => {});
    currentBoot = boot = state;
  }
  boot.waiters += 1;
  try {
    if (!tracker) return await boot.promise;
    const res = await Promise.race([boot.promise.then(v => ({ ok: true, v }), err => ({ ok: false, err })), tracker.cancelPromise.then(() => ({ cancelled: true }))]);
    if (res.cancelled || tracker.cancelled) throw Object.assign(new Error('cancelled'), { cancelled: true });
    if (!res.ok) throw res.err;
    return res.v;
  } finally {
    boot.waiters = Math.max(0, boot.waiters - 1);
    if (boot.waiters === 0) { boot.aborted = true; if (currentBoot === boot) currentBoot = null; try { boot.ctrl.abort(); } catch {} }
  }
}

function callBridgeOnce(parsed, method = 'POST', body = null, { expectSse = false, onProgress = null, tracker = null } = {}) {
  const payload = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    ...(expectSse ? { accept: 'text/event-stream, application/json' } : {}),
    ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
  };
  return new Promise((resolve, reject) => {
    if (tracker?.cancelled) return reject(Object.assign(new Error('cancelled'), { cancelled: true }));
    let settled = false;
    let offCancel = () => {};
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      offCancel();
      err ? reject(err) : resolve(val);
    };

    const reqSeq = ++requestSeqCounter;
    const req = http.request({ hostname: parsed.hostname, port: parsed.port || 80, path: parsed.pathname, method, headers, timeout: TOTAL_TIMEOUT_MS }, res => {
      observeToolsVersion(res.headers, null, reqSeq);
      const isSseRes = expectSse && res.statusCode >= 200 && res.statusCode < 300
        && String(res.headers['content-type'] || '').toLowerCase().includes('text/event-stream');

      if (isSseRes) {
        const decoder = new TextDecoder('utf-8');
        let total = 0, ended = false, lineBuf = '', eventName = '', dataLines = [], deltaText = '', malformedDelta = false, donePayload = null, sseError = null;
        const dispatchEvent = () => {
          if (!dataLines.length) { eventName = ''; return; }
          const raw = dataLines.join('\n').trim();
          const ev = eventName || 'message';
          eventName = ''; dataLines = [];
          if (!raw) return;
          let parsedEvt = null;
          try { parsedEvt = JSON.parse(raw); } catch {
            if (ev === 'error') sseError = { status: 502, error: { message: '本地接口返回了无效的错误事件。' } };
            else if (ev === 'delta') malformedDelta = true;
            return;
          }
          if (ev === 'delta') {
            if (typeof parsedEvt?.delta === 'string') { deltaText += parsedEvt.delta; onProgress?.(`已接收 ${deltaText.length} 字符`); }
            else malformedDelta = true;
          } else if (ev === 'progress' && typeof parsedEvt?.message === 'string') {
            onProgress?.(parsedEvt.message);
          } else if (ev === 'done' && parsedEvt && typeof parsedEvt === 'object' && !Array.isArray(parsedEvt)) {
            donePayload = parsedEvt;
          } else if (ev === 'error' && parsedEvt && typeof parsedEvt === 'object') {
            sseError = parsedEvt;
          }
        };
        const feedLine = rawLine => {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          if (line === '') return dispatchEvent();
          if (line.startsWith(':')) return onProgress?.('等待模型响应中…');
          if (line.startsWith('event:')) { eventName = line.slice(6).trim(); return; }
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        };
        const pumpText = chunkText => {
          lineBuf += chunkText;
          for (let nl; (nl = lineBuf.indexOf('\n')) >= 0;) { feedLine(lineBuf.slice(0, nl)); lineBuf = lineBuf.slice(nl + 1); }
        };
        res.on('data', c => {
          total += c.length;
          if (total > MAX_RES_BYTES) { req.destroy(new Error('本地接口响应过大。')); return; }
          pumpText(decoder.decode(c, { stream: true }));
        });
        res.on('aborted', () => finish(new Error('本地接口连接中途中断。')));
        res.on('error', err => finish(err));
        res.on('close', () => { if (!ended && !res.complete) finish(new Error('本地接口响应未完整结束。')); });
        res.on('end', () => {
          ended = true;
          if (!res.complete) return finish(new Error('本地接口响应未完整结束。'));
          const tail = decoder.decode();
          if (tail) pumpText(tail);
          if (lineBuf) feedLine(lineBuf);
          dispatchEvent();
          if (sseError) return finish(new Error(sseError?.error?.message || `本地接口返回 HTTP ${sseError?.status || 502}`));
          if (!donePayload) return finish(new Error('本地接口流式响应未完整结束。'));
          const hasAuthoritativeText = typeof donePayload.text === 'string';
          if (!hasAuthoritativeText && malformedDelta) return finish(new Error('本地接口流式增量事件解析失败，结果可能缺失。'));
          observeToolsVersion(res.headers, donePayload.toolsVersion, reqSeq);
          return finish(null, { ...donePayload, text: hasAuthoritativeText ? donePayload.text : deltaText });
        });
        return;
      }

      const chunks = [];
      let total = 0, ended = false;
      res.on('data', c => {
        total += c.length;
        if (total > MAX_RES_BYTES) { req.destroy(new Error('本地接口响应过大。')); return; }
        chunks.push(c);
      });
      res.on('aborted', () => finish(new Error('本地接口连接中途中断。')));
      res.on('error', err => finish(err));
      res.on('close', () => { if (!ended && !res.complete) finish(new Error('本地接口响应未完整结束。')); });
      res.on('end', () => {
        ended = true;
        if (!res.complete) return finish(new Error('本地接口响应未完整结束。'));
        let data;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8').trim()); } catch {
          return finish(new Error(res.statusCode >= 200 && res.statusCode < 300 ? '本地接口返回了无效的 JSON 响应。' : `本地接口返回 HTTP ${res.statusCode}`));
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return finish(new Error('本地接口返回了无效的 JSON 对象。'));
        observeToolsVersion(res.headers, data.toolsVersion, reqSeq);
        if (res.statusCode >= 200 && res.statusCode < 300 && data.ok !== false) return finish(null, data);
        finish(Object.assign(new Error(data?.error?.message || `本地接口返回 HTTP ${data?.status || res.statusCode}`), {
          rpcCode: data?.error?.rpcCode, errorCode: data?.error?.code,
        }));
      });
    });

    offCancel = tracker ? tracker.onCancel(() => {
      const err = Object.assign(new Error('cancelled'), { cancelled: true });
      req.destroy(err);
      finish(err);
    }) : () => {};

    const totalTimer = setTimeout(() => req.destroy(new Error('本地接口请求总超时。')), TOTAL_TIMEOUT_MS);
    totalTimer.unref?.();
    req.on('timeout', () => req.destroy(new Error('本地接口请求超时。')));
    req.on('error', err => finish(err));
    if (payload) req.write(payload);
    req.end();
  });
}

async function callBridge(endpoint, method = 'POST', body = null, opts = {}) {
  const parsed = parseLoopbackTarget(endpoint);
  try {
    return await callBridgeOnce(parsed, method, body, opts);
  } catch (err) {
    if (opts.tracker?.cancelled || err?.cancelled || !isConnRefused(err) || !AUTOSTART) throw err;
    await ensureBridgeBooted(parsed, opts.tracker);
    return callBridgeOnce(parsed, method, body, opts);
  }
}

async function handleMessage({ id, method, params } = {}) {
  const safeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  if (method === 'notifications/initialized') return;
  if (method === 'notifications/cancelled') {
    const key = reqKey(safeParams.requestId);
    const tracker = key !== null ? inFlightReqs.get(key) : null;
    if (tracker) { inFlightReqs.delete(key); tracker.abort(); }
    return;
  }
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: safeParams.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'thecode-local-bridge', version: '0.4.0' },
    });
  }
  if (method === 'ping') return reply(id, {});

  const key = reqKey(id);
  const tracker = createTracker();
  if (key !== null) inFlightReqs.set(key, tracker);
  try {
    if (method === 'tools/list') {
      const data = await callBridge('/v1/mcp/tools', 'GET', null, { tracker });
      if (!tracker.cancelled && id !== undefined) reply(id, { tools: Array.isArray(data.tools) ? data.tools : [] });
      return;
    }
    if (method === 'tools/call') {
      const args = safeParams.arguments && typeof safeParams.arguments === 'object' && !Array.isArray(safeParams.arguments) ? safeParams.arguments : {};
      const name = typeof safeParams.name === 'string' ? safeParams.name : '';
      const progressToken = safeParams._meta?.progressToken;
      const hasProgress = (typeof progressToken === 'number' && Number.isFinite(progressToken)) || (typeof progressToken === 'string' && progressToken.length > 0);
      let progressCount = 0, lastSentAt = 0;
      const onProgress = hasProgress ? message => {
        if (tracker.cancelled) return;
        const now = Date.now();
        if (lastSentAt > 0 && now - lastSentAt < PROGRESS_INTERVAL_MS) return;
        lastSentAt = now;
        send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ++progressCount, ...(message ? { message } : {}) } });
      } : null;
      try {
        const data = await callBridge('/v1/mcp/call', 'POST', { name, arguments: args, meta: hasProgress ? { progressToken } : { keepalive: true } }, { expectSse: hasProgress, onProgress, tracker });
        if (tracker.cancelled || id === undefined) return;
        const text = typeof data.text === 'string' ? data.text : JSON.stringify(data, null, 2);
        return reply(id, { content: [{ type: 'text', text }], isError: false });
      } catch (err) {
        if (tracker.cancelled || err?.cancelled || id === undefined) return;
        if (err?.rpcCode === -32602) return fail(id, -32602, err.message);
        return reply(id, { content: [{ type: 'text', text: err?.message || '内部错误' }], isError: true });
      }
    }
    if (id !== undefined) fail(id, -32601, `不支持的方法：${method}`);
  } catch (err) {
    if (!tracker.cancelled && !err?.cancelled && id !== undefined) fail(id, -32603, err?.message || '内部错误');
  } finally {
    if (key !== null && inFlightReqs.get(key) === tracker) inFlightReqs.delete(key);
  }
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const s = line.trim();
  if (!s) return;
  let parsed;
  try { parsed = JSON.parse(s); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } }); return; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效请求' } }); return; }
  handleMessage(parsed).catch(err => send({ jsonrpc: '2.0', id: parsed.id ?? null, error: { code: -32603, message: err?.message || '内部错误' } }));
});
