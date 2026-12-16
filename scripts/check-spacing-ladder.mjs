#!/usr/bin/env node
// The Code 样式规范与防跑偏静态检查器
//
// 扫描真实样式源码（ui-src/styles/*.css + ui/ 独立静态样式，跳过 Vite 编译产物 ui/style.css），
// 检查四类约束：
//   1. raw-color       业务样式禁止新增裸颜色（须用 tokens.css 语义变量；自动豁免黑白透明蒙版、#fff/#000、系统关闭红）
//   2. font-size-floor 全应用硬红线：禁止出现 < 12px 的字号
//   3. raw-font-size   业务样式新增字号须使用 --fs-* 令牌（豁免 0px 与 .icon-button 18px 字符图标）
//   4. thick-border    禁止给容器加 >= 2px 粗边框（豁免焦点环、选中下划线/边条、加载转圈、复选框勾）
//   5. spacing-ladder  margin/padding/gap/scroll-padding 的 px 须落入阶梯 0/2/4/6/8/12/16/20/24/32/40/48/64
//
// 用法：
//   node scripts/check-spacing-ladder.mjs --changed [--base <ref>] [--json]  # 增量门禁：仅检查本次改动行（推荐）
//   node scripts/check-spacing-ladder.mjs --report [--json]                  # 全量盘点报告（退出码 0）
//   node scripts/check-spacing-ladder.mjs [--strict] [--json] [file...]      # 全量或指定文件严格检查（有违规退出码 1）

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LADDER = new Set([0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 64]);
const SPACING_PROP = /^(margin|padding|gap|row-gap|column-gap|scroll-padding)(-[a-z]+)?$/;
const BORDER_PROP = /^border(-(top|right|bottom|left|inline|inline-start|inline-end|block|block-start|block-end))?(-width)?$/;
const BLEED_SELECTORS = new Set(['.brand', 'body[data-nav-overlay=true] .brand']);
const TOKEN_DEFINITION_FILES = new Set([
  'ui-src/styles/tokens.css',
  'ui/appearance-preview.css',
]);
const ALLOWED_RAW_HEX = new Set([
  '#fff',
  '#ffffff',
  '#000',
  '#000000',
  '#e81123',
  '#c50f1f',
]);

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

export function discoverStyleFiles(root = ROOT) {
  const files = [];
  const walkCss = (dir, prefix) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walkCss(path.join(dir, entry.name), `${prefix}/${entry.name}`);
      } else if (entry.isFile() && entry.name.endsWith('.css')) {
        files.push(`${prefix}/${entry.name}`);
      }
    }
  };
  walkCss(path.join(root, 'ui-src', 'styles'), 'ui-src/styles');
  const uiDir = path.join(root, 'ui');
  if (existsSync(uiDir)) {
    for (const entry of readdirSync(uiDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.css') && entry.name !== 'style.css') {
        files.push(`ui/${entry.name}`);
      }
    }
  }
  return files.sort();
}

function stripCommentsPreserveLines(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '));
}

function stripVarFallbacks(value) {
  let out = value;
  let prev;
  do {
    prev = out;
    out = out.replace(/var\([^()]*\)/g, 'var()');
  } while (out !== prev);
  return out;
}

