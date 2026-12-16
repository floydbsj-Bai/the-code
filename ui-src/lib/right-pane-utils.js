// 右侧多标签内容生态纯函数工具：友好错误转译、本地回环地址安全校验、轻量纯 JS 语法高亮与文件徽标。

const IPC_PREFIX_RE = /^(?:Error invoking remote method ['"][^'"]+['"]:\s*)+/i;
const ERROR_PREFIX_RE = /^(?:[A-Za-z]*Error:\s*)+/;

export function stripIpcErrorPrefix(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  text = text.replace(IPC_PREFIX_RE, '').trim();
  text = text.replace(ERROR_PREFIX_RE, '').trim();
  // Drop stack trace lines if any accidentally slipped through
  const firstLine = text.split(/\r?\n/)[0]?.trim() || '';
  return firstLine;
}

export function formatFriendlyFileError(error, targetPath = '') {
  const code = typeof error === 'object' && error ? String(error.code || '') : '';
  const raw = typeof error === 'string' ? error : String(error?.message ?? error ?? '');
  const clean = stripIpcErrorPrefix(raw);
  const lower = `${code} ${raw}`.toLowerCase();

  if (
    code === 'ENOENT'
    || /\benoent\b/.test(lower)
    || lower.includes('no such file or directory')
    || lower.includes('文件已移动或删除')
    || lower.includes('目标路径不存在')
  ) {
    return {
      kind: 'missing',
      missing: true,
      title: '文件已移动或删除',
      detail: targetPath
        ? `原路径 ${targetPath} 下已找不到该文件，可能已被移动、重命名或删除。`
        : '原路径下已找不到该文件，可能已被移动、重命名或删除。',
    };
  }

  if (code === 'EACCES' || code === 'EPERM' || /\b(?:eacces|eperm)\b/.test(lower) || clean.includes('没有权限')) {
    return {
      kind: 'permission',
      missing: false,
      title: '没有权限读取该文件',
      detail: '当前系统账户无权读取该文件，请检查文件权限或在外部查看。',
    };
  }

  if (code === 'WORKSPACE_PROTECTED' || clean.includes('受保护')) {
    return {
      kind: 'protected',
      missing: false,
      title: '受保护文件不予预览',
      detail: '出于安全边界，凭据或系统配置目录不支持在此预览。',
    };
  }

  if (code === 'WORKSPACE_BINARY' || code === 'WORKSPACE_ENCODING' || clean.includes('二进制') || clean.includes('UTF-8')) {
    return {
      kind: 'binary',
      missing: false,
      title: '暂不支持文本预览',
      detail: '该文件为二进制或非 UTF-8 编码格式，可使用外部应用打开查看。',
    };
  }

  if (code === 'WORKSPACE_SIZE' || clean.includes('上限')) {
    return {
      kind: 'too-large',
      missing: false,
      title: '文件超出轻量预览上限',
      detail: clean || '文件体积较大，建议使用 VS Code 或外部编辑器打开查看。',
    };
  }

  if (code === 'WORKSPACE_SYMLINK' || code === 'WORKSPACE_OUTSIDE' || clean.includes('仅支持预览当前项目目录内') || clean.includes('已登记项目目录')) {
    return {
      kind: 'outside',
      missing: false,
      title: '无法预览工作区外文件',
      detail: clean || '仅支持预览当前已登记项目目录内的普通文件。',
    };
  }

  // Never leak raw English IPC/Node stack internals into formal UI
  const looksRawInternal = /invoke|remote method|lstat|realpath|syscall|stack|at\s+\w+\s+\(|\b(?:open|ebusy|eisdir|enotdir|enametoolong)\b/i.test(clean);
  return {
    kind: 'error',
    missing: false,
    title: '暂时无法预览该文件',
    detail: !clean || looksRawInternal ? '读取文件时遇到异常，请刷新重试或改用外部编辑器打开。' : clean,
  };
}

export function validateLocalWebPreviewUrl(rawInput, { blockedPorts = [] } = {}) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    return { ok: false, reason: '请输入本机预览地址，例如 http://127.0.0.1:5173' };
  }
  const withScheme = /^(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/.*)?$/i.test(trimmed)
    ? `http://${trimmed}`
    : trimmed;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, reason: '地址格式无效，请输入如 http://127.0.0.1:5173 的本机地址。' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, reason: '仅支持本机 HTTP 预览（http://127.0.0.1:* 或 http://localhost:*），不放行外网或文件协议。' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: '预览地址不允许包含认证凭据。' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return { ok: false, reason: '出于安全与内存边界，仅允许预览本机回环地址（127.0.0.1 / localhost），不支持打开外网。' };
  }
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: '本机端口号无效。' };
  }
  const blocked = (blockedPorts ?? []).filter(Number.isSafeInteger);
  if (blocked.includes(port)) {
    return { ok: false, reason: '该端口为 The Code 内部受限本地接口，不允许在网页预览中加载。' };
  }
  return { ok: true, url: parsed.href, host, port };
}

