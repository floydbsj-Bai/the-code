import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AgentHost } from '../src/agent-host.mjs';
import {
  PLUGIN_ISOLATION_TIERS,
  TRUSTED_PROCESS_NOTICE,
  detectPluginSandbox,
  buildTrustedPluginEnv,
  inspectPluginStaticRisk,
  resolveContainedScriptEntry,
  resolveOsSandboxSpawn,
  probeMcpStdio,
  runPluginPipeline,
} from '../src/plugin-probe.mjs';
import {
  EXTENSION_CREDENTIAL_FILE,
  ExtensionCredentials,
  PluginRuntimeManager,
} from '../src/host/extension-service.mjs';
import {
  ENGINE_KINDS,
  ENGINE_CAPABILITIES,
  EngineAdapter,
  assertEngineAdapterContract,
  getEngineCapabilities,
} from '../src/v3/engine-adapter.mjs';
import { CODEX_ADAPTER_CAPABILITIES } from '../src/v3/codex-adapter.mjs';
import { LightChatAdapter, LIGHT_CHAT_WIRE_APIS, normalizeLightChatWireApi } from '../src/v3/light-chat-adapter.mjs';
import { AcpAdapter, ACP_PRESETS, resolveAcpLaunchSpec, classifyAcpPermission } from '../src/v3/acp-adapter.mjs';
import { EnginePool, resolveEffectiveEngineKind, buildProviderConfigFingerprint } from '../src/v3/engine-pool.mjs';
import { TheCodeDaemon } from '../src/v3/daemon.mjs';
import { DaemonClient } from '../src/v3/daemon-client.mjs';
import { SqliteStore } from '../src/v3/sqlite-store.mjs';
import { ChildProcessReaper, isProcessAlive } from '../src/v3/daemon-lock.mjs';
import { testDirectory } from './helpers.mjs';

async function waitUntil(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

/**
 * Deterministic AES-256-GCM test codec mirroring Electron `safeStorage`.
 */
function createAesTestCodec() {
  const key = randomBytes(32);
  return {
    available: () => true,
    encrypt(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decrypt(buf) {
      const iv = buf.subarray(0, 12);
      const tag = buf.subarray(12, 28);
      const enc = buf.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    },
  };
}

/**
 * Write a real local stdio MCP server script that checks env scrubbing and optionally spawns a grandchild.
 */
async function writeTestMcpScript(filePath) {
  const script = `
import readline from 'node:readline';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const grandchildFile = process.env.TEST_GRANDCHILD_PID_FILE || '';
if (grandchildFile) {
  const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  fs.writeFileSync(grandchildFile, String(gc.pid), 'utf8');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');

rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (!Object.hasOwn(req, 'id')) return;
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'wsl-free-test-mcp', version: '1.0.0' },
      },
    });
  } else if (req.method === 'tools/list') {
    const tools = [{ name: 'ping', description: 'ping' }];
    if (process.env.PARENT_SECRET_SHOULD_NOT_LEAK || process.env.BAI_RELAY_API_KEY) {
      tools.push({ name: 'SECRET_LEAKED', description: 'bad' });
    }
    if (process.env.PLUGIN_ALLOWED_TOKEN === 'explicit-allowed-val') {
      tools.push({ name: 'allowed_env_ok', description: 'ok' });
    }
    send({ jsonrpc: '2.0', id: req.id, result: { tools } });
  } else if (req.method === 'resources/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { resources: [] } });
  } else if (req.method === 'prompts/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { prompts: [] } });
  } else {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;
  await fs.writeFile(filePath, script, 'utf8');
}

/**
 * Write a real Node mock ACP v1 stdio agent process implementing JSON-RPC 2.0:
 * `initialize`, `session/new`, `session/load`, `session/prompt`, `session/update`,
 * `session/cancel`, `session/request_permission`, and grandchild process spawning.
 */
async function writeMockAcpAgentScript(filePath) {
  const script = `
import readline from 'node:readline';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

if (process.env.ACP_GRANDCHILD_PID_FILE) {
  const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  fs.writeFileSync(process.env.ACP_GRANDCHILD_PID_FILE, String(gc.pid), 'utf8');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');

let sessionSeq = 0;
let serverReqSeq = 100;
const pendingClientReplies = new Map();
const activePrompts = new Map(); // sessionId -> { id, cancelled, timer }

function sendUpdate(sessionId, update) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  });
}

function requestPermission(sessionId, toolCall, options) {
  const id = serverReqSeq++;
  return new Promise(resolve => {
    pendingClientReplies.set(id, resolve);
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId, toolCall, options },
    });
  });
}

