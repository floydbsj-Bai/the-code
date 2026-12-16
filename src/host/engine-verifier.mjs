import fs from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { ENGINE_ID, engineEnvironment } from '../policy.mjs';
import { resolveRuntimeLayout } from '../runtime-layout.mjs';
import { readBuildIdentity } from '../build-identity.mjs';
import { OFFICIAL_ENTRY, OFFICIAL_VERSION, readEnginePackage, requireEngineSupport } from '../engine-support.mjs';
import { assertNoLinks } from '../profile-store.mjs';

export const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// S2-12: the reported version comes from the client package itself, so
// the About page can never drift from the shipped build again (the
// portable builder writes a production package.json at the app root).
export const CLIENT_VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(path.join(CLIENT_ROOT, 'package.json'), 'utf8'));
    return typeof parsed?.version === 'string' && parsed.version ? parsed.version : '0.1.0';
  } catch { return '0.1.0'; }
})();

// F-07：构建身份（版本/渠道/构建号/源码提交）随状态下发，供“关于”页区分各个构建。
export const BUILD_IDENTITY = readBuildIdentity({ clientRoot: CLIENT_ROOT, fallbackVersion: CLIENT_VERSION });

// Packaged Electron has no script argument; development Electron and Node do.
// Scan from index 1 so the packaged app's first option is never dropped.
export const runtimeLayout = resolveRuntimeLayout({ clientRoot: CLIENT_ROOT, argv: process.argv.slice(1) });
export const PROJECT_ROOT = runtimeLayout.projectRoot;
export const RUNTIME_ROOT = runtimeLayout.runtimeRoot;
export const ENGINE_PATH = runtimeLayout.enginePath;

export const ID = /^[a-zA-Z0-9_-]{1,128}$/;
export const TERMINAL_TURNS = new Set(['completed', 'failed', 'interrupted']);
export const STREAMING_DELTA_METHODS = new Set([
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/plan/delta',
]);

export const emptyCatalog = () => ({ status: 'idle', models: [], error: null, source: 'engine-local', relayVerified: false });
export const emptyCompaction = () => ({ status: 'idle', threadId: null, turnId: null, requestId: null, error: null });
export const staleConnection = () => Object.assign(new Error('连接已经改变，本次操作已取消；请恢复原会话核对结果。'), { code: 'STALE_CONNECTION' });
export const needsSubmissionReview = submission => !submission.reviewedAt && (submission.reviewRequired || ['starting', 'uncertain'].includes(submission.status));

export const isDirectoryPath = value => {
  try { return statSync(value).isDirectory(); }
  catch { return false; }
};

export const containsDirectory = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

export async function verifyEngine(binary, { profileRoot = CLIENT_ROOT } = {}) {
  await assertNoLinks(binary);
  const info = await fs.lstat(binary).catch(() => { throw new Error('专用引擎尚未构建，请先运行 npm run build:engine。'); });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('专用引擎路径无效。');
  await requireEngineSupport(binary);
  const child = spawn(binary, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: engineEnvironment(process.env, profileRoot, { baseUrl: 'http://127.0.0.1:1/v1' }, 'version-check-only') });
  let output = '';
  child.stdout.on('data', data => { if (output.length < 2048) output += data.toString(); });
  child.stderr.resume();
  const timer = setTimeout(() => child.kill(), 5000);
  try {
    const [code] = await once(child, 'close');
    const identity = output.trim();
    const official = OFFICIAL_VERSION.exec(identity);
    if (code !== 0 || (!official && identity !== ENGINE_ID)) throw new Error('引擎身份无效。');
    const root = path.dirname(path.dirname(binary));
    const manifest = path.join(root, 'codex-package.json');
    if (official && path.resolve(binary) === path.resolve(root, OFFICIAL_ENTRY)
        && await fs.lstat(manifest).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
      const meta = await readEnginePackage(root);
      if (meta.version !== official[1]) throw new Error('官方引擎版本与套装清单不一致。');
      return { identity, version: official[1], packagePath: path.join(root, meta.pathDir) };
    }
    return { identity, version: official?.[1] ?? identity.split(' ').at(-1) };
  } finally { clearTimeout(timer); }
}
