import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { readBuildIdentity, BUILD_INFO_FILE } from '../src/build-identity.mjs';
import { writeBuildInfoFile } from '../scripts/write-build-info.mjs';
import { testDirectory } from './helpers.mjs';

const CLIENT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

test('Wave 5: write-build-info produces package-grade identity recognized by readBuildIdentity (not development)', async t => {
  const root = await testDirectory(t);
  const outPath = path.join(root, BUILD_INFO_FILE);
  const { payload } = await writeBuildInfoFile({
    clientRoot: CLIENT_ROOT,
    outPath,
    channel: 'candidate',
    tag: 'w5-ci',
    profile: 'lite',
  });

  const identity = readBuildIdentity({ clientRoot: root, fallbackVersion: '0.0.0' });
  assert.equal(identity.source, 'package');
  assert.equal(identity.channel, 'candidate');
  assert.equal(identity.version, payload.version);
  assert.ok(identity.buildId && identity.buildId.startsWith('w5-ci.'));
  assert.ok(identity.display.includes(payload.version));
  assert.ok(!identity.display.includes('源码直接运行'));
});

test('Wave 5: dist-with-build-info --dry-run injects and cleanly removes root build-info.json', () => {
  const out = execFileSync(
    process.execPath,
    [path.join(CLIENT_ROOT, 'scripts', 'dist-with-build-info.mjs'), '--target=win', '--tag=w5-dry', '--dry-run'],
    { cwd: CLIENT_ROOT, encoding: 'utf8', windowsHide: true },
  );
  assert.ok(out.includes('"dryRun":true') || out.includes('"dryRun": true'));
  assert.ok(out.includes('w5-dry.'));
  // Root working tree must not retain temporary build-info.json
  return fs.stat(path.join(CLIENT_ROOT, BUILD_INFO_FILE)).then(
    () => assert.fail('temporary root build-info.json must be cleaned up after dist wrapper exits'),
    err => assert.equal(err.code, 'ENOENT'),
  );
});

test('Wave 5: CI workflow and electron-builder.yml enforce 3-platform coverage, build-info injection, and Policy A free-tier guards', async () => {
  const ciRaw = await fs.readFile(path.join(CLIENT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const ci = YAML.parse(ciRaw);
  assert.ok(ci.jobs['gate-and-tests'], 'gate-and-tests job missing');
  assert.ok(ci.jobs['macos-gate'], 'macos-gate job missing');
  assert.ok(ci.jobs['unsigned-cross-platform-package'], 'unsigned-cross-platform-package job missing');

  // Policy A free-tier guards: macOS gate & 3-platform packaging gated behind workflow_dispatch or v* tags
  assert.match(String(ci.jobs['macos-gate'].if), /workflow_dispatch/);
  assert.match(String(ci.jobs['unsigned-cross-platform-package'].if), /workflow_dispatch/);
  assert.ok(ciRaw.includes('windows-latest') && ciRaw.includes('macos-latest') && ciRaw.includes('ubuntu-latest'));
  assert.ok(ciRaw.includes('export-oss-repo.mjs'));
  assert.ok(ciRaw.includes('retention-days: 1'));
  assert.ok(ciRaw.includes('npm run dist:win') && ciRaw.includes('npm run dist:mac') && ciRaw.includes('npm run dist:linux'));

  const eb = YAML.parse(await fs.readFile(path.join(CLIENT_ROOT, 'electron-builder.yml'), 'utf8'));
  assert.ok(Array.isArray(eb.files) && eb.files.includes('build-info.json'), 'electron-builder.yml must include build-info.json');
  assert.equal(eb.asar, true);
  assert.equal(eb.win?.forceCodeSigning, false);
  assert.equal(eb.mac?.identity, null);
});
