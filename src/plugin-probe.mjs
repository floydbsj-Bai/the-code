import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { SkillPackages, scanPackageTree, readSkillMetadata } from './skill-packages.mjs';
import {
  translateFromDescribe,
  translateNpmPackage,
  translateServerJson,
  resolveNpmBin,
  parseNpxDeclaration,
  finalizeManifest,
} from './plugin-manifest.mjs';
import { diagnosePackage } from './plugin-diagnosis.mjs';
import { endpointMarks, capabilityEvidence } from './plugin-endpoints.mjs';
import { installNpmInto, fetchGithubArchive, extractTarball, resolveGithubHead, resolveNpmVersion } from './plugin-sources.mjs';
import { assertNoLinks } from './profile-store.mjs';
import { killProcessTreeNative, isProcessAlive } from './v3/daemon-lock.mjs';

export const PLUGIN_ISOLATION_TIERS = Object.freeze(['builtin', 'trusted-process', 'sandboxed']);
export const TRUSTED_PROCESS_NOTICE = '当前系统未开启禁网隔离笼子，仅建议启用你信任的插件';

const LIFECYCLE_SCRIPT_KEYS = Object.freeze([
  'preinstall',
  'install',
  'postinstall',
  'prepare',
  'preuninstall',
  'postuninstall',
]);

const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_LOADER_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'WINDIR',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'UV_PYTHON',
  'UV_INDEX_URL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);
const INLINE_EXEC_FLAG_RE = /^(?:-e|--eval|-p|--print|-c|-i|--interactive)(?:=|$)/i;

let cachedSandboxInfo = null;

const wslExecutable = (env = process.env) => path.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'wsl.exe');
const windowsSandboxArgs = [
  '--unshare-all', '--unshare-net', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--clearenv',
  '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib',
  '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--ro-bind', '/usr/lib64', '/usr/lib64', '--ro-bind', '/usr/share/nodejs', '/usr/share/nodejs',
  '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
  '--setenv', 'PATH', '/usr/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp',
];
const SEATBELT_DENY_NET_PROFILE = '(version 1)(allow default)(deny network*)';

/**
 * Auto-detect optional Tier 3 OS sandbox cage (Seatbelt on macOS, bwrap/unshare on Linux,
 * WSL2 bwrap on Windows). Never blocks or falsely claims sandboxed when unavailable:
 * returns honest Tier 2 `trusted-process` metadata instead.
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   probeRunner?: typeof spawnSync,
 *   forceRefresh?: boolean,
 * }} [options]
 * @returns {{
 *   isolationLevel: 'sandboxed' | 'trusted-process',
 *   sandboxAvailable: boolean,
 *   mechanism: 'seatbelt' | 'bwrap' | 'unshare' | 'wsl2-bwrap' | null,
 *   notice: string | null,
 * }}
 */
export function detectPluginSandbox({
  platform = process.platform,
  env = process.env,
  probeRunner = spawnSync,
  forceRefresh = false,
} = {}) {
  const isDefaultCall = platform === process.platform && env === process.env && probeRunner === spawnSync;
  if (isDefaultCall && !forceRefresh && cachedSandboxInfo) {
    return { ...cachedSandboxInfo };
  }

  let detected = {
    isolationLevel: /** @type {'sandboxed' | 'trusted-process'} */ ('trusted-process'),
    sandboxAvailable: false,
    mechanism: /** @type {'seatbelt' | 'bwrap' | 'unshare' | 'wsl2-bwrap' | null} */ (null),
    notice: TRUSTED_PROCESS_NOTICE,
  };

  if (platform === 'darwin') {
    try {
      const check = probeRunner('/usr/bin/sandbox-exec', ['-p', SEATBELT_DENY_NET_PROFILE, '/usr/bin/true'], {
        stdio: 'ignore',
        timeout: 3000,
      });
      if (!check?.error && check?.status === 0) {
        detected = {
          isolationLevel: 'sandboxed',
          sandboxAvailable: true,
          mechanism: 'seatbelt',
          notice: null,
        };
      }
    } catch {}
  } else if (platform === 'linux') {
    const cleanEnv = { PATH: env.PATH ?? '', LANG: env.LANG || 'C.UTF-8' };
    try {
      const bwrapCheck = probeRunner('bwrap', ['--unshare-net', '--ro-bind', '/', '/', 'true'], {
        env: cleanEnv,
        stdio: 'ignore',
        timeout: 2500,
      });
      if (!bwrapCheck?.error && bwrapCheck?.status === 0) {
        detected = {
          isolationLevel: 'sandboxed',
          sandboxAvailable: true,
          mechanism: 'bwrap',
          notice: null,
        };
      }
    } catch {}
    if (!detected.sandboxAvailable) {
      try {
        const unshareCheck = probeRunner('unshare', ['-n', 'true'], {
          env: cleanEnv,
          stdio: 'ignore',
          timeout: 2000,
        });
        if (!unshareCheck?.error && unshareCheck?.status === 0) {
          detected = {
            isolationLevel: 'sandboxed',
            sandboxAvailable: true,
            mechanism: 'unshare',
            notice: null,
          };
        }
      } catch {}
    }
  } else if (platform === 'win32') {
    try {
      const check = probeRunner(wslExecutable(env), [
        '--exec', '/usr/bin/bwrap', ...windowsSandboxArgs, '--', '/usr/bin/node', '--version',
      ], { windowsHide: true, timeout: 10000, stdio: 'ignore' });
      if (!check?.error && check?.status === 0) {
        detected = {
          isolationLevel: 'sandboxed',
          sandboxAvailable: true,
          mechanism: 'wsl2-bwrap',
          notice: null,
        };
      }
    } catch {}
  }

  if (isDefaultCall && detected.sandboxAvailable) {
    cachedSandboxInfo = detected;
  }
  return { ...detected };
}

/**
 * Build a strictly scrubbed minimal environment for Tier 2 `trusted-process` plugin execution.
 * Only preserves minimal OS runtime paths (`PATH`, `SYSTEMROOT`, `TEMP`/`TMP`, isolated `HOME`/`TMPDIR`)
 * plus explicit caller-approved `allowedEnv` — NEVER leaks parent process secrets or tokens.
 * @param {{
 *   cwd: string,
 *   tempDir?: string,
 *   parentEnv?: Record<string, string | undefined>,
 *   allowedEnv?: Record<string, string>,
 *   platform?: string,
 * }} options
 * @returns {Record<string, string>}
 */