function parseCssDeclarations(css) {
  const clean = stripCommentsPreserveLines(css);
  const declarations = [];
  const lineStarts = [0];
  for (let i = 0; i < clean.length; i += 1) {
    if (clean[i] === '\n') lineStarts.push(i + 1);
  }
  const lineOf = offset => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const stack = [];
  let tokenStart = 0;
  let inString = null;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inString) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }

    if (ch === '{') {
      const header = clean.slice(tokenStart, i).trim().replace(/\s+/g, ' ');
      const isAtWrapper = /^@(media|supports|container|layer|scope|document)\b/i.test(header);
      const isSkippedAt = /^@(keyframes|-webkit-keyframes|font-face|property|page)\b/i.test(header);
      const parentSkipped = stack.some(frame => frame.skip);
      stack.push({
        selector: header,
        isAtWrapper,
        skip: parentSkipped || isSkippedAt,
        hasBorderRadiusCircle: false,
      });
      tokenStart = i + 1;
    } else if (ch === ';' || ch === '}') {
      const top = stack.at(-1);
      if (top && !top.skip && !top.isAtWrapper) {
        const rawDecl = clean.slice(tokenStart, i);
        const colon = rawDecl.indexOf(':');
        if (colon > 0) {
          const leadWs = rawDecl.length - rawDecl.trimStart().length;
          const property = rawDecl.slice(0, colon).trim().toLowerCase();
          const value = rawDecl.slice(colon + 1).trim();
          if (property && value && !property.includes('{') && !property.includes('}')) {
            if (property === 'border-radius' && /\b(50%|999px)\b/.test(value)) {
              top.hasBorderRadiusCircle = true;
            }
            declarations.push({
              selector: top.selector,
              property,
              value,
              line: lineOf(tokenStart + leadWs),
              frame: top,
            });
          }
        }
      }
      if (ch === '}') {
        stack.pop();
      }
      tokenStart = i + 1;
    }
  }
  return declarations;
}

