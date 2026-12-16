/**
 * Main-process built-in cross-platform read-only workspace tools.
 *
 * Designed for direct in-process execution with zero shell/PowerShell spawning:
 * - Strict canonical realpath validation on every path component (fail-closed on symlink/junction escapes & hardlinks).
 * - Built-in blocking of sensitive credential/secret/key files, backup variants, and directories.
 * - Streaming UTF-8 line reading, ReDoS-hardened search, and hardened Git inspection
 *   (validating `.git` / `gitdir:` / `.git/config` with hooks, fsmonitor, ext-diff, textconv, and pager disabled).
 */
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';

const DEFAULT_MAX_BYTES = 256 * 1024;
const HARD_MAX_BYTES = 4 * 1024 * 1024;
const READ_STREAM_CHUNK_BYTES = 64 * 1024;
const READ_HARD_SCAN_BYTES = 64 * 1024 * 1024;
const READ_EXACT_COUNT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 200;
const HARD_MAX_ENTRIES = 2000;
const DEFAULT_MAX_SEARCH_RESULTS = 100;
const HARD_MAX_SEARCH_RESULTS = 1000;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_FILES_SCANNED = 5000;
const MAX_SEARCH_LINE_CHARS = 16_384;
const MAX_SEARCH_REGEX_LEN = 256;
const SEARCH_TIME_BUDGET_MS = 3000;
const MAX_GIT_CONFIG_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;

const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\..*)?$/i;
const BACKUP_SUFFIX_RE = /(?:\.(?:bak|tmp|old|orig|backup|swp)|~)+$/i;

const SENSITIVE_DIRECTORIES = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.codex',
  '.codex-switcher',
  '.kube',
  '.docker',
  '.config',
]);

const DEFAULT_SKIP_DIRS = new Set([
  'node_modules',
  '.hg',
  '.svn',
]);

const SENSITIVE_EXACT_NAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.pgpass',
  '.htpasswd',
  '.git-credentials',
  'credentials.json',
  'relay-credentials.json',
  'auth.json',
  'daemon.json',
  'local-bridge.json',
]);

const SENSITIVE_PATTERNS = [
  /^\.env(?:[._-].+)?$/i,
  /(?:^|\.)env$/i,
  /\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx|pkcs12)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i,
  /\.auth\.json$/i,
  /(?:secret|token|credential|password)/i,
  /^\.?thecode-json-/i,
];

/**
 * Create a structured tool error with an explicit error code.
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function toolError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Determine whether a single path segment refers to a sensitive credential, secret, key,
 * backup/temp copy of a sensitive file, or protected config entry.
 * @param {string} segment
 * @returns {boolean}
 */
export function isSensitiveFileName(segment) {
  if (typeof segment !== 'string' || !segment) return true;
  const lower = segment.toLowerCase();
  if (SENSITIVE_DIRECTORIES.has(lower)) return true;
  if (SENSITIVE_EXACT_NAMES.has(lower)) return true;
  if (SENSITIVE_PATTERNS.some(re => re.test(segment))) return true;

  const stripped = segment.replace(BACKUP_SUFFIX_RE, '');
  if (stripped && stripped !== segment) {
    const strippedLower = stripped.toLowerCase();
    if (SENSITIVE_DIRECTORIES.has(strippedLower)) return true;
    if (SENSITIVE_EXACT_NAMES.has(strippedLower)) return true;
    if (SENSITIVE_PATTERNS.some(re => re.test(stripped))) return true;
  }
  return false;
}

/**
 * Check whether any component of a relative path is sensitive.
 * @param {string} relativePath
 * @returns {boolean}
 */
export function isSensitiveRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath) return false;
  const parts = relativePath.replaceAll('\\', '/').split('/').filter(Boolean);
  return parts.some(part => isSensitiveFileName(part));
}

/**
 * Check whether `candidate` is equal to or strictly inside `root`.
 * Both inputs must be canonical absolute paths.
 * @param {string} root
 * @param {string} candidate
 * @returns {boolean}
 */
function isPathInside(root, candidate) {
  const cmpRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const cmpCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = path.relative(cmpRoot, cmpCand);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../'));
}

/**
 * Compare two canonical paths according to platform case sensitivity.
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
function sameCanonicalPath(left, right) {
  const a = path.normalize(left);
  const b = path.normalize(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Validate raw path input syntax against control chars, UNC paths, ADS colons, and device names.
 * @param {string} value
 * @param {{ allowAbsolute?: boolean }} [options]
 */
function assertSafePathSyntax(value, { allowAbsolute = false } = {}) {
  if (typeof value !== 'string' || !value || value.length > 4096) {
    throw toolError('ERR_INVALID_PATH', '路径参数必须是非空字符串且不超过 4096 个字符。');
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw toolError('ERR_INVALID_PATH', '路径包含非法控制字符。');
  }
  if (/^(?:\\\\|\/\/)/.test(value)) {
    throw toolError('ERR_INVALID_PATH', '禁止访问 UNC 网络共享或设备命名空间路径。');
  }
  if (!allowAbsolute) {
    if (/^[A-Za-z]:/.test(value)) {
      throw toolError('ERR_INVALID_PATH', '路径不能包含非法盘符或 NTFS 数据流。');
    }
    if (value.includes(':')) {
      throw toolError('ERR_INVALID_PATH', '路径包含非法冒号字符。');
    }
  } else {
    const colonCheck = process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(value)
      ? value.slice(2)
      : value;
    if (colonCheck.includes(':')) {
      throw toolError('ERR_INVALID_PATH', '路径包含非法冒号或 NTFS 数据流。');
    }
  }
}

/**
 * Canonicalize and verify `workspacePath` as an existing local directory.
 * @param {string} workspacePath
 * @returns {Promise<string>}
 */
async function resolveWorkspaceRoot(workspacePath) {
  assertSafePathSyntax(workspacePath, { allowAbsolute: true });
  if (!path.isAbsolute(workspacePath)) {
    throw toolError('ERR_INVALID_WORKSPACE', 'workspacePath 必须是绝对路径。');
  }
  const resolved = path.resolve(workspacePath);
  let realRoot;
  try {
    realRoot = await fs.realpath(resolved);
  } catch (err) {
    throw toolError('ERR_INVALID_WORKSPACE', `工作区目录不可访问：${err.message}`);
  }
  const st = await fs.stat(realRoot).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw toolError('ERR_INVALID_WORKSPACE', 'workspacePath 不是有效目录。');
  }
  return realRoot;
}

/**
 * Resolve a target path inside `workspacePath`, walking and canonicalizing EVERY path component
 * to fail closed on symlink/junction escapes, traversal outside workspace, or sensitive files.
 *
 * @param {string} workspacePath
 * @param {string} targetPath
 * @param {{ allowRoot?: boolean, allowMissingLeaf?: boolean }} [options]
 * @returns {Promise<{ workspaceRoot: string, realPath: string, relativePath: string, stat: import('node:fs').Stats | null }>}
 */
