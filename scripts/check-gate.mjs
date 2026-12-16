import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_STATE_LINES = 120;

const HYGIENE_DIRS = ['src', 'desktop', 'scripts', 'ui-src', 'ui', 'bundled-skills', 'tools', 'remote-gateway', '.github'];
const HYGIENE_FILES = [
  'package.json',
  'updates.sample.json',
  'README.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'THIRD_PARTY_NOTICES.md',
  'electron-builder.yml',
  'config/component-checksums.json',
];
const SYNTAX_DIRS = ['src', 'desktop', 'scripts', 'tools', 'remote-gateway'];
const CODE_EXT_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|json|yml|yaml|ps1|cmd|bat|sh|py|md|html|css|txt)$/i;
const JS_SYNTAX_EXT_RE = /\.(?:mjs|cjs)$/i;

// Build patterns dynamically so this gate script never self-matches its own hygiene scan.
export const PERSONAL_LEAK_RULES = [
  { id: 'personal-repo-root', re: new RegExp(['TheCode', 'Claude'].join(''), 'i') },
  { id: 'personal-install-root', re: new RegExp(['BaiIndependent', 'Agent'].join(''), 'i') },
  { id: 'personal-home-path', re: new RegExp(['Users[\\\\/]+', '\u767d'].join('')) },
  { id: 'private-domain', re: new RegExp(['floyd', 'code\\.com'].join(''), 'i') },
  { id: 'maintenance-target', re: new RegExp(['maintenance-', 'target\\.json'].join(''), 'i') },
  { id: 'personal-app-id', re: new RegExp(['local\\.', 'bai\\.'].join(''), 'i') },
  { id: 'personal-core-dir', re: new RegExp(['D:[\\\\/]+', 'Core'].join(''), 'i') },
  { id: 'personal-core-doc', re: new RegExp(['\u767d', '\\.md'].join('')) },
  { id: 'personal-skills-dir', re: new RegExp(['\\.bai-', 'skills(?![A-Za-z0-9_-])'].join(''), 'i') },
  { id: 'personal-collab-dir', re: new RegExp(['Agent\u534f\u4f5c', '\u4e2d\u5fc3'].join(''), 'i') },
  { id: 'personal-trial-dir', re: new RegExp(['TheCode', 'V3Trial'].join(''), 'i') },
  { id: 'private-vps', re: new RegExp(['\u642c\u74e6\u5de5', '|', 'bwh', '-lax'].join(''), 'i') },
];

export const PRIVATE_TEST_PATTERNS = Object.freeze([
  /^test\/test_.*_preservation\.py$/i,
  /^test\/test_preserve_.*\.py$/i,
  /^test\/test_project_restored_history\.py$/i,
  /^test\/closed-host-acceptance\.test\.mjs$/i,
  /^test\/migration-readiness\.test\.mjs$/i,
]);

export const PRIVATE_DEV_ONLY_PATTERNS = Object.freeze([
  ...PRIVATE_TEST_PATTERNS,
  /^test\/acceptance-cleanup\.test\.mjs$/i,
  /^src\/acceptance-cleanup\.mjs$/i,
  /^scripts\/acceptance-cleanup\.mjs$/i,
  /^scripts\/audit-migration-dependencies\.py$/i,
  /^scripts\/v3-trial-shortcut\.mjs$/i,
  /^scripts\/(?:check|prepare|run)-final-preservation\.py$/i,
  /^scripts\/preserve-(?:migration|private-history)\.py$/i,
  /^scripts\/project-restored-history\.py$/i,
  /^scripts\/host-migration-inventory\.py$/i,
  /^scripts\/check-migration-readiness\.mjs$/i,
  /^scripts\/closed-host-acceptance(?:-entry)?\.mjs$/i,
  /^scripts\/read-currentuser-dpapi\.py$/i,
  /^scripts\/read-independent-test-key\.mjs$/i,
  /^scripts\/qa-.*\.(?:mjs|py|ps1)$/i,
  /^STATE\.md$/,
  /^README-\u5019\u9009\u7248\.md$/,
  /^GOVERNANCE-.*\.md$/i,
  /^CLOUD_REFACTOR_BRIEF\.md$/i,
  /^AGENT-CORE-VALIDATION\.md$/i,
  /^WORKTREE-VALIDATION\.md$/i,
  /^ui\/DESIGN\.md$/i,
  /\.b64$/i,
  /\.pub$/i,
  /\.log$/i,
]);