export function fileBadgeOf(filePath) {
  const clean = String(filePath ?? '').replace(/\\/g, '/');
  const base = clean.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : '';
  if (ext === '.md' || ext === '.markdown') return { label: 'MD', tone: 'md' };
  if (ext === '.html' || ext === '.htm' || ext === '.svg') return { label: ext.slice(1).toUpperCase(), tone: 'web' };
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp'].includes(ext)) return { label: ext.slice(1).toUpperCase().slice(0, 4), tone: 'img' };
  if (['.json', '.yaml', '.yml', '.toml'].includes(ext)) return { label: ext.slice(1).toUpperCase().slice(0, 4), tone: 'data' };
  if (ext) return { label: ext.slice(1).toUpperCase().slice(0, 4), tone: 'code' };
  return { label: 'FILE', tone: 'code' };
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const KEYWORDS = new Set([
  'import', 'export', 'from', 'default', 'function', 'async', 'await', 'return', 'const', 'let', 'var',
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally',
  'throw', 'new', 'class', 'extends', 'super', 'this', 'typeof', 'instanceof', 'in', 'of', 'void',
  'true', 'false', 'null', 'undefined', 'interface', 'type', 'enum', 'implements', 'public', 'private',
  'def', 'elif', 'lambda', 'with', 'as', 'pass', 'yield', 'None', 'True', 'False', 'fn', 'pub', 'struct',
  'impl', 'match', 'mut', 'use', 'mod', 'crate', 'package', 'func', 'defer', 'go', 'select', 'chan',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'JOIN', 'ORDER', 'BY',
]);

const TOKEN_RE = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][A-Za-z0-9_$]*\b)(?=\s*\()|(\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;

const MAX_HIGHLIGHT_LINE_CHARS = 4000;
const MAX_HIGHLIGHT_TOTAL_CHARS = 256 * 1024;

export function highlightCodeLine(line, { isPythonOrShell = false, isJson = false } = {}) {
  if (!line) return '&nbsp;';
  if (line.length > MAX_HIGHLIGHT_LINE_CHARS) return escapeHtml(line);
  let out = '';
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_RE.exec(line))) {
    const [full, comment, str, num, fnName, ident] = match;
    if (match.index > lastIndex) out += escapeHtml(line.slice(lastIndex, match.index));
    if (comment) {
      if (comment.startsWith('#') && !isPythonOrShell) {
        out += escapeHtml(full);
      } else {
        out += `<span class="tok-cm">${escapeHtml(comment)}</span>`;
      }
    } else if (str) {
      out += `<span class="${isJson ? 'tok-fn' : 'tok-str'}">${escapeHtml(str)}</span>`;
    } else if (num) {
      out += `<span class="tok-num">${escapeHtml(num)}</span>`;
    } else if (fnName) {
      if (KEYWORDS.has(fnName)) out += `<span class="tok-kw">${escapeHtml(fnName)}</span>`;
      else out += `<span class="tok-fn">${escapeHtml(fnName)}</span>`;
    } else if (ident) {
      if (KEYWORDS.has(ident)) out += `<span class="tok-kw">${escapeHtml(ident)}</span>`;
      else out += escapeHtml(ident);
    } else {
      out += escapeHtml(full);
    }
    lastIndex = TOKEN_RE.lastIndex;
  }
  if (lastIndex < line.length) out += escapeHtml(line.slice(lastIndex));
  return out || '&nbsp;';
}