export async function resolveWorkspacePath(workspacePath, targetPath = '', { allowRoot = false, allowMissingLeaf = false } = {}) {
  const workspaceRoot = await resolveWorkspaceRoot(workspacePath);

  if (targetPath === '' || targetPath === '.' || targetPath === './') {
    if (!allowRoot) {
      throw toolError('ERR_INVALID_PATH', '需要指定工作区内的具体文件路径。');
    }
    const stat = await fs.lstat(workspaceRoot);
    return { workspaceRoot, realPath: workspaceRoot, relativePath: '', stat };
  }

  if (typeof targetPath !== 'string') {
    throw toolError('ERR_INVALID_PATH', '目标路径必须是字符串。');
  }

  let normalizedInput = targetPath;
  if (path.isAbsolute(targetPath)) {
    assertSafePathSyntax(targetPath, { allowAbsolute: true });
    const absCandidate = path.resolve(targetPath);
    if (!isPathInside(workspaceRoot, absCandidate)) {
      throw toolError('ERR_PATH_ESCAPE', '目标路径超出了工作区目录边界。');
    }
    normalizedInput = path.relative(workspaceRoot, absCandidate);
    if (!normalizedInput) {
      if (!allowRoot) throw toolError('ERR_INVALID_PATH', '需要指定工作区内的具体文件路径。');
      const stat = await fs.lstat(workspaceRoot);
      return { workspaceRoot, realPath: workspaceRoot, relativePath: '', stat };
    }
  } else {
    assertSafePathSyntax(targetPath, { allowAbsolute: false });
  }

  const rawParts = normalizedInput.replaceAll('\\', '/').split('/');
  const cleanParts = [];
  for (const part of rawParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      throw toolError('ERR_PATH_ESCAPE', '禁止使用 .. 越界遍历工作区目录。');
    }
    if (/[. ]$/.test(part) || WIN_RESERVED_DEVICE_RE.test(part)) {
      throw toolError('ERR_INVALID_PATH', `路径包含非法或系统保留名称：${part}`);
    }
    if (isSensitiveFileName(part)) {
      throw toolError('ERR_SENSITIVE_FILE', `出于安全策略，已拒绝访问敏感文件或目录：${part}`);
    }
    cleanParts.push(part);
  }

  if (!cleanParts.length) {
    if (!allowRoot) throw toolError('ERR_INVALID_PATH', '需要指定工作区内的具体文件路径。');
    const stat = await fs.lstat(workspaceRoot);
    return { workspaceRoot, realPath: workspaceRoot, relativePath: '', stat };
  }

  // Walk EVERY component from workspaceRoot downward and canonicalize each component (fail closed).
  let current = workspaceRoot;
  let lastReal = workspaceRoot;
  let lastStat = null;
  for (let i = 0; i < cleanParts.length; i++) {
    const segment = cleanParts[i];
    const isLeaf = i === cleanParts.length - 1;
    current = path.join(current, segment);
    let lst;
    try {
      lst = await fs.lstat(current);
    } catch (err) {
      if (err.code === 'ENOENT') {
        if (allowMissingLeaf && isLeaf) {
          const leafPath = path.join(lastReal, segment);
          if (!isPathInside(workspaceRoot, leafPath)) {
            throw toolError('ERR_PATH_ESCAPE', '目标路径超出了工作区目录边界。');
          }
          const relMissing = path.relative(workspaceRoot, leafPath).replaceAll('\\', '/');
          if (isSensitiveRelativePath(relMissing)) {
            throw toolError('ERR_SENSITIVE_FILE', `出于安全策略，已拒绝访问敏感文件或目录：${segment}`);
          }
          return {
            workspaceRoot,
            realPath: leafPath,
            relativePath: relMissing,
            stat: null,
          };
        }
        throw toolError('ERR_NOT_FOUND', `路径不存在：${cleanParts.slice(0, i + 1).join('/')}`);
      }
      throw toolError('ERR_FS_ACCESS', `无法访问路径：${err.message}`);
    }

    let realComponent;
    try {
      realComponent = await fs.realpath(current);
    } catch {
      throw toolError(
        lst.isSymbolicLink() ? 'ERR_SYMLINK_ESCAPE' : 'ERR_FS_ACCESS',
        `无法解析规范路径（可能为悬空链接或越界链接）：${cleanParts.slice(0, i + 1).join('/')}`,
      );
    }

    if (!isPathInside(workspaceRoot, realComponent)) {
      throw toolError('ERR_SYMLINK_ESCAPE', `检测到符号链接或目录联接越界逃逸工作区：${cleanParts.slice(0, i + 1).join('/')}`);
    }

    const relReal = path.relative(workspaceRoot, realComponent).replaceAll('\\', '/');
    if (relReal && isSensitiveRelativePath(relReal)) {
      throw toolError('ERR_SENSITIVE_FILE', `链接目标指向受保护的敏感文件或目录：${cleanParts.slice(0, i + 1).join('/')}`);
    }

    if (lst.isSymbolicLink()) {
      const realStat = await fs.lstat(realComponent).catch(() => null);
      if (!realStat || realStat.isSymbolicLink()) {
        throw toolError('ERR_SYMLINK_ESCAPE', `拒绝解析不受信任的链接组件：${segment}`);
      }
      lastStat = realStat;
    } else {
      lastStat = lst;
    }
    lastReal = realComponent;

    if (!isLeaf && !lastStat.isDirectory()) {
      throw toolError('ERR_NOT_DIRECTORY', `上级路径不是目录：${cleanParts.slice(0, i + 1).join('/')}`);
    }
  }

  const finalReal = await fs.realpath(current);
  if (!isPathInside(workspaceRoot, finalReal)) {
    throw toolError('ERR_SYMLINK_ESCAPE', '目标规范路径已离开工作区边界。');
  }
  const finalRel = path.relative(workspaceRoot, finalReal).replaceAll('\\', '/');
  if (finalRel && isSensitiveRelativePath(finalRel)) {
    throw toolError('ERR_SENSITIVE_FILE', '目标规范路径指向受保护的敏感文件或目录。');
  }
  const finalStat = await fs.lstat(finalReal);
  return {
    workspaceRoot,
    realPath: finalReal,
    relativePath: finalRel,
    stat: finalStat,
  };
}

/**
 * Truncate a UTF-8 string cleanly so its encoded byte length does not exceed `maxBytes`
 * without splitting multi-byte UTF-8 sequences or surrogate pairs.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, bytes: number, truncated: boolean }}
 */
function truncateUtf8(text, maxBytes) {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) {
    return { text, bytes: totalBytes, truncated: false };
  }
  const buf = Buffer.from(text, 'utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  if (end > 0) {
    const lead = buf[end];
    const seqLen = (lead & 0x80) === 0 ? 1
      : (lead & 0xe0) === 0xc0 ? 2
        : (lead & 0xf0) === 0xe0 ? 3
          : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (end + seqLen <= maxBytes) {
      end += seqLen;
    }
  }
  const sliced = buf.subarray(0, end).toString('utf8');
  return { text: sliced, bytes: Buffer.byteLength(sliced, 'utf8'), truncated: true };
}

/**
 * Detect whether a buffer looks like binary data (contains NUL bytes in prefix).
 * @param {Buffer} buffer
 * @returns {boolean}
 */
function isBinaryBuffer(buffer) {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/**
 * Clamp positive integer options safely within `[1, hardMax]`.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} hardMax
 * @returns {number}
 */
function clampPositiveInt(value, fallback, hardMax) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw toolError('ERR_INVALID_PARAM', '数值参数必须是正整数。');
  }
  return Math.min(value, hardMax);
}

/**
 * Read a UTF-8 text file (or line range) directly inside `workspacePath` using streaming
 * `StringDecoder('utf8')` chunked line scanning (supports pagination past 1 MiB cleanly,
 * rejects symlinks and hardlinks, and computes exact `endLine` and `truncated`).
 *
 * @param {{
 *   workspacePath: string,
 *   filePath: string,
 *   startLine?: number,
 *   endLine?: number | null,
 *   maxBytes?: number,
 * }} params
 * @returns {Promise<{
 *   path: string,
 *   content: string,
 *   startLine: number,
 *   endLine: number,
 *   totalLines: number,
 *   bytes: number,
 *   fileSize: number,
 *   truncated: boolean,
 * }>}
 */