const FORBIDDEN_OSS_TOP_DIRS = Object.freeze(new Set([
  '.runtime',
  '.wip',
  'output',
  'test-results',
  'tmp',
  'experiments',
  '__pycache__',
  'NVIDIA Corporation',
]));

// In dev-repo `scanSourceHygiene` (never in `--oss-export` or `scanOssTreeHygiene`), recognize
// obvious synthetic secret fixtures & negative commercial-font regression assertions inside `test/`.
// Real-looking secrets and ALL PERSONAL_LEAK_RULES are NEVER exempted anywhere.
const SYNTHETIC_TEST_SECRET_LINE_RE = /SYNTHETIC|DECOY|DUMMY|FAKE|PLACEHOLDER|SPLIT_ACROSS|CROSS_APPROVAL|UnknownFormatSplitToken|abcdefghijklmnopqrstuvwxyz|['"]-----BEGIN (?:RSA )?PRIVATE KEY-----\\n['"]/i;
const NEGATIVE_TEST_FONT_GUARD_LINE_RE = /doesNotMatch|forbid|without|zero|must not/i;

const OSS_PERSONAL_ATTRIBUTION_RE = new RegExp(['(?:\u4e3a', '\u767d|\u767d\u4eb2)'].join(''));

/**
 * Determine whether a normalized relative path matches the private migration/acceptance test blocklist.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isPrivateTestFile(relPath) {
  const norm = String(relPath ?? '').replace(/\\/g, '/');
  return PRIVATE_TEST_PATTERNS.some(re => re.test(norm));
}

/**
 * Determine whether a normalized relative path belongs exclusively to private dev/migration tooling
 * and must never appear in an exported open-source repository.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isPrivateDevOnlyFile(relPath) {
  const norm = String(relPath ?? '').replace(/\\/g, '/');
  return PRIVATE_DEV_ONLY_PATTERNS.some(re => re.test(norm));
}

export const SECRET_LEAK_RULES = [
  { id: 'pem-private-key', re: new RegExp(['-----BEGIN ', '(?:RSA |EC |DSA |OPENSSH |PGP )?', 'PRIVATE KEY-----'].join('')) },
  { id: 'openai-proj-key', re: new RegExp(['\\bsk-', 'proj-[A-Za-z0-9_-]{20,}'].join('')) },
  { id: 'anthropic-key', re: new RegExp(['\\bsk-', 'ant-[A-Za-z0-9_-]{20,}'].join('')) },
  { id: 'github-classic-pat', re: new RegExp(['\\bgh', 'p_[A-Za-z0-9]{20,}'].join('')) },
  { id: 'github-fine-pat', re: new RegExp(['\\bgithub_', 'pat_[A-Za-z0-9_]{20,}'].join('')) },
  { id: 'google-api-key', re: new RegExp(['\\bAI', 'za[0-9A-Za-z_-]{30,}'].join('')) },
  { id: 'aws-access-key', re: new RegExp(['\\bAK', 'IA[0-9A-Z]{16}\\b'].join('')) },
];

export const FORBIDDEN_FONT_RULES = [
  {
    id: 'forbidden-commercial-font',
    re: new RegExp(['Harmony', 'OS'].join(''), 'i'),
  },
];

/**
 * Explicit allowlist of permissive & weak-copyleft OSI/FSF SPDX license identifiers.
 * Unknown, proprietary, or strong-copyleft (AGPL/GPL) identifiers fail closed.
 */
export const ALLOWED_SPDX_LICENSES = Object.freeze(new Set([
  '0BSD',
  'AFL-2.1',
  'AFL-3.0',
  'Apache-1.1',
  'Apache-2.0',
  'Artistic-2.0',
  'BlueOak-1.0.0',
  'BSD',
  'BSD-1-Clause',
  'BSD-2-Clause',
  'BSD-2-Clause-Patent',
  'BSD-3-Clause',
  'BSD-3-Clause-Clear',
  'BSD-4-Clause',
  'BSL-1.0',
  'CC-BY-3.0',
  'CC-BY-4.0',
  'CC0-1.0',
  'CDDL-1.0',
  'EPL-2.0',
  'ISC',
  'JSON',
  'LGPL-2.1',
  'LGPL-2.1-only',
  'LGPL-2.1-or-later',
  'LGPL-3.0',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
  'MIT',
  'MIT-0',
  'MPL-2.0',
  'NCSA',
  'ODbL-1.0',
  'PostgreSQL',
  'Python-2.0',
  'Unlicense',
  'UPL-1.0',
  'WTFPL',
  'Zlib',
]));

/**
 * Explicit allowlist of standard SPDX license exceptions permitted with `WITH`.
 */
export const ALLOWED_SPDX_EXCEPTIONS = Object.freeze(new Set([
  'Autoconf-exception-2.0',
  'Autoconf-exception-3.0',
  'Bison-exception-2.2',
  'Classpath-exception-2.0',
  'Font-exception-2.0',
  'GCC-exception-3.1',
  'LLVM-exception',
  'LZMA-exception',
  'SHL-2.0',
  'Swift-exception',
  'Universal-FOSS-exception-1.0',
  'WxWindows-exception-3.1',
]));

const SPDX_ID_RE = /^[A-Za-z0-9.+-]+$/;

async function collectFiles(baseRoot, relDir, extRe, out = []) {
  const fullDir = path.join(baseRoot, relDir);
  let entries;
  try { entries = await fs.readdir(fullDir, { withFileTypes: true }); }
  catch (err) { if (err.code === 'ENOENT') return out; throw err; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'playwright' || entry.name === 'bin') continue;
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    const rel = path.join(relDir, entry.name);
    if (entry.isDirectory()) await collectFiles(baseRoot, rel, extRe, out);
    else if (entry.isFile() && extRe.test(entry.name)) out.push(rel);
  }
  return out;
}