export function highlightCodeLines(text, ext = '', maxHighlightedLines = 2500) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const lowerExt = String(ext ?? '').toLowerCase();
  const opts = {
    isPythonOrShell: ['.py', '.sh', '.bash', '.zsh', '.ps1', '.yaml', '.yml', '.toml', '.ini', '.conf'].includes(lowerExt),
    isJson: lowerExt === '.json',
  };
  let totalChars = 0;
  return lines.map((line, idx) => {
    totalChars += line.length;
    const withinBudget = idx < maxHighlightedLines && totalChars <= MAX_HIGHLIGHT_TOTAL_CHARS;
    return {
      number: idx + 1,
      html: withinBudget ? highlightCodeLine(line, opts) : (escapeHtml(line) || '&nbsp;'),
    };
  });
}

/**
 * Decode a Git-quoted path (with octal UTF-8 escapes) and strip leading `a/` or `b/`.
 * @param {string} raw
 * @returns {string}
 */
function unquoteGitDiffPath(raw) {
  let text = String(raw ?? '').trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    const inner = text.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (/[0-7]/.test(next) && /^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        const map = { n: 10, r: 13, t: 9, '\\': 92, '"': 34 };
        if (next in map) {
          bytes.push(map[next]);
          i += 1;
          continue;
        }
      }
      const encoded = new TextEncoder().encode(inner[i]);
      for (const byte of encoded) bytes.push(byte);
    }
    text = new TextDecoder('utf-8').decode(new Uint8Array(bytes));
  }
  return text.replace(/^[ab]\//, '');
}

