/**
 * Windows & POSIX single-instance daemon lock + zero-zombie child process reaper.
 *
 * Key design choices (verified empirically in M0):
 * - Uses signed native OS primitives without runtime PowerShell/C# compilation.
 * - On Windows: kernel-enforced exclusive Named Pipe (`\\.\pipe\thecode-daemon-<hash>`).
 *   If the daemon crashes violently, the OS kernel releases the pipe immediately (zero stale lockfile!).
 * - On POSIX: exclusive Unix domain socket (`<dataRoot>/daemon.sock`) with active liveness probe.
 * - `ChildProcessReaper`: tracks all spawned subprocess PIDs and on full exit performs
 *   graceful stop (`stdin.end()` / `SIGTERM`) followed by native OS tree termination
 *   (`taskkill.exe /PID <pid> /T /F` on Windows, `SIGKILL` process group on POSIX).
 */
import net from 'node:net';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { safeDirectory, assertNoLinks } from '../profile-store.mjs';

export const DAEMON_DESCRIPTOR_FILE = 'daemon.json';

/**
 * Compute deterministic kernel-exclusive endpoint name for a given dataRoot.
 * @param {string} dataRoot
 * @returns {string}
 */
export function daemonPipePath(dataRoot) {
  const normalized = path.resolve(dataRoot);
  const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 20);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\thecode-v3-daemon-${hash}`;
  }
  return path.join(normalized, 'daemon.sock');
}

/**
 * Check if an existing daemon is actively responding on its control pipe/socket.
 * @param {string} pipePath
 * @param {number} [timeoutMs]
 * @returns {Promise<object | null>}
 */
export function probeDaemonPipe(pipePath, timeoutMs = 1500) {
  return new Promise(resolve => {
    let settled = false;
    let raw = '';
    const done = val => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch {}
        resolve(val);
      }
    };
    const sock = net.connect(pipePath);
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.on('connect', () => {
      sock.write('PING\n');
    });
    sock.on('data', chunk => {
      raw += chunk.toString('utf8');
      const nl = raw.indexOf('\n');
      if (nl >= 0) {
        try { done(JSON.parse(raw.slice(0, nl))); }
        catch { done(null); }
      }
    });
    sock.on('error', () => done(null));
    sock.on('close', () => done(null));
  });
}

/**
 * Acquire the exclusive single-instance daemon lock for `dataRoot`.
 * Throws `DAEMON_ALREADY_RUNNING` if another daemon owns the same `dataRoot`.
 * @param {{
 *   dataRoot: string,
 *   getInfo: () => object,
 * }} options
 * @returns {Promise<{ pipePath: string, release: () => Promise<void> }>}
 */
export async function acquireDaemonLock({ dataRoot, getInfo }) {
  await safeDirectory(dataRoot);
  const pipePath = daemonPipePath(dataRoot);

  if (process.platform !== 'win32' && existsSync(pipePath)) {
    const alive = await probeDaemonPipe(pipePath, 600);
    if (alive) {
      throw Object.assign(new Error(`该数据目录的后台主程序已经在运行（PID ${alive.pid}）。`), {
        code: 'DAEMON_ALREADY_RUNNING',
        existing: alive,
      });
    }
    await fs.rm(pipePath, { force: true }).catch(() => {});
  }

  const activeSockets = new Set();
  const server = net.createServer(socket => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
    socket.on('error', () => { activeSockets.delete(socket); socket.destroy(); });
    socket.setTimeout(2000, () => {
      activeSockets.delete(socket);
      socket.destroy();
    });
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (buf.length > 4096) {
        activeSockets.delete(socket);
        socket.destroy();
        return;
      }
      if (buf.includes('\n')) {
        const info = typeof getInfo === 'function' ? getInfo() : { pid: process.pid };
        try { socket.end(JSON.stringify(info) + '\n'); } catch { socket.destroy(); }
      }
    });
  });

  await new Promise((resolve, reject) => {
    const onError = async err => {
      server.removeListener('listening', onListening);
      if (err.code === 'EADDRINUSE') {
        const existing = await probeDaemonPipe(pipePath, 800);
        reject(Object.assign(
          new Error(`该数据目录的后台主程序已经在运行${existing?.pid ? `（PID ${existing.pid}）` : ''}。`),
          { code: 'DAEMON_ALREADY_RUNNING', existing },
        ));
      } else {
        reject(err);
      }
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(pipePath);
  });

  let released = false;
  return {
    pipePath,
    async release() {
      if (released) return;
      released = true;
      for (const sock of [...activeSockets]) {
        try { sock.destroy(); } catch {}
      }
      activeSockets.clear();
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1500);
        timer.unref?.();
        server.close(() => { clearTimeout(timer); resolve(); });
      });
      if (process.platform !== 'win32') {
        await fs.rm(pipePath, { force: true }).catch(() => {});
      }
    },
  };
}

function restrictFileToCurrentUserWin32(filePath) {
  if (process.platform !== 'win32') return Promise.resolve();
  const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const user = process.env.USERNAME;
  if (!user) return Promise.reject(new Error('无法确定当前 Windows 用户身份，拒绝明文发布后台令牌描述文件。'));
  const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
  return new Promise((resolve, reject) => {
    execFile(
      icacls,
      [filePath, '/inheritance:r', '/grant:r', `${principal}:(F)`],
      { windowsHide: true, timeout: 5000 },
      err => {
        if (err) reject(new Error(`设置后台描述文件仅当前用户可访问 ACL 失败：${err.message}`));
        else resolve();
      },
    );
  });
}

/**
 * Write or remove the local daemon discovery descriptor (`<dataRoot>/daemon.json`)
 * with exclusive temp creation (`wx`), `0o600` mode, and restrictive Windows user-only ACL.
 * @param {string} dataRoot
 * @param {object} descriptor
 */
export async function writeDaemonDescriptor(dataRoot, descriptor) {
  const file = path.join(dataRoot, DAEMON_DESCRIPTOR_FILE);
  await assertNoLinks(file);
  const tmp = path.join(dataRoot, `.daemon-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(descriptor, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await restrictFileToCurrentUserWin32(tmp);
    await fs.rename(tmp, file);
    await restrictFileToCurrentUserWin32(file);
    return file;
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function removeDaemonDescriptor(dataRoot, expectedPid = process.pid) {
  const file = path.join(dataRoot, DAEMON_DESCRIPTOR_FILE);
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    if (expectedPid && raw?.pid !== expectedPid) return;
    await fs.rm(file, { force: true });
  } catch { /* Already gone or replaced */ }
}

