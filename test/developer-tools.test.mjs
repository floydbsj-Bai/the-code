import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MANAGED_TOOLS_DIRECTORY, windowsDeveloperPath } from '../src/developer-tools.mjs';
import { NATIVE_TOOL_BASELINES, prepareNativeTools } from '../scripts/prepare-native-tools.mjs';
import { engineEnvironment } from '../src/policy.mjs';
import { buildTerminalEnvironment } from '../src/workspace-terminal.mjs';
import { testDirectory } from './helpers.mjs';

const windowsOnly = { skip: process.platform !== 'win32' };

test('fixed installation discovery ignores inherited PATH and rejects unsafe environment roots', () => {
  const entries = windowsDeveloperPath({ parentEnv: {
    PATH: 'C:\\untrusted-bin', SystemRoot: 'C:\\Windows;C:\\injected',
    ProgramFiles: 'relative', USERPROFILE: 'C:\\fake-home;C:\\injected',
    RUSTUP_HOME: 'C:\\untrusted-rustup', CARGO_HOME: 'C:\\untrusted-cargo',
    BAI_NATIVE_TOOLS_DIRECTORY: 'C:\\untrusted-native',
  }, executablePath: 'relative-node.exe' }).split(';');
  assert.ok(entries.includes('C:\\Windows\\System32'));
  assert.ok(!entries.some(entry => /untrusted|injected|relative|fake-home/.test(entry)));
  assert.equal(new Set(entries.map(entry => entry.toLowerCase())).size, entries.length);
});

test('discover only complete fixed layouts and use Rust toolchain without inheriting its user home', windowsOnly, async t => {
  const root = await testDirectory(t);
  const programFiles = path.join(root, 'programs');
  const home = path.join(root, 'user');
  const node = path.join(programFiles, 'nodejs');
  const git = path.join(programFiles, 'Git', 'cmd');
  const pwsh = path.join(programFiles, 'PowerShell', '7');
  const python = path.join(home, 'AppData', 'Local', 'Programs', 'Python', 'Python313');
  const olderPython = path.join(home, 'AppData', 'Local', 'Programs', 'Python', 'Python39');
  const rustup = path.join(home, '.rustup');
  const rust = path.join(rustup, 'toolchains', 'stable-test', 'bin');
  for (const file of [path.join(node, 'node.exe'), path.join(git, 'git.exe'), path.join(pwsh, 'pwsh.exe'), path.join(python, 'python.exe'), path.join(olderPython, 'python.exe'), path.join(rust, 'cargo.exe'), path.join(rust, 'rustc.exe')]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'test-only placeholder; never executed');
  }
  await fs.writeFile(path.join(rustup, 'settings.toml'), 'default_toolchain = "stable-test"\n');
  const incomplete = path.join(home, 'AppData', 'Local', 'Programs', 'Python', 'Python399');
  await fs.mkdir(incomplete);
  const parentEnv = { SystemRoot: 'C:\\Windows', ProgramFiles: programFiles, USERPROFILE: home, PATH: 'C:\\untrusted-bin' };
  const entries = windowsDeveloperPath({ parentEnv, executablePath: path.join(node, 'node.exe') }).split(';');
  for (const expected of [node, git, pwsh, python, rust]) assert.ok(entries.includes(expected), expected);
  assert.ok(entries.indexOf(python) < entries.indexOf(olderPython), 'prefer newer Python version within each installation root');
  assert.ok(!entries.includes(incomplete));
  assert.ok(!entries.some(entry => entry.includes('.cargo')));
  const terminal = buildTerminalEnvironment({ profileRoot: path.join(root, 'private'), parentEnv, executablePath: path.join(node, 'node.exe') });
  assert.equal(terminal.PATH, entries.join(';'));
  assert.notEqual(terminal.USERPROFILE, home);
  await fs.rm(path.join(rust, 'rustc.exe'));
  assert.ok(!windowsDeveloperPath({ parentEnv }).split(';').includes(rust), 'incomplete Rust installs are excluded');
  await fs.writeFile(path.join(rustup, 'settings.toml'), 'default_toolchain = "..\\outside"\n');
  assert.ok(!windowsDeveloperPath({ parentEnv }).includes('outside'));
});

test('engine and terminal share discovered tools while preserving environment scrubbing and existing home policies', windowsOnly, () => {
  const originalHome = process.env.USERPROFILE;
  const parent = { ...process.env, PATH: 'C:\\untrusted-bin',
    OPENAI_API_KEY: 'fake-old-key', CODEX_API_KEY: 'fake-old-key', ANTHROPIC_API_KEY: 'fake-old-key',
    HTTPS_PROXY: 'http://fake.invalid', HTTP_PROXY: 'http://fake.invalid', ALL_PROXY: 'http://fake.invalid',
    NODE_OPTIONS: '--require fake.js', RUSTUP_HOME: 'C:\\untrusted-rustup', CARGO_HOME: 'C:\\untrusted-cargo',
    RIPGREP_CONFIG_PATH: 'C:\\untrusted-ripgrep-config',
  };
  const profile = path.join(import.meta.dirname, '..', 'test-results', 'environment-only-no-write');
  const engine = engineEnvironment(parent, profile, { baseUrl: 'https://relay.example/v1' }, 'fake-dedicated-key');
  const terminal = buildTerminalEnvironment({ profileRoot: profile, parentEnv: parent });
  assert.equal(engine.PATH, terminal.PATH);
  assert.equal(engine.USERPROFILE, originalHome);
  assert.notEqual(terminal.USERPROFILE, originalHome);
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NODE_OPTIONS', 'RUSTUP_HOME', 'CARGO_HOME', 'RIPGREP_CONFIG_PATH']) {
    assert.equal(engine[key], undefined, key); assert.equal(terminal[key], undefined, key);
  }
  assert.equal(engine.BAI_RELAY_API_KEY, 'fake-dedicated-key');
  assert.equal(terminal.BAI_RELAY_API_KEY, undefined);
});

