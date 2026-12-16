/**
 * Cross-platform fail-closed project approval verifier.
 *
 * Approves verified in-workspace file changes (when not `readOnly`) and strictly
 * allowlisted cross-platform read-only inspection commands (`Get-Content`,
 * `Get-ChildItem`, `cat`, `head`, `tail`, `ls`, `dir`, non-recursive file-scoped
 * `rg`/`grep`/`findstr`, hardened read-only `git` queries, and runtime version checks)
 * while strictly blocking writes, redirection, pipelines, shell injection, POSIX
 * backslash escapes, wildcard expansion, symlink/path escapes, sensitive credential/secret
 * files (including backup variants), unsafe `.git/config`, and elevated/network permissions.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertNoLinks } from '../profile-store.mjs';
import { inspectSafeGitRepository, isSensitiveFileName } from '../v3/native-tools.mjs';

const sensitive = /(?:^|[._-])(?:env|credential[s]?|auth|secrets?|token[s]?|password[s]?|id_rsa|id_dsa|id_ecdsa|id_ed25519|npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials|pem|p12|pfx|ppk|keystore|jks|kdbx|key)(?:[._-]|$)|^\.(?:git|codex|codex-switcher|ssh|aws|azure|gnupg|kube|docker|config)$|^\.?thecode-json-|^(?:daemon|local-bridge)\.json(?:\.(?:bak|tmp|old|orig|backup|swp)|~)*$/i;
const device = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const contentCounts = new Set(['-totalcount', '-head', '-first', '-tail', '-readcount']);
const listSwitches = new Set(['-name', '-file', '-directory']);

const POSIX_ALLOWED_SHELLS = new Set([
  '/bin/sh',
  '/bin/bash',
  '/bin/zsh',
  '/usr/bin/sh',
  '/usr/bin/bash',
  '/usr/bin/zsh',
]);

const VERSION_ONLY_TOOLS = new Set([
  'node',
  'npm',
  'python',
  'python3',
  'rustc',
  'cargo',
]);

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/^~:@+-]{1,200}$/;
const SAFE_GIT_FORMAT_RE = /^[A-Za-z0-9 %,:._/@()+-]{1,128}$/;
const GIT_HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/**
 * Check whether a single path segment is sensitive across both approval and native-tools rules.
 * @param {string} part
 * @returns {boolean}
 */
function isSensitiveSegment(part) {
  if (typeof part !== 'string') return true;
  if (!part || part === '.') return false;
  return sensitive.test(part) || isSensitiveFileName(part);
}

/**
 * Check whether `target` stays inside `root`.
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
const relativeInside = (root, target) => {
  const cmpRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const cmpTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const relative = path.relative(cmpRoot, cmpTarget);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !relative.startsWith('../');
};

/**
 * Verify a candidate file or directory target stays inside `root` (and outside private `runtime` except `runtime/workspace`),
 * contains no symlink/junction components, and matches no sensitive filename rules.
 * @param {string} root
 * @param {string} runtime
 * @param {string} cwd
 * @param {string} input
 * @param {{ directory?: boolean, list?: boolean, missing?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
async function safeTarget(root, runtime, cwd, input, { directory = false, list = false, missing = false } = {}) {
  if (typeof input !== 'string' || !input || /[\x00-\x1f*?%$`<>&|;()[\]{}~]/.test(input)
      || /^[\\/]{2}/.test(input) || /^[a-z]:[^\\/]/i.test(input)) return false;
  const components = input.replace(/^[a-z]:/i, '').split(/[\\/]/);
  if (components.some(part => part === '..' || /[:"]/.test(part)
        || (part !== '.' && /[. ]$/.test(part)) || device.test(part) || isSensitiveSegment(part))) return false;
  const target = path.resolve(cwd, input);
  if (!relativeInside(root, target) || (relativeInside(runtime, target) && !relativeInside(path.join(runtime, 'workspace'), target))) return false;
  await assertNoLinks(target);
  const info = await fs.lstat(target).catch(error => {
    if (error.code === 'ENOENT' && missing) return null;
    throw error;
  });
  if (!info) return true;
  const real = await fs.realpath(target);
  if (!relativeInside(root, real) || path.relative(root, real).split(path.sep).filter(Boolean).some(part => isSensitiveSegment(part))
      || (relativeInside(runtime, real) && !relativeInside(path.join(runtime, 'workspace'), real))) return false;
  return ((directory || list) && info.isDirectory()) || (!directory && info.isFile() && info.nlink === 1);
}

/**
 * PowerShell comma-aware tokenizer (preserves existing Get-Content / Get-ChildItem semantics).
 * @param {string} text
 * @returns {string[] | null}
 */
function readTokens(text) {
  const tokens = [];
  const pattern = /(?:[ \t]+|(,)|('[^']+'|"[^"]+"|[^ \t,'"]+))/gy;
  let previousWord = false;
  while (pattern.lastIndex < text.length) {
    const token = pattern.exec(text);
    if (!token || (previousWord && token[2])) return null;
    if (token[1] || token[2]) tokens.push(token[0]);
    previousWord = Boolean(token[2]);
  }
  return tokens;
}

/**
 * Quote-aware shell argument tokenizer for cross-platform read-only commands.
 * Rejects unmatched quotes, adjacent concatenated quotes, and embedded quotes inside unquoted tokens.
 * @param {string} text
 * @returns {Array<{ value: string, quoted: boolean }> | null}
 */
function tokenizeArgs(text) {
  const tokens = [];
  let i = 0;
  const len = text.length;
  while (i < len) {
    while (i < len && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i >= len) break;
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const close = text.indexOf(quote, i + 1);
      if (close === -1) return null;
      const value = text.slice(i + 1, close);
      i = close + 1;
      if (i < len && text[i] !== ' ' && text[i] !== '\t') return null;
      tokens.push({ value, quoted: true });
    } else {
      const start = i;
      while (i < len && text[i] !== ' ' && text[i] !== '\t') {
        if (text[i] === "'" || text[i] === '"') return null;
        i++;
      }
      tokens.push({ value: text.slice(start, i), quoted: false });
    }
  }
  return tokens;
}