export function scanTextForLeaks(relPath, content, { includeFontRules = true, includeSecretRules = true, allowSyntheticTestFixtures = false } = {}) {
  const hits = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of PERSONAL_LEAK_RULES) {
      if (rule.re.test(line)) hits.push({ file: relPath, line: i + 1, rule: rule.id });
    }
    if (includeSecretRules) {
      const skipSyntheticSecret = allowSyntheticTestFixtures && SYNTHETIC_TEST_SECRET_LINE_RE.test(line);
      if (!skipSyntheticSecret) {
        for (const rule of SECRET_LEAK_RULES) {
          if (rule.re.test(line)) hits.push({ file: relPath, line: i + 1, rule: rule.id });
        }
      }
    }
    if (includeFontRules) {
      const skipNegativeFontGuard = allowSyntheticTestFixtures && NEGATIVE_TEST_FONT_GUARD_LINE_RE.test(line);
      if (!skipNegativeFontGuard) {
        for (const rule of FORBIDDEN_FONT_RULES) {
          if (rule.re.test(line)) hits.push({ file: relPath, line: i + 1, rule: rule.id });
        }
      }
    }
  }
  return hits;
}

/**
 * Scan required source/config/doc files, source directories, and (by default) public tests
 * for personal paths, private domains, secrets, and forbidden commercial fonts.
 *
 * @param {string} [root]
 * @param {{ includePublicTests?: boolean, ossExport?: boolean }} [opts]
 * @returns {Promise<{ filesScanned: number, violations: Array<{ file: string, line: number, rule: string }> }>}
 */
export async function scanSourceHygiene(root = ROOT, { includePublicTests = true, ossExport = false } = {}) {
  const rawFiles = [...HYGIENE_FILES];
  const violations = [];
  for (const rel of HYGIENE_FILES) {
    if (!existsSync(path.join(root, rel))) {
      violations.push({ file: rel, line: 0, rule: 'missing-required-file' });
    }
  }
  for (const dir of HYGIENE_DIRS) {
    if (!existsSync(path.join(root, dir))) {
      violations.push({ file: dir, line: 0, rule: 'missing-required-dir' });
      continue;
    }
    await collectFiles(root, dir, CODE_EXT_RE, rawFiles);
  }
  if (includePublicTests && existsSync(path.join(root, 'test'))) {
    await collectFiles(root, 'test', CODE_EXT_RE, rawFiles);
  }

  // Explicitly ensure no proprietary commercial font assets remain under ui/assets/fonts.
  const fontsDir = path.join(root, 'ui', 'assets', 'fonts');
  if (existsSync(fontsDir)) {
    const fontEntries = await fs.readdir(fontsDir).catch(() => []);
    for (const name of fontEntries) {
      if (FORBIDDEN_FONT_RULES.some(rule => rule.re.test(name))) {
        violations.push({ file: `ui/assets/fonts/${name}`, line: 0, rule: 'forbidden-commercial-font-asset' });
      }
    }
  }

  const seen = new Set();
  let filesScanned = 0;
  for (const rel of rawFiles) {
    const normRel = rel.replace(/\\/g, '/');
    if (seen.has(normRel)) continue;
    seen.add(normRel);

    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;

    if (isPrivateDevOnlyFile(normRel)) {
      if (ossExport) {
        violations.push({ file: normRel, line: 0, rule: 'forbidden-private-file' });
      }
      continue;
    }

    const allowSyntheticTestFixtures = !ossExport && normRel.startsWith('test/');
    const content = await fs.readFile(abs, 'utf8');
    filesScanned += 1;
    violations.push(...scanTextForLeaks(normRel, content, {
      includeFontRules: true,
      includeSecretRules: true,
      allowSyntheticTestFixtures,
    }));
  }
  return { filesScanned, violations };
}