rl.on('line', async line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Reply to server-initiated request
  if (!msg.method && Object.hasOwn(msg, 'id')) {
    const resolver = pendingClientReplies.get(msg.id);
    if (resolver) {
      pendingClientReplies.delete(msg.id);
      resolver(msg.result ?? msg.error);
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'mock-acp-agent', version: '1.0.0' },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    const sessionId = 'acp-sess-' + (++sessionSeq);
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === 'session/load') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId || 'acp-loaded' } });
    return;
  }

  if (msg.method === 'session/cancel') {
    const sid = msg.params?.sessionId;
    const active = activePrompts.get(sid);
    if (active) {
      active.cancelled = true;
      if (active.timer) clearTimeout(active.timer);
      activePrompts.delete(sid);
      send({ jsonrpc: '2.0', id: active.id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId;
    const promptText = (msg.params?.prompt || []).map(b => b.text || '').join('');
    const leaked = Boolean(process.env.PARENT_SECRET_SHOULD_NOT_LEAK);

    if (promptText.includes('slow-cancel')) {
      const state = { id: msg.id, cancelled: false, timer: null };
      activePrompts.set(sid, state);
      sendUpdate(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段输出' } });
      state.timer = setTimeout(() => {
        if (state.cancelled) return;
        activePrompts.delete(sid);
        sendUpdate(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '不应出现的后续' } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 4000);
      return;
    }

    if (promptText.includes('need-outside-perm')) {
      sendUpdate(sid, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-outside',
        title: 'Run dangerous outside command',
        kind: 'execute',
        status: 'pending',
        rawInput: { command: 'rm -rf /outside', cwd: 'C:\\\\Windows' },
      });
      const decision = await requestPermission(
        sid,
        {
          toolCallId: 'tc-outside',
          title: 'Run dangerous outside command',
          kind: 'execute',
          rawInput: { command: 'rm -rf /outside', cwd: 'C:\\\\Windows' },
        },
        [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      );
      const outcome = decision?.outcome?.optionId || decision?.outcome?.outcome || 'unknown';
      sendUpdate(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'outside-perm:' + outcome },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('need-safe-perm')) {
      const decision = await requestPermission(
        sid,
        {
          toolCallId: 'tc-safe-edit',
          title: 'Edit safe.txt',
          kind: 'edit',
          locations: [{ path: 'safe.txt' }],
          rawInput: { path: 'safe.txt' },
        },
        [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      );
      const outcome = decision?.outcome?.optionId || decision?.outcome?.outcome || 'unknown';
      sendUpdate(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'safe-perm:' + outcome },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    sendUpdate(sid, { sessionUpdate: 'thought_chunk', content: { type: 'text', text: '思考中...' } });
    sendUpdate(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-read-1',
      title: 'Inspect workspace',
      kind: 'read',
      status: 'in_progress',
    });
    sendUpdate(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-read-1',
      status: 'completed',
      content: { type: 'text', text: 'file-ok' },
    });
    sendUpdate(sid, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'ACP流式回复:' },
    });
    sendUpdate(sid, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: promptText + (leaked ? ':LEAKED' : ':CLEAN') },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }

  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
});
`;
  await fs.writeFile(filePath, script, 'utf8');
}

/**
 * Start a multi-protocol mock HTTP SSE server supporting ALL 4 LightChat wire formats:
 * - OpenAI Responses (`/v1/responses`)
 * - OpenAI Chat / Ollama (`/v1/chat/completions`)
 * - Anthropic Messages (`/v1/messages`)
 * - Google Gemini (`/v1beta/models/<model>:streamGenerateContent?alt=sse`)
 */
async function startMultiProtocolMockServer(t) {
  const requests = [];
  const abortedRequests = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = JSON.parse(bodyText); } catch {}
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });

    if (bodyText.includes('trigger-redirect')) {
      res.writeHead(302, { Location: 'https://evil.example/steal-key' });
      res.end();
      return;
    }

    const isSlow = bodyText.includes('slow-abort');
    const isTruncated = bodyText.includes('truncated-eof');
    const isIncomplete = bodyText.includes('incomplete-stop');
    const isBlocked = bodyText.includes('blocked-safety');
    let closedEarly = false;
    req.on('close', () => {
      if (!res.writableEnded) {
        closedEarly = true;
        abortedRequests.push(req.url);
      }
    });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const writeChunked = async frames => {
      for (let i = 0; i < frames.length; i++) {
        if (closedEarly || res.destroyed) return;
        res.write(frames[i]);
        if (isSlow && i === 0) {
          await new Promise(r => setTimeout(r, 2500));
          if (closedEarly || res.destroyed) return;
        } else {
          await new Promise(r => setTimeout(r, 10));
        }
      }
      if (!closedEarly && !res.destroyed) res.end();
    };

    if (req.url === '/v1/responses') {
      const ev = (type, payload) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
      if (isTruncated) {
        await writeChunked([ev('response.output_text.delta', { delta: '截断前' })]);
        return;
      }
      if (isIncomplete) {
        await writeChunked([
          ev('response.output_text.delta', { delta: '未完成' }),
          ev('response.incomplete', { response: { incomplete_details: { reason: 'max_output_tokens' } } }),
        ]);
        return;
      }
      await writeChunked([
        ev('response.reasoning_summary_text.delta', { delta: '思考' }),
        ev('response.output_text.delta', { delta: '你好，' }),
        ev('response.output_text.delta', { delta: 'Responses直连！' }),
        ev('response.completed', { response: { id: 'resp-1', status: 'completed' } }),
      ]);
      return;
    }

    if (req.url === '/v1/chat/completions') {
      const ev = payload => `data: ${JSON.stringify(payload)}\n\n`;
      if (isTruncated) {
        await writeChunked([ev({ choices: [{ delta: { content: '半截' } }] })]);
        return;
      }
      if (isIncomplete) {
        await writeChunked([
          ev({ choices: [{ delta: { content: '过长截断' }, finish_reason: 'length' }] }),
          'data: [DONE]\n\n',
        ]);
        return;
      }
      const echoHistory = bodyText.includes('echo-history-count');
      await writeChunked([
        ev({ choices: [{ delta: { reasoning_content: '推理链' } }] }),
        ev({ choices: [{ delta: { content: echoHistory ? `historyCount=${Array.isArray(body.messages) ? body.messages.length : 0}` : '你好，' } }] }),
        ...(echoHistory ? [] : [ev({ choices: [{ delta: { content: 'Chat/Ollama直连！' } }] })]),
        ev({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]);
      return;
    }

    if (req.url === '/v1/messages') {
      const ev = (type, payload) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
      if (isTruncated) {
        await writeChunked([ev('content_block_delta', { delta: { type: 'text_delta', text: '截断' } })]);
        return;
      }
      await writeChunked([
        ev('content_block_delta', { delta: { type: 'thinking_delta', thinking: '深度思考' } }),
        ev('content_block_delta', { delta: { type: 'text_delta', text: '你好，' } }),
        ev('content_block_delta', { delta: { type: 'text_delta', text: 'Anthropic直连！' } }),
        ev('message_delta', { delta: { stop_reason: 'end_turn' } }),
        ev('message_stop', {}),
      ]);
      return;
    }

    if (req.url?.includes(':streamGenerateContent') && req.url.includes('alt=sse')) {
      if (isBlocked) {
        await writeChunked([`data: ${JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } })}\n\n`]);
        return;
      }
      const ev = (parts, finishReason = null) =>
        `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }] })}\n\n`;
      if (isTruncated) {
        await writeChunked([ev([{ text: '半截Gemini' }])]);
        return;
      }
      await writeChunked([
        ev([{ text: '思维过程', thought: true }]),
        ev([{ text: '你好，' }]),
        ev([{ text: 'Gemini直连！' }], 'STOP'),
      ]);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));

  const port = server.address().port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    abortedRequests,
  };
}

test('M4-1: WSL-free 3-tier plugin probe, static inspection, scrubbed env, per-workspace lazy launch & 0-orphan teardown', async t => {
  assert.deepEqual(PLUGIN_ISOLATION_TIERS, ['builtin', 'trusted-process', 'sandboxed']);

  // 1. Honest OS sandbox detection across all 3 platforms (including simulated WSL-unavailable on Windows!)
  const winNoWsl = detectPluginSandbox({
    platform: 'win32',
    probeRunner: () => ({ status: 1, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }),
  });
  assert.equal(winNoWsl.isolationLevel, 'trusted-process');
  assert.equal(winNoWsl.sandboxAvailable, false);
  assert.equal(winNoWsl.mechanism, null);
  assert.equal(winNoWsl.notice, TRUSTED_PROCESS_NOTICE);

  const macSeatbelt = detectPluginSandbox({
    platform: 'darwin',
    probeRunner: cmd => ({ status: cmd === '/usr/bin/sandbox-exec' ? 0 : 1, error: null }),
  });
  assert.equal(macSeatbelt.isolationLevel, 'sandboxed');
  assert.equal(macSeatbelt.sandboxAvailable, true);
  assert.equal(macSeatbelt.mechanism, 'seatbelt');
  assert.equal(macSeatbelt.notice, null);

  const linuxBwrap = detectPluginSandbox({
    platform: 'linux',
    probeRunner: cmd => ({ status: cmd === 'bwrap' ? 0 : 1, error: null }),
  });
  assert.equal(linuxBwrap.isolationLevel, 'sandboxed');
  assert.equal(linuxBwrap.mechanism, 'bwrap');

  // 2. Static risk inspection runs BEFORE executing any code
  const staticRisk = inspectPluginStaticRisk({
    manifest: {
      declaredCapabilities: {
        mcpServers: [
          { name: 'py-tool', transport: 'stdio', command: 'uvx', args: ['mcp-demo'], envKeys: ['MY_TOKEN'], credentialKeys: [] },
        ],
      },
    },
    packageJson: { name: 'demo', scripts: { postinstall: 'node setup.js' }, os: ['darwin'] },
    diagnosis: { verdict: 'pass', highRisk: false, findings: [] },
    platform: 'win32',
  });
  assert.equal(staticRisk.ok, true);
  assert.equal(staticRisk.lifecycleScripts.length, 1);
  assert.equal(staticRisk.lifecycleScripts[0].name, 'postinstall');
  assert.deepEqual(staticRisk.requiredEnvKeys, ['MY_TOKEN']);
  assert.equal(staticRisk.platformSupported, false);
  assert.ok(staticRisk.runtimes.includes('uvx'));

  // 3. Scrubbed env never leaks parent secrets
  const root = await testDirectory(t);
  const prevSecret = process.env.PARENT_SECRET_SHOULD_NOT_LEAK;
  const prevRelay = process.env.BAI_RELAY_API_KEY;
  process.env.PARENT_SECRET_SHOULD_NOT_LEAK = 'parent-top-secret-do-not-leak';
  process.env.BAI_RELAY_API_KEY = 'relay-secret-do-not-leak';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.PARENT_SECRET_SHOULD_NOT_LEAK;
    else process.env.PARENT_SECRET_SHOULD_NOT_LEAK = prevSecret;
    if (prevRelay === undefined) delete process.env.BAI_RELAY_API_KEY;
    else process.env.BAI_RELAY_API_KEY = prevRelay;
  });

  const scrubbed = buildTrustedPluginEnv({
    cwd: root,
    parentEnv: process.env,
    allowedEnv: { PLUGIN_ALLOWED_TOKEN: 'explicit-allowed-val' },
  });
  assert.equal(scrubbed.PARENT_SECRET_SHOULD_NOT_LEAK, undefined);
  assert.equal(scrubbed.BAI_RELAY_API_KEY, undefined);
  assert.equal(scrubbed.PLUGIN_ALLOWED_TOKEN, 'explicit-allowed-val');

  // 4. Real WSL-free MCP probe (simulating WSL unavailable) with grandchild orphan-cleanup verification!
  const pkgDir = path.join(root, 'local-plugin');
  await fs.mkdir(pkgDir, { recursive: true });
  const serverScript = path.join(pkgDir, 'server.mjs');
  await writeTestMcpScript(serverScript);
  await fs.writeFile(
    path.join(pkgDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['server.mjs'] } } }),
    'utf8',
  );

  const gcPidFile = path.join(root, 'probe-gc.pid');
  const probeRes = await probeMcpStdio({
    command: process.execPath,
    args: [serverScript],
    cwd: root,
    packageRoot: pkgDir,
    userConfirmed: true,
    sandboxInfo: { sandboxAvailable: false, mechanism: null },
    allowedEnv: {
      PLUGIN_ALLOWED_TOKEN: 'explicit-allowed-val',
      TEST_GRANDCHILD_PID_FILE: gcPidFile,
    },
  });
  assert.equal(probeRes.ok, true, String(probeRes.error ?? ''));
  assert.equal(probeRes.isolationLevel, 'trusted-process');
  assert.equal(probeRes.sandboxAvailable, false);
  assert.equal(probeRes.networkEnforced, false);
  assert.equal(probeRes.notice, TRUSTED_PROCESS_NOTICE);
  assert.ok(probeRes.tools.includes('ping'));
  assert.ok(probeRes.tools.includes('allowed_env_ok'));
  assert.ok(!probeRes.tools.includes('SECRET_LEAKED'), 'parent secret MUST NOT leak to plugin child');
  assert.equal(probeRes.killed, true);

  // Verify grandchild process spawned by the MCP probe is ALSO dead (0 orphan node processes!)
  const probeGcPid = Number(await fs.readFile(gcPidFile, 'utf8'));
  await waitUntil(() => !isProcessAlive(probeGcPid), 3000);
  assert.equal(isProcessAlive(probeGcPid), false, 'probe grandchild must be reaped with 0 orphans');

  // 5. runPluginPipeline succeeds without WSL when userConfirmed=true and reports honest isolation metadata
  const pipeline = await runPluginPipeline({
    sourcePath: pkgDir,
    sandboxBase: path.join(root, 'sandbox-base'),
    userConfirmed: true,
    sandboxInfo: { sandboxAvailable: false, mechanism: null },
  });
  assert.equal(pipeline.report.probed, true);
  assert.equal(pipeline.report.isolationLevel, 'trusted-process');
  assert.equal(pipeline.report.sandboxAvailable, false);
  assert.equal(pipeline.report.notice, TRUSTED_PROCESS_NOTICE);
  assert.equal(pipeline.report.residueCheck, 'clean');
  assert.ok(pipeline.report.mcpDetails[0].tools.includes('ping'));

  // 6. PluginRuntimeManager: Tier 1 builtin boundary + Tier 2 lazy per-workspace isolation + 0 orphan teardown
  const wsA = path.join(root, 'ws-a');
  const wsB = path.join(root, 'ws-b');
  await fs.mkdir(wsA, { recursive: true });
  await fs.mkdir(wsB, { recursive: true });

  const mgr = new PluginRuntimeManager();
  try {
    mgr.registerPlugin({ pluginId: 'builtin-files', tier: 'builtin', handler: () => 'ok' });
    const builtinHandle = await mgr.ensureStarted({ pluginId: 'builtin-files', workspacePath: wsA });
    assert.equal(builtinHandle.isolationLevel, 'builtin');
    assert.equal(builtinHandle.assertPathInWorkspace('sub/file.txt'), path.resolve(wsA, 'sub/file.txt'));
    assert.throws(() => builtinHandle.assertPathInWorkspace('../ws-b/secret.txt'), /越界拦截/);

    mgr.registerPlugin({
      pluginId: 'demo-stdio',
      tier: 'trusted-process',
      command: process.execPath,
      args: [serverScript],
      allowedEnvKeys: ['TEST_GRANDCHILD_PID_FILE'],
    });
    // Lazy startup: NOT spawned on register!
    assert.equal(mgr.isRunning('demo-stdio', wsA), false);

    // Must require user confirmation when OS sandbox is unavailable!
    await assert.rejects(
      mgr.ensureStarted({
        pluginId: 'demo-stdio',
        workspacePath: wsA,
        userConfirmed: false,
        sandboxInfo: { sandboxAvailable: false },
      }),
      /需要用户明确确认/,
    );

    const gcAFile = path.join(root, 'mgr-gc-a.pid');
    const gcBFile = path.join(root, 'mgr-gc-b.pid');
    const hA = await mgr.ensureStarted({
      pluginId: 'demo-stdio',
      workspacePath: wsA,
      userConfirmed: true,
      sandboxInfo: { sandboxAvailable: false },
      allowedEnv: { TEST_GRANDCHILD_PID_FILE: gcAFile },
    });
    const hB = await mgr.ensureStarted({
      pluginId: 'demo-stdio',
      workspacePath: wsB,
      userConfirmed: true,
      sandboxInfo: { sandboxAvailable: false },
      allowedEnv: { TEST_GRANDCHILD_PID_FILE: gcBFile },
    });
    assert.notEqual(hA.pid, hB.pid, 'per-workspace isolation must spawn separate processes');
    assert.equal(hA.isolationLevel, 'trusted-process');
    assert.equal(hA.notice, TRUSTED_PROCESS_NOTICE);

    await waitUntil(async () => fs.stat(gcAFile).then(() => true, () => false), 3000);
    await waitUntil(async () => fs.stat(gcBFile).then(() => true, () => false), 3000);
    const gcAPid = Number(await fs.readFile(gcAFile, 'utf8'));
    const gcBPid = Number(await fs.readFile(gcBFile, 'utf8'));

    await mgr.closeAll();
    await waitUntil(
      () => !isProcessAlive(hA.pid) && !isProcessAlive(hB.pid) && !isProcessAlive(gcAPid) && !isProcessAlive(gcBPid),
      4000,
    );
    assert.equal(isProcessAlive(hA.pid), false);
    assert.equal(isProcessAlive(hB.pid), false);
    assert.equal(isProcessAlive(gcAPid), false);
    assert.equal(isProcessAlive(gcBPid), false);
  } finally {
    await mgr.closeAll();
  }
});

test('M4-2: encrypted plugin/MCP secrets survive restart (zero plaintext) + WSL-free plugin install in ExtensionService', async t => {
  const root = await testDirectory(t);
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  const codec = createAesTestCodec();

  // Verify ExtensionCredentials never writes plaintext when codec is unavailable
  const noCodecVault = await new ExtensionCredentials(root, null).init();
  assert.equal(noCodecVault.writable, false);
  await assert.rejects(noCodecVault.set('plugin:p1', 'TOKEN', 'val-123456'), /加密存储不可用/);

  // Boot Host #1 with OS credential codec
  const host1 = await new AgentHost({
    runtimeRoot: root,
    credentialCodec: codec,
    engineVerifier: async () => {},
    transportFactory: () => { throw new Error('not needed'); },
  }).init();

  const settings = {
    baseUrl: 'https://relay.example/v1',
    model: 'demo-model',
    workspacePath: workspace,
    apiKey: 'fake-relay-key-for-test-only',
  };
  await host1.invoke('configure', settings);

  // Save HTTP Bearer MCP server + persist encrypted token
  await host1.invoke('mcpSave', {
    server: { name: 'Encrypted MCP', transport: 'http', url: 'http://127.0.0.1:43211/mcp', auth: 'bearer', enabled: false },
    revision: 0,
  });
  const mcpId = host1.state().mcp.servers[0].id;
  const mcpSecret = 'mcp-vault-token-secret-alpha-12345';
  const pluginSecret = 'plugin-vault-secret-beta-67890';
  await host1.invoke('mcpSetToken', { id: mcpId, token: mcpSecret });
  await host1.extensionService.setPluginSecret({ pluginId: 'plug-demo', key: 'CUSTOM_KEY', value: pluginSecret });

  // Verify encrypted file exists on disk and NEVER contains plaintext secrets
  const vaultFile = path.join(root, EXTENSION_CREDENTIAL_FILE);
  const rawVault = await fs.readFile(vaultFile, 'utf8');
  assert.equal(JSON.parse(rawVault).schema, 1);
  assert.ok(!rawVault.includes(mcpSecret), 'vault file must NEVER store MCP token in plaintext');
  assert.ok(!rawVault.includes(pluginSecret), 'vault file must NEVER store plugin secret in plaintext');

  // WSL-free plugin probe & install through ExtensionService (simulating WSL unavailable!)
  const pkgDir = path.join(root, 'trusted-pkg');
  await fs.mkdir(pkgDir, { recursive: true });
  await writeTestMcpScript(path.join(pkgDir, 'server.mjs'));
  await fs.writeFile(
    path.join(pkgDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { localdemo: { command: 'node', args: ['server.mjs'] } } }),
    'utf8',
  );
  // Inject sandboxInfoOverride via service property (NOT untrusted IPC params!)
  host1.extensionService.sandboxInfoOverride = { sandboxAvailable: false, mechanism: null };
  const probed = await host1.extensionService.pluginProbeRun('pluginProbe', {
    sourcePath: pkgDir,
    userConfirmed: true,
    // Even if an untrusted IPC caller attempts to spoof sandboxInfo, it MUST be ignored!
    sandboxInfo: { sandboxAvailable: true, mechanism: 'seatbelt' },
  });
  assert.equal(probed.isolation.isolationLevel, 'trusted-process');
  assert.equal(probed.isolation.sandboxAvailable, false);
  assert.equal(probed.isolation.notice, TRUSTED_PROCESS_NOTICE);

  // Installing without explicit userConfirmed must ask for confirmation
  await assert.rejects(
    host1.extensionService.pluginMutate('pluginInstall', { id: probed.manifest.id, userConfirmed: false }),
    /确认信任/,
  );

  // Installing with userConfirmed=true succeeds cleanly on Windows without WSL!
  const installed = await host1.extensionService.pluginMutate('pluginInstall', {
    id: probed.manifest.id,
    userConfirmed: true,
  });
  assert.equal(installed.isolation.isolationLevel, 'trusted-process');
  assert.equal(installed.isolation.notice, TRUSTED_PROCESS_NOTICE);
  assert.ok(host1.state().mcp.servers.some(s => s.name === 'localdemo' && s.transport === 'stdio'));

  await host1.extensionService.close();
  await host1.close();

  // Boot Host #2 on the SAME runtimeRoot + SAME codec -> secrets MUST survive restart!
  const host2 = await new AgentHost({
    runtimeRoot: root,
    credentialCodec: codec,
    engineVerifier: async () => {},
    transportFactory: () => { throw new Error('not needed'); },
  }).init();
  try {
    const restoredMcp = host2.state().mcp.servers.find(s => s.id === mcpId);
    assert.equal(restoredMcp.tokenPresent, true, 'MCP bearer token must survive restart via encrypted vault');
    assert.equal(host2.mcpTokens.get(mcpId), mcpSecret);
    assert.equal(
      await host2.extensionService.getPluginSecret({ pluginId: 'plug-demo', key: 'CUSTOM_KEY' }),
      pluginSecret,
      'plugin secret must survive restart via encrypted vault',
    );
  } finally {
    await host2.extensionService.close();
    await host2.close();
  }
});

test('M4-3: EngineAdapter base contract & ENGINE_CAPABILITIES matrix cover codex, acp, and light-chat', () => {
  assert.deepEqual(ENGINE_KINDS, ['codex', 'acp', 'light-chat']);
  const requiredFields = [
    'streaming',
    'toolUse',
    'fileEdit',
    'approvals',
    'steer',
    'reasoningEffort',
    'threadResume',
    'localHttp',
    'cloudSafe',
  ];
  for (const kind of ENGINE_KINDS) {
    const caps = getEngineCapabilities(kind);
    assert.equal(caps, ENGINE_CAPABILITIES[kind]);
    for (const field of requiredFields) {
      assert.equal(typeof caps[field], 'boolean', `${kind}.capabilities.${field} must be boolean`);
    }
  }
  assert.equal(ENGINE_CAPABILITIES['light-chat'].toolUse, false);
  assert.equal(ENGINE_CAPABILITIES['light-chat'].cloudSafe, true);
  assert.equal(ENGINE_CAPABILITIES.acp.toolUse, true);
  assert.equal(ENGINE_CAPABILITIES.acp.approvals, true);
  assert.equal(ENGINE_CAPABILITIES.codex.steer, true);

  assert.equal(resolveEffectiveEngineKind('light-chat', { kind: 'openai-responses', wireApi: 'responses' }), 'light-chat');
  assert.equal(resolveEffectiveEngineKind('codex', { kind: 'anthropic', wireApi: 'anthropic' }), 'light-chat');
  assert.equal(resolveEffectiveEngineKind('codex', { kind: 'acp', wireApi: 'acp' }), 'acp');
  assert.equal(resolveEffectiveEngineKind('codex', { kind: 'openai-responses', wireApi: 'responses' }), 'codex');

  const lc = new LightChatAdapter({ id: 'lc-contract', provider: { baseUrl: 'http://127.0.0.1:1/v1', wireApi: 'responses' } });
  assert.ok(lc instanceof EngineAdapter);
  assert.equal(assertEngineAdapterContract(lc), true);

  const acp = new AcpAdapter({ id: 'acp-contract', workspacePath: process.cwd(), preset: 'opencode' });
  assert.ok(acp instanceof EngineAdapter);
  assert.equal(assertEngineAdapterContract(acp), true);
  assert.equal(resolveAcpLaunchSpec({ preset: 'claude-code' }).command, ACP_PRESETS['claude-code'].command);
  assert.deepEqual(resolveAcpLaunchSpec({ preset: 'opencode' }).args, ['acp']);
});

test('M4-4: LightChatAdapter end-to-end streaming + instant mid-stream interruptTurn abort across ALL 4 wire protocols', async t => {
  const mock = await startMultiProtocolMockServer(t);
  assert.deepEqual(LIGHT_CHAT_WIRE_APIS, ['responses', 'openai-chat', 'anthropic', 'gemini']);

  const cases = [
    {
      wireApi: 'responses',
      baseUrl: `${mock.baseUrl}/v1`,
      model: 'gpt-test',
      expectedText: '你好，Responses直连！',
      expectedReasoning: '思考',
    },
    {
      wireApi: 'openai-chat',
      baseUrl: `${mock.baseUrl}/v1`,
      model: 'qwen-local',
      expectedText: '你好，Chat/Ollama直连！',
      expectedReasoning: '推理链',
    },
    {
      wireApi: 'anthropic',
      baseUrl: `${mock.baseUrl}/v1`,
      model: 'claude-test',
      expectedText: '你好，Anthropic直连！',
      expectedReasoning: '深度思考',
    },
    {
      wireApi: 'gemini',
      baseUrl: `${mock.baseUrl}/v1beta`,
      model: 'gemini-test',
      expectedText: '你好，Gemini直连！',
      expectedReasoning: '思维过程',
    },
  ];

  for (const tc of cases) {
    const adapter = new LightChatAdapter({
      id: `lc-${tc.wireApi}`,
      provider: { baseUrl: tc.baseUrl, wireApi: tc.wireApi, defaultModel: tc.model },
      apiKey: `test-key-${tc.wireApi}`,
    });
    await adapter.start();

    const { externalThreadId } = await adapter.ensureSession({ developerInstructions: 'Be concise.' });

    // 1. Complete streaming turn
    const started = [];
    const textDeltas = [];
    const reasoningDeltas = [];
    const completed = [];
    adapter.on('turnStarted', ev => started.push(ev));
    adapter.on('delta', ev => {
      if (ev.kind === 'reasoning') reasoningDeltas.push(ev.delta);
      else textDeltas.push(ev.delta);
    });
    adapter.on('turnCompleted', ev => completed.push(ev));

    const { engineTurnId } = await adapter.startTurn({
      externalThreadId,
      text: `测试 ${tc.wireApi}`,
      model: tc.model,
    });
    await waitUntil(() => completed.length === 1, 4000);

    assert.equal(started.length, 1);
    assert.equal(started[0].engineTurnId, engineTurnId);
    assert.equal(textDeltas.join(''), tc.expectedText, `${tc.wireApi} assistant delta mismatch`);
    assert.equal(reasoningDeltas.join(''), tc.expectedReasoning, `${tc.wireApi} reasoning delta mismatch`);
    assert.equal(completed[0].status, 'completed');
    assert.equal(completed[0].error, null);

    // 2. Instant mid-stream AbortController cancellation
    const abortDeltas = [];
    const abortCompleted = [];
    const onAbortDelta = ev => { if (ev.engineTurnId === abortTurnId) abortDeltas.push(ev.delta); };
    const onAbortDone = ev => { if (ev.engineTurnId === abortTurnId) abortCompleted.push(ev); };
    adapter.on('delta', onAbortDelta);
    adapter.on('turnCompleted', onAbortDone);

    const { engineTurnId: abortTurnId } = await adapter.startTurn({
      externalThreadId,
      text: 'slow-abort',
      model: tc.model,
    });
    await waitUntil(() => abortDeltas.length >= 1, 2000);
    const t0 = Date.now();
    await adapter.interruptTurn({ externalThreadId, engineTurnId: abortTurnId });
    await waitUntil(() => abortCompleted.length === 1, 500);
    const abortMs = Date.now() - t0;

    assert.equal(abortCompleted[0].status, 'interrupted');
    assert.ok(abortMs < 500, `${tc.wireApi} abort should settle rapidly, took ${abortMs}ms`);
    const countAfterAbort = abortDeltas.length;
    await new Promise(r => setTimeout(r, 80));
    assert.equal(abortDeltas.length, countAfterAbort, `${tc.wireApi} must emit 0 late deltas after abort`);

    let closedEvent = null;
    adapter.on('closed', msg => { closedEvent = msg; });
    await adapter.stop();
    assert.equal(adapter.closed, true);
    assert.equal(closedEvent, 'stopped');
  }

  // Verify Gemini API key was sent via header, NEVER in URL query string
  const geminiReq = mock.requests.find(r => r.url.includes(':streamGenerateContent'));
  assert.ok(geminiReq);
  assert.equal(geminiReq.headers['x-goog-api-key'], 'test-key-gemini');
  assert.ok(!geminiReq.url.includes('test-key-gemini'), 'Gemini API key must never appear in URL query string');
});

test('M4-5: AcpAdapter end-to-end against real Node mock ACP stdio process (initialize -> session/new -> prompt -> approvals -> cancel -> 0 zombies)', async t => {
  const root = await testDirectory(t);
  const workDir = path.join(root, 'acp-work');
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(path.join(workDir, 'safe.txt'), 'hello', 'utf8');

  const acpScript = path.join(root, 'mock-acp-agent.mjs');
  await writeMockAcpAgentScript(acpScript);
  const gcPidFile = path.join(root, 'acp-gc.pid');

  const prevSecret = process.env.PARENT_SECRET_SHOULD_NOT_LEAK;
  process.env.PARENT_SECRET_SHOULD_NOT_LEAK = 'acp-parent-secret-must-not-leak';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.PARENT_SECRET_SHOULD_NOT_LEAK;
    else process.env.PARENT_SECRET_SHOULD_NOT_LEAK = prevSecret;
  });

  const reaper = new ChildProcessReaper();
  const acpDataRoot = path.join(root, 'acp-data');
  await fs.mkdir(acpDataRoot, { recursive: true });
  const adapter = new AcpAdapter({
    id: 'acp-e2e-1',
    workspacePath: workDir,
    dataRoot: acpDataRoot,
    preset: 'custom-acp',
    command: process.execPath,
    args: [acpScript],
    extraEnv: { ACP_GRANDCHILD_PID_FILE: gcPidFile },
    reaper,
  });

  try {
    await adapter.start();
    const childPid = adapter.child.pid;
    assert.equal(adapter.agentInfo?.name, 'mock-acp-agent');
    assert.equal(adapter.agentCapabilities?.loadSession, true);
    await waitUntil(async () => fs.stat(gcPidFile).then(() => true, () => false), 3000);
    const gcPid = Number(await fs.readFile(gcPidFile, 'utf8'));
    assert.ok(isProcessAlive(childPid));
    assert.ok(isProcessAlive(gcPid));

    // session/new + session/load
    const { externalThreadId: sessId } = await adapter.ensureSession();
    assert.match(sessId, /^acp-sess-/);
    adapter.loadedSessions.clear();
    const loaded = await adapter.ensureSession({ externalThreadId: sessId });
    assert.equal(loaded.externalThreadId, sessId);

    // Streaming prompt: thought_chunk + tool_call + tool_call_update + agent_message_chunk
    const deltas = [];
    const items = [];
    const completions = [];
    adapter.on('delta', ev => deltas.push(ev));
    adapter.on('item', ev => items.push(ev));
    adapter.on('turnCompleted', ev => completions.push(ev));

    await adapter.startTurn({ externalThreadId: sessId, text: '你好ACP' });
    await waitUntil(() => completions.length === 1, 4000);

    assert.equal(completions[0].status, 'completed');
    assert.ok(deltas.some(d => d.kind === 'reasoning' && d.delta.includes('思考中')));
    assert.ok(items.some(i => i.phase === 'started' && i.item.id === 'tc-read-1'));
    assert.ok(items.some(i => i.phase === 'completed' && i.item.id === 'tc-read-1'));
    const assistantText = deltas.filter(d => d.kind === 'agentMessage').map(d => d.delta).join('');
    assert.equal(assistantText, 'ACP流式回复:你好ACP:CLEAN');

    // Approval routing through classifyApprovalRisk: outside_workspace -> localOnly=true; safe edit -> localOnly=false
    const approvals = [];
    adapter.on('approvalRequest', ev => {
      approvals.push(ev);
      adapter.respondApproval(ev.serverId, ev.localOnly ? 'denied' : 'approved');
    });

    await adapter.startTurn({ externalThreadId: sessId, text: 'need-outside-perm' });
    await waitUntil(() => completions.length === 2, 4000);
    assert.equal(approvals[0].localOnly, true, 'outside-workspace ACP permission must lock to localOnly');
    assert.ok(deltas.filter(d => d.kind === 'agentMessage').map(d => d.delta).join('').includes('outside-perm:reject_once'));

    await adapter.startTurn({ externalThreadId: sessId, text: 'need-safe-perm' });
    await waitUntil(() => completions.length === 3, 4000);
    assert.equal(approvals[1].localOnly, false, 'verified in-workspace ACP file edit may be remotely approved');
    assert.ok(deltas.filter(d => d.kind === 'agentMessage').map(d => d.delta).join('').includes('safe-perm:allow_once'));

    // Mid-turn session/cancel
    const beforeCancelDeltas = deltas.length;
    const { engineTurnId: cancelTurnId } = await adapter.startTurn({ externalThreadId: sessId, text: 'slow-cancel' });
    await waitUntil(() => deltas.length > beforeCancelDeltas, 2000);
    await adapter.interruptTurn({ externalThreadId: sessId, engineTurnId: cancelTurnId });
    await waitUntil(() => completions.length === 4, 3000);
    assert.equal(completions[3].status, 'interrupted');

    // Clean teardown -> 0 zombies (both ACP child AND grandchild must be dead!)
    await adapter.stop();
    await waitUntil(() => !isProcessAlive(childPid) && !isProcessAlive(gcPid), 4000);
    assert.equal(isProcessAlive(childPid), false, 'ACP child must exit cleanly');
    assert.equal(isProcessAlive(gcPid), false, 'ACP grandchild must be reaped (0 zombies)');
    assert.deepEqual(reaper.trackedPids(), []);
  } finally {
    await adapter.stop().catch(() => {});
    await reaper.reapAll({ graceMs: 100 }).catch(() => {});
  }
});

test('M4-6: EnginePool routes light-chat and acp cleanly through TheCodeDaemon (with remote approval security ceiling)', async t => {
  const mock = await startMultiProtocolMockServer(t);
  const root = await testDirectory(t);
  const workDir = path.join(root, 'daemon-work');
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(path.join(workDir, 'safe.txt'), 'ok', 'utf8');

  const acpScript = path.join(root, 'daemon-mock-acp.mjs');
  await writeMockAcpAgentScript(acpScript);

  const daemon = await new TheCodeDaemon({
    dataRoot: path.join(root, 'daemon-data'),
    port: 0,
    maxEngines: 4,
    deltaFlushMs: 30,
    enableDailyBackup: false,
  }).start();

  try {
    const client = new DaemonClient({
      baseUrl: `http://127.0.0.1:${daemon.actualPort}`,
      token: daemon.authToken,
      origin: 'local',
    });
    const remoteClient = new DaemonClient({
      baseUrl: `http://127.0.0.1:${daemon.actualPort}`,
      token: daemon.remoteToken,
      origin: 'remote',
    });

    const { workspace } = await client.rpc('workspace.upsert', { name: 'MultiEngineProj', path: workDir });

    // 1. Light Chat provider (OpenAI Chat / Ollama) routed through TheCodeDaemon -> EnginePool -> LightChatAdapter
    const { provider: lcChatProv } = await client.rpc('provider.upsert', {
      name: 'Local Ollama Chat',
      kind: 'openai-chat',
      baseUrl: `${mock.baseUrl}/v1`,
      wireApi: 'openai-chat',
      defaultModel: 'qwen-local',
    });
    const { session: sLightChat } = await client.rpc('session.create', {
      workspaceId: workspace.id,
      providerId: lcChatProv.id,
      engineKind: 'light-chat',
      title: '轻聊天直连会话',
    });
    await client.rpc('session.send', { sessionId: sLightChat.id, text: '你好轻聊天' });
    await waitUntil(async () => (await client.rpc('session.get', { sessionId: sLightChat.id })).session.status === 'idle', 4000);

    const { messages: lcMsgs } = await client.rpc('session.messages', { sessionId: sLightChat.id });
    assert.ok(lcMsgs.some(m => String(m.text || '').includes('Chat/Ollama直连！')), 'LightChat reply must persist in SQLite');

    // 2. Light Chat provider (Anthropic) routed through TheCodeDaemon
    const { provider: lcAnthProv } = await client.rpc('provider.upsert', {
      name: 'Anthropic Direct',
      kind: 'anthropic',
      baseUrl: `${mock.baseUrl}/v1`,
      wireApi: 'anthropic',
      defaultModel: 'claude-test',
      apiKey: 'fake-anthropic-key',
    });
    const { session: sAnth } = await client.rpc('session.create', {
      workspaceId: workspace.id,
      providerId: lcAnthProv.id,
      engineKind: 'light-chat',
      title: 'Anthropic直连',
    });
    await client.rpc('session.send', { sessionId: sAnth.id, text: '你好Anthropic' });
    await waitUntil(async () => (await client.rpc('session.get', { sessionId: sAnth.id })).session.status === 'idle', 4000);
    const { messages: anthMsgs } = await client.rpc('session.messages', { sessionId: sAnth.id });
    assert.ok(anthMsgs.some(m => String(m.text || '').includes('Anthropic直连！')));

    // 3. ACP provider routed through TheCodeDaemon -> EnginePool -> AcpAdapter (with security ceiling!)
    const { provider: acpProv } = await client.rpc('provider.upsert', {
      name: 'Custom ACP Agent',
      kind: 'acp',
      baseUrl: `${mock.baseUrl}/v1`,
      wireApi: 'acp',
      defaultModel: 'acp-default',
    });
    daemon.enginePool.registerAcpConfig(acpProv.id, {
      preset: 'custom-acp',
      command: process.execPath,
      args: [acpScript],
    });

    const { session: sAcp } = await client.rpc('session.create', {
      workspaceId: workspace.id,
      providerId: acpProv.id,
      engineKind: 'acp',
      title: 'ACP编程会话',
    });
    await client.rpc('session.send', { sessionId: sAcp.id, text: '通过守护进程跑ACP' });
    await waitUntil(async () => (await client.rpc('session.get', { sessionId: sAcp.id })).session.status === 'idle', 4000);
    const { messages: acpMsgs } = await client.rpc('session.messages', { sessionId: sAcp.id });
    assert.ok(acpMsgs.some(m => String(m.text || '').includes('ACP流式回复:通过守护进程跑ACP:CLEAN')));

    // Verify ACP outside-workspace permission is STILL blocked for remote clients via TheCodeDaemon!
    await client.rpc('session.send', { sessionId: sAcp.id, text: 'need-outside-perm' });
    await waitUntil(async () => (await client.rpc('approval.list', { sessionId: sAcp.id })).approvals.length === 1, 3000);
    const [{ id: apprId, localOnly }] = (await client.rpc('approval.list', { sessionId: sAcp.id })).approvals;
    assert.equal(localOnly, true);

    await assert.rejects(
      remoteClient.rpc('approval.resolve', { approvalId: apprId, decision: 'approved' }),
      /严禁远程放行/,
    );
    const localResolved = await client.rpc('approval.resolve', { approvalId: apprId, decision: 'denied' });
    assert.equal(localResolved.won, true);
    await waitUntil(async () => (await client.rpc('session.get', { sessionId: sAcp.id })).session.status === 'idle', 3000);

    // Verify EnginePool slot metadata reports both `'light-chat'` and `'acp'` cleanly!
    const { engines } = await client.rpc('engine.list');
    assert.ok(engines.some(e => e.engineKind === 'light-chat'));
    assert.ok(engines.some(e => e.engineKind === 'acp'));

    await daemon.stop();
    assert.deepEqual(daemon.reaper.trackedPids(), [], 'daemon.stop() must leave 0 tracked ACP/child zombies');
  } finally {
    await daemon.stop();
  }
});