export function buildTrustedPluginEnv({
  cwd,
  tempDir = cwd,
  parentEnv = process.env,
  allowedEnv = {},
  platform = process.platform,
}) {
  const isolatedTemp = path.resolve(tempDir || cwd);
  const env = {
    PATH: typeof parentEnv.PATH === 'string'
      ? parentEnv.PATH
      : (typeof parentEnv.Path === 'string' ? parentEnv.Path : ''),
    HOME: isolatedTemp,
    TMPDIR: isolatedTemp,
    TEMP: isolatedTemp,
    TMP: isolatedTemp,
    LANG: typeof parentEnv.LANG === 'string' && parentEnv.LANG ? parentEnv.LANG : 'C.UTF-8',
  };

  if (platform === 'win32') {
    const sysRoot = parentEnv.SystemRoot ?? parentEnv.SYSTEMROOT;
    if (typeof sysRoot === 'string' && sysRoot) {
      env.SYSTEMROOT = sysRoot;
      env.SystemRoot = sysRoot;
    }
    const windir = parentEnv.WINDIR ?? parentEnv.windir;
    if (typeof windir === 'string' && windir) env.WINDIR = windir;
    const comspec = parentEnv.COMSPEC ?? parentEnv.ComSpec;
    if (typeof comspec === 'string' && comspec) env.COMSPEC = comspec;
    const pathext = parentEnv.PATHEXT;
    if (typeof pathext === 'string' && pathext) env.PATHEXT = pathext;
    env.USERPROFILE = isolatedTemp;
  }

  if (allowedEnv && typeof allowedEnv === 'object') {
    for (const [rawKey, value] of Object.entries(allowedEnv)) {
      if (typeof rawKey !== 'string' || typeof value !== 'string') continue;
      const key = rawKey.trim();
      if (
        !key
        || FORBIDDEN_ENV_KEYS.has(key)
        || SENSITIVE_LOADER_ENV_KEYS.has(key.toUpperCase())
      ) {
        continue;
      }
      env[key] = value;
    }
  }
  return env;
}

/**
 * Verify and resolve an interpreter (`node` / `python` / `python3`) script entry strictly inside `packageRoot`.
 * Rejects inline execution flags (`-e`/`--eval`/`-c`/`-p`), symlinks, and any path escaping `packageRoot`.
 * @param {string} packageRoot
 * @param {string} commandName
 * @param {string[]} args
 * @returns {Promise<{ entryPath: string, restArgs: string[] }>}
 */
export async function resolveContainedScriptEntry(packageRoot, commandName, args) {
  if (!Array.isArray(args) || args.length === 0 || typeof args[0] !== 'string' || !args[0].trim()) {
    throw new Error(`MCP 解释器「${commandName}」缺少有效的包内脚本入口。`);
  }
  const first = args[0].trim();
  if (INLINE_EXEC_FLAG_RE.test(first)) {
    throw new Error(`MCP 解释器「${commandName}」禁止使用内联执行参数（-e/--eval/-c/-p）。`);
  }
  if (first.startsWith('-')) {
    throw new Error(`MCP 解释器「${commandName}」的首个参数必须是包内脚本路径，禁止以选项开头。`);
  }
  if (path.isAbsolute(first) || path.win32.isAbsolute(first)) {
    throw new Error(`MCP 解释器「${commandName}」脚本路径必须位于插件包内，禁止绝对路径。`);
  }
  const rootResolved = path.resolve(packageRoot);
  const candidate = path.resolve(rootResolved, first);
  await assertNoLinks(rootResolved);
  await assertNoLinks(candidate);
  const [realRoot, realEntry, stat] = await Promise.all([
    fs.realpath(rootResolved),
    fs.realpath(candidate),
    fs.lstat(candidate),
  ]);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`MCP 脚本入口「${first}」必须是普通文件。`);
  }
  const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const cmpEntry = process.platform === 'win32' ? realEntry.toLowerCase() : realEntry;
  const rel = path.relative(cmpRoot, cmpEntry);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
    throw new Error('MCP 入口不在插件包目录内，已拒绝执行。');
  }
  return { entryPath: realEntry, restArgs: args.slice(1) };
}

/**
 * Wrap a command invocation inside an actual OS sandbox cage when available.
 * Returns `null` if no OS sandbox can wrap this invocation.
 * @param {{
 *   command: string,
 *   args?: string[],
 *   cwd: string,
 *   packageRoot?: string | null,
 *   timeoutMs?: number,
 *   sandboxInfo?: { sandboxAvailable: boolean, mechanism?: string | null, sandboxMechanism?: string | null } | null,
 * }} options
 * @returns {Promise<{ executable: string, args: string[], cwd: string, mechanism: string } | null>}
 */
export async function resolveOsSandboxSpawn({
  command,
  args = [],
  cwd,
  packageRoot = null,
  timeoutMs = 15000,
  sandboxInfo = null,
}) {
  const detected = sandboxInfo ?? detectPluginSandbox();
  const mechanism = detected?.mechanism ?? detected?.sandboxMechanism ?? null;
  if (!detected?.sandboxAvailable || !mechanism) return null;

  if (mechanism === 'wsl2-bwrap' && process.platform === 'win32') {
    if (!packageRoot || command !== process.execPath || !args.length) return null;
    const wrappedArgs = await windowsProbeArgs(command, args, packageRoot, timeoutMs);
    return {
      executable: wslExecutable(),
      args: wrappedArgs,
      cwd: path.dirname(wslExecutable()),
      mechanism: 'wsl2-bwrap',
    };
  }
  if (mechanism === 'seatbelt' && process.platform === 'darwin') {
    return {
      executable: '/usr/bin/sandbox-exec',
      args: ['-p', SEATBELT_DENY_NET_PROFILE, command, ...args],
      cwd,
      mechanism: 'seatbelt',
    };
  }
  if (mechanism === 'bwrap' && process.platform === 'linux') {
    return {
      executable: 'bwrap',
      args: ['--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--bind', cwd, cwd, '--chdir', cwd, '--', command, ...args],
      cwd,
      mechanism: 'bwrap',
    };
  }
  if (mechanism === 'unshare' && process.platform === 'linux') {
    return {
      executable: 'unshare',
      args: ['-n', command, ...args],
      cwd,
      mechanism: 'unshare',
    };
  }
  return null;
}

/**
 * Perform static risk inspection BEFORE running any plugin code.
 * Checks manifest capabilities, `package.json` lifecycle scripts, required env/credential keys,
 * platform/runtime support (`node`, `npx`, `python`, `uvx`, local stdio), and diagnosis findings.
 * @param {{
 *   manifest?: object | null,
 *   files?: Map<string, Buffer> | null,
 *   packageJson?: object | null,
 *   diagnosis?: object | null,
 *   platform?: string,
 * }} [input]
 * @returns {{
 *   ok: boolean,
 *   riskLevel: 'low' | 'medium' | 'high',
 *   requiresUserConfirmation: boolean,
 *   lifecycleScripts: Array<{ name: string, script: string }>,
 *   requiredEnvKeys: string[],
 *   requiredCredentialKeys: string[],
 *   platformSupported: boolean,
 *   platformIssues: string[],
 *   runtimes: string[],
 *   warnings: string[],
 *   blockers: string[],
 * }}
 */
