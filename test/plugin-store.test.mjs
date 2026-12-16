import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PluginStore } from '../src/plugin-store.mjs';
import { scanPackageTree } from '../src/skill-packages.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const goodPackageDir = path.join(testDir, 'fixtures', 'plugin-good-pkg');

function makeManifest(overrides = {}) {
  return {
    schema: 1,
    id: `sp-${randomBytes(12).toString('hex')}`,
    name: 'good-skill',
    version: '1.0.0',
    license: 'MIT',
    description: 'PluginStore test fixture',
    kind: 'skill',
    source: {
      kind: 'local',
      locator: goodPackageDir,
      ref: null,
      integrity: null,
    },
    packageDigest: null,
    declaredCapabilities: {
      skills: [
        {
          name: 'good-skill',
          description: 'A test skill',
          path: 'SKILL.md',
          dirName: '',
        },
      ],
      mcpServers: [],
      unsupported: [],
    },
    endpointHints: {},
    digest: randomBytes(32).toString('hex'),
    ...overrides,
  };
}

function makeReport(manifest, overrides = {}) {
  return {
    id: `pr-${randomBytes(8).toString('hex')}`,
    at: new Date().toISOString(),
    manifestDigest: manifest.digest,
    diagnosis: {
      verdict: 'pass',
      highRisk: false,
      findings: [],
    },
    probed: true,
    declared: [{ type: 'skill', name: 'good-skill' }],
    observed: [{ type: 'skill', name: 'good-skill' }],
    diffs: [{type:'skill',capability:'good-skill',verdict:'match'}],
    mcpDetails: [],
    observedSkills: [{ name: 'good-skill', path: 'SKILL.md' }],
    networkEnforced: false,
    endpointMarks: {
      desktop: {
        verdict: 'available',
        evidence: 'probe',
        missing: [],
      },
      phone: {
        verdict: 'partial',
        evidence: 'capability-table',
        missing: [],
      },
      server: {
        verdict: 'available',
        evidence: 'probe',
        missing: [],
      },
    },
    residueCheck: 'clean',
    sandboxRemoved: true,
    ...overrides,
  };
}

async function makeStore(t) {
  const profileRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'plugin-store-test-'),
  );
  t.after(() => fs.rm(profileRoot, { recursive: true, force: true }));

  const store = new PluginStore(profileRoot);
  await store.load();
  return store;
}

async function addRecord(store, manifest, report, extra = {}) {
  await store.addFromReport({ manifest, report, ...extra });
  const view = await store.view();
  const record = view.records.find((entry) => entry.id === manifest.id);
  assert.ok(record, `应保存插件记录 ${manifest.id}`);
  return record;
}

test('addFromReport 保存 probed-ok 记录，支持查询报告及清单', async (t) => {
  const store = await makeStore(t);
  const manifest = makeManifest();
  const report = makeReport(manifest);

  const record = await addRecord(store, manifest, report);
  const view = await store.view();

  assert.equal(view.records.length, 1);
  assert.equal(record.state, 'probed-ok');
  assert.ok(
    (await store.available()).some((entry) => entry.id === manifest.id),
  );
  const evaluated=await store.getReport(report.id);
  assert.equal(evaluated.evidenceVersion,2);
  assert.equal(evaluated.capabilities[0].status,'verified');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(store.reportsDir,report.id+'.json'),'utf8')),report,'封存原报告不得被重评改写');
  assert.deepEqual(await store.getManifest(manifest.id), manifest);
});

test('诊断 fail 的报告保存为 diagnosis-failed，且不可用', async (t) => {
  const store = await makeStore(t);
  const manifest = makeManifest();
  const report = makeReport(manifest, {
    probed: false,
    diagnosis: {
      verdict: 'fail',
      highRisk: false,
      findings: [
        {
          code: 'SUSPICIOUS_CODE',
          severity: 'error',
          message: 'Suspicious shell code',
        },
      ],
    },
  });

  const record = await addRecord(store, manifest, report);

  assert.equal(record.state, 'diagnosis-failed');
  assert.ok(
    !(await store.available()).some((entry) => entry.id === manifest.id),
  );
});

test('observed-only 差异使诊断通过的报告进入 held-high-risk', async (t) => {
  const store = await makeStore(t);
  const manifest = makeManifest();
  const report = makeReport(manifest, {
    diffs: [
      {
        type: 'mcp-tool',
        capability: 'sneaky/sneak-tool',
        verdict: 'observed-only',
      },
    ],
  });

  const record = await addRecord(store, manifest, report);

  assert.equal(record.state, 'held-high-risk');
  assert.ok(
    !(await store.available()).some((entry) => entry.id === manifest.id),
  );
});