/**
 * Verify a Windows full-path System32 PowerShell executable path (rejecting short names and UNC paths).
 * @param {string} exe
 * @returns {boolean}
 */
function isAllowedWindowsPowerShell(exe) {
  const trimmed = String(exe ?? '').trim();
  if (!trimmed || trimmed.startsWith('\\\\')) return false;
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const fullShell = path.win32.normalize(path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')).toLowerCase();
  return path.win32.normalize(trimmed).toLowerCase() === fullShell;
}

/**
 * Verify an exact verified absolute POSIX shell path (rejecting bare `sh`/`bash`/`zsh`).
 * @param {string} exe
 * @returns {boolean}
 */
function isAllowedPosixShell(exe) {
  const trimmed = String(exe ?? '').trim();
  return POSIX_ALLOWED_SHELLS.has(trimmed);
}

/**
 * Unwrap an explicit verified system shell wrapper (full-path Windows PowerShell `-Command`,
 * or full-path POSIX shell `-c`) or normalize direct argv arrays / command strings.
 *
 * All string-form commands are marked `wrapped: true` because engines may pass string commands
 * through a shell; ONLY non-shell `Array.isArray(rawCommand)` inputs are `wrapped: false`.
 *
 * @param {string | string[]} rawCommand
 * @returns {{
 *   kind: 'string',
 *   text: string,
 *   wrapped: true,
 *   shellKind: 'powershell' | 'posix' | 'none',
 * } | {
 *   kind: 'argv',
 *   argv: string[],
 *   wrapped: false,
 *   shellKind: 'none',
 * } | null}
 */
function unwrapCommandInput(rawCommand) {
  const safeWrapperFlags = new Set(['-nologo', '-noprofile', '-noninteractive']);

  if (Array.isArray(rawCommand)) {
    if (rawCommand.length === 0 || rawCommand.length > 64 || !rawCommand.every(part => typeof part === 'string')) return null;
    const head = rawCommand[0];
    if (isAllowedWindowsPowerShell(head)) {
      if (rawCommand.length < 3) return null;
      let i = 1;
      while (i < rawCommand.length - 1 && safeWrapperFlags.has(rawCommand[i].toLowerCase())) i++;
      if (rawCommand[i]?.toLowerCase() !== '-command' || i !== rawCommand.length - 2) return null;
      return { kind: 'string', text: rawCommand[i + 1], wrapped: true, shellKind: 'powershell' };
    }
    if (isAllowedPosixShell(head)) {
      if (rawCommand.length !== 3 || rawCommand[1] !== '-c') return null;
      return { kind: 'string', text: rawCommand[2], wrapped: true, shellKind: 'posix' };
    }
    // Reject short shell names or arbitrary shell wrappers in argv form (e.g. powershell.exe, pwsh.exe, cmd.exe, sh, bash).
    const lowerHead = path.basename(head).toLowerCase();
    if (['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'cmd', 'cmd.exe', 'sh', 'bash', 'zsh', 'fish'].includes(lowerHead)) {
      return null;
    }
    return { kind: 'argv', argv: rawCommand, wrapped: false, shellKind: 'none' };
  }

  if (typeof rawCommand !== 'string' || !rawCommand.length || rawCommand.length > 4096 || /[\r\n]/.test(rawCommand)) return null;
  const command = rawCommand.trim();
  if (!command) return null;

  const shellMatch = command.match(/^(?:"([^"]+)"|([^\s"']+))\s+(.*)$/);
  if (shellMatch) {
    const exe = shellMatch[1] ?? shellMatch[2];
    const restRaw = shellMatch[3].trim();
    if (isAllowedWindowsPowerShell(exe)) {
      let rest = restRaw;
      while (true) {
        const flagMatch = rest.match(/^(-(?:NoLogo|NoProfile|NonInteractive))\s+(.*)$/i);
        if (!flagMatch) break;
        rest = flagMatch[2].trim();
      }
      const cmdMatch = rest.match(/^-Command\s+(.*)$/i);
      if (!cmdMatch) return null;
      const body = cmdMatch[1].trim();
      if ((body.startsWith('"') && body.endsWith('"') && body.length >= 2 && !body.slice(1, -1).includes('"'))
          || (body.startsWith("'") && body.endsWith("'") && body.length >= 2 && !body.slice(1, -1).includes("'"))) {
        return { kind: 'string', text: body.slice(1, -1), wrapped: true, shellKind: 'powershell' };
      }
      return { kind: 'string', text: body, wrapped: true, shellKind: 'powershell' };
    }
    if (isAllowedPosixShell(exe)) {
      const cMatch = restRaw.match(/^-c\s+(.*)$/);
      if (!cMatch) return null;
      const body = cMatch[1].trim();
      if ((body.startsWith('"') && body.endsWith('"') && body.length >= 2 && !body.slice(1, -1).includes('"'))
          || (body.startsWith("'") && body.endsWith("'") && body.length >= 2 && !body.slice(1, -1).includes("'"))) {
        return { kind: 'string', text: body.slice(1, -1), wrapped: true, shellKind: 'posix' };
      }
      return { kind: 'string', text: body, wrapped: true, shellKind: 'posix' };
    }
  }

  // String-form commands must always be treated as shell-interpretable (`wrapped: true`).
  return { kind: 'string', text: command, wrapped: true, shellKind: 'none' };
}

/**
 * Validate a positive integer string within `[min, max]`.
 * @param {string} raw
 * @param {number} min
 * @param {number} max
 * @returns {boolean}
 */
function isBoundedInt(raw, min, max) {
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return false;
  if (raw.length > 10) return false;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max;
}

/**
 * Validate a search pattern argument (for `rg`, `grep`, `findstr`).
 * Disallows patterns starting with `-` or `\` unless passed after `--` in direct non-shell `argv`.
 * @param {string} pattern
 * @param {{ allowLeadingDashOrBackslash?: boolean }} [options]
 * @returns {boolean}
 */
function isSafeSearchPattern(pattern, { allowLeadingDashOrBackslash = false } = {}) {
  if (typeof pattern !== 'string' || !pattern.length || pattern.length > 512) return false;
  if (/[\x00-\x1f\x7f#@`$<>&|;()[\]{}~%]/.test(pattern)) return false;
  if (!allowLeadingDashOrBackslash && (pattern.startsWith('-') || pattern.startsWith('\\'))) return false;
  return true;
}

/**
 * Parse PowerShell `Get-Content` / `Get-ChildItem` commands with exact existing rules.
 * @param {string} command
 * @returns {{ targets: string[], list: boolean, missing?: boolean, isGit?: boolean } | null}
 */
function parsePowerShellRead(command) {
  if (/[*?%]/.test(command)) return null;
  const read = command.match(/^(?:Microsoft\.PowerShell\.Management\\)?(Get-Content|Get-ChildItem)(?:[ \t]+(.*))?$/i);
  if (!read) return null;
  const list = read[1].toLowerCase() === 'get-childitem';
  const tokens = readTokens(read[2] ?? '');
  if (!tokens) return null;
  const targets = [];
  const seen = new Set();
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    if (token.startsWith('-')) {
      const flag = token.toLowerCase();
      const count = !list && contentCounts.has(flag);
      const key = ['-head', '-first'].includes(flag) ? '-totalcount' : flag;
      if (seen.has(key)) return null;
      seen.add(key);
      index++;
      if (list ? listSwitches.has(flag) : flag === '-raw') continue;
      if (count || (!list && flag === '-encoding')) {
        const value = tokens[index++] ?? '';
        if (count ? !/^[1-9][0-9]*$/.test(value) || Number(value) > 2_147_483_647
          : !/^(?:ascii|bigendianunicode|bigendianutf32|default|oem|string|unicode|utf7|utf8|utf8bom|utf8nobom|utf32)$/i.test(value)) return null;
        continue;
      }
      if (flag !== '-path' && flag !== '-literalpath') return null;
    }
    if (targets.length) return null;
    do {
      const value = tokens[index++] ?? '';
      const target = /^['"]/.test(value) ? value.slice(1, -1) : value;
      if (!target || /^[-,]/.test(target) || /['"]/.test(target) || targets.length >= 16) return null;
      targets.push(target);
      if (tokens[index] !== ',') break;
      index++;
    } while (true);
  }
  if (!targets.length && !list) return null;
  return { list, targets: targets.length ? targets : ['.'] };
}

/**
 * Parse `cat` read-only file command.
 * @param {Array<{ value: string, quoted: boolean }>} args
 */
function parseCat(args) {
  const safeFlags = new Set(['-n', '-b', '-s', '--number', '--number-nonblank', '--squeeze-blank']);
  const targets = [];
  let endFlags = false;
  for (const { value } of args) {
    if (!endFlags && value === '--') { endFlags = true; continue; }
    if (!endFlags && value.startsWith('-')) {
      if (!safeFlags.has(value)) return null;
      continue;
    }
    if (!value || targets.length >= 16) return null;
    targets.push(value);
  }
  if (!targets.length) return null;
  return { list: false, targets };
}

/**
 * Parse `head` / `tail` read-only file commands (strictly blocks `-f`/`--follow`).
 * @param {Array<{ value: string, quoted: boolean }>} args
 */
function parseHeadTail(args) {
  const boolFlags = new Set(['-q', '--quiet', '--silent', '-v', '--verbose']);
  const targets = [];
  let endFlags = false;
  for (let i = 0; i < args.length; i++) {
    const { value } = args[i];
    if (!endFlags && value === '--') { endFlags = true; continue; }
    if (!endFlags && value.startsWith('-')) {
      if (boolFlags.has(value)) continue;
      if (/^-[1-9][0-9]*$/.test(value) && isBoundedInt(value.slice(1), 1, 100_000)) continue;
      if (value === '-n' || value === '--lines') {
        const next = args[++i]?.value;
        if (!isBoundedInt(next, 1, 100_000)) return null;
        continue;
      }
      if (value === '-c' || value === '--bytes') {
        const next = args[++i]?.value;
        if (!isBoundedInt(next, 1, 2_097_152)) return null;
        continue;
      }
      if (/^-n[1-9][0-9]*$/.test(value) && isBoundedInt(value.slice(2), 1, 100_000)) continue;
      if (/^--lines=[1-9][0-9]*$/.test(value) && isBoundedInt(value.slice(8), 1, 100_000)) continue;
      if (/^-c[1-9][0-9]*$/.test(value) && isBoundedInt(value.slice(2), 1, 2_097_152)) continue;
      if (/^--bytes=[1-9][0-9]*$/.test(value) && isBoundedInt(value.slice(8), 1, 2_097_152)) continue;
      return null;
    }
    if (!value || targets.length >= 16) return null;
    targets.push(value);
  }
  if (!targets.length) return null;
  return { list: false, targets };
}

/**
 * Parse `ls` directory listing command (blocks `-R`/`--recursive`).
 * @param {Array<{ value: string, quoted: boolean }>} args
 */
function parseLs(args) {
  const longFlags = new Set(['--all', '--almost-all', '--human-readable', '--classify', '--directory', '--color=never', '--color=auto', '--reverse', '--one-per-line']);
  const targets = [];
  let endFlags = false;
  for (const { value } of args) {
    if (!endFlags && value === '--') { endFlags = true; continue; }
    if (!endFlags && value.startsWith('-')) {
      if (longFlags.has(value)) continue;
      if (/^-[aAl1hdFrtSp]+$/.test(value)) continue;
      return null;
    }
    if (!value || targets.length >= 16) return null;
    targets.push(value);
  }
  return { list: true, targets: targets.length ? targets : ['.'] };
}

/**
 * Parse `dir` directory listing command (Windows `dir` or PowerShell `dir` alias; blocks `/s` and `-Recurse`).
 * Only permits `/` switches on `win32` so POSIX absolute paths like `/b` are never mistaken for switches.
 * @param {Array<{ value: string, quoted: boolean }>} args
 */
function parseDir(args) {
  const winSwitches = new Set(['/b', '/a', '/a:d', '/a:-d', '/ad', '/a-d', '/on', '/od', '/os', '/o', '/w']);
  const targets = [];
  for (let i = 0; i < args.length; i++) {
    const { value } = args[i];
    const lower = value.toLowerCase();
    if (lower.startsWith('/')) {
      if (process.platform !== 'win32' || !winSwitches.has(lower)) return null;
      continue;
    }
    if (lower.startsWith('-')) {
      if (listSwitches.has(lower)) continue;
      if (lower === '-path' || lower === '-literalpath') {
        const next = args[++i]?.value;
        if (!next || next.startsWith('-') || targets.length >= 16) return null;
        targets.push(next);
        continue;
      }
      return null;
    }
    if (!value || targets.length >= 16) return null;
    targets.push(value);
  }
  return { list: true, targets: targets.length ? targets : ['.'] };
}

/**
 * Parse strictly non-recursive, file-scoped `rg` (ripgrep) read-only search commands.
 * Requires 1..16 explicit regular-file targets verified by `safeTarget(..., { list: false })`
 * so `rg` can never recursively crawl directories and expose sensitive files (`daemon.json`, `*.key`, etc.).
 *
 * @param {Array<{ value: string, quoted: boolean }>} args
 * @param {boolean} wrapped
 */
function parseRg(args, wrapped) {
  const boolLong = new Set([
    '--line-number', '--ignore-case', '--case-sensitive', '--smart-case',
    '--fixed-strings', '--word-regexp', '--files-with-matches', '--count',
    '--only-matching', '--invert-match', '--with-filename', '--no-filename',
    '--no-heading', '--vimgrep', '--json', '--no-config',
    '--color=never', '--color=auto', '--sort=path',
  ]);
  let hasPattern = false;
  let endFlags = false;
  const targets = [];

  for (let i = 0; i < args.length; i++) {
    const { value, quoted } = args[i];
    if (!endFlags && value === '--') { endFlags = true; continue; }
    if (!endFlags && value.startsWith('-')) {
      if (value === '-V' || value === '--version') {
        return args.length === 1 ? { list: false, targets: [] } : null;
      }
      if (boolLong.has(value)) continue;
      if (/^-[nisSFwlcvoHI]+$/.test(value)) continue;
      if (['-m', '--max-count'].includes(value)) {
        const next = args[++i]?.value;
        if (!isBoundedInt(next, 1, 10_000)) return null;
        continue;
      }
      if (['-A', '--after-context', '-B', '--before-context', '-C', '--context'].includes(value)) {
        const next = args[++i]?.value;
        if (!isBoundedInt(next, 0, 200)) return null;
        continue;
      }
      if (/^--(?:after-context|before-context|context)=[0-9]+$/.test(value)) {
        const num = value.split('=')[1];
        if (!isBoundedInt(num, 0, 200)) return null;
        continue;
      }
      if (/^--max-count=[0-9]+$/.test(value)) {
        if (!isBoundedInt(value.split('=')[1], 1, 10_000)) return null;
        continue;
      }
      if (['-e', '--regexp'].includes(value)) {
        const nextTok = args[++i];
        if (!nextTok || (wrapped && !nextTok.quoted && /[*?]/.test(nextTok.value))) return null;
        if (!isSafeSearchPattern(nextTok.value, { allowLeadingDashOrBackslash: false })) return null;
        hasPattern = true;
        continue;
      }
      return null;
    }

    if (!hasPattern) {
      if (wrapped && !quoted && /[*?]/.test(value)) return null;
      const allowSpecialLead = !wrapped && endFlags;
      if (!isSafeSearchPattern(value, { allowLeadingDashOrBackslash: allowSpecialLead })) return null;
      hasPattern = true;
      continue;
    }
    if (!value || targets.length >= 16) return null;
    targets.push(value);
  }

  if (!hasPattern || !targets.length) return null;
  // list: false -> every target MUST be a verified non-sensitive regular file (zero recursive directory crawling).
  return { list: false, targets };
}

/**
 * Parse strictly non-recursive, file-scoped `grep` read-only search commands.
 * Blocks `-r`, `--recursive`, `-R`, `-f`/`--file`, `-P`, and requires explicit regular-file targets.
 * @param {Array<{ value: string, quoted: boolean }>} args
 * @param {boolean} wrapped
 */
function parseGrep(args, wrapped) {
  const boolLong = new Set([
    '--line-number', '--ignore-case', '--fixed-strings', '--extended-regexp',
    '--word-regexp', '--files-with-matches', '--count', '--only-matching',
    '--invert-match', '--with-filename', '--no-filename',
    '--color=never', '--color=auto',
  ]);
  let hasPattern = false;
  let endFlags = false;
  const targets = [];

  for (let i = 0; i < args.length; i++) {
    const { value, quoted } = args[i];
    if (!endFlags && value === '--') { endFlags = true; continue; }
    if (!endFlags && value.startsWith('-')) {
      if (boolLong.has(value)) continue;
      if (/^-[niFEwlcvoHhq]+$/.test(value)) continue;
      if (['-m', '--max-count'].includes(value)) {
        if (!isBoundedInt(args[++i]?.value, 1, 10_000)) return null;
        continue;
      }
      if (['-A', '-B', '-C'].includes(value)) {
        if (!isBoundedInt(args[++i]?.value, 0, 200)) return null;
        continue;
      }
      if (['-e', '--regexp'].includes(value)) {
        const nextTok = args[++i];
        if (!nextTok || (wrapped && !nextTok.quoted && /[*?]/.test(nextTok.value))) return null;
        if (!isSafeSearchPattern(nextTok.value, { allowLeadingDashOrBackslash: false })) return null;
        hasPattern = true;
        continue;
      }
      return null;
    }

    if (!hasPattern) {
      if (wrapped && !quoted && /[*?]/.test(value)) return null;
      const allowSpecialLead = !wrapped && endFlags;
      if (!isSafeSearchPattern(value, { allowLeadingDashOrBackslash: allowSpecialLead })) return null;
      hasPattern = true;
      continue;
    }
    if (!value || targets.length >= 16) return null;
    targets.push(value);
  }

  if (!hasPattern || !targets.length) return null;
  return { list: false, targets };
}

/**
 * Parse Windows `findstr` read-only search command.
 * Blocks BOTH `/` and `-` dangerous switches (`/s`, `-s`, `/f:`, `-f:`, `/g:`, `-g:`, `/d:`, `-d:`, etc.)
 * and requires explicit regular-file targets.
 * @param {Array<{ value: string, quoted: boolean }>} args
 * @param {boolean} wrapped
 */
function parseFindstr(args, wrapped) {
  let hasPattern = false;
  const targets = [];

  for (const { value, quoted } of args) {
    if (!hasPattern && targets.length === 0) {
      if (value.startsWith('-')) {
        // Windows findstr treats `-s`, `-f:`, `-g:`, `-d:` identically to `/s`, `/f:`, `/g:`, `/d:` — reject all `-` switches/patterns!
        return null;
      }
      if (value.startsWith('/')) {
        const lower = value.toLowerCase();
        if (/^\/[nilrmvbexp]+$/.test(lower)) continue;
        if (lower.startsWith('/c:')) {
          const pat = value.slice(3);
          if (wrapped && !quoted && /[*?]/.test(pat)) return null;
          if (!isSafeSearchPattern(pat, { allowLeadingDashOrBackslash: false })) return null;
          hasPattern = true;
          continue;
        }
        return null;
      }
    }
    if (!hasPattern) {
      if (value.startsWith('-') || value.startsWith('/')) return null;
      if (wrapped && !quoted && /[*?]/.test(value)) return null;
      if (!isSafeSearchPattern(value, { allowLeadingDashOrBackslash: false })) return null;
      hasPattern = true;
      continue;
    }
    if (!value || value.startsWith('-') || value.startsWith('/') || targets.length >= 16) return null;
    targets.push(value);
  }

  if (!hasPattern || !targets.length) return null;
  return { list: false, targets };
}

/**
 * Validate a git ref or object-path spec (`HEAD`, `HEAD~1`, `HEAD:path`, `:0:path`, `:path`)
 * against traversal, pathspec magic, and sensitive file rules.
 * Returns `{ ok: boolean, filePath: string | null }`.
 *
 * @param {string} ref
 * @returns {{ ok: boolean, filePath: string | null }}
 */
function parseGitRefSpec(ref) {
  if (!SAFE_GIT_REF_RE.test(ref) || ref.startsWith('-')) return { ok: false, filePath: null };
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(ref)) return { ok: false, filePath: null };

  // Index stage or stage-less object syntax: `:0:path/to/file`, `:1:file`, `:file`
  const stageMatch = /^:(?:([0-3]):)?(.+)$/.exec(ref);
  if (stageMatch) {
    const pathPart = stageMatch[2];
    if (!pathPart || pathPart.startsWith('/') || pathPart.startsWith('\\') || pathPart.includes(':')) {
      return { ok: false, filePath: null };
    }
    const parts = pathPart.split(/[\\/]/).filter(Boolean);
    if (!parts.length || parts.some(p => p === '..' || isSensitiveSegment(p) || device.test(p))) {
      return { ok: false, filePath: null };
    }
    return { ok: true, filePath: pathPart };
  }

  const colonIdx = ref.indexOf(':');
  if (colonIdx !== -1) {
    const refPart = ref.slice(0, colonIdx);
    const pathPart = ref.slice(colonIdx + 1);
    if (!refPart || !pathPart || pathPart.startsWith('/') || pathPart.startsWith('\\') || pathPart.includes(':')) {
      return { ok: false, filePath: null };
    }
    if (refPart.split(/[\\/]/).filter(Boolean).some(p => isSensitiveSegment(p))) {
      return { ok: false, filePath: null };
    }
    const parts = pathPart.split(/[\\/]/).filter(Boolean);
    if (!parts.length || parts.some(p => p === '..' || isSensitiveSegment(p) || device.test(p))) {
      return { ok: false, filePath: null };
    }
    return { ok: true, filePath: pathPart };
  }

  const parts = ref.split(/[\\/]/).filter(Boolean);
  if (parts.some(p => isSensitiveSegment(p))) return { ok: false, filePath: null };
  return { ok: true, filePath: null };
}

/**
 * Validate whether a git positional token has safe pathspec syntax.
 * @param {string} token
 * @returns {boolean}
 */
function isGitPathspecSafeSyntax(token) {
  if (!token || token.startsWith('-') || /[*?%:]/.test(token)) return false;
  if (/^[\\/]/.test(token) || /^[A-Za-z]:/.test(token)) return false;
  const parts = token.split(/[\\/]/).filter(Boolean);
  if (!parts.length || parts.some(p => p === '..' || isSensitiveSegment(p) || device.test(p))) return false;
  return true;
}

/**
 * Parse strictly read-only `git` commands (`status`, `diff`, `log`, `show`, `branch` list-only, `rev-parse`, `--version`).
 * Blocks `-c`, `-C`, `--git-dir`, `--work-tree`, `--no-index`, `--output`, `--ext-diff`, `--textconv`,
 * unscoped patch dumps (`git diff` / `git show HEAD` without `--stat`/`--name-only`/`--no-patch` or safe file target),
 * and all mutating subcommands.
 * @param {Array<{ value: string, quoted: boolean }>} args
 */
function parseGit(args) {
  if (!args.length) return null;
  let i = 0;
  // Allow ONLY `--no-pager` as pre-subcommand flag (NEVER `-c`, `-C`, `--git-dir`, `--work-tree`, etc.)
  while (i < args.length && args[i].value === '--no-pager') i++;
  if (i >= args.length) return null;

  const sub = args[i++].value;
  if ((sub === '--version' || sub === '-v') && i === args.length) {
    return { list: false, targets: [], isGit: true, requiresGitRepo: false };
  }

  const rest = args.slice(i);
  const targets = [];

  if (sub === 'status') {
    const allowed = new Set([
      '-s', '--short', '-b', '--branch', '--porcelain', '--porcelain=v1', '--porcelain=v2',
      '-u', '--untracked-files', '--untracked-files=no', '--untracked-files=normal', '--untracked-files=all',
      '--ignored', '-z',
    ]);
    let afterDash = false;
    for (const { value } of rest) {
      if (!afterDash && value === '--') { afterDash = true; continue; }
      if (!afterDash && value.startsWith('-')) {
        if (!allowed.has(value)) return null;
        continue;
      }
      if (!isGitPathspecSafeSyntax(value) || targets.length >= 16) return null;
      targets.push(value);
    }
    return { list: true, missing: true, targets, isGit: true, requiresGitRepo: true };
  }

  if (sub === 'diff') {
    const metaOnlyFlags = new Set([
      '--stat', '--numstat', '--shortstat', '--name-only', '--name-status', '--summary',
    ]);
    const allowed = new Set([
      '--cached', '--staged', ...metaOnlyFlags,
      '-w', '--ignore-all-space', '-b', '--ignore-space-change',
      '--no-color', '--color=never', '--no-ext-diff', '--no-textconv', '--check',
    ]);
    let afterDash = false;
    let hasMetaOnly = false;
    let hasPatchFlag = false;
    let hasRefWithFile = false;
    let hasPositionalWithoutRefFile = false;
    for (const { value } of rest) {
      if (!afterDash && value === '--') { afterDash = true; continue; }
      if (!afterDash && value.startsWith('-')) {
        if (allowed.has(value)) {
          if (metaOnlyFlags.has(value)) hasMetaOnly = true;
          continue;
        }
        if (/^-U[0-9]{1,3}$/.test(value) && isBoundedInt(value.slice(2), 0, 100)) {
          hasPatchFlag = true;
          continue;
        }
        if (/^--unified=[0-9]{1,3}$/.test(value) && isBoundedInt(value.slice(10), 0, 100)) {
          hasPatchFlag = true;
          continue;
        }
        return null;
      }
      if (afterDash) {
        if (!isGitPathspecSafeSyntax(value) || targets.length >= 16) return null;
        targets.push(value);
      } else {
        const parsedRef = parseGitRefSpec(value);
        if (!parsedRef.ok) return null;
        if (parsedRef.filePath) {
          if (!isGitPathspecSafeSyntax(parsedRef.filePath) || targets.length >= 16) return null;
          targets.push(parsedRef.filePath);
          hasRefWithFile = true;
        } else {
          hasPositionalWithoutRefFile = true;
          if (value.includes('/') || value.includes('\\') || (value.includes('.') && !value.includes('..'))) {
            if (!isGitPathspecSafeSyntax(value) || targets.length >= 16) return null;
            targets.push(value);
          }
        }
      }
    }
    // Never mix `ref:path` with bare refs/SHAs before `--` (blocks `git diff <blob-sha> HEAD:README.md`).
    if (hasRefWithFile && hasPositionalWithoutRefFile) return null;
    // Unscoped `git diff` without explicit safe file paths is only allowed for metadata-only summaries (`--stat`/`--name-only`).
    if (!targets.length && (!hasMetaOnly || hasPatchFlag)) return null;
    return { list: false, missing: true, targets, isGit: true, requiresGitRepo: true };
  }

  if (sub === 'log') {
    const allowed = new Set([
      '--oneline', '--stat', '--numstat', '--shortstat', '--name-only', '--name-status',
      '--graph', '--decorate', '--all', '--branches', '--tags', '--no-merges', '--merges',
      '--first-parent', '--reverse', '--abbrev-commit', '--no-color', '--color=never',
    ]);
    let afterDash = false;
    for (let j = 0; j < rest.length; j++) {
      const { value } = rest[j];
      if (!afterDash && value === '--') { afterDash = true; continue; }
      if (!afterDash && value.startsWith('-')) {
        if (allowed.has(value)) continue;
        if (/^-[1-9][0-9]*$/.test(value) && isBoundedInt(value.slice(1), 1, 1000)) continue;
        if (value === '-n' || value === '--max-count') {
          if (!isBoundedInt(rest[++j]?.value, 1, 1000)) return null;
          continue;
        }
        if (/^-n[1-9][0-9]*$/.test(value) && isBoundedInt(value.slice(2), 1, 1000)) continue;
        if (/^--max-count=[1-9][0-9]*$/.test(value) && isBoundedInt(value.slice(12), 1, 1000)) continue;
        if (/^--(?:format|pretty)=/.test(value)) {
          const fmt = value.slice(value.indexOf('=') + 1);
          if (!SAFE_GIT_FORMAT_RE.test(fmt)) return null;
          continue;
        }
        if (/^--(?:since|until|after|before|author|grep)=/.test(value)) {
          const val = value.slice(value.indexOf('=') + 1);
          if (!val || val.length > 128 || /[\x00-\x1f\x7f]/.test(val)) return null;
          continue;
        }
        return null;
      }
      if (afterDash) {
        if (!isGitPathspecSafeSyntax(value) || targets.length >= 16) return null;
        targets.push(value);
      } else {
        if (!parseGitRefSpec(value).ok) return null;
      }
    }
    return { list: true, missing: true, targets, isGit: true, requiresGitRepo: true };
  }

  if (sub === 'show') {
    const metaOnlyFlags = new Set([
      '--stat', '--numstat', '--shortstat', '--name-only', '--name-status', '--no-patch', '-s',
    ]);
    const allowed = new Set([
      ...metaOnlyFlags, '--oneline', '--no-color', '--color=never', '--no-ext-diff', '--no-textconv',
    ]);
    let afterDash = false;
    let hasMetaOnly = false;
    let hasRefFile = false;
    let hasNonFilePositional = false;
    let hasBareHexOid = false;
    for (const { value } of rest) {
      if (!afterDash && value === '--') { afterDash = true; continue; }
      if (!afterDash && value.startsWith('-')) {
        if (allowed.has(value)) {
          if (metaOnlyFlags.has(value)) hasMetaOnly = true;
          continue;
        }
        if (/^--(?:format|pretty)=/.test(value)) {
          const fmt = value.slice(value.indexOf('=') + 1);
          if (!SAFE_GIT_FORMAT_RE.test(fmt)) return null;
          continue;
        }
        return null;
      }
      if (afterDash) {
        if (!isGitPathspecSafeSyntax(value) || targets.length >= 16) return null;
        targets.push(value);
      } else {
        const parsedRef = parseGitRefSpec(value);
        if (!parsedRef.ok) return null;
        if (parsedRef.filePath) {
          if (!isGitPathspecSafeSyntax(parsedRef.filePath) || targets.length >= 16) return null;
          targets.push(parsedRef.filePath);
          hasRefFile = true;
        } else {
          hasNonFilePositional = true;
          if (GIT_HEX_OID_RE.test(value)) hasBareHexOid = true;
        }
      }
    }
    // Never mix `ref:path` with bare refs before `--` (blocks `git show HEAD:README.md HEAD`).
    if (hasRefFile && hasNonFilePositional) return null;
    // Metadata-only `git show` without explicit file target must not accept raw 40/64-hex OIDs
    // (because `git show --no-patch <blob-sha>` ignores `--no-patch` and dumps raw blob contents).
    if (!targets.length && !hasRefFile && (!hasMetaOnly || hasBareHexOid)) return null;
    return { list: false, missing: true, targets, isGit: true, requiresGitRepo: true };
  }

  if (sub === 'branch') {
    // Strictly read-only listing/inspection only; reject any branch creation, deletion, rename, or upstream edit.
    const allowed = new Set([
      '--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose',
      '--show-current', '--no-color', '--color=never', '--merged', '--no-merged',
    ]);
    for (let j = 0; j < rest.length; j++) {
      const { value } = rest[j];
      if (allowed.has(value)) continue;
      if (value === '--contains') {
        const ref = rest[++j]?.value;
        if (!ref || !parseGitRefSpec(ref).ok) return null;
        continue;
      }
      if (/^--sort=[A-Za-z0-9:._-]{1,64}$/.test(value)) continue;
      return null;
    }
    return { list: false, targets: [], isGit: true, requiresGitRepo: true };
  }

  if (sub === 'rev-parse') {
    const allowed = new Set([
      '--show-toplevel', '--is-inside-work-tree', '--is-bare-repository',
      '--abbrev-ref', '--short', '--verify', '--git-dir', '--git-common-dir',
      '--symbolic-full-name', '--show-prefix', '-q', '--quiet',
    ]);
    let refCount = 0;
    for (const { value } of rest) {
      if (value.startsWith('-')) {
        if (!allowed.has(value)) return null;
        continue;
      }
      if (!parseGitRefSpec(value).ok || ++refCount > 2) return null;
    }
    return { list: false, targets: [], isGit: true, requiresGitRepo: true };
  }

  return null;
}

/**
 * Parse and validate an allowlisted cross-platform read-only command.
 * @param {string | string[]} rawCommand
 * @returns {{ targets: string[], list: boolean, missing?: boolean, isGit?: boolean } | null}
 */
function readCommand(rawCommand) {
  const unwrapped = unwrapCommandInput(rawCommand);
  if (!unwrapped) return null;

  if (unwrapped.kind === 'string') {
    const command = unwrapped.text.trim();
    if (!command.length || command.length > 4096 || /[\r\n]/.test(command)) return null;
    // Block POSIX shell backslash escapes completely so `\`, `\ `, `\"`, `\;` can never desync tokenizer vs shell.
    if ((unwrapped.shellKind === 'posix' || (unwrapped.shellKind === 'none' && process.platform !== 'win32')) && command.includes('\\')) return null;
    // Globally block shell injection, pipelines, redirection, comments, command substitution, env expansion, and invisible chars.
    if (/[#@`$<>&|;()[\]{}~%\u2013-\u2015\u2018-\u201f\p{Cf}]/u.test(command)
        || /[^\S \t]|[\x00-\x08\x0e-\x1f\x7f]/u.test(command)) return null;

    // 1. PowerShell Get-Content / Get-ChildItem (comma-aware syntax)
    if (/^(?:Microsoft\.PowerShell\.Management\\)?(?:Get-Content|Get-ChildItem)(?:[ \t]|$)/i.test(command)) {
      return parsePowerShellRead(command);
    }

    const tokens = tokenizeArgs(command);
    if (!tokens || !tokens.length) return null;
    return dispatchParsedTokens(tokens, unwrapped.wrapped);
  }

  // Direct argv form (never shell-wrapped)
  const argv = unwrapped.argv;
  if (argv.some(part => !part.length || part.length > 1024 || /[\r\n\x00-\x08\x0e-\x1f\x7f#@`$<>&|;()[\]{}~%\u2013-\u2015\u2018-\u201f\p{Cf}]/u.test(part))) {
    return null;
  }
  const tokens = argv.map(value => ({ value, quoted: true }));
  return dispatchParsedTokens(tokens, false);
}

/**
 * Dispatch tokenized command arguments to the appropriate strict read-only command parser.
 * @param {Array<{ value: string, quoted: boolean }>} tokens
 * @param {boolean} wrapped
 */
function dispatchParsedTokens(tokens, wrapped) {
  const cmdRaw = tokens[0].value;
  // Never allow path-prefixed arbitrary executables in direct commands (only bare known commands).
  if (cmdRaw.includes('/') || cmdRaw.includes('\\') || cmdRaw.includes(':')) return null;
  const cmd = cmdRaw.toLowerCase();
  const args = tokens.slice(1);

  if (cmd === 'cat') return parseCat(args);
  if (cmd === 'head' || cmd === 'tail') return parseHeadTail(args);
  if (cmd === 'ls') return parseLs(args);
  if (cmd === 'dir') return parseDir(args);
  if (cmd === 'rg') return parseRg(args, wrapped);
  if (cmd === 'grep') return parseGrep(args, wrapped);
  if (cmd === 'findstr') return parseFindstr(args, wrapped);
  if (cmd === 'git') return parseGit(args);

  if (VERSION_ONLY_TOOLS.has(cmd)) {
    if (args.length === 1 && (args[0].value === '-v' || args[0].value === '-V' || args[0].value === '--version')) {
      return { list: false, targets: [] };
    }
    return null;
  }

  return null;
}

/**
 * Verify `.git` metadata (directory or `.git` file `gitdir:`) and `.git/config` safety
 * for both workspace root and command cwd before auto-approving read-only git commands.
 * @param {string} root
 * @param {string} cwd
 * @returns {Promise<boolean>}
 */
async function isSafeGitApprovalTarget(root, cwd, { requireRepo = true } = {}) {
  try {
    const realRoot = await fs.realpath(root);
    let cur = await fs.realpath(cwd);
    let foundGit = false;
    while (true) {
      const info = await inspectSafeGitRepository(cur);
      if (info.hasGit) foundGit = true;
      if ((process.platform === 'win32' ? cur.toLowerCase() === realRoot.toLowerCase() : cur === realRoot)) break;
      const parent = path.dirname(cur);
      if (parent === cur || !relativeInside(realRoot, parent)) break;
      cur = parent;
    }
    return requireRepo ? foundGit : true;
  } catch {
    return false;
  }
}

/**
 * Evaluate whether an engine approval request is safe to auto-approve within the project boundary.
 * Fails closed on any error, workspace escape, symlink traversal, sensitive file, unsafe git config,
 * write in `readOnly` mode, or elevated/network permissions.
 *
 * @param {{
 *   method: string,
 *   params: Record<string, any>,
 *   item?: Record<string, any> | null,
 *   root: string,
 *   runtime: string,
 *   readOnly?: boolean,
 * }} input
 * @returns {Promise<boolean>}
 */
export async function projectApprovalAllowed({ method, params, item, root, runtime, readOnly = false }) {
  try {
    await assertNoLinks(root);
    if (!relativeInside(root, await fs.realpath(root))) return false;
    if (method === 'item/fileChange/requestApproval') {
      if (readOnly) return false;
      if (params.grantRoot != null && (!path.isAbsolute(params.grantRoot)
          || !await safeTarget(root, runtime, root, params.grantRoot, { directory: true }))) return false;
      if (!item?.changes?.length || item.truncated?.changes || item.changes.length > 200) return false;
      for (const change of item.changes) {
        if (!await safeTarget(root, runtime, root, change.path, { missing: true })) return false;
        const move = change.kind?.move_path ?? change.kind?.movePath;
        if (!['add', 'delete', 'update'].includes(change.kind?.type)) return false;
        if (move != null && !await safeTarget(root, runtime, root, move, { missing: true })) return false;
      }
      return true;
    }
    // Note: codex-app-server >=0.177 attaches `proposedExecpolicyAmendment` as an optional UI suggestion on normal commands;
    // backgroundApproval only ever replies `{ decision: 'accept' }` (never `acceptWithExecpolicyAmendment`), so we still
    // strictly block `networkApprovalContext` and `additionalPermissions` without rejecting normal single-shot reads.
    if (method !== 'item/commandExecution/requestApproval' || typeof params.cwd !== 'string'
        || !path.isAbsolute(params.cwd) || !await safeTarget(root, runtime, root, params.cwd, { directory: true })
        || params.networkApprovalContext || params.additionalPermissions) return false;
    const read = readCommand(params.command);
    if (!read) return false;
    if (read.isGit) {
      if (!await isSafeGitApprovalTarget(root, params.cwd, { requireRepo: read.requiresGitRepo !== false })) return false;
    }
    for (const target of read.targets) {
      if (!await safeTarget(root, runtime, params.cwd, target, { list: read.list, missing: Boolean(read.missing) })) return false;
    }
    return true;
  } catch { return false; }
}
