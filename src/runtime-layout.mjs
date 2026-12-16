import fs from 'node:fs';
import path from 'node:path';
import { enginePackageDirectory, OFFICIAL_ENTRY, OFFICIAL_PACKAGE_FILES } from './engine-support.mjs';
import { COMPONENT_CATALOG, COMPONENT_ENGINE, getComponentStatus, resolveComponentsDir } from './component-installer.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/i;

// A packaged app remains portable even when its engine is accidentally missing.
// Such an installation must fail engine verification, never open a source profile.
export function explicitRuntimeRoot(argv = []) {
  let value = null;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const flag = argument === '--data-root' || argument.startsWith('--data-root=')
      ? '--data-root'
      : (argument === '--bai-data-root' || argument.startsWith('--bai-data-root='))
        ? '--bai-data-root'
        : null;
    if (!flag) continue;
    if (value !== null) throw new Error('独立数据目录参数不能重复。');
    value = argument === flag ? argv[++index] : argument.slice(flag.length + 1);
    if (typeof value !== 'string' || !value || value.startsWith('--')) throw new Error(`请为 ${flag} 显式提供绝对目录。`);
  }
  return value;
}

const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};

const strictlyInside = (parent, child) => {
  const relative = path.relative(parent, child);
  return Boolean(relative) && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
};

function hasNoLinksSync(targetPath) {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let info;
    try { info = fs.lstatSync(current); }
    catch (error) { if (error.code === 'ENOENT') return false; return false; }
    if (process.platform === 'darwin' && (current === '/var' || current === '/tmp' || current === '/etc')) continue;
    if (info.isSymbolicLink()) return false;
  }
  return true;
}

function isPlainRegularFileSync(filePath) {
  if (!hasNoLinksSync(filePath)) return false;
  try {
    const info = fs.lstatSync(filePath);
    return info.isFile() && !info.isSymbolicLink() && info.nlink === 1;
  } catch {
    return false;
  }
}

/**
 * Synchronously inspect a shared-cache `codex-engine` directory for a valid manifest
 * (`component.json` or `codex-package.json`) and non-symlink executable payload.
 *
 * @param {string} engineDir
 * @param {string} platform
 * @returns {string | null}
 */
function probeInstalledEngineSync(engineDir, platform) {
  const spec = COMPONENT_CATALOG[COMPONENT_ENGINE];
  if (!hasNoLinksSync(engineDir)) return null;
  let dirStat;
  try { dirStat = fs.lstatSync(engineDir); } catch { return null; }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;

  const componentManifest = path.join(engineDir, spec.manifestFile);
  const legacyManifest = path.join(engineDir, spec.legacyManifestFile);
  let relativeFile = null;
  let isLegacy = false;

  if (isPlainRegularFileSync(componentManifest)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(componentManifest, 'utf8'));
      if (
        manifest
        && typeof manifest === 'object'
        && !Array.isArray(manifest)
        && manifest.schema === 1
        && manifest.kind === COMPONENT_ENGINE
        && manifest.revision === spec.revision
        && typeof manifest.file === 'string'
        && manifest.file
        && typeof manifest.sha256 === 'string'
        && SHA256_RE.test(manifest.sha256)
      ) {
        relativeFile = manifest.file;
      }
    } catch {
      return null;
    }
  } else if (isPlainRegularFileSync(legacyManifest)) {
    isLegacy = true;
    try {
      const manifest = JSON.parse(fs.readFileSync(legacyManifest, 'utf8'));
      if (
        manifest
        && typeof manifest === 'object'
        && !Array.isArray(manifest)
        && manifest.layoutVersion === 1
        && manifest.version === spec.revision
        && typeof manifest.entrypoint === 'string'
        && manifest.entrypoint
      ) {
        relativeFile = manifest.entrypoint;
      }
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (!relativeFile) return null;
  const targetFile = path.resolve(engineDir, ...relativeFile.split(/[\\/]+/));
  if (!strictlyInside(engineDir, targetFile) || !isPlainRegularFileSync(targetFile)) return null;

  if (isLegacy && platform === 'win32') {
    for (const rel of OFFICIAL_PACKAGE_FILES) {
      const companion = path.resolve(engineDir, ...rel.split('/'));
      if (!strictlyInside(engineDir, companion) || !isPlainRegularFileSync(companion)) return null;
    }
  }
  return targetFile;
}

function resolveSharedComponentEngineSync({ componentsDir, runtimeRoot, env, platform }) {
  const roots = [];
  const seen = new Set();
  const addRoot = candidate => {
    if (!candidate || typeof candidate !== 'string' || !path.isAbsolute(candidate)) return;
    const norm = path.resolve(candidate);
    const key = platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(norm);
  };

  try {
    addRoot(resolveComponentsDir({ componentsDir, env, platform }));
  } catch {
    // Invalid THECODE_COMPONENTS_DIR must not crash layout resolution.
  }
  const hasExplicitOverride = Boolean(componentsDir)
    || (typeof env?.THECODE_COMPONENTS_DIR === 'string' && env.THECODE_COMPONENTS_DIR.trim().length > 0);
  if (!hasExplicitOverride && runtimeRoot) {
    addRoot(path.join(runtimeRoot, 'components'));
  }

  for (const cacheRoot of roots) {
    const engineDir = path.join(cacheRoot, COMPONENT_ENGINE);
    const found = probeInstalledEngineSync(engineDir, platform);
    if (found) return found;
  }
  return null;
}

/**
 * Asynchronously resolve the portable engine binary with full `O_NOFOLLOW` streaming SHA-256 verification,
 * preferring bundled `engine/` and falling back to the shared on-demand component cache (`codex-engine`).
 *
 * @param {{ clientRoot?: string, componentsDir?: string, dataRoot?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {Promise<{ status: string, executablePath: string | null, source: string, reason: string | null }>}
 */
export async function resolvePortableEngineAsync({ clientRoot, componentsDir, dataRoot, env = process.env } = {}) {
  const status = await getComponentStatus(COMPONENT_ENGINE, { clientRoot, componentsDir, dataRoot, env });
  return {
    status: status.status,
    executablePath: status.status === 'installed' ? status.executablePath : null,
    source: status.source,
    reason: status.reason,
  };
}

export function validateDataRootPath(value, { installationRoot = null } = {}) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('独立数据目录必须是绝对路径。');
  }
  const target = path.resolve(value);
  const parts = target.slice(path.parse(target).root.length).split(path.sep).filter(Boolean);
  const namespace = '/' + parts.join('/').toLowerCase() + '/';
  if (target === path.parse(target).root || parts.some(part => /^(?:\.codex(?:-switcher)?|\.cc-switch|\.ssh|\.aws|\.azure|codex-runtimes|OpenAI\.Codex(?:_|$))/i.test(part))
      || namespace.includes('/appdata/roaming/codex/') || namespace.includes('/appdata/local/openai/codex/')
      || (installationRoot && (inside(installationRoot, target) || inside(target, installationRoot)))) {
    throw new Error('固定数据目录必须位于程序/源码目录之外，不能使用官方 Codex、切换器、凭据或系统根目录。');
  }
  let current = path.parse(target).root;
  for (const part of parts) {
    current = path.join(current, part);
    let info;
    try { info = fs.lstatSync(current); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (process.platform === 'darwin' && (current === '/var' || current === '/tmp' || current === '/etc')) continue;
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('独立数据目录及父目录必须是普通目录，不能包含链接或目录联接。');
  }
  return target;
}