export async function readDaemonDescriptor(dataRoot) {
  const file = path.join(dataRoot, DAEMON_DESCRIPTOR_FILE);
  try {
    await assertNoLinks(file);
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Kill a process tree using signed native OS utilities (`taskkill.exe /PID /T /F` on Windows).
 * Zero runtime PowerShell script execution or C# compilation.
 * @param {number} pid
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function killProcessTreeNative(pid, timeoutMs = 4000) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(false);
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); return Promise.resolve(true); } catch {}
    try { process.kill(pid, 'SIGKILL'); return Promise.resolve(true); } catch { return Promise.resolve(false); }
  }
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return new Promise(resolve => {
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: timeoutMs }, err => {
      resolve(!err);
    });
  });
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Tracks every child subprocess spawned by the daemon so full shutdown leaves ZERO zombies.
 */
export class ChildProcessReaper {
  constructor() {
    /** @type {Map<number, { child: import('node:child_process').ChildProcess | null, label: string }>} */
    this.children = new Map();
  }

  /**
   * Register a child process for guaranteed cleanup on full daemon exit.
   * @param {import('node:child_process').ChildProcess | { pid?: number, kill?: Function, stdin?: any, once?: Function }} child
   * @param {string} [label]
   */
  track(child, label = 'child') {
    const pid = child?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    const entry = { child, label, exited: false };
    this.children.set(pid, entry);
    child.once?.('exit', () => {
      entry.exited = true;
    });
  }

  untrack(pid) {
    this.children.delete(pid);
  }

  trackedPids() {
    return [...this.children.entries()].filter(([, e]) => !e.exited && isProcessAlive(e.child?.pid)).map(([pid]) => pid);
  }

  /**
   * Reap all tracked child process trees cleanly without orphaning grandchildren.
   * On Windows, invokes `taskkill.exe /PID <pid> /T /F` BEFORE single-process termination
   * so parent + children + grandchildren are terminated atomically in one OS tree walk!
   * @param {{ graceMs?: number }} [options]
   * @returns {Promise<{ reaped: number[] }>}
   */
  async reapAll({ graceMs = 1200 } = {}) {
    const snapshot = [...this.children.entries()];
    const reaped = [];

    if (process.platform === 'win32') {
      // On Windows, NEVER call child.kill('SIGTERM') first (it calls TerminateProcess on parent alone
      // and orphans grandchildren). Close stdin briefly only if requested, then kill whole live tree via taskkill /T /F!
      for (const [, entry] of snapshot) {
        try { entry.child?.stdin?.end?.(); } catch {}
      }
      if (graceMs > 0) {
        const shortGrace = Math.min(graceMs, 200);
        const deadline = Date.now() + shortGrace;
        while (Date.now() < deadline) {
          if (snapshot.every(([pid]) => !isProcessAlive(pid))) break;
          await new Promise(r => setTimeout(r, 25));
        }
      }
      for (const [pid] of snapshot) {
        if (isProcessAlive(pid)) {
          await killProcessTreeNative(pid);
          reaped.push(pid);
        }
        if (!isProcessAlive(pid)) {
          this.children.delete(pid);
        }
      }
      return { reaped };
    }

    // POSIX: close stdin / send SIGTERM, wait graceMs, then SIGKILL entire process group (-pid)
    for (const [, entry] of snapshot) {
      try { entry.child?.stdin?.end?.(); } catch {}
      try {
        if (entry.child && entry.child.exitCode === null && entry.child.signalCode === null) {
          try { process.kill(-entry.child.pid, 'SIGTERM'); } catch { entry.child.kill?.('SIGTERM'); }
        }
      } catch {}
    }

    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      if (snapshot.every(([pid]) => !isProcessAlive(pid))) break;
      await new Promise(r => setTimeout(r, 40));
    }

