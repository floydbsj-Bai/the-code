import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkspaceTerminal, buildTerminalEnvironment } from '../src/workspace-terminal.mjs';

const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');
const TEST_ROOT = path.join(CLIENT_ROOT, 'test-results');
const windowsOnly = { skip: process.platform !== 'win32', timeout: 45_000 };
const scrubOutput = text => text.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');

async function until(predicate, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for the owned test terminal');
}

async function terminalFixture(t) {
  await fs.mkdir(TEST_ROOT, { recursive: true });
  const temp = await fs.mkdtemp(path.join(TEST_ROOT, 'terminal-'));
  const root = path.join(temp, '中文 工作区');
  await fs.mkdir(root);
  const profileRoot = path.join(temp, 'private');
  const terminal = new WorkspaceTerminal({ root, profileRoot, parentEnv: {
    ...process.env, OPENAI_API_KEY: 'fake-terminal-key', CODEX_HOME: 'C:\\fake-official-home',
    HTTP_PROXY: 'http://fake.invalid', NODE_OPTIONS: '--require=fake.js', BAI_TEST_SECRET: 'fake-secret',
  } });
  t.after(async () => {
    await terminal.close();
    const relative = path.relative(TEST_ROOT, temp);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { terminal, root, profileRoot };
}

test('terminal environment uses an OS allowlist and an independent home, never inherited secrets or arbitrary PATH', () => {
  const profileRoot = 'C:\\owned\\private';
  const env = buildTerminalEnvironment({ profileRoot, executablePath: 'C:\\Node\\node.exe', parentEnv: {
    SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', NUMBER_OF_PROCESSORS: '8',
    OPENAI_API_KEY: 'fake-key', codex_api_key: 'fake-key', CODEX_HOME: 'C:\\official',
    BAI_KEY: 'fake-key', ANTHROPIC_API_KEY: 'fake-key', HTTP_PROXY: 'http://fake.invalid',
    https_proxy: 'http://fake.invalid', NODE_OPTIONS: '--require=fake', PSModulePath: 'C:\\unsafe',
    USERPROFILE: 'C:\\official-user', APPDATA: 'C:\\official-data', PATH: 'C:\\untrusted-bin',
    GIT_CONFIG_GLOBAL: 'C:\\official-gitconfig', EXTRA_UNKNOWN_TOKEN: 'fake-key',
  } });
  assert.equal(env.USERPROFILE, 'C:\\owned\\private\\terminal-profile');
  assert.equal(env.HOME, env.USERPROFILE);
  assert.equal(env.CODEX_HOME, 'C:\\owned\\private\\terminal-profile\\codex');
  assert.ok(env.APPDATA.startsWith(env.USERPROFILE));
  assert.ok(env.TEMP.startsWith(env.USERPROFILE));
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.ok(env.GIT_CONFIG_GLOBAL.startsWith(env.USERPROFILE));
  assert.ok(env.PATH.split(';').includes('C:\\Node'));
  assert.ok(!env.PATH.includes('untrusted-bin'));
  for (const forbidden of ['OPENAI_API_KEY', 'codex_api_key', 'BAI_KEY', 'ANTHROPIC_API_KEY', 'HTTP_PROXY', 'https_proxy', 'NODE_OPTIONS', 'PSModulePath', 'EXTRA_UNKNOWN_TOKEN']) assert.equal(env[forbidden], undefined);
  assert.equal(env.NUMBER_OF_PROCESSORS, '8');
  assert.throws(() => buildTerminalEnvironment({ profileRoot: 'relative' }), /目录无效/);
});

test('terminal construction and validation never start an automatic shell', async () => {
  const terminal = new WorkspaceTerminal({ root: CLIENT_ROOT, profileRoot: path.join(TEST_ROOT, 'not-created') });
  assert.equal(terminal.snapshot(), null);
  await assert.rejects(terminal.start({ cols: 19 }), /终端尺寸/);
  await assert.rejects(terminal.start({ rows: 101 }), /终端尺寸/);
  await assert.rejects(terminal.start({ command: 'ignored' }), /不支持/);
  await assert.rejects(terminal.start(null), /不支持/);
  assert.throws(() => terminal.write({ id: 'foreign', data: 'x' }), /会话已变更/);
  assert.throws(() => terminal.resize({ id: 'foreign', cols: 80, rows: 24 }), /会话已变更/);
  await terminal.close();
  await assert.rejects(terminal.start(), /已经关闭/);
  assert.equal(terminal.snapshot(), null);
});

test('real ConPTY accepts Chinese, scrubs environment, resizes, interrupts, bounds output and preserves exit code', windowsOnly, async t => {
  const { terminal, root, profileRoot } = await terminalFixture(t);
  let changes = 0;
  terminal.on('change', () => { changes++; });
  const started = await terminal.start({ cols: 160, rows: 30 });
  assert.equal(started.status, 'running');
  assert.match(started.id, /^[a-f0-9-]{36}$/);
  assert.equal(started.cwd, await fs.realpath(root));
  assert.equal(started.exitCode, null);
  await assert.rejects(terminal.start(), /已有终端/);
  await until(() => terminal.snapshot().pid > 0 && terminal.snapshot().output.includes('PS '));
  const pid = terminal.snapshot().pid;
  const id = started.id;
  assert.throws(() => terminal.write({ id: 'old-session', data: '\r' }), /会话已变更/);
  assert.throws(() => terminal.write({ id, data: '界'.repeat(6000) }), /16 KiB/);
  assert.throws(() => terminal.write({ id, data: '\r', command: 'extra' }), /不支持/);
  assert.throws(() => terminal.resize({ id, cols: 300.5, rows: 30 }), /终端尺寸/);
  terminal.write({ id, data: "[Console]::WriteLine(('中文'+'终端_OK')); [Console]::WriteLine(('CWD_'+(Get-Location).Path)); if($null -eq $env:OPENAI_API_KEY -and $null -eq $env:HTTP_PROXY -and $null -eq $env:NODE_OPTIONS -and $null -eq $env:BAI_TEST_SECRET){[Console]::WriteLine(('SCRUB'+'_OK'))}; [Console]::WriteLine(('HOME_'+$env:CODEX_HOME))\r" });
  await until(() => {
    const output = scrubOutput(terminal.snapshot().output);
    return output.includes('中文终端_OK') && output.includes('SCRUB_OK') && output.includes('CWD_' + root) && output.includes('HOME_' + path.join(profileRoot, 'terminal-profile', 'codex'));
  });
  terminal.resize({ id, cols: 112, rows: 32 });
  assert.equal(terminal.snapshot().cols, 112);
  assert.equal(terminal.snapshot().rows, 32);
  terminal.write({ id, data: "[Console]::WriteLine(('SIZE_'+$Host.UI.RawUI.WindowSize.Width+'_'+$Host.UI.RawUI.WindowSize.Height))\r" });
  await until(() => scrubOutput(terminal.snapshot().output).includes('SIZE_112_32'));
  terminal.write({ id, data: "[Console]::WriteLine(('WAIT'+'_START')); Start-Sleep -Seconds 30; [Console]::WriteLine(('SHOULD'+'_NOT_COMPLETE'))\r" });
  await until(() => scrubOutput(terminal.snapshot().output).includes('WAIT_START'));
  await new Promise(resolve => setTimeout(resolve, 300));
  const beforeInterrupt = terminal.snapshot().output.length;
  terminal.write({ id, data: '\x03' });
  await until(() => scrubOutput(terminal.snapshot().output.slice(beforeInterrupt)).includes('PS '));
  terminal.write({ id, data: "[Console]::WriteLine(('CTRL'+'_OK'))\r" });
  await until(() => scrubOutput(terminal.snapshot().output).includes('CTRL_OK'));
  assert.ok(!scrubOutput(terminal.snapshot().output).includes('SHOULD_NOT_COMPLETE'));
  const beforeStress = changes;
  terminal.write({ id, data: "[Console]::WriteLine(('界'*120000)); [Console]::WriteLine(('BOUNDED'+'_DONE'))\r" });
  await until(() => scrubOutput(terminal.snapshot().output).includes('BOUNDED_DONE'));
  const stressed = terminal.snapshot();
  assert.ok(stressed.output.length <= 100_000);
  assert.ok(stressed.offset > 0);
  assert.ok(changes - beforeStress < 200, 'PTY data changes are throttled instead of one snapshot for every chunk');
  assert.equal(stressed.id, id);
  terminal.write({ id, data: 'exit 7\r' });
  await until(() => terminal.snapshot().status === 'exited');
  assert.equal(terminal.snapshot().exitCode, 7);
  assert.ok(terminal.snapshot().endedAt);
  assert.throws(() => terminal.write({ id, data: '\r' }), /已停止/);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal((await terminal.stop({ id })).exitCode, 7);
});

test('stop and close terminate the owned PTY and its attached command, and reject stale session input', windowsOnly, async t => {
  const { terminal } = await terminalFixture(t);
  const first = await terminal.start();
  await until(() => terminal.snapshot().pid > 0 && terminal.snapshot().output.includes('PS '));
  const firstPid = terminal.snapshot().pid;
  await terminal.stop({ id: first.id });
  assert.equal(terminal.snapshot().status, 'exited');
  assert.equal(terminal.snapshot().stopRequested, true);
  await until(() => { try { process.kill(firstPid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } });
  const second = await terminal.start({ cols: 80, rows: 24 });
  assert.notEqual(second.id, first.id);
  assert.equal(second.offset, 0);
  assert.throws(() => terminal.write({ id: first.id, data: 'exit\r' }), /会话已变更/);
  await until(() => terminal.snapshot().pid > 0 && terminal.snapshot().output.includes('PS '));
  const secondPid = terminal.snapshot().pid;
  const node = process.execPath.replaceAll("'", "''");
  terminal.write({ id: second.id, data: `& '${node}' -e "process.stdout.write('CHILD'+'_PID='+process.pid+'\\r\\n');setInterval(()=>{},1000)"\r` });
  await until(() => /CHILD_PID=\d+/.test(scrubOutput(terminal.snapshot().output)));
  const childPid = Number(/CHILD_PID=(\d+)/.exec(scrubOutput(terminal.snapshot().output))[1]);
  assert.notEqual(childPid, secondPid);
  assert.notEqual(childPid, process.pid);
  assert.doesNotThrow(() => process.kill(childPid, 0));
  await terminal.close();
  assert.equal(terminal.snapshot().status, 'exited');
  await until(() => { try { process.kill(secondPid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } });
  await until(() => { try { process.kill(childPid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } });
  await terminal.close();
});

test('terminal rejects a linked private home before launching any shell', windowsOnly, async t => {
  const { terminal, root, profileRoot } = await terminalFixture(t);
  const elsewhere = path.join(path.dirname(root), 'not-the-terminal-home');
  await fs.mkdir(elsewhere);
  await fs.mkdir(profileRoot);
  await fs.symlink(elsewhere, path.join(profileRoot, 'terminal-profile'), 'junction');
  await assert.rejects(terminal.start(), /链接或目录联接/);
  assert.equal(terminal.snapshot(), null);
  assert.deepEqual(await fs.readdir(elsewhere), []);
});

test('terminal rejects a previously valid cwd replaced with a junction before explicit start', windowsOnly, async t => {
  const { terminal, root, profileRoot } = await terminalFixture(t);
  assert.ok((await fs.lstat(root)).isDirectory());
  const elsewhere = path.join(path.dirname(root), 'replacement-target');
  await fs.mkdir(elsewhere);
  await fs.rmdir(root);
  await fs.symlink(elsewhere, root, 'junction');
  await assert.rejects(terminal.start(), /链接或目录联接/);
  assert.equal(terminal.snapshot(), null);
  assert.deepEqual(await fs.readdir(elsewhere), []);
  await assert.rejects(fs.stat(profileRoot), { code: 'ENOENT' });
});

test('closing while startup is pending cancels the launch without leaving a PTY', windowsOnly, async t => {
  const { terminal } = await terminalFixture(t);
  const starting = terminal.start();
  const rejection = assert.rejects(starting, /已经关闭/);
  await terminal.close();
  await rejection;
  assert.equal(terminal.snapshot(), null);
});
