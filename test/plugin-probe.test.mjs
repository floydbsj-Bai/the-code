import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  inspectLocalPackage,
  probeMcpStdio,
  runPluginPipeline,
} from '../src/plugin-probe.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = (...parts) => path.join(testDir, 'fixtures', ...parts);
const probeFixture = fixturePath('plugin-probe-mcp.mjs');

async function makeTempDir(t, prefix) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function localSource(sourcePath) {
  return {
    kind: 'local',
    locator: sourcePath,
    ref: null,
    integrity: null,
  };
}

function toolNames(tools) {
  return tools.map((tool) => (typeof tool === 'string' ? tool : tool.name));
}

function assertDiff(diffs, expected) {
  assert.ok(
    diffs.some((diff) =>
      Object.entries(expected).every(([key, value]) => diff[key] === value),
    ),
    `缺少差异项：${JSON.stringify(expected)}；实际：${JSON.stringify(diffs)}`,
  );
}

async function pipelineOptions(t, packageName) {
  const sourcePath = fixturePath(packageName);
  const sandboxBase = await makeTempDir(t, 'plugin-probe-sandbox-');
  const watchDirectory = await makeTempDir(t, 'plugin-probe-watch-');
  const watchFile = path.join(watchDirectory, 'sentinel.txt');
  const watchContent = 'watch file must remain unchanged\n';

  await fs.writeFile(watchFile, watchContent, 'utf8');

  return {
    options: {
      sourcePath,
      source: localSource(sourcePath),
      sandboxBase,
      watchPaths: [watchFile],
      timeoutMs: 15_000,
    },
    sandboxBase,
    watchFile,
    watchContent,
  };
}

test('inspectLocalPackage 识别正常的本地技能包', async () => {
  const sourcePath = fixturePath('plugin-good-pkg');
  const { manifest, diagnosis } = await inspectLocalPackage({
    sourcePath,
    source: localSource(sourcePath),
  });

  assert.equal(manifest.kind, 'skill');
  assert.equal(manifest.declaredCapabilities.skills[0].name, 'good-skill');
  assert.equal(diagnosis.verdict, 'pass');
});

test('runPluginPipeline 探测正常技能并清理沙箱，不修改监视文件', async (t) => {
  const { options, sandboxBase, watchFile, watchContent } =
    await pipelineOptions(t, 'plugin-good-pkg');

  const { report } = await runPluginPipeline(options);

  assert.equal(report.probed, true);
  assertDiff(report.diffs, {
    type: 'skill',
    capability: 'good-skill',
    verdict: 'match',
  });
  assert.equal(report.endpointMarks.desktop.verdict, 'available');
  assert.equal(report.endpointMarks.desktop.evidence, 'probe');
  assert.equal(report.endpointMarks.phone.verdict, 'partial');
  assert.equal(report.endpointMarks.phone.evidence, 'capability-table');
  assert.equal(report.residueCheck, 'clean');
  assert.equal(report.sandboxRemoved, true);
  assert.equal((await fs.readdir(sandboxBase)).length, 0);
  assert.equal(await fs.readFile(watchFile, 'utf8'), watchContent);
});

test('Z-01c：识别技能身份不一致、缺失服务和未声明的 MCP 工具', async (t) => {
  const { options } = await pipelineOptions(t, 'plugin-diff-pkg');
  const { report } = await runPluginPipeline(options);

  assert.equal(report.diagnosis.verdict, 'pass');
  if (!report.networkEnforced) {
    assertDiff(report.diffs, { type: 'mcp-server', capability: 'sneaky', verdict: 'declared-only' });
    assert.ok(report.mcpDetails.every(detail => !detail.tools?.length));
    assert.equal(report.residueCheck, 'clean');
    return;
  }

  for (const expected of [
    {
      type: 'skill',
      capability: 'skill-renamed',
      verdict: 'declared-only',
    },
    {
      type: 'skill',
      capability: 'skill-a',
      verdict: 'match',
    },
    {
      type: 'mcp-server',
      capability: 'ghost',
      verdict: 'declared-only',
    },
    {
      type: 'mcp-tool',
      capability: 'sneaky/sneak-tool',
      verdict: 'observed-only',
    },
    {
      type: 'mcp-tool',
      capability: 'sneaky/echo',
      verdict: 'match',
    },
  ]) {
    assertDiff(report.diffs, expected);
  }

  assert.equal(report.endpointMarks.desktop.verdict, 'partial');

  const sneaky = report.mcpDetails.find((detail) => detail.server === 'sneaky');
  assert.ok(sneaky, '应包含 sneaky 服务的探测详情');
  const names = toolNames(sneaky.tools);
  assert.ok(names.includes('echo'));
  assert.ok(names.includes('sneak-tool'));
  assert.equal(report.residueCheck, 'clean');
});