export function inspectPluginStaticRisk({
  manifest = null,
  files = null,
  packageJson = null,
  diagnosis = null,
  platform = process.platform,
} = {}) {
  const warnings = [];
  const blockers = [];
  const platformIssues = [];
  const lifecycleScripts = [];
  const envKeys = new Set();
  const credentialKeys = new Set();
  const runtimes = new Set();

  let pkg = packageJson;
  if (!pkg && files instanceof Map) {
    const rawPkg = files.get('package.json');
    if (rawPkg) {
      try {
        pkg = JSON.parse(Buffer.isBuffer(rawPkg) ? rawPkg.toString('utf8') : String(rawPkg));
      } catch {
        warnings.push('package.json 无法解析，跳过包脚本静态检查。');
      }
    }
  }

  if (pkg && typeof pkg === 'object') {
    if (pkg.scripts && typeof pkg.scripts === 'object') {
      for (const name of LIFECYCLE_SCRIPT_KEYS) {
        if (typeof pkg.scripts[name] === 'string' && pkg.scripts[name].trim()) {
          lifecycleScripts.push({ name, script: pkg.scripts[name].trim().slice(0, 300) });
          warnings.push(`package.json 包含生命周期脚本「${name}」（安装时始终以 --ignore-scripts 禁止自动执行）。`);
        }
      }
    }
    if (Array.isArray(pkg.os) && pkg.os.length > 0) {
      const excluded = pkg.os.some(entry => entry === `!${platform}`);
      const positives = pkg.os.filter(entry => typeof entry === 'string' && !entry.startsWith('!'));
      const allowsAny = positives.includes('any');
      const missingPositive = positives.length > 0 && !allowsAny && !positives.includes(platform);
      if (excluded || missingPositive) {
        platformIssues.push(`package.json 声明支持的平台为 ${pkg.os.join(', ')}，与当前平台 ${platform} 不匹配。`);
      }
    }
  }

  const servers = Array.isArray(manifest?.declaredCapabilities?.mcpServers)
    ? manifest.declaredCapabilities.mcpServers
    : [];

  for (const server of servers) {
    for (const k of Array.isArray(server?.envKeys) ? server.envKeys : []) envKeys.add(k);
    for (const k of Array.isArray(server?.credentialKeys) ? server.credentialKeys : []) credentialKeys.add(k);

    if (server?.transport === 'http') {
      runtimes.add('http');
      continue;
    }

    const cmdBase = path.win32.basename(path.basename(server?.command ?? ''))
      .replace(/\.(?:exe|cmd|bat)$/i, '')
      .toLowerCase();
    if (server?.install?.kind === 'npm' || cmdBase === 'npx') {
      runtimes.add('npx');
    } else if (cmdBase === 'uvx') {
      runtimes.add('uvx');
    } else if (cmdBase === 'python' || cmdBase === 'python3') {
      runtimes.add('python');
    } else if (cmdBase === 'node') {
      runtimes.add('node');
    } else if (server?.command) {
      runtimes.add('local-stdio');
      if (platform === 'win32' && /\.(?:sh)$/i.test(server.command)) {
        platformIssues.push(`MCP 服务「${server.name}」使用 shell 脚本入口（${server.command}），Windows 原生环境可能无法直接运行。`);
      }
    }

    const args = Array.isArray(server?.args) ? server.args : [];
    if (args.some(arg => typeof arg === 'string' && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(arg))) {
      warnings.push(`MCP 服务「${server.name}」启动参数包含上级目录跳转（..），启用前请核对入口路径。`);
    }
  }

  if (diagnosis?.verdict === 'fail') {
    blockers.push('静态安全诊断未通过，禁止运行该插件。');
  }
  if (diagnosis?.highRisk === true) {
    warnings.push('静态诊断标记该插件存在高风险特征。');
  }

  const ok = blockers.length === 0;
  const riskLevel = !ok || diagnosis?.highRisk === true
    ? 'high'
    : (lifecycleScripts.length > 0 || warnings.length > 0 || platformIssues.length > 0 ? 'medium' : 'low');

  return {
    ok,
    riskLevel,
    requiresUserConfirmation: servers.some(s => s?.transport === 'stdio'),
    lifecycleScripts,
    requiredEnvKeys: [...envKeys].sort(),
    requiredCredentialKeys: [...credentialKeys].sort(),
    platformSupported: platformIssues.length === 0,
    platformIssues,
    runtimes: [...runtimes],
    warnings,
    blockers,
  };
}

async function windowsProbeArgs(command, args, packageRoot, timeoutMs) {
  if (command !== process.execPath || !args.length) {
    throw new Error('Windows 禁网试装目前仅支持插件目录中的 Node.js 入口。');
  }
  const [root, entry] = await Promise.all([fs.realpath(packageRoot), fs.realpath(args[0])]);
  const relative = path.relative(root, entry);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('MCP 入口不在试装包内。');
  }
  const converted = spawnSync(wslExecutable(), ['--exec', '/usr/bin/wslpath', '-u', root],
    { windowsHide: true, timeout: 5000, encoding: 'utf8' });
  const mount = converted.stdout?.trim();
  if (converted.status !== 0 || !mount?.startsWith('/') || mount.includes('\n')) {
    throw new Error('无法在 WSL 中定位待试装包。');
  }
  // Mount only the chosen package, read-only. The PID namespace contains its descendants.
  return ['--exec', '/usr/bin/timeout', '--signal=KILL', String(timeoutMs / 1000) + 's',
    '/usr/bin/bwrap', ...windowsSandboxArgs, '--ro-bind', mount, '/plugin',
    '--chdir', '/plugin', '--', '/usr/bin/node',
    '/plugin/' + relative.split(path.sep).join('/'), ...args.slice(1)];
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function sanitize(value) {
  const readable = String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  return `${readable || 'server'}-${sha256(String(value)).slice(0, 12)}`;
}

function normalizedPackagePath(value) {
  return String(value ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
}

export async function digestPaths(paths) {
  const records = [];

  async function visit(target, relative) {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      if (!isMissing(error)) {
        throw new Error(`读取监测路径失败：${target}：${errorText(error)}`, { cause: error });
      }
      records.push(JSON.stringify([relative, 'missing']));
      return;
    }

    if (stat.isSymbolicLink()) {
      records.push(JSON.stringify(`link:${relative}`));
      return;
    }

    if (stat.isDirectory()) {
      const entries = await fs.readdir(target);
      entries.sort(compareNames);
      for (const entry of entries) {
        await visit(
          path.join(target, entry),
          relative ? `${relative}/${entry}` : entry,
        );
      }
      return;
    }

    if (stat.isFile()) {
      const bytes = await fs.readFile(target);
      records.push(JSON.stringify([relative, stat.size, sha256(bytes)]));
      return;
    }

    records.push(JSON.stringify([relative, '特殊文件']));
  }

  const roots = [...paths].map((value) => path.resolve(value)).sort(compareNames);
  for (const root of roots) {
    records.push(JSON.stringify(['path', root]));
    const stat = await fs.lstat(root).catch((error) => {
      if (isMissing(error)) {
        return null;
      }
      throw error;
    });

    if (!stat) {
      records.push('missing');
    } else if (stat.isDirectory()) {
      await visit(root, '');
    } else {
      await visit(root, root);
    }
  }

  return sha256(records.join('\n'));
}

function canUseNetworkNamespace() {
  return detectPluginSandbox().sandboxAvailable;
}