const DIFF_GIT_HEADER_RE = /^diff --git (?:"a\/(?:\\.|[^"\\])*"|a\/.*?) ("b\/(?:\\.|[^"\\])*"|b\/.*)$/;
const DIFF_HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_META_PREFIX_RE = /^(?:diff |index |new file |deleted file |old mode |new mode |rename from |rename to |copy from |copy to |similarity index |dissimilarity index |Binary files |GIT binary patch)/;

/**
 * @typedef {object} ParsedDiffRow
 * @property {number} index
 * @property {string} file
 * @property {number | null} oldLine
 * @property {number | null} newLine
 * @property {'add' | 'delete' | 'context' | 'hunk' | 'meta'} type
 * @property {string} text
 * @property {boolean} quotable
 */

/**
 * Parse a unified git diff into rows with exact `file`, `oldLine`, `newLine`, `type`, and `text`
 * mappings for clickable line-range quoting.
 *
 * @param {string} diffText
 * @param {string} [defaultFile]
 * @returns {ParsedDiffRow[]}
 */
export function parseUnifiedDiffForQuote(diffText, defaultFile = '') {
  const normalized = String(diffText ?? '').replace(/\r\n/g, '\n');
  if (!normalized) return [];
  const rawLines = normalized.split('\n');
  if (rawLines.at(-1) === '') rawLines.pop();
  if (!rawLines.length) return [];

  /** @type {ParsedDiffRow[]} */
  const rows = [];
  let currentFile = String(defaultFile ?? '').replace(/\\/g, '/').trim();
  let pendingOldFile = '';
  let oldLine = null;
  let newLine = null;
  let inHunk = false;

  for (let index = 0; index < rawLines.length; index += 1) {
    const text = rawLines[index];

    const gitHeader = DIFF_GIT_HEADER_RE.exec(text);
    if (gitHeader) {
      inHunk = false;
      oldLine = null;
      newLine = null;
      pendingOldFile = '';
      currentFile = unquoteGitDiffPath(gitHeader[1]);
      rows.push({ index, file: currentFile, oldLine: null, newLine: null, type: 'meta', text, quotable: false });
      continue;
    }

    const hunk = DIFF_HUNK_RE.exec(text);
    if (hunk) {
      oldLine = Number.parseInt(hunk[1], 10);
      newLine = Number.parseInt(hunk[3], 10);
      inHunk = true;
      rows.push({ index, file: currentFile, oldLine: null, newLine: null, type: 'hunk', text, quotable: false });
      continue;
    }

    if (!inHunk) {
      if (text.startsWith('--- ')) {
        const rawPath = text.slice(4).split('\t')[0].trim();
        if (rawPath && rawPath !== '/dev/null') {
          pendingOldFile = unquoteGitDiffPath(rawPath);
          if (!currentFile) currentFile = pendingOldFile;
        }
        rows.push({ index, file: currentFile, oldLine: null, newLine: null, type: 'meta', text, quotable: false });
        continue;
      }
      if (text.startsWith('+++ ')) {
        const rawPath = text.slice(4).split('\t')[0].trim();
        if (rawPath && rawPath !== '/dev/null') {
          currentFile = unquoteGitDiffPath(rawPath);
        } else if (pendingOldFile) {
          currentFile = pendingOldFile;
        }
        rows.push({ index, file: currentFile, oldLine: null, newLine: null, type: 'meta', text, quotable: false });
        continue;
      }
      if (text.startsWith('rename to ')) {
        const renamed = unquoteGitDiffPath(text.slice(10));
        if (renamed) currentFile = renamed;
      }
      rows.push({ index, file: currentFile, oldLine: null, newLine: null, type: 'meta', text, quotable: false });
      continue;
    }

    // Inside a hunk
    if (text.startsWith('\\ No newline')) {
      rows.push({ index, file: currentFile, oldLine: null, newLine: null, type: 'meta', text, quotable: false });
      continue;
    }
    if (DIFF_META_PREFIX_RE.test(text)) {
      inHunk = false;
      oldLine = null;
      newLine = null;
      rows.push({ index, file: currentFile, oldLine: null, newLine: null, type: 'meta', text, quotable: false });
      continue;
    }
    if (text.startsWith('+')) {
      const assignedNew = newLine;
      if (newLine !== null) newLine += 1;
      rows.push({
        index,
        file: currentFile,
        oldLine: null,
        newLine: assignedNew,
        type: 'add',
        text,
        quotable: assignedNew !== null,
      });
      continue;
    }
    if (text.startsWith('-')) {
      const assignedOld = oldLine;
      if (oldLine !== null) oldLine += 1;
      rows.push({
        index,
        file: currentFile,
        oldLine: assignedOld,
        newLine: null,
        type: 'delete',
        text,
        quotable: assignedOld !== null,
      });
      continue;
    }
    if (text.startsWith(' ') || text === '') {
      const assignedOld = oldLine;
      const assignedNew = newLine;
      if (oldLine !== null) oldLine += 1;
      if (newLine !== null) newLine += 1;
      rows.push({
        index,
        file: currentFile,
        oldLine: assignedOld,
        newLine: assignedNew,
        type: 'context',
        text,
        quotable: assignedNew !== null || assignedOld !== null,
      });
      continue;
    }

    rows.push({ index, file: currentFile, oldLine: null, newLine: null, type: 'meta', text, quotable: false });
  }

  return rows;
}

/**
 * Build a `diff` composer quote payload from parsed diff rows and a row index range.
 *
 * @param {ParsedDiffRow[]} rows
 * @param {number} anchorIndex
 * @param {number} targetIndex
 * @param {string} [fallbackFile]
 * @returns {{ kind: 'diff', file: string, startLine?: number, endLine?: number, side: 'old' | 'new' | 'mixed', summary: string, snippet: string } | null}
 */
export function buildDiffRangeQuote(rows, anchorIndex, targetIndex, fallbackFile = '') {
  if (!Array.isArray(rows) || !rows.length) return null;
  const targetRow = rows[targetIndex];
  if (!targetRow || !targetRow.quotable) return null;

  const file = targetRow.file || String(fallbackFile ?? '').replace(/\\/g, '/').trim();
  const lo = Math.max(0, Math.min(anchorIndex, targetIndex));
  const hi = Math.min(rows.length - 1, Math.max(anchorIndex, targetIndex));

  const picked = [];
  for (let i = lo; i <= hi; i += 1) {
    const r = rows[i];
    if (!r || !r.quotable) continue;
    if (file && r.file && r.file !== file) continue;
    picked.push(r);
  }
  if (!picked.length) return null;

  const hasDelete = picked.some(r => r.type === 'delete');
  const hasNewOrContext = picked.some(r => r.type === 'add' || r.type === 'context');
  /** @type {'old' | 'new' | 'mixed'} */
  const side = hasDelete && !hasNewOrContext
    ? 'old'
    : (!hasDelete && hasNewOrContext ? 'new' : 'mixed');

  const newNums = picked.map(r => r.newLine).filter(n => Number.isInteger(n) && n > 0);
  const oldNums = picked.map(r => r.oldLine).filter(n => Number.isInteger(n) && n > 0);
  const deletedOnly = side === 'old';
  const nums = deletedOnly ? oldNums : (newNums.length ? newNums : oldNums);
  const startLine = nums.length ? Math.min(...nums) : undefined;
  const endLine = nums.length ? Math.max(...nums) : startLine;

  let summary = file || '改动片段';
  if (startLine) {
    const rangeStr = endLine && endLine !== startLine ? `${startLine}-${endLine}` : `${startLine}`;
    summary = `${file ? `${file}:` : 'L'}${rangeStr}${deletedOnly ? '（原行）' : ''}`;
  }

  const snippet = picked.map(r => r.text).join('\n');
  return {
    kind: 'diff',
    file,
    ...(startLine ? { startLine, endLine } : {}),
    side,
    summary,
    snippet,
  };
}

/**
 * Build a `code` composer quote payload for a 1-based line range of source text.
 *
 * @param {string} text
 * @param {string} file
 * @param {number} startLine
 * @param {number} [endLine]
 * @returns {{ kind: 'code', file: string, startLine: number, endLine: number, summary: string, snippet: string } | null}
 */
export function buildCodeRangeQuote(text, file, startLine, endLine = startLine) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (!lines.length) return null;
  const rawStart = Number.isInteger(startLine) ? startLine : 1;
  const rawEnd = Number.isInteger(endLine) ? endLine : rawStart;
  const s = Math.max(1, Math.min(lines.length, Math.min(rawStart, rawEnd)));
  const e = Math.max(s, Math.min(lines.length, Math.max(rawStart, rawEnd)));
  const cleanFile = String(file ?? '').replace(/\\/g, '/').trim();
  const rangeStr = s === e ? `${s}` : `${s}-${e}`;
  const summary = cleanFile ? `${cleanFile}:${rangeStr}` : `第 ${rangeStr} 行`;
  const snippet = lines.slice(s - 1, e).join('\n');
  return {
    kind: 'code',
    file: cleanFile,
    startLine: s,
    endLine: e,
    summary,
    snippet,
  };
}

