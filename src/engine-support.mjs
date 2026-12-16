import fs from 'node:fs/promises';
import path from 'node:path';
import { assertNoLinks } from './profile-store.mjs';

export const DEFAULT_ENGINE_VERSION = '0.177.4';
export const OFFICIAL_ENTRY = 'bin/codex-app-server.exe';
export const OFFICIAL_VERSION = /^codex-app-server (\d+\.\d+\.\d+)(?:[-+][\w.-]+)?$/;
export const OFFICIAL_PACKAGE_FILES = Object.freeze([
  'codex-package.json', OFFICIAL_ENTRY, 'bin/codex-code-mode-host.exe', 'bin/codex-exec-server.exe',
  'codex-path/rg.exe', 'codex-resources/codex-command-runner.exe', 'codex-resources/codex-windows-sandbox-setup.exe',
]);

export function enginePackageDirectory(clientRoot, override = process.env.THECODE_ENGINE_PACKAGE_DIR) {
  return path.resolve(clientRoot, override || `../engine-cache/codex-${DEFAULT_ENGINE_VERSION}`);
}

export async function readEnginePackage(root) {
  await assertNoLinks(root);
  for (const name of OFFICIAL_PACKAGE_FILES) {
    const file = path.join(root, name);
    await assertNoLinks(file);
    if (!(await fs.lstat(file)).isFile()) throw new Error(`官方引擎套装文件无效：${name}`);
  }
  const meta = JSON.parse(await fs.readFile(path.join(root, 'codex-package.json'), 'utf8'));
  if (meta.layoutVersion !== 1 || !/^\d+\.\d+\.\d+$/.test(meta.version) || meta.target !== 'x86_64-pc-windows-msvc'
      || meta.variant !== 'codex-app-server' || meta.entrypoint !== OFFICIAL_ENTRY || meta.execServer !== 'bin/codex-exec-server.exe'
      || meta.resourcesDir !== 'codex-resources' || meta.pathDir !== 'codex-path') throw new Error('官方引擎套装布局无效。');
  return meta;
}

export function codeModeHostPath(enginePath, platform = process.platform) {
  return path.join(path.dirname(enginePath), platform === 'win32' ? 'codex-code-mode-host.exe' : 'codex-code-mode-host');
}

// Resolve exclusively beside the private engine. Never search installed Codex/PATH.
export async function requireEngineSupport(enginePath) {
  const companion = codeModeHostPath(enginePath);
  await assertNoLinks(companion);
  const stat = await fs.lstat(companion).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    throw new Error('专用引擎缺少工具运行组件 codex-code-mode-host；请重新构建引擎或使用完整发行包。尚未发送模型请求。');
  }
  return companion;
}