function isAllowedNeutralRgb(fnMatch) {
  const inner = fnMatch.slice(fnMatch.indexOf('(') + 1, -1).trim();
  // Match rgb(0 0 0 / 0.1), rgba(0, 0, 0, .2), rgb(255, 255, 255, 0.5), etc.
  const nums = inner.replace(/\//g, ' ').split(/[\s,]+/).filter(Boolean);
  if (nums.length < 3) return false;
  const [r, g, b] = nums.slice(0, 3).map(Number);
  if (![r, g, b].every(Number.isFinite)) return false;
  const isPureBlackOrWhite = (r === 0 && g === 0 && b === 0) || (r === 255 && g === 255 && b === 255);
  return isPureBlackOrWhite && nums.length >= 4;
}

function findDisallowedColors(value) {
  const withoutUrls = value.replace(/url\([^)]*\)/gi, '');
  const hits = [];

  for (const m of withoutUrls.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
    const hex = m[0].toLowerCase();
    if (!ALLOWED_RAW_HEX.has(hex)) hits.push(m[0]);
  }
  for (const m of withoutUrls.matchAll(/\b(?:rgba?|hsla?)\([^()]+\)/gi)) {
    const fn = m[0];
    if (/\bvar\(/i.test(fn)) continue;
    if (/^rgba?\(/i.test(fn) && isAllowedNeutralRgb(fn)) continue;
    hits.push(fn);
  }
  return hits;
}

function isExemptThickBorder(decl) {
  const sel = decl.selector;
  if (/:focus(-visible)?\b/.test(sel)) return true;
  if (/\[aria-(selected|current|busy)=/i.test(sel)) return true;
  if (/input\[type=checkbox\]/i.test(sel)) return true;
  if (/\.spinner\b|::after\b|::before\b/.test(sel) && (decl.frame.hasBorderRadiusCircle || /transparent/.test(decl.value))) {
    return true;
  }
  // Single-side accent/active indicator line (e.g. tabs bottom underline or active left rail bar)
  if (/^border-(bottom|left|right|top)(-width)?$/.test(decl.property)) {
    if (/\.tabs\b|\.active\b|is-active|\[data-active|aria-selected|aria-pressed|blockquote\b/i.test(sel)) {
      return true;
    }
  }
  return false;
}

export function lintCssContent(file, css, changedLines = null) {
  const rel = toPosix(file);
  const isTokenFile = TOKEN_DEFINITION_FILES.has(rel);
  const declarations = parseCssDeclarations(css);
  const violations = [];
  const stats = {
    declarations: declarations.length,
    spacingDeclarations: 0,
    spacingValues: 0,
    exemptNegative: 0,
    exemptBleed: 0,
  };

  for (const decl of declarations) {
    if (changedLines && !changedLines.has(decl.line)) continue;
    const { selector, property, value, line } = decl;
    if (property.startsWith('--')) continue;

    // 1. Spacing ladder
    if (SPACING_PROP.test(property)) {
      stats.spacingDeclarations += 1;
      const valueWithoutVarFallbacks = stripVarFallbacks(value);
      for (const match of valueWithoutVarFallbacks.matchAll(/(-?\d+(?:\.\d+)?)px/g)) {
        const px = Number(match[1]);
        stats.spacingValues += 1;
        if (px < 0) { stats.exemptNegative += 1; continue; }
        if (LADDER.has(px)) continue;
        if (BLEED_SELECTORS.has(selector) && value.includes('var(--sidebar-inset)')) {
          stats.exemptBleed += 1;
          continue;
        }
        violations.push({
          rule: 'spacing-ladder',
          file: rel,
          line,
          selector,
          property,
          value,
          detail: `${px}px 不在间距阶梯`,
        });
      }
    }

    // 2. Font-size floor (< 12px) & raw font-size
    if (property === 'font-size') {
      const valueWithoutVars = stripVarFallbacks(value);
      for (const match of valueWithoutVars.matchAll(/(\d+(?:\.\d+)?)px/g)) {
        const px = Number(match[1]);
        if (px === 0) continue;
        if (px < 12) {
          violations.push({
            rule: 'font-size-floor',
            file: rel,
            line,
            selector,
            property,
            value,
            detail: `${px}px 低于 12px 字号硬底线`,
          });
        } else if (!isTokenFile && !(px === 18 && /\.icon-button\b/.test(selector))) {
          violations.push({
            rule: 'raw-font-size',
            file: rel,
            line,
            selector,
            property,
            value,
            detail: `裸字号 ${px}px，应改用 --fs-* 令牌`,
          });
        }
      }
    }

    // 3. Raw colors (outside token definition files)
    if (!isTokenFile && property !== 'content') {
      const badColors = findDisallowedColors(value);
      for (const color of badColors) {
        violations.push({
          rule: 'raw-color',
          file: rel,
          line,
          selector,
          property,
          value,
          detail: `裸颜色 ${color}，应改用 tokens.css 语义变量`,
        });
      }
    }

    // 4. Thick borders (>= 2px)
    if (BORDER_PROP.test(property) && !/\bnone\b/.test(value) && !isExemptThickBorder(decl)) {
      const valueWithoutVars = stripVarFallbacks(value);
      for (const match of valueWithoutVars.matchAll(/(\d+(?:\.\d+)?)px/g)) {
        const px = Number(match[1]);
        if (px >= 2) {
          violations.push({
            rule: 'thick-border',
            file: rel,
            line,
            selector,
            property,
            value,
            detail: `粗边框 ${px}px（容器边框应 ≤ 1px）`,
          });
        }
      }
    }
  }

  return { stats, violations };
}

function getChangedCssLines(root, baseRef) {
  const changedByFile = new Map();
  const allowedFiles = new Set(discoverStyleFiles(root));

  const parseDiff = diffText => {
    let currentFile = null;
    for (const line of diffText.split(/\r?\n/)) {
      if (line.startsWith('+++ b/')) {
        const rel = line.slice(6).trim();
        currentFile = allowedFiles.has(rel) ? rel : null;
        continue;
      }
      if (!currentFile) continue;
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        const start = Number(hunk[1]);
        const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
        if (count > 0) {
          if (!changedByFile.has(currentFile)) changedByFile.set(currentFile, new Set());
          const set = changedByFile.get(currentFile);
          for (let n = start; n < start + count; n += 1) set.add(n);
        }
      }
    }
  };

  const diffArgsList = baseRef
    ? [['diff', '--unified=0', '--no-color', `${baseRef}...HEAD`], ['diff', '--unified=0', '--no-color']]
    : [['diff', '--unified=0', '--no-color', 'HEAD'], ['diff', '--unified=0', '--no-color']];

  for (const args of diffArgsList) {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (res.status === 0 && res.stdout) parseDiff(res.stdout);
  }

  const untracked = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (untracked.status === 0 && untracked.stdout) {
    for (const raw of untracked.stdout.split(/\r?\n/)) {
      const rel = toPosix(raw.trim());
      if (allowedFiles.has(rel)) {
        // null means check every line of this newly added CSS file
        changedByFile.set(rel, null);
      }
    }
  }

  return changedByFile;
}

function runCli() {
  const args = process.argv.slice(2);
  let jsonOut = false;
  let changedOnly = false;
  let reportOnly = false;
  let baseRef = null;
  let onlyRule = null;
  const explicitFiles = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json') jsonOut = true;
    else if (arg === '--changed') changedOnly = true;
    else if (arg === '--report') reportOnly = true;
    else if (arg === '--strict' || arg === '--all') { /* default strict exit on violations */ }
    else if (arg === '--base' && args[i + 1]) { baseRef = args[++i]; }
    else if (arg.startsWith('--only=')) { onlyRule = arg.slice(7); }
    else if (!arg.startsWith('--')) explicitFiles.push(arg);
  }

  let targets = [];
  if (explicitFiles.length) {
    targets = explicitFiles.map(f => ({
      rel: toPosix(path.isAbsolute(f) ? path.relative(ROOT, f) : f),
      abs: path.isAbsolute(f) ? f : path.resolve(ROOT, f),
      lines: null,
    }));
  } else if (changedOnly) {
    const changedMap = getChangedCssLines(ROOT, baseRef);
    targets = [...changedMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([rel, lines]) => ({
      rel,
      abs: path.join(ROOT, rel),
      lines,
    }));
  } else {
    targets = discoverStyleFiles(ROOT).map(rel => ({
      rel,
      abs: path.join(ROOT, rel),
      lines: null,
    }));
  }

  const allViolations = [];
  const totals = {
    filesScanned: targets.length,
    declarations: 0,
    spacingDeclarations: 0,
    spacingValues: 0,
    exemptNegative: 0,
    exemptBleed: 0,
  };

  for (const target of targets) {
    if (!existsSync(target.abs)) continue;
    const css = readFileSync(target.abs, 'utf8');
    const { stats, violations } = lintCssContent(target.rel, css, target.lines);
    totals.declarations += stats.declarations;
    totals.spacingDeclarations += stats.spacingDeclarations;
    totals.spacingValues += stats.spacingValues;
    totals.exemptNegative += stats.exemptNegative;
    totals.exemptBleed += stats.exemptBleed;
    for (const v of violations) {
      if (!onlyRule || v.rule === onlyRule) allViolations.push(v);
    }
  }

  const byRule = {};
  for (const v of allViolations) {
    byRule[v.rule] = (byRule[v.rule] || 0) + 1;
  }

  if (jsonOut) {
    console.log(JSON.stringify({ mode: changedOnly ? 'changed' : 'full', stats: totals, byRule, violations: allViolations }, null, 2));
  } else if (changedOnly && targets.length === 0) {
    console.log('样式增量检查：本次无改动 CSS 源码文件，通过（0 违规）。');
  } else {
    const summaryParts = Object.entries(byRule).map(([k, n]) => `${k}=${n}`).join('，') || '无';
    console.log(
      `样式检查（${changedOnly ? '增量改动行' : '全量源码'}，${totals.filesScanned} 文件，${totals.declarations} 条声明）：违规 ${allViolations.length}（${summaryParts}）。`,
    );
    const maxPrint = reportOnly ? 40 : allViolations.length;
    for (const item of allViolations.slice(0, maxPrint)) {
      console.log(`  [${item.rule}] ${item.file}:${item.line} :: ${item.selector} :: ${item.property}: ${item.value}（${item.detail}）`);
    }
    if (allViolations.length > maxPrint) {
      console.log(`  … 其余 ${allViolations.length - maxPrint} 条可加 --json 查看完整清单。`);
    }
  }

  process.exit(reportOnly ? 0 : (allViolations.length ? 1 : 0));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
