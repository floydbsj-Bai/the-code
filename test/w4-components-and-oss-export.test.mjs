import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import {
  COMPONENT_BROWSER,
  COMPONENT_ENGINE,
  ERROR_COMPONENT_CHECKSUM_REQUIRED,
  extractTarZstSafe,
  getComponentStatus,
  installComponent,
  loadComponentChecksumsFile,
  resolveDefaultChecksumsFile,
} from '../src/component-installer.mjs';
import { resolvePortableEngineAsync, resolveRuntimeLayout } from '../src/runtime-layout.mjs';
import { generateChecksumsManifest, hashFileSafe } from '../scripts/generate-component-checksums.mjs';
import {
  isPrivateTestFile,
  scanOssTreeHygiene,
  scanSourceHygiene,
  scanTextForLeaks,
} from '../scripts/check-gate.mjs';
import {
  OSS_ALLOWLIST_SCRIPTS,
  exportOssRepo,
  pruneExportedPackageJson,
  sanitizeExportedIconsJs,
  verifyExportedProjectConsistency,
} from '../scripts/export-oss-repo.mjs';
import { testDirectory } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Pure-Node USTAR tar archive builder (zero external binary dependency) for deterministic
 * `.tar.zst` extraction, ZipSlip, symlink, and hardlink security tests.
 * @param {Array<{ name: string, data?: Buffer | string, typeflag?: '0' | '1' | '2' | '5', linkname?: string }>} entries
 * @returns {Buffer}
 */