function processStartTime(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closingParenthesis = stat.lastIndexOf(')');
    if (closingParenthesis === -1) {
      return null;
    }
    const fields = stat.slice(closingParenthesis + 1).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function waitForExit(exitPromise, milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), milliseconds);
    exitPromise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export async function probeMcpStdio({
  command,
  args = [],
  cwd,
  timeoutMs = 15000,
  networkDeny = undefined,
  isolationMode = undefined,
  userConfirmed = false,
  allowTrustedProcess = false,
  allowedEnv = {},
  tempDir = null,
  packageRoot,
  sandboxInfo = null,
  // Explicit caller-selected checks only. The normal install/probe pipelines
  // never supply these: unknown tools are listed, never auto-executed.
  toolChecks = [],
}) {
  const detected = sandboxInfo
    ? {
      sandboxAvailable: Boolean(sandboxInfo.sandboxAvailable),
      mechanism: sandboxInfo.mechanism ?? null,
      isolationLevel: sandboxInfo.sandboxAvailable ? 'sandboxed' : 'trusted-process',
      notice: sandboxInfo.sandboxAvailable ? null : (sandboxInfo.notice ?? TRUSTED_PROCESS_NOTICE),
    }
    : detectPluginSandbox();

  const result = {
    ok: false,
    serverInfo: null,
    tools: [],
    toolsListed: false,
    toolCalls: [],
    resources: [],
    prompts: [],
    networkEnforced: false,
    isolationLevel: detected.sandboxAvailable ? 'sandboxed' : 'trusted-process',
    sandboxAvailable: detected.sandboxAvailable,
    sandboxMechanism: detected.mechanism,
    notice: detected.sandboxAvailable ? null : TRUSTED_PROCESS_NOTICE,
    pid: null,
    killed: true,
    error: null,
  };

  if (
    typeof command !== 'string'
    || command.length === 0
    || !Array.isArray(args)
    || args.some((argument) => typeof argument !== 'string')
    || typeof cwd !== 'string'
    || !Number.isFinite(timeoutMs)
    || timeoutMs <= 0
    || !Array.isArray(toolChecks) || toolChecks.length > 8
    || toolChecks.some(check => typeof check?.name !== 'string' || !check.name || !check.arguments || typeof check.arguments !== 'object' || Array.isArray(check.arguments))
  ) {
    result.error = '探测参数无效：需要有效命令、字符串参数、工作目录及正数超时时间。';
    return result;
  }

  const allowTrustedFallback = (
    networkDeny === false
    || isolationMode === 'trusted-process'
    || ((userConfirmed === true || allowTrustedProcess === true) && isolationMode !== 'sandboxed')
  );
  const strictSandbox = !allowTrustedFallback || isolationMode === 'sandboxed';

  const wantSandbox = isolationMode !== 'trusted-process' && networkDeny !== false;
  let sandboxSpec = null;
  if (wantSandbox && detected.sandboxAvailable) {
    try {
      sandboxSpec = await resolveOsSandboxSpawn({
        command,
        args,
        cwd,
        packageRoot,
        timeoutMs,
        sandboxInfo: detected,
      });
    } catch (error) {
      result.networkEnforced = false;
      result.isolationLevel = 'trusted-process';
      result.notice = TRUSTED_PROCESS_NOTICE;
      result.error = errorText(error);
      return result;
    }
  }

  if (strictSandbox && !sandboxSpec) {
    result.isolationLevel = 'trusted-process';
    result.sandboxAvailable = false;
    result.sandboxMechanism = null;
    result.networkEnforced = false;
    result.notice = TRUSTED_PROCESS_NOTICE;
    result.error = '当前环境无法断开网络（网络隔离不可用），已按禁网要求拒绝启动被测进程。';
    return result;
  }

  let executable = command;
  let executableArgs = args;
  let spawnCwd = cwd;

  if (sandboxSpec) {
    result.networkEnforced = true;
    result.isolationLevel = 'sandboxed';
    result.sandboxAvailable = true;
    result.sandboxMechanism = sandboxSpec.mechanism;
    result.notice = null;
    executable = sandboxSpec.executable;
    executableArgs = sandboxSpec.args;
    spawnCwd = sandboxSpec.cwd;
  } else {
    result.networkEnforced = false;
    result.isolationLevel = 'trusted-process';
    result.sandboxAvailable = detected.sandboxAvailable;
    result.sandboxMechanism = null;
    result.notice = TRUSTED_PROCESS_NOTICE;
  }

  const environment = buildTrustedPluginEnv({
    cwd,
    tempDir: tempDir || cwd,
    parentEnv: process.env,
    allowedEnv,
  });

  let child;
  try {
    child = spawn(executable, executableArgs, {
      cwd: spawnCwd,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    result.error = `启动 MCP 服务失败：${errorText(error)}`;
    return result;
  }

  result.pid = child.pid ?? null;
  const savedStartTime = result.pid === null ? null : processStartTime(result.pid);
  let exited = false;
  let spawnFailed = false;
  let stderr = Buffer.alloc(0);
  let buffer = '';
  let expectedId = 1;
  let toolCheckIndex = 0;
  const toolCursors = new Set();
  let finished = false;
  let finish;
  let overallTimer;

  const completion = new Promise((resolve) => {
    finish = (error = null) => {
      if (finished) {
        return;
      }
      if(error&&expectedId>=10&&toolChecks[toolCheckIndex]){
        result.toolCalls.push({name:toolChecks[toolCheckIndex].name,method:'tools/call',protocol:'mcp-jsonrpc',attempted:true,ok:false,error});
      }
      finished = true;
      clearTimeout(overallTimer);
      result.ok = error === null;
      result.error = error;
      resolve();
    };
  });

  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  child.once('exit', (code, signal) => {
    exited = true;
    resolveExit();
    if (!finished) {
      finish(`MCP 服务在发现完成前退出：退出码 ${code ?? '无'}，信号 ${signal ?? '无'}。`);
    }
  });

  child.once('error', (error) => {
    if (child.pid === undefined) {
      spawnFailed = true;
      result.pid = null;
      exited = true;
      resolveExit();
    }
    finish(`启动或运行 MCP 服务失败：${errorText(error)}`);
  });

  child.stderr.on('data', (chunk) => {
    if (stderr.length < 4096) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderr = Buffer.concat([stderr, bytes.subarray(0, 4096 - stderr.length)]);
    }
  });

  child.stderr.on('error', () => {});
  child.stdout.on('error', (error) => {
    finish(`读取 MCP 标准输出失败：${errorText(error)}`);
  });
  child.stdin.on('error', (error) => {
    if (!finished) {
      finish(`写入 MCP 请求失败：${errorText(error)}`);
    }
  });

  function send(message) {
    if (finished) {
      return;
    }
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) {
          finish(`写入 MCP 请求失败：${errorText(error)}`);
        }
      });
    } catch (error) {
      finish(`写入 MCP 请求失败：${errorText(error)}`);
    }
  }

  function request(id, method, params = {}) {
    expectedId = id;
    send({ jsonrpc: '2.0', id, method, params });
  }
  function nextToolCheck() {
    if (toolCheckIndex >= toolChecks.length) { finish(); return; }
    const check = toolChecks[toolCheckIndex];
    if (!result.tools.includes(check.name)) {
      result.toolCalls.push({name:check.name,method:null,protocol:'mcp-jsonrpc',ok:false,attempted:false,error:'工具未在 tools/list 中出现，未执行调用。'});
      toolCheckIndex += 1; nextToolCheck(); return;
    }
    request(10 + toolCheckIndex,'tools/call',{name:check.name,arguments:check.arguments});
  }

  function names(value) {
    return Array.isArray(value)
      ? value.filter((item) => typeof item?.name === 'string').map((item) => item.name)
      : [];
  }

  function receive(message) {
    if (finished || !message || message.id === undefined || message.id !== expectedId) {
      return;
    }

    if (Object.hasOwn(message, 'method')) {
      return;
    }

    if (expectedId === 1) {
      if (message.error || !message.result || typeof message.result !== 'object') {
        finish(`MCP 初始化失败：${message.error?.message ?? '服务未返回有效初始化结果'}。`);
        return;
      }
      const info = message.result.serverInfo;
      result.serverInfo = info && typeof info.name === 'string'
        ? {
            name: info.name,
            version: typeof info.version === 'string' ? info.version : '',
          }
        : null;
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      request(2, 'tools/list');
    } else if (expectedId === 2) {
      if (message.error) {
        finish(`读取 MCP 工具列表失败：${message.error.message ?? '服务返回错误'}。`);
        return;
      }
      if (!Array.isArray(message.result?.tools)) {
        finish('读取 MCP 工具列表失败：服务未返回有效工具数组。');
        return;
      }
      const pageTools=names(message.result.tools);
      if(pageTools.length!==message.result.tools.length||pageTools.some(name=>!name)||new Set([...result.tools,...pageTools]).size!==result.tools.length+pageTools.length){finish('读取 MCP 工具列表失败：工具名称缺失或重复。');return;}
      result.tools.push(...pageTools);
      const cursor=message.result.nextCursor;
      if(cursor!==undefined&&cursor!==null&&cursor!==''){
        if(typeof cursor!=='string'||toolCursors.has(cursor)||toolCursors.size>=16||result.tools.length>4096){finish('读取 MCP 工具列表失败：分页无效或超出限制。');return;}
        toolCursors.add(cursor);request(2,'tools/list',{cursor});return;
      }
      result.toolsListed = true;
      request(3, 'resources/list');
    } else if (expectedId === 3) {
      result.resources = message.error ? [] : names(message.result?.resources);
      request(4, 'prompts/list');
    } else if (expectedId === 4) {
      result.prompts = message.error ? [] : names(message.result?.prompts);
      nextToolCheck();
    } else if (expectedId >= 10) {
      const check = toolChecks[toolCheckIndex], response = message.result;
      const valid = response && typeof response === 'object' && (Array.isArray(response.content) || (response.structuredContent && typeof response.structuredContent === 'object'));
      const ok = !message.error && valid && response.isError !== true;
      result.toolCalls.push({ name:check.name,method:'tools/call',protocol:'mcp-jsonrpc',attempted:true,ok:Boolean(ok),isError:response?.isError===true,
        argumentsDigest:sha256(JSON.stringify(check.arguments)),resultDigest:valid?sha256(JSON.stringify(response)):null,
        ...(ok?{}:{error:String(message.error?.message || (response?.isError ? '工具返回 isError=true' : '工具未返回有效结果')).slice(0,1000)}) });
      toolCheckIndex += 1; nextToolCheck();
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (finished) {
      return;
    }

    buffer += chunk;
    if (Buffer.byteLength(buffer, 'utf8') > 8 * 1024 * 1024) {
      finish('MCP 标准输出超过允许的缓冲区大小。');
      return;
    }

    let newline;
    while (!finished && (newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) {
        continue;
      }

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        finish('MCP 标准输出包含无效的 JSON 消息。');
        return;
      }
      receive(message);
    }
  });

  overallTimer = setTimeout(() => {
    finish(`MCP 探测超时：超过 ${timeoutMs} 毫秒。`);
  }, timeoutMs);

  request(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'thecode-plugin-probe', version: '1.0.0' },
  });

  await completion;
  clearTimeout(overallTimer);

  try {
    child.stdin.end();
  } catch {
    // 管道可能已随子进程退出而关闭。
  }

  if (!spawnFailed && !exited) {
    await waitForExit(exitPromise, 150);

    if (!exited && result.pid) {
      if (process.platform === 'win32') {
        await killProcessTreeNative(result.pid).catch(() => {});
      } else {
        const currentStartTime = processStartTime(result.pid);
        if (savedStartTime === null || currentStartTime === savedStartTime) {
          await killProcessTreeNative(result.pid).catch(() => {});
        }
      }
      await waitForExit(exitPromise, 2000);
    }
  }

  result.killed = spawnFailed || exited || (result.pid !== null && !isProcessAlive(result.pid));
  if (!result.killed) {
    result.ok = false;
    result.error = [
      result.error,
      '未能确认 MCP 子进程已退出；进程身份无法核验或等待退出超时。',
    ].filter(Boolean).join('\n');
    child.stdout.destroy();
    child.stderr.destroy();
    child.stdin.destroy();
    child.unref();
  }

  if (!result.ok && stderr.length > 0) {
    const summary = stderr.toString('utf8').trim();
    if (summary) {
      result.error = `${result.error}\n标准错误摘要：${summary}`;
    }
  }

  return result;
}