    for (const [pid] of snapshot) {
      if (isProcessAlive(pid)) {
        await killProcessTreeNative(pid);
        reaped.push(pid);
      }
      if (!isProcessAlive(pid)) {
        this.children.delete(pid);
      }
    }
    return { reaped };
  }
}

/**
 * Determine whether `execPath` is an Electron runtime binary (dev `electron.exe` OR packaged `TheCode.exe`)
 * that requires `ELECTRON_RUN_AS_NODE=1` when spawning headless Node scripts.
 * Only trusts `electronVersion` when `execPath` resolves to the current process executable;
 * otherwise inspects the target executable independently by basename and adjacent `app.asar`.
 * @param {string} execPath
 * @param {{ electronVersion?: string | null, currentExecPath?: string }} [options]
 * @returns {boolean}
 */
export function needsElectronRunAsNode(
  execPath,
  { electronVersion = process.versions?.electron ?? null, currentExecPath = process.execPath } = {},
) {
  if (typeof execPath !== 'string' || !execPath.trim()) return false;
  const resolvedTarget = path.resolve(execPath.trim());
  const resolvedCurrent = typeof currentExecPath === 'string' && currentExecPath.trim()
    ? path.resolve(currentExecPath.trim())
    : '';
  const isCurrentExec = Boolean(resolvedCurrent) && (
    process.platform === 'win32'
      ? resolvedTarget.toLowerCase() === resolvedCurrent.toLowerCase()
      : resolvedTarget === resolvedCurrent
  );
  if (isCurrentExec && Boolean(electronVersion)) return true;
  const base = path.basename(resolvedTarget);
  if (/^electron(?:\.exe)?$/i.test(base)) return true;
  const execDir = path.dirname(resolvedTarget);
  if (existsSync(path.join(execDir, 'resources', 'app.asar'))) return true;
  if (existsSync(path.join(execDir, '..', 'Resources', 'app.asar'))) return true;
  return false;
}

/**
 * Spawn the standalone V3 daemon detached from the parent window (`windowsHide: true`, zero console popup).
 * Closing the parent Electron window will NOT stop the daemon or its running tasks.
 * @param {{
 *   daemonEntryPath: string,
 *   dataRoot: string,
 *   port?: number,
 *   execPath?: string,
 *   env?: Record<string, string | undefined>,
 * }} options
 * @returns {Promise<{ pid: number, pipePath: string, descriptor: object, spawnedByCaller: boolean }>}
 */
export async function spawnDaemonDetached({
  daemonEntryPath,
  dataRoot,
  port = 47892,
  execPath = process.execPath,
  env = process.env,
}) {
  const pipePath = daemonPipePath(dataRoot);
  const existing = await probeDaemonPipe(pipePath, 600);
  if (existing) {
    const descriptor = await readDaemonDescriptor(dataRoot);
    return { pid: existing.pid, pipePath, descriptor: descriptor ?? existing, spawnedByCaller: false };
  }

  const launchId = randomUUID();
  const childEnv = { ...env, THECODE_LAUNCH_ID: launchId };
  // Support spawning via electron.exe or packaged TheCode.exe without requiring external node.exe
  if (needsElectronRunAsNode(execPath)) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  }
  const child = spawn(execPath, [daemonEntryPath, '--data-root', path.resolve(dataRoot), '--port', String(port)], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: childEnv,
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const info = await probeDaemonPipe(pipePath, 400);
    if (info) {
      const descriptor = await readDaemonDescriptor(dataRoot);
      if (descriptor?.port && descriptor?.token) {
        const spawnedByCaller = Boolean(descriptor.launchId && descriptor.launchId === launchId && descriptor.pid === child.pid && info.pid === child.pid);
        return { pid: info.pid, pipePath, descriptor, spawnedByCaller };
      }
    }
    await new Promise(r => setTimeout(r, 60));
  }
  throw new Error('独立后台主程序启动超时，未能建立控制管道。');
}
