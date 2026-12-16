import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 只读：列出某个目录下各个便携构建的版本、渠道、构建号、日期和体积，
// 方便以后决定清理哪些旧包。本脚本不删除、不移动、不改写任何文件。
//   node scripts/list-builds.mjs <目录绝对路径> [--json] [--exact]
// --exact：不信任清单，逐文件统计载荷体积（慢）。默认用 manifest.json 的记录。

const readJson = async file => { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; } };
const exists = async file => { try { await fs.lstat(file); return true; } catch { return false; } };

async function directorySize(root, limit = 300_000) {
  let bytes = 0, files = 0, truncated = false;
  async function walk(directory) {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files >= limit) { truncated = true; return; }
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue; // 不跟随链接，避免统计到目录外。
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) { try { bytes += (await fs.lstat(file)).size; files++; } catch { /* 并发变化时忽略 */ } }
    }
  }
  await walk(root);
  return { bytes, files, truncated };
}

export async function inspectBuild(directory, { exact = false } = {}) {
  const manifest = await readJson(path.join(directory, 'manifest.json'));
  const buildInfo = await readJson(path.join(directory, 'resources', 'app', 'build-info.json'));
  const appPackage = await readJson(path.join(directory, 'resources', 'app', 'package.json'));
  const isBuild = Boolean(manifest || buildInfo || appPackage || await exists(path.join(directory, 'IndependentAgent.exe')));
  if (!isBuild) return null;
  const incomplete = await exists(path.join(directory, 'BUILD-INCOMPLETE.json'));
  const hasData = await exists(path.join(directory, 'data'));
  const payload = manifest?.files && !exact
    ? { bytes: manifest.files.reduce((total, entry) => total + (Number(entry.size) || 0), 0), files: manifest.files.length, truncated: false, source: 'manifest' }
    : { ...(await directorySize(directory)), source: 'walk' };
  const data = hasData ? await directorySize(path.join(directory, 'data')) : null;
  let modifiedAt = null;
  try { modifiedAt = (await fs.stat(directory)).mtime.toISOString(); } catch { /* 忽略 */ }
  return {
    name: path.basename(directory), path: directory,
    version: buildInfo?.version ?? manifest?.version ?? appPackage?.version ?? null,
    channel: buildInfo?.channel ?? manifest?.build?.channel ?? null,
    buildId: buildInfo?.buildId ?? manifest?.build?.buildId ?? null,
    commit: buildInfo?.git?.commit ?? manifest?.build?.git?.commit ?? null,
    builtAt: buildInfo?.builtAt ?? manifest?.builtAt ?? null,
    modifiedAt,
    state: incomplete ? 'incomplete' : manifest ? 'complete' : 'unverified',
    payloadBytes: payload.bytes, payloadFiles: payload.files, sizeSource: payload.source,
    hasData, dataBytes: data?.bytes ?? 0,
  };
}

export async function listBuilds(root, options = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('请提供要查看的目录的绝对路径。');
  const entries = await fs.readdir(root, { withFileTypes: true });
  const builds = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const info = await inspectBuild(path.join(root, entry.name), options);
    if (info) builds.push(info);
  }
  builds.sort((a, b) => String(a.builtAt ?? a.modifiedAt).localeCompare(String(b.builtAt ?? b.modifiedAt)));
  return { root, count: builds.length, totalBytes: builds.reduce((total, build) => total + build.payloadBytes + build.dataBytes, 0), builds };
}

const human = bytes => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
const STATE = { complete: '完整', incomplete: '未完成', unverified: '无清单' };
const CHANNEL = { stable: '正式', candidate: '候选', development: '开发' };

export function formatBuildTable(report) {
  const lines = [`${report.root} 下共 ${report.count} 个构建，合计 ${human(report.totalBytes)}（只读列出，未做任何删除）`, ''];
  for (const build of report.builds) {
    const date = (build.builtAt ?? build.modifiedAt ?? '').slice(0, 16).replace('T', ' ');
    lines.push([
      build.name.padEnd(36), (build.version ?? '?').padEnd(8), (CHANNEL[build.channel] ?? '—').padEnd(4),
      (build.buildId ?? '—').padEnd(26), date.padEnd(17), human(build.payloadBytes).padStart(9), STATE[build.state],
      build.hasData ? `含 data ${human(build.dataBytes)}（可能有运行数据，清理前先确认）` : '',
    ].join('  ').trimEnd());
  }
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const root = args.find(arg => !arg.startsWith('--'));
    const unknown = args.filter(arg => arg.startsWith('--') && !['--json', '--exact'].includes(arg));
    if (!root || unknown.length) throw new Error('用法：node scripts/list-builds.mjs <目录绝对路径> [--json] [--exact]');
    const report = await listBuilds(root, { exact: args.includes('--exact') });
    process.stdout.write((args.includes('--json') ? JSON.stringify(report, null, 2) : formatBuildTable(report)) + '\n');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