function localSource(sourcePath, source) {
  return source ?? {
    kind: 'local',
    locator: sourcePath,
    ref: null,
    integrity: null,
  };
}

export async function inspectLocalPackage({ sourcePath, source }) {
  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'thecode-plugin-inspect-'));
  try {
    const packages = new SkillPackages(temporaryRoot);
    await packages.init();
    const scannedSource = await packages.source(sourcePath);
    const manifest = finalizeManifest(translateFromDescribe(
      scannedSource.metadata,
      scannedSource.scanned,
      localSource(sourcePath, source),
    ));
    const diagnosis = await diagnosePackage({ files: scannedSource.scanned.files, manifest });
    return { manifest, diagnosis };
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
}

function relatedPaths(left, right) {
  function contains(parent, child) {
    const relative = path.relative(parent, child);
    return relative === ''
      || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }

  return contains(left, right) || contains(right, left);
}

async function makeSandbox(sandboxBase, protectedPaths) {
  const base = path.resolve(sandboxBase);
  for (const protectedPath of protectedPaths) {
    const target = path.resolve(protectedPath);
    const relative = path.relative(target, base);
    if (
      relative === ''
      || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    ) {
      throw new Error(`沙箱基础目录位于受保护路径内：${target}`);
    }
  }

  await fs.mkdir(base, { recursive: true });
  const sandbox = await fs.mkdtemp(path.join(base, 'probe-'));
  try {
    for (const protectedPath of protectedPaths) {
      if (relatedPaths(sandbox, path.resolve(protectedPath))) {
        throw new Error(`沙箱与受保护路径存在父子关系：${protectedPath}`);
      }
    }
    return sandbox;
  } catch (error) {
    await fs.rm(sandbox, { recursive: true, force: true });
    throw error;
  }
}

function capabilities(manifest) {
  return {
    skills: manifest.declaredCapabilities?.skills ?? [],
    servers: manifest.declaredCapabilities?.mcpServers ?? [],
  };
}

function declaredCapabilities(manifest) {
  const { skills, servers } = capabilities(manifest);
  const declared = skills.map((skill) => ({ type: 'skill', name: skill.name }));
  for (const server of servers) {
    declared.push({ type: 'mcp-server', name: server.name });
    for (const tool of server.declaredTools ?? []) {
      declared.push({ type: 'mcp-tool', name: `${server.name}/${tool}` });
    }
  }
  return declared;
}

function diff(verdict, type, capability, detail) {
  return {
    verdict,
    type,
    capability,
    ...(detail === undefined ? {} : { detail }),
  };
}