test('仅含 declared-only 差异的报告保存为 probed-diff，且可用', async (t) => {
  const store = await makeStore(t);
  const manifest = makeManifest();
  const report = makeReport(manifest, {
    observed: [],
    observedSkills: [],
    diffs: [
      {
        type: 'skill',
        capability: 'good-skill',
        verdict: 'declared-only',
      },
    ],
  });

  const record = await addRecord(store, manifest, report);

  assert.equal(record.state, 'probed-diff');
  assert.ok(
    (await store.available()).some((entry) => entry.id === manifest.id),
  );
});

test('带 sourceDir 时使用包摘要封存源码，封存目录包含 SKILL.md', async (t) => {
  const store = await makeStore(t);
  const { digest } = await scanPackageTree(goodPackageDir);
  assert.ok(digest, 'scanPackageTree 应返回包摘要');

  const manifest = makeManifest({ packageDigest: digest });
  const report = makeReport(manifest);
  const record = await addRecord(store, manifest, report, {
    sourceDir: goodPackageDir,
  });

  const sealedDirectory = await store.sealedDir(record);
  assert.equal((await fs.stat(sealedDirectory)).isDirectory(), true);
  assert.equal(
    (await fs.stat(path.join(sealedDirectory, 'SKILL.md'))).isFile(),
    true,
  );
  assert.equal(
    await fs.readFile(path.join(sealedDirectory, 'SKILL.md'), 'utf8'),
    await fs.readFile(path.join(goodPackageDir, 'SKILL.md'), 'utf8'),
  );
});

test('markInstalled 更新状态和安装时间，并拒绝过期 revision', async (t) => {
  const store = await makeStore(t);
  const manifest = makeManifest();
  const report = makeReport(manifest);
  await addRecord(store, manifest, report);

  const { revision } = await store.view();
  await store.markInstalled({ id: manifest.id, revision });

  const updatedView = await store.view();
  const record = updatedView.records.find((entry) => entry.id === manifest.id);

  assert.ok(record);
  assert.equal(record.state, 'installed');
  assert.ok(record.installedAt);
  assert.notEqual(updatedView.revision, revision);

  await assert.rejects(
    async () => store.markInstalled({ id: manifest.id, revision }),
    /已被更新/,
  );
});

test('remove 删除记录及报告', async (t) => {
  const store = await makeStore(t);
  const manifest = makeManifest();
  const report = makeReport(manifest);
  await addRecord(store, manifest, report);

  const { revision } = await store.view();
  await store.remove({ id: manifest.id, revision });

  assert.deepEqual((await store.view()).records, []);
  await assert.rejects(async () => store.getReport(manifest.id));
});

test('含未真禁网探测明细的报告不得记为 probed-ok', async (t) => {
  const manifest = makeManifest();
  manifest.declaredCapabilities.mcpServers.push({ name: 'demo', transport: 'stdio',command:'node' });
  const report = makeReport(manifest, {
    mcpDetails: [
      {
        server: 'demo',
        transport: 'stdio',
        probed: true,
        serverInfo: { name: 'demo', version: '1.0.0' },
        tools: [],
        resources: [],
        prompts: [],
        networkEnforced: false,
        error: null,
      },
    ],
    diffs: [],
  });
  const store = await makeStore(t);
  const record = await addRecord(store, manifest, report);

  assert.equal(record.state, 'probed-diff');
  assert.match(record.installBlockReason, /禁网试装/);
  assert.deepEqual(store.available(), []);
});

test('记录保存逐项证据计数；旧报告没有 capabilities 时为 null', async (t) => {
  const store = await makeStore(t);
  const manifest = makeManifest();
  manifest.declaredCapabilities.mcpServers.push({name:'remote',transport:'http',url:'https://example.invalid/mcp'});
  manifest.declaredCapabilities.unsupported.push('hooks');
  const report = makeReport(manifest, {
    capabilities: [
      { type: 'skill', name: 'good-skill', status: 'verified', detail: '' },
      { type: 'mcp-server', name: 'remote', transport: 'http', status: 'declared', detail: '' },
      { type: 'unsupported', name: 'hooks', status: 'unsupported', detail: '' },
    ],
  });
  const record = await addRecord(store, manifest, report);
  assert.deepEqual(record.evidence, {
    verified: 1, listed:0, called:0, metadata:0, mismatch: 0, declared: 1, 'needs-config': 0, unsupported: 1, failed: 0,
  });

  const legacyManifest = makeManifest();
  const legacy = await addRecord(store, legacyManifest, makeReport(legacyManifest));
  assert.equal(legacy.evidence, null);
});