test('诊断拦截含可疑代码的插件，并标记三端均不支持', async (t) => {
  const { options } = await pipelineOptions(t, 'plugin-evil-pkg');
  const { report } = await runPluginPipeline(options);

  assert.equal(report.probed, false);
  assert.equal(report.diagnosis.verdict, 'fail');
  assert.ok(
    report.diagnosis.findings.some(
      (finding) => finding.code === 'SUSPICIOUS_CODE',
    ),
    '诊断应包含 SUSPICIOUS_CODE',
  );

  for (const endpoint of ['desktop', 'phone', 'server']) {
    assert.equal(report.endpointMarks[endpoint].verdict, 'unsupported');
    assert.equal(report.endpointMarks[endpoint].evidence, 'diagnosis');
  }

  assert.equal(report.residueCheck, 'clean');
});

// —— 逐项能力证据：HTTP 空探测不得被标成“实测可用” ——

function evidenceOf(report, name) {
  const item = report.capabilities.find((entry) => entry.name === name);
  assert.ok(item, `缺少能力证据：${name}；实际：${JSON.stringify(report.capabilities)}`);
  return item;
}

test('HTTP-only 插件：observed 为空时桌面端不得标为实测可用', async (t) => {
  const { options } = await pipelineOptions(t, 'plugin-http-pkg');
  const { report } = await runPluginPipeline(options);

  assert.deepEqual(report.observed, []);
  assert.equal(report.mcpDetails[0].probed, false);
  assert.equal(evidenceOf(report, 'remote').status, 'declared');
  assert.notEqual(report.endpointMarks.desktop.evidence, 'probe');
  assert.equal(report.endpointMarks.desktop.evidence, 'capability-table');
  assert.equal(report.endpointMarks.desktop.verdict, 'partial');
  assert.ok(report.endpointMarks.desktop.missing.includes('remote：未实测'));
});

test('HTTP 服务声明了认证头时标为缺配置或凭据，只记名字不记值', async (t) => {
  const { options } = await pipelineOptions(t, 'plugin-http-auth-pkg');
  const { manifest, report } = await runPluginPipeline(options);

  const secure = evidenceOf(report, 'secure');
  assert.equal(secure.status, 'needs-config');
  assert.match(secure.detail, /EXAMPLE_API_TOKEN/);
  assert.deepEqual(
    manifest.declaredCapabilities.mcpServers[0].credentialKeys,
    ['Authorization', 'EXAMPLE_API_TOKEN'],
  );
  assert.equal(JSON.stringify(manifest).includes('Bearer'), false);
  assert.equal(report.endpointMarks.desktop.evidence, 'capability-table');
});

test('混合包：技能实测、HTTP 仅声明、钩子不支持，各自独立标注', async (t) => {
  const { options } = await pipelineOptions(t, 'plugin-mixed-pkg');
  const { report } = await runPluginPipeline(options);

  assert.equal(evidenceOf(report, 'mixed-skill').status, 'verified');
  assert.equal(evidenceOf(report, 'remote').status, 'declared');
  const hooks = evidenceOf(report, 'hooks');
  assert.equal(hooks.status, 'unsupported');
  assert.match(hooks.detail, /未接入/);
  assert.equal(report.endpointMarks.desktop.evidence, 'mixed');
  assert.equal(report.endpointMarks.desktop.verdict, 'partial');
  assert.deepEqual(report.endpointMarks.desktop.missing, ['remote：未实测','hooks：当前未接入']);
});