export async function nativeReadFile({
  workspacePath,
  filePath,
  startLine = 1,
  endLine = null,
  maxBytes = DEFAULT_MAX_BYTES,
}) {
  const limitBytes = clampPositiveInt(maxBytes, DEFAULT_MAX_BYTES, HARD_MAX_BYTES);
  const start = clampPositiveInt(startLine, 1, 10_000_000);
  const end = endLine === null || endLine === undefined
    ? null
    : clampPositiveInt(endLine, start, 10_000_000);
  if (end !== null && end < start) {
    throw toolError('ERR_INVALID_PARAM', 'endLine 不能小于 startLine。');
  }

  const resolved = await resolveWorkspacePath(workspacePath, filePath, { allowRoot: false });
  if (!resolved.stat || !resolved.stat.isFile()) {
    throw toolError('ERR_NOT_FILE', `目标不是普通文件：${resolved.relativePath}`);
  }
  if (resolved.stat.nlink !== 1) {
    throw toolError('ERR_HARDLINK', `拒绝读取存在多个硬链接的文件：${resolved.relativePath}`);
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(resolved.realPath, openFlags);
  let fileSize = resolved.stat.size;
  let totalLines = 0;
  let selectedLinesCount = 0;
  let contentParts = [];
  let contentBytes = 0;
  let truncated = false;
  let reachedScanCap = false;

  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw toolError('ERR_NOT_FILE', `目标不是普通文件：${resolved.relativePath}`);
    }
    if (st.nlink !== 1) {
      throw toolError('ERR_HARDLINK', `拒绝读取存在多个硬链接的文件：${resolved.relativePath}`);
    }
    if (st.dev !== resolved.stat.dev || st.ino !== resolved.stat.ino) {
      throw toolError('ERR_FS_CONFLICT', `文件在打开期间发生变化，请重试：${resolved.relativePath}`);
    }
    fileSize = st.size;

    const decoder = new StringDecoder('utf8');
    const chunkBuf = Buffer.allocUnsafe(READ_STREAM_CHUNK_BYTES);
    let offset = 0;
    let firstChunkChecked = false;
    let carry = '';
    let hasAnyText = false;
    let budgetExhausted = false;
    const shouldKeepCounting = fileSize <= READ_EXACT_COUNT_MAX_BYTES;

    const pushLine = rawLine => {
      totalLines++;
      if (totalLines < start) return;
      if (end !== null && totalLines > end) return;

      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (budgetExhausted) {
        truncated = true;
        return;
      }

      const sepBytes = selectedLinesCount > 0 ? 1 : 0;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (contentBytes + sepBytes + lineBytes <= limitBytes) {
        if (sepBytes) contentParts.push('\n');
        contentParts.push(line);
        contentBytes += sepBytes + lineBytes;
        selectedLinesCount++;
        return;
      }

      // Line overflows remaining byte budget: include longest valid UTF-8 prefix if room exists.
      truncated = true;
      budgetExhausted = true;
      const remaining = limitBytes - contentBytes - sepBytes;
      if (remaining > 0) {
        const sliced = truncateUtf8(line, remaining);
        if (sliced.bytes > 0) {
          if (sepBytes) contentParts.push('\n');
          contentParts.push(sliced.text);
          contentBytes += sepBytes + sliced.bytes;
          selectedLinesCount++;
        }
      }
    };

    while (offset < READ_HARD_SCAN_BYTES) {
      const toRead = Math.min(READ_STREAM_CHUNK_BYTES, READ_HARD_SCAN_BYTES - offset);
      const { bytesRead } = await handle.read(chunkBuf, 0, toRead, offset);
      if (!bytesRead) break;
      const slice = chunkBuf.subarray(0, bytesRead);
      if (!firstChunkChecked) {
        firstChunkChecked = true;
        if (isBinaryBuffer(slice)) {
          throw toolError('ERR_BINARY_FILE', `文件为二进制格式，无法作为文本读取：${resolved.relativePath}`);
        }
      }
      offset += bytesRead;
      hasAnyText = true;

      const decoded = carry + decoder.write(slice);
      let lineStart = 0;
      let nl = decoded.indexOf('\n', lineStart);
      while (nl !== -1) {
        pushLine(decoded.slice(lineStart, nl));
        lineStart = nl + 1;
        if (budgetExhausted && !shouldKeepCounting) break;
        if (end !== null && totalLines >= end && !shouldKeepCounting) break;
        nl = decoded.indexOf('\n', lineStart);
      }
      carry = decoded.slice(lineStart);

      if ((budgetExhausted || (end !== null && totalLines >= end)) && !shouldKeepCounting) {
        if (budgetExhausted) truncated = true;
        break;
      }
    }

    if (offset >= READ_HARD_SCAN_BYTES && offset < fileSize) {
      reachedScanCap = true;
    }

    if (!reachedScanCap && (!budgetExhausted || shouldKeepCounting) && (end === null || totalLines < end || shouldKeepCounting)) {
      const tail = carry + decoder.end();
      if (hasAnyText) {
        // Mirror `fullText.split(/\r?\n/)`: a trailing newline produces a final empty line only when file is non-empty.
        if (tail.length > 0 || totalLines > 0) {
          pushLine(tail);
        }
      }
    } else if (reachedScanCap && (end === null || end > totalLines)) {
      truncated = true;
    }
  } finally {
    await handle.close();
  }

  const content = contentParts.join('');
  const bytes = Buffer.byteLength(content, 'utf8');
  const actualStartLine = selectedLinesCount > 0 ? start : Math.min(start, Math.max(1, totalLines));
  const actualEndLine = selectedLinesCount > 0
    ? actualStartLine + selectedLinesCount - 1
    : actualStartLine;

  return {
    path: resolved.relativePath,
    content,
    startLine: actualStartLine,
    endLine: actualEndLine,
    totalLines,
    bytes,
    fileSize,
    truncated,
  };
}

/**
 * List files and subdirectories inside `workspacePath` without following symlinks or exposing sensitive files.
 * Sorts deterministically BEFORE truncating and gracefully skips unreadable nested directories.
 *
 * @param {{
 *   workspacePath: string,
 *   dirPath?: string,
 *   maxEntries?: number,
 *   recursive?: boolean,
 * }} params
 * @returns {Promise<{
 *   path: string,
 *   entries: Array<{ name: string, path: string, type: 'file' | 'directory', size: number | null }>,
 *   totalReturned: number,
 *   truncated: boolean,
 * }>}
 */
export async function nativeListDir({
  workspacePath,
  dirPath = '',
  maxEntries = DEFAULT_MAX_ENTRIES,
  recursive = false,
}) {
  const limit = clampPositiveInt(maxEntries, DEFAULT_MAX_ENTRIES, HARD_MAX_ENTRIES);
  const resolved = await resolveWorkspacePath(workspacePath, dirPath, { allowRoot: true });
  if (!resolved.stat || !resolved.stat.isDirectory()) {
    throw toolError('ERR_NOT_DIRECTORY', `目标不是目录：${resolved.relativePath || '.'}`);
  }

  if (!recursive) {
    let dirItems;
    try {
      dirItems = await fs.readdir(resolved.realPath, { withFileTypes: true });
    } catch (err) {
      throw toolError('ERR_FS_ACCESS', `无法读取目录内容：${err.message}`);
    }
    const collected = [];
    for (const item of dirItems) {
      if (isSensitiveFileName(item.name)) continue;
      const childAbs = path.join(resolved.realPath, item.name);
      const childRel = resolved.relativePath ? `${resolved.relativePath}/${item.name}` : item.name;
      let st;
      try {
        st = await fs.lstat(childAbs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (!st.isDirectory() && !st.isFile()) continue;
      const type = st.isDirectory() ? 'directory' : 'file';
      collected.push({
        name: item.name,
        path: childRel,
        type,
        size: type === 'file' ? st.size : null,
      });
    }
    collected.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const truncated = collected.length > limit;
    const entries = truncated ? collected.slice(0, limit) : collected;
    return {
      path: resolved.relativePath,
      entries,
      totalReturned: entries.length,
      truncated,
    };
  }

  const entries = [];
  let truncated = false;

  /**
   * @param {string} absDir
   * @param {string} relDir
   */
  async function walk(absDir, relDir) {
    let dirItems;
    try {
      dirItems = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      if (isSensitiveFileName(item.name)) continue;
      if (DEFAULT_SKIP_DIRS.has(item.name.toLowerCase())) continue;

      const childAbs = path.join(absDir, item.name);
      const childRel = relDir ? `${relDir}/${item.name}` : item.name;
      let st;
      try {
        st = await fs.lstat(childAbs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (!st.isDirectory() && !st.isFile()) continue;

      if (entries.length >= limit) {
        truncated = true;
        return;
      }

      const type = st.isDirectory() ? 'directory' : 'file';
      entries.push({
        name: item.name,
        path: childRel,
        type,
        size: type === 'file' ? st.size : null,
      });

      if (type === 'directory') {
        await walk(childAbs, childRel);
        if (truncated) return;
      }
    }
  }

  await walk(resolved.realPath, resolved.relativePath);
  entries.sort((a, b) => a.path.localeCompare(b.path));

  return {
    path: resolved.relativePath,
    entries,
    totalReturned: entries.length,
    truncated,
  };
}

/**
 * Compile a hardened cross-platform glob expression (`*`, `**`, `?`, `{a,b}`) into a RegExp.
 * Collapses redundant wildcard runs, bounds wildcard & brace complexity, and escapes regex metacharacters.
 * @param {string} glob
 * @returns {{ re: RegExp, matchFullPath: boolean }}
 */
function compileGlob(glob) {
  if (typeof glob !== 'string' || !glob.trim() || glob.length > 256 || /[\x00-\x1f\x7f]/.test(glob)) {
    throw toolError('ERR_INVALID_PARAM', 'glob 模式无效。');
  }
  let normalized = glob.trim().replaceAll('\\', '/');
  if (normalized.includes('..') || normalized.startsWith('/')) {
    throw toolError('ERR_INVALID_PARAM', 'glob 模式不能包含越界路径或绝对路径。');
  }
  // Collapse redundant wildcard runs (e.g. `*****` -> `**`, `/**/**/` -> `/**/`) to prevent backtracking.
  normalized = normalized.replace(/\*{3,}/g, '**').replace(/(?:\/\*\*){2,}/g, '/**');

  const matchFullPath = normalized.includes('/');
  let wildcardCount = 0;
  let braceCount = 0;
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      wildcardCount++;
      if (wildcardCount > 8) {
        throw toolError('ERR_INVALID_PARAM', 'glob 模式通配符过多，请简化匹配表达式。');
      }
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      wildcardCount++;
      if (wildcardCount > 8) {
        throw toolError('ERR_INVALID_PARAM', 'glob 模式通配符过多，请简化匹配表达式。');
      }
      out += '[^/]';
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i + 1);
      if (close > i + 1) {
        braceCount++;
        const rawGroup = normalized.slice(i + 1, close);
        if (braceCount > 4 || rawGroup.includes('{')) {
          throw toolError('ERR_INVALID_PARAM', 'glob 花括号分组过于复杂。');
        }
        const rawAlts = rawGroup.split(',');
        if (rawAlts.length > 16) {
          throw toolError('ERR_INVALID_PARAM', 'glob 花括号分支数量超出上限。');
        }
        const alts = rawAlts.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        out += `(?:${alts.join('|')})`;
        i = close;
      } else {
        out += '\\{';
      }
    } else if (/[.+^$|()[\]\\]/.test(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  out += '$';
  const flags = process.platform === 'win32' ? 'i' : '';
  try {
    return { re: new RegExp(out, flags), matchFullPath };
  } catch (err) {
    throw toolError('ERR_INVALID_PARAM', `glob 模式编译失败：${err.message}`);
  }
}

/**
 * Guard against catastrophic backtracking (ReDoS) in user-supplied search regexes.
 * Rejects backreferences, excessive length, deeply nested groups, and quantified groups
 * that contain inner quantifiers or alternations.
 * @param {string} pattern
 */
function assertSafeSearchRegex(pattern) {
  if (pattern.length > MAX_SEARCH_REGEX_LEN) {
    throw toolError('ERR_UNSAFE_REGEX', `正则表达式长度不能超过 ${MAX_SEARCH_REGEX_LEN} 字符。`);
  }
  // Reject backreferences (NP-complete matching risk)
  if (/(?:^|[^\\])(?:\\\\)*\\(?:[1-9]|k<)/.test(pattern)) {
    throw toolError('ERR_UNSAFE_REGEX', '搜索正则表达式不支持反向引用。');
  }

  // Structural scan for nested quantifiers and quantified alternations
  const stack = [];
  let inCharClass = false;
  let unboundedRuns = 0;
  let lastAtomWild = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const escaped = pattern[i + 1];
      lastAtomWild = !inCharClass && Boolean(escaped && /[wWsSdDpP]/.test(escaped));
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        lastAtomWild = true;
      }
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      lastAtomWild = false;
      continue;
    }
    if (ch === '(') {
      if (stack.length >= 8) {
        throw toolError('ERR_UNSAFE_REGEX', '正则表达式括号嵌套层级过深。');
      }
      stack.push({ hasQuantifier: false, hasAlternation: false });
      lastAtomWild = false;
      continue;
    }
    if (ch === '|') {
      if (stack.length > 0) stack[stack.length - 1].hasAlternation = true;
      lastAtomWild = false;
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop();
      lastAtomWild = false;
      if (!frame) continue;
      // Check whether this closing group is itself followed by a repeating quantifier
      const next = pattern[i + 1];
      let groupRepeated = false;
      if (next === '+' || next === '*') {
        groupRepeated = true;
      } else if (next === '{') {
        const brace = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i + 1));
        if (brace) {
          const min = Number(brace[1]);
          const max = brace[2] === undefined ? min : (brace[2] === '' ? Infinity : Number(brace[2]));
          if (max > 1) groupRepeated = true;
        }
      }
      if (groupRepeated && (frame.hasQuantifier || frame.hasAlternation)) {
        throw toolError('ERR_UNSAFE_REGEX', '正则表达式包含高回溯风险的嵌套量词，请简化表达式。');
      }
      if (stack.length > 0 && (frame.hasQuantifier || groupRepeated)) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*') {
      if (stack.length > 0) stack[stack.length - 1].hasQuantifier = true;
      if (lastAtomWild) {
        unboundedRuns++;
        if (unboundedRuns > 3) {
          throw toolError('ERR_UNSAFE_REGEX', '正则表达式包含过多无界通配符，请简化表达式。');
        }
      }
      lastAtomWild = false;
      continue;
    }
    if (ch === '?') {
      // Treat `?` as a quantifier when not introducing a group modifier `(?:...)`, `(?=...)`, `(?<...)`
      if (pattern[i - 1] !== '(' && stack.length > 0) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      lastAtomWild = false;
      continue;
    }
    if (ch === '{') {
      const brace = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (brace) {
        const min = Number(brace[1]);
        const max = brace[2] === undefined ? min : (brace[2] === '' ? Infinity : Number(brace[2]));
        if (max > 1 && stack.length > 0) stack[stack.length - 1].hasQuantifier = true;
        if (max === Infinity && lastAtomWild) {
          unboundedRuns++;
          if (unboundedRuns > 3) {
            throw toolError('ERR_UNSAFE_REGEX', '正则表达式包含过多无界通配符，请简化表达式。');
          }
        }
        i += brace[0].length - 1;
        lastAtomWild = false;
        continue;
      }
    }
    lastAtomWild = ch === '.';
  }
}

