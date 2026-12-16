/**
 * Cross-platform workspace interactive PTY terminal (`WorkspaceTerminal`)
 * with OS-allowlisted private environment scrubbing and shell resolution for
 * Windows (`powershell.exe` / `pwsh.exe` / `cmd.exe /D`), macOS (`$SHELL` / `/bin/zsh` / `/bin/bash` / `/bin/sh`),
 * and Linux (`$SHELL` / `/bin/bash` / `/bin/zsh` / `/bin/sh`).
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { assertNoLinks, safeDirectory } from './profile-store.mjs';
import { windowsDeveloperPath } from './developer-tools.mjs';
import { ensureProcessGuard, reapProcessTree, trackManagedPid, untrackManagedPid } from './process-guard.mjs';
import { appendTail } from './resource-guard.mjs';

const OUTPUT_LIMIT = 100_000;
const INPUT_LIMIT = 16 * 1024;
const CHANGE_INTERVAL = 50;
const STOP_TIMEOUT = 8000;
const WINDOWS_PATH = path.win32;
const POSIX_PATH = path.posix;

const ALLOWED_POSIX_SHELL_DIR_SET = new Set([
  '/bin',
  '/usr/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/run/current-system/sw/bin',
]);

const ALLOWED_POSIX_SHELL_NAMES = new Set([
  'zsh',
  'bash',
  'sh',
  'fish',
  'dash',
  'ksh',
  'nu',
  'pwsh',
]);

/**
 * Safely extract a control-character-free environment variable (case-insensitive).
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string | undefined}
 */
function environmentValue(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
  const value = key === undefined ? undefined : env[key];
  return typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;
}

/**
 * Validate a local Windows system directory from environment (rejecting UNC paths and semicolons) or return fallback.
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {string | undefined} fallback
 * @returns {string | undefined}
 */
function systemDirectory(env, name, fallback) {
  const value = environmentValue(env, name);
  if (!value || /^(?:\\\\|\/\/)/.test(value) || value.includes(';')) return fallback;
  return /^[A-Za-z]:[\\/]/.test(value) ? WINDOWS_PATH.normalize(value) : fallback;
}

/**
 * Check whether a live POSIX path is an executable regular file.
 * @param {string} filePath
 * @returns {boolean}
 */
