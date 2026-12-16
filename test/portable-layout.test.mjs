import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveRuntimeLayout } from '../src/runtime-layout.mjs';
import {
  resolveProductionDependencies, reserveReleaseDirectory, copyPlainTree,
  isShippablePath, hashInventory, assertWindowsX64Pe, snapshotCommand,
  pruneOldReleases,
} from '../scripts/build-portable.mjs';

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'independent-portable-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root, relative, content) {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof content === 'object' && !Buffer.isBuffer(content) ? JSON.stringify(content) : content);
  return file;
}

test('development layout retains private source engine and runtime, without resolving an installed Codex', async t => {
  const root = await directory(t), clientRoot = path.join(root, 'client');
  const layout = resolveRuntimeLayout({ clientRoot, execPath: path.join(root, 'node.exe'), platform: 'win32' });
  assert.equal(layout.mode, 'development');
  assert.equal(layout.runtimeRoot, path.join(clientRoot, '.runtime'));
  assert.equal(layout.enginePath, path.join(root, 'codex-rs', 'target', 'dev-small', 'bai-agent.exe'));
  assert.equal(layout.portableRoot, null);
});

test('standard portable directory cannot fall back to source runtime when its engine is missing', async t => {
  const root = await directory(t), clientRoot = path.join(root, 'release', 'resources', 'app');
  const layout = resolveRuntimeLayout({ clientRoot, execPath: path.join(root, 'release', 'IndependentAgent.exe'), platform: 'win32' });
  assert.equal(layout.mode, 'portable');
  assert.equal(layout.portableRoot, path.join(root, 'release'));
  assert.equal(layout.runtimeRoot, path.join(root, 'release', 'data'));
  assert.equal(layout.enginePath, path.join(clientRoot, 'engine', 'bai-agent.exe'));
  assert.equal(layout.runtimeRoot.includes('.runtime'), false);
  await write(clientRoot, 'engine/bai-agent.exe', 'fixture engine');
  assert.deepEqual(resolveRuntimeLayout({ clientRoot, execPath: path.join(root, 'release', 'IndependentAgent.exe'), platform: 'win32' }), layout);
});

test('bundled engine in a nonstandard app directory still uses data beside its executable', async t => {
  const root = await directory(t), clientRoot = path.join(root, 'app-source');
  await write(clientRoot, 'engine/bai-agent.exe', 'fixture engine');
  const layout = resolveRuntimeLayout({ clientRoot, execPath: path.join(root, 'release', 'IndependentAgent.exe'), platform: 'win32' });
  assert.equal(layout.mode, 'portable');
  assert.equal(layout.runtimeRoot, path.join(root, 'release', 'data'));
  assert.throws(() => resolveRuntimeLayout({ clientRoot: 'relative' }), /absolute/);
});

test('production closure preserves nested versions and includes only compatible installed optional packages', async t => {
  const root = await directory(t);
  await write(root, 'package.json', { dependencies: { alpha: '1', beta: '1' }, devDependencies: { development: '1' } });
  await write(root, 'node_modules/alpha/package.json', {
    name: 'alpha', version: '1.0.0', dependencies: { shared: '1' },
    optionalDependencies: { '@native/windows': '1', '@native/linux': '1', missing: '1' },
  });
  await write(root, 'node_modules/beta/package.json', { name: 'beta', version: '1.0.0', dependencies: { shared: '2' } });
  await write(root, 'node_modules/shared/package.json', { name: 'shared', version: '1.0.0' });
  await write(root, 'node_modules/beta/node_modules/shared/package.json', { name: 'shared', version: '2.0.0', dependencies: { beta: '1' } });
  await write(root, 'node_modules/@native/windows/package.json', { name: '@native/windows', version: '1.0.0', os: ['win32'], cpu: ['x64'] });
  await write(root, 'node_modules/@native/linux/package.json', { name: '@native/linux', version: '1.0.0', os: ['linux'], cpu: ['x64'] });
  await write(root, 'node_modules/development/package.json', { name: 'development', version: '1.0.0' });
  const result = await resolveProductionDependencies(root);
  assert.deepEqual(result.packages.map(item => [item.name, item.version, item.relative]), [
    ['@native/windows', '1.0.0', 'node_modules/@native/windows'],
    ['alpha', '1.0.0', 'node_modules/alpha'],
    ['beta', '1.0.0', 'node_modules/beta'],
    ['shared', '2.0.0', 'node_modules/beta/node_modules/shared'],
    ['shared', '1.0.0', 'node_modules/shared'],
  ]);
  assert.deepEqual(result.skippedOptional, [
    { name: '@native/linux', reason: 'incompatible-platform' },
    { name: 'missing', reason: 'not-installed' },
  ]);
});