/**
 * Format a line snippet centered around the matched column when the line exceeds `maxLen`.
 * @param {string} lineText
 * @param {number} column1Based
 * @param {number} [maxLen]
 * @returns {string}
 */
function formatMatchSnippet(lineText, column1Based, maxLen = 400) {
  if (lineText.length <= maxLen) return lineText;
  const idx = Math.max(0, column1Based - 1);
  const half = Math.floor(maxLen / 2);
  let start = Math.max(0, idx - half);
  let end = start + maxLen;
  if (end > lineText.length) {
    end = lineText.length;
    start = Math.max(0, end - maxLen);
  }
  const prefix = start > 0 ? '...' : '';
  const suffix = end < lineText.length ? '...' : '';
  return `${prefix}${lineText.slice(start, end)}${suffix}`;
}

/**
 * Read a file via `O_NOFOLLOW` FD with `handle.stat()` hardlink/identity verification and hard byte cap.
 * Returns `null` if file is missing, changed, hardlinked, non-regular, or exceeds `maxBytes`.
 * @param {string} filePath
 * @param {import('node:fs').Stats} expectedStat
 * @param {number} maxBytes
 * @returns {Promise<Buffer | null>}
 */
async function readSearchFileBounded(filePath, expectedStat, maxBytes) {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await fs.open(filePath, openFlags);
  } catch {
    return null;
  }
  try {
    const fstat = await handle.stat();
    if (
      !fstat.isFile()
      || fstat.nlink !== 1
      || fstat.dev !== expectedStat.dev
      || fstat.ino !== expectedStat.ino
      || fstat.size > maxBytes
    ) {
      return null;
    }
    const buf = Buffer.allocUnsafe(fstat.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return null;
    return buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Search workspace source files directly in Node.js (zero shell execution, skips sensitive files,
 * symlinks, hardlinks, and binaries, with ReDoS & time-budget protection).
 *
 * @param {{
 *   workspacePath: string,
 *   query: string,
 *   isRegex?: boolean,
 *   glob?: string | null,
 *   maxResults?: number,
 *   dirPath?: string,
 * }} params
 * @returns {Promise<{
 *   query: string,
 *   isRegex: boolean,
 *   glob: string | null,
 *   dirPath: string,
 *   matches: Array<{ path: string, line: number, column: number, text: string }>,
 *   totalMatches: number,
 *   filesSearched: number,
 *   truncated: boolean,
 * }>}
 */
export async function nativeSearchCode({
  workspacePath,
  query,
  isRegex = false,
  glob = null,
  maxResults = DEFAULT_MAX_SEARCH_RESULTS,
  dirPath = '',
}) {
  if (typeof query !== 'string' || !query.length || query.length > 1024) {
    throw toolError('ERR_INVALID_PARAM', '搜索关键词必须为 1–1024 字符的非空字符串。');
  }
  const limit = clampPositiveInt(maxResults, DEFAULT_MAX_SEARCH_RESULTS, HARD_MAX_SEARCH_RESULTS);
  const resolved = await resolveWorkspacePath(workspacePath, dirPath, { allowRoot: true });
  if (!resolved.stat || !resolved.stat.isDirectory()) {
    throw toolError('ERR_NOT_DIRECTORY', `搜索目录不是有效目录：${resolved.relativePath || '.'}`);
  }

  let regex = null;
  if (isRegex) {
    assertSafeSearchRegex(query);
    try {
      regex = new RegExp(query, 'u');
    } catch (err) {
      throw toolError('ERR_INVALID_REGEX', `正则表达式无效：${err.message}`);
    }
  }
  const compiledGlob = glob ? compileGlob(glob) : null;

  const matches = [];
  let filesSearched = 0;
  let filesBudgetUsed = 0;
  let truncated = false;
  const deadline = Date.now() + SEARCH_TIME_BUDGET_MS;

  /**
   * @param {string} absDir
   * @param {string} relDir
   */
  async function scanDir(absDir, relDir) {
    let dirItems;
    try {
      dirItems = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      if (Date.now() > deadline) {
        truncated = true;
        return;
      }
      if (isSensitiveFileName(item.name)) continue;
      if (DEFAULT_SKIP_DIRS.has(item.name.toLowerCase())) continue;

      const childAbs = path.join(absDir, item.name);
      const childRel = relDir ? `${relDir}/${item.name}` : item.name;
      let st;
      try {
        st = await fs.lstat(childAbs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;

      if (st.isDirectory()) {
        await scanDir(childAbs, childRel);
        if (truncated) return;
        continue;
      }

      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_SEARCH_FILE_BYTES) continue;

      if (compiledGlob) {
        const subject = compiledGlob.matchFullPath ? childRel : item.name;
        if (!compiledGlob.re.test(subject)) continue;
      }

      if (filesBudgetUsed >= MAX_SEARCH_FILES_SCANNED) {
        truncated = true;
        return;
      }
      filesBudgetUsed++;

      const raw = await readSearchFileBounded(childAbs, st, MAX_SEARCH_FILE_BYTES);
      if (!raw) continue;
      if (isBinaryBuffer(raw)) continue;

      filesSearched++;
      const text = raw.toString('utf8');
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if ((i & 0xff) === 0 && Date.now() > deadline) {
          truncated = true;
          return;
        }
        const fullLine = lines[i];
        const lineText = fullLine.length > MAX_SEARCH_LINE_CHARS
          ? fullLine.slice(0, MAX_SEARCH_LINE_CHARS)
          : fullLine;
        let col = -1;
        if (regex) {
          const hit = regex.exec(lineText);
          if (hit) col = hit.index + 1;
        } else {
          const idx = lineText.indexOf(query);
          if (idx !== -1) col = idx + 1;
        }
        if (col !== -1) {
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
          matches.push({
            path: childRel,
            line: i + 1,
            column: col,
            text: formatMatchSnippet(lineText, col, 400),
          });
        }
      }
    }
  }

  await scanDir(resolved.realPath, resolved.relativePath);

  return {
    query,
    isRegex: Boolean(isRegex),
    glob: glob ?? null,
    dirPath: resolved.relativePath,
    matches,
    totalMatches: matches.length,
    filesSearched,
    truncated,
  };
}

/**
 * Build an isolated read-only Git environment with POSIX `C` locale, system/global configs disabled,
 * optional locks disabled, and upward repository discovery above `workspaceRoot` blocked.
 * @param {string} workspaceRoot
 * @returns {Record<string, string>}
 */
function buildSafeGitEnv(workspaceRoot) {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(k) && typeof v === 'string') {
      clean[k] = v;
    }
  }
  clean.LC_ALL = 'C';
  clean.LANG = 'C';
  clean.LANGUAGE = 'C';
  clean.GIT_CONFIG_NOSYSTEM = '1';
  clean.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  clean.GIT_OPTIONAL_LOCKS = '0';
  clean.GIT_TERMINAL_PROMPT = '0';
  const parentDir = path.dirname(workspaceRoot);
  if (parentDir && parentDir !== workspaceRoot) {
    clean.GIT_CEILING_DIRECTORIES = parentDir;
  }
  return clean;
}