function addProbeResult(state, server, probe) {
  state.probes.push(probe);
  state.mcpDetails.push({
    server: server.name,
    transport: 'stdio',
    probed: true,
    serverInfo: probe.serverInfo,
    tools: probe.tools,
    toolsListed: probe.toolsListed,
    toolCalls: probe.toolCalls.map(call=>({...call,server:server.name})),
    resources: probe.resources,
    prompts: probe.prompts,
    networkEnforced: probe.networkEnforced,
    isolationLevel: probe.isolationLevel ?? (probe.networkEnforced ? 'sandboxed' : 'trusted-process'),
    sandboxAvailable: probe.sandboxAvailable ?? Boolean(probe.networkEnforced),
    notice: probe.notice ?? (probe.networkEnforced ? null : TRUSTED_PROCESS_NOTICE),
    error: probe.error,
  });

  for (const tool of probe.tools) {
    state.observed.push({ type: 'mcp-tool', name: `${server.name}/${tool}` });
  }

  if (!probe.ok) {
    state.diffs.push(diff('declared-only', 'mcp-server', server.name, probe.error));
    return;
  }

  state.observed.push({ type: 'mcp-server', name: server.name });

  if (
    server.expectedIdentity
    && probe.serverInfo?.name
    && server.expectedIdentity !== probe.serverInfo.name
  ) {
    state.diffs.push(diff(
      'identity-mismatch',
      'mcp-server',
      server.name,
      `预期服务身份为 ${server.expectedIdentity}，实际注册身份为 ${probe.serverInfo.name}。`,
    ));
  }

  const tools = server.declaredTools ?? [];
  if (tools.length === 0) {
    state.diffs.push(diff('match', 'mcp-server', server.name));
    return;
  }

  const observedTools = new Set(probe.tools);
  const declaredTools = new Set(tools);
  for (const tool of tools) {
    state.diffs.push(diff(
      observedTools.has(tool) ? 'match' : 'declared-only',
      'mcp-tool',
      `${server.name}/${tool}`,
    ));
  }
  for (const tool of probe.tools) {
    if (!declaredTools.has(tool)) {
      state.diffs.push(diff('observed-only', 'mcp-tool', `${server.name}/${tool}`));
    }
  }
}

function addResolutionFailure(state, server, error) {
  const message = `解析 MCP 服务失败：${errorText(error)}`;
  state.mcpDetails.push({
    server: server.name,
    transport: server.transport,
    probed: false,
    error: message,
  });
  state.diffs.push(diff('declared-only', 'mcp-server', server.name, message));
}

async function probeSkills(packages, sourcePath, scannedSource, manifest, state) {
  const { skills } = capabilities(manifest);
  if (skills.length === 0) {
    return;
  }

  await packages.import({
    sourcePath,
    digest: scannedSource.scanned.digest,
    revision: packages.view().revision,
  });
  await packages.setEnabled({
    id: manifest.id,
    enabled: true,
    revision: packages.view().revision,
  });
  const skillsRoot = await packages.prepareEngineSkills();
  const entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  entries.sort((left, right) => compareNames(left.name, right.name));

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    let name = null;
    try {
      const skillPath = path.join(skillsRoot, entry.name, 'SKILL.md');
      const stat = await fs.lstat(skillPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error('技能入口不是普通文件。');
      }
      const metadata = await readSkillMetadata(await fs.readFile(skillPath), skillPath);
      name = typeof metadata?.name === 'string' ? metadata.name : null;
    } catch {
      name = null;
    }
    state.observedSkills.push({ name, dirName: entry.name });
    if (name !== null) {
      state.observed.push({ type: 'skill', name });
    }
  }

  for (const skill of skills) {
    const found = state.observedSkills.some((observed) => observed.name === skill.name);
    const validDirectory = skill.dirName === '' || skill.dirName === skill.name;
    state.diffs.push(diff(
      found && validDirectory ? 'match' : 'declared-only',
      'skill',
      skill.name,
      found && validDirectory
        ? undefined
        : [
            ...(!found ? ['技能未物化或 SKILL.md 解析失败。'] : []),
            ...(!validDirectory ? ['声明目录名与技能名不一致。'] : []),
          ].join(''),
    ));
  }

  const declaredPaths = new Set(skills.map((skill) => normalizedPackagePath(skill.path)));
  for (const file of [...scannedSource.scanned.files.keys()].sort(compareNames)) {
    const normalized = normalizedPackagePath(file);
    if (
      (normalized === 'SKILL.md' || normalized.endsWith('/SKILL.md'))
      && !declaredPaths.has(normalized)
    ) {
      state.diffs.push(diff('observed-only', 'skill', file));
    }
  }
}

async function resolveLocalServer(server, scannedSource, sandbox) {
  const declaration = parseNpxDeclaration(server);
  if (declaration) {
    if (declaration.version == null) {
      throw new Error('npx 式声明未钉版本，拒绝试装。');
    }
    const packageRoot = path.join(sandbox, 'npm', sanitize(server.name));
    const installed = await installNpmInto(
      packageRoot,
      { name: declaration.name, version: declaration.version },
    );
    const entry = await resolveNpmBin(installed.pkgJson, installed.packageDir);
    server.install = {
      kind: 'npm',
      name: declaration.name,
      version: declaration.version,
    };
    return {
      command: process.execPath,
      args: [entry, ...(declaration.restArgs ?? [])],
      packageRoot,
    };
  }

  const commandName = path.win32.basename(path.basename(server.command ?? ''))
    .replace(/\.(?:exe|cmd|bat)$/i, '')
    .toLowerCase();
  const args = server.args ?? [];
  if (commandName === 'node') {
    const { entryPath, restArgs } = await resolveContainedScriptEntry(scannedSource.root, commandName, args);
    return {
      command: process.execPath,
      args: [entryPath, ...restArgs],
      packageRoot: scannedSource.root,
    };
  }
  if (commandName === 'python' || commandName === 'python3') {
    const { entryPath, restArgs } = await resolveContainedScriptEntry(scannedSource.root, commandName, args);
    return {
      command: server.command,
      args: [entryPath, ...restArgs],
      packageRoot: scannedSource.root,
    };
  }

  return { command: server.command, args, packageRoot: scannedSource.root };
}

