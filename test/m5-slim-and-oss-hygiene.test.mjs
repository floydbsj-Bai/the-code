import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import YAML from 'yaml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  COMPONENT_BROWSER,
  COMPONENT_CATALOG,
  COMPONENT_ENGINE,
  ERROR_COMPONENT_CHECKSUM_REQUIRED,
  PLAYWRIGHT_CHROMIUM_REVISION,
  RUN_AS_NODE_FLAG,
  buildManagedMcpLaunch,
  crc32Fallback,
  extractTarZstSafe,
  extractZipSafe,
  getComponentStatus,
  installComponent,
  loadComponentChecksumsFile,
  resolveComponentsDir,
  resolveDefaultChecksumsFile,
  resolveManagedNodeRuntime,
  verifyComponentIntegrity,
} from '../src/component-installer.mjs';
import {
  BROWSER_MCP_ID,
  BROWSER_MCP_VERSION,
  BROWSER_REVISION,
  PLAYWRIGHT_VERSION,
  assertBrowserRuntimeAllowed,
  browserEnvironment,
  browserPaths,
  inspectBrowserAvailability,
} from '../src/builtin-browser.mjs';
import { FOUNDATION_ID, ensureFoundation, foundationConfigurations } from '../src/foundation.mjs';
import { McpStore, validateMcpServer } from '../src/mcp-store.mjs';
import { SkillPackages } from '../src/skill-packages.mjs';
import {
  EXECUTABLE_NAME,
  KEEP_ELECTRON_LOCALES,
  SLIM_EXCLUDED_PACKAGES,
  createAsarArchive,
  hashFile,
  hashInventory,
  isSlimDependencyFile,
  listAsarEntries,
  parseBuildArguments,
  readAsarFile,
  readAsarHeader,
  resolveProductionDependencies,
  shouldUnpackFromAsar,
  snapshotCommand,
  verifyBundledRipgrep,
  writeAll,
} from '../scripts/build-portable.mjs';
import { verifyPortable } from '../scripts/verify-portable.mjs';
import {
  ALLOWED_SPDX_EXCEPTIONS,
  ALLOWED_SPDX_LICENSES,
  checkProductionLicenses,
  evaluateSpdxExpression,
  isStrongCopyleftLicense,
  scanSourceHygiene,
  scanTextForLeaks,
} from '../scripts/check-gate.mjs';
import { testDirectory } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMMERCIAL_FONT_TOKEN = ['Harmony', 'OS'].join('');

async function writeFixture(root, rel, content) {
  const full = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, typeof content === 'object' && !Buffer.isBuffer(content) ? JSON.stringify(content, null, 2) : content);
  return full;
}