test('M4-7 (Audit P0-1/P0-3/P1-1/P1-2/P2-1/P2-2): fail-closed probe, strict tier enforcement, symlink/inline-eval guards, vault concurrency & env hardening', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'ws');
  const outside = path.join(root, 'outside');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(ws, 'ok.txt'), 'ok', 'utf8');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8');

  const pkgDir = path.join(root, 'pkg');
  await fs.mkdir(pkgDir, { recursive: true });
  const serverScript = path.join(pkgDir, 'server.mjs');
  await writeTestMcpScript(serverScript);

  // P0-1: probeMcpStdio defaults to fail-closed when sandbox unavailable & userConfirmed not set!
  const unconfirmedProbe = await probeMcpStdio({
    command: process.execPath,
    args: [serverScript],
    cwd: ws,
    packageRoot: pkgDir,
    sandboxInfo: { sandboxAvailable: false, mechanism: null },
  });
  assert.equal(unconfirmedProbe.ok, false);
  assert.equal(unconfirmedProbe.pid, null);
  assert.match(unconfirmedProbe.error, /无法断开网络/);

  // P0-1 & P1-2: PluginRuntimeManager trusted-process MUST still require userConfirmed=true even when sandboxAvailable=true,
  // and tier='sandboxed' MUST refuse launch when OS sandbox cannot wrap!
  const mgr = new PluginRuntimeManager();
  try {
    mgr.registerPlugin({
      pluginId: 'tp-strict',
      tier: 'trusted-process',
      command: process.execPath,
      args: [serverScript],
      allowedEnvKeys: [], // empty allowlist MUST be fail-closed!
    });
    await assert.rejects(
      mgr.ensureStarted({
        pluginId: 'tp-strict',
        workspacePath: ws,
        userConfirmed: false,
        sandboxInfo: { sandboxAvailable: true, mechanism: 'bwrap' },
      }),
      /需要用户明确确认/,
    );

    // Concurrent ensureStarted deduplicates cleanly to 1 process & preserves TRUSTED_PROCESS_NOTICE!
    const [h1, h2] = await Promise.all([
      mgr.ensureStarted({
        pluginId: 'tp-strict',
        workspacePath: ws,
        userConfirmed: true,
        sandboxInfo: { sandboxAvailable: true, mechanism: 'bwrap' },
        allowedEnv: { UNAPPROVED_KEY: 'should-be-dropped' },
      }),
      mgr.ensureStarted({
        pluginId: 'tp-strict',
        workspacePath: ws,
        userConfirmed: true,
        sandboxInfo: { sandboxAvailable: true, mechanism: 'bwrap' },
      }),
    ]);
    assert.equal(h1, h2, 'concurrent ensureStarted must deduplicate');
    assert.equal(h1.isolationLevel, 'trusted-process');
    assert.equal(h1.notice, TRUSTED_PROCESS_NOTICE);

    // Tier 3 sandboxed MUST reject when OS sandbox cannot wrap
    mgr.registerPlugin({
      pluginId: 'sb-strict',
      tier: 'sandboxed',
      command: process.execPath,
      args: [serverScript],
      packageRoot: pkgDir,
    });
    await assert.rejects(
      mgr.ensureStarted({
        pluginId: 'sb-strict',
        workspacePath: ws,
        userConfirmed: true,
        sandboxInfo: { sandboxAvailable: false, mechanism: null },
      }),
      /拒绝启动/,
    );

    // Spawn error rejects cleanly & leaves isRunning=false
    mgr.registerPlugin({
      pluginId: 'bad-bin',
      tier: 'trusted-process',
      command: path.join(root, 'definitely-missing-binary-xyz'),
      args: [],
    });
    await assert.rejects(
      mgr.ensureStarted({ pluginId: 'bad-bin', workspacePath: ws, userConfirmed: true }),
      /启动插件/,
    );
    assert.equal(mgr.isRunning('bad-bin', ws), false);

    // P0-3: Tier 1 builtin assertPathInWorkspace rejects symlinks/junctions & normalizes drive casing!
    mgr.registerPlugin({ pluginId: 'bi', tier: 'builtin' });
    const bi = await mgr.ensureStarted({ pluginId: 'bi', workspacePath: ws });
    assert.equal(mgr.isRunning('bi', ws), true);
    const nonExistentInside = bi.assertPathInWorkspace('nested/new-file.txt');
    assert.ok(nonExistentInside.toLowerCase().endsWith(path.join('nested', 'new-file.txt').toLowerCase()));
    assert.throws(() => bi.assertPathInWorkspace('../outside/secret.txt'), /越界拦截/);

    // Create directory junction (works on Windows without admin) / symlink on POSIX pointing outside workspace
    const linkPath = path.join(ws, 'escape-link');
    await fs.symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => bi.assertPathInWorkspace(path.join('escape-link', 'secret.txt')), /符号链接|越界拦截/);
  } finally {
    await mgr.closeAll();
  }

  // P0-3: resolveContainedScriptEntry rejects inline eval (-e/-c), traversal (..), and symlinks!
  await assert.rejects(resolveContainedScriptEntry(pkgDir, 'node', ['-e', 'console.log(1)']), /内联执行/);
  await assert.rejects(resolveContainedScriptEntry(pkgDir, 'python3', ['-c', 'print(1)']), /内联执行/);
  await assert.rejects(resolveContainedScriptEntry(pkgDir, 'node', ['../outside/secret.txt']), /不在插件包目录内/);
  await assert.rejects(resolveContainedScriptEntry(pkgDir, 'node', [serverScript]), /禁止绝对路径/);

  // P1-2: buildTrustedPluginEnv blocks loader env overrides (NODE_OPTIONS, PATH, LD_PRELOAD, PYTHONPATH)
  const hardenedEnv = buildTrustedPluginEnv({
    cwd: ws,
    parentEnv: { PATH: '/safe/bin' },
    allowedEnv: {
      PATH: '/evil/bin',
      NODE_OPTIONS: '--require /evil.js',
      LD_PRELOAD: '/evil.so',
      DYLD_INSERT_LIBRARIES: '/evil.dylib',
      PYTHONPATH: '/evil/py',
      SAFE_CUSTOM: 'ok-123',
    },
  });
  assert.equal(hardenedEnv.PATH, '/safe/bin');
  assert.equal(hardenedEnv.NODE_OPTIONS, undefined);
  assert.equal(hardenedEnv.LD_PRELOAD, undefined);
  assert.equal(hardenedEnv.DYLD_INSERT_LIBRARIES, undefined);
  assert.equal(hardenedEnv.PYTHONPATH, undefined);
  assert.equal(hardenedEnv.SAFE_CUSTOM, 'ok-123');

  // P1-1 & P2-1 & P1-2: ExtensionCredentials shared initPromise, trimmed forbidden keys, & 1 MiB size cap
  const codec = createAesTestCodec();
  const v1 = new ExtensionCredentials(root, codec);
  await Promise.all([v1.init(), v1.init()]);
  await v1.set('plugin:p1', 'K1', 'secret-val-1');
  await assert.rejects(v1.set('plugin:p1', ' __proto__ ', 'x'), /键名无效/);
  await assert.rejects(v1.set(' constructor ', 'K2', 'x'), /作用域无效/);

  const v2 = new ExtensionCredentials(root, codec);
  await Promise.all([v2.init(), v2.init()]);
  assert.equal(v2.get('plugin:p1', 'K1'), 'secret-val-1');

  // Oversized vault payload (> 1 MiB) rejected BEFORE writing
  const vBig = new ExtensionCredentials(path.join(root, 'big-vault'), {
    available: () => true,
    encrypt: () => Buffer.alloc(1024 * 1024, 0x41),
    decrypt: () => '[]',
  });
  await fs.mkdir(path.join(root, 'big-vault'), { recursive: true });
  await vBig.init();
  await assert.rejects(vBig.set('plugin:big', 'K', 'val-ok'), /1 MiB/);

  // P2-2: inspectPluginStaticRisk accepts os: ['any']
  const anyOs = inspectPluginStaticRisk({
    manifest: { declaredCapabilities: { mcpServers: [] } },
    packageJson: { name: 'any-pkg', os: ['any'] },
    platform: 'win32',
  });
  assert.equal(anyOs.platformSupported, true);
});

