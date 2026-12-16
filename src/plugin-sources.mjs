import { execFile } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, timingSafeEqual } from 'node:crypto';

export const PLUGIN_SOURCES = Object.freeze([
  Object.freeze({
    sourceId: 'github-anthropics-skills',
    kind: 'github',
    displayName: 'Anthropic 官方技能示例库',
    locator: 'anthropics/skills',
    subpath: 'skills/skill-creator',
    license: 'Apache-2.0',
    trust: 'official',
    // 2026-11-01 实施时钉版：当时 HEAD 提交。
    ref: 'ca45fc496a3436251f191354091d557da31c15b5',
  }),
  Object.freeze({
    sourceId: 'npm-server-everything',
    kind: 'npm',
    displayName: 'MCP 官方参考服务 everything',
    locator: '@modelcontextprotocol/server-everything',
    license: 'MIT',
    trust: 'official',
    // 2026-11-01 实施时钉版：当时最新稳定版。
    ref: '2.1.0',
  }),
]);

const GITHUB_SHA = /^[0-9a-f]{40}$/;
const NPM_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function assertOwnerRepo(ownerRepo) {
  if (
    typeof ownerRepo !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(ownerRepo)
    || ownerRepo.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Error('GitHub 仓库必须使用合法的 owner/repo 格式。');
  }
}

function assertPackageName(name) {
  if (typeof name !== 'string' || !NPM_NAME.test(name) || name.length > 214) {
    throw new Error('npm 包名不合法。');
  }
}

function assertLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('条目数量必须是正整数。');
  }
}

function httpsUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch (cause) {
    throw new Error('网络地址不合法。', { cause });
  }

  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('只允许使用不含用户名和密码的 HTTPS 地址。');
  }

  return url;
}

function baseEndpoint(base, suffix) {
  const url = httpsUrl(base);

  if (url.search || url.hash) {
    throw new Error('服务基础地址不能包含查询参数或片段。');
  }

  url.pathname = `${url.pathname.replace(/\/+$/, '')}${suffix}`;
  return url.href;
}

async function request(url, { fetchImpl = globalThis.fetch, headers } = {}) {
  let current = httpsUrl(url);

  if (typeof fetchImpl !== 'function') {
    throw new Error('网络请求失败（状态码：0）：未提供可用的 fetch。');
  }

  for (let redirects = 0; redirects <= 5; redirects += 1) {
    let response;

    try {
      response = await fetchImpl(current.href, {
        method: 'GET',
        headers,
        redirect: 'manual',
      });
    } catch (cause) {
      throw new Error('网络请求失败（状态码：0）。', { cause });
    }

    const status = Number.isInteger(response?.status) ? response.status : 0;

    if (REDIRECT_STATUSES.has(status)) {
      if (redirects === 5) {
        throw new Error(`网络请求失败（状态码：${status}）：重定向次数过多。`);
      }

      const location = response.headers?.get('location');

      if (!location) {
        throw new Error(`网络请求失败（状态码：${status}）：缺少重定向地址。`);
      }

      try {
        current = httpsUrl(new URL(location, current).href);
      } catch (cause) {
        throw new Error(`网络请求失败（状态码：${status}）：重定向地址必须使用 HTTPS。`, {
          cause,
        });
      } finally {
        await response.body?.cancel?.().catch(() => {});
      }

      continue;
    }

    if (status < 200 || status >= 300) {
      await response?.body?.cancel?.().catch(() => {});
      throw new Error(`网络请求失败（状态码：${status}）。`);
    }

    return response;
  }

  throw new Error('网络请求失败（状态码：0）。');
}

async function requestJson(url, options) {
  const response = await request(url, options);

  try {
    return await response.json();
  } catch (cause) {
    throw new Error(`响应 JSON 读取失败（状态码：${response.status}）。`, { cause });
  }
}