/**
 * Verify a candidate file inside a `.git` metadata directory (if present) is neither a symlink nor hardlinked.
 * @param {string} filePath
 * @param {{ mustBeFile?: boolean, maxBytes?: number }} [options]
 * @returns {Promise<import('node:fs').Stats | null>}
 */
async function assertSafeGitMetaEntry(filePath, { mustBeFile = true, maxBytes = MAX_GIT_CONFIG_BYTES } = {}) {
  const st = await fs.lstat(filePath).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!st) return null;
  if (st.isSymbolicLink()) {
    throw toolError('ERR_SYMLINK_ESCAPE', `Git 元数据条目为符号链接，已拒绝读取：${path.basename(filePath)}`);
  }
  if (mustBeFile) {
    if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) {
      throw toolError('ERR_UNSAFE_GIT_METADATA', `Git 元数据文件异常：${path.basename(filePath)}`);
    }
  }
  return st;
}

/**
 * Statically inspect a `.git/config` file and fail closed if it contains external command execution,
 * filter, pager, worktree redirection, or config-include directives.
 * @param {string} configPath
 */
async function assertSafeGitConfigFile(configPath) {
  const st = await assertSafeGitMetaEntry(configPath, { mustBeFile: true, maxBytes: MAX_GIT_CONFIG_BYTES });
  if (!st) return;

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(configPath, openFlags);
  let text;
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile() || fstat.nlink !== 1 || fstat.size > MAX_GIT_CONFIG_BYTES) {
      throw toolError('ERR_UNSAFE_GIT_METADATA', 'Git 配置文件类型或大小异常。');
    }
    const buf = Buffer.allocUnsafe(fstat.size);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    text = buf.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }

  if (text.startsWith('\uFEFF')) text = text.slice(1);

  const DANGEROUS_SECTIONS = new Set(['include', 'includeif', 'filter', 'pager']);
  const DANGEROUS_CORE_KEYS = new Set([
    'fsmonitor',
    'sshcommand',
    'pager',
    'worktree',
    'hookspath',
    'gitproxy',
    'askpass',
    'editor',
  ]);
  const DANGEROUS_DIFF_KEYS = new Set(['external', 'textconv', 'command', 'cachetextconv']);
  const DANGEROUS_MERGE_KEYS = new Set(['driver', 'tool']);
  const DANGEROUS_CREDENTIAL_KEYS = new Set(['helper']);
  const DANGEROUS_GLOBAL_KEYS = new Set([
    'textconv',
    'fsmonitor',
    'sshcommand',
    'clean',
    'smudge',
    'process',
    'external',
    'command',
    'driver',
    'helper',
    'worktree',
    'pager',
  ]);

  // Normalize backslash-newline continuations and parse line-by-line
  const unfolded = text.replace(/\\\r?\n/g, '');
  let section = '';
  for (const rawLine of unfolded.split(/\r?\n/)) {
    // Strip unquoted `#` or `;` comments
    let line = '';
    let inQuotes = false;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (ch === '\\' && inQuotes && i + 1 < rawLine.length) {
        line += ch + rawLine[++i];
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        line += ch;
        continue;
      }
      if (!inQuotes && (ch === '#' || ch === ';')) break;
      line += ch;
    }
    line = line.trim();
    if (!line) continue;

    // Parse section header(s) WITHOUT discarding any trailing `key = value` on the same line
    // (blocks `[core] fsmonitor = ...`, `[diff] external = ...`, and legacy dotted `[filter.evil]`).
    while (line.startsWith('[')) {
      const secMatch = /^\[([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*"|\s+[A-Za-z0-9._/-]+)?\]/.exec(line);
      if (!secMatch) {
        throw toolError('ERR_UNSAFE_GIT_CONFIG', 'Git 配置文件包含无法解析的节头，已拒绝执行。');
      }
      section = secMatch[1].split('.')[0].toLowerCase();
      if (DANGEROUS_SECTIONS.has(section)) {
        throw toolError('ERR_UNSAFE_GIT_CONFIG', `Git 配置包含高风险节 [${section}]，已拒绝自动执行。`);
      }
      line = line.slice(secMatch[0].length).trim();
    }
    if (!line) continue;

    const eq = line.indexOf('=');
    const key = (eq === -1 ? line : line.slice(0, eq)).trim().toLowerCase();
    if (!key) continue;

    if (section === 'core' && DANGEROUS_CORE_KEYS.has(key)) {
      throw toolError('ERR_UNSAFE_GIT_CONFIG', `Git 配置包含高风险键 core.${key}，已拒绝自动执行。`);
    }
    if (section === 'diff' && DANGEROUS_DIFF_KEYS.has(key)) {
      throw toolError('ERR_UNSAFE_GIT_CONFIG', `Git 配置包含高风险键 diff.${key}，已拒绝自动执行。`);
    }
    if (section === 'merge' && DANGEROUS_MERGE_KEYS.has(key)) {
      throw toolError('ERR_UNSAFE_GIT_CONFIG', `Git 配置包含高风险键 merge.${key}，已拒绝自动执行。`);
    }
    if (section === 'credential' && DANGEROUS_CREDENTIAL_KEYS.has(key)) {
      throw toolError('ERR_UNSAFE_GIT_CONFIG', `Git 配置包含高风险键 credential.${key}，已拒绝自动执行。`);
    }
    if (section === 'extensions' && key === 'worktreeconfig') {
      throw toolError('ERR_UNSAFE_GIT_CONFIG', 'Git 配置启用了 extensions.worktreeConfig，已拒绝自动执行。');
    }
    if (DANGEROUS_GLOBAL_KEYS.has(key)) {
      throw toolError('ERR_UNSAFE_GIT_CONFIG', `Git 配置包含高风险外部命令键 ${section}.${key}，已拒绝自动执行。`);
    }
  }
}

/**
 * Inspect and validate `.git` metadata (directory or `.git` file `gitdir:` worktree linkage)
 * and statically audit `.git/config` before invoking any read-only Git command.
 *
 * @param {string} workspaceRoot
 * @returns {Promise<{ hasGit: boolean, gitDir: string | null, commonDir: string | null }>}
 */
export async function inspectSafeGitRepository(workspaceRoot) {
  const dotGit = path.join(workspaceRoot, '.git');
  const st = await fs.lstat(dotGit).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!st) return { hasGit: false, gitDir: null, commonDir: null };

  if (st.isSymbolicLink()) {
    throw toolError('ERR_SYMLINK_ESCAPE', '项目 .git 为符号链接，已拒绝执行 Git 读取。');
  }

  let gitDir = null;
  let commonDir = null;

  if (st.isDirectory()) {
    const realGitDir = await fs.realpath(dotGit);
    if (!isPathInside(workspaceRoot, realGitDir)) {
      throw toolError('ERR_SYMLINK_ESCAPE', '项目 .git 目录规范路径越界，已拒绝执行 Git 读取。');
    }
    gitDir = realGitDir;
    commonDir = realGitDir;

    // A regular `.git` directory must not secretly redirect `commondir` outside workspaceRoot
    const commondirFile = path.join(gitDir, 'commondir');
    const cmSt = await assertSafeGitMetaEntry(commondirFile, { mustBeFile: true, maxBytes: 4096 });
    if (cmSt) {
      const relCommon = (await fs.readFile(commondirFile, 'utf8')).trim();
      if (!relCommon || /[\x00-\x1f\x7f]/.test(relCommon) || /^(?:\\\\|\/\/)/.test(relCommon)) {
        throw toolError('ERR_UNSAFE_GIT_METADATA', 'Git commondir 内容无效。');
      }
      const targetCommon = path.resolve(gitDir, relCommon);
      const realCommon = await fs.realpath(targetCommon).catch(() => null);
      if (!realCommon || !isPathInside(workspaceRoot, realCommon)) {
        throw toolError('ERR_UNSAFE_GIT_METADATA', 'Git commondir 指向工作区外部，已拒绝执行。');
      }
      commonDir = realCommon;
    }
  } else if (st.isFile()) {
    if (st.nlink !== 1 || st.size > 4096) {
      throw toolError('ERR_UNSAFE_GIT_METADATA', '项目 .git 文件异常，已拒绝执行 Git 读取。');
    }
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await fs.open(dotGit, openFlags);
    let rawContent;
    try {
      const fstat = await handle.stat();
      if (!fstat.isFile() || fstat.nlink !== 1 || fstat.size > 4096) {
        throw toolError('ERR_UNSAFE_GIT_METADATA', '项目 .git 文件状态异常。');
      }
      const buf = Buffer.allocUnsafe(fstat.size);
      const { bytesRead } = await handle.read(buf, 0, fstat.size, 0);
      rawContent = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }

    const match = /^gitdir:\s*([^\r\n]+?)\s*(?:\r?\n)?$/.exec(rawContent);
    if (!match) {
      throw toolError('ERR_UNSAFE_GIT_METADATA', '项目 .git 文件格式无效，无法解析 gitdir。');
    }
    const gitdirSpec = match[1];
    if (/[\x00-\x1f\x7f]/.test(gitdirSpec) || /^(?:\\\\|\/\/)/.test(gitdirSpec)) {
      throw toolError('ERR_UNSAFE_GIT_METADATA', '项目 .git gitdir 包含非法路径或 UNC 共享。');
    }

    const candidateGitDir = path.isAbsolute(gitdirSpec)
      ? path.resolve(gitdirSpec)
      : path.resolve(workspaceRoot, gitdirSpec);

    const gdLst = await fs.lstat(candidateGitDir).catch(() => null);
    if (!gdLst || gdLst.isSymbolicLink() || !gdLst.isDirectory()) {
      throw toolError('ERR_UNSAFE_GIT_METADATA', '项目 .git 指向的 gitdir 不存在或为符号链接。');
    }
    const realGitDir = await fs.realpath(candidateGitDir).catch(() => null);
    if (!realGitDir || !sameCanonicalPath(candidateGitDir, realGitDir)) {
      throw toolError('ERR_SYMLINK_ESCAPE', '项目 .git gitdir 路径经过符号链接重定向，已拒绝执行。');
    }

    if (isPathInside(workspaceRoot, realGitDir)) {
      gitDir = realGitDir;
      commonDir = realGitDir;
    } else {
      // Allow ONLY verified bidirectional Git worktree linkage (`<repo>/.git/worktrees/<name>`).
      const worktreesParent = path.dirname(realGitDir);
      const mainGitDir = path.dirname(worktreesParent);
      if (path.basename(worktreesParent).toLowerCase() !== 'worktrees' || path.basename(mainGitDir).toLowerCase() !== '.git') {
        throw toolError('ERR_UNSAFE_GIT_METADATA', '外部 .git gitdir 不是合法的工作树管理目录，已拒绝执行。');
      }
      const mainGitLst = await fs.lstat(mainGitDir).catch(() => null);
      const realMainGitDir = await fs.realpath(mainGitDir).catch(() => null);
      if (!mainGitLst || mainGitLst.isSymbolicLink() || !mainGitLst.isDirectory() || !realMainGitDir || !sameCanonicalPath(mainGitDir, realMainGitDir)) {
        throw toolError('ERR_SYMLINK_ESCAPE', '主仓库 .git 目录存在符号链接重定向，已拒绝执行。');
      }

      // Verify back-pointer `<realGitDir>/gitdir` points back to `<workspaceRoot>/.git`
      const backPtrFile = path.join(realGitDir, 'gitdir');
      const backSt = await assertSafeGitMetaEntry(backPtrFile, { mustBeFile: true, maxBytes: 4096 });
      if (!backSt) {
        throw toolError('ERR_UNSAFE_GIT_METADATA', '工作树缺少反向 gitdir 校验文件，已拒绝执行。');
      }
      const backTargetRaw = (await fs.readFile(backPtrFile, 'utf8')).trim();
      const backTargetAbs = path.isAbsolute(backTargetRaw)
        ? path.resolve(backTargetRaw)
        : path.resolve(realGitDir, backTargetRaw);
      const realBackTarget = await fs.realpath(backTargetAbs).catch(() => null);
      const realDotGit = await fs.realpath(dotGit).catch(() => null);
      if (!realBackTarget || !realDotGit || !sameCanonicalPath(realBackTarget, realDotGit)) {
        throw toolError('ERR_UNSAFE_GIT_METADATA', '工作树双向归属校验失败，已拒绝执行。');
      }

      // Verify `commondir` (if present) points strictly to `mainGitDir`
      const commondirFile = path.join(realGitDir, 'commondir');
      const cmSt = await assertSafeGitMetaEntry(commondirFile, { mustBeFile: true, maxBytes: 4096 });
      if (cmSt) {
        const cmRaw = (await fs.readFile(commondirFile, 'utf8')).trim();
        if (!cmRaw || /[\x00-\x1f\x7f]/.test(cmRaw) || /^(?:\\\\|\/\/)/.test(cmRaw)) {
          throw toolError('ERR_UNSAFE_GIT_METADATA', '工作树 commondir 内容无效。');
        }
        const cmTarget = path.resolve(realGitDir, cmRaw);
        const realCm = await fs.realpath(cmTarget).catch(() => null);
        if (!realCm || !sameCanonicalPath(realCm, realMainGitDir)) {
          throw toolError('ERR_UNSAFE_GIT_METADATA', '工作树 commondir 与主仓库 .git 不一致，已拒绝执行。');
        }
      }

      gitDir = realGitDir;
      commonDir = realMainGitDir;
    }
  } else {
    throw toolError('ERR_UNSAFE_GIT_METADATA', '项目 .git 条目类型异常。');
  }

  // Verify critical metadata files are not symlinks and audit config + config.worktree files statically
  await assertSafeGitMetaEntry(path.join(gitDir, 'HEAD'), { mustBeFile: true, maxBytes: 4096 });
  await assertSafeGitMetaEntry(path.join(gitDir, 'commondir'), { mustBeFile: true, maxBytes: 4096 });
  await assertSafeGitConfigFile(path.join(gitDir, 'config'));
  await assertSafeGitConfigFile(path.join(gitDir, 'config.worktree'));
  if (commonDir && !sameCanonicalPath(commonDir, gitDir)) {
    await assertSafeGitConfigFile(path.join(commonDir, 'config'));
    await assertSafeGitConfigFile(path.join(commonDir, 'config.worktree'));
  }

  return { hasGit: true, gitDir, commonDir };
}