test('required dependencies cannot be missing, escape via parent node_modules, or hide under mismatched metadata', async t => {
  const root = await directory(t), client = path.join(root, 'client');
  await write(client, 'package.json', { dependencies: { missing: '1' } });
  await write(root, 'node_modules/missing/package.json', { name: 'missing', version: '1' });
  await assert.rejects(resolveProductionDependencies(client), /Missing production dependency missing/);
  await write(client, 'node_modules/missing/package.json', { name: 'some-other-package', version: '1' });
  await assert.rejects(resolveProductionDependencies(client), /Invalid package identity/);
  await write(client, 'package.json', { dependencies: { '../escape': '1' } });
  await assert.rejects(resolveProductionDependencies(client), /Invalid production dependency name/);
});

test('package selection rejects linked packages instead of following them outside source', async t => {
  const root = await directory(t), client = path.join(root, 'client'), external = path.join(root, 'external');
  await write(client, 'package.json', { dependencies: { linked: '1' } });
  await write(external, 'package.json', { name: 'linked', version: '1' });
  await fs.mkdir(path.join(client, 'node_modules'));
  await fs.symlink(external, path.join(client, 'node_modules', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(resolveProductionDependencies(client), /Linked input/);
});

test('release reservation rejects existing paths and linked ancestors without changing their contents', async t => {
  const root = await directory(t), destination = path.join(root, 'releases', 'new-release');
  assert.equal(await reserveReleaseDirectory(destination), destination);
  await write(destination, 'keep.txt', 'unchanged');
  await assert.rejects(reserveReleaseDirectory(destination), /already exists/);
  assert.equal(await fs.readFile(path.join(destination, 'keep.txt'), 'utf8'), 'unchanged');
  const linked = path.join(root, 'linked');
  await fs.symlink(destination, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(reserveReleaseDirectory(path.join(linked, 'another')), /Linked release ancestor/);
  await assert.rejects(fs.stat(path.join(destination, 'another')), { code: 'ENOENT' });
  await assert.rejects(reserveReleaseDirectory('relative-directory'), /absolute/);
});

test('copy filters omit development data, credentials, tests and independently handled nested dependencies', async t => {
  const root = await directory(t), source = path.join(root, 'source'), output = path.join(root, 'release');
  const omitted = ['.runtime/auth.json', 'test/fixture.js', 'output/official.asar', '.env.local', 'auth.json',
    'private.key', '.codex/config.toml', '.git/config', 'lib/value.test.js', 'node_modules/nested/index.js'];
  for (const name of omitted) await write(source, name, 'not shipped');
  for (const name of ['package.json', 'LICENSE', 'lib/index.js', 'prebuilds/win32-x64/conpty.node']) await write(source, name, 'shipped');
  await copyPlainTree(source, output, { filter: relative => isShippablePath(relative, { packageFiles: true }) });
  assert.deepEqual((await hashInventory(output)).map(item => item.path), ['LICENSE', 'lib/index.js', 'package.json', 'prebuilds/win32-x64/conpty.node']);
});

test('copy rejects hardlinked payloads and directory links', async t => {
  const root = await directory(t), source = path.join(root, 'source');
  const original = await write(root, 'original.txt', 'external file');
  await fs.mkdir(source);
  await fs.link(original, path.join(source, 'linked.txt'));
  await assert.rejects(copyPlainTree(source, path.join(root, 'release')), /ordinary unlinked file/);
  await fs.unlink(path.join(source, 'linked.txt'));
  await fs.symlink(path.join(root, 'release'), path.join(source, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(copyPlainTree(source, path.join(root, 'second-release')), /Linked input/);
});

test('hash inventory records every shipped payload with stable paths and detects post-build changes', async t => {
  const root = await directory(t);
  await write(root, 'IndependentAgent.exe', 'executable fixture');
  await write(root, 'resources/app/engine/bai-agent.exe', 'engine fixture');
  await write(root, 'manifest.json', '{}');
  const inventory = await hashInventory(root, { exclude: ['manifest.json'] });
  assert.equal(inventory.length, 2);
  assert.deepEqual(inventory[1], {
    path: 'resources/app/engine/bai-agent.exe', size: Buffer.byteLength('engine fixture'),
    sha256: createHash('sha256').update('engine fixture').digest('hex'),
  });
  await write(root, 'resources/app/engine/bai-agent.exe', 'altered');
  assert.notEqual((await hashInventory(root))[2].sha256, inventory[1].sha256);
});

test('portable executable validation requires Windows x64 PE headers', async t => {
  const root = await directory(t), header = Buffer.alloc(134);
  header.write('MZ'); header.writeUInt32LE(128, 60); header.writeUInt32LE(0x00004550, 128); header.writeUInt16LE(0x8664, 132);
  const executable = await write(root, 'fixture.exe', header);
  await assertWindowsX64Pe(executable);
  header.writeUInt16LE(0xaa64, 132);
  await fs.writeFile(executable, header);
  await assert.rejects(assertWindowsX64Pe(executable), /Windows x64/);
  await fs.writeFile(executable, 'not PE');
  await assert.rejects(assertWindowsX64Pe(executable), /Invalid Windows executable/);
});

test('snapshot cmd anchors bundled runtime and script to its own directory, without relying on Node or cwd', () => {
  const command = snapshotCommand();
  assert.match(command, /set "ELECTRON_RUN_AS_NODE=1"/);
  assert.match(command, /"%~dp0IndependentAgent\.exe" "%~dp0resources\\app\\scripts\\runtime-snapshot\.mjs" %\*/);
  assert.equal(/\b(?:node|npm)(?:\.exe)?\s/i.test(command), false);
  assert.match(command, /exit \/b %errorlevel%/);
});

test('pruneOldReleases retains newest builds union protected builds, respects builtAt, symlink targets, and never half-deletes', async t => {
  const root = await directory(t);
  const builds = [
    { name: 'TheCode-0.2.0-b1.20261201-0100', builtAt: '2026-12-01T01:00:00.000Z' },
    { name: 'TheCode-0.2.0-b2.20261202-0100', builtAt: '2026-12-02T01:00:00.000Z' },
    { name: 'TheCode-0.2.0-b3.20261203-0100', builtAt: '2026-12-03T01:00:00.000Z' },
    { name: 'TheCode-0.2.0-b4.20261204-0100', builtAt: '2026-12-04T01:00:00.000Z' },
    { name: 'TheCode-0.2.0-b5.20261205-0100', builtAt: '2026-12-05T01:00:00.000Z' },
    { name: 'TheCode-0.2.0-withdata.20261101-0100', builtAt: '2026-11-01T01:00:00.000Z' },
    { name: 'TheCode-0.2.0-incomplete.20261102-0100', builtAt: '2026-11-02T01:00:00.000Z' },
  ];
  for (let i = 0; i < builds.length; i++) {
    const dir = path.join(root, builds[i].name);
    await write(dir, 'manifest.json', { builtAt: builds[i].builtAt });
    await write(dir, 'IndependentAgent.exe', 'fixture');
    if (builds[i].name.includes('withdata')) await fs.mkdir(path.join(dir, 'data'), { recursive: true });
    if (builds[i].name.includes('incomplete')) await write(dir, 'BUILD-INCOMPLETE.json', '{}');
    // Deliberately invert mtimeMs vs builtAt to prove manifest.builtAt governs sort order.
    const stamp = new Date(Date.now() - i * 60_000);
    await fs.utimes(dir, stamp, stamp);
  }
  // Create a symlink / NTFS junction inside parentDir pointing at b2 -> b2 must be auto-protected!
  await fs.symlink(
    path.join(root, builds[1].name),
    path.join(root, 'current-release'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await fs.mkdir(path.join(root, 'data'), { recursive: true });

  // keep=2 retains newest 2 by builtAt (b5, b4) UNION explicit protect (b1) UNION symlink target (b2) -> only b3 is removed!
  const res = await pruneOldReleases(root, { keep: 2, protect: [path.join(root, builds[0].name)] });
  assert.deepEqual(res.removed, ['TheCode-0.2.0-b3.20261203-0100']);
  assert.deepEqual(res.skipped, []);
  assert.deepEqual((await fs.readdir(root)).sort(), [
    'TheCode-0.2.0-b1.20261201-0100',
    'TheCode-0.2.0-b2.20261202-0100',
    'TheCode-0.2.0-b4.20261204-0100',
    'TheCode-0.2.0-b5.20261205-0100',
    'TheCode-0.2.0-incomplete.20261102-0100',
    'TheCode-0.2.0-withdata.20261101-0100',
    'current-release',
    'data',
  ]);
});

test('pruneOldReleases skips locked directory atomically via rename-before-delete without half-deleting contents', async t => {
  const root = await directory(t);
  const dirs = [
    { name: 'TheCode-0.2.0-old.20261201-0100', builtAt: '2026-12-01T01:00:00.000Z' },
    { name: 'TheCode-0.2.0-new.20261202-0100', builtAt: '2026-12-02T01:00:00.000Z' },
  ];
  for (const d of dirs) {
    const full = path.join(root, d.name);
    await write(full, 'manifest.json', { builtAt: d.builtAt });
    await write(full, 'IndependentAgent.exe', 'fixture');
    await write(full, 'nested/payload.txt', 'must stay intact if busy');
  }
  const origRename = fs.rename;
  fs.rename = async (from, to) => {
    if (String(from).endsWith('TheCode-0.2.0-old.20261201-0100')) {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }
    return origRename(from, to);
  };
  try {
    const res = await pruneOldReleases(root, { keep: 1 });
    assert.deepEqual(res.removed, []);
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].name, 'TheCode-0.2.0-old.20261201-0100');
    assert.equal(res.skipped[0].reason, 'EBUSY');
    // Every file inside the busy release must remain 100% untouched!
    assert.equal(
      await fs.readFile(path.join(root, 'TheCode-0.2.0-old.20261201-0100', 'nested', 'payload.txt'), 'utf8'),
      'must stay intact if busy',
    );
  } finally {
    fs.rename = origRename;
  }
});

test('pruneOldReleases quarantines .pruning-* directory when fs.rm fails instead of renaming partial tree back', async t => {
  const root = await directory(t);
  const dirs = [
    { name: 'TheCode-0.2.0-old.20261201-0100', builtAt: '2026-12-01T01:00:00.000Z' },
    { name: 'TheCode-0.2.0-new.20261202-0100', builtAt: '2026-12-02T01:00:00.000Z' },
  ];
  for (const d of dirs) {
    const full = path.join(root, d.name);
    await write(full, 'manifest.json', { builtAt: d.builtAt });
    await write(full, 'IndependentAgent.exe', 'fixture');
    await write(full, 'nested/payload.txt', 'content');
  }
  const origRm = fs.rm;
  fs.rm = async (target, opts) => {
    if (path.basename(String(target)).startsWith('.pruning-TheCode-0.2.0-old')) {
      // Simulate partial removal before failing with EACCES.
      await origRm(path.join(String(target), 'nested'), { recursive: true, force: true });
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
    return origRm(target, opts);
  };
  try {
    const res = await pruneOldReleases(root, { keep: 1 });
    assert.deepEqual(res.removed, []);
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].name, 'TheCode-0.2.0-old.20261201-0100');
    assert.equal(res.skipped[0].reason, 'partial-remove');
    assert.ok(path.basename(res.skipped[0].trashPath).startsWith('.pruning-'));
    // Original release directory MUST NOT be restored from a half-deleted trash tree!
    await assert.rejects(fs.stat(path.join(root, 'TheCode-0.2.0-old.20261201-0100')), { code: 'ENOENT' });
    // Quarantined .pruning-* directory stays isolated on disk.
    assert.equal((await fs.stat(res.skipped[0].trashPath)).isDirectory(), true);
  } finally {
    fs.rm = origRm;
  }
});