function isExecutableRegularFile(filePath) {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a POSIX `$SHELL` candidate against exact direct parent directories in
 * `ALLOWED_POSIX_SHELL_DIR_SET` and known shell binaries (and optional live executable-file check).
 * @param {string | undefined} candidate
 * @param {{ checkExecutable?: boolean }} [options]
 * @returns {string | null}
 */
function validatePosixShellPath(candidate, { checkExecutable = false } = {}) {
  if (typeof candidate !== 'string' || !candidate) return null;
  if (!POSIX_PATH.isAbsolute(candidate) || /[\x00-\x1f\x7f\s;$`|&<>()'"\\]/.test(candidate)) return null;
  const normalized = POSIX_PATH.normalize(candidate);
  if (normalized.includes('..')) return null;
  const parentDir = POSIX_PATH.dirname(normalized);
  if (!ALLOWED_POSIX_SHELL_DIR_SET.has(parentDir)) return null;
  const name = POSIX_PATH.basename(normalized);
  if (!ALLOWED_POSIX_SHELL_NAMES.has(name)) return null;
  if (checkExecutable && !isExecutableRegularFile(normalized)) return null;
  return normalized;
}

/**
 * Return profile-isolated default launch arguments for a POSIX shell executable.
 * @param {string} shellPath
 * @returns {string[]}
 */
function posixShellArgs(shellPath) {
  const name = POSIX_PATH.basename(shellPath);
  if (name === 'zsh') return ['--no-rcs'];
  if (name === 'bash') return ['--noprofile', '--norc'];
  if (name === 'pwsh') return ['-NoLogo', '-NoProfile'];
  if (name === 'fish') return ['--no-config'];
  return [];
}

/**
 * Resolve the interactive terminal shell and startup arguments for the target platform.
 * - Windows (`win32`): prefers `powershell.exe`, then `pwsh.exe`, then `SystemRoot\System32\cmd.exe /D`.
 *   `ComSpec` is accepted ONLY when it resolves to `SystemRoot\System32\cmd.exe` (never UNC or arbitrary dirs).
 * - macOS (`darwin`): prefers validated `$SHELL`, then `/bin/zsh`, `/bin/bash`, `/bin/sh`.
 * - Linux / other POSIX: prefers validated `$SHELL`, then `/bin/bash`, `/usr/bin/bash`, `/bin/zsh`, `/usr/bin/zsh`, `/bin/sh`.
 *
 * When `options.exists` is omitted and `platform !== process.platform`, skips probing the host OS filesystem
 * so cross-platform resolution remains deterministic in tests and planning helpers.
 *
 * @param {string} [platform]
 * @param {Record<string, string | undefined>} [env]
 * @param {{ exists?: (candidatePath: string) => boolean }} [options]
 * @returns {{ shell: string, args: string[], name: string, platform: string }}
 */
export function resolveTerminalShell(platform = process.platform, env = process.env, { exists } = {}) {
  const livePosixProbe = platform !== 'win32' && platform === process.platform && typeof exists !== 'function';
  const probe = typeof exists === 'function'
    ? exists
    : (platform === process.platform ? (platform === 'win32' ? existsSync : isExecutableRegularFile) : null);

  if (platform === 'win32') {
    const systemRoot = systemDirectory(env, 'SystemRoot', 'C:\\Windows');
    const programFiles = systemDirectory(env, 'ProgramFiles', 'C:\\Program Files');
    const programFilesX86 = systemDirectory(env, 'ProgramFiles(x86)', undefined);
    const system32 = WINDOWS_PATH.join(systemRoot, 'System32');
    const defaultCmd = WINDOWS_PATH.normalize(WINDOWS_PATH.join(system32, 'cmd.exe'));

    const rawComSpec = environmentValue(env, 'ComSpec');
    const normalizedComSpec = rawComSpec && !/^(?:\\\\|\/\/)/.test(rawComSpec) && /^[A-Za-z]:[\\/]/.test(rawComSpec) && !rawComSpec.includes(';')
      ? WINDOWS_PATH.normalize(rawComSpec)
      : null;
    const cmdPath = normalizedComSpec && normalizedComSpec.toLowerCase() === defaultCmd.toLowerCase()
      ? normalizedComSpec
      : defaultCmd;

    const candidates = [
      {
        shell: WINDOWS_PATH.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        args: ['-NoLogo', '-NoProfile'],
        name: 'powershell',
      },
      {
        shell: WINDOWS_PATH.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
        args: ['-NoLogo', '-NoProfile'],
        name: 'pwsh',
      },
    ];
    if (programFilesX86) {
      candidates.push({
        shell: WINDOWS_PATH.join(programFilesX86, 'PowerShell', '7', 'pwsh.exe'),
        args: ['-NoLogo', '-NoProfile'],
        name: 'pwsh',
      });
    }
    // Always pass `/D` to `cmd.exe` so Windows AutoRun registry commands never execute automatically.
    candidates.push({ shell: cmdPath, args: ['/D'], name: 'cmd' });

    const picked = probe ? candidates.find(c => probe(c.shell)) : candidates[0];
    if (!picked) {
      throw new Error('未找到可用的 Windows 终端 Shell（powershell.exe / pwsh.exe / cmd.exe），终端未启动。');
    }
    return { ...picked, platform: 'win32' };
  }

  const preferred = validatePosixShellPath(environmentValue(env, 'SHELL'), { checkExecutable: livePosixProbe });
  const defaults = platform === 'darwin'
    ? ['/bin/zsh', '/bin/bash', '/bin/sh']
    : ['/bin/bash', '/usr/bin/bash', '/bin/zsh', '/usr/bin/zsh', '/bin/sh'];

  const seen = new Set();
  const candidates = [];
  for (const shellPath of [preferred, ...defaults]) {
    if (!shellPath || seen.has(shellPath)) continue;
    seen.add(shellPath);
    candidates.push({
      shell: shellPath,
      args: posixShellArgs(shellPath),
      name: POSIX_PATH.basename(shellPath),
    });
  }

  const picked = probe ? candidates.find(c => probe(c.shell)) : candidates[0];
  if (!picked) {
    throw new Error('未找到可用的系统终端 Shell（zsh / bash / sh），终端未启动。');
  }
  return { ...picked, platform };
}

/**
 * Build a clean OS-allowlisted terminal environment with an isolated home directory.
 * Never inherits API keys, proxies, or arbitrary parent `PATH` entries.
 *
 * @param {{
 *   profileRoot: string,
 *   parentEnv?: Record<string, string | undefined>,
 *   executablePath?: string,
 *   platform?: string,
 *   resolvedShell?: { shell: string, args: string[], name: string, platform: string } | null,
 * }} options
 * @returns {Record<string, string>}
 */
export function buildTerminalEnvironment({
  profileRoot,
  parentEnv = process.env,
  executablePath = process.execPath,
  platform = process.platform,
  resolvedShell = null,
}) {
  if (platform === 'win32') {
    if (typeof profileRoot !== 'string' || !WINDOWS_PATH.isAbsolute(profileRoot) || /[\x00-\x1f;]/.test(profileRoot)) {
      throw new Error('终端独立目录无效。');
    }
    const systemRoot = systemDirectory(parentEnv, 'SystemRoot', 'C:\\Windows');
    const programFiles = systemDirectory(parentEnv, 'ProgramFiles', 'C:\\Program Files');
    const home = WINDOWS_PATH.join(profileRoot, 'terminal-profile');
    const system32 = WINDOWS_PATH.join(systemRoot, 'System32');
    const drive = WINDOWS_PATH.parse(home).root.replace(/[\\/]+$/, '');
    const env = {
      SystemRoot: systemRoot, windir: systemRoot, SystemDrive: WINDOWS_PATH.parse(systemRoot).root.replace(/[\\/]+$/, ''),
      ComSpec: WINDOWS_PATH.join(system32, 'cmd.exe'), ProgramFiles: programFiles,
      OS: 'Windows_NT', PATHEXT: '.COM;.EXE;.BAT;.CMD',
      PATH: windowsDeveloperPath({ parentEnv, executablePath }),
      HOME: home, USERPROFILE: home, HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length),
      APPDATA: WINDOWS_PATH.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: WINDOWS_PATH.join(home, 'AppData', 'Local'),
      TEMP: WINDOWS_PATH.join(home, 'Temp'), TMP: WINDOWS_PATH.join(home, 'Temp'),
      CODEX_HOME: WINDOWS_PATH.join(home, 'codex'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: WINDOWS_PATH.join(home, '.gitconfig'),
      TERM: 'xterm-256color', COLORTERM: 'truecolor',
    };
    for (const name of ['ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)']) {
      const value = systemDirectory(parentEnv, name, undefined);
      if (value) env[name] = value;
    }
    for (const name of ['NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION']) {
      const value = environmentValue(parentEnv, name);
      if (value && /^[A-Za-z0-9_-]{1,32}$/.test(value)) env[name] = value;
    }
    return env;
  }

  // POSIX (macOS / Linux) clean allowlist environment
  if (typeof profileRoot !== 'string' || !POSIX_PATH.isAbsolute(profileRoot) || /[\x00-\x1f:]/.test(profileRoot)) {
    throw new Error('终端独立目录无效。');
  }
  const home = POSIX_PATH.join(profileRoot, 'terminal-profile');
  const tmp = POSIX_PATH.join(home, 'tmp');
  const pathParts = [];
  if (typeof executablePath === 'string' && POSIX_PATH.isAbsolute(executablePath) && !/[\x00-\x1f:]/.test(executablePath)) {
    pathParts.push(POSIX_PATH.dirname(executablePath));
  }
  const stdDirs = platform === 'darwin'
    ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    : ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  for (const dir of stdDirs) {
    if (!pathParts.includes(dir)) pathParts.push(dir);
  }
  const effectiveShell = resolvedShell ?? resolveTerminalShell(platform, parentEnv, {
    exists: platform === process.platform ? isExecutableRegularFile : () => true,
  });
  const env = {
    PATH: pathParts.join(':'),
    HOME: home,
    SHELL: effectiveShell.shell,
    XDG_CONFIG_HOME: POSIX_PATH.join(home, '.config'),
    XDG_CACHE_HOME: POSIX_PATH.join(home, '.cache'),
    XDG_DATA_HOME: POSIX_PATH.join(home, '.local', 'share'),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    CODEX_HOME: POSIX_PATH.join(home, 'codex'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: POSIX_PATH.join(home, '.gitconfig'),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  };
  for (const name of ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'USER', 'LOGNAME']) {
    const value = environmentValue(parentEnv, name);
    if (value && value.length <= 128) env[name] = value;
  }
  return env;
}

function inputFields(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) throw new Error('终端参数包含不支持的字段。');
  return input;
}

function dimensions(cols, rows) {
  if (!Number.isInteger(cols) || cols < 20 || cols > 300 || !Number.isInteger(rows) || rows < 5 || rows > 100) throw new Error('终端尺寸需为 20–300 列、5–100 行的整数。');
}

function sameWorkspacePath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export class WorkspaceTerminal extends EventEmitter {
  constructor({ root, profileRoot, parentEnv = process.env }) {
    super();
    if (typeof root !== 'string' || !path.isAbsolute(root) || typeof profileRoot !== 'string' || !path.isAbsolute(profileRoot)) throw new Error('终端需要绝对工作目录与独立运行目录。');
    this.root = path.resolve(root);
    this.profileRoot = path.resolve(profileRoot);
    this.parentEnv = { ...parentEnv };
    this.session = null;
    this.starting = null;
    this.changeTimer = null;
    this.closed = false;
  }

  snapshot() {
    if (!this.session) return null;
    const { id, cwd, shell, pid, status, cols, rows, output, head, offset, exitCode, startedAt, endedAt, stopRequested, error } = this.session;
    return { id, cwd, shell, pid, status, cols, rows, output, offset, ...(offset ? { head } : {}), exitCode, startedAt, endedAt, stopRequested, ...(error ? { error } : {}) };
  }

  changed(immediate = false) {
    if (immediate) {
      clearTimeout(this.changeTimer);
      this.changeTimer = null;
      this.emit('change', this.snapshot());
    } else if (!this.changeTimer) {
      this.changeTimer = setTimeout(() => {
        this.changeTimer = null;
        this.emit('change', this.snapshot());
      }, CHANGE_INTERVAL);
      this.changeTimer.unref();
    }
  }

  async start(input = {}) {
    inputFields(input, ['cols', 'rows']);
    const { cols = 100, rows = 24 } = input;
    dimensions(cols, rows);
    if (this.closed) throw new Error('终端宿主已经关闭。');
    if (this.starting || this.session?.status === 'running') throw new Error('当前已有终端运行，请先关闭。');
    this.starting = this.launch(cols, rows);
    try { return await this.starting; }
    finally { this.starting = null; }
  }

  async launch(cols, rows) {
    await assertNoLinks(this.root);
    const cwd = await fs.realpath(this.root);
    if (!sameWorkspacePath(cwd, this.root)) throw new Error('终端工作目录已经改变，请重新选择项目。');
    if (!(await fs.stat(cwd)).isDirectory()) throw new Error('终端工作目录不存在。');

    // Resolve shell ONCE and pass into environment builder so env.SHELL and launched binary always match.
    const resolvedShell = resolveTerminalShell(process.platform, this.parentEnv);
    const { shell, args: shellArgs } = resolvedShell;
    const env = buildTerminalEnvironment({
      profileRoot: this.profileRoot,
      parentEnv: this.parentEnv,
      resolvedShell,
    });
    const privateDirs = process.platform === 'win32'
      ? [env.USERPROFILE, env.APPDATA, env.LOCALAPPDATA, env.TEMP, env.CODEX_HOME]
      : [env.HOME, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.XDG_DATA_HOME, env.TMPDIR, env.CODEX_HOME];
    for (const dir of privateDirs) await safeDirectory(dir);

    const { spawn } = await import('@lydell/node-pty');
    await ensureProcessGuard();
    if (this.closed) throw new Error('终端宿主已经关闭。');
    // Recheck after asynchronous private-directory setup/module loading as well.
    await assertNoLinks(this.root);
    if (!sameWorkspacePath(await fs.realpath(this.root), cwd)) throw new Error('终端工作目录已经改变，请重新选择项目。');
    if (this.closed) throw new Error('终端宿主已经关闭。');
    this.disposeSessionListeners();

    // No profile, startup commands, injected cd scripts, or inherited application
    // secrets. Creating this object does not launch a shell; start is explicit.
    const spawnOpts = process.platform === 'win32'
      ? { cwd, env, cols, rows, name: 'xterm-256color', useConptyDll: false }
      : { cwd, env, cols, rows, name: 'xterm-256color' };
    const pty = spawn(shell, shellArgs, spawnOpts);
    const initialPid = Number.isSafeInteger(pty.pid) && pty.pid > 0 ? pty.pid : null;
    if (initialPid) {
      trackManagedPid(initialPid, { isolated: true, pgid: process.platform !== 'win32' });
    }
    const session = this.session = {
      id: randomUUID(), cwd, shell, pid: initialPid, status: 'running', cols, rows,
      output: '', head: '', offset: 0, exitCode: null, startedAt: new Date().toISOString(), endedAt: null,
      stopRequested: false, pty, listeners: [], exitPromise: null, resolveExit: null,
    };
    session.exitPromise = new Promise(resolve => { session.resolveExit = resolve; });
    session.listeners.push(pty.onData(data => {
      if (this.session !== session || session.status !== 'running') return;
      if (!session.pid && Number.isSafeInteger(pty.pid) && pty.pid > 0) {
        session.pid = pty.pid;
        trackManagedPid(session.pid, { isolated: true, pgid: process.platform !== 'win32' });
      }
      if (session.head.length < 1024) session.head += data.slice(0, 1024 - session.head.length);
      const { tail, dropped } = appendTail(session.output, data, OUTPUT_LIMIT);
      session.output = tail;
      session.offset += dropped;
      this.changed();
    }));
    session.listeners.push(pty.onExit(({ exitCode }) => {
      session.status = 'exited';
      session.exitCode = Number.isInteger(exitCode) ? exitCode : null;
      session.endedAt = new Date().toISOString();
      if (session.pid) untrackManagedPid(session.pid);
      // The beta ConPTY backend leaves its output worker alive after a natural
      // shell exit unless kill also releases the owned pseudoconsole handles.
      // Explicit stops have already performed that release.
      if (!session.stopRequested) {
        try { pty.kill(); } catch { /* the owned native handles may already be closed */ }
      }
      session.resolveExit();
      if (this.session === session) this.changed(true);
    }));
    const onError = () => {
      session.error = '终端连接出现错误，请检查退出状态后重新打开。';
      if (this.session === session) this.changed(true);
    };
    pty.on('error', onError);
    session.listeners.push({ dispose: () => pty.removeListener('error', onError) });
    this.changed(true);
    return this.snapshot();
  }

  current(id, mustRun = true) {
    if (typeof id !== 'string' || !this.session || id !== this.session.id) throw new Error('终端会话已变更，请刷新后重试。');
    if (mustRun && (this.closed || this.session.status !== 'running' || this.session.stopRequested)) throw new Error('此终端已停止或正在关闭。');
    return this.session;
  }

  write(input) {
    const { id, data } = inputFields(input, ['id', 'data']);
    const session = this.current(id);
    if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > INPUT_LIMIT) throw new Error('单次终端输入不能超过 16 KiB。');
    if (data) session.pty.write(data);
    return this.snapshot();
  }

  resize(input) {
    const { id, cols, rows } = inputFields(input, ['id', 'cols', 'rows']);
    dimensions(cols, rows);
    const session = this.current(id);
    session.pty.resize(cols, rows);
    Object.assign(session, { cols, rows });
    this.changed();
    return this.snapshot();
  }

  async stop(input) {
    const { id } = inputFields(input, ['id']);
    const session = this.current(id, false);
    if (session.status === 'exited') return this.snapshot();
    if (!session.stopRequested) {
      session.stopRequested = true;
      // node-pty closes only this PTY and signals its attached processes.
      try { session.pty.kill(); }
      catch (error) { session.stopRequested = false; throw error; }
      this.changed(true);
    }
    let timer;
    let timedOut = false;
    try {
      await Promise.race([session.exitPromise, new Promise(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, STOP_TIMEOUT);
        timer.unref?.();
      })]);
    } finally { clearTimeout(timer); }

    if (timedOut && session.status !== 'exited') {
      // Fallback: forcibly reap the PTY process tree so lingering child commands cannot wedge shutdown.
      if (session.pid) {
        await reapProcessTree(session.pid, { graceMs: 0, timeoutMs: 2500 }).catch(() => {});
      }
      let graceTimer;
      try {
        await Promise.race([session.exitPromise, new Promise(resolve => {
          graceTimer = setTimeout(resolve, 600);
          graceTimer.unref?.();
        })]);
      } finally { clearTimeout(graceTimer); }
      if (session.status !== 'exited') {
        throw new Error('终端尚未确认退出，请保留窗口并重试。');
      }
    }
    if (session.pid) untrackManagedPid(session.pid);
    return this.snapshot();
  }

  disposeSessionListeners() {
    for (const listener of this.session?.listeners ?? []) listener.dispose();
    if (this.session) this.session.listeners = [];
  }

  async close() {
    this.closed = true;
    await this.starting?.catch(() => {});
    if (this.session?.status === 'running') await this.stop({ id: this.session.id });
    this.disposeSessionListeners();
    clearTimeout(this.changeTimer);
    this.changeTimer = null;
  }
}
