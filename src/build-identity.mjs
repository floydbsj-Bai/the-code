import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// 构建身份（F-07）：每个发行包在 resources/app/build-info.json 里带上
// 版本号、构建号、渠道与源码提交，宿主读出后放进界面状态，让 v7/v14/
// v15/v18 这样的不同构建在产品内可以区分。开发模式（源码直接运行、
// 没有 build-info.json）回退为“开发版 + 当前源码提交”，绝不冒充某个
// 已发布的构建。本模块只读本地文件，不联网、不执行外部程序。

export const BUILD_INFO_FILE = 'build-info.json';
export const BUILD_CHANNELS = Object.freeze({ stable: '正式版', candidate: '候选版', development: '开发版' });
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SAFE_TEXT = /^[0-9A-Za-z._+-]{1,64}$/;

const text = (value, pattern = SAFE_TEXT) => typeof value === 'string' && pattern.test(value) ? value : null;
const shortCommit = commit => commit ? commit.slice(0, 7) : null;

// 统一对外的形状；字段缺失或不合法时一律为 null，界面据此显示“未知”。
export function normalizeBuildIdentity(raw, { fallbackVersion = '0.0.0', source = 'package' } = {}) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const version = text(value.version, SEMVER) ?? text(fallbackVersion, SEMVER) ?? '0.0.0';
  const channel = Object.hasOwn(BUILD_CHANNELS, value.channel) ? value.channel : source === 'development' ? 'development' : 'stable';
  const commit = text(value.git?.commit, COMMIT);
  const builtAt = typeof value.builtAt === 'string' && !Number.isNaN(Date.parse(value.builtAt)) ? new Date(value.builtAt).toISOString() : null;
  const identity = {
    schema: 1,
    product: 'The Code',
    version,
    channel,
    channelLabel: BUILD_CHANNELS[channel],
    buildId: text(value.buildId),
    tag: text(value.tag),
    builtAt,
    git: {
      commit,
      shortCommit: shortCommit(commit),
      branch: text(value.git?.branch, /^[0-9A-Za-z._/-]{1,128}$/),
      dirty: typeof value.git?.dirty === 'boolean' ? value.git.dirty : null,
    },
    source: source === 'development' ? 'development' : 'package',
  };
  identity.display = describeBuild(identity);
  return Object.freeze({ ...identity, git: Object.freeze(identity.git) });
}

// 一行可读的身份，例如“0.2.0 候选版 · claude-c1.20261110-1834 · 源码 1a2b3c4”。
export function describeBuild(identity) {
  const parts = [`${identity.version} ${identity.channelLabel}`];
  if (identity.buildId) parts.push(identity.buildId);
  else if (identity.source === 'development') parts.push('源码直接运行');
  if (identity.git?.shortCommit) parts.push(`源码 ${identity.git.shortCommit}${identity.git.dirty ? '（含未提交修改）' : ''}`);
  return parts.join(' · ');
}

// 只读 .git 目录中的 HEAD / 引用文件，不调用 git 程序。
export function readGitHead(root) {
  try {
    let gitDir = path.join(root, '.git');
    const info = statSync(gitDir);
    if (info.isFile()) {
      const pointer = readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)\s*$/m);
      if (!pointer) return null;
      gitDir = path.resolve(root, pointer[1].trim());
    }
    const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (COMMIT.test(head)) return { commit: head, branch: null };
    const ref = head.match(/^ref:\s*(refs\/[0-9A-Za-z._/-]+)$/)?.[1];
    if (!ref || ref.split('/').includes('..')) return null;
    const branch = ref.replace(/^refs\/heads\//, '');
    try {
      const commit = readFileSync(path.join(gitDir, ...ref.split('/')), 'utf8').trim();
      if (COMMIT.test(commit)) return { commit, branch };
    } catch { /* 引用可能只在 packed-refs 中。 */ }
    const packed = readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
    for (const line of packed.split(/\r?\n/)) {
      const [commit, name] = line.split(' ');
      if (name === ref && COMMIT.test(commit)) return { commit, branch };
    }
  } catch { /* 归档重建的源码目录没有 .git，这是正常情况。 */ }
  return null;
}

export function readBuildIdentity({ clientRoot, fallbackVersion = '0.0.0' } = {}) {
  try {
    const raw = JSON.parse(readFileSync(path.join(clientRoot, BUILD_INFO_FILE), 'utf8'));
    if (raw?.schema === 1) return normalizeBuildIdentity(raw, { fallbackVersion, source: 'package' });
  } catch { /* 没有构建信息即开发模式。 */ }
  const git = readGitHead(clientRoot);
  return normalizeBuildIdentity({ version: fallbackVersion, channel: 'development', git }, { fallbackVersion, source: 'development' });
}
