// Real dedicated engine, disposable profile, fake key, no turn/start or model call.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentHost, CLIENT_ROOT } from '../src/agent-host.mjs';

const testRoot = path.join(CLIENT_ROOT, 'test-results');
await fs.mkdir(testRoot, { recursive: true });
const root = await fs.mkdtemp(path.join(testRoot, 'engine-smoke-'));
const host = await new AgentHost({ runtimeRoot: root }).init();
try {
  await host.invoke('configure', { baseUrl: 'https://relay.example/v1', model: 'smoke-model', workspacePath: path.join(root, 'workspace'), apiKey: 'fake-smoke-key-no-model-call' });
  await host.invoke('saveRules', { revision: 0, globalRules: '只使用核实的事实', projectRules: '这是可丢弃的引擎检查项目', personalization: '使用中文' });
  await host.invoke('saveMemory', { revision: 1, scope: 'project', text: '这条记忆只用于假凭据协议检查' });
  await host.invoke('connect');
  assert.equal(host.state().phase, 'ready');
  // Probe the engine directly, bypassing the host method whitelist. This must
  // reject before any upstream account login/config/import handler can run.
  for (const method of ['account/login/start', 'config/value/write', 'externalAgentConfig/detect']) {
    const reply = await new Promise((resolve, reject) => {
      const id = `smoke-${method}`;
      const timer = setTimeout(() => { host.rpc.child.stdout.off('data', read); reject(new Error('Engine policy probe timed out')); }, 5000);
      let buffer = '';
      function read(chunk) {
        buffer += chunk.toString();
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          const message = JSON.parse(line);
          if (message.id === id) { clearTimeout(timer); host.rpc.child.stdout.off('data', read); resolve(message); }
        }
      }
      host.rpc.child.stdout.on('data', read);
      host.rpc.send({ id, method, params: method === 'account/login/start' ? { type: 'chatgpt' } : {} });
    });
    assert.ok(reply.error, `${method} must be rejected`);
    assert.equal(reply.error.code, -32601);
  }
  await host.invoke('newThread');
  const threadId = host.state().activeThread;
  assert.ok(threadId);
  await host.invoke('resumeThread', { threadId });
  // A context change must cold-resume the same real thread, not silently keep
  // the old developerInstructions in an already-loaded engine session.
  const oldChild = host.rpc.child;
  await host.invoke('saveRules', { revision: 2, globalRules: '只使用可验证事实', projectRules: '更新后的可丢弃规则', personalization: '中文简洁说明' });
  assert.equal(host.state().contextPending, true);
  await host.invoke('resumeThread', { threadId });
  assert.notEqual(host.rpc.child, oldChild);
  assert.equal(host.state().contextPending, false);
  await host.invoke('disconnect');
  await host.invoke('connect');
  await host.invoke('resumeThread', { threadId });
  assert.equal(host.state().activeThread, threadId);
  assert.equal(host.state().items.length, 0);
  assert.equal(await fs.stat(path.join(host.state().profileRoot, 'auth.json')).then(() => true, () => false), false);
  console.log(JSON.stringify({ result: 'passed', engine: host.state().engineIdentity, initialize: true, threadStart: true, threadResume: true, resumeAfterEngineRestart: true, localContextAcceptedOnStartAndColdResume: true, accountAndConfigMethodsDenied: true, modelCalls: 0, existingCredentialsRead: false }, null, 2));
} finally {
  await host.close();
  const relative = path.relative(testRoot, root);
  if (relative.startsWith('engine-smoke-') && !relative.includes(path.sep)) await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