async function requestBytes(url, options) {
  const response = await request(url, options);

  try {
    return Buffer.from(await response.arrayBuffer());
  } catch (cause) {
    throw new Error(`响应内容读取失败（状态码：${response.status}）。`, { cause });
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function runExecFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        reject(error);
        return;
      }

      resolve({ stdout, stderr });
    });
  });
}

// 解压不依赖 PATH 顺序：Windows 上优先用系统自带的 bsdtar（%SystemRoot%\System32\tar.exe）；
// 同时始终以“工作目录 + 相对文件名”传入压缩包，避免 GNU tar 把 C:\… 当成远程主机。
export function tarExecutable({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== 'win32') return 'tar';
  const candidate = path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'tar.exe');
  return exists(candidate) ? candidate : 'tar';
}

export function tarInvocation(archivePath, args, options = {}) {
  const archive = path.resolve(archivePath);
  return {
    file: tarExecutable(),
    args: [args[0], path.basename(archive), ...args.slice(1)],
    options: { windowsHide: true, ...options, cwd: path.dirname(archive) },
  };
}

function runTar(archivePath, args, options = {}) {
  const { file, args: tarArgs, options: tarOptions } = tarInvocation(archivePath, args, options);
  return runExecFile(file, tarArgs, tarOptions);
}

function stderrSummary(error) {
  const text = error?.stderr == null ? '' : String(error.stderr).trim();
  return text.slice(0, 500);
}

export function assertPinnedRef(ref, kind) {
  if (kind === 'github') {
    if (typeof ref !== 'string' || !GITHUB_SHA.test(ref)) {
      throw new Error('GitHub 来源必须钉到 commit SHA，拒绝浮动引用。');
    }

    return ref;
  }

  if (kind === 'npm') {
    if (typeof ref !== 'string' || !NPM_VERSION.test(ref)) {
      throw new Error('npm 来源必须钉确切版本，拒绝浮动引用。');
    }

    return ref;
  }

  throw new Error('不支持的来源类型。');
}

export async function listRegistryServers({
  fetchImpl = globalThis.fetch,
  baseUrl = 'https://registry.modelcontextprotocol.io',
  limit = 30,
} = {}) {
  assertLimit(limit);

  const payload = await requestJson(baseEndpoint(baseUrl, '/v0/servers'), { fetchImpl });
  const servers = Array.isArray(payload) ? payload : payload?.servers;

  if (!Array.isArray(servers)) {
    throw new Error('MCP 注册表响应格式不正确。');
  }

  return servers.slice(0, limit).map((entry) => {
    const server = entry?.server ?? entry;

    if (!server || typeof server !== 'object' || typeof server.name !== 'string') {
      throw new Error('MCP 注册表条目缺少合法的服务名称。');
    }

    return {
      sourceId: `registry:${server.name}`,
      kind: 'mcp-registry',
      displayName: server.title ?? server.name,
      name: server.name,
      description: server.description ?? '',
      version: server.version ?? '',
      license: '',
      trust: 'official',
      serverJson: server,
    };
  });
}

export async function searchGithubTopic(
  topic,
  { fetchImpl = globalThis.fetch, limit = 20 } = {},
) {
  if (typeof topic !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(topic)) {
    throw new Error('GitHub 主题格式不合法。');
  }

  assertLimit(limit);

  const payload = await requestJson(
    `https://api.github.com/search/repositories?q=topic:${topic}&per_page=${limit}`,
    {
      fetchImpl,
      headers: { Accept: 'application/vnd.github+json' },
    },
  );

  if (!Array.isArray(payload?.items)) {
    throw new Error('GitHub 搜索响应格式不正确。');
  }

  // 发现结果仅用于展示，不会自动获得取包权限。
  return payload.items.slice(0, limit).map((item) => ({
    sourceId: `github:${item.full_name}`,
    kind: 'github',
    displayName: item.full_name,
    locator: item.full_name,
    subpath: '',
    description: item.description ?? '',
    license: item.license?.spdx_id ?? '',
    trust: 'community',
    stars: item.stargazers_count ?? 0,
    ref: null,
  }));
}