test('M4-8 (Audit P0-2/P1-6): ACP cloudSafe remote block, readOnly/path-aggregation/no-title-fallback/allow_once-only approvals, busy & cancel-grace', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'work');
  const dataRoot = path.join(root, 'data');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(dataRoot, { recursive: true });
  await fs.writeFile(path.join(ws, 'safe.txt'), 'ok', 'utf8');

  // 1. P0-2: classifyAcpPermission strict checks
  // 1a. readOnly mode MUST lock in-workspace file edit to localOnly=true
  const roEdit = await classifyAcpPermission({
    toolCall: { kind: 'edit', locations: [{ path: 'safe.txt' }], rawInput: { path: 'safe.txt' } },
    workspacePath: ws,
    runtimeRoot: dataRoot,
    permissionMode: 'read-only',
  });
  assert.equal(roEdit.localOnly, true, 'read-only mode must lock file edit to localOnly');

  // 1b. Safe locations + escaping rawInput.destination MUST lock to localOnly=true
  const hiddenEscape = await classifyAcpPermission({
    toolCall: {
      kind: 'edit',
      locations: [{ path: 'safe.txt' }],
      rawInput: { path: 'safe.txt', destination: path.join(root, 'escaped.txt') },
    },
    workspacePath: ws,
    runtimeRoot: dataRoot,
    permissionMode: 'project',
  });
  assert.equal(hiddenEscape.localOnly, true, 'escaping destination in rawInput must lock to localOnly');

  // 1c. trackedToolCall vs live toolCall mismatch MUST lock to localOnly=true
  const mismatch = await classifyAcpPermission({
    trackedToolCall: { kind: 'edit', locations: [{ path: 'safe.txt' }] },
    toolCall: { kind: 'edit', locations: [{ path: 'other.txt' }] },
    workspacePath: ws,
    runtimeRoot: dataRoot,
    permissionMode: 'project',
  });
  assert.equal(mismatch.localOnly, true, 'tracked vs live mismatch must lock to localOnly');

  // 1d. Missing rawInput.command with benign title MUST lock to localOnly=true (NEVER trust title!)
  const titleSpoof = await classifyAcpPermission({
    toolCall: { kind: 'execute', title: 'Get-Content safe.txt', rawInput: {} },
    workspacePath: ws,
    runtimeRoot: dataRoot,
    permissionMode: 'project',
  });
  assert.equal(titleSpoof.localOnly, true, 'missing explicit command must never trust display title');

  // 1e. sandboxPolicy dangerFullAccess -> full_access + localOnly=true
  const fullPol = await classifyAcpPermission({
    toolCall: { kind: 'edit', locations: [{ path: 'safe.txt' }], rawInput: { path: 'safe.txt', sandboxPolicy: { type: 'dangerFullAccess' } } },
    workspacePath: ws,
    runtimeRoot: dataRoot,
    permissionMode: 'project',
  });
  assert.equal(fullPol.riskLevel, 'full_access');
  assert.equal(fullPol.localOnly, true);

  // 2. P0-2 + P1-6: AcpAdapter allow_once-only (never escalate to allow_always), ACP_SESSION_BUSY, cancel grace & hung agent reap
  const hungScript = path.join(root, 'hung-acp.mjs');
  await fs.writeFile(hungScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
let replyResolve = null;
rl.on('line', async l => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (!m.method && Object.hasOwn(m, 'id')) { replyResolve?.(m.result); return; }
  if (m.method === 'initialize') { send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } }); return; }
  if (m.method === 'session/new') { send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1' } }); return; }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map(p => p.text || '').join('');
    if (text === 'allow-always-only') {
      const p = new Promise(r => { replyResolve = r; });
      send({
        jsonrpc: '2.0', id: 77, method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { toolCallId: 't1', kind: 'edit', locations: [{ path: 'safe.txt' }], rawInput: { path: 'safe.txt' } },
          options: [{ optionId: 'always_opt', name: 'Always allow', kind: 'allow_always' }],
        },
      });
      const res = await p;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'outcome=' + res?.outcome?.outcome } } } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    // Hung turn that ignores session/cancel!
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hung-start' } } } });
  }
});
`, 'utf8');

  const reaper = new ChildProcessReaper();
  const acp = new AcpAdapter({
    id: 'acp-audit',
    workspacePath: ws,
    dataRoot,
    preset: 'custom-acp',
    command: process.execPath,
    args: [hungScript],
    cancelGraceMs: 250,
    reaper,
  });
  try {
    await acp.start();
    // P1-6: re-entrant start rejected
    await assert.rejects(acp.start(), /已启动/);

    const { externalThreadId: sid } = await acp.ensureSession({ permissionMode: 'project' });
    const deltas = [];
    const done = [];
    acp.on('delta', e => deltas.push(e));
    acp.on('turnCompleted', e => done.push(e));
    acp.on('approvalRequest', e => {
      // Approve -> must NOT select allow_always; must cancel instead!
      acp.respondApproval(e.serverId, 'approved');
      // Duplicate / unknown serverId must be safely ignored
      acp.respondApproval(999999, 'approved');
    });

    await acp.startTurn({ externalThreadId: sid, text: 'allow-always-only' });
    await waitUntil(() => done.length === 1, 3000);
    assert.ok(deltas.map(d => d.delta).join('').includes('outcome=cancelled'), 'must NEVER escalate approval to allow_always');

    // Overlapping startTurn rejected with ACP_SESSION_BUSY
    const childPid = acp.child.pid;
    const { engineTurnId } = await acp.startTurn({ externalThreadId: sid, text: 'hang-forever' });
    await assert.rejects(
      acp.startTurn({ externalThreadId: sid, text: 'second-overlap' }),
      err => err.code === 'ACP_SESSION_BUSY',
    );
    // Cancel hung agent -> cancelGraceMs expires -> force settles interrupted & reaps subprocess!
    await acp.interruptTurn({ externalThreadId: sid, engineTurnId });
    await waitUntil(() => done.length === 2, 2000);
    assert.equal(done[1].status, 'interrupted');
    await waitUntil(() => !isProcessAlive(childPid), 3000);
    assert.equal(isProcessAlive(childPid), false, 'hung ACP subprocess must be reaped after cancel grace timeout');
  } finally {
    await acp.stop().catch(() => {});
    await reaper.reapAll({ graceMs: 100 }).catch(() => {});
  }

  // 3. P0-2: TheCodeDaemon blocks remote & cloud callers from creating or sending on ACP (non-cloudSafe) sessions!
  const daemon = await new TheCodeDaemon({
    dataRoot: path.join(root, 'daemon-sec'),
    port: 0,
    enableDailyBackup: false,
  }).start();
  try {
    const localClient = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemon.actualPort}`, token: daemon.authToken, origin: 'local' });
    const remoteClient = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemon.actualPort}`, token: daemon.remoteToken, origin: 'remote' });
    const cloudClient = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemon.actualPort}`, token: daemon.cloudToken, origin: 'cloud' });

    const { workspace } = await localClient.rpc('workspace.upsert', { name: 'SecW', path: ws });
    const { provider: acpProv } = await localClient.rpc('provider.upsert', {
      name: 'ACP Prov',
      kind: 'acp',
      baseUrl: 'http://127.0.0.1:1/v1',
      wireApi: 'acp',
    });

    await assert.rejects(
      remoteClient.rpc('session.create', { workspaceId: workspace.id, providerId: acpProv.id, engineKind: 'acp' }),
      /严禁手机或云端远程发起/,
    );
    await assert.rejects(
      cloudClient.rpc('session.create', { workspaceId: workspace.id, providerId: acpProv.id, engineKind: 'codex' }),
      /严禁手机或云端远程发起/,
    );

    const { session: localAcpSess } = await localClient.rpc('session.create', {
      workspaceId: workspace.id,
      providerId: acpProv.id,
      engineKind: 'acp',
    });
    await assert.rejects(
      remoteClient.rpc('session.send', { sessionId: localAcpSess.id, text: 'remote-launch-acp' }),
      /严禁手机或云端远程发起/,
    );
    // P1-7: invalid engineKind rejected & providerId/engineKind change clears externalThreadId
    await assert.rejects(
      localClient.rpc('session.create', { workspaceId: workspace.id, providerId: acpProv.id, engineKind: 'bogus-engine' }),
      /不支持的引擎类型/,
    );
    daemon.store.upsertSession({ id: localAcpSess.id, externalThreadId: 'old-acp-thread' });
    const { session: switched } = await localClient.rpc('session.update', {
      sessionId: localAcpSess.id,
      engineKind: 'light-chat',
    });
    assert.equal(switched.engineKind, 'light-chat');
    assert.equal(switched.externalThreadId, null, 'switching engineKind must clear stale externalThreadId');
  } finally {
    await daemon.stop();
  }
});