async function runPipeline({ sandboxBase, watchPaths, sourcePath, execute }) {
  const watchBefore = await digestPaths(watchPaths);
  const protectedPaths = sourcePath === undefined ? watchPaths : [...watchPaths, sourcePath];
  const sandbox = await makeSandbox(sandboxBase, protectedPaths);
  const state = {
    probes: [],
    diffs: [],
    mcpDetails: [],
    observedSkills: [],
    observed: [],
  };

  let outcome;
  let watchAfter;
  let sandboxRemoved = false;
  try {
    outcome = await execute(sandbox, state);
  } finally {
    try {
      watchAfter = await digestPaths(watchPaths);
    } finally {
      try {
        await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
      } finally {
        try {
          await fs.lstat(sandbox);
        } catch (error) {
          if (isMissing(error)) {
            sandboxRemoved = true;
          } else {
            throw error;
          }
        }
      }
    }
  }

  const { manifest, diagnosis, probed } = outcome;
  const evidenceOptions = {
    diffs: state.diffs,
    mcpDetails: state.mcpDetails,
    diagnosisFailed: diagnosis.verdict === 'fail',
    probed,
  };
  // 逐项能力证据：远程 HTTP 等未探测的能力不会因为包级 probed=true 被标成实测。
  const capabilities = capabilityEvidence(manifest, evidenceOptions);
  const marks = endpointMarks(manifest, { ...evidenceOptions, capabilities });
  const allKilled = state.probes.every((probe) => probe.killed !== false);
  const allProbedEnforced = state.mcpDetails.some((detail) => detail.probed === true)
    && state.mcpDetails
      .filter((detail) => detail.probed === true)
      .every((detail) => detail.networkEnforced === true);
  const detectedSandbox = outcome.sandboxInfo ?? detectPluginSandbox();
  const reportIsolationLevel = allProbedEnforced
    ? 'sandboxed'
    : (detectedSandbox.sandboxAvailable && !state.mcpDetails.some((detail) => detail.probed === true && detail.networkEnforced !== true)
      ? 'sandboxed'
      : 'trusted-process');
  const report = {
    id: `pr-${randomBytes(8).toString('hex')}`,
    at: new Date().toISOString(),
    manifestDigest: manifest.digest,
    diagnosis,
    staticRisk: outcome.staticRisk ?? null,
    probed,
    declared: declaredCapabilities(manifest),
    observed: state.observed,
    diffs: state.diffs,
    mcpDetails: state.mcpDetails,
    observedSkills: state.observedSkills,
    packageEntry: outcome.packageEntry,
    // 至少有一条实际探测明细，且所有实际探测均已禁网，才视为报告已禁网。
    networkEnforced: allProbedEnforced,
    isolationLevel: reportIsolationLevel,
    sandboxAvailable: Boolean(detectedSandbox.sandboxAvailable),
    sandboxMechanism: detectedSandbox.mechanism ?? null,
    notice: reportIsolationLevel === 'sandboxed' ? null : TRUSTED_PROCESS_NOTICE,
    capabilities,
    evidenceVersion: 2,
    endpointMarks: marks,
    residueCheck: watchBefore === watchAfter && sandboxRemoved && allKilled ? 'clean' : 'dirty',
    sandboxRemoved,
  };

  return { manifest, report, sourceRoot: outcome.sourceRoot };
}

export async function runPluginPipeline({
  sourcePath,
  source,
  sandboxBase,
  watchPaths = [],
  timeoutMs = 15000,
  toolChecksByServer = {},
  userConfirmed = false,
  allowTrustedProcess = false,
  isolationMode = undefined,
  allowedEnvByServer = {},
  sandboxInfo = null,
}) {
  return runPipeline({
    sandboxBase,
    watchPaths,
    sourcePath,
    execute: async (sandbox, state) => {
      const detected = sandboxInfo ?? detectPluginSandbox();
      const packages = new SkillPackages(path.join(sandbox, 'profile'));
      await packages.init();
      const scannedSource = await packages.source(sourcePath);
      const packageOrigin = { sourceRoot: scannedSource.root, packageEntry: scannedSource.entry };
      let manifest = finalizeManifest(translateFromDescribe(
        scannedSource.metadata,
        scannedSource.scanned,
        localSource(sourcePath, source),
      ));
      const diagnosis = await diagnosePackage({
        files: scannedSource.scanned.files,
        manifest,
      });
      const staticRisk = inspectPluginStaticRisk({
        manifest,
        files: scannedSource.scanned.files,
        diagnosis,
      });

      if (diagnosis.verdict === 'fail') {
        return { manifest, diagnosis, staticRisk, sandboxInfo: detected, probed: false, ...packageOrigin };
      }

      await probeSkills(packages, sourcePath, scannedSource, manifest, state);
      let manifestChanged = false;
      const allowTrusted = Boolean(userConfirmed || allowTrustedProcess || isolationMode === 'trusted-process');

      for (const server of capabilities(manifest).servers) {
        if (server.transport === 'http') {
          state.mcpDetails.push({
            server: server.name,
            transport: 'http',
            probed: false,
            error: '远程 HTTP 服务本批不做试装探测。',
          });
          continue;
        }

        if (server.transport !== 'stdio') {
          addResolutionFailure(state, server, new Error('不支持该 MCP 传输方式。'));
          continue;
        }

        const serverAllowedEnv = Object.hasOwn(allowedEnvByServer, server.name) ? allowedEnvByServer[server.name] : {};
        const hasMissingEnv = (server.envKeys ?? []).some(k => !Object.hasOwn(serverAllowedEnv, k));
        const hasMissingCred = (server.credentialKeys ?? []).some(k => !Object.hasOwn(serverAllowedEnv, k));
        if(server.unsupportedParameters?.length || hasMissingEnv || hasMissingCred || (!server.command&&!server.install)){
          state.mcpDetails.push({server:server.name,transport:server.transport,probed:false,tools:[],toolCalls:[],networkEnforced:false,error:server.unsupportedParameters?.length?'此声明含尚未适配参数，未启动。':'此服务缺少当前无法提供的配置或启动入口，未启动。'});
          continue;
        }

        if (!detected.sandboxAvailable && !allowTrusted) {
          state.mcpDetails.push({
            server: server.name,
            transport: 'stdio',
            probed: false,
            tools: [],
            toolCalls: [],
            networkEnforced: false,
            isolationLevel: 'trusted-process',
            sandboxAvailable: false,
            notice: TRUSTED_PROCESS_NOTICE,
            requiresUserConfirmation: true,
            error: `${TRUSTED_PROCESS_NOTICE}；需要用户确认后以受信任独立进程运行探测。`,
          });
          state.diffs.push(diff('declared-only', 'mcp-server', server.name, TRUSTED_PROCESS_NOTICE));
          continue;
        }

        let resolved;
        const previousInstall = server.install;
        try {
          resolved = await resolveLocalServer(server, scannedSource, sandbox);
          server.resolved = { command: resolved.command, args: resolved.args };
          manifestChanged = true;
        } catch (error) {
          if (server.install !== previousInstall) {
            manifestChanged = true;
          }
          addResolutionFailure(state, server, error);
          continue;
        }

        const probe = await probeMcpStdio({
          command: resolved.command,
          args: resolved.args,
          cwd: sandbox,
          packageRoot: resolved.packageRoot,
          timeoutMs,
          networkDeny: true,
          isolationMode: allowTrusted ? (isolationMode ?? 'auto') : 'sandboxed',
          userConfirmed: allowTrusted,
          allowTrustedProcess: allowTrusted,
          allowedEnv: serverAllowedEnv,
          sandboxInfo: detected,
          toolChecks: Object.hasOwn(toolChecksByServer,server.name) ? toolChecksByServer[server.name] : [],
        });
        addProbeResult(state, server, probe);
      }

      if (manifestChanged) {
        manifest = finalizeManifest(manifest);
      }
      return { manifest, diagnosis, staticRisk, sandboxInfo: detected, probed: true, ...packageOrigin };
    },
  });
}