test('installed Windows development tools resolve and report versions inside clean engine and private terminal environments', windowsOnly, async t => {
  const profile = await testDirectory(t);
  const parent = { ...process.env, PATH: 'C:\\untrusted-bin', NODE_OPTIONS: '--require=fake.js', OPENAI_API_KEY: 'fake-old-key', HTTPS_PROXY: 'http://fake.invalid' };
  const environments = {
    engine: engineEnvironment(parent, profile, { baseUrl: 'https://relay.example/v1' }, 'fake-dedicated-key'),
    terminal: buildTerminalEnvironment({ profileRoot: profile, parentEnv: parent }),
  };
  const script = "$ErrorActionPreference='Stop'; @('node','rg','git','python','cargo','rustc','pwsh') | ForEach-Object { $tool = $_; $found = Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if($found) { $version = (& $found.Source --version 2>&1 | Out-String).Trim(); if($LASTEXITCODE -ne 0) { throw ('Version failed: '+$tool) }; [pscustomobject]@{tool=$tool;path=$found.Source;version=$version} } } | ConvertTo-Json -Compress";
  const reports = {};
  for (const [name, env] of Object.entries(environments)) {
    const shell = path.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env, encoding: 'utf8', windowsHide: true, timeout: 20_000 });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const report = JSON.parse(result.stdout || '[]');
    assert.ok(Array.isArray(report));
    assert.ok(report.some(tool => tool.tool === 'node'), 'host Node must be available');
    const developerPath = env.PATH.split(';');
    for (const tool of report) { assert.ok(developerPath.some(dir => dir.toLowerCase() === path.dirname(tool.path).toLowerCase()), tool.path); assert.ok(tool.version); }
    reports[name] = report;
  }
  assert.deepEqual(reports.engine, reports.terminal);
  t.diagnostic(JSON.stringify(reports));
});

test('native preparation uses fixed official releases and rejects tampered cache before execution', windowsOnly, async t => {
  const root = await testDirectory(t);
  const ripgrep = NATIVE_TOOL_BASELINES.find(tool => tool.id === 'ripgrep');
  assert.equal(new URL(ripgrep.url).hostname, 'github.com');
  const node = NATIVE_TOOL_BASELINES.find(tool => tool.id === 'node');
  assert.equal(new URL(node.url).hostname, 'nodejs.org');
  assert.ok(NATIVE_TOOL_BASELINES.every(tool => /^[a-f0-9]{64}$/.test(tool.sha256)));
  const cache = path.join(root, 'tools', 'cache');
  await fs.mkdir(cache, { recursive: true });
  await fs.writeFile(path.join(cache, ripgrep.archive), 'tampered archive; must never be extracted or executed');
  await assert.rejects(prepareNativeTools({ clientRoot: root }), /Cached archive SHA-256 mismatch/);
  assert.equal(await fs.stat(path.join(root, 'tools', 'bin', 'rg.exe')).then(() => true, () => false), false);
  assert.deepEqual((await fs.readdir(path.join(root, 'tools'))).sort(), ['bin', 'cache']);
});

test('private rg and Node work in clean engine and terminal environments without official installations', windowsOnly, async t => {
  const root = await testDirectory(t);
  const managed = path.resolve(import.meta.dirname, '..', 'tools', 'bin');
  assert.equal(MANAGED_TOOLS_DIRECTORY, managed);
  const fixture = path.join(root, '中文资料.txt');
  await fs.writeFile(fixture, 'first line\n松桥-62\n', 'utf8');
  const parent = { SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: 'C:\\untrusted-bin', USERPROFILE: 'C:\\fake-no-tools', ProgramFiles: 'C:\\fake-no-tools', NODE_OPTIONS: '--require=fake.js', RIPGREP_CONFIG_PATH: 'C:\\fake-rg-options' };
  const environments = {
    engine: engineEnvironment(parent, root, { baseUrl: 'https://relay.example/v1' }, 'fake-dedicated-key'),
    terminal: buildTerminalEnvironment({ profileRoot: root, parentEnv: parent }),
  };
  for (const [name, env] of Object.entries(environments)) {
    assert.equal(env.PATH.split(';')[0], managed, `${name}: private tools take precedence`);
    const rg = spawnSync(path.join(managed, 'rg.exe'), ['--no-config', '--line-number', '--fixed-strings', '松桥-62', fixture], { env, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    assert.equal(rg.status, 0, `${name}: ${rg.stderr}`);
    assert.equal(rg.stdout.trim(), '2:松桥-62');
    const node = spawnSync(path.join(managed, 'node.exe'), ['-e', 'process.stdout.write(JSON.stringify({version:process.version,secret:process.env.OPENAI_API_KEY,options:process.env.NODE_OPTIONS}))'], { env, encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    assert.equal(node.status, 0, `${name}: ${node.stderr}`);
    assert.deepEqual(JSON.parse(node.stdout), { version: 'v24.16.0' });
  }
});