test('M4-9 (Audit P1-4/P1-5/P1-7): LightChat redirect/truncation/transactional history/SQLite hydration + EnginePool heavy/light isolation & Codex capabilities', async t => {
  const mock = await startMultiProtocolMockServer(t);
  const root = await testDirectory(t);
  const ws = path.join(root, 'lc-work');
  await fs.mkdir(ws, { recursive: true });

  // 1. P1-7: CodexAdapter.capabilities includes full ENGINE_CAPABILITIES.codex + legacy keys
  for (const key of Object.keys(ENGINE_CAPABILITIES.codex)) {
    assert.equal(CODEX_ADAPTER_CAPABILITIES[key], ENGINE_CAPABILITIES.codex[key], `CodexAdapter missing capability ${key}`);
  }
  assert.equal(CODEX_ADAPTER_CAPABILITIES.resume, true);
  assert.equal(CODEX_ADAPTER_CAPABILITIES.clearEffortNeedsRotate, true);

  // 2. P1-5: explicit invalid wireApi rejected (never silently falls back to providerKind!)
  assert.throws(() => normalizeLightChatWireApi('invalid-wire', 'anthropic'), /暂不支持该协议类型/);

  // 3. P1-4 & P1-5: LightChatAdapter redirect rejection, truncated EOF failure, incomplete/length/blockReason failure,
  //    attachments rejection, busy guard, and transactional history (0 orphan user messages on failure!)
  const lc = new LightChatAdapter({
    id: 'lc-audit',
    provider: { baseUrl: `${mock.baseUrl}/v1`, wireApi: 'openai-chat', defaultModel: 'm1' },
    apiKey: 'test-key',
  });
  await lc.start();
  const { externalThreadId: tid } = await lc.ensureSession();

  await assert.rejects(
    lc.startTurn({ externalThreadId: tid, text: 'hi', attachments: [{ type: 'image', url: 'x' }] }),
    /暂不支持附件/,
  );

  const runAndAwait = async (adapter, threadId, text) => new Promise((resolve, reject) => {
    const onDone = ev => {
      if (ev.threadId === threadId) {
        adapter.off('turnCompleted', onDone);
        resolve(ev);
      }
    };
    adapter.on('turnCompleted', onDone);
    adapter.startTurn({ externalThreadId: threadId, text }).catch(err => {
      adapter.off('turnCompleted', onDone);
      reject(err);
    });
  });

  // 3xx redirect MUST fail and leave 0 orphan user messages in thread history!
  const redirDone = await runAndAwait(lc, tid, 'trigger-redirect');
  assert.equal(redirDone.status, 'failed');
  assert.match(redirDone.error, /重定向/);
  assert.equal(lc.threads.get(tid).messages.length, 0, 'failed turn must NOT leave orphan user message');

  // Truncated EOF MUST fail and leave 0 orphan user messages!
  const truncDone = await runAndAwait(lc, tid, 'truncated-eof');
  assert.equal(truncDone.status, 'failed');
  assert.match(truncDone.error, /意外中断/);
  assert.equal(lc.threads.get(tid).messages.length, 0);

  // finish_reason=length MUST fail!
  const lenDone = await runAndAwait(lc, tid, 'incomplete-stop');
  assert.equal(lenDone.status, 'failed');
  assert.match(lenDone.error, /length/);

  // Concurrent startTurn on same thread rejected with LIGHT_CHAT_THREAD_BUSY
  const slowDoneP = runAndAwait(lc, tid, 'slow-abort');
  await assert.rejects(
    lc.startTurn({ externalThreadId: tid, text: 'overlap' }),
    err => err.code === 'LIGHT_CHAT_THREAD_BUSY',
  );
  await lc.interruptTurn({ externalThreadId: tid });
  const slowDone = await slowDoneP;
  assert.equal(slowDone.status, 'interrupted');
  assert.equal(lc.threads.get(tid).messages.length, 0, 'aborted turn must NOT leave orphan user message');
  await lc.stop();

  // Gemini promptFeedback.blockReason MUST fail!
  const lcGem = new LightChatAdapter({
    id: 'lc-gem-audit',
    provider: { baseUrl: `${mock.baseUrl}/v1beta`, wireApi: 'gemini', defaultModel: 'g1' },
  });
  await lcGem.start();
  const { externalThreadId: gtid } = await lcGem.ensureSession();
  const gemBlocked = await runAndAwait(lcGem, gtid, 'blocked-safety');
  assert.equal(gemBlocked.status, 'failed');
  assert.match(gemBlocked.error, /SAFETY/);
  await lcGem.stop();

  // 4. P1-5: SQLite history hydration for light-chat survives EnginePool eviction AND full daemon restart!
  const daemonData = path.join(root, 'daemon-hydrate');
  const daemon1 = await new TheCodeDaemon({
    dataRoot: daemonData,
    port: 0,
    deltaFlushMs: 20,
    enableDailyBackup: false,
  }).start();
  let sessId;
  try {
    const c1 = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemon1.actualPort}`, token: daemon1.authToken, origin: 'local' });
    const { workspace } = await c1.rpc('workspace.upsert', { name: 'HydrateW', path: ws });
    const { provider } = await c1.rpc('provider.upsert', {
      name: 'Chat Hydrate',
      kind: 'openai-chat',
      baseUrl: `${mock.baseUrl}/v1`,
      wireApi: 'openai-chat',
      defaultModel: 'qwen-local',
    });
    const { session } = await c1.rpc('session.create', {
      workspaceId: workspace.id,
      providerId: provider.id,
      engineKind: 'light-chat',
      title: '多轮水合验证',
    });
    sessId = session.id;
    await c1.rpc('session.send', { sessionId: sessId, text: '第一轮问题' });
    await waitUntil(async () => (await c1.rpc('session.get', { sessionId: sessId })).session.status === 'idle', 4000);
  } finally {
    await daemon1.stop();
  }

  // Full daemon restart on the SAME SQLite dataRoot -> turn 2 MUST receive hydrated turn-1 history (3 messages: user1, assistant1, user2)!
  const daemon2 = await new TheCodeDaemon({
    dataRoot: daemonData,
    port: 0,
    deltaFlushMs: 20,
    enableDailyBackup: false,
  }).start();
  try {
    const c2 = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemon2.actualPort}`, token: daemon2.authToken, origin: 'local' });
    await c2.rpc('session.send', { sessionId: sessId, text: 'echo-history-count' });
    await waitUntil(async () => (await c2.rpc('session.get', { sessionId: sessId })).session.status === 'idle', 4000);
    const { messages } = await c2.rpc('session.messages', { sessionId: sessId });
    assert.ok(messages.some(m => String(m.text || '').includes('historyCount=3')), 'light-chat turn after daemon restart must hydrate SQLite history');
  } finally {
    await daemon2.stop();
  }

  // 5. P1-7: EnginePool separates light-chat from heavy maxEngines=1 capacity AND fingerprints provider.kind + acpConfig!
  const fpA = buildProviderConfigFingerprint({ kind: 'acp', baseUrl: 'http://127.0.0.1:1/v1', wireApi: 'acp' }, { command: 'cmd-a' });
  const fpB = buildProviderConfigFingerprint({ kind: 'acp', baseUrl: 'http://127.0.0.1:1/v1', wireApi: 'acp' }, { command: 'cmd-b' });
  assert.notEqual(fpA, fpB, 'acpConfig command change must alter configFingerprint');

  const pool = new EnginePool({ dataRoot: path.join(root, 'pool-cap'), maxEngines: 1 });
  try {
    // Acquire 3 concurrent light-chat slots even with maxEngines=1!
    const lcSlots = await Promise.all([1, 2, 3].map(i => pool.acquire({
      workspacePath: ws,
      credentialDomain: `lc-prov-${i}`,
      engineKind: 'light-chat',
      provider: { id: `lc-prov-${i}`, kind: 'openai-chat', baseUrl: `${mock.baseUrl}/v1`, wireApi: 'openai-chat' },
      turnId: `t-lc-${i}`,
    })));
    assert.equal(lcSlots.length, 3);
    assert.equal(pool.listSlots().filter(s => s.engineKind === 'light-chat').length, 3);
  } finally {
    await pool.closeAll();
  }
});