/**
 * Build a cross-platform preview cache key for `(root, filePath)`.
 * Lowercases ONLY Windows-style paths (drive letter or UNC/backslash); preserves exact case on POSIX/Linux.
 *
 * @param {string} root
 * @param {string} filePath
 * @returns {string}
 */
export function normalizePreviewFileKey(root, filePath) {
  const cleanRoot = String(root ?? '').trim();
  const cleanFile = String(filePath ?? '').trim();
  if (!cleanRoot || !cleanFile) return '';
  const isWindowsPath = /^[A-Za-z]:[\\/]/.test(cleanRoot)
    || /^[A-Za-z]:[\\/]/.test(cleanFile)
    || /^\\\\[^\\]+\\/.test(cleanRoot)
    || cleanRoot.includes('\\');
  const normRoot = cleanRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const normFile = cleanFile.replace(/\\/g, '/').replace(/^\/+/, '');
  const key = `${normRoot}::${normFile}`;
  return isWindowsPath ? key.toLowerCase() : key;
}

/**
 * Deterministically reconstruct the pre-edit text from `currentText` and a clean unified diff.
 * Returns `null` if the file is newly added, binary, truncated, or any hunk fails exact line/count/EOF verification.
 *
 * @param {string} currentText
 * @param {string} diffText
 * @returns {string | null}
 */
