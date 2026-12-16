import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const WORKSPACE_LIMITS = Object.freeze({
  maxFileBytes: 2 * 1024 * 1024,
  maxImagePreviewBytes: 4 * 1024 * 1024,
  maxEntries: 2000,
  maxGitOutputBytes: 4 * 1024 * 1024,
  gitTimeoutMs: 10_000,
});

export const IMAGE_PREVIEW_MIMES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
});

const privateDirectories = new Set(['.git', '.codex', '.codex-switcher', '.runtime', '.ssh', '.aws', '.azure', 'node_modules']);
const privateNames = /^(?:\.env(?:[.\-_].*)?|auth(?:entication)?(?:[.\-_].*)?|credentials?(?:[.\-_].*)?|secrets?(?:[.\-_].*)?|tokens?(?:[.\-_].*)?|api[\-_]?keys?(?:[.\-_].*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i;
const keyExtensions = /\.(?:pem|key|p12|pfx|keystore)$/i;

function failure(code, message) { return Object.assign(new Error(message), { code }); }
function samePath(a, b) { return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; }
function contained(root, absolute) {
  const relative = path.relative(root, absolute);
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function sameIdentity(a, b) { return a.dev === b.dev && a.ino === b.ino; }
function sameVersion(a, b) { return sameIdentity(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
function revisionOf(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

export function isProtectedWorkspaceName(name) {
  return privateDirectories.has(name.toLowerCase()) || privateNames.test(name) || keyExtensions.test(name);
}

const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

// 在任何文件系统 I/O 前统一拦截 Windows UNC 路径（\\server\share）、设备命名空间（\\?\、\\.\）、
// 非法冒号/NTFS ADS、Windows 保留设备名、段尾点/空格与控制字符，避免触发网络共享探测或绕过路径边界。
export function assertSafeAbsolutePath(input, message = '请选择合法的本地绝对路径。') {
  if (typeof input !== 'string' || !input || input.length > 4096) {
    throw failure('WORKSPACE_PATH', message);
  }
  if (/[\x00-\x1f\x7f]/.test(input)) {
    throw failure('WORKSPACE_PATH', message);
  }
  // 拒绝 UNC 与 Windows 设备命名空间（\\server\share、//server/share、\\?\、\\.\、//?/、//./）
  if (/^(?:\\\\|\/\/)/.test(input)) {
    throw failure('WORKSPACE_PATH', message);
  }
  if (process.platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(input) || input.slice(2).includes(':')) {
      throw failure('WORKSPACE_PATH', message);
    }
    const segments = input.slice(3).split(/[\\/]/).filter(Boolean);
    for (const seg of segments) {
      if (seg === '.' || seg === '..') continue;
      if (/[. ]$/.test(seg) || WIN_RESERVED_DEVICE_RE.test(seg)) {
        throw failure('WORKSPACE_PATH', message);
      }
    }
  } else if (!path.isAbsolute(input) || input.includes(':')) {
    throw failure('WORKSPACE_PATH', message);
  }
  return input;
}

export function normalizeWorkspacePath(value, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f:]/.test(value) || /^[\\/]/.test(value)) {
    throw failure('WORKSPACE_PATH', '仅允许工作区内的相对路径');
  }
  if (!value && allowEmpty) return '';
  const parts = value.replaceAll('\\', '/').split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || /[<>"|?*]/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw failure('WORKSPACE_PATH', '路径包含不支持的名称');
  }
  if (parts.some(isProtectedWorkspaceName)) throw failure('WORKSPACE_PROTECTED', '此路径受保护，不能在工作区面板访问');
  return parts.join('/');
}

// This checks the OS path at every operation. It is not an OS security boundary:
// a hostile process with the same user can still race filesystem operations.
async function canonicalRoot(input) {
  assertSafeAbsolutePath(input, '工作区必须是绝对目录');
  const absolute = path.resolve(input);
  let current = path.parse(absolute).root;
  for (const segment of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw failure('WORKSPACE_SYMLINK', '工作区路径不能经过符号链接或目录联接');
  }
  const stat = await fs.lstat(absolute);
  if (!stat.isDirectory()) throw failure('WORKSPACE_ROOT', '工作区目录不存在');
  const real = await fs.realpath(absolute);
  if (!samePath(absolute, real)) throw failure('WORKSPACE_SYMLINK', '工作区路径已经重定向');
  if (absolute.slice(path.parse(absolute).root.length).split(path.sep).some(isProtectedWorkspaceName)) {
    throw failure('WORKSPACE_PROTECTED', '不能将凭据或应用内部目录作为工作区');
  }
  return real;
}

export async function validateWorkspacePath(rootInput, input, { allowEmpty = false, allowMissingLeaf = false, allowMissingAncestors = false } = {}) {
  const relative = normalizeWorkspacePath(input, { allowEmpty });
  const root = await canonicalRoot(rootInput);
  let absolute = root, stat = await fs.lstat(root);
  const parts = relative ? relative.split('/') : [];
  for (let index = 0; index < parts.length; index++) {
    absolute = path.join(absolute, parts[index]);
    try { stat = await fs.lstat(absolute); }
    catch (error) {
      // 默认 allowMissingLeaf 仅允许最后一段缺失；仅当调用方（如 Git 检查已删父目录内文件）
      // 显式传 allowMissingAncestors 时才放行缺失祖先。
      const isLeaf = index === parts.length - 1;
      if (error.code === 'ENOENT' && ((allowMissingLeaf && isLeaf) || allowMissingAncestors)) {
        return { root, path: relative, absolute: path.join(root, ...parts), stat: null };
      }
      throw error;
    }
    if (stat.isSymbolicLink()) throw failure('WORKSPACE_SYMLINK', '不能访问符号链接或目录联接');
    if (index < parts.length - 1 && !stat.isDirectory()) throw failure('WORKSPACE_PATH', '路径上级不是目录');
    const real = await fs.realpath(absolute);
    if (!contained(root, real) || !samePath(real, absolute)) throw failure('WORKSPACE_OUTSIDE', '路径已经离开当前工作区');
  }
  return { root, path: relative, absolute, stat };
}

function textOf(bytes) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw failure('WORKSPACE_ENCODING', '当前只支持有效 UTF-8 文本文件'); }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw failure('WORKSPACE_BINARY', '二进制文件不能作为文本编辑');
  return text;
}

export async function readBounded(handle, limit = WORKSPACE_LIMITS.maxFileBytes, sizeMessage = '文件超过 2 MiB 文本编辑上限', expectedSize = null) {
  const hasExpected = Number.isSafeInteger(expectedSize) && expectedSize >= 0;
  const boundedExpected = hasExpected && expectedSize < limit;
  const allocSize = boundedExpected ? expectedSize + 1 : limit + 1;
  const bytes = Buffer.alloc(allocSize);
  let total = 0;
  while (total < bytes.length) {
    const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
    if (!bytesRead) break;
    total += bytesRead;
  }
  if (total > limit) throw failure('WORKSPACE_SIZE', sizeMessage);
  if (boundedExpected && total > expectedSize) {
    // 读到的字节超过了打开时 stat 报告的 expectedSize：区分「限内增长（并发修改）」与「真实超上限」。
    const live = await handle.stat().catch(() => null);
    if (live && live.size > limit) throw failure('WORKSPACE_SIZE', sizeMessage);
    throw failure('WORKSPACE_CONFLICT', '文件在读取时发生变化，请重新读取');
  }
  return bytes.subarray(0, total);
}

function regularFile(stat, limit = WORKSPACE_LIMITS.maxFileBytes, sizeMessage = '文件超过 2 MiB 文本编辑上限') {
  if (!stat?.isFile()) throw failure('WORKSPACE_FILE', '只能读取或保存已有的普通文件');
  if (stat.nlink > 1) throw failure('WORKSPACE_HARDLINK', '不能访问存在多个硬链接的文件');
  if (stat.size > limit) throw failure('WORKSPACE_SIZE', sizeMessage);
}

export class WorkspaceFiles {
  #writes = new Map();
  constructor(root) { this.root = root; }

  async list({ path: input = '' } = {}) {
    const location = await validateWorkspacePath(this.root, input, { allowEmpty: true });
    if (!location.stat.isDirectory()) throw failure('WORKSPACE_DIRECTORY', '此路径不是目录');
    const entries = [];
    let truncated = false;
    const directory = await fs.opendir(location.absolute);
    for await (const entry of directory) {
      if (isProtectedWorkspaceName(entry.name)) continue;
      try { normalizeWorkspacePath(entry.name); } catch { continue; }
      if (entries.length >= WORKSPACE_LIMITS.maxEntries) { truncated = true; break; }
      let stat;
      try { stat = await fs.lstat(path.join(location.absolute, entry.name)); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        if (['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) {
          entries.push({ name: entry.name, path: [location.path, entry.name].filter(Boolean).join('/'), type: 'blocked' });
          continue;
        }
        throw error;
      }
      const type = stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1) ? 'blocked' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'blocked';
      entries.push({ name: entry.name, path: [location.path, entry.name].filter(Boolean).join('/'), type });
    }
    entries.sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
    return { path: location.path, entries, truncated };
  }

  async read({ path: input } = {}) {
    const location = await validateWorkspacePath(this.root, input);
    regularFile(location.stat);
    const handle = await fs.open(location.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = await handle.stat();
      regularFile(before);
      if (!sameVersion(location.stat, before)) throw failure('WORKSPACE_CONFLICT', '文件在打开时发生变化，请重新读取');
      const bytes = await readBounded(handle);
      const after = await handle.stat();
      const current = await validateWorkspacePath(this.root, input);
      if (!sameVersion(before, after) || !sameVersion(after, current.stat)) throw failure('WORKSPACE_CONFLICT', '文件在读取时发生变化，请重新读取');
      return { path: location.path, text: textOf(bytes), revision: revisionOf(bytes), bytes: bytes.length };
    } finally { await handle.close(); }
  }

  async readPreview({ path: input } = {}) {
    const location = await validateWorkspacePath(this.root, input);
    const ext = path.extname(location.path).toLowerCase();
    const imageMime = Object.hasOwn(IMAGE_PREVIEW_MIMES, ext) ? IMAGE_PREVIEW_MIMES[ext] : null;
    const limit = imageMime ? WORKSPACE_LIMITS.maxImagePreviewBytes : WORKSPACE_LIMITS.maxFileBytes;
    const sizeMsg = imageMime ? '图片超过 4 MiB 预览上限，请用外部应用打开' : '文件超过 2 MiB 预览上限，请用外部编辑器打开';
    regularFile(location.stat, limit, sizeMsg);
    const handle = await fs.open(location.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = await handle.stat();
      regularFile(before, limit, sizeMsg);
      if (!sameVersion(location.stat, before)) throw failure('WORKSPACE_CONFLICT', '文件在打开时发生变化，请重新读取');
      const bytes = await readBounded(handle, limit, sizeMsg, before.size);
      const after = await handle.stat();
      const current = await validateWorkspacePath(this.root, input);
      if (!sameVersion(before, after) || !sameVersion(after, current.stat)) throw failure('WORKSPACE_CONFLICT', '文件在读取时发生变化，请重新读取');
      if (imageMime) {
        return {
          kind: 'image',
          path: location.path,
          mime: imageMime,
          dataUrl: `data:${imageMime};base64,${bytes.toString('base64')}`,
          revision: revisionOf(bytes),
          bytes: bytes.length,
        };
      }
      return { kind: 'text', path: location.path, text: textOf(bytes), revision: revisionOf(bytes), bytes: bytes.length };
    } finally { await handle.close(); }
  }

  async create({ path: input, kind } = {}) {
    if (!['file', 'directory'].includes(kind)) throw failure('WORKSPACE_INPUT', '新建类型无效，只能新建文件或目录。');
    const location = await validateWorkspacePath(this.root, input, { allowMissingLeaf: true });
    if (location.stat) throw failure('WORKSPACE_EXISTS', '同名文件或目录已经存在。');
    // Ancestors were fully validated above; only the leaf may be missing.
    // Exclusive creation keeps a concurrent create from being overwritten.
    if (kind === 'directory') await fs.mkdir(location.absolute);
    else { const handle = await fs.open(location.absolute, 'wx'); await handle.close(); }
    const created = await validateWorkspacePath(this.root, input);
    return { path: created.path, type: kind === 'directory' ? 'directory' : 'file' };
  }

  async rename({ path: input, newPath } = {}) {
    const source = await validateWorkspacePath(this.root, input);
    const target = await validateWorkspacePath(this.root, newPath, { allowMissingLeaf: true });
    if (samePath(source.absolute, target.absolute)) throw failure('WORKSPACE_INPUT', '新旧路径相同，没有改名。');
    if (target.stat) throw failure('WORKSPACE_EXISTS', '目标名称已经存在。');
    if (source.stat.isDirectory() && contained(source.absolute, target.absolute)) throw failure('WORKSPACE_PATH', '不能把目录移动到它自己的子目录中。');
    await fs.rename(source.absolute, target.absolute);
    const moved = await validateWorkspacePath(this.root, newPath);
    return { path: moved.path, type: moved.stat.isDirectory() ? 'directory' : 'file' };
  }

  async remove({ path: input } = {}) {
    const location = await validateWorkspacePath(this.root, input);
    if (location.stat.isDirectory()) {
      const entries = await fs.readdir(location.absolute);
      if (entries.length) throw failure('WORKSPACE_NOT_EMPTY', '目录不是空的，不能删除。先移走其中的文件再试。');
      await fs.rmdir(location.absolute);
    } else if (location.stat.isFile()) {
      if (location.stat.nlink > 1) throw failure('WORKSPACE_HARDLINK', '不能删除存在多个硬链接的文件。');
      await fs.rm(location.absolute);
    } else throw failure('WORKSPACE_FILE', '只能删除普通文件或空目录。');
    return { path: location.path, removed: true };
  }

  async write({ path: input, text, revision } = {}) {
    const relative = normalizeWorkspacePath(input);
    const key = process.platform === 'win32' ? relative.toLowerCase() : relative;
    const previous = this.#writes.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => this.#write(relative, text, revision));
    this.#writes.set(key, pending);
    try { return await pending; }
    finally { if (this.#writes.get(key) === pending) this.#writes.delete(key); }
  }

  async #write(input, text, revision) {
    if (typeof text !== 'string' || !/^[a-f0-9]{64}$/.test(revision ?? '')) throw failure('WORKSPACE_INPUT', '保存需要文本和原文件版本');
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > WORKSPACE_LIMITS.maxFileBytes) throw failure('WORKSPACE_SIZE', '文件超过 2 MiB 文本编辑上限');
    if (textOf(bytes) !== text) throw failure('WORKSPACE_ENCODING', '文本包含无效 Unicode 字符');
    const location = await validateWorkspacePath(this.root, input);
    regularFile(location.stat);
    const handle = await fs.open(location.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let temporary, temporaryHandle, handleClosed = false;
    try {
      const before = await handle.stat();
      regularFile(before);
      if (!sameVersion(location.stat, before)) throw failure('WORKSPACE_CONFLICT', '文件已发生变化，请重新读取后保存');
      const original = await readBounded(handle);
      textOf(original);
      const current = await validateWorkspacePath(this.root, input);
      if (revisionOf(original) !== revision || !sameVersion(before, await handle.stat()) || !sameVersion(before, current.stat)) {
        throw failure('WORKSPACE_CONFLICT', '文件已被其他操作修改，请重新读取后保存');
      }
      // Build and flush a same-directory exclusive replacement. A disk/write
      // failure leaves the original intact; never truncate the opened source.
      temporary = path.join(path.dirname(location.absolute), `.independent-save-${randomUUID()}.tmp`);
      temporaryHandle = await fs.open(temporary, 'wx', before.mode & 0o777);
      await temporaryHandle.chmod(before.mode & 0o777);
      await temporaryHandle.writeFile(bytes);
      await temporaryHandle.sync();
      const replacement = await temporaryHandle.stat();
      await temporaryHandle.close();
      temporaryHandle = null;
      // Re-read original bytes immediately before the atomic rename. This
      // detects normal concurrent edits. A malicious same-user process can
      // still race the final check/rename; this is not an OS security boundary.
      const latest = await validateWorkspacePath(this.root, input);
      regularFile(latest.stat);
      const originalAgain = await readBounded(handle);
      if (!sameVersion(before, latest.stat) || !sameVersion(before, await handle.stat()) || revisionOf(originalAgain) !== revision) {
        throw failure('WORKSPACE_CONFLICT', '文件在保存期间被修改，请重新读取后保存');
      }
      // Windows refuses replacing a target held open by this read handle.
      await handle.close();
      handleClosed = true;
      const final = await validateWorkspacePath(this.root, input);
      regularFile(final.stat);
      if (!sameVersion(before, final.stat)) throw failure('WORKSPACE_CONFLICT', '文件在保存期间被修改，请重新读取后保存');
      await fs.rename(temporary, location.absolute);
      temporary = null;
      const after = await validateWorkspacePath(this.root, input);
      if (!sameIdentity(replacement, after.stat)) throw failure('WORKSPACE_CONFLICT', '保存期间文件路径发生变化，请检查磁盘内容');
      return { path: location.path, text, revision: revisionOf(bytes), bytes: bytes.length };
    } finally {
      await temporaryHandle?.close();
      if (!handleClosed) await handle.close();
      if (temporary) await fs.rm(temporary, { force: true });
    }
  }
}