export async function pinGithubRef(
  ownerRepo,
  ref,
  { fetchImpl = globalThis.fetch } = {},
) {
  assertOwnerRepo(ownerRepo);

  if (typeof ref === 'string' && /^[0-9a-fA-F]{40}$/.test(ref)) {
    return assertPinnedRef(ref.toLowerCase(), 'github');
  }

  if (
    typeof ref !== 'string'
    || !/^(?:v\d[0-9A-Za-z.+-]*|\d+(?:\.\d+)*)$/.test(ref)
  ) {
    throw new Error('拒绝浮动引用：请使用 commit SHA 或发布标签。');
  }

  const tags = await requestJson(
    `https://api.github.com/repos/${ownerRepo}/tags?per_page=100`,
    {
      fetchImpl,
      headers: { Accept: 'application/vnd.github+json' },
    },
  );

  if (!Array.isArray(tags)) {
    throw new Error('GitHub 标签响应格式不正确。');
  }

  const tag = tags.find((entry) => entry?.name === ref);

  if (!tag) {
    throw new Error('在原仓找不到该标签，无法钉版。');
  }

  const sha = typeof tag.commit?.sha === 'string' ? tag.commit.sha.toLowerCase() : null;
  return assertPinnedRef(sha, 'github');
}

export async function fetchGithubArchive(
  ownerRepo,
  sha,
  { fetchImpl = globalThis.fetch } = {},
) {
  assertPinnedRef(sha, 'github');
  assertOwnerRepo(ownerRepo);

  const bytes = await requestBytes(
    `https://codeload.github.com/${ownerRepo}/tar.gz/${sha}`,
    { fetchImpl },
  );

  return { bytes, sha256: sha256(bytes) };
}