/**
 * Zero-exemption full-tree hygiene audit for an exported open-source repository.
 * Rejects forbidden private directories/files, personal paths/domains/attributions,
 * secret literals, and commercial font references across all files (including `test/`).
 *
 * @param {string} [root]
 * @param {{ includeTests?: boolean }} [opts]
 * @returns {Promise<{ filesScanned: number, violations: Array<{ file: string, line: number, rule: string }> }>}
 */
export async function scanOssTreeHygiene(root = ROOT, { includeTests = true } = {}) {
  const resolvedRoot = path.resolve(root);
  const violations = [];
  let filesScanned = 0;

  for (const rel of HYGIENE_FILES) {
    if (!existsSync(path.join(resolvedRoot, rel))) {
      violations.push({ file: rel, line: 0, rule: 'missing-required-file' });
    }
  }

  async function walk(relDir = '') {
    const fullDir = relDir ? path.join(resolvedRoot, relDir) : resolvedRoot;
    let entries;
    try { entries = await fs.readdir(fullDir, { withFileTypes: true }); }
    catch (err) { if (err.code === 'ENOENT') return; throw err; }

    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (!relDir && entry.isDirectory() && FORBIDDEN_OSS_TOP_DIRS.has(entry.name)) {
        violations.push({ file: rel, line: 0, rule: 'forbidden-private-dir' });
        continue;
      }
      if (entry.isDirectory()) {
        if (!includeTests && rel === 'test') continue;
        if (rel === 'tools/bin' || rel === 'tools/playwright') {
          violations.push({ file: rel, line: 0, rule: 'forbidden-heavy-binary-dir' });
          continue;
        }
        await walk(rel);
        continue;
      }
      if (!entry.isFile()) continue;

      if (rel.startsWith('ui/assets/fonts/') && FORBIDDEN_FONT_RULES.some(rule => rule.re.test(entry.name))) {
        violations.push({ file: rel, line: 0, rule: 'forbidden-commercial-font-asset' });
        continue;
      }
      if (isPrivateDevOnlyFile(rel)) {
        violations.push({ file: rel, line: 0, rule: 'forbidden-private-file' });
        continue;
      }
      if (!includeTests && rel.startsWith('test/')) continue;

      const isLicenseOrText = CODE_EXT_RE.test(entry.name)
        || entry.name === 'LICENSE'
        || entry.name === '.gitignore'
        || entry.name === '.npmrc'
        || entry.name.endsWith('-LICENSE');
      if (!isLicenseOrText) continue;

      const content = await fs.readFile(path.join(resolvedRoot, rel), 'utf8');
      filesScanned += 1;
      violations.push(...scanTextForLeaks(rel, content, { includeFontRules: true, includeSecretRules: true }));

      if (rel === 'ui-src/lib/icons.js' || rel === 'desktop/icons/README.md') {
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (OSS_PERSONAL_ATTRIBUTION_RE.test(lines[i])) {
            violations.push({ file: rel, line: i + 1, rule: 'personal-attribution' });
          }
        }
      }
    }
  }

  await walk('');
  return { filesScanned, violations };
}

/**
 * Tokenize an SPDX license expression into parentheses, operators (`AND`, `OR`, `WITH`), and license IDs.
 * @param {string} expression
 * @returns {Array<{ type: 'LPAREN' | 'RPAREN' | 'AND' | 'OR' | 'WITH' | 'ID', value: string }> | null}
 */
function tokenizeSpdx(expression) {
  if (typeof expression !== 'string') return null;
  const trimmed = expression.trim();
  if (!trimmed) return null;
  const rawTokens = trimmed.split(/([()]|\s+)/).filter(tok => tok && !/^\s+$/.test(tok));
  if (!rawTokens.length) return null;
  const tokens = [];
  for (const tok of rawTokens) {
    if (tok === '(') tokens.push({ type: 'LPAREN', value: tok });
    else if (tok === ')') tokens.push({ type: 'RPAREN', value: tok });
    else if (tok === 'AND') tokens.push({ type: 'AND', value: tok });
    else if (tok === 'OR') tokens.push({ type: 'OR', value: tok });
    else if (tok === 'WITH') tokens.push({ type: 'WITH', value: tok });
    else if (SPDX_ID_RE.test(tok)) tokens.push({ type: 'ID', value: tok });
    else return null;
  }
  return tokens;
}