/**
 * Execute a hardened read-only git command with explicit `--git-dir`/`--work-tree`,
 * disabled hooks/fsmonitor/pager/ext-diff/textconv, and POSIX `C` locale.
 *
 * @param {string} workspaceRoot
 * @param {{ hasGit: boolean, gitDir: string | null, commonDir: string | null }} gitInfo
 * @param {string[]} args
 * @param {{ maxBuffer?: number }} [options]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function execSafeGit(workspaceRoot, gitInfo, args, { maxBuffer = 8 * 1024 * 1024 } = {}) {
  const safeArgs = ['--no-pager'];
  if (gitInfo?.hasGit && gitInfo.gitDir) {
    safeArgs.push(`--git-dir=${gitInfo.gitDir}`, `--work-tree=${workspaceRoot}`, '-c', `core.worktree=${workspaceRoot}`);
  }
  safeArgs.push(
    '-c', 'core.hooksPath=nonexistent-hooks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', 'core.quotepath=false',
    '-c', 'core.pager=cat',
    '-c', 'diff.external=',
    '-c', 'diff.noprefix=false',
    '-c', 'diff.mnemonicPrefix=false',
    ...args,
  );
  return new Promise((resolve, reject) => {
    execFile('git', safeArgs, {
      cwd: workspaceRoot,
      env: buildSafeGitEnv(workspaceRoot),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout: stdout ?? '', stderr: stderr ?? '' }));
      } else {
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      }
    });
  });
}

/**
 * Return structured Git working-tree status for `workspacePath` using locale-independent
 * `--porcelain=v2 --branch -z` with hooks, fsmonitor, and unsafe configs strictly blocked.
 *
 * @param {{ workspacePath: string }} params
 * @returns {Promise<{
 *   isGitRepo: boolean,
 *   branch: string | null,
 *   upstream: string | null,
 *   ahead: number,
 *   behind: number,
 *   clean: boolean,
 *   entries: Array<{ path: string, index: string, worktree: string, status: string, originalPath?: string }>,
 *   staged: string[],
 *   unstaged: string[],
 *   untracked: string[],
 * }>}
 */