function buildUstarTarBuffer(entries) {
  const blocks = [];
  const nowOctal = Math.floor(Date.now() / 1000).toString(8).padStart(11, '0');
  for (const entry of entries) {
    const typeflag = entry.typeflag ?? '0';
    const data = typeflag === '0'
      ? (Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8'))
      : Buffer.alloc(0);
    const hdr = Buffer.alloc(512, 0);
    hdr.write(entry.name, 0, 100, 'utf8');
    hdr.write((typeflag === '5' ? '0000755' : '0000644') + '\0', 100, 8, 'ascii');
    hdr.write('0000000\0', 108, 8, 'ascii');
    hdr.write('0000000\0', 116, 8, 'ascii');
    hdr.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    hdr.write(nowOctal + '\0', 136, 12, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr.write(typeflag, 156, 1, 'ascii');
    if (entry.linkname) hdr.write(entry.linkname, 157, 100, 'utf8');
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += hdr[i];
    hdr.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(hdr);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem > 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function buildTarZstBuffer(entries) {
  return zlib.zstdCompressSync(buildUstarTarBuffer(entries));
}

async function writeFixture(root, rel, content) {
  const full = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, typeof content === 'object' && !Buffer.isBuffer(content) ? JSON.stringify(content, null, 2) : content);
  return full;
}

test('W4-C1: .tar.zst archive install, ZipSlip/symlink/hardlink rejection, size ceiling, and default checksums manifest discovery', async t => {
  const root = await testDirectory(t);
  const cacheRoot = path.join(root, 'components');

  // 1. Default bundled checksums manifest resolves cleanly and is schema-1 valid with null unmeasured platforms
  const defaultManifestPath = resolveDefaultChecksumsFile(ROOT);
  assert.equal(defaultManifestPath, path.join(ROOT, 'config', 'component-checksums.json'));
  const loadedDefault = await loadComponentChecksumsFile(defaultManifestPath);
  assert.equal(loadedDefault.schema, 1);
  assert.equal(loadedDefault.components[COMPONENT_ENGINE]['win32-x64'].packageKind, 'archive-tar-zst');
  assert.match(loadedDefault.components[COMPONENT_ENGINE]['win32-x64'].sha256, /^[a-f0-9]{64}$/);
  assert.equal(loadedDefault.components[COMPONENT_ENGINE]['darwin-arm64'].sha256, null);
  assert.equal(loadedDefault.components[COMPONENT_BROWSER]['win32-x64'].sha256, null);

  // Also prefers app.asar.unpacked/config/component-checksums.json when invoked from app.asar
  const fakeAsar = path.join(root, 'pkg', 'resources', 'app.asar');
  const unpackedCs = await writeFixture(path.join(root, 'pkg', 'resources', 'app.asar.unpacked'), 'config/component-checksums.json', { schema: 1, components: {} });
  await writeFixture(path.join(root, 'pkg', 'resources'), 'app.asar', 'asar-stub');
  assert.equal(resolveDefaultChecksumsFile(fakeAsar), unpackedCs);

  // Skips same-name directories and continues to subsequent regular-file candidates (never returns a directory)
  const dirTrapRoot = path.join(root, 'dir-trap-client');
  await fs.mkdir(path.join(dirTrapRoot, 'config', 'component-checksums.json'), { recursive: true });
  assert.equal(resolveDefaultChecksumsFile(dirTrapRoot), null);
  const fallbackUnpackedFile = await writeFixture(
    dirTrapRoot,
    'app.asar.unpacked/config/component-checksums.json',
    { schema: 1, components: {} },
  );
  assert.equal(resolveDefaultChecksumsFile(dirTrapRoot), fallbackUnpackedFile);

  const asarDirTrap = path.join(root, 'asar-dir-trap', 'resources', 'app.asar');
  await fs.mkdir(path.join(`${asarDirTrap}.unpacked`, 'config', 'component-checksums.json'), { recursive: true });
  const asarFallbackFile = await writeFixture(asarDirTrap, 'config/component-checksums.json', { schema: 1, components: {} });
  assert.equal(resolveDefaultChecksumsFile(asarDirTrap), asarFallbackFile);

  // Explicit checksumsFile: null disables default manifest and fails closed before download
  let fetchCount = 0;
  await assert.rejects(
    installComponent(COMPONENT_ENGINE, {
      componentsDir: cacheRoot,
      checksumsFile: null,
      fetcher: async () => { fetchCount += 1; return Buffer.from('never'); },
    }),
    err => err.code === ERROR_COMPONENT_CHECKSUM_REQUIRED,
  );
  assert.equal(fetchCount, 0);

  // 2. End-to-end valid .tar.zst install into shared component cache
  const exeBytes = Buffer.from('REAL-CODEX-APP-SERVER-TAR-ZST-PAYLOAD-0.177.4');
  const exeSha = createHash('sha256').update(exeBytes).digest('hex');
  const pkgMeta = JSON.stringify({ layoutVersion: 1, version: '0.177.4', entrypoint: 'bin/codex-app-server.exe' });
  const goodTarZst = buildTarZstBuffer([
    { name: 'codex-package.json', data: pkgMeta },
    { name: 'bin/codex-app-server.exe', data: exeBytes },
    { name: 'bin/codex-code-mode-host.exe', data: 'host-companion' },
  ]);
  const goodTarZstSha = createHash('sha256').update(goodTarZst).digest('hex');

  const phases = [];
  const installed = await installComponent(COMPONENT_ENGINE, {
    componentsDir: cacheRoot,
    packageKind: 'archive-tar-zst',
    expectedSha256: goodTarZstSha,
    expectedExecutableSha256: exeSha,
    fileName: 'bin/codex-app-server.exe',
    requiredFiles: ['codex-package.json', 'bin/codex-code-mode-host.exe'],
    onProgress: ev => phases.push(ev.phase),
    fetcher: async () => goodTarZst,
  });
  assert.equal(installed.status, 'installed');
  assert.equal(installed.packageKind, 'archive-tar-zst');
  assert.equal(installed.sha256, exeSha);
  assert.equal(installed.archiveSha256, goodTarZstSha);
  assert.equal(installed.extractedFiles, 3);
  assert.ok(phases.includes('extracting') && phases.includes('installed'));
  assert.equal(existsSync(path.join(installed.path, 'artifact.tar.zst')), false);
  assert.equal((await getComponentStatus(COMPONENT_ENGINE, { componentsDir: cacheRoot })).status, 'installed');

  // 3. ZipSlip path traversal inside .tar.zst MUST be blocked BEFORE extraction with zero escapes!
  const evilSlipTarZst = buildTarZstBuffer([
    { name: '../tar-zst-escape.txt', data: 'PWNED' },
    { name: 'bin/codex-app-server.exe', data: 'engine' },
  ]);
  const slipTarget = path.join(root, 'slip-target');
  await assert.rejects(
    installComponent(COMPONENT_ENGINE, {
      targetDir: slipTarget,
      packageKind: 'archive-tar-zst',
      expectedSha256: createHash('sha256').update(evilSlipTarZst).digest('hex'),
      fileName: 'bin/codex-app-server.exe',
      fetcher: async () => evilSlipTarZst,
    }),
    /ZipSlip|穿越/,
  );
  assert.equal(existsSync(slipTarget), false);
  assert.equal(existsSync(path.join(root, 'tar-zst-escape.txt')), false);

  // 4. Symlink entry inside .tar.zst MUST be rejected!
  const symlinkTarZstPath = await writeFixture(root, 'evil-symlink.tar.zst', buildTarZstBuffer([
    { name: 'bin/target.txt', data: 'ok' },
    { name: 'bin/evil-sym', typeflag: '2', linkname: 'target.txt' },
  ]));
  await assert.rejects(
    extractTarZstSafe(symlinkTarZstPath, path.join(root, 'sym-out')),
    /符号链接/,
  );

  // 5. Hardlink entry inside .tar.zst MUST be rejected!
  const hardlinkTarZstPath = await writeFixture(root, 'evil-hardlink.tar.zst', buildTarZstBuffer([
    { name: 'bin/target.txt', data: 'ok' },
    { name: 'bin/evil-hl', typeflag: '1', linkname: 'bin/target.txt' },
  ]));
  await assert.rejects(
    extractTarZstSafe(hardlinkTarZstPath, path.join(root, 'hl-out')),
    /硬链接/,
  );

  // 6. Decompressed TAR byte-ceiling (zstd bomb guard) rejects oversized payload
  const bigTarZstPath = await writeFixture(root, 'oversized.tar.zst', buildTarZstBuffer([
    { name: 'bin/big.bin', data: Buffer.alloc(4096, 0x41) },
  ]));
  await assert.rejects(
    extractTarZstSafe(bigTarZstPath, path.join(root, 'bomb-out'), { maxBytes: 512 }),
    /体积超限/,
  );
});

test('W4-C1: generate-component-checksums.mjs hashes local archives & install dirs safely and rejects symlinks', async t => {
  const root = await testDirectory(t);
  const scanDir = path.join(root, 'archives');
  const engineDir = path.join(root, 'engine-install');
  const browserDir = path.join(root, 'browser-install');
  const outPath = path.join(root, 'out', 'component-checksums.json');

  const engineArchiveBytes = buildTarZstBuffer([{ name: 'bin/codex-app-server.exe', data: 'engine-archive-payload' }]);
  const engineArchiveSha = createHash('sha256').update(engineArchiveBytes).digest('hex');
  await writeFixture(scanDir, 'codex-app-server-package-x86_64-pc-windows-msvc.tar.zst', engineArchiveBytes);

  const engineExeBytes = Buffer.from('real-engine-exe-bytes');
  const engineExeSha = createHash('sha256').update(engineExeBytes).digest('hex');
  await writeFixture(engineDir, 'bin/codex-app-server.exe', engineExeBytes);

  const chromeExeBytes = Buffer.from('real-chrome-exe-bytes');
  const chromeExeSha = createHash('sha256').update(chromeExeBytes).digest('hex');
  await writeFixture(browserDir, 'chromium-1247/chrome-win64/chrome.exe', chromeExeBytes);

  const res = await generateChecksumsManifest({
    scanDir,
    engineDir,
    browserDir,
    platform: 'win32-x64',
    outputPath: outPath,
  });
  assert.equal(res.outputPath, outPath);
  assert.equal(res.manifest.schema, 1);
  assert.equal(res.manifest.components[COMPONENT_ENGINE]['win32-x64'].sha256, engineArchiveSha);
  assert.equal(res.manifest.components[COMPONENT_ENGINE]['win32-x64'].executableSha256, engineExeSha);
  assert.equal(res.manifest.components[COMPONENT_BROWSER]['win32-x64'].executableSha256, chromeExeSha);
  assert.equal(res.manifest.components[COMPONENT_BROWSER]['win32-x64'].sha256, null);
  assert.equal(res.manifest.components[COMPONENT_ENGINE]['linux-x64'].sha256, null);

  // Generated JSON must pass loadComponentChecksumsFile and contain ZERO machine paths
  const rawJson = await fs.readFile(outPath, 'utf8');
  assert.equal(rawJson.includes(root), false);
  const reloaded = await loadComponentChecksumsFile(outPath);
  assert.equal(reloaded.components[COMPONENT_ENGINE]['win32-x64'].sha256, engineArchiveSha);

  // Symlinked file input MUST fail closed
  const linkDir = path.join(root, 'linked-archives');
  await fs.symlink(scanDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    hashFileSafe(path.join(linkDir, 'codex-app-server-package-x86_64-pc-windows-msvc.tar.zst')),
    /链接|link/i,
  );

  // CLI smoke check
  const cliOut = path.join(root, 'cli-out.json');
  const cliRun = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'generate-component-checksums.mjs'),
    '--scan-dir', scanDir,
    '--engine-dir', engineDir,
    '--platform', 'win32-x64',
    '--out', cliOut,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(cliRun.status, 0, cliRun.stderr);
  const cliLoaded = await loadComponentChecksumsFile(cliOut);
  assert.equal(cliLoaded.components[COMPONENT_ENGINE]['win32-x64'].sha256, engineArchiveSha);
});

test('W4-C1: runtime-layout falls back to shared component cache for lite portable installs without overriding bundled engine', async t => {
  const root = await testDirectory(t);
  const pkgRoot = path.join(root, 'TheCode-lite');
  const asarPath = path.join(pkgRoot, 'resources', 'app.asar');
  const cacheRoot = path.join(root, 'shared-cache');
  await writeFixture(pkgRoot, 'resources/app.asar', 'fake-asar');

  // Install codex-engine into shared cache via installComponent
  const enginePayload = Buffer.from('SHARED-CACHE-CODEX-ENGINE-0.177.4');
  const engineSha = createHash('sha256').update(enginePayload).digest('hex');
  const installed = await installComponent(COMPONENT_ENGINE, {
    componentsDir: cacheRoot,
    packageKind: 'binary',
    expectedSha256: engineSha,
    fileName: 'bin/codex-app-server.exe',
    fetcher: async () => enginePayload,
  });

  // 1. Lite package (no bundled engine) resolves enginePath from shared component cache
  const liteLayout = resolveRuntimeLayout({
    clientRoot: asarPath,
    execPath: path.join(pkgRoot, 'TheCode.exe'),
    platform: 'win32',
    componentsDir: cacheRoot,
  });
  assert.equal(liteLayout.mode, 'portable');
  assert.equal(liteLayout.enginePath, installed.executablePath);

  // 2. Async helper also verifies SHA-256 and resolves shared-cache engine
  const asyncResolved = await resolvePortableEngineAsync({
    clientRoot: asarPath,
    componentsDir: cacheRoot,
  });
  assert.equal(asyncResolved.status, 'installed');
  assert.equal(asyncResolved.source, 'shared-cache');
  assert.equal(asyncResolved.executablePath, installed.executablePath);

  // 3. Symlinked components cache is rejected safely (falls back to missing bundled path)
  const linkedCache = path.join(root, 'linked-cache');
  await fs.symlink(cacheRoot, linkedCache, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedLayout = resolveRuntimeLayout({
    clientRoot: asarPath,
    execPath: path.join(pkgRoot, 'TheCode.exe'),
    platform: 'win32',
    componentsDir: linkedCache,
  });
  assert.equal(linkedLayout.enginePath, path.join(asarPath, 'engine', 'bai-agent.exe'));

  // 4. Once bundled engine exists under app.asar.unpacked/engine/, bundled takes precedence over shared cache
  const bundledExe = await writeFixture(
    path.join(pkgRoot, 'resources', 'app.asar.unpacked'),
    'engine/bin/codex-app-server.exe',
    'bundled-engine',
  );
  const bundledLayout = resolveRuntimeLayout({
    clientRoot: asarPath,
    execPath: path.join(pkgRoot, 'TheCode.exe'),
    platform: 'win32',
    componentsDir: cacheRoot,
  });
  assert.equal(bundledLayout.enginePath, bundledExe);
});

test('W4-C1: check-gate privacy rules catch double-backslash paths, new personal markers, and skip private migration tests', async () => {
  const personalChar = '\u767d';
  const samples = [
    { rule: 'personal-home-path', text: `const p = "C:\\\\Users\\\\${personalChar}\\\\Desktop";` },
    { rule: 'personal-home-path', text: `const p = "C:/Users/${personalChar}/work";` },
    { rule: 'personal-core-dir', text: `const d = "D:\\\\${['Co', 're'].join('')}\\\\notes";` },
    { rule: 'personal-core-dir', text: `const d = "D:/${['Co', 're'].join('')}/x";` },
    { rule: 'personal-core-doc', text: `ref: ${personalChar}.md` },
    { rule: 'personal-skills-dir', text: `dir = "~/.${['bai', 'skills'].join('-')}/foo"` },
    { rule: 'personal-collab-dir', text: `dir = "${['Agent\u534f\u4f5c', '\u4e2d\u5fc3'].join('')}"` },
    { rule: 'personal-trial-dir', text: `dir = "${['TheCode', 'V3Trial'].join('')}"` },
    { rule: 'private-vps', text: `host = "${['bwh', '-lax'].join('')}"` },
    { rule: 'private-vps', text: `vps = "${['\u642c\u74e6', '\u5de5'].join('')}"` },
  ];
  for (const { rule, text } of samples) {
    const hits = scanTextForLeaks('sample.mjs', text);
    assert.ok(hits.some(h => h.rule === rule), `expected rule ${rule} to match sample`);
  }

  // Must NOT false-positive on legitimate `.bai-skills-owner.json` marker file
  const markerHits = scanTextForLeaks('src/skill-packages.mjs', "path.join(dir, '.bai-skills-owner.json')");
  assert.deepEqual(markerHits, []);

  // Private migration test blocklist checks
  assert.equal(isPrivateTestFile('test/test_prepare_final_preservation.py'), true);
  assert.equal(isPrivateTestFile('test/test_preserve_migration.py'), true);
  assert.equal(isPrivateTestFile('test/test_project_restored_history.py'), true);
  assert.equal(isPrivateTestFile('test/closed-host-acceptance.test.mjs'), true);
  assert.equal(isPrivateTestFile('test/migration-readiness.test.mjs'), true);
  assert.equal(isPrivateTestFile('test/w4-components-and-oss-export.test.mjs'), false);

  // AGENTS.md stays concise (<= 120 lines) and passes hygiene with 0 violations
  const agentsContent = await fs.readFile(path.join(ROOT, 'AGENTS.md'), 'utf8');
  const agentsLines = agentsContent.split(/\r?\n/);
  const lineCount = agentsLines.at(-1) === '' ? agentsLines.length - 1 : agentsLines.length;
  assert.ok(lineCount <= 120, `AGENTS.md has ${lineCount} lines > 120`);
  assert.deepEqual(scanTextForLeaks('AGENTS.md', agentsContent), []);

  // Real-looking high-entropy key MUST still be blocked even with allowSyntheticTestFixtures: true
  const realLookingKey = ['sk', 'proj', '9fK2mP7vQ4wR8tL3xN5cB1zY6aD0eH'].join('-');
  const realKeyHits = scanTextForLeaks('test/leak.test.mjs', `const k = '${realLookingKey}';`, { allowSyntheticTestFixtures: true });
  assert.ok(realKeyHits.some(h => h.rule === 'openai-proj-key'), 'real-looking secret in test file must never be exempted');

  // Repo-wide public source + public test hygiene scan passes with 0 violations
  const hygiene = await scanSourceHygiene(ROOT, { includePublicTests: true });
  assert.deepEqual(hygiene.violations, [], `Unexpected violations: ${JSON.stringify(hygiene.violations)}`);
});

test('W4-C1: export-oss-repo.mjs exports clean allowlisted tree with zero git/remote ops, sanitizes icons/package.json, and passes zero-exemption scanOssTreeHygiene', async t => {
  // 1. Static guard: export-oss-repo.mjs must NEVER invoke git/gh/remote/child_process
  const exporterSrc = await fs.readFile(path.join(ROOT, 'scripts', 'export-oss-repo.mjs'), 'utf8');
  assert.doesNotMatch(exporterSrc, /node:child_process|child_process/);
  assert.doesNotMatch(exporterSrc, /\bgit\s+(?:remote|push|commit|init)\b|\bgh\s+repo\b/);

  // 2. Unit checks for icon sanitizer (including idempotency) & package.json script pruner
  const iconsRaw = await fs.readFile(path.join(ROOT, 'ui-src', 'lib', 'icons.js'), 'utf8');
  const isDevRepoTree = iconsRaw.includes('\u767d');
  const sanitizedIcons = sanitizeExportedIconsJs(iconsRaw);
  assert.equal(sanitizedIcons.replacements, isDevRepoTree ? 2 : 0);
  assert.equal(sanitizedIcons.content.includes('\u767d'), false);
  const idempotentIcons = sanitizeExportedIconsJs(sanitizedIcons.content);
  assert.equal(idempotentIcons.replacements, 0);
  assert.equal(idempotentIcons.content, sanitizedIcons.content);

  const prunedPkg = pruneExportedPackageJson({
    name: 'the-code',
    version: '0.2.0',
    scripts: {
      'verify:oss': 'node scripts/check-gate.mjs',
      'qa:engine-tools': 'node scripts/qa-engine-tools.mjs',
      'qa:engine-extensions': 'node scripts/qa-engine-extensions.mjs',
    },
  });
  assert.deepEqual(prunedPkg.removedScripts.sort(), ['qa:engine-extensions', 'qa:engine-tools']);
  assert.equal(prunedPkg.pkg.scripts['verify:oss'], 'node scripts/check-gate.mjs');
  assert.equal(prunedPkg.pkg.scripts['verify:oss:export'], 'node scripts/check-gate.mjs --oss-export');

  // 3. Reject exporting inside sourceRoot (overlap safety guard)
  await assert.rejects(
    exportOssRepo({ sourceRoot: ROOT, outDir: path.join(ROOT, 'nested-export-overlap-guard') }),
    /重叠/,
  );

  // 4. Full live export of repository into an isolated external OS temp directory
  const externalTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'thecode-oss-export-test-'));
  t.after(() => fs.rm(externalTmp, { recursive: true, force: true }));
  const outDir = path.join(externalTmp, 'oss-export');
  const result = await exportOssRepo({ sourceRoot: ROOT, outDir });
  assert.equal(result.outDir, outDir);
  assert.ok(result.copiedFilesCount > 100);
  assert.equal(result.iconsSanitizedCount, isDevRepoTree ? 2 : 0);
  if (isDevRepoTree) {
    assert.ok(result.removedNpmScripts.includes('qa:engine-tools'));
  } else {
    assert.equal(result.removedNpmScripts.length, 0);
  }
  assert.deepEqual(result.hygiene.violations, []);
  assert.ok(result.hygiene.filesScanned > 100);
  assert.equal(result.consistency.ok, true);
  assert.equal(result.consistency.iconsIdempotent, true);
  assert.ok(result.consistency.checkedScripts > 0);
  assert.ok(result.consistency.checkedLocalFiles.includes('scripts/check-gate.mjs'));
  assert.ok(result.consistency.checkedLocalFiles.includes('src/http-preview.mjs'));
  assert.ok(result.consistency.checkedLocalFiles.includes('src/v3/daemon-entry.mjs'));

  // Required OSS storefront & Wave 4 files exist in export
  for (const required of [
    'LICENSE',
    'README.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'THIRD_PARTY_NOTICES.md',
    'electron-builder.yml',
    'config/component-checksums.json',
    'scripts/check-gate.mjs',
    'scripts/export-oss-repo.mjs',
    'scripts/generate-component-checksums.mjs',
    'tools/local-bridge-mcp.mjs',
    'test/w4-components-and-oss-export.test.mjs',
  ]) {
    assert.equal(existsSync(path.join(outDir, ...required.split('/'))), true, `missing exported file: ${required}`);
  }

  // Private files & heavy binary dirs MUST NOT exist in export
  for (const forbidden of [
    'STATE.md',
    'src/acceptance-cleanup.mjs',
    'scripts/acceptance-cleanup.mjs',
    'scripts/audit-migration-dependencies.py',
    'scripts/v3-trial-shortcut.mjs',
    'scripts/qa-engine-tools.mjs',
    'ui/DESIGN.md',
    'tools/bin',
    'tools/playwright',
    'licenses/browser',
    'test/test_preserve_migration.py',
    'test/test_prepare_final_preservation.py',
    'test/closed-host-acceptance.test.mjs',
    'test/migration-readiness.test.mjs',
    'test/acceptance-cleanup.test.mjs',
  ]) {
    assert.equal(existsSync(path.join(outDir, ...forbidden.split('/'))), false, `private file leaked into export: ${forbidden}`);
  }

  // Exported scripts match allowlist exclusively
  const exportedScripts = (await fs.readdir(path.join(outDir, 'scripts'))).map(name => `scripts/${name}`).sort();
  assert.deepEqual(exportedScripts, [...OSS_ALLOWLIST_SCRIPTS].sort());

  // Exported icons.js is sanitized while source icons.js remains untouched
  const exportedIcons = await fs.readFile(path.join(outDir, 'ui-src', 'lib', 'icons.js'), 'utf8');
  assert.equal(exportedIcons.includes('\u767d'), false);
  assert.equal(await fs.readFile(path.join(ROOT, 'ui-src', 'lib', 'icons.js'), 'utf8'), iconsRaw);

  // Refuses non-empty target without --clean, succeeds with clean: true
  await assert.rejects(exportOssRepo({ sourceRoot: ROOT, outDir, clean: false }), /非空/);
  const reExport = await exportOssRepo({ sourceRoot: ROOT, outDir, clean: true });
  assert.deepEqual(reExport.hygiene.violations, []);

  // Verify `check-gate.mjs --oss-export` skips STATE.md checks and passes hygiene + syntax/JSDoc + LICENSE on exported tree
  const gateRun = spawnSync(
    process.execPath,
    [path.join(outDir, 'scripts', 'check-gate.mjs'), '--oss-export', '--root', outDir, '--skip-tests'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.doesNotMatch(gateRun.stdout, /STATE\.md/, '--oss-export must skip STATE.md checks');
  assert.match(gateRun.stdout, /PASS \| experiments\/ 已清空/);
  assert.match(gateRun.stdout, /PASS \| 根目录 Apache-2\.0 开源许可证/);
  assert.match(gateRun.stdout, /PASS \| 个人路径、私钥与商业字体合规拦截/);
  assert.match(gateRun.stdout, /PASS \| 静态语法、导入与 JSDoc 类型门禁/);

  // Verify direct call to verifyExportedProjectConsistency passes on clean export and catches broken scripts / non-idempotent icons
  const directConsistency = await verifyExportedProjectConsistency(outDir);
  assert.equal(directConsistency.ok, true);
  assert.equal(directConsistency.iconsIdempotent, true);

  const exportedPkgPath = path.join(outDir, 'package.json');
  const originalExportedPkg = await fs.readFile(exportedPkgPath, 'utf8');
  const parsedExportedPkg = JSON.parse(originalExportedPkg);

  // Missing local script reference (`node scripts/...` and `node src/...`) MUST fail closed
  await fs.writeFile(
    exportedPkgPath,
    JSON.stringify({
      ...parsedExportedPkg,
      scripts: {
        ...parsedExportedPkg.scripts,
        'broken:script': 'node scripts/missing-private-script.mjs',
        'broken:src': 'node src/missing-entry.mjs',
      },
    }, null, 2),
    'utf8',
  );
  await assert.rejects(
    verifyExportedProjectConsistency(outDir),
    err => Array.isArray(err.issues)
      && err.issues.some(msg => msg.includes('scripts/missing-private-script.mjs'))
      && err.issues.some(msg => msg.includes('src/missing-entry.mjs')),
  );

  // Dangling `npm run <target>` referencing a pruned private script MUST fail closed
  await fs.writeFile(
    exportedPkgPath,
    JSON.stringify({
      ...parsedExportedPkg,
      scripts: {
        ...parsedExportedPkg.scripts,
        'broken:chain': 'npm run doctor && npm run qa:engine-tools',
      },
    }, null, 2),
    'utf8',
  );
  await assert.rejects(
    verifyExportedProjectConsistency(outDir),
    err => Array.isArray(err.issues) && err.issues.some(msg => msg.includes('npm run qa:engine-tools')),
  );
  await fs.writeFile(exportedPkgPath, originalExportedPkg, 'utf8');

  // Re-introducing unsanitized personal comment into exported icons.js MUST fail idempotency check
  const exportedIconsPath = path.join(outDir, 'ui-src', 'lib', 'icons.js');
  const cleanExportedIcons = await fs.readFile(exportedIconsPath, 'utf8');
  const unsanitizedFixture = isDevRepoTree
    ? iconsRaw
    : `// Design Freeze · 2026-12-09 ${['\u767d', '亲选锁定'].join('')}\n${cleanExportedIcons}`;
  await fs.writeFile(exportedIconsPath, unsanitizedFixture, 'utf8');
  await assert.rejects(
    verifyExportedProjectConsistency(outDir),
    err => Array.isArray(err.issues) && err.issues.some(msg => msg.includes('ui-src/lib/icons.js')),
  );
  // Already-neutralized icons.js passes cleanly without error
  await fs.writeFile(exportedIconsPath, cleanExportedIcons, 'utf8');
  assert.equal((await verifyExportedProjectConsistency(outDir)).iconsIdempotent, true);

  // Injecting a private file or double-backslash leak into exported tree MUST fail scanOssTreeHygiene
  await writeFixture(outDir, 'STATE.md', '# leaked state\n');
  await writeFixture(outDir, 'test/leaked.test.mjs', `const x = "C:\\\\Users\\\\${'\u767d'}\\\\secret";\n`);
  const dirty = await scanOssTreeHygiene(outDir, { includeTests: true });
  assert.ok(dirty.violations.some(v => v.file === 'STATE.md' && v.rule === 'forbidden-private-file'));
  assert.ok(dirty.violations.some(v => v.file === 'test/leaked.test.mjs' && v.rule === 'personal-home-path'));
});