/**
 * Recursive-descent SPDX expression parser & permissive-policy evaluator.
 * Precedence: `WITH` > `AND` > `OR` with arbitrary parenthesized nesting.
 * Unparseable, empty, or strong-copyleft-forcing expressions fail closed (`allowed: false`).
 *
 * @param {string} expression
 * @returns {{ valid: boolean, allowed: boolean, reason: string | null }}
 */
export function evaluateSpdxExpression(expression) {
  const tokens = tokenizeSpdx(expression);
  if (!tokens) {
    return { valid: false, allowed: false, reason: 'unparseable-spdx-expression' };
  }
  let pos = 0;
  const peek = () => tokens[pos] ?? null;
  const consume = () => tokens[pos++] ?? null;

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'OR') {
      consume();
      const right = parseAnd();
      left = left || right;
    }
    return left;
  }

  function parseAnd() {
    let left = parsePrimary();
    while (peek()?.type === 'AND') {
      consume();
      const right = parsePrimary();
      left = left && right;
    }
    return left;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error('unexpected-eof');
    if (tok.type === 'LPAREN') {
      consume();
      const inner = parseOr();
      if (peek()?.type !== 'RPAREN') throw new Error('missing-closing-paren');
      consume();
      return inner;
    }
    if (tok.type !== 'ID') throw new Error(`unexpected-token:${tok.value}`);
    const licenseId = consume().value;
    if (peek()?.type === 'WITH') {
      consume();
      const exc = peek();
      if (!exc || exc.type !== 'ID') throw new Error('invalid-with-exception');
      const exceptionId = consume().value;
      if (!ALLOWED_SPDX_EXCEPTIONS.has(exceptionId)) {
        return false;
      }
    }
    return ALLOWED_SPDX_LICENSES.has(licenseId);
  }

  try {
    const allowed = parseOr();
    if (pos !== tokens.length) {
      return { valid: false, allowed: false, reason: `trailing-token:${tokens[pos].value}` };
    }
    return { valid: true, allowed, reason: allowed ? null : 'disallowed-or-unknown-spdx-license' };
  } catch (error) {
    return { valid: false, allowed: false, reason: error.message || 'invalid-spdx-syntax' };
  }
}

/**
 * Determine whether an SPDX license expression is disallowed (forces AGPL/GPL or fails to parse).
 * @param {string} expression
 * @returns {boolean}
 */
export function isStrongCopyleftLicense(expression) {
  const evaluated = evaluateSpdxExpression(expression);
  return !evaluated.valid || !evaluated.allowed;
}

function normalizeLicenseField(meta) {
  if (typeof meta?.license === 'string') return meta.license;
  if (meta?.license && typeof meta.license.type === 'string') return meta.license.type;
  if (Array.isArray(meta?.licenses)) {
    const parts = meta.licenses.map(item => (typeof item === 'string' ? item : item?.type)).filter(Boolean);
    return parts.length > 1 ? `(${parts.join(' OR ')})` : (parts[0] ?? '');
  }
  return '';
}

function isPlatformCompatible(meta, platform, arch) {
  const matches = (values, actual) => !Array.isArray(values)
    || (!values.includes(`!${actual}`) && (values.every(v => v.startsWith('!')) || values.includes(actual)));
  return matches(meta?.os, platform) && matches(meta?.cpu, arch);
}