export async function nativeGitStatus({ workspacePath }) {
  const workspaceRoot = await resolveWorkspaceRoot(workspacePath);
  const gitInfo = await inspectSafeGitRepository(workspaceRoot);

  if (!gitInfo.hasGit) {
    return {
      isGitRepo: false,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      clean: true,
      entries: [],
      staged: [],
      unstaged: [],
      untracked: [],
    };
  }

  let stdout;
  try {
    ({ stdout } = await execSafeGit(workspaceRoot, gitInfo, ['status', '--porcelain=v2', '--branch', '-z']));
  } catch (err) {
    const msg = String(err.stderr || err.message || '');
    if (err.code === 128 && /not a git repository/i.test(msg)) {
      return {
        isGitRepo: false,
        branch: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        clean: true,
        entries: [],
        staged: [],
        unstaged: [],
        untracked: [],
      };
    }
    throw toolError('ERR_GIT_FAILED', `读取 Git 状态失败：${msg.slice(0, 300)}`);
  }

  const records = stdout.split('\0');
  let branch = null;
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  const entries = [];
  const staged = [];
  const unstaged = [];
  const untracked = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.startsWith('# ')) {
      if (rec.startsWith('# branch.head ')) {
        const headName = rec.slice('# branch.head '.length).trim();
        branch = headName === '(detached)' ? 'HEAD (detached)' : headName;
      } else if (rec.startsWith('# branch.upstream ')) {
        upstream = rec.slice('# branch.upstream '.length).trim() || null;
      } else if (rec.startsWith('# branch.ab ')) {
        const ab = /^\+(\d+)\s+-(\d+)$/.exec(rec.slice('# branch.ab '.length).trim());
        if (ab) {
          ahead = Number(ab[1]);
          behind = Number(ab[2]);
        }
      }
      continue;
    }

    if (rec.startsWith('? ')) {
      const filePath = rec.slice(2);
      entries.push({ path: filePath, index: '?', worktree: '?', status: '??' });
      untracked.push(filePath);
      continue;
    }

    if (rec.startsWith('1 ') || rec.startsWith('2 ') || rec.startsWith('u ')) {
      const kind = rec[0];
      const xy = rec.slice(2, 4);
      const index = xy[0] === '.' ? ' ' : xy[0];
      const worktree = xy[1] === '.' ? ' ' : xy[1];

      // Porcelain v2 fixed space-separated header fields before path:
      // type 1: 8 fields (`1 XY sub mH mI mW hH hI <path>`)
      // type 2: 9 fields (`2 XY sub mH mI mW hH hI Xscore <path>\0<origPath>`)
      // type u: 10 fields (`u XY sub m1 m2 m3 mW h1 h2 h3 <path>`)
      const headerFieldCount = kind === '1' ? 8 : kind === '2' ? 9 : 10;
      let pos = 0;
      let spaces = 0;
      while (pos < rec.length && spaces < headerFieldCount) {
        if (rec[pos] === ' ') spaces++;
        pos++;
      }
      const filePath = rec.slice(pos);
      if (!filePath) continue;

      const entry = {
        path: filePath,
        index,
        worktree,
        status: `${index}${worktree}`,
      };
      if (kind === '2') {
        const originalPath = records[++i];
        if (originalPath) entry.originalPath = originalPath;
      }
      entries.push(entry);

      if (index !== ' ' && index !== '?') staged.push(filePath);
      if (worktree !== ' ' && worktree !== '?') unstaged.push(filePath);
    }
  }

  return {
    isGitRepo: true,
    branch,
    upstream,
    ahead,
    behind,
    clean: entries.length === 0,
    entries,
    staged,
    unstaged,
    untracked,
  };
}

/**
 * Unescape a Git C-quoted path string (e.g. `"a/\344\270\255\346\226\207.txt"` or `"a/foo \"bar\".txt"`).
 * @param {string} raw
 * @returns {string | null}
 */