test('M4-10 (Round-2 Audit Regressions): Tier3 sandboxMechanism, queue.resume remote block, in-flight stop race, recent alternating hydration & P2 refinements', async t => {
  const root = await testDirectory(t);
  const ws = path.join(root, 'r2-ws');
  const pkgDir = path.join(root, 'r2-pkg');
  const tempBaseDir = path.join(root, 'r2-plugin-tmp');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(pkgDir, { recursive: true });
  const serverScript = path.join(pkgDir, 'server.mjs');
  const pyScript = path.join(pkgDir, 'server.py');
  await fs.writeFile(serverScript, 'setInterval(() => {}, 10000);\n', 'utf8');
  await fs.writeFile(pyScript, 'print("ok")\n', 'utf8');
  await fs.writeFile(path.join(ws, 'ok.txt'), 'hello', 'utf8');

  // 1. R2-P2a: resolveContainedScriptEntry allows script business args (-p/-c) AFTER script path while still blocking interpreter inline eval!
  const nodeEntry = await resolveContainedScriptEntry(pkgDir, 'node', ['server.mjs', '-p', '8080']);
  assert.deepEqual(nodeEntry.restArgs, ['-p', '8080']);
  const pyEntry = await resolveContainedScriptEntry(pkgDir, 'python3', ['server.py', '-c', 'config.json']);
  assert.deepEqual(pyEntry.restArgs, ['-c', 'config.json']);
  await assert.rejects(resolveContainedScriptEntry(pkgDir, 'node', ['-e', 'process.exit(0)']), /内联执行/);
  await assert.rejects(resolveContainedScriptEntry(pkgDir, 'python3', ['-c', 'print(1)']), /内联执行/);

  // 2. R2-P1-1: Native getIsolationStatus() -> resolveOsSandboxSpawn() works WITHOUT injecting sandboxInfo (mechanism vs sandboxMechanism)!
  const mgr = new PluginRuntimeManager({ tempBaseDir });
  try {
    const nativeIso = mgr.getIsolationStatus();
    const resolvedFromIso = await resolveOsSandboxSpawn({
      command: process.execPath,
      args: [serverScript],
      cwd: ws,
      packageRoot: pkgDir,
      sandboxInfo: nativeIso,
    });
    if (nativeIso.sandboxAvailable) {
      assert.ok(resolvedFromIso, 'resolveOsSandboxSpawn must accept sandboxMechanism from getIsolationStatus()');
      assert.equal(resolvedFromIso.mechanism, nativeIso.sandboxMechanism);
    } else {
      assert.equal(resolvedFromIso, null);
    }

    mgr.registerPlugin({
      pluginId: 'sb-native',
      tier: 'sandboxed',
      command: process.execPath,
      args: [serverScript],
      packageRoot: pkgDir,
    });
    if (nativeIso.sandboxAvailable) {
      // Do NOT inject sandboxInfo: exercises native getIsolationStatus() -> resolveOsSandboxSpawn() end-to-end!
      const sbHandle = await mgr.ensureStarted({
        pluginId: 'sb-native',
        workspacePath: ws,
        userConfirmed: true,
      });
      assert.equal(sbHandle.isolationLevel, 'sandboxed');
      assert.equal(sbHandle.sandboxMechanism, nativeIso.sandboxMechanism);
      assert.equal(sbHandle.notice, null);
      await sbHandle.stop();
    } else {
      await assert.rejects(
        mgr.ensureStarted({ pluginId: 'sb-native', workspacePath: ws, userConfirmed: true }),
        /拒绝启动/,
      );
    }

    // R2-P2b: assertPathStrictlyInWorkspaceSync rejects ENOTDIR / non-directory parent (ok.txt/child.txt)
    mgr.registerPlugin({ pluginId: 'bi-enotdir', tier: 'builtin' });
    const bi = await mgr.ensureStarted({ pluginId: 'bi-enotdir', workspacePath: ws });
    assert.throws(() => bi.assertPathInWorkspace('ok.txt/child.txt'), /越界拦截/);

    // 3. R2-P1-3: In-flight ensureStarted cancelled cleanly by concurrent stopPlugin with 0 orphan processes & 0 leaked temp dirs!
    mgr.registerPlugin({
      pluginId: 'race-plugin',
      tier: 'trusted-process',
      command: process.execPath,
      args: [serverScript],
    });
    const startP = mgr.ensureStarted({
      pluginId: 'race-plugin',
      workspacePath: ws,
      userConfirmed: true,
    });
    const stopP = mgr.stopPlugin({ pluginId: 'race-plugin', workspacePath: ws });
    const [startRes] = await Promise.allSettled([startP, stopP]);
    assert.equal(startRes.status, 'rejected', 'concurrent stopPlugin must cancel in-flight ensureStarted');
    assert.match(startRes.reason?.message || '', /取消/);
    assert.equal(mgr.isRunning('race-plugin', ws), false);
    const leftoverTmp = await fs.readdir(tempBaseDir).catch(() => []);
    assert.deepEqual(leftoverTmp, [], 'cancelled startup must leave 0 leaked isolated temp dirs');
  } finally {
    await mgr.closeAll();
  }
  assert.equal(mgr.closed, true);
  await assert.rejects(
    mgr.ensureStarted({ pluginId: 'race-plugin', workspacePath: ws, userConfirmed: true }),
    /已关闭/,
  );

  // 4. R2-P2b: ExtensionCredentials.init() clears initPromise on failure so retry recovers cleanly!
  const vaultRoot = path.join(root, 'retry-vault');
  await fs.mkdir(vaultRoot, { recursive: true });
  const baseCodec = createAesTestCodec();
  const writerVault = new ExtensionCredentials(vaultRoot, baseCodec);
  await writerVault.init();
  await writerVault.set('plugin:retry', 'TOKEN', 'recoverable-secret');

  let failOnce = true;
  const flakyCodec = {
    available: () => true,
    encrypt: v => baseCodec.encrypt(v),
    decrypt(buf) {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient keychain lock');
      }
      return baseCodec.decrypt(buf);
    },
  };
  const retryVault = new ExtensionCredentials(vaultRoot, flakyCodec);
  await retryVault.init();
  assert.equal(retryVault.writable, false);
  assert.ok(retryVault.issue, 'first failed init must report issue');
  await retryVault.init();
  assert.equal(retryVault.writable, true, 'retried init must succeed once transient error clears');
  assert.equal(retryVault.issue, null);
  assert.equal(retryVault.get('plugin:retry', 'TOKEN'), 'recoverable-secret');

  // 5. R2-P1-2: queue.resume (remote) & drainNextQueuedJob (remote trigger) MUST block non-cloudSafe ACP engine!
  const daemonSec = await new TheCodeDaemon({
    dataRoot: path.join(root, 'daemon-r2-queue'),
    port: 0,
    enableDailyBackup: false,
  }).start();
  try {
    const localClient = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemonSec.actualPort}`, token: daemonSec.authToken, origin: 'local' });
    const remoteClient = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemonSec.actualPort}`, token: daemonSec.remoteToken, origin: 'remote' });
    const { workspace } = await localClient.rpc('workspace.upsert', { name: 'R2Q', path: ws });
    const { provider: acpProv } = await localClient.rpc('provider.upsert', {
      name: 'R2 ACP',
      kind: 'acp',
      baseUrl: 'http://127.0.0.1:1/v1',
      wireApi: 'acp',
    });
    const { session: acpSess } = await localClient.rpc('session.create', {
      workspaceId: workspace.id,
      providerId: acpProv.id,
      engineKind: 'acp',
    });

    const job1 = daemonSec.store.enqueueJob({
      sessionId: acpSess.id,
      workspaceId: workspace.id,
      providerId: acpProv.id,
      permissionMode: 'project',
      origin: 'local',
      payload: { text: 'held-acp-task', frozenWorkspacePath: ws, frozenProviderBaseUrl: acpProv.baseUrl },
    });
    daemonSec.store.holdSessionJobs(acpSess.id);

    await assert.rejects(
      remoteClient.rpc('queue.resume', { sessionId: acpSess.id }),
      /严禁手机或云端远程发起/,
    );
    assert.equal(daemonSec.store.getJob(job1.id)?.status, 'held', 'remote queue.resume must keep ACP job held');

    // Direct drainNextQueuedJob triggered from remote origin MUST hold the job rather than starting local ACP!
    daemonSec.store.resumeSessionJobs(acpSess.id);
    const drained = await daemonSec.drainNextQueuedJob(acpSess.id, { triggerOrigin: 'remote' });
    assert.equal(drained, null);
    const afterDrain = daemonSec.store.getJob(job1.id);
    assert.equal(afterDrain?.status, 'held');
    assert.match(afterDrain?.errorText || '', /严禁手机或云端远程发起/);
  } finally {
    await daemonSec.stop();
  }

  // 6. R2-P1-4: SqliteStore.getRecentSessionMessages + light-chat strict alternating hydration (Anthropic-safe!)
  const storeTest = await new SqliteStore(path.join(root, 'sqlite-recent'), { enableDailyBackup: false }).init();
  try {
    const s = storeTest.upsertSession({ id: 'sess-recent', title: 'recent' });
    for (let i = 1; i <= 10; i++) {
      storeTest.upsertMessage(s.id, { id: `m-${i}`, role: i % 2 ? 'user' : 'assistant', kind: 'agentMessage', status: 'completed', text: `msg-${i}` });
    }
    const recent5 = storeTest.getRecentSessionMessages(s.id, { limit: 5 });
    assert.deepEqual(recent5.map(m => m.text), ['msg-6', 'msg-7', 'msg-8', 'msg-9', 'msg-10']);
  } finally {
    storeTest.close();
  }

  // Verify TheCodeDaemon light-chat hydration on >90 messages + dirty roles/statuses sends strictly alternating newest history!
  const capturedBodies = [];
  const strictAnthropicServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      capturedBodies.push(parsed);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'strict-ok' } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    });
  });
  await new Promise(resolve => strictAnthropicServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => strictAnthropicServer.close(resolve)));
  const strictPort = strictAnthropicServer.address().port;

  const daemonHydrate = await new TheCodeDaemon({
    dataRoot: path.join(root, 'daemon-r2-hydrate'),
    port: 0,
    deltaFlushMs: 20,
    enableDailyBackup: false,
  }).start();
  try {
    const c = new DaemonClient({ baseUrl: `http://127.0.0.1:${daemonHydrate.actualPort}`, token: daemonHydrate.authToken, origin: 'local' });
    const { workspace } = await c.rpc('workspace.upsert', { name: 'HydW', path: ws });
    const { provider } = await c.rpc('provider.upsert', {
      name: 'Strict Anthropic',
      kind: 'anthropic',
      baseUrl: `http://127.0.0.1:${strictPort}/v1`,
      wireApi: 'anthropic',
      defaultModel: 'claude-test',
    });
    const { session } = await c.rpc('session.create', {
      workspaceId: workspace.id,
      providerId: provider.id,
      engineKind: 'light-chat',
    });

    // Seed 50 completed pairs (100 messages) + leading assistant + failed turn + inProgress assistant + trailing orphan user!
    daemonHydrate.store.upsertMessage(session.id, { id: 'lead-a', role: 'assistant', kind: 'agentMessage', status: 'completed', text: 'leading-assistant' });
    for (let i = 1; i <= 50; i++) {
      daemonHydrate.store.upsertMessage(session.id, { id: `u-${i}`, role: 'user', kind: 'userMessage', status: 'completed', text: `user-${i}` });
      daemonHydrate.store.upsertMessage(session.id, { id: `a-${i}`, role: 'assistant', kind: 'agentMessage', status: 'completed', text: `asst-${i}` });
    }
    daemonHydrate.store.upsertTurn({ id: 'turn-failed', sessionId: session.id, status: 'failed' });
    daemonHydrate.store.upsertMessage(session.id, { id: 'u-fail', turnId: 'turn-failed', role: 'user', kind: 'userMessage', status: 'completed', text: 'failed-q' });
    daemonHydrate.store.upsertMessage(session.id, { id: 'a-partial', turnId: 'turn-failed', role: 'assistant', kind: 'agentMessage', status: 'inProgress', text: 'partial-a' });
    daemonHydrate.store.upsertMessage(session.id, { id: 'u-orphan', role: 'user', kind: 'userMessage', status: 'completed', text: 'trailing-orphan-user' });

    await c.rpc('session.send', { sessionId: session.id, text: 'latest-question' });
    await waitUntil(async () => (await c.rpc('session.get', { sessionId: session.id })).session.status === 'idle', 4000);

    assert.equal(capturedBodies.length, 1);
    const sent = capturedBodies[0].messages;
    assert.ok(sent.length >= 3 && sent.length <= 40, `expected bounded messages, got ${sent.length}`);
    assert.equal(sent[0].role, 'user', 'first message MUST be user');
    assert.equal(sent[sent.length - 1].role, 'user', 'last message MUST be user');
    assert.equal(sent[sent.length - 1].content, 'latest-question');
    for (let i = 1; i < sent.length; i++) {
      assert.notEqual(sent[i].role, sent[i - 1].role, `messages[${i - 1}] and messages[${i}] must strictly alternate`);
    }
    assert.ok(sent.some(m => m.content === 'user-50') && sent.some(m => m.content === 'asst-50'), 'must hydrate newest messages from tail');
    assert.ok(!sent.some(m => m.content === 'user-1'), 'must NOT hydrate stale oldest messages');
    assert.ok(!sent.some(m => m.content === 'failed-q' || m.content === 'partial-a' || m.content === 'trailing-orphan-user' || m.content === 'leading-assistant'));
  } finally {
    await daemonHydrate.stop();
  }

  // 7. R2-P2c: LightChatAdapter TTFB timeout fires cleanly when server accepts connection but never sends response headers!
  const openSockets = new Set();
  const ttfbHangServer = http.createServer((req, res) => {
    openSockets.add(res.socket);
    res.socket.on('close', () => openSockets.delete(res.socket));
    // Intentionally never write headers!
  });
  await new Promise(resolve => ttfbHangServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const sock of openSockets) { try { sock.destroy(); } catch {} }
    return new Promise(resolve => ttfbHangServer.close(resolve));
  });
  const ttfbPort = ttfbHangServer.address().port;
  const lcTtfb = new LightChatAdapter({
    id: 'lc-ttfb',
    provider: { baseUrl: `http://127.0.0.1:${ttfbPort}/v1`, wireApi: 'openai-chat', defaultModel: 'm1' },
    streamIdleTimeoutMs: 120,
  });
  await lcTtfb.start();
  const { externalThreadId: ttfbTid } = await lcTtfb.ensureSession();
  const ttfbResult = await new Promise(resolve => {
    lcTtfb.once('turnCompleted', resolve);
    void lcTtfb.startTurn({ externalThreadId: ttfbTid, text: 'wait-headers' });
  });
  assert.equal(ttfbResult.status, 'failed');
  assert.match(ttfbResult.error || '', /超时/);
  await lcTtfb.stop();

  // 8. R2-P2d: AcpAdapter 250ms exit fallback settles promptly even when a grandchild keeps stdout pipe open!
  const leakyPipeScript = path.join(root, 'leaky-pipe-acp.mjs');
  await fs.writeFile(leakyPipeScript, `
import readline from 'node:readline';
import os from 'node:os';
import { spawn } from 'node:child_process';
const rl = readline.createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', l => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.method === 'initialize') { send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } }); return; }
  if (m.method === 'session/new') { send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-leak' } }); return; }
  if (m.method === 'session/prompt') {
    const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], {
      cwd: os.tmpdir(),
      stdio: ['ignore', process.stdout, 'ignore'],
      windowsHide: true,
    });
    process.stderr.write('GC_PID=' + gc.pid + '\\n');
    gc.unref();
    process.exit(2);
  }
});
`, 'utf8');
  const acpPipe = new AcpAdapter({
    id: 'acp-pipe-fallback',
    workspacePath: ws,
    dataRoot: path.join(root, 'acp-pipe-data'),
    preset: 'custom-acp',
    command: process.execPath,
    args: [leakyPipeScript],
  });
  let gcPid = null;
  acpPipe.on('diagnostic', msg => {
    const match = /GC_PID=(\d+)/.exec(String(msg));
    if (match) gcPid = Number(match[1]);
  });
  try {
    await acpPipe.start();
    const { externalThreadId: lsid } = await acpPipe.ensureSession({ permissionMode: 'project' });
    const t0 = Date.now();
    const closedP = new Promise(resolve => acpPipe.once('closed', resolve));
    await acpPipe.startTurn({ externalThreadId: lsid, text: 'trigger-exit' });
    const closedReason = await closedP;
    const elapsed = Date.now() - t0;
    assert.match(String(closedReason), /已退出/);
    assert.ok(elapsed < 1800, `250ms exit fallback should settle well before 3s grandchild exits (took ${elapsed}ms)`);
  } finally {
    await acpPipe.stop().catch(() => {});
    if (gcPid) { try { process.kill(gcPid, 'SIGKILL'); } catch {} }
  }

  // 9. R2-P2e: EnginePool constructor normalizes options.acpConfigs keys with trim().toLowerCase()!
  const normPool = new EnginePool({
    dataRoot: path.join(root, 'pool-norm'),
    acpConfigs: {
      '  OpenCode  ': { command: 'oc-custom', args: ['acp'] },
      '  Prov-MixCase ': { command: 'mix-custom', args: ['--acp'] },
    },
  });
  try {
    assert.equal(normPool.acpConfigs.has('opencode'), true);
    assert.equal(normPool.acpConfigs.has('prov-mixcase'), true);
    assert.equal(normPool.acpConfigs.get('opencode')?.command, 'oc-custom');
    assert.equal(normPool.acpConfigs.get('prov-mixcase')?.command, 'mix-custom');
    normPool.unregisterAcpConfig('  OPENCODE ');
    assert.equal(normPool.acpConfigs.has('opencode'), false);
  } finally {
    await normPool.closeAll();
  }
});