export async function runNpmMcpPipeline({
  name,
  version,
  sandboxBase,
  watchPaths = [],
  timeoutMs = 15000,
  userConfirmed = false,
  allowTrustedProcess = false,
  isolationMode = undefined,
  allowedEnv = {},
  sandboxInfo = null,
}) {
  const detected = sandboxInfo ?? detectPluginSandbox();
  const allowTrusted = Boolean(userConfirmed || allowTrustedProcess || isolationMode === 'trusted-process');
  return runPipeline({
    sandboxBase,
    watchPaths,
    execute: async (sandbox, state) => {
      const { packageDir, pkgJson } = await installNpmInto(
        path.join(sandbox, 'install'),
        { name, version },
      );
      const scanned = await scanPackageTree(packageDir);
      let manifest = finalizeManifest(translateNpmPackage(pkgJson, {
        kind: 'npm',
        locator: name,
        ref: version,
        integrity: null,
      }));
      const diagnosis = await diagnosePackage({ files: scanned.files, manifest });
      const staticRisk = inspectPluginStaticRisk({
        manifest,
        files: scanned.files,
        packageJson: pkgJson,
        diagnosis,
      });

      if (diagnosis.verdict === 'fail') {
        return { manifest, diagnosis, staticRisk, sandboxInfo: detected, probed: false };
      }

      let manifestChanged = false;
      for (const server of capabilities(manifest).servers) {
        if (server.transport === 'http') {
          state.mcpDetails.push({
            server: server.name,
            transport: 'http',
            probed: false,
            error: '远程 HTTP 服务本批不做试装探测。',
          });
          continue;
        }

        if (server.transport !== 'stdio') {
          addResolutionFailure(state, server, new Error('不支持该 MCP 传输方式。'));
          continue;
        }

        if (!detected.sandboxAvailable && !allowTrusted) {
          state.mcpDetails.push({
            server: server.name,
            transport: 'stdio',
            probed: false,
            tools: [],
            toolCalls: [],
            networkEnforced: false,
            isolationLevel: 'trusted-process',
            sandboxAvailable: false,
            notice: TRUSTED_PROCESS_NOTICE,
            requiresUserConfirmation: true,
            error: `${TRUSTED_PROCESS_NOTICE}；需要用户确认后以受信任独立进程运行探测。`,
          });
          state.diffs.push(diff('declared-only', 'mcp-server', server.name, TRUSTED_PROCESS_NOTICE));
          continue;
        }

        let resolved;
        try {
          const entry = await resolveNpmBin(pkgJson, packageDir);
          resolved = { command: process.execPath, args: [entry] };
          server.resolved = resolved;
          manifestChanged = true;
        } catch (error) {
          addResolutionFailure(state, server, error);
          continue;
        }

        const probe = await probeMcpStdio({
          command: resolved.command,
          args: resolved.args,
          cwd: sandbox,
          packageRoot: path.join(sandbox, 'install'),
          timeoutMs,
          networkDeny: true,
          isolationMode: allowTrusted ? (isolationMode ?? 'auto') : 'sandboxed',
          userConfirmed: allowTrusted,
          allowTrustedProcess: allowTrusted,
          allowedEnv,
          sandboxInfo: detected,
        });
        addProbeResult(state, server, probe);
      }

      if (manifestChanged) {
        manifest = finalizeManifest(manifest);
      }
      return { manifest, diagnosis, staticRisk, sandboxInfo: detected, probed: true };
    },
  });
}

export async function prepareRemotePipeline(
  entry,
  {
    sandboxBase,
    watchPaths = [],
    timeoutMs = 15000,
    npmPipeline = runNpmMcpPipeline,
    userConfirmed = false,
    allowTrustedProcess = false,
    isolationMode = undefined,
    sandboxInfo = null,
  } = {},
) {
  switch (entry?.kind) {
    case 'github': {
      const sha = entry.ref ?? await resolveGithubHead(entry.locator);
      const { bytes, sha256 } = await fetchGithubArchive(entry.locator, sha);

      await fs.mkdir(sandboxBase, { recursive: true });
      const staging = await fs.mkdtemp(
        path.join(sandboxBase, 'fetch-'),
      );
      const cleanup = async () => {
        await fs.rm(staging, { recursive: true, force: true });
      };

      try {
        await extractTarball(bytes, staging);

        const sourcePath = entry.subpath
          ? path.join(staging, entry.subpath)
          : staging;
        const result = await runPluginPipeline({
          sourcePath,
          source: {
            kind: 'github',
            locator: entry.locator,
            ref: sha,
            integrity: sha256,
          },
          sandboxBase,
          watchPaths,
          timeoutMs,
          userConfirmed,
          allowTrustedProcess,
          isolationMode,
          sandboxInfo,
        });

        return { ...result, sourceDir: result.sourceRoot, cleanup };
      } catch (error) {
        try {
          await cleanup();
        } finally {
          throw error;
        }
      }
    }

    case 'npm': {
      const version = entry.ref ?? await resolveNpmVersion(entry.locator);
      const result = await runNpmMcpPipeline({
        name: entry.locator,
        version,
        sandboxBase,
        watchPaths,
        timeoutMs,
        userConfirmed,
        allowTrustedProcess,
        isolationMode,
        sandboxInfo,
      });

      return { ...result, sourceDir: null, cleanup: async () => {} };
    }

    case 'mcp-registry': {
      if (!entry.serverJson) {
        throw new Error('Registry 条目缺少 server.json。');
      }

      const manifest0 = translateServerJson(entry.serverJson, {
        kind: 'mcp-registry',
        locator: entry.name ?? entry.sourceId,
        ref: null,
        integrity: null,
      });
      const result=await runPipeline({sandboxBase,watchPaths,execute:async(sandbox,state)=>{
        let manifest=manifest0,probed=false;
        const diagnosis=diagnosePackage({files:new Map(),manifest});
        for(const server of manifest.declaredCapabilities.mcpServers){
          if(server.transport==='http'){state.mcpDetails.push({server:server.name,transport:'http',probed:false,tools:[],toolCalls:[],networkEnforced:false,error:'远程 HTTP 服务只登记声明，不自动连接或调用。'});continue;}
          if(server.unsupportedParameters?.length||server.envKeys?.length||server.credentialKeys?.length){state.mcpDetails.push({server:server.name,transport:server.transport,probed:false,tools:[],toolCalls:[],networkEnforced:false,error:'此组件含缺失配置或尚未适配参数，未下载或启动。'});continue;}
          if(server.install?.kind!=='npm')continue;
          try{
            const version=server.install.version??await resolveNpmVersion(server.install.name);
            server.install.version=version;
            const child=await npmPipeline({name:server.install.name,version,sandboxBase:sandbox,watchPaths:[],timeoutMs,userConfirmed,allowTrustedProcess,isolationMode,sandboxInfo});
            const previousName=child.manifest.declaredCapabilities.mcpServers[0]?.name;
            const rename=name=>name===previousName?server.name:typeof name==='string'&&name.startsWith(previousName+'/')?server.name+name.slice(previousName.length):name;
            for(const detail of child.report.mcpDetails??[])state.mcpDetails.push({...detail,server:server.name,toolCalls:(detail.toolCalls??[]).map(call=>({...call,server:server.name}))});
            for(const diff of child.report.diffs??[])state.diffs.push({...diff,capability:rename(diff.capability)});
            for(const observed of child.report.observed??[])state.observed.push({...observed,name:rename(observed.name)});
            if(child.report.diagnosis?.verdict==='fail'&&!(child.report.mcpDetails?.length))addResolutionFailure(state,server,new Error('此组件的入场诊断未通过，未启动。'));
            if(child.report.diagnosis?.highRisk)diagnosis.highRisk=true;
            state.probes.push({killed:child.report.residueCheck==='clean'});
            probed ||= child.report.probed===true;
          }catch(error){addResolutionFailure(state,server,error);}
        }
        manifest=finalizeManifest(manifest);
        return {manifest,diagnosis,probed};
      }});
      return { ...result, sourceDir: null, cleanup: async () => {} };
    }

    default:
      throw new Error('不支持的市场条目类型。');
  }
}