export function reconstructBeforeTextFromDiff(currentText, diffText) {
  if (typeof currentText !== 'string' || typeof diffText !== 'string' || !diffText.trim()) return null;
  if (/^--- \/dev\/null$/m.test(diffText) || /^Binary files /m.test(diffText)) return null;

  const normCurrent = currentText.replace(/\r\n/g, '\n');
  const curHadEofNewline = normCurrent.endsWith('\n');
  const curLines = normCurrent === ''
    ? []
    : (curHadEofNewline ? normCurrent.slice(0, -1).split('\n') : normCurrent.split('\n'));

  const normDiff = diffText.replace(/\r\n/g, '\n');
  const diffLines = normDiff.split('\n');
  if (normDiff.endsWith('\n') && diffLines.at(-1) === '') diffLines.pop();

  /** @type {Array<{ oldStart: number, oldCount: number, newStart: number, newCount: number, entries: Array<{ op: '-' | '+' | ' ' | 'no-nl', text: string }> }>} */
  const hunks = [];
  let active = null;
  let seenGitFileHeader = 0;

  for (const line of diffLines) {
    if (line.startsWith('diff --git ')) {
      seenGitFileHeader += 1;
      if (seenGitFileHeader > 1 || active) return null; // multi-file diff not valid for single file
      continue;
    }
    const m = DIFF_HUNK_RE.exec(line);
    if (m) {
      active = {
        oldStart: Number.parseInt(m[1], 10),
        oldCount: m[2] === undefined ? 1 : Number.parseInt(m[2], 10),
        newStart: Number.parseInt(m[3], 10),
        newCount: m[4] === undefined ? 1 : Number.parseInt(m[4], 10),
        entries: [],
      };
      hunks.push(active);
      continue;
    }
    if (!active) continue;
    if (line.startsWith('\\ No newline')) {
      active.entries.push({ op: 'no-nl', text: '' });
    } else if (line.startsWith('-')) {
      active.entries.push({ op: '-', text: line.slice(1) });
    } else if (line.startsWith('+')) {
      active.entries.push({ op: '+', text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      active.entries.push({ op: ' ', text: line.slice(1) });
    } else if (line === '') {
      active.entries.push({ op: ' ', text: '' });
    } else {
      // Unexpected or truncated diff line inside a hunk
      return null;
    }
  }
  if (!hunks.length) return null;

  const outLines = [];
  let curIdx = 0;
  let oldNoNewline = false;
  let newNoNewline = false;
  let hunkCoversNewEof = false;

  for (const hunk of hunks) {
    if (hunk.newCount > 0 && hunk.newStart < 1) return null;
    if (hunk.oldCount > 0 && hunk.oldStart < 1) return null;
    // Once a side has already been marked with `\ No newline at end of file`, no further content for that side may appear.
    if (oldNoNewline && hunk.oldCount > 0) return null;
    if (newNoNewline && hunk.newCount > 0) return null;

    // For zero-length new range (`+newStart,0`, pure deletion), deleted lines belong immediately AFTER line `newStart`.
    const targetIdx = hunk.newCount === 0 ? hunk.newStart : (hunk.newStart - 1);
    if (targetIdx < curIdx || targetIdx > curLines.length) return null;
    if ((oldNoNewline || newNoNewline) && targetIdx > curIdx) return null;
    // Deleting trailing lines after a surviving line that lacks `\n` requires that surviving line to appear in the hunk.
    if (curLines.length > 0 && !curHadEofNewline && hunk.newCount === 0 && targetIdx === curLines.length) return null;

    while (curIdx < targetIdx) {
      outLines.push(curLines[curIdx]);
      curIdx += 1;
    }

    const expectedOutBefore = hunk.oldCount === 0 ? hunk.oldStart : (hunk.oldStart - 1);
    if (outLines.length !== expectedOutBefore) return null;

    let consumedNew = 0;
    let producedOld = 0;
    let lastOp = null;

    for (const entry of hunk.entries) {
      if (entry.op === 'no-nl') {
        if (lastOp === '-') {
          if (oldNoNewline) return null;
          oldNoNewline = true;
        } else if (lastOp === '+') {
          if (newNoNewline) return null;
          newNoNewline = true;
        } else if (lastOp === ' ') {
          if (oldNoNewline || newNoNewline) return null;
          oldNoNewline = true;
          newNoNewline = true;
        } else {
          return null;
        }
        lastOp = null;
      } else if (entry.op === '-') {
        if (oldNoNewline) return null;
        outLines.push(entry.text);
        producedOld += 1;
        lastOp = '-';
      } else if (entry.op === '+') {
        if (newNoNewline) return null;
        if (curIdx >= curLines.length || curLines[curIdx] !== entry.text) return null;
        curIdx += 1;
        consumedNew += 1;
        lastOp = '+';
      } else {
        if (oldNoNewline || newNoNewline) return null;
        if (curIdx >= curLines.length || curLines[curIdx] !== entry.text) return null;
        outLines.push(entry.text);
        curIdx += 1;
        consumedNew += 1;
        producedOld += 1;
        lastOp = ' ';
      }
    }

    if (consumedNew !== hunk.newCount || producedOld !== hunk.oldCount) return null;
    if (curLines.length > 0 && consumedNew > 0 && curIdx === curLines.length) {
      hunkCoversNewEof = true;
    }
  }

  // An EOF `\ No newline` marker is invalid if unchanged trailing lines still remain after the last hunk.
  if ((oldNoNewline || newNoNewline) && curIdx < curLines.length) return null;

  // Bidirectional EOF check against currentText's actual trailing newline state.
  if (newNoNewline && (curHadEofNewline || curLines.length === 0)) return null;
  if (hunkCoversNewEof && !curHadEofNewline && !newNoNewline) return null;

  while (curIdx < curLines.length) {
    outLines.push(curLines[curIdx]);
    curIdx += 1;
  }

  let oldHadEofNewline;
  if (outLines.length === 0) {
    oldHadEofNewline = false;
  } else if (oldNoNewline) {
    oldHadEofNewline = false;
  } else if (newNoNewline) {
    oldHadEofNewline = true;
  } else if (curLines.length === 0) {
    oldHadEofNewline = true;
  } else {
    oldHadEofNewline = curHadEofNewline;
  }

  const reconstructed = outLines.length
    ? outLines.join('\n') + (oldHadEofNewline ? '\n' : '')
    : '';
  return reconstructed === normCurrent ? null : reconstructed;
}

/**
 * Bounded LRU request-token tracker for async checks (e.g. git-before baseline reconstruction).
 * Prevents a cancelled/stale request's late callback from clearing or completing a newer request on the same key.
 *
 * @param {number} [maxSize]
 */
export function createTokenizedCheckTracker(maxSize = 24) {
  /** @type {Map<string, { status: 'pending' | 'completed', token: number }>} */
  const map = new Map();
  let nextToken = 1;

  const setBounded = (key, entry) => {
    if (map.has(key)) map.delete(key);
    map.set(key, entry);
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  };

  return {
    /**
     * Start a tracked check for `key`. Returns a unique token or `null` if already pending/completed.
     * @param {string} key
     * @returns {number | null}
     */
    begin(key) {
      const existing = map.get(key);
      if (existing && (existing.status === 'pending' || existing.status === 'completed')) {
        return null;
      }
      const token = nextToken++;
      setBounded(key, { status: 'pending', token });
      return token;
    },

    /**
     * Mark `key` completed ONLY if the stored pending entry still matches `token`.
     * @param {string} key
     * @param {number} token
     * @returns {boolean}
     */
    complete(key, token) {
      const cur = map.get(key);
      if (!cur || cur.status !== 'pending' || cur.token !== token) return false;
      setBounded(key, { status: 'completed', token });
      return true;
    },

    /**
     * Clear pending entry for `key` ONLY if the stored pending entry still matches `token`.
     * @param {string} key
     * @param {number} token
     * @returns {boolean}
     */
    cancel(key, token) {
      const cur = map.get(key);
      if (!cur || cur.status !== 'pending' || cur.token !== token) return false;
      map.delete(key);
      return true;
    },

    /**
     * Evict all entries whose keys start with `prefix`.
     * @param {string} prefix
     * @returns {number}
     */
    evictPrefix(prefix) {
      let removed = 0;
      for (const k of [...map.keys()]) {
        if (k.startsWith(prefix)) {
          map.delete(k);
          removed += 1;
        }
      }
      return removed;
    },

    /** Clear all tracked entries. */
    clear() {
      map.clear();
    },

    /**
     * Inspect current entry for `key`.
     * @param {string} key
     * @returns {{ status: 'pending' | 'completed', token: number } | undefined}
     */
    get(key) {
      return map.get(key);
    },

    /** @returns {number} */
    size() {
      return map.size;
    },
  };
}

export const AUTO_PREVIEW_RETRY_DELAYS_MS = Object.freeze([1200, 2500]);

/**
 * Run an auto-preview existence probe with bounded delayed retries when the file has not yet
 * landed on disk. Automatically stops after `retryDelaysMs` are exhausted and cleans up timers on cancel.
 *
 * @param {{
 *   probe: () => Promise<any>,
 *   isDismissed?: () => boolean,
 *   onReady: (res: any) => void,
 *   onRelease?: () => void,
 *   retryDelaysMs?: readonly number[],
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 * }} options
 * @returns {() => void} Cancel function that clears pending retry timers and releases in-flight state
 */
export function runBoundedAutoPreviewProbe({
  probe,
  isDismissed = () => false,
  onReady,
  onRelease,
  retryDelaysMs = AUTO_PREVIEW_RETRY_DELAYS_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let cancelled = false;
  let released = false;
  let retryTimer = null;
  let retryIndex = 0;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  };

  const releaseOnce = () => {
    if (!released) {
      released = true;
      onRelease?.();
    }
  };

  const scheduleNextOrStop = () => {
    if (cancelled || isDismissed()) {
      clearRetryTimer();
      releaseOnce();
      return;
    }
    if (retryIndex < retryDelaysMs.length) {
      const delay = retryDelaysMs[retryIndex];
      retryIndex += 1;
      retryTimer = setTimer(() => {
        retryTimer = null;
        void executeAttempt();
      }, delay);
      return;
    }
    releaseOnce();
  };

  const executeAttempt = () => {
    if (cancelled || isDismissed()) {
      clearRetryTimer();
      releaseOnce();
      return;
    }
    let promise;
    try {
      promise = Promise.resolve(probe());
    } catch (err) {
      promise = Promise.reject(err);
    }
    promise
      .then(res => {
        if (cancelled || isDismissed()) {
          clearRetryTimer();
          releaseOnce();
          return;
        }
        if (res && !res.missing) {
          clearRetryTimer();
          releaseOnce();
          onReady(res);
          return;
        }
        scheduleNextOrStop();
      })
      .catch(() => {
        if (cancelled || isDismissed()) {
          clearRetryTimer();
          releaseOnce();
          return;
        }
        scheduleNextOrStop();
      });
  };

  executeAttempt();

  return () => {
    cancelled = true;
    clearRetryTimer();
    releaseOnce();
  };
}