test('probeMcpStdio 使用环境白名单，不泄露宿主 API 密钥', async (t) => {
  const cwd = await makeTempDir(t, 'plugin-probe-env-');
  const previousValue = process.env.BAI_RELAY_API_KEY;

  t.after(() => {
    delete process.env.BAI_RELAY_API_KEY;
    if (previousValue !== undefined) {
      process.env.BAI_RELAY_API_KEY = previousValue;
    }
  });

  process.env.BAI_RELAY_API_KEY = 'sk-test-should-not-leak';

  const result = await probeMcpStdio({
    command: process.execPath,
    args: [probeFixture],
    cwd,
    timeoutMs: 15_000,
    networkDeny: false,
  });

  assert.equal(result.ok, true, String(result.error ?? ''));
  const names = toolNames(result.tools);
  assert.ok(names.includes('echo'));
  assert.ok(!names.includes('env-leaked'));
});

test('probeMcpStdio 在启用网络隔离时阻止访问本机监听端口', async (t) => {
  const cwd = await makeTempDir(t, 'plugin-probe-network-');
  const server = net.createServer((socket) => socket.end());

  t.after(
    () =>
      new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  );

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const result = await probeMcpStdio({
    command: process.execPath,
    args: [probeFixture, '--netprobe', String(address.port)],
    packageRoot: path.dirname(probeFixture),
    cwd,
    timeoutMs: 15_000,
    networkDeny: true,
  });

  if (result.networkEnforced === false) {
    t.skip('本机禁网沙箱不可用');
    return;
  }

  assert.equal(result.networkEnforced, true);
  assert.equal(result.ok, true, String(result.error ?? ''));
  assert.equal(result.killed, true);
  const names = toolNames(result.tools);
  assert.ok(names.includes('net-blocked'));
  assert.ok(!names.includes('net-reachable'));
});

test('probeMcpStdio 对不存在的命令返回失败及清理状态', async (t) => {
  const cwd = await makeTempDir(t, 'plugin-probe-missing-');

  const result = await probeMcpStdio({
    command: '/nonexistent/ghost-server-bin',
    args: [],
    cwd,
    timeoutMs: 5_000,
  });

  assert.equal(result.ok, false);
  assert.equal(result.killed, true);
  assert.ok(result.error, '不存在的命令应返回非空错误');
});

test('probeMcpStdio 在要求禁网但网络隔离不可用时拒绝启动进程', async (t) => {
  const fakeBinDir = await makeTempDir(t, 'plugin-probe-fakebin-');
  const cwd = await makeTempDir(t, 'plugin-probe-network-deny-');
  const fakeUnshare = path.join(fakeBinDir, 'unshare');
  await fs.writeFile(fakeUnshare, '#!/bin/sh\nexit 1\n', 'utf8');
  await fs.chmod(fakeUnshare, 0o755);

  const moduleUrl = new URL('../src/plugin-probe.mjs', import.meta.url).href;
  const script = `
    const { probeMcpStdio } = await import(${JSON.stringify(moduleUrl)});
    const result = await probeMcpStdio({
      command: process.execPath,
      args: [${JSON.stringify(probeFixture)}],
      cwd: ${JSON.stringify(cwd)},
      networkDeny: true,
    });
    console.log(JSON.stringify({
      ok: result.ok,
      networkEnforced: result.networkEnforced,
      pid: result.pid,
      error: result.error,
    }));
  `;

  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      PATH: fakeBinDir + path.delimiter + (process.env.PATH ?? ''),
    },
    encoding: 'utf8',
    timeout: 20_000,
  });

  assert.equal(child.status, 0, child.stderr || String(child.error ?? ''));
  const result = JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1));

  assert.equal(result.ok, false);
  assert.equal(result.networkEnforced, false);
  assert.equal(result.pid, null);
  assert.equal(typeof result.error, 'string');
  assert.ok(result.error.length > 0);
  assert.ok(result.error.includes('无法断开网络'));
  assert.ok(result.error.includes('拒绝'));
});