export async function extractTarball(
  bytes,
  destination,
  { stripComponents = 1 } = {},
) {
  if (!Buffer.isBuffer(bytes)) {
    throw new Error('压缩包内容必须是 Buffer。');
  }

  if (!Number.isSafeInteger(stripComponents) || stripComponents < 0) {
    throw new Error('剥离目录层数必须是非负整数。');
  }

  if (typeof destination !== 'string' || destination.length === 0) {
    throw new Error('解压目标目录不合法。');
  }

  const target = path.resolve(destination);
  let temporaryDirectory;

  try {
    await fs.mkdir(target, { recursive: true });
    temporaryDirectory = await fs.mkdtemp(path.join(path.dirname(target), '.thecode-tar-'));
    const tmpFile = path.join(temporaryDirectory, 'archive.tar.gz');

    await fs.writeFile(tmpFile, bytes, { mode: 0o600 });

    await runTar(tmpFile, [
      '-xzf',
      '-C',
      target,
      `--strip-components=${stripComponents}`,
    ]);
  } catch (cause) {
    const summary = stderrSummary(cause);
    throw new Error(`压缩包解压失败。${summary ? ` ${summary}` : ''}`, { cause });
  } finally {
    if (temporaryDirectory) {
      await fs.rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
}

export async function resolveNpmTarball(
  name,
  version,
  {
    fetchImpl = globalThis.fetch,
    registry = 'https://registry.npmjs.org',
  } = {},
) {
  assertPinnedRef(version, 'npm');
  assertPackageName(name);

  const metadata = await requestJson(
    baseEndpoint(registry, `/${encodeURIComponent(name)}`),
    { fetchImpl },
  );

  const entry = metadata?.versions
    && Object.hasOwn(metadata.versions, version)
    ? metadata.versions[version]
    : undefined;

  if (!entry) {
    throw new Error(`npm 上不存在 ${name}@${version}。`);
  }

  const { tarball, integrity } = entry.dist ?? {};

  if (typeof integrity !== 'string' || integrity.trim() === '') {
    throw new Error('npm 条目缺少 integrity，拒绝取包。');
  }

  httpsUrl(tarball);

  return { tarballUrl: tarball, integrity };
}

function verifyIntegrity(bytes, integrity) {
  const strengths = { sha256: 1, sha384: 2, sha512: 3 };
  const entries = integrity.trim().split(/\s+/).map((token) => {
    const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(token);

    return match ? { algorithm: match[1], digest: match[2] } : null;
  }).filter(Boolean);

  if (entries.length === 0) {
    throw new Error('npm 包 integrity 格式或摘要算法不受支持，拒绝使用。');
  }

  const strongest = Math.max(...entries.map((entry) => strengths[entry.algorithm]));
  const valid = entries
    .filter((entry) => strengths[entry.algorithm] === strongest)
    .some(({ algorithm, digest }) => {
      const actual = createHash(algorithm).update(bytes).digest();
      const expected = Buffer.from(digest, 'base64');

      if (
        expected.toString('base64').replace(/=+$/, '') !== digest.replace(/=+$/, '')
        || actual.length !== expected.length
      ) {
        return false;
      }

      return timingSafeEqual(actual, expected);
    });

  if (!valid) {
    throw new Error('npm 包 integrity 校验失败，拒绝使用。');
  }
}

export async function fetchNpmTarball(
  name,
  version,
  { fetchImpl = globalThis.fetch, registry } = {},
) {
  const { tarballUrl, integrity } = await resolveNpmTarball(name, version, {
    fetchImpl,
    registry,
  });

  const bytes = await requestBytes(tarballUrl, { fetchImpl });
  verifyIntegrity(bytes, integrity);

  return { bytes, integrity, sha256: sha256(bytes) };
}

export async function resolvePluginNode({ requireNpm = false } = {}) {
  if (process.release.name === 'node' && !process.versions.electron && !requireNpm) {
    return { node: process.execPath };
  }
  const bundled = fileURLToPath(new URL('../tools/bin/', import.meta.url));
  for (const directory of [bundled, path.dirname(process.execPath), ...(process.env.PATH ?? '').split(path.delimiter)]) {
    if (!path.isAbsolute(directory)) continue;
    const node = path.join(directory, process.platform === 'win32' ? 'node.exe' : 'node');
    const cli = path.join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!await fs.stat(node).then(stat => stat.isFile(), () => false)) continue;
    if (requireNpm && !await fs.stat(cli).then(stat => stat.isFile(), () => false)) continue;
    return { node, cli };
  }
  throw new Error(requireNpm ? '找不到 Node.js 附带的 npm，请检查 PATH。' : '找不到独立的 Node.js 运行时，请检查 PATH。');
}

export async function installNpmInto(
  dir,
  spec,
  { runner = runExecFile } = {},
) {
  if (typeof dir !== 'string' || dir.length === 0) {
    throw new Error('npm 安装目录不合法。');
  }

  if (!spec || typeof spec !== 'object' || typeof runner !== 'function') {
    throw new Error('npm 安装参数不合法。');
  }

  const target = path.resolve(dir);
  let name;
  let dependency;

  if (Object.hasOwn(spec, 'tarballPath')) {
    if (
      typeof spec.tarballPath !== 'string'
      || spec.tarballPath.length === 0
      || Object.hasOwn(spec, 'name')
      || Object.hasOwn(spec, 'version')
    ) {
      throw new Error('本地 npm 压缩包参数不合法。');
    }

    const tarballPath = path.resolve(spec.tarballPath);

    try {
      const stat = await fs.stat(tarballPath);

      if (!stat.isFile()) {
        throw new Error('本地 npm 压缩包必须是普通文件。');
      }

      const { stdout } = await runTar(
        tarballPath,
        ['-xOzf', 'package/package.json'],
        { encoding: 'utf8', maxBuffer: 1024 * 1024 },
      );

      name = JSON.parse(stdout).name;
    } catch (cause) {
      throw new Error('无法读取本地 npm 压缩包的 package.json。', { cause });
    }

    // 显式提供的本地压缩包用于离线安装，不执行网络来源发现。
    assertPackageName(name);
    dependency = `file:${tarballPath}`;
  } else {
    name = spec.name;
    assertPinnedRef(spec.version, 'npm');
    assertPackageName(name);
      dependency = spec.version;
  }

  try {
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(
      path.join(target, 'package.json'),
      `${JSON.stringify({
        name: 'thecode-plugin-sandbox',
        private: true,
        version: '0.0.0',
        dependencies: { [name]: dependency },
      }, null, 2)}\n`,
      'utf8',
    );
  } catch (cause) {
    throw new Error('无法初始化 npm 隔离安装目录。', { cause });
  }

  // --ignore-scripts 是硬性要求，任何情况下不许去掉：禁止运行包自带安装脚本。
  const args = [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--loglevel=error',
  ];

  try {
    let executable = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    if (process.platform === 'win32' && runner === runExecFile) {
      // Execute the npm CLI through Node. A .cmd shim cannot run without a shell.
      const runtime = await resolvePluginNode({ requireNpm: true });
      executable = runtime.node;
      args.unshift(runtime.cli);
    }
    await runner(executable, args, {
      cwd: target,
      encoding: 'utf8',
    });
  } catch (cause) {
    const summary = stderrSummary(cause) || cause.message;
    throw new Error(`npm 安装失败。${summary ? ` ${summary}` : ''}`, { cause });
  }

  const packageDir = path.join(target, 'node_modules', ...name.split('/'));

  try {
    const stat = await fs.stat(packageDir);

    if (!stat.isDirectory()) {
      throw new Error('npm 安装后未找到包目录。');
    }
  } catch (cause) {
    throw new Error('npm 安装后未找到包目录。', { cause });
  }

  let pkgJson;

  try {
    pkgJson = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8'));
  } catch (cause) {
    throw new Error('无法读取 npm 安装后的 package.json。', { cause });
  }

  if (pkgJson.name !== name) {
    throw new Error('npm 安装后的包名与请求不一致。');
  }

  if (!Object.hasOwn(spec, 'tarballPath') && pkgJson.version !== spec.version) {
    throw new Error('npm 安装后的版本与钉定版本不一致。');
  }

  return { packageDir, pkgJson };
}

// 取到的 SHA 会被写进清单作为钉版 ref，取包仍按 SHA 拉取。
export async function resolveGithubHead(ownerRepo, { fetchImpl = globalThis.fetch } = {}) {
  assertOwnerRepo(ownerRepo);

  const commits = await requestJson(
    `https://api.github.com/repos/${ownerRepo}/commits?per_page=1`,
    {
      fetchImpl,
      headers: { Accept: 'application/vnd.github+json' },
    },
  );
  const headSha = Array.isArray(commits) ? commits[0]?.sha : undefined;

  if (typeof headSha !== 'string' || !headSha) {
    throw new Error('无法解析 GitHub 仓库最新提交。');
  }

  const sha = headSha.toLowerCase();
  assertPinnedRef(sha, 'github');
  return sha;
}

// 仅用于把浮动需求落到一个确切版本并记录，之后全程按该版本钉版。
export async function resolveNpmVersion(
  name,
  { fetchImpl = globalThis.fetch, registry = 'https://registry.npmjs.org' } = {},
) {
  assertPackageName(name);

  const metadata = await requestJson(
    baseEndpoint(registry, '/' + encodeURIComponent(name)),
    { fetchImpl },
  );
  const version = metadata?.['dist-tags']?.latest;

  if (!version) {
    throw new Error('无法解析 npm 包的最新版本。');
  }

  assertPinnedRef(version, 'npm');
  return version;
}