export function externalRuntimeRoot(value, installationRoot) {
  return validateDataRootPath(value, { installationRoot });
}

export function resolveRuntimeLayout({ clientRoot, execPath = process.execPath, platform = process.platform, argv = [], enginePackage, componentsDir, env = process.env } = {}) {
  if (!clientRoot || !path.isAbsolute(clientRoot) || !path.isAbsolute(execPath)) {
    throw new Error('Runtime layout requires absolute application and executable paths.');
  }
  clientRoot = path.resolve(clientRoot);
  const projectRoot = path.resolve(clientRoot, '..');
  const clientBase = path.basename(clientRoot).toLowerCase();
  const isAsar = clientBase === 'app.asar';
  const unpackedClientRoot = isAsar ? `${clientRoot}.unpacked` : clientRoot;
  const engineName = platform === 'win32' ? 'bai-agent.exe' : 'bai-agent';
  const officialEntry = platform === 'win32' ? OFFICIAL_ENTRY : 'bin/codex-app-server';
  const unpackedOfficial = path.join(unpackedClientRoot, 'engine', officialEntry);
  const packedOfficial = path.join(clientRoot, 'engine', officialEntry);
  const unpackedFallback = path.join(unpackedClientRoot, 'engine', engineName);
  const bundledEngine = fs.existsSync(unpackedOfficial)
    ? unpackedOfficial
    : fs.existsSync(packedOfficial)
      ? packedOfficial
      : fs.existsSync(unpackedFallback)
        ? unpackedFallback
        : path.join(clientRoot, 'engine', engineName);
  const hasBundledEngine = fs.existsSync(bundledEngine);
  const developmentEngine = path.join(enginePackageDirectory(clientRoot, enginePackage), OFFICIAL_ENTRY);
  const standardPackage = (clientBase === 'app' || isAsar)
    && path.basename(projectRoot).toLowerCase() === 'resources';
  const portable = standardPackage || hasBundledEngine;
  const portableRoot = portable
    ? standardPackage ? path.dirname(projectRoot) : path.dirname(execPath)
    : null;
  const explicitRoot = explicitRuntimeRoot(argv);
  const runtimeRoot = explicitRoot === null
    ? portable ? path.join(portableRoot, 'data') : path.join(clientRoot, '.runtime')
    : externalRuntimeRoot(explicitRoot, portableRoot ?? projectRoot);
  const sharedEngine = portable && !hasBundledEngine
    ? resolveSharedComponentEngineSync({ componentsDir, runtimeRoot, env, platform })
    : null;
  const portableEnginePath = sharedEngine ?? bundledEngine;
  return Object.freeze({
    clientRoot,
    projectRoot,
    mode: portable ? 'portable' : 'development',
    portableRoot,
    runtimeRoot,
    dataMode: explicitRoot === null ? portable ? 'portable' : 'development' : 'external',
    runtimeSelection: explicitRoot === null ? 'application_default' : 'explicit_bai_data_root_argument',
    enginePath: portable ? portableEnginePath : platform === 'win32' && fs.existsSync(developmentEngine)
      ? developmentEngine : path.join(projectRoot, 'codex-rs', 'target', 'dev-small', engineName),
  });
}