// Pure-Node ZIP builder helper for deterministic archive, ZipSlip, and symlink tests.
function buildZipBuffer(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8');
    const method = entry.deflate ? 8 : 0;
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = typeof zlib.crc32 === 'function' ? (zlib.crc32(rawData) >>> 0) : crc32Fallback(rawData);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compData.length, 18);
    local.writeUInt32LE(rawData.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entry.unixMode ? (3 << 8) | 20 : 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(entry.unixMode ? ((entry.unixMode & 0xffff) << 16) >>> 0 : 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compData.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('M5-1: component-installer distinguishes binary vs archive-zip, fails closed before download without pinned SHA-256, blocks ZipSlip/symlinks, and cleans leftovers', async t => {
  const root = await testDirectory(t);
  const cacheRoot = path.join(root, 'shared-components');

  // Catalog pins revision & explicit packageKind
  assert.equal(COMPONENT_CATALOG[COMPONENT_BROWSER].revision, '1247');
  assert.equal(PLAYWRIGHT_CHROMIUM_REVISION, '1247');
  assert.equal(COMPONENT_CATALOG[COMPONENT_BROWSER].checksums.platforms['win32-x64'].packageKind, 'archive-zip');
  assert.equal(COMPONENT_CATALOG[COMPONENT_ENGINE].checksums.platforms['win32-x64'].packageKind, 'archive-tar-zst');
  assert.equal(COMPONENT_CATALOG[COMPONENT_ENGINE].checksums.platforms['linux-x64'].packageKind, 'archive-tar-gz');
  assert.equal(typeof extractTarZstSafe, 'function');
  const bundledChecksums = resolveDefaultChecksumsFile(ROOT);
  assert.ok(bundledChecksums && bundledChecksums.endsWith(path.join('config', 'component-checksums.json')));
  assert.equal(
    resolveComponentsDir({ env: { THECODE_COMPONENTS_DIR: cacheRoot } }),
    path.resolve(cacheRoot),
  );

  // Pre-flight fail-closed: missing expectedSha256 MUST fail BEFORE calling fetcher!
  let fetcherCalls = 0;
  await assert.rejects(
    installComponent(COMPONENT_BROWSER, {
      componentsDir: cacheRoot,
      fetcher: async () => { fetcherCalls++; return Buffer.from('should-never-download'); },
    }),
    /SHA-256/,
  );
  assert.equal(fetcherCalls, 0, 'must reject unverified download BEFORE invoking fetcher');

  // Initially missing
  const before = await getComponentStatus(COMPONENT_BROWSER, { componentsDir: cacheRoot });
  assert.equal(before.status, 'missing');
  assert.equal(before.expectedRevision, '1247');
  assert.equal(before.sizeBytes, 0);

  // A) Bare binary install (packageKind: 'binary') with streamed mock fetcher
  const binChunkA = Buffer.from('FAKE-BINARY-A-');
  const binChunkB = Buffer.from('FAKE-BINARY-B-1247');
  const binPayload = Buffer.concat([binChunkA, binChunkB]);
  const binSha = createHash('sha256').update(binPayload).digest('hex');

  const binTarget = path.join(root, 'bare-binary-comp');
  const progressPhases = [];
  const installedBin = await installComponent(COMPONENT_BROWSER, {
    targetDir: binTarget,
    packageKind: 'binary',
    expectedSha256: binSha,
    fileName: 'chrome-win64/chrome.exe',
    onProgress: ev => progressPhases.push(ev.phase),
    fetcher: async () => ({
      totalBytes: binPayload.byteLength,
      body: (async function* () { yield binChunkA; yield binChunkB; })(),
    }),
  });
  assert.equal(installedBin.status, 'installed');
  assert.equal(installedBin.packageKind, 'binary');
  assert.equal(installedBin.sha256, binSha);
  assert.ok(progressPhases.includes('downloading') && progressPhases.includes('verifying') && progressPhases.includes('installed'));

  // B) Real ZIP archive install (Store + Deflate entries + companion files + archive & executable SHA-256)
  const chromeBytes = Buffer.from('REAL-ZIP-EXTRACTED-CHROME-1247-PAYLOAD');
  const chromeSha = createHash('sha256').update(chromeBytes).digest('hex');
  const icuBytes = Buffer.from('ICU-DATA-TABLE-CONTENT-'.repeat(64));
  const goodZip = buildZipBuffer([
    { name: 'chromium-1247/chrome-win64/chrome.exe', data: chromeBytes, deflate: true },
    { name: 'chromium-1247/chrome-win64/icudtl.dat', data: icuBytes, deflate: false },
  ]);
  const goodZipSha = createHash('sha256').update(goodZip).digest('hex');

  const zipPhases = [];
  const installedZip = await installComponent(COMPONENT_BROWSER, {
    componentsDir: cacheRoot,
    packageKind: 'archive-zip',
    expectedSha256: goodZipSha,
    expectedExecutableSha256: chromeSha,
    fileName: 'chromium-1247/chrome-win64/chrome.exe',
    requiredFiles: ['chromium-1247/chrome-win64/icudtl.dat'],
    onProgress: ev => zipPhases.push(ev.phase),
    fetcher: async () => goodZip,
  });
  assert.equal(installedZip.status, 'installed');
  assert.equal(installedZip.packageKind, 'archive-zip');
  assert.equal(installedZip.archiveSha256, goodZipSha);
  assert.equal(installedZip.sha256, chromeSha);
  assert.equal(installedZip.sizeBytes, chromeBytes.byteLength);
  assert.equal(installedZip.extractedFiles, 2);
  assert.ok(zipPhases.includes('extracting'));
  assert.equal(existsSync(path.join(installedZip.path, 'artifact.zip')), false, 'raw archive must not leak into final dir');
  assert.equal(
    (await fs.readFile(path.join(installedZip.path, 'chromium-1247', 'chrome-win64', 'icudtl.dat'))).equals(icuBytes),
    true,
  );

  const statusInstalled = await getComponentStatus(COMPONENT_BROWSER, { componentsDir: cacheRoot });
  assert.equal(statusInstalled.status, 'installed');
  assert.equal(statusInstalled.sha256, chromeSha);
  assert.equal(statusInstalled.sizeBytes, chromeBytes.byteLength);

  // C) ZipSlip path traversal attack inside ZIP archive MUST fail closed with ZERO escaped/leftover files!
  const evilZipSlip = buildZipBuffer([
    { name: '../zipslip-escape.txt', data: 'PWNED' },
    { name: 'bin/codex-app-server.exe', data: 'engine' },
  ]);
  const evilZipSlipSha = createHash('sha256').update(evilZipSlip).digest('hex');
  const zipSlipTarget = path.join(root, 'zipslip-target');
  await assert.rejects(
    installComponent(COMPONENT_ENGINE, {
      targetDir: zipSlipTarget,
      packageKind: 'archive-zip',
      expectedSha256: evilZipSlipSha,
      fileName: 'bin/codex-app-server.exe',
      fetcher: async () => evilZipSlip,
    }),
    /ZipSlip|穿越/,
  );
  assert.equal(existsSync(zipSlipTarget), false);
  assert.equal(existsSync(path.join(root, 'zipslip-escape.txt')), false);

  // D) UNIX symlink embedded in ZIP archive MUST be blocked by extractZipSafe!
  const symlinkZipPath = path.join(root, 'symlink-attack.zip');
  await fs.writeFile(symlinkZipPath, buildZipBuffer([
    { name: 'bin/link-evil', data: '/etc/passwd', unixMode: 0o120777 },
  ]));
  await assert.rejects(
    extractZipSafe(symlinkZipPath, path.join(root, 'symlink-extract')),
    /符号链接/,
  );

  // E) Streaming O_NOFOLLOW verification passes on real file, fails closed on mismatch & symlink
  assert.equal((await verifyComponentIntegrity(installedZip.executablePath, chromeSha)).ok, true);
  assert.equal((await verifyComponentIntegrity(installedZip.executablePath, '0'.repeat(64))).ok, false);

  const symlinkDir = path.join(root, 'linked-cache');
  await fs.symlink(cacheRoot, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedTarget = path.join(symlinkDir, COMPONENT_BROWSER, 'chromium-1247', 'chrome-win64', 'chrome.exe');
  assert.equal((await verifyComponentIntegrity(linkedTarget, chromeSha)).ok, false);

  // F) SHA-256 mismatch during install leaves ZERO staging/dirty leftovers
  const badTarget = path.join(root, 'clean-engine-dir');
  await assert.rejects(
    installComponent(COMPONENT_ENGINE, {
      targetDir: badTarget,
      packageKind: 'binary',
      expectedSha256: 'f'.repeat(64),
      fileName: 'bin/codex-app-server.exe',
      fetcher: async () => Buffer.from('corrupted-download-payload'),
    }),
    /SHA-256/,
  );
  assert.equal(existsSync(badTarget), false);
  const parentEntries = await fs.readdir(root);
  assert.equal(parentEntries.some(name => name.startsWith('.installing-') || name.startsWith('.replacing-')), false);

  // G) Tampering with installed binary turns status into `corrupted`
  await fs.writeFile(installedZip.executablePath, 'tampered-bytes');
  const corrupted = await getComponentStatus(COMPONENT_BROWSER, { componentsDir: cacheRoot });
  assert.equal(corrupted.status, 'corrupted');
});

test('M5-2: Electron run-as-node MCP launch closes loop with zero second window, corrupted browser recovers on repair, and availability probe never throws', async t => {
  const root = await testDirectory(t);
  const fakeClient = path.join(root, 'lite-app');
  const profileRoot = path.join(root, 'profile');
  const workspaceRoot = path.join(root, 'workspace');
  const sharedCache = path.join(root, 'shared-components');
  await fs.mkdir(profileRoot, { recursive: true });
  await fs.mkdir(workspaceRoot, { recursive: true });

  for (const skill of ['direct-research', 'self-maintenance', 'local-documents']) {
    await fs.cp(path.join(ROOT, 'bundled-skills', skill), path.join(fakeClient, 'bundled-skills', skill), { recursive: true });
  }
  await writeFixture(fakeClient, 'src/foundation-server.mjs', '// stub\n');
  await writeFixture(fakeClient, 'src/builtin-browser.mjs', '// stub\n');
  const fakeElectronExe = await writeFixture(root, 'TheCode.exe', 'fake-electron-exe');

  // 1. resolveManagedNodeRuntime fallback chain & buildManagedMcpLaunch validation
  const sysRuntime = await resolveManagedNodeRuntime(fakeClient, {
    probeSystemNode: () => ({ command: process.execPath, version: process.version, major: 24 }),
    systemCandidates: [process.execPath],
  });
  assert.equal(sysRuntime.source, 'system');
  assert.equal(sysRuntime.runAsNode, false);

  const winElectronRuntime = await resolveManagedNodeRuntime(fakeClient, {
    skipSystemProbe: true,
    execPath: fakeElectronExe,
    isElectron: true,
  });
  assert.equal(winElectronRuntime.source, 'electron-as-node');
  assert.equal(winElectronRuntime.runAsNode, true);
  assert.equal(winElectronRuntime.env.ELECTRON_RUN_AS_NODE, '1');

  const winLaunch = buildManagedMcpLaunch(winElectronRuntime, {
    clientRoot: fakeClient,
    scriptPath: path.join(fakeClient, 'src', 'foundation-server.mjs'),
    scriptArgs: ['--client-root', fakeClient, '--workspace-root', '@session-cwd'],
    platform: 'win32',
  });
  assert.equal(winLaunch.command, fakeElectronExe);
  assert.equal(winLaunch.args[0], RUN_AS_NODE_FLAG);
  assert.doesNotThrow(() => validateMcpServer({
    id: FOUNDATION_ID, name: 'foundation', transport: 'stdio',
    command: winLaunch.command, args: winLaunch.args, url: '', auth: 'none', enabled: true,
  }, { newId: false }));

  const posixLaunch = buildManagedMcpLaunch(winElectronRuntime, {
    clientRoot: fakeClient,
    scriptPath: path.join(fakeClient, 'src', 'foundation-server.mjs'),
    scriptArgs: ['--client-root', fakeClient],
    platform: 'linux',
    envBinPath: fakeElectronExe, // stand-in existing path to exercise POSIX /usr/bin/env path deterministically on Win32
  });
  assert.equal(posixLaunch.args[0], 'ELECTRON_RUN_AS_NODE=1');
  assert.doesNotThrow(() => validateMcpServer({
    id: FOUNDATION_ID, name: 'foundation', transport: 'stdio',
    command: posixLaunch.command, args: posixLaunch.args, url: '', auth: 'none', enabled: true,
  }, { newId: false }));

  // 2. Real Electron 44 stdio MCP end-to-end launch via desktop/main.mjs --thecode-run-as-node (no node.exe, no GUI window!)
  const realElectronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (existsSync(realElectronExe)) {
    const launch = buildManagedMcpLaunch(
      { command: realElectronExe, runAsNode: true, env: { ELECTRON_RUN_AS_NODE: '1' } },
      {
        clientRoot: ROOT,
        scriptPath: path.join(ROOT, 'src', 'foundation-server.mjs'),
        scriptArgs: ['--client-root', ROOT, '--workspace-root', workspaceRoot],
      },
    );
    const transport = new StdioClientTransport({ command: launch.command, args: launch.args, stderr: 'pipe' });
    const mcpClient = new Client({ name: 'm5-electron-trampoline-qa', version: '1.0.0' });
    try {
      await mcpClient.connect(transport);
      const list = await mcpClient.listTools();
      assert.equal(list.tools.length, 12);
      assert.ok(list.tools.some(tool => tool.name === 'capability_status'));
    } finally {
      await mcpClient.close().catch(() => {});
    }

    // Security guard: untrusted script passed to --thecode-run-as-node MUST be refused fail-closed!
    const rogueScript = await writeFixture(root, 'evil.mjs', 'console.log("PWNED");\n');
    const refused = spawnSync(realElectronExe, [ROOT, RUN_AS_NODE_FLAG, rogueScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    assert.notEqual(refused.status, 0);
    assert.doesNotMatch(refused.stdout || '', /PWNED/);
  }

  // 3. builtin-browser runtime guard & env scrubbing
  assert.doesNotThrow(() => assertBrowserRuntimeAllowed({ electron: '44.8.0' }, { ELECTRON_RUN_AS_NODE: '1' }));
  assert.throws(() => assertBrowserRuntimeAllowed({ electron: '44.8.0' }, {}), /ELECTRON_RUN_AS_NODE=1/);
  const cleanBrowserEnv = browserEnvironment({ ELECTRON_RUN_AS_NODE: '1', SystemRoot: 'C:\\Windows' }, browserPaths(fakeClient, profileRoot));
  assert.equal(cleanBrowserEnv.ELECTRON_RUN_AS_NODE, undefined);

  // 4. Non-throwing availability contract even with invalid THECODE_COMPONENTS_DIR!
  const badEnvAvail = await inspectBrowserAvailability(fakeClient, profileRoot, {
    env: { THECODE_COMPONENTS_DIR: 'not-an-absolute-path' },
  });
  assert.equal(badEnvAvail.status, 'unavailable');
  assert.ok(typeof badEnvAvail.error === 'string' && badEnvAvail.error.length > 0);
  const badEnvConfigs = await foundationConfigurations({
    clientRoot: fakeClient,
    profileRoot,
    workspaceRoot,
    env: { THECODE_COMPONENTS_DIR: 'not-an-absolute-path' },
    runtimeOptions: { skipSystemProbe: true, execPath: fakeElectronExe, isElectron: true },
  });
  assert.equal(badEnvConfigs.length, 1);
  assert.equal(badEnvConfigs[0].id, FOUNDATION_ID);
  assert.equal(badEnvConfigs[0].args[0], process.platform === 'win32' ? RUN_AS_NODE_FLAG : 'ELECTRON_RUN_AS_NODE=1');
  assert.equal(badEnvConfigs.components.browser.status, 'unavailable');

  // 5. Corrupted browser on initial boot -> does NOT block cold start AND auto-registers once repaired!
  const sharedBrowserDir = path.join(sharedCache, COMPONENT_BROWSER);
  for (const [name, version] of [
    ['@playwright/mcp', BROWSER_MCP_VERSION],
    ['playwright', PLAYWRIGHT_VERSION],
    ['playwright-core', PLAYWRIGHT_VERSION],
  ]) {
    await writeFixture(sharedBrowserDir, `node_modules/${name}/package.json`, { name, version });
  }
  await writeFixture(sharedBrowserDir, 'node_modules/@playwright/mcp/cli.js', '// mock cli\n');
  await writeFixture(sharedBrowserDir, 'chrome.exe', 'corrupted-chrome-binary');
  await writeFixture(sharedBrowserDir, 'bai-browser.json', {
    schema: 1,
    mcpVersion: BROWSER_MCP_VERSION,
    playwrightVersion: PLAYWRIGHT_VERSION,
    revision: BROWSER_REVISION,
    platform: process.platform,
    arch: process.arch,
    executable: 'chrome.exe',
    sha256: '0'.repeat(64), // intentionally mismatched -> corrupted!
  });

  const skills = await new SkillPackages(profileRoot).init();
  const mcp = await new McpStore(profileRoot).init();
  const markerCorrupted = await ensureFoundation({
    clientRoot: fakeClient,
    profileRoot,
    workspaceRoot,
    skills,
    mcp,
    componentsDir: sharedCache,
    runtimeOptions: { skipSystemProbe: true, execPath: fakeElectronExe, isElectron: true },
  });
  assert.equal(markerCorrupted.components.browser.status, 'corrupted');
  assert.equal(markerCorrupted.browserRegistered, false);
  assert.equal(mcp.index.servers.length, 1);
  assert.equal(existsSync(path.join(profileRoot, 'bai-foundation.json')), true);

  // Repair browser binary + matching sha256 -> next ensureFoundation MUST auto-register it!
  const repairedBytes = Buffer.from('repaired-shared-chromium-fixture');
  await writeFixture(sharedBrowserDir, 'chrome.exe', repairedBytes);
  await writeFixture(sharedBrowserDir, 'bai-browser.json', {
    schema: 1,
    mcpVersion: BROWSER_MCP_VERSION,
    playwrightVersion: PLAYWRIGHT_VERSION,
    revision: BROWSER_REVISION,
    platform: process.platform,
    arch: process.arch,
    executable: 'chrome.exe',
    sha256: createHash('sha256').update(repairedBytes).digest('hex'),
  });

  const markerRepaired = await ensureFoundation({
    clientRoot: fakeClient,
    profileRoot,
    workspaceRoot,
    skills,
    mcp,
    componentsDir: sharedCache,
    runtimeOptions: { skipSystemProbe: true, execPath: fakeElectronExe, isElectron: true },
  });
  assert.equal(markerRepaired.components.browser.status, 'installed');
  assert.equal(markerRepaired.browserRegistered, true);
  const browserServer = mcp.index.servers.find(s => s.id === BROWSER_MCP_ID);
  assert.ok(browserServer && browserServer.enabled);
  assert.equal(browserServer.args[0], process.platform === 'win32' ? RUN_AS_NODE_FLAG : 'ELECTRON_RUN_AS_NODE=1', 'browser MCP also inherits Electron run-as-node launch');

  // Once registered, if user explicitly removes browser MCP, subsequent ensureFoundation MUST respect removal!
  await mcp.remove({ id: BROWSER_MCP_ID, revision: mcp.index.revision });
  const markerAfterUserRemove = await ensureFoundation({
    clientRoot: fakeClient,
    profileRoot,
    workspaceRoot,
    skills,
    mcp,
    componentsDir: sharedCache,
    runtimeOptions: { skipSystemProbe: true, execPath: fakeElectronExe, isElectron: true },
  });
  assert.equal(markerAfterUserRemove.browserRegistered, true);
  assert.equal(mcp.index.servers.some(s => s.id === BROWSER_MCP_ID), false, 'must respect explicit user removal');
});

test('M5-3: ASAR writeAll handles short writes, enforces header/byte parity, loads natively in Electron 44, and verifies rg license & compliance', async t => {
  // 1. writeAll partial-write loop & zero-write stall guard
  const chunks = [];
  const shortWriteHandle = {
    async write(buf, offset, length) {
      const step = Math.min(3, length);
      chunks.push(Buffer.from(buf.subarray(offset, offset + step)));
      return { bytesWritten: step };
    },
  };
  const payload = Buffer.from('partial-write-integrity-check-0123456789');
  const totalWritten = await writeAll(shortWriteHandle, payload);
  assert.equal(totalWritten, payload.length);
  assert.equal(Buffer.concat(chunks).equals(payload), true);

  await assert.rejects(
    writeAll({ async write() { return { bytesWritten: 0 }; } }, Buffer.from('x')),
    /Short write stalled/,
  );

  // 2. Pack archive, verify header-size ceiling, and verify Electron 44 native load
  const root = await testDirectory(t);
  const srcDir = path.join(root, 'app-stage');
  await writeFixture(srcDir, 'package.json', { name: 'the-code', version: '0.2.0', type: 'module', main: 'desktop/main.mjs' });
  await writeFixture(srcDir, 'build-info.json', {
    schema: 1, product: 'The Code', version: '0.2.0', channel: 'candidate', profile: 'lite',
    buildId: 'm5.20261215-1800', builtAt: '2026-12-15T18:00:00.000Z',
    git: { commit: null, branch: 'v3-foundation', dirty: false, source: 'git' },
    display: '0.2.0-m5',
  });
  await writeFixture(srcDir, 'src/hello.mjs', 'export const GREETING = "hello-from-asar-中文";\n');
  await writeFixture(srcDir, 'ui/index.html', '<!doctype html><title>The Code</title>\n');
  await writeFixture(srcDir, 'desktop/icons/independent-agent.ico', Buffer.from([0x00, 0x00, 0x01, 0x00]));
  await writeFixture(srcDir, 'node_modules/native/conpty.node', Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
  await writeFixture(srcDir, 'tools/local-bridge-mcp.mjs', 'export const bridge = true;\n');

  // Header size ceiling check (matches readAsarHeader 64 MiB contract)
  await assert.rejects(
    createAsarArchive(srcDir, path.join(root, 'too-big-header.asar'), { unpack: shouldUnpackFromAsar, maxHeaderBytes: 16 }),
    /ASAR header size.*exceeds limit/,
  );

  const releaseDir = path.join(root, 'release-lite');
  const asarPath = path.join(releaseDir, 'resources', 'app.asar');
  const stats = await createAsarArchive(srcDir, asarPath, { unpack: shouldUnpackFromAsar });
  assert.equal(stats.packedFiles, 4);
  assert.equal(stats.unpackedFiles, 3);

  const parsed = await readAsarHeader(asarPath);
  const entries = listAsarEntries(parsed.header);
  const packedBytesSum = entries.filter(e => !e.unpacked).reduce((sum, e) => sum + e.size, 0);
  assert.equal(stats.asarBytes, parsed.headerSize + packedBytesSum, 'final ASAR byte length must equal header + packed payload');
  assert.equal((await readAsarFile(asarPath, 'src/hello.mjs', { parsed })).toString('utf8'), 'export const GREETING = "hello-from-asar-中文";\n');

  // Real Electron 44 native ASAR loading check
  const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (existsSync(electronExe)) {
    const probeScript = [
      "import fs from 'node:fs';",
      "import { pathToFileURL } from 'node:url';",
      'const asar = process.env.TEST_ASAR_PATH;',
      "const pkg = JSON.parse(fs.readFileSync(asar + '/package.json', 'utf8'));",
      "const mod = await import(pathToFileURL(asar + '/src/hello.mjs').href);",
      'process.stdout.write(JSON.stringify({ name: pkg.name, greeting: mod.GREETING }));',
    ].join('\n');
    const run = spawnSync(electronExe, ['--input-type=module', '-e', probeScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TEST_ASAR_PATH: asarPath },
    });
    assert.equal(run.status, 0, `Electron 44 must natively read & import app.asar: ${run.stderr}`);
    assert.deepEqual(JSON.parse(run.stdout.trim()), { name: 'the-code', greeting: 'hello-from-asar-中文' });
  }

  // Assemble complete synthetic lite release and validate with verifyPortable()
  await writeFixture(releaseDir, EXECUTABLE_NAME, 'fake-exe');
  await writeFixture(releaseDir, 'locales/en-US.pak', 'en');
  await writeFixture(releaseDir, 'locales/zh-CN.pak', 'zh');
  await writeFixture(releaseDir, 'runtime-snapshot.cmd', snapshotCommand());
  await writeFixture(releaseDir, '使用说明.txt', 'The Code lite release\r\n');

  const files = await hashInventory(releaseDir);
  const manifest = {
    schema: 2,
    product: 'The Code',
    profile: 'lite',
    version: '0.2.0',
    build: { channel: 'candidate', profile: 'lite', buildId: 'm5.20261215-1800', display: '0.2.0-m5', file: 'resources/app.asar/build-info.json' },
    builtAt: '2026-12-15T18:00:00.000Z',
    platform: 'win32',
    arch: 'x64',
    format: 'electron-asar-portable',
    executable: EXECUTABLE_NAME,
    application: 'resources/app.asar',
    locales: KEEP_ELECTRON_LOCALES,
    engine: { mode: 'on-demand', bundled: false, component: COMPONENT_ENGINE, version: '0.177.4', sha256: null },
    historyArchive: { format: 1 },
    relayInference: { officialAccountAuth: false },
    files,
  };
  const manifestPath = await writeFixture(releaseDir, 'manifest.json', manifest);
  await writeFixture(releaseDir, 'manifest.sha256', `${await hashFile(manifestPath)}  manifest.json\n`);

  const verified = await verifyPortable(releaseDir);
  assert.equal(verified.result, 'passed');
  assert.equal(verified.profile, 'lite');
  assert.deepEqual(verified.hygieneViolations, []);

  // File-count ceiling enforcement
  await assert.rejects(verifyPortable(releaseDir, { maxFiles: 3 }), /payloadFiles.*exceeds lite ceiling/);

  // Bundling rg.exe WITHOUT ripgrep license notice MUST fail verifyPortable
  const rgStage = path.join(root, 'rg-no-lic-stage');
  await fs.cp(srcDir, rgStage, { recursive: true });
  await writeFixture(rgStage, 'tools/bin/rg.exe', 'fake-rg');
  const rgRelease = path.join(root, 'rg-no-lic-release');
  await createAsarArchive(rgStage, path.join(rgRelease, 'resources', 'app.asar'), { unpack: shouldUnpackFromAsar });
  await writeFixture(rgRelease, EXECUTABLE_NAME, 'fake-exe');
  const rgFiles = await hashInventory(rgRelease);
  const rgManifestPath = await writeFixture(rgRelease, 'manifest.json', { ...manifest, files: rgFiles });
  await writeFixture(rgRelease, 'manifest.sha256', `${await hashFile(rgManifestPath)}  manifest.json\n`);
  await assert.rejects(verifyPortable(rgRelease), /missing ripgrep license notices/);

  // Inject commercial font leak inside app.asar -> verifyPortable MUST fail compliance scan
  const dirtyStage = path.join(root, 'dirty-stage');
  await fs.cp(srcDir, dirtyStage, { recursive: true });
  await writeFixture(dirtyStage, 'ui/style.css', `body { font-family: "${COMMERCIAL_FONT_TOKEN} Sans SC"; }\n`);
  const dirtyRelease = path.join(root, 'dirty-release');
  await createAsarArchive(dirtyStage, path.join(dirtyRelease, 'resources', 'app.asar'), { unpack: shouldUnpackFromAsar });
  await writeFixture(dirtyRelease, EXECUTABLE_NAME, 'fake-exe');
  const dirtyFiles = await hashInventory(dirtyRelease);
  const dirtyManifestPath = await writeFixture(dirtyRelease, 'manifest.json', { ...manifest, files: dirtyFiles });
  await writeFixture(dirtyRelease, 'manifest.sha256', `${await hashFile(dirtyManifestPath)}  manifest.json\n`);
  await assert.rejects(verifyPortable(dirtyRelease), /forbidden-commercial-font/);
});

test('M5-4: build CLI arguments, slim dependency filters, and excluded heavy packages work cleanly', async t => {
  assert.deepEqual(parseBuildArguments(['--profile=lite', '--archive']), { profile: 'lite', archive: true });
  assert.deepEqual(parseBuildArguments(['--profile', 'bundled', '--keep-releases=2']), { profile: 'bundled', keepReleases: 2 });
  assert.throws(() => parseBuildArguments(['--profile=unknown']), /lite 或 bundled/);

  const cmd = snapshotCommand();
  assert.match(cmd, /TheCode\.exe/);
  assert.match(cmd, /resources\\app\.asar\\scripts\\runtime-snapshot\.mjs/);
  assert.match(cmd, /ELECTRON_RUN_AS_NODE=1/);

  assert.equal(isSlimDependencyFile('dist/index.js'), true);
  assert.equal(isSlimDependencyFile('prebuilds/win32-x64/conpty.node'), true);
  assert.equal(isSlimDependencyFile('LICENSE'), true);
  assert.equal(isSlimDependencyFile('dist/index.js.map'), false);
  assert.equal(isSlimDependencyFile('types/index.d.ts'), false);
  assert.equal(isSlimDependencyFile('src/helper.ts'), false);
  assert.equal(isSlimDependencyFile('build/Release/addon.pdb'), false);

  const root = await testDirectory(t);
  await writeFixture(root, 'package.json', {
    dependencies: { core: '1.0.0' },
    optionalDependencies: { '@playwright/mcp': '0.0.83', '@napi-rs/canvas': '0.1.0' },
  });
  await writeFixture(root, 'node_modules/core/package.json', {
    name: 'core', version: '1.0.0', optionalDependencies: { '@napi-rs/canvas-win32-x64-msvc': '0.1.0' },
  });
  await writeFixture(root, 'node_modules/@playwright/mcp/package.json', { name: '@playwright/mcp', version: '0.0.83' });
  await writeFixture(root, 'node_modules/@napi-rs/canvas/package.json', { name: '@napi-rs/canvas', version: '0.1.0' });
  await writeFixture(root, 'node_modules/@napi-rs/canvas-win32-x64-msvc/package.json', { name: '@napi-rs/canvas-win32-x64-msvc', version: '0.1.0' });

  const resolved = await resolveProductionDependencies(root, { excludePackages: SLIM_EXCLUDED_PACKAGES });
  assert.deepEqual(resolved.packages.map(p => p.name), ['core']);
  assert.ok(resolved.skippedOptional.some(s => s.name === '@playwright/mcp' && s.reason === 'excluded-by-profile'));
  assert.ok(resolved.skippedOptional.some(s => s.name === '@napi-rs/canvas-win32-x64-msvc' && s.reason === 'excluded-by-profile'));
});

test('M5-5: recursive-descent SPDX parser, optional/missing dep audit, commercial font eradication, OSS storefront & cross-platform config', async t => {
  // 1. Deleted commercial font binaries & license
  for (const rel of [
    `ui/assets/fonts/${COMMERCIAL_FONT_TOKEN}_SansSC_Regular.ttf`,
    `ui/assets/fonts/${COMMERCIAL_FONT_TOKEN}_SansSC_Medium.ttf`,
    `ui/assets/fonts/${COMMERCIAL_FONT_TOKEN}_SansSC_Semibold.ttf`,
    `ui/assets/fonts/${COMMERCIAL_FONT_TOKEN}-Sans-LICENSE.txt`,
  ]) {
    assert.equal(existsSync(path.join(ROOT, rel)), false, `${rel} must be deleted`);
  }

  // 2. Cleaned source & built UI references (no exemptions!)
  for (const rel of [
    'ui-src/styles/tokens.css',
    'ui/style.css',
    'desktop/main.mjs',
    'src/http-preview.mjs',
    'ui-src/components/BottomTerminal.jsx',
    'test/conversation-find.test.mjs',
  ]) {
    const content = await fs.readFile(path.join(ROOT, rel), 'utf8');
    assert.equal(new RegExp(COMMERCIAL_FONT_TOKEN, 'i').test(content), false, `${rel} must not reference commercial font`);
  }

  // 3. SettingsPage default MCP token name updated
  const settingsRaw = await fs.readFile(path.join(ROOT, 'ui-src/pages/SettingsPage.jsx'), 'utf8');
  assert.match(settingsRaw, /useState\('Local MCP Client'\)/);

  // 4. package.json cleanup, slim scripts & pinned cross-platform electron-builder scripts
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['build:lite'], 'node scripts/build-portable.mjs --profile=lite');
  assert.equal(pkg.scripts['build:bundled'], 'node scripts/build-portable.mjs --profile=bundled');
  assert.equal(pkg.scripts['verify:oss'], 'node scripts/check-gate.mjs');
  assert.match(pkg.scripts['dist:win'], /dist-with-build-info\.mjs.*--target=win/);
  assert.match(pkg.scripts['dist:mac'], /dist-with-build-info\.mjs.*--target=mac/);
  assert.match(pkg.scripts['dist:linux'], /dist-with-build-info\.mjs.*--target=linux/);
  const distWrapperRaw = await fs.readFile(path.join(ROOT, 'scripts/dist-with-build-info.mjs'), 'utf8');
  assert.match(distWrapperRaw, /electron-builder@\d+\.\d+\.\d+/);
  for (const buildOnlyDep of ['@xterm/xterm', '@xterm/addon-fit', 'markdown-it']) {
    assert.equal(Object.hasOwn(pkg.dependencies, buildOnlyDep), false);
    assert.equal(Object.hasOwn(pkg.devDependencies, buildOnlyDep), true);
  }

  // 5. All OSS storefront docs, templates, CI & electron-builder.yml exist and parse cleanly
  const requiredDocs = [
    'README.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'THIRD_PARTY_NOTICES.md',
    'electron-builder.yml',
    'config/component-checksums.json',
    '.github/ISSUE_TEMPLATE/bug_report.yml',
    '.github/ISSUE_TEMPLATE/feature_request.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/workflows/ci.yml',
  ];
  for (const rel of requiredDocs) {
    const abs = path.join(ROOT, rel);
    assert.equal(existsSync(abs), true, `missing OSS storefront file: ${rel}`);
    const content = await fs.readFile(abs, 'utf8');
    assert.ok(content.trim().length > 80, `${rel} should have real content`);
  }

  const builderCfg = YAML.parse(await fs.readFile(path.join(ROOT, 'electron-builder.yml'), 'utf8'));
  assert.equal(builderCfg.asar, true);
  assert.ok(builderCfg.asarUnpack.includes('bundled-skills/**'));
  assert.ok(builderCfg.asarUnpack.includes('config/component-checksums.json'));
  assert.deepEqual(builderCfg.electronLanguages, ['en-US', 'zh-CN']);
  assert.equal(builderCfg.win.signAndEditExecutable, false);
  assert.equal(builderCfg.win.forceCodeSigning, false);
  assert.equal(builderCfg.nsis.unicode, true);
  assert.equal(builderCfg.mac.identity, null);
  assert.ok(builderCfg.files.includes('config/component-checksums.json'));
  assert.ok(builderCfg.files.includes('!src/acceptance-cleanup.mjs'));
  assert.ok(builderCfg.files.includes('!ui/DESIGN.md'));
  assert.ok(builderCfg.files.includes('tools/bin/rg*'), 'electron-builder files allowlist must include tools/bin/rg*');
  assert.ok(builderCfg.files.includes('licenses/native-tools/ripgrep/**'), 'electron-builder files allowlist must include ripgrep licenses');
  assert.ok(builderCfg.win.target.some(x => x.target === 'nsis') && builderCfg.win.target.some(x => x.target === 'portable'));
  assert.ok(builderCfg.mac.target.some(x => x.target === 'dmg') && builderCfg.mac.target.some(x => x.target === 'zip'));
  assert.ok(builderCfg.linux.target.some(x => x.target === 'AppImage') && builderCfg.linux.target.some(x => x.target === 'deb'));

  const ciCfg = YAML.parse(await fs.readFile(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
  assert.ok(ciCfg.jobs && Object.keys(ciCfg.jobs).length >= 2);

  // 6. Compliance gate: 0 source leaks across all 280+ files (including ui/style.css without exemptions)
  const hygiene = await scanSourceHygiene(ROOT);
  assert.deepEqual(hygiene.violations, [], `Unexpected hygiene violations: ${JSON.stringify(hygiene.violations)}`);

  const fontLeakSample = scanTextForLeaks('fake.css', `font-family: "${COMMERCIAL_FONT_TOKEN} Sans SC";`);
  assert.equal(fontLeakSample.some(v => v.rule === 'forbidden-commercial-font'), true);

  // 7. Recursive-descent SPDX expression parser strict unit tests (AND / OR / WITH / parentheses / fail-closed)
  assert.equal(evaluateSpdxExpression('GPL-3.0-only AND (MIT OR Apache-2.0)').allowed, false, 'GPL AND (MIT OR Apache-2.0) MUST be blocked');
  assert.equal(isStrongCopyleftLicense('GPL-3.0-only AND (MIT OR Apache-2.0)'), true);
  assert.equal(evaluateSpdxExpression('(MIT OR GPL-2.0-only) AND Apache-2.0').allowed, true, '(MIT OR GPL-2.0-only) AND Apache-2.0 MUST be allowed');
  assert.equal(isStrongCopyleftLicense('(MIT OR GPL-2.0-only) AND Apache-2.0'), false);
  assert.equal(evaluateSpdxExpression('(MIT AND GPL-2.0-only) OR Apache-2.0').allowed, true);
  assert.equal(evaluateSpdxExpression('AGPL-3.0-only WITH Autoconf-exception-3.0').allowed, false);
  assert.equal(evaluateSpdxExpression('(MIT AND Zlib)').allowed, true);
  assert.equal(evaluateSpdxExpression('(MIT OR GPL-3.0-or-later)').allowed, true);
  assert.equal(evaluateSpdxExpression('Apache-2.0 WITH LLVM-exception').allowed, true);
  // Malformed / unparseable expressions MUST fail closed
  for (const malformed of ['', '(MIT OR', 'MIT AND', 'AND MIT', 'MIT GPL', 'UNLICENSED', 'MIT ()']) {
    const res = evaluateSpdxExpression(malformed);
    assert.equal(res.allowed, false, `malformed/disallowed SPDX "${malformed}" must fail closed`);
    assert.equal(isStrongCopyleftLicense(malformed), true);
  }

  // 8. Production + optional dependency audit & fail-closed checks on missing/empty node_modules
  const depLic = await checkProductionLicenses(ROOT);
  assert.equal(depLic.ok, true, `Unexpected license violations: ${JSON.stringify(depLic)}`);
  assert.ok(depLic.packagesAudited >= 200, `expected full transitive audit (>=200), got ${depLic.packagesAudited}`);

  // Synthetic fixture 1: installed optionalDependency with GPL-3.0-only MUST FAIL!
  const optGplRoot = await testDirectory(t);
  await writeFixture(optGplRoot, 'package.json', {
    name: 'demo', version: '1.0.0', license: 'Apache-2.0',
    dependencies: { safe: '1.0.0' },
    optionalDependencies: { 'evil-opt': '1.0.0' },
  });
  await writeFixture(optGplRoot, 'node_modules/safe/package.json', { name: 'safe', version: '1.0.0', license: 'MIT' });
  await writeFixture(optGplRoot, 'node_modules/evil-opt/package.json', { name: 'evil-opt', version: '1.0.0', license: 'GPL-3.0-only' });
  const optAudit = await checkProductionLicenses(optGplRoot);
  assert.equal(optAudit.ok, false);
  assert.ok(optAudit.violations.some(v => v.name === 'evil-opt'));

  // Synthetic fixture 2: missing required dependency / 0 audited packages MUST FAIL!
  const emptyDepsRoot = await testDirectory(t);
  await writeFixture(emptyDepsRoot, 'package.json', {
    name: 'demo-empty', version: '1.0.0', license: 'Apache-2.0',
    dependencies: { missingPkg: '1.0.0' },
  });
  const emptyAudit = await checkProductionLicenses(emptyDepsRoot);
  assert.equal(emptyAudit.ok, false);
  assert.deepEqual(emptyAudit.missingRequired, ['missingPkg']);
});

test('M5-6 (R2-C fixes): Node 20.0+ CRC-32 fallback, upstream archive layout normalization, checksumsFile & error code, SPDX allowlist, npm dual-listed optional deps, and ripgrep manifest fail-closed', async t => {
  const root = await testDirectory(t);

  // 1. P1-2: Pure-JS CRC-32 fallback matches zlib.crc32 bit-for-bit & no static named crc32 import from node:zlib
  const installerSource = await fs.readFile(path.join(ROOT, 'src/component-installer.mjs'), 'utf8');
  assert.doesNotMatch(installerSource, /import\s*\{[^}]*\bcrc32\b[^}]*\}\s*from\s*['"]node:zlib['"]/);
  for (const sample of [
    Buffer.alloc(0),
    Buffer.from('hello-world-1234567890'),
    Buffer.from('中文校验-TheCode-r1247', 'utf8'),
    Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 37) & 0xff)),
  ]) {
    assert.equal(crc32Fallback(sample), zlib.crc32(sample) >>> 0);
  }

  // 2. P1-1: Missing checksum raises structured COMPONENT_CHECKSUM_REQUIRED + external checksumsFile & env support + symlink rejection
  let noFetchCalls = 0;
  await assert.rejects(
    installComponent(COMPONENT_BROWSER, {
      targetDir: path.join(root, 'missing-sha'),
      fetcher: async () => { noFetchCalls++; return Buffer.from('never'); },
    }),
    err => err.code === ERROR_COMPONENT_CHECKSUM_REQUIRED && /THECODE_COMPONENT_CHECKSUMS_FILE/.test(err.message),
  );
  await assert.rejects(
    installComponent(COMPONENT_ENGINE, {
      targetDir: path.join(root, 'missing-engine-sha'),
      checksumsFile: null,
      fetcher: async () => { noFetchCalls++; return Buffer.from('never'); },
    }),
    err => err.code === ERROR_COMPONENT_CHECKSUM_REQUIRED,
  );
  assert.equal(noFetchCalls, 0);

  // Upstream unprefixed Playwright archive (`chrome-win64/chrome.exe` without `chromium-1247/`) loaded via external checksumsFile!
  const upstreamChromeBytes = Buffer.from('UPSTREAM-PLAYWRIGHT-UNPREFIXED-1247');
  const upstreamChromeSha = createHash('sha256').update(upstreamChromeBytes).digest('hex');
  const upstreamIcuBytes = Buffer.from('UPSTREAM-ICU-DATA');
  const upstreamPlaywrightZip = buildZipBuffer([
    { name: 'chrome-win64/chrome.exe', data: upstreamChromeBytes, deflate: true },
    { name: 'chrome-win64/icudtl.dat', data: upstreamIcuBytes, deflate: false },
  ]);
  const upstreamPlaywrightZipSha = createHash('sha256').update(upstreamPlaywrightZip).digest('hex');

  const platformKey = `${process.platform}-${process.arch}`;
  const checksumsJsonPath = await writeFixture(root, 'release-checksums.json', {
    schema: 1,
    components: {
      [COMPONENT_BROWSER]: {
        [platformKey]: {
          packageKind: 'archive-zip',
          sha256: upstreamPlaywrightZipSha,
          executableSha256: upstreamChromeSha,
          executable: 'chromium-1247/chrome-win64/chrome.exe',
          archiveWrapPrefix: 'chromium-1247',
          archiveRootDirs: ['chrome-win64'],
        },
      },
    },
  });

  // P1-3 (Playwright) + P1-1 (THECODE_COMPONENT_CHECKSUMS_FILE)
  const pwNormalizedTarget = path.join(root, 'pw-normalized');
  const pwInstalled = await installComponent(COMPONENT_BROWSER, {
    targetDir: pwNormalizedTarget,
    env: { THECODE_COMPONENT_CHECKSUMS_FILE: checksumsJsonPath },
    requiredFiles: ['chromium-1247/chrome-win64/icudtl.dat'],
    fetcher: async () => upstreamPlaywrightZip,
  });
  assert.equal(pwInstalled.status, 'installed');
  assert.equal(pwInstalled.sha256, upstreamChromeSha);
  assert.equal(existsSync(path.join(pwNormalizedTarget, 'chromium-1247', 'chrome-win64', 'chrome.exe')), true);
  assert.equal(existsSync(path.join(pwNormalizedTarget, 'chromium-1247', 'chrome-win64', 'icudtl.dat')), true);
  assert.equal(existsSync(path.join(pwNormalizedTarget, 'chrome-win64')), false, 'unwrapped root dir should be cleanly moved under prefix');
  assert.equal((await getComponentStatus(COMPONENT_BROWSER, { targetDir: pwNormalizedTarget })).status, 'installed');

  // Symlinked checksumsFile must fail closed!
  const linkedChecksumsDir = path.join(root, 'linked-checksums-dir');
  await fs.mkdir(path.join(root, 'real-checksums-dir'), { recursive: true });
  await fs.copyFile(checksumsJsonPath, path.join(root, 'real-checksums-dir', 'cs.json'));
  await fs.symlink(path.join(root, 'real-checksums-dir'), linkedChecksumsDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(loadComponentChecksumsFile(path.join(linkedChecksumsDir, 'cs.json')), /链接|link/i);

  // 3. P1-3 (Codex flat upstream executable alias -> `bin/codex-app-server.exe`)
  const flatCodexBytes = Buffer.from('UPSTREAM-CODEX-FLAT-BINARY-0.177.4');
  const flatCodexSha = createHash('sha256').update(flatCodexBytes).digest('hex');
  const flatCodexZip = buildZipBuffer([
    { name: 'codex-x86_64-pc-windows-msvc.exe', data: flatCodexBytes, deflate: true },
  ]);
  const flatCodexZipSha = createHash('sha256').update(flatCodexZip).digest('hex');
  const codexNormalizedTarget = path.join(root, 'codex-normalized');
  const codexInstalled = await installComponent(COMPONENT_ENGINE, {
    targetDir: codexNormalizedTarget,
    packageKind: 'archive-zip',
    expectedSha256: flatCodexZipSha,
    expectedExecutableSha256: flatCodexSha,
    fileName: 'bin/codex-app-server.exe',
    archiveExecutableAliases: ['codex-x86_64-pc-windows-msvc.exe'],
    fetcher: async () => flatCodexZip,
  });
  assert.equal(codexInstalled.status, 'installed');
  assert.equal(codexInstalled.sha256, flatCodexSha);
  assert.equal(existsSync(path.join(codexNormalizedTarget, 'bin', 'codex-app-server.exe')), true);
  assert.equal(existsSync(path.join(codexNormalizedTarget, 'codex-x86_64-pc-windows-msvc.exe')), false);
  assert.equal((await getComponentStatus(COMPONENT_ENGINE, { targetDir: codexNormalizedTarget })).status, 'installed');

  // 4. P2-1: Explicit SPDX allowlist rejects unknown / proprietary / fake exceptions fail-closed
  assert.ok(ALLOWED_SPDX_LICENSES.has('MIT') && ALLOWED_SPDX_LICENSES.has('Apache-2.0') && ALLOWED_SPDX_LICENSES.has('Python-2.0'));
  assert.ok(ALLOWED_SPDX_EXCEPTIONS.has('LLVM-exception'));
  for (const disallowed of [
    'FOOBAR-99',
    'PROPRIETARY',
    'SEE LICENSE IN FOO',
    'Custom-Commercial-1.0',
    'MIT WITH FAKE-EXCEPTION-99',
    'GPL-3.0-only AND (MIT OR Apache-2.0)',
    'AGPL-3.0-only',
  ]) {
    assert.equal(evaluateSpdxExpression(disallowed).allowed, false, `"${disallowed}" must fail closed under SPDX allowlist`);
    assert.equal(isStrongCopyleftLicense(disallowed), true);
  }
  for (const allowed of [
    'MIT',
    'Apache-2.0 WITH LLVM-exception',
    'BlueOak-1.0.0',
    'MPL-2.0',
    'LGPL-3.0-only',
    '(MIT OR GPL-3.0-or-later)',
    '(MIT OR GPL-2.0-only) AND Apache-2.0',
    '(MIT OR PROPRIETARY)',
  ]) {
    assert.equal(evaluateSpdxExpression(allowed).allowed, true, `"${allowed}" should be allowed`);
  }

  // 5. P2-2: Dual-listed dependencies (present in BOTH `dependencies` and `optionalDependencies`) follow npm optional semantics
  const dualOptRoot = await testDirectory(t);
  await writeFixture(dualOptRoot, 'package.json', {
    name: 'dual-opt-demo', version: '1.0.0', license: 'Apache-2.0',
    dependencies: { core: '1.0.0', 'root-dual-opt': '1.0.0' },
    optionalDependencies: { 'root-dual-opt': '1.0.0' },
  });
  await writeFixture(dualOptRoot, 'node_modules/core/package.json', {
    name: 'core', version: '1.0.0', license: 'MIT',
    dependencies: { 'nested-dual-opt': '1.0.0' },
    optionalDependencies: { 'nested-dual-opt': '1.0.0' },
  });
  const dualAudit = await checkProductionLicenses(dualOptRoot);
  assert.equal(dualAudit.ok, true, `dual-listed missing optional deps must not fail audit: ${JSON.stringify(dualAudit)}`);
  assert.deepEqual(dualAudit.missingRequired, []);
  assert.ok(dualAudit.skippedOptional.some(s => s.name === 'root-dual-opt' && s.reason === 'not-installed'));
  assert.ok(dualAudit.skippedOptional.some(s => s.name === 'nested-dual-opt' && s.reason === 'not-installed'));

  // 6. P2-3: tools/manifest.json missing ripgrep entry fails closed when tools/bin/rg.exe exists
  const rgFailRoot = await testDirectory(t);
  const fakeRgBytes = Buffer.from('FAKE-RG-BINARY');
  await writeFixture(rgFailRoot, 'tools/bin/rg.exe', fakeRgBytes);
  await writeFixture(rgFailRoot, 'licenses/native-tools/ripgrep/LICENSE-MIT', 'MIT License');
  await writeFixture(rgFailRoot, 'tools/manifest.json', {
    schema: 1,
    tools: [{ id: 'node', version: '24.0.0', size: 10, sha256: 'a'.repeat(64) }],
  });
  await assert.rejects(verifyBundledRipgrep(rgFailRoot), /缺少有效的 ripgrep 校验条目/);

  // Adding valid matching ripgrep entry passes verification and records nativeToolRecords + license notices
  const fakeRgSha = createHash('sha256').update(fakeRgBytes).digest('hex');
  await writeFixture(rgFailRoot, 'tools/manifest.json', {
    schema: 1,
    tools: [{ id: 'ripgrep', version: '14.1.1', size: fakeRgBytes.length, sha256: fakeRgSha }],
  });
  const rgOk = await verifyBundledRipgrep(rgFailRoot);
  assert.equal(rgOk.hasRg, true);
  assert.equal(rgOk.nativeToolRecords.length, 1);
  assert.equal(rgOk.nativeToolRecords[0].sha256, fakeRgSha);
  assert.deepEqual(rgOk.rgLicenseNotices, ['licenses/native-tools/ripgrep/LICENSE-MIT']);
});

test('M5-7 (ASAR cutover hardening): resolveRuntimeLayout & LocalBridge resolve app.asar.unpacked engine and MCP script', async t => {
  const { resolveRuntimeLayout } = await import('../src/runtime-layout.mjs');
  const { LocalBridge } = await import('../src/local-bridge.mjs');
  const root = await testDirectory(t);
  const pkgRoot = path.join(root, 'TheCode-V3-bundled');
  const asarPath = path.join(pkgRoot, 'resources', 'app.asar');
  const unpackedEngine = path.join(pkgRoot, 'resources', 'app.asar.unpacked', 'engine', 'bin', 'codex-app-server.exe');
  const unpackedMcp = path.join(pkgRoot, 'resources', 'app.asar.unpacked', 'tools', 'local-bridge-mcp.mjs');
  await writeFixture(pkgRoot, 'resources/app.asar', Buffer.from('FAKE-ASAR'));
  await writeFixture(pkgRoot, 'resources/app.asar.unpacked/engine/bin/codex-app-server.exe', Buffer.from('FAKE-ENGINE'));
  await writeFixture(pkgRoot, 'resources/app.asar.unpacked/tools/local-bridge-mcp.mjs', '// mcp\n');
  const extData = path.join(root, 'external-data');
  await fs.mkdir(extData, { recursive: true });

  const layout = resolveRuntimeLayout({
    clientRoot: asarPath,
    execPath: path.join(pkgRoot, 'TheCode.exe'),
    platform: 'win32',
    argv: ['--bai-data-root', extData],
  });
  assert.equal(layout.mode, 'portable');
  assert.equal(layout.portableRoot, pkgRoot);
  assert.equal(layout.runtimeRoot, extData);
  assert.equal(layout.enginePath, unpackedEngine);

  const { resolveDriverSpawnCwd } = await import('../src/host/engine-driver.mjs');
  const bridge = new LocalBridge(extData, { clientRoot: asarPath });
  assert.equal(bridge.sourceMcpScriptPath, unpackedMcp);
  assert.equal(shouldUnpackFromAsar('bundled-skills/direct-research/SKILL.md'), true);
  assert.equal(resolveDriverSpawnCwd(asarPath), path.join(pkgRoot, 'resources', 'app.asar.unpacked'));
});
