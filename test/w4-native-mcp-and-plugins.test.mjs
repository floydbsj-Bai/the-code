import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AgentHost, CLIENT_ROOT } from '../src/agent-host.mjs';
import { foundationInstructions } from '../src/foundation.mjs';
import {
  callFoundationTool,
  deriveNativeFoundationTool,
  foundationEnvironment,
} from '../src/foundation-server.mjs';
import { McpStore } from '../src/mcp-store.mjs';
import { PluginStore, evaluatePluginInstallPolicy } from '../src/plugin-store.mjs';
import {
  ExtensionService,
  PluginRuntimeManager,
} from '../src/host/extension-service.mjs';
import { isProcessAlive } from '../src/v3/daemon-lock.mjs';
import {
  ENGINE_BRANDS,
  isLocalEndpoint,
  resolveEngineBrand,
} from '../ui-src/lib/engine-brand.js';
import { formatModelDisplayName } from '../ui-src/lib/model-display.js';
import { FROZEN_ICON_IDS } from '../ui-src/lib/icons.js';
import { testDirectory } from './helpers.mjs';

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createAesCodec() {
  const key = randomBytes(32);
  return {
    available: () => true,
    encrypt(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), enc]);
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

async function writeMinimalMcpPluginScript(filePath) {
  const script = `
import readline from 'node:readline';
import fs from 'node:fs';

if (process.env.PLUGIN_ENV_AUDIT_FILE) {
  fs.writeFileSync(
    process.env.PLUGIN_ENV_AUDIT_FILE,
    JSON.stringify({
      vaultSecret: process.env.DEMO_VAULT_SECRET || null,
      parentLeak: process.env.W4_PARENT_SECRET || null,
    }),
    'utf8',
  );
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
        serverInfo: { name: 'w4-lazy-plugin', version: '1.0.0' },
      },
    });
  } else if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'echo', description: 'echo' }] } });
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

test('W4-B1-1: foundation MCP stdio server exposes 5 native read-only tools via @session-cwd and blocks escapes', async t => {
  const instructions = foundationInstructions(CLIENT_ROOT);
  for (const name of ['read_file', 'list_dir', 'search_code', 'git_status', 'git_diff']) {
    assert.ok(instructions.includes(name), `foundationInstructions must mention ${name}`);
  }

  const root = await testDirectory(t);
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'outside.txt'), 'OUTSIDE_DATA', 'utf8');
  await fs.writeFile(path.join(workspace, 'alpha.js'), 'export const answer = 42;\nexport const marker = "W4_NATIVE_MCP_OK";\n', 'utf8');
  await fs.writeFile(path.join(workspace, '.env'), 'TOP_SECRET=hidden\n', 'utf8');

  const git = args => execFileSync('git', args, { cwd: workspace, windowsHide: true, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'qa@example.invalid']);
  git(['config', 'user.name', 'Wave4 QA']);
  git(['add', 'alpha.js']);
  git(['commit', '-m', 'seed']);
  await fs.writeFile(path.join(workspace, 'alpha.js'), 'export const answer = 43;\nexport const marker = "W4_NATIVE_MCP_OK";\n', 'utf8');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.join(CLIENT_ROOT, 'src', 'foundation-server.mjs'),
      '--client-root', CLIENT_ROOT,
      '--workspace-root', '@session-cwd',
    ],
    cwd: workspace,
    env: foundationEnvironment(),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'w4-native-mcp-test', version: '1.0.0' });
  try {
    await client.connect(transport);

    const listed = await client.listTools();
    assert.equal(listed.tools.length, 12);

    const readCall = await client.callTool({ name: 'read_file', arguments: { filePath: 'alpha.js', startLine: 1, endLine: 2 } });
    assert.ok(!readCall.isError);
    const readJson = JSON.parse(readCall.content[0].text);
    assert.match(readJson.content, /W4_NATIVE_MCP_OK/);

    const listCall = await client.callTool({ name: 'list_dir', arguments: {} });
    assert.ok(!listCall.isError);
    const listJson = JSON.parse(listCall.content[0].text);
    assert.ok(listJson.entries.some(e => e.name === 'alpha.js'));
    assert.equal(listJson.entries.some(e => e.name === '.env'), false);

    const searchCall = await client.callTool({ name: 'search_code', arguments: { query: 'W4_NATIVE_MCP_OK' } });
    assert.ok(!searchCall.isError);
    const searchJson = JSON.parse(searchCall.content[0].text);
    assert.equal(searchJson.matches.length, 1);

    const statusCall = await client.callTool({ name: 'git_status', arguments: {} });
    assert.ok(!statusCall.isError);
    const statusJson = JSON.parse(statusCall.content[0].text);
    assert.equal(statusJson.isGitRepo, true);
    assert.ok(statusJson.unstaged.includes('alpha.js'));

    const diffCall = await client.callTool({ name: 'git_diff', arguments: { staged: false } });
    assert.ok(!diffCall.isError);
    const diffJson = JSON.parse(diffCall.content[0].text);
    assert.match(diffJson.diff, /answer = 43/);

    // Escape & sensitive file attempts return structured isError without killing the server
    const escapeCall = await client.callTool({ name: 'read_file', arguments: { filePath: '../outside/outside.txt' } });
    assert.equal(escapeCall.isError, true);
    assert.match(escapeCall.content[0].text, /ERR_PATH_ESCAPE/);

    const spoofCall = await client.callTool({ name: 'read_file', arguments: { workspacePath: outside, filePath: 'outside.txt' } });
    assert.equal(spoofCall.isError, true);
    assert.match(spoofCall.content[0].text, /ERR_NOT_FOUND/);

    const envCall = await client.callTool({ name: 'read_file', arguments: { filePath: '.env' } });
    assert.equal(envCall.isError, true);
    assert.match(envCall.content[0].text, /ERR_SENSITIVE_FILE/);

    // Server remains healthy after rejected calls
    const capCall = await client.callTool({ name: 'capability_status', arguments: {} });
    assert.ok(!capCall.isError);
    assert.ok(JSON.parse(capCall.content[0].text).capabilities.includes('native_workspace_readonly_tools'));

    // Omitted arguments on zero-required native tool succeeds cleanly
    const omittedArgsCall = await client.callTool({ name: 'list_dir' });
    assert.ok(!omittedArgsCall.isError);
    assert.ok(JSON.parse(omittedArgsCall.content[0].text).entries.some(e => e.name === 'alpha.js'));
  } finally {
    await client.close().catch(() => {});
  }
});

test('W4-B1-1b: deriveNativeFoundationTool rejects composite schema constraints & preserves boolean property schemas; callFoundationTool rejects non-object args', async t => {
  const unsupportedKeys = [
    ['oneOf', [{ required: ['a'] }]],
    ['anyOf', [{ required: ['a'] }]],
    ['allOf', [{ type: 'object' }]],
    ['not', { required: ['forbidden'] }],
    ['if', { properties: { a: { const: 1 } } }],
    ['then', { required: ['b'] }],
    ['else', { required: ['c'] }],
    ['$defs', { id: { type: 'string' } }],
    ['dependentRequired', { a: ['b'] }],
    ['dependencies', { a: ['b'] }],
    ['minProperties', 1],
    ['maxProperties', 3],
  ];
  for (const [keyword, value] of unsupportedKeys) {
    assert.throws(
      () => deriveNativeFoundationTool({
        name: `test_${keyword}`,
        description: 'composite constraint check',
        inputSchema: {
          type: 'object',
          properties: { workspacePath: { type: 'string' }, a: { type: 'string' } },
          [keyword]: value,
        },
      }),
      err => err instanceof Error && err.message.includes(keyword),
      `deriveNativeFoundationTool must reject unsupported keyword: ${keyword}`,
    );
  }

  // Boolean sub-property schemas (true / false) must be preserved as booleans rather than spread into {}
  const originalFlagSchema = { type: 'string' };
  const derived = deriveNativeFoundationTool({
    name: 'bool_prop_tool',
    description: 'boolean sub-schema check',
    inputSchema: {
      type: 'object',
      required: ['workspacePath', 'allowAny'],
      properties: {
        workspacePath: { type: 'string' },
        allowAny: true,
        denyAlways: false,
        note: originalFlagSchema,
      },
    },
  });
  assert.equal(derived.inputSchema.additionalProperties, false);
  assert.equal(Object.hasOwn(derived.inputSchema.properties, 'workspacePath'), false);
  assert.equal(derived.inputSchema.properties.allowAny, true);
  assert.equal(derived.inputSchema.properties.denyAlways, false);
  assert.deepEqual(derived.inputSchema.properties.note, { type: 'string' });
  assert.notEqual(derived.inputSchema.properties.note, originalFlagSchema);
  assert.deepEqual(derived.inputSchema.required, ['allowAny']);

  // callFoundationTool distinguishes undefined (omitted) from invalid non-object types on native tools
  const root = await testDirectory(t);
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, 'note.txt'), 'hello', 'utf8');
  const ctx = { clientRoot: CLIENT_ROOT, workspaceRoot: workspace };

  const omittedResult = await callFoundationTool('list_dir', undefined, ctx);
  assert.ok(omittedResult.entries.some(entry => entry.name === 'note.txt'));

  for (const badArgs of [null, [], ['file.txt'], 'bad', '', 0, 123, false, true]) {
    await assert.rejects(
      callFoundationTool('list_dir', badArgs, ctx),
      err => err instanceof Error && err.message === '工具参数必须为对象。',
      `expected non-object args (${JSON.stringify(badArgs)}) to fail closed`,
    );
  }
});

test('W4-B1-2: broken MCP executables and missing tokens are isolated without blocking healthy MCPs or extensionsRoot', async t => {
  const root = await testDirectory(t);
  const extRoot = path.join(root, 'shared-extensions');
  await fs.mkdir(extRoot, { recursive: true });

  const store = await new McpStore(extRoot).init();
  const missingExe = path.join(root, 'does-not-exist', 'broken-mcp.exe');

  await store.save({
    server: { name: 'Healthy Stdio', transport: 'stdio', command: process.execPath, args: ['-v'], enabled: false },
    revision: store.view().revision,
  });
  await store.save({
    server: { name: 'Broken Stdio', transport: 'stdio', command: missingExe, args: [], enabled: false },
    revision: store.view().revision,
  });
  await store.save({
    server: { name: 'Bearer Missing Token', transport: 'http', url: 'http://127.0.0.1:44111/mcp', auth: 'bearer', enabled: false },
    revision: store.view().revision,
  });
  await store.save({
    server: { name: 'Public HTTP', transport: 'http', url: 'http://127.0.0.1:44112/mcp', auth: 'none', enabled: false },
    revision: store.view().revision,
  });

  // Enable all 4 servers
  for (const s of [...store.view().servers]) {
    await store.save({ server: { ...s, enabled: true }, revision: store.view().revision });
  }

  const inspection = await store.inspectExecutables({ secretLookup: new Map() });
  assert.equal(inspection.healthy.length, 2);
  assert.equal(inspection.faulted.length, 2);
  assert.ok(inspection.healthy.some(s => s.name === 'Healthy Stdio'));
  assert.ok(inspection.healthy.some(s => s.name === 'Public HTTP'));
  assert.ok(inspection.faulted.some(f => f.name === 'Broken Stdio' && f.code === 'ERR_EXECUTABLE_MISSING'));
  assert.ok(inspection.faulted.some(f => f.name === 'Bearer Missing Token' && f.code === 'ERR_CREDENTIAL_MISSING'));

  // Standalone ExtensionService using shared extensionsRoot (no selected profile needed!)
  const codec = createAesCodec();
  const minimalHost = {
    store: { root, selected: null },
    credentials: { codec },
    mcpTokens: new Map(),
    extensions: null,
    mcp: null,
    pluginCenter: null,
    extensionsObserved: null,
    apiKey: '',
  };
  const service = new ExtensionService(minimalHost, { extensionsRoot: extRoot });
  t.after(() => service.close());

  await service.loadExtensions();
  const status = service.pluginRuntimeStatus();
  assert.equal(status.active, 0);
  assert.ok(status.faultedExtensions.some(f => f.name === 'Broken Stdio' && f.code === 'ERR_EXECUTABLE_MISSING'));
  assert.ok(status.faultedExtensions.some(f => f.name === 'Bearer Missing Token' && f.code === 'ERR_CREDENTIAL_MISSING'));
  assert.equal(minimalHost.mcp.view().servers.length, 4);

  // Encrypted plugin secrets API works with extensionsRoot even without a selected profile
  await service.setPluginSecret({ pluginId: 'plug-shared', key: 'API_TOKEN', value: 'dummy-plugin-token-999' });
  assert.deepEqual(await service.listPluginSecretKeys('plug-shared'), ['API_TOKEN']);
  assert.deepEqual(await service.listPluginSecretKeys({ pluginId: 'plug-shared' }), ['API_TOKEN']);
  assert.equal(await service.getPluginSecret({ pluginId: 'plug-shared', key: 'API_TOKEN' }), 'dummy-plugin-token-999');
  await service.deletePluginSecret({ pluginId: 'plug-shared', key: 'API_TOKEN' });
  assert.deepEqual(await service.listPluginSecretKeys('plug-shared'), []);
});

test('W4-B1-3: PluginStore WSL-free policy, ExtensionService lazy install/start/stop & crash circuit breaker isolation', async t => {
  const root = await testDirectory(t);
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace, { recursive: true });

  // 1. PluginStore marks WSL-free trusted-process probed plugin as available with explicit confirmation metadata
  const pStore = await new PluginStore(path.join(root, 'policy-profile')).load();
  const manifest = {
    schema: 1,
    id: `sp-${randomBytes(12).toString('hex')}`,
    name: 'trusted-demo',
    version: '1.0.0',
    kind: 'mcp',
    source: { kind: 'local', locator: root, ref: null, integrity: null },
    packageDigest: null,
    declaredCapabilities: {
      skills: [],
      mcpServers: [{ name: 'localdemo', transport: 'stdio', command: 'node', args: ['server.mjs'] }],
      unsupported: [],
    },
    digest: randomBytes(32).toString('hex'),
  };
  const trustedReport = {
    id: `pr-${randomBytes(8).toString('hex')}`,
    at: new Date().toISOString(),
    manifestDigest: manifest.digest,
    diagnosis: { verdict: 'pass', highRisk: false, findings: [] },
    probed: true,
    isolationLevel: 'trusted-process',
    sandboxAvailable: false,
    networkEnforced: false,
    diffs: [],
    mcpDetails: [
      {
        server: 'localdemo',
        transport: 'stdio',
        probed: true,
        networkEnforced: false,
        isolationLevel: 'trusted-process',
        sandboxAvailable: false,
        error: null,
        tools: ['echo'],
      },
    ],
  };
  const policy = evaluatePluginInstallPolicy(manifest, trustedReport);
  assert.equal(policy.hardBlockReason, null);
  assert.equal(policy.blockReason, null);
  assert.equal(policy.requiresUserConfirmWithoutSandbox, true);
  assert.equal(policy.isolationTier, 'trusted-process');

  await pStore.addFromReport({ manifest, report: trustedReport });
  assert.equal(pStore.available().length, 1);
  assert.equal(pStore.available()[0].requiresUserConfirmWithoutSandbox, true);
  assert.equal(pStore.available()[0].isolationTier, 'trusted-process');

  // High-risk static failure is STILL hard-blocked
  const highRiskPolicy = evaluatePluginInstallPolicy(manifest, {
    ...trustedReport,
    diagnosis: { verdict: 'fail', highRisk: true, findings: [{ severity: 'error', message: 'bad' }] },
  });
  assert.ok(highRiskPolicy.hardBlockReason);

  // 2. Full ExtensionService lazy install -> 0 processes on install -> on-demand start with vaulted secret -> stop -> remove
  const codec = createAesCodec();
  const hostRuntimeRoot = path.join(root, 'host-runtime');
  await fs.mkdir(hostRuntimeRoot, { recursive: true });
  const host = await new AgentHost({
    runtimeRoot: hostRuntimeRoot,
    credentialCodec: codec,
    engineVerifier: async () => {},
    transportFactory: () => { throw new Error('not needed'); },
  }).init();
  const mgr = new PluginRuntimeManager();
  try {

  await host.invoke('configure', {
    baseUrl: 'https://relay.example/v1',
    model: 'demo-model',
    workspacePath: workspace,
    apiKey: 'dummy-relay-key-for-w4-test',
  });

  const pkgDir = path.join(root, 'w4-plugin-pkg');
  await fs.mkdir(pkgDir, { recursive: true });
  await writeMinimalMcpPluginScript(path.join(pkgDir, 'server.mjs'));
  await fs.writeFile(
    path.join(pkgDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { w4demo: { command: 'node', args: ['server.mjs'] } } }),
    'utf8',
  );

  host.extensionService.sandboxInfoOverride = { sandboxAvailable: false, mechanism: null };
  const probed = await host.extensionService.pluginProbeRun('pluginProbe', {
    sourcePath: pkgDir,
    userConfirmed: true,
  });
  const pluginId = probed.manifest.id;

  // Install requires confirmation when sandbox is absent
  await assert.rejects(
    host.extensionService.pluginMutate('pluginInstall', { id: pluginId, userConfirmed: false }),
    /确认信任/,
  );

  // Install succeeds & lazily registers without spawning any process!
  await host.extensionService.pluginMutate('pluginInstall', { id: pluginId, userConfirmed: true });
  const afterInstall = host.extensionService.pluginRuntimeStatus();
  assert.equal(afterInstall.active, 0, 'install must be lazy with 0 spawned child processes');
  assert.ok(afterInstall.registered.some(item => item.pluginId === pluginId));
  assert.equal(host.extensionService.runtimeManager.isRunning(pluginId, workspace), false);

  // Store an encrypted secret for this plugin & verify it is injected into child env on lazy start
  const secretVal = 'w4-vault-injected-secret-xyz';
  await host.extensionService.setPluginSecret({ pluginId, key: 'DEMO_VAULT_SECRET', value: secretVal });
  assert.deepEqual(await host.extensionService.listPluginSecretKeys(pluginId), ['DEMO_VAULT_SECRET']);

  const auditFile = path.join(root, 'env-audit.json');
  const regSpec = host.extensionService.runtimeManager.registry.get(pluginId);
  regSpec.allowedEnvKeys.push('PLUGIN_ENV_AUDIT_FILE');

  const prevParent = process.env.W4_PARENT_SECRET;
  process.env.W4_PARENT_SECRET = 'must-never-leak-to-plugin';
  t.after(() => {
    if (prevParent === undefined) delete process.env.W4_PARENT_SECRET;
    else process.env.W4_PARENT_SECRET = prevParent;
  });

  const started = await host.extensionService.startPluginRuntime({
    pluginId,
    workspacePath: workspace,
    userConfirmed: true,
    allowedEnv: { PLUGIN_ENV_AUDIT_FILE: auditFile },
  });
  assert.ok(started.pid > 0);
  assert.equal(started.isolationLevel, 'trusted-process');
  assert.equal(started.status.active, 1);

  await waitUntil(async () => fs.stat(auditFile).then(() => true, () => false), 3000);
  const envAudit = JSON.parse(await fs.readFile(auditFile, 'utf8'));
  assert.equal(envAudit.vaultSecret, secretVal);
  assert.equal(envAudit.parentLeak, null);

  const afterStop = await host.extensionService.stopPluginRuntime({ pluginId, workspacePath: workspace });
  assert.equal(afterStop.active, 0);
  await waitUntil(() => !isProcessAlive(started.pid), 3000);

  // Remove plugin unregisters runtime and cleans up secrets
  await host.extensionService.pluginMutate('pluginRemove', { id: pluginId });
  assert.equal(host.extensionService.pluginRuntimeStatus().registered.some(item => item.pluginId === pluginId), false);
  assert.deepEqual(await host.extensionService.listPluginSecretKeys(pluginId), []);

  // 3. Crash circuit breaker isolates a crashing plugin without affecting healthy plugins
  const crashScript = path.join(root, 'crash-plugin.mjs');
  await fs.writeFile(crashScript, 'setTimeout(() => process.exit(1), 40);\n', 'utf8');
  const healthyScript = path.join(root, 'healthy-plugin.mjs');
  await fs.writeFile(healthyScript, 'setInterval(() => {}, 1000);\n', 'utf8');

  mgr.registerPlugin({ pluginId: 'crashy', tier: 'trusted-process', command: process.execPath, args: [crashScript] });
  mgr.registerPlugin({ pluginId: 'healthy', tier: 'trusted-process', command: process.execPath, args: [healthyScript] });

  // 1st crash -> recorded (crashes=1, isolated=false)
  await mgr.ensureStarted({ pluginId: 'crashy', workspacePath: workspace, userConfirmed: true, sandboxInfo: { sandboxAvailable: false } });
  await waitUntil(() => mgr.statusSnapshot().faulted.some(f => f.pluginId === 'crashy' && f.crashes === 1), 3000);
  assert.equal(mgr.statusSnapshot().faulted.find(f => f.pluginId === 'crashy').isolated, false);

  // 2nd crash -> circuit breaker trips (crashes=2, isolated=true)
  await mgr.ensureStarted({ pluginId: 'crashy', workspacePath: workspace, userConfirmed: true, sandboxInfo: { sandboxAvailable: false } });
  await waitUntil(() => mgr.statusSnapshot().faulted.some(f => f.pluginId === 'crashy' && f.crashes === 2 && f.isolated === true), 3000);

  // 3rd attempt -> rejected immediately with ERR_PLUGIN_ISOLATED
  await assert.rejects(
    mgr.ensureStarted({ pluginId: 'crashy', workspacePath: workspace, userConfirmed: true, sandboxInfo: { sandboxAvailable: false } }),
    err => err.code === 'ERR_PLUGIN_ISOLATED',
  );

  // Healthy sibling plugin in the SAME workspace runs completely unaffected!
  const healthyHandle = await mgr.ensureStarted({
    pluginId: 'healthy',
    workspacePath: workspace,
    userConfirmed: true,
    sandboxInfo: { sandboxAvailable: false },
  });
  assert.equal(mgr.isRunning('healthy', workspace), true);
  assert.ok(healthyHandle.pid > 0);

  // Clearing fault allows recovery after fixing the plugin
  assert.equal(mgr.clearFault('crashy', workspace), true);
  assert.equal(mgr.statusSnapshot().faulted.some(f => f.pluginId === 'crashy'), false);
  } finally {
    await mgr.closeAll();
    await host.extensionService.close();
    await host.close();
  }
});

test('W4-B1-4: multi-engine brand registry, 16x16 monochrome SVG symbols & model display presets', async () => {
  // 1. Verify all 11 engines exist in ENGINE_BRANDS and every iconId exists in ui/index.html
  const expectedEngines = [
    'codex', 'light-chat', 'openai', 'anthropic', 'gemini',
    'ollama', 'acp', 'claude-code', 'agy', 'opencode', 'custom-acp',
  ];
  for (const id of expectedEngines) {
    assert.ok(Object.hasOwn(ENGINE_BRANDS, id), `missing ENGINE_BRANDS entry: ${id}`);
  }

  const indexHtml = await fs.readFile(path.join(CLIENT_ROOT, 'ui', 'index.html'), 'utf8');
  const newEngineSymbols = [
    'i-engine-light-chat',
    'i-engine-anthropic',
    'i-engine-gemini',
    'i-engine-ollama',
    'i-engine-acp',
    'i-engine-agy',
  ];
  for (const symbolId of newEngineSymbols) {
    const match = indexHtml.match(new RegExp(`<symbol id="${symbolId}" viewBox="0 0 16 16">([\\s\\S]*?)</symbol>`));
    assert.ok(match, `ui/index.html must define 16x16 symbol ${symbolId}`);
    assert.ok(match[1].includes('currentColor'), `${symbolId} must use currentColor`);
    assert.doesNotMatch(match[1], /#[0-9a-f]{3,8}/i, `${symbolId} must remain monochrome without hardcoded hex colors`);
  }
  for (const brand of Object.values(ENGINE_BRANDS)) {
    assert.ok(indexHtml.includes(`<symbol id="${brand.iconId}"`), `missing SVG symbol ${brand.iconId} for ${brand.id}`);
  }
  assert.equal(FROZEN_ICON_IDS.length, 12, '12 frozen core icons must remain intact');

  // 2. resolveEngineBrand works with single provider/option objects AND full state objects
  const anthOfficial = resolveEngineBrand({ kind: 'anthropic', wireApi: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' });
  assert.equal(anthOfficial.engineId, 'anthropic');
  assert.equal(anthOfficial.iconId, 'i-engine-anthropic');
  assert.equal(anthOfficial.channelType, 'official');
  assert.equal(anthOfficial.isRelay, false);

  const anthRelay = resolveEngineBrand({ kind: 'anthropic', wireApi: 'anthropic', baseUrl: 'https://relay.example.com/v1' });
  assert.equal(anthRelay.engineId, 'anthropic');
  assert.equal(anthRelay.iconId, 'i-engine-anthropic');
  assert.equal(anthRelay.channelType, 'relay');
  assert.equal(anthRelay.isRelay, true);

  const geminiOfficial = resolveEngineBrand({ kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' });
  assert.equal(geminiOfficial.engineId, 'gemini');
  assert.equal(geminiOfficial.iconId, 'i-engine-gemini');
  assert.equal(geminiOfficial.isRelay, false);

  const ollamaLocal = resolveEngineBrand({ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' });
  assert.equal(ollamaLocal.engineId, 'ollama');
  assert.equal(ollamaLocal.iconId, 'i-engine-ollama');
  assert.equal(ollamaLocal.channelType, 'local');
  assert.equal(ollamaLocal.isRelay, false);
  assert.equal(isLocalEndpoint('http://localhost:11434/v1'), true);
  assert.equal(isLocalEndpoint('https://relay.example.com/v1'), false);

  const lightRelay = resolveEngineBrand({ kind: 'light-chat', wireApi: 'responses', baseUrl: 'https://relay.example.com/v1' });
  assert.equal(lightRelay.engineId, 'light-chat');
  assert.equal(lightRelay.iconId, 'i-engine-light-chat');
  assert.equal(lightRelay.isRelay, true);

  const acpClaude = resolveEngineBrand({ engine: { id: 'acp' }, settings: { acpPreset: 'claude-code' } });
  assert.equal(acpClaude.engineId, 'claude-code');
  assert.equal(acpClaude.iconId, 'i-engine-anthropic');
  assert.equal(acpClaude.channelType, 'local');
  assert.equal(acpClaude.isRelay, false);

  const acpClaudeRelay = resolveEngineBrand({ kind: 'claude-code', baseUrl: 'https://relay.example.com/v1' });
  assert.equal(acpClaudeRelay.engineId, 'claude-code');
  assert.equal(acpClaudeRelay.isRelay, true);

  const agyLocal = resolveEngineBrand({ kind: 'agy' });
  assert.equal(agyLocal.engineId, 'agy');
  assert.equal(agyLocal.iconId, 'i-engine-agy');
  assert.equal(agyLocal.isRelay, false);

  const openCode = resolveEngineBrand({ kind: 'opencode' });
  assert.equal(openCode.engineId, 'opencode');
  assert.equal(openCode.iconId, 'i-engine-acp');
  assert.equal(openCode.isRelay, false);

  const customAcp = resolveEngineBrand({ kind: 'custom-acp' });
  assert.equal(customAcp.engineId, 'custom-acp');
  assert.equal(customAcp.iconId, 'i-engine-acp');
  assert.equal(customAcp.isRelay, false);

  // Composer option-style object with explicit isOfficial
  const optionOfficial = resolveEngineBrand({
    choice: { relayId: 'r1', model: 'gpt-6.3-astra', providerKind: 'openai' },
    isOfficial: true,
  });
  assert.equal(optionOfficial.engineId, 'openai');
  assert.equal(optionOfficial.iconId, 'i-engine-codex');
  assert.equal(optionOfficial.isRelay, false);

  // 3. New frontier / light-chat / Ollama model display names
  assert.equal(formatModelDisplayName('gpt-6.3-astra'), 'GPT-6.3 Astra');
  assert.equal(formatModelDisplayName('gemini-3.0-pro'), 'Gemini 3.0 Pro');
  assert.equal(formatModelDisplayName('gemini-2.5-pro'), 'Gemini 2.5 Pro');
  assert.equal(formatModelDisplayName('qwen2.5-coder'), 'Qwen 2.5 Coder');
  assert.equal(formatModelDisplayName('qwen2.5-coder:32b'), 'Qwen 2.5 Coder 32B');
  assert.equal(formatModelDisplayName('qwen2.5-coder:latest'), 'Qwen 2.5 Coder');
  assert.equal(formatModelDisplayName('llama3.3'), 'Llama 3.3');
  assert.equal(formatModelDisplayName('llama3.3:70b'), 'Llama 3.3 70B');
  assert.equal(formatModelDisplayName('deepseek-r1'), 'DeepSeek R1');
  assert.equal(formatModelDisplayName('deepseek-r1:14b'), 'DeepSeek R1 14B');
  assert.equal(formatModelDisplayName('gemma3:27b'), 'Gemma 3 27B');
  assert.equal(formatModelDisplayName('phi4'), 'Phi-4');
  assert.equal(formatModelDisplayName('codestral'), 'Codestral');
});