function findInstalledPackage(rootDir, fromDir, name) {
  let current = fromDir;
  while (true) {
    const candidate = path.join(current, 'node_modules', ...name.split('/'));
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (path.resolve(current) === path.resolve(rootDir)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Audit production dependency closure (`dependencies` + installed compatible `optionalDependencies`)
 * in `package.json` + `node_modules` via recursive-descent SPDX evaluation.
 * Fails closed on missing required packages, zero audited packages when dependencies exist,
 * unparseable license metadata, or strong-copyleft (AGPL/GPL) obligations.
 *
 * @param {string} [root]
 * @param {{ platform?: string, arch?: string }} [opts]
 */
export async function checkProductionLicenses(root = ROOT, { platform = process.platform, arch = process.arch } = {}) {
  const pkgPath = path.join(root, 'package.json');
  const rootPkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  const violations = [];
  const missingRequired = [];
  const skippedOptional = [];

  const rootLic = normalizeLicenseField(rootPkg);
  const rootEval = evaluateSpdxExpression(rootLic);
  if (!rootEval.valid || !rootEval.allowed) {
    violations.push({ name: rootPkg.name || 'root', version: rootPkg.version || '0.0.0', license: rootLic || '(missing)', reason: rootEval.reason });
  }

  const visited = new Set();
  async function walk(name, fromDir, optional) {
    const dir = findInstalledPackage(root, fromDir, name);
    if (!dir) {
      if (optional) {
        skippedOptional.push({ name, reason: 'not-installed' });
      } else {
        missingRequired.push(name);
      }
      return;
    }
    const real = path.resolve(dir);
    if (visited.has(real)) return;
    let meta;
    try {
      meta = JSON.parse(await fs.readFile(path.join(real, 'package.json'), 'utf8'));
    } catch {
      violations.push({ name, version: 'unknown', license: '(unreadable-package-json)', reason: 'unreadable-package-json' });
      return;
    }
    if (optional && !isPlatformCompatible(meta, platform, arch)) {
      skippedOptional.push({ name, reason: 'incompatible-platform' });
      return;
    }
    visited.add(real);
    const lic = normalizeLicenseField(meta);
    const evaluated = evaluateSpdxExpression(lic);
    if (!evaluated.valid || !evaluated.allowed) {
      violations.push({ name: meta.name || name, version: meta.version || 'unknown', license: lic || '(missing)', reason: evaluated.reason });
    }
    const optMap = meta.optionalDependencies ?? {};
    const allDeps = { ...(meta.dependencies ?? {}), ...optMap };
    for (const dep of Object.keys(allDeps).sort()) {
      // Per npm semantics, a package listed in both `dependencies` and `optionalDependencies` is optional.
      const isOptional = Object.hasOwn(optMap, dep);
      await walk(dep, real, isOptional);
    }
  }

  const rootOptMap = rootPkg.optionalDependencies ?? {};
  const rootDepsMap = rootPkg.dependencies ?? {};
  const rootAllDeps = Object.keys({ ...rootDepsMap, ...rootOptMap }).sort();
  const rootRequiredOnly = Object.keys(rootDepsMap).filter(dep => !Object.hasOwn(rootOptMap, dep));
  for (const dep of rootAllDeps) {
    await walk(dep, root, Object.hasOwn(rootOptMap, dep));
  }

  const zeroAuditFailure = rootRequiredOnly.length > 0 && visited.size === 0;
  return {
    ok: violations.length === 0 && missingRequired.length === 0 && !zeroAuditFailure,
    packagesAudited: visited.size,
    violations,
    missingRequired,
    skippedOptional,
  };
}

export function validateJsdocBlocks(relPath, content) {
  const errors = [];
  const blockRe = /\/\*\*[\s\S]*?\*\//g;
  let match;
  while ((match = blockRe.exec(content)) !== null) {
    const block = match[0];
    const startLine = content.slice(0, match.index).split(/\r?\n/).length;
    const lines = block.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const tagMatch = /@(param|returns|return|type|typedef)\s+\{/.exec(line);
      if (!tagMatch) continue;
      let depth = 0;
      let closed = false;
      const fromBrace = block.indexOf('{', lines.slice(0, i).join('\n').length + tagMatch.index);
      for (let pos = fromBrace; pos < block.length; pos++) {
        if (block[pos] === '{') depth++;
        else if (block[pos] === '}') {
          depth--;
          if (depth === 0) { closed = true; break; }
        }
      }
      if (!closed) {
        errors.push({ file: relPath, line: startLine + i, detail: `unclosed JSDoc @${tagMatch[1]} type brace` });
      }
    }
  }
  return errors;
}

export async function checkStaticSyntaxAndJsdoc(root = ROOT) {
  const files = [];
  for (const dir of SYNTAX_DIRS) await collectFiles(root, dir, JS_SYNTAX_EXT_RE, files);
  const errors = [];
  const importRe = /(?:^|\n)[ \t]*import\s+(?:[^;]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const rel of files) {
    const abs = path.join(root, rel);
    const check = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
    if (check.status !== 0) {
      errors.push({ file: rel.replace(/\\/g, '/'), detail: (check.stderr || check.stdout || 'syntax error').trim().slice(0, 200) });
      continue;
    }
    const content = await fs.readFile(abs, 'utf8');
    let m;
    while ((m = importRe.exec(content)) !== null) {
      const target = path.resolve(path.dirname(abs), m[1]);
      if (!existsSync(target)) {
        errors.push({ file: rel.replace(/\\/g, '/'), detail: `broken relative import: ${m[1]}` });
      }
    }
    for (const jsdocErr of validateJsdocBlocks(rel.replace(/\\/g, '/'), content)) {
      errors.push({ file: jsdocErr.file, detail: `L${jsdocErr.line}: ${jsdocErr.detail}` });
    }
  }
  return { filesChecked: files.length, errors };
}

export async function checkLicense(root = ROOT) {
  const licensePath = path.join(root, 'LICENSE');
  try {
    const raw = await fs.readFile(licensePath, 'utf8');
    const ok = raw.includes('Apache License') && raw.includes('Version 2.0');
    return { ok, detail: ok ? 'Apache-2.0 LICENSE 齐备' : 'LICENSE 缺少 Apache-2.0 正文' };
  } catch {
    return { ok: false, detail: '根目录缺少 LICENSE 文件' };
  }
}

function parseGateArgs(argv = []) {
  const opts = { ossExport: false, root: ROOT, skipTests: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--oss-export') opts.ossExport = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--root') {
      const value = argv[++i];
      if (!value || !path.isAbsolute(value)) throw new Error('--root 必须提供绝对目录路径。');
      opts.root = path.resolve(value);
    } else {
      throw new Error(`未知门禁参数：${arg}`);
    }
  }
  return opts;
}

async function main() {
  const cli = parseGateArgs(process.argv.slice(2));
  const targetRoot = cli.root;
  const results = [];
  let failed = false;

  function record(name, ok, detail = '') {
    results.push({ name, ok, detail });
    if (!ok) failed = true;
  }

  if (!cli.ossExport) {
    // 1. STATE.md line cap & required sections (dev repo only; skipped in --oss-export)
    {
      const statePath = path.join(targetRoot, 'STATE.md');
      const raw = await fs.readFile(statePath, 'utf8');
      const lines = raw.split(/\r?\n/);
      const lineCount = lines.at(-1) === '' ? lines.length - 1 : lines.length;
      const hasNext = /^## 下一步/m.test(raw);
      const hasReject = /^## 不做/m.test(raw);
      const ok = lineCount <= MAX_STATE_LINES && hasNext && hasReject;
      record(
        'STATE.md 精简上限与必填栏',
        ok,
        `${lineCount}/${MAX_STATE_LINES} 行，下一步=${hasNext}，不做=${hasReject}`,
      );
    }

    // 2. Version consistency between package.json and STATE.md (dev repo only; skipped in --oss-export)
    {
      const pkg = JSON.parse(await fs.readFile(path.join(targetRoot, 'package.json'), 'utf8'));
      const stateRaw = await fs.readFile(path.join(targetRoot, 'STATE.md'), 'utf8');
      const versionOk = typeof pkg.version === 'string' && stateRaw.includes(pkg.version);
      record('package.json 与 STATE.md 版本一致', versionOk, `package.json=${pkg.version}`);
    }
  }

  // 3. No stale experiments/ directory
  {
    let exists = false;
    try {
      await fs.lstat(path.join(targetRoot, 'experiments'));
      exists = true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    record('experiments/ 已清空', !exists, exists ? '检测到残留 experiments/ 目录' : '干净');
  }

  // 4. Root Apache-2.0 LICENSE
  {
    const lic = await checkLicense(targetRoot);
    record('根目录 Apache-2.0 开源许可证', lic.ok, lic.detail);
  }

  // 5. Personal path / private domain / secret literal / commercial font leak scan
  {
    const hygiene = cli.ossExport
      ? await scanOssTreeHygiene(targetRoot, { includeTests: true })
      : await scanSourceHygiene(targetRoot, { includePublicTests: true, ossExport: false });
    const ok = hygiene.violations.length === 0;
    const detail = ok
      ? `扫描 ${hygiene.filesScanned} 个${cli.ossExport ? '开源全树（含 test/）' : '源码/配置/公开测试'}文件，0 违规`
      : hygiene.violations.slice(0, 8).map(v => `${v.file}:${v.line}[${v.rule}]`).join(', ');
    record('个人路径、私钥与商业字体合规拦截', ok, detail);
  }

  // 6. Production dependency copyleft (AGPL/GPL) license audit
  {
    const depLic = await checkProductionLicenses(targetRoot);
    const detail = depLic.ok
      ? `审计 ${depLic.packagesAudited} 个生产与可选依赖包，0 个 AGPL/GPL 强传染许可`
      : [
          ...depLic.missingRequired.slice(0, 4).map(name => `missing:${name}`),
          ...depLic.violations.slice(0, 6).map(v => `${v.name}@${v.version}[${v.license}:${v.reason}]`),
        ].join(', ') || '审计包数为 0';
    record('生产依赖许可证合规门禁（禁 AGPL/GPL）', depLic.ok, detail);
  }

  // 7. Static syntax, relative import & JSDoc type annotation validation
  {
    const staticCheck = await checkStaticSyntaxAndJsdoc(targetRoot);
    const ok = staticCheck.errors.length === 0;
    const detail = ok
      ? `检查 ${staticCheck.filesChecked} 个模块，语法/导入/JSDoc 全绿`
      : staticCheck.errors.slice(0, 5).map(e => `${e.file}: ${e.detail}`).join(' | ');
    record('静态语法、导入与 JSDoc 类型门禁', ok, detail);
  }

  // 8. Deterministic core & regression tests (missing ANY required file fails immediately!)
  if (!cli.skipTests) {
    const testFiles = [
      'test/desktop-methods.test.mjs',
      'test/foundation.test.mjs',
      'test/invariants.test.mjs',
      'test/send-gate.test.mjs',
      'test/batch218-relay-and-approval.test.mjs',
      'test/batch219-change-notice-and-approval.test.mjs',
      'test/batch3-remote-gateway.test.mjs',
      'test/m0-foundation-cleanup.test.mjs',
      'test/m1a-sqlite-store.test.mjs',
      'test/m1a-git-tree-snapshot.test.mjs',
      'test/m1b-daemon-fault-injection.test.mjs',
      'test/m2-incremental-and-stores.test.mjs',
      'test/m2-virtual-ui-and-clean-bundle.test.mjs',
      'test/m3-cloud-and-sync.test.mjs',
      'test/m4-native-tools-and-guard.test.mjs',
      'test/m4-plugins-and-engines.test.mjs',
      'test/m45-preview-and-diff-quote.test.mjs',
      'test/m45-ux-elevation.test.mjs',
      'test/m45-mobile-ui.test.mjs',
      'test/m45-bridge-hardening.test.mjs',
      'test/m5-slim-and-oss-hygiene.test.mjs',
      'test/m46-bridge-resilience-fault-injection.test.mjs',
      'test/w4-kernel-and-providers.test.mjs',
      'test/w4-native-mcp-and-plugins.test.mjs',
      'test/w4-components-and-oss-export.test.mjs',
      'test/w4-gateway-origin-and-drafts.test.mjs',
      'test/w4-desktop-kernel-integration.test.mjs',
      'test/w4-ui-engines-components-search.test.mjs',
      'test/w5-memory-slim-and-checkpoint.test.mjs',
      'test/w5-relay-health-balance.test.mjs',
      'test/w5-onboarding-and-diagnostic.test.mjs',
      'test/w5-ci-and-build-info.test.mjs',
      'test/project-snapshots.test.mjs',
      'test/project-snapshots-host.test.mjs',
      'test/local-conversations.test.mjs',
      'test/runtime-snapshot.test.mjs',
    ];
    const missingTests = testFiles.filter(f => !existsSync(path.join(targetRoot, f)));
    if (missingTests.length) {
      record('核心确定性门禁单测', false, `缺少必需测试文件：${missingTests.join(', ')}`);
    } else {
      const run = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...testFiles], {
        cwd: targetRoot,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      });
      const combinedOutput = `${run.stdout || ''}\n${run.stderr || ''}`.trim();
      const failureLines = combinedOutput
        .split(/\r?\n/)
        .filter(line => /^\s*✖|AssertionError|^\s*(?:Type|Range|Reference|Syntax)?Error:/.test(line))
        .slice(0, 8)
        .join(' | ');
      record(
        '核心确定性门禁单测',
        run.status === 0,
        run.status === 0
          ? `${testFiles.length} 组测试全绿`
          : (`${run.error ? `spawnError=${run.error.message} | ` : ''}${failureLines || combinedOutput.slice(-800) || `exit ${run.status}`}`).slice(0, 1800),
      );
    }
  }

  for (const item of results) {
    console.log(`${item.ok ? 'PASS' : 'FAIL'} | ${item.name} | ${item.detail}`);
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
