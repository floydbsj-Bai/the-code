import test from 'node:test';
import assert from 'node:assert/strict';
import {
  capabilityEvidence,
  endpointMarks,
  summarizeEvidence,
} from '../src/plugin-endpoints.mjs';

function manifestWith({ skills = [], mcpServers = [], unsupported = [] } = {}) {
  return {
    kind: 'mixed',
    declaredCapabilities: {
      skills: skills.map((name) => ({ name, path: `skills/${name}/SKILL.md`, dirName: name, description: '' })),
      mcpServers: mcpServers.map((server) => ({
        transport: 'stdio', command: 'node', args: [], url: '', envKeys: [], declaredTools: [], ...server,
      })),
      unsupported,
    },
  };
}

const okDetail = (server, tools = ['echo']) => ({
  server, transport: 'stdio', probed: true, networkEnforced: true, tools, error: null,
});

test('stdio tools/list 与声明一致只证明列举，不证明具体工具调用', () => {
  const manifest = manifestWith({ mcpServers: [{ name: 'files', declaredTools: ['echo'] }] });
  const options = {
    probed: true,
    mcpDetails: [okDetail('files')],
    diffs: [{ verdict: 'match', type: 'mcp-tool', capability: 'files/echo' }],
  };
  const evidence = capabilityEvidence(manifest, options);
  assert.equal(evidence[0].status, 'listed');
  assert.equal(evidence[0].toolEvidence[0].status,'listed');
  const marks = endpointMarks(manifest, { ...options, capabilities: evidence });
  assert.equal(marks.desktop.verdict, 'partial');
  assert.equal(marks.desktop.evidence, 'probe');
});

test('stdio 启动成功但缺声明工具：mismatch，不算实测可用', () => {
  const manifest = manifestWith({ mcpServers: [{ name: 'files', declaredTools: ['echo', 'write'] }] });
  const options = {
    probed: true,
    mcpDetails: [okDetail('files')],
    diffs: [
      { verdict: 'match', type: 'mcp-tool', capability: 'files/echo' },
      { verdict: 'declared-only', type: 'mcp-tool', capability: 'files/write' },
    ],
  };
  const [item] = capabilityEvidence(manifest, options);
  assert.equal(item.status, 'mismatch');
  assert.match(item.detail, /files\/write/);
  const marks = endpointMarks(manifest, options);
  assert.equal(marks.desktop.verdict, 'partial');
  assert.equal(marks.desktop.evidence, 'capability-table');
});

test('stdio 启动失败：failed，并带上失败原因', () => {
  const manifest = manifestWith({ mcpServers: [{ name: 'ghost' }] });
  const [item] = capabilityEvidence(manifest, {
    probed: true,
    mcpDetails: [{ server: 'ghost', transport: 'stdio', probed: true, networkEnforced: true, tools: [], error: 'MCP 服务在发现完成前退出' }],
  });
  assert.equal(item.status, 'failed');
  assert.match(item.detail, /退出/);
});

test('stdio 需要环境变量：needs-config，即使试装能启动也不标实测可用', () => {
  const manifest = manifestWith({ mcpServers: [{ name: 'db', envKeys: ['DATABASE_URL'] }] });
  const [item] = capabilityEvidence(manifest, { probed: true, mcpDetails: [okDetail('db')] });
  assert.equal(item.status, 'needs-config');
  assert.match(item.detail, /DATABASE_URL/);
});

test('本机缺少禁网隔离：仅声明未实测，而不是插件失败', () => {
  const manifest = manifestWith({ mcpServers: [{ name: 'files' }] });
  const [item] = capabilityEvidence(manifest, {
    probed: true,
    mcpDetails: [{ server: 'files', transport: 'stdio', probed: true, networkEnforced: false, tools: [], error: '当前环境无法断开网络（网络隔离不可用），已按禁网要求拒绝启动被测进程。' }],
  });
  assert.equal(item.status, 'declared');
  assert.match(item.detail, /禁网隔离/);
});

test('诊断未通过：组件未执行，不把包阻断误报为各组件运行失败', () => {
  const manifest = manifestWith({ skills: ['a'], mcpServers: [{ name: 'b', transport: 'http', url: 'https://x.invalid' }] });
  const evidence = capabilityEvidence(manifest, { diagnosisFailed: true, probed: false });
  assert.deepEqual(evidence.map((item) => item.status), ['declared', 'declared']);
  assert.ok(evidence.every(item=>item.stage==='blocked'));
  const marks = endpointMarks(manifest, { diagnosisFailed: true });
  assert.equal(marks.desktop.verdict, 'unsupported');
  assert.equal(marks.desktop.evidence, 'diagnosis');
});

test('不支持的类别逐项给原因，且 commands/hooks 不被算进可用能力', () => {
  const manifest = manifestWith({ skills: ['a'], unsupported: ['hooks', 'commands', 'somethingNew'] });
  const options = { probed: true, diffs: [{ verdict: 'match', type: 'skill', capability: 'a' }] };
  const evidence = capabilityEvidence(manifest, options);
  const byName = Object.fromEntries(evidence.map((item) => [item.name, item]));
  assert.equal(byName.a.status, 'verified');
  assert.equal(byName.hooks.status, 'unsupported');
  assert.match(byName.hooks.detail, /钩子/);
  assert.match(byName.commands.detail, /斜杠命令/);
  assert.match(byName.somethingNew.detail, /未接入/);
  assert.equal(endpointMarks(manifest, options).desktop.evidence, 'probe');
  assert.deepEqual(summarizeEvidence(evidence), {
    verified: 1, listed:0, called:0, metadata:0, mismatch: 0, declared: 0, 'needs-config': 0, unsupported: 3, failed: 0,
  });
});

test('部分能力实测：桌面证据为 mixed，未实测项写进 missing', () => {
  const manifest = manifestWith({
    skills: ['a'],
    mcpServers: [{ name: 'remote', transport: 'http', url: 'https://x.invalid/mcp' }],
  });
  const marks = endpointMarks(manifest, {
    probed: true,
    diffs: [{ verdict: 'match', type: 'skill', capability: 'a' }],
    mcpDetails: [{ server: 'remote', transport: 'http', probed: false, error: '远程 HTTP 服务本批不做试装探测。' }],
  });
  assert.equal(marks.desktop.evidence, 'mixed');
  assert.equal(marks.desktop.verdict, 'partial');
  assert.deepEqual(marks.desktop.missing, ['remote：未实测']);
});