function unescapeGitCString(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return null;
  const inner = raw.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
      continue;
    }
    const next = inner[++i];
    if (next === undefined) return null;
    if (next === 'n') bytes.push(0x0a);
    else if (next === 'r') bytes.push(0x0d);
    else if (next === 't') bytes.push(0x09);
    else if (next === 'b') bytes.push(0x08);
    else if (next === 'f') bytes.push(0x0c);
    else if (next === 'a') bytes.push(0x07);
    else if (next === 'v') bytes.push(0x0b);
    else if (next === '"' || next === '\\') bytes.push(next.charCodeAt(0));
    else if (/[0-3]/.test(next) && /^[0-7]{2}/.test(inner.slice(i + 1, i + 3))) {
      const oct = next + inner.slice(i + 1, i + 3);
      bytes.push(Number.parseInt(oct, 8));
      i += 2;
    } else {
      return null;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Parse a `diff --git <aPath> <bPath>` header line supporting both unquoted and C-quoted tokens
 * (including paths containing spaces). Returns `null` if the header cannot be parsed cleanly.
 * @param {string} headerLine
 * @returns {{ pathA: string, pathB: string } | null}
 */
function parseGitDiffHeaderLine(headerLine) {
  if (!headerLine.startsWith('diff --git ')) return null;
  const rest = headerLine.slice('diff --git '.length);
  if (!rest) return null;

  /**
   * Read a single C-quoted token starting at `startIdx`.
   * @param {number} startIdx
   * @returns {{ value: string, nextIdx: number } | null}
   */
  const readQuoted = startIdx => {
    if (rest[startIdx] !== '"') return null;
    let i = startIdx + 1;
    while (i < rest.length) {
      if (rest[i] === '\\') { i += 2; continue; }
      if (rest[i] === '"') {
        const value = unescapeGitCString(rest.slice(startIdx, i + 1));
        return value === null ? null : { value, nextIdx: i + 1 };
      }
      i++;
    }
    return null;
  };

  let rawA = null;
  let rawB = null;

  if (rest.startsWith('"')) {
    const first = readQuoted(0);
    if (!first || rest[first.nextIdx] !== ' ') return null;
    rawA = first.value;
    const secondPart = rest.slice(first.nextIdx + 1);
    if (secondPart.startsWith('"')) {
      const second = readQuoted(first.nextIdx + 1);
      if (!second || second.nextIdx !== rest.length) return null;
      rawB = second.value;
    } else {
      rawB = secondPart;
    }
  } else {
    // First token unquoted; second token may be quoted (` "b/...`) or unquoted (` b/...`)
    const quotedBIdx = rest.indexOf(' "b/');
    if (quotedBIdx !== -1 && rest.endsWith('"')) {
      const second = readQuoted(quotedBIdx + 1);
      if (second && second.nextIdx === rest.length) {
        rawA = rest.slice(0, quotedBIdx);
        rawB = second.value;
      }
    }
    if (rawA === null || rawB === null) {
      // Find split points at ` b/` — prefer identical `pathA === pathB` (handles spaces in filenames cleanly).
      const candidates = [];
      let searchFrom = 2;
      while (searchFrom < rest.length) {
        const sep = rest.indexOf(' b/', searchFrom);
        if (sep === -1) break;
        const aTok = rest.slice(0, sep);
        const bTok = rest.slice(sep + 1);
        if (aTok.startsWith('a/') && bTok.startsWith('b/')) {
          candidates.push({ aTok, bTok });
        }
        searchFrom = sep + 3;
      }
      if (!candidates.length) return null;
      const exact = candidates.find(c => c.aTok.slice(2) === c.bTok.slice(2));
      const chosen = exact ?? (candidates.length === 1 ? candidates[0] : null);
      if (!chosen) return null;
      rawA = chosen.aTok;
      rawB = chosen.bTok;
    }
  }

  if (!rawA?.startsWith('a/') || !rawB?.startsWith('b/')) return null;
  const pathA = rawA.slice(2);
  const pathB = rawB.slice(2);
  if (!pathA || !pathB) return null;
  return { pathA, pathB };
}

/**
 * Extract any extra header paths (`rename from`, `rename to`, `copy from`, `copy to`, `---`, `+++`)
 * before the first `@@` hunk so renames/copies touching sensitive files are also redacted.
 * @param {string} chunk
 * @returns {string[]}
 */
function extractDiffMetadataPaths(chunk) {
  const paths = [];
  for (const line of chunk.split(/\r?\n/)) {
    if (line.startsWith('@@ ')) break;
    for (const prefix of ['rename from ', 'rename to ', 'copy from ', 'copy to ']) {
      if (line.startsWith(prefix)) {
        const raw = line.slice(prefix.length).trim();
        const unquoted = raw.startsWith('"') ? unescapeGitCString(raw) : raw;
        if (unquoted) paths.push(unquoted);
      }
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      if (raw === '/dev/null') continue;
      const unquoted = raw.startsWith('"') ? unescapeGitCString(raw) : raw;
      if (unquoted) {
        paths.push(unquoted.startsWith('a/') || unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted);
      }
    }
  }
  return paths;
}

/**
 * Redact unified diff sections belonging to sensitive files (fail-closed: any chunk whose
 * `diff --git` header cannot be parsed into valid `a/` and `b/` paths is also redacted).
 * @param {string} rawDiff
 * @returns {{ diff: string, redactedFiles: string[] }}
 */
export function redactSensitiveDiffSections(rawDiff) {
  if (!rawDiff) return { diff: '', redactedFiles: [] };
  const chunks = rawDiff.split(/(?=^diff --git )/m);
  const kept = [];
  const redactedFiles = [];

  for (const chunk of chunks) {
    if (!chunk) continue;
    const firstNl = chunk.indexOf('\n');
    const firstLine = (firstNl === -1 ? chunk : chunk.slice(0, firstNl)).replace(/\r$/, '');
    const parsed = parseGitDiffHeaderLine(firstLine);
    // FAIL CLOSED: never pass through unparseable diff chunks!
    if (!parsed) {
      redactedFiles.push('[unparsed-diff-section]');
      continue;
    }
    const extraPaths = extractDiffMetadataPaths(chunk);
    const allPaths = [parsed.pathA, parsed.pathB, ...extraPaths];
    if (allPaths.some(p => isSensitiveRelativePath(p))) {
      redactedFiles.push(parsed.pathB);
      continue;
    }
    kept.push(chunk);
  }
  return { diff: kept.join(''), redactedFiles };
}

/**
 * Return read-only Git unified diff for `workspacePath` (unstaged or staged, optionally scoped to one file,
 * including deleted tracked files). Blocks hooks, fsmonitor, external diff drivers, textconv filters,
 * unsafe `.git/config`, workspace escapes, and sensitive files.
 *
 * @param {{
 *   workspacePath: string,
 *   staged?: boolean,
 *   filePath?: string | null,
 *   maxBytes?: number,
 * }} params
 * @returns {Promise<{
 *   staged: boolean,
 *   filePath: string | null,
 *   diff: string,
 *   bytes: number,
 *   truncated: boolean,
 *   redactedFiles: string[],
 * }>}
 */
export async function nativeGitDiff({
  workspacePath,
  staged = false,
  filePath = null,
  maxBytes = DEFAULT_MAX_BYTES,
}) {
  const limitBytes = clampPositiveInt(maxBytes, DEFAULT_MAX_BYTES, HARD_MAX_BYTES);
  const workspaceRoot = await resolveWorkspaceRoot(workspacePath);
  const gitInfo = await inspectSafeGitRepository(workspaceRoot);
  if (!gitInfo.hasGit) {
    throw toolError('ERR_GIT_FAILED', '当前工作区不是有效的 Git 仓库。');
  }

  let normalizedFile = null;
  if (filePath !== null && filePath !== undefined && filePath !== '') {
    const resolved = await resolveWorkspacePath(workspaceRoot, filePath, { allowRoot: false, allowMissingLeaf: true });
    normalizedFile = resolved.relativePath;
  }

  const args = [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
  ];
  if (staged) args.push('--cached');
  if (normalizedFile) args.push('--', normalizedFile);

  let stdout;
  try {
    ({ stdout } = await execSafeGit(workspaceRoot, gitInfo, args, { maxBuffer: Math.max(limitBytes * 2, 8 * 1024 * 1024) }));
  } catch (err) {
    const msg = String(err.stderr || err.message || '');
    throw toolError('ERR_GIT_FAILED', `读取 Git Diff 失败：${msg.slice(0, 300)}`);
  }

  const { diff: filtered, redactedFiles } = redactSensitiveDiffSections(stdout);
  const bounded = truncateUtf8(filtered, limitBytes);

  return {
    staged: Boolean(staged),
    filePath: normalizedFile,
    diff: bounded.text,
    bytes: bounded.bytes,
    truncated: bounded.truncated,
    redactedFiles,
  };
}

/**
 * Frozen descriptors for all main-process built-in read-only workspace tools.
 * @type {ReadonlyArray<{
 *   name: string,
 *   description: string,
 *   readOnly: true,
 *   inputSchema: object,
 * }>}
 */
export const NATIVE_READONLY_TOOLS = Object.freeze([
  Object.freeze({
    name: 'read_file',
    description: 'Read a UTF-8 text file (or line slice) inside the workspace without spawning a shell.',
    readOnly: true,
    inputSchema: Object.freeze({
      type: 'object',
      required: ['workspacePath', 'filePath'],
      properties: {
        workspacePath: { type: 'string' },
        filePath: { type: 'string' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
        maxBytes: { type: 'integer', minimum: 1, maximum: HARD_MAX_BYTES },
      },
    }),
  }),
  Object.freeze({
    name: 'list_dir',
    description: 'List non-sensitive files and directories inside the workspace without following symlinks.',
    readOnly: true,
    inputSchema: Object.freeze({
      type: 'object',
      required: ['workspacePath'],
      properties: {
        workspacePath: { type: 'string' },
        dirPath: { type: 'string' },
        maxEntries: { type: 'integer', minimum: 1, maximum: HARD_MAX_ENTRIES },
        recursive: { type: 'boolean' },
      },
    }),
  }),
  Object.freeze({
    name: 'search_code',
    description: 'Search text or regex across non-sensitive workspace files directly in Node.js.',
    readOnly: true,
    inputSchema: Object.freeze({
      type: 'object',
      required: ['workspacePath', 'query'],
      properties: {
        workspacePath: { type: 'string' },
        query: { type: 'string' },
        isRegex: { type: 'boolean' },
        glob: { type: 'string' },
        maxResults: { type: 'integer', minimum: 1, maximum: HARD_MAX_SEARCH_RESULTS },
        dirPath: { type: 'string' },
      },
    }),
  }),
  Object.freeze({
    name: 'git_status',
    description: 'Inspect repository branch and working-tree status with hooks and fsmonitor disabled.',
    readOnly: true,
    inputSchema: Object.freeze({
      type: 'object',
      required: ['workspacePath'],
      properties: {
        workspacePath: { type: 'string' },
      },
    }),
  }),
  Object.freeze({
    name: 'git_diff',
    description: 'Inspect unstaged or staged Git diffs with hooks, ext-diff, textconv, and sensitive files blocked.',
    readOnly: true,
    inputSchema: Object.freeze({
      type: 'object',
      required: ['workspacePath'],
      properties: {
        workspacePath: { type: 'string' },
        staged: { type: 'boolean' },
        filePath: { type: 'string' },
        maxBytes: { type: 'integer', minimum: 1, maximum: HARD_MAX_BYTES },
      },
    }),
  }),
]);

const TOOL_HANDLERS = Object.freeze({
  read_file: nativeReadFile,
  nativeReadFile,
  list_dir: nativeListDir,
  nativeListDir,
  search_code: nativeSearchCode,
  nativeSearchCode,
  git_status: nativeGitStatus,
  nativeGitStatus,
  git_diff: nativeGitDiff,
  nativeGitDiff,
});

/**
 * Unified dispatcher for all built-in main-process read-only workspace tools.
 * @param {string} name
 * @param {Record<string, any>} params
 * @returns {Promise<any>}
 */
export async function runNativeReadOnlyTool(name, params = {}) {
  if (typeof name !== 'string' || !Object.hasOwn(TOOL_HANDLERS, name)) {
    throw toolError('ERR_UNKNOWN_TOOL', `不支持的内置只读工具：${String(name)}`);
  }
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw toolError('ERR_INVALID_PARAM', '工具参数必须是普通对象。');
  }
  return TOOL_HANDLERS[name](params);
}
