/**
 * Bundled ES module migrated from legacy ui/markdown.mjs.
 * @module ui-src/lib/legacy-modules/markdown
 */
import MarkdownIt from '../../../ui/vendor/markdown-it.mjs';

export function externalUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

// Parse local Windows file path destinations such as `<C:/.../file.html:1>` or `D:\a\b.js:12:4`.
// Strictly rejects file://, relative paths, traversal (`..`), and control chars.
export function localFileDestination(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let raw = value.trim();
  if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1).trim();
  // Decode percent-encoded UTF-8 sequences emitted by markdown-it normalizeLink
  try { raw = decodeURIComponent(raw); } catch { /* keep raw if malformed percent */ }
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const match = /^([A-Za-z]:[/\\][^<>|"*?:]+?)(?::(\d+)(?::(\d+))?)?$/.exec(raw);
  if (!match) return null;
  const filePath = match[1].replace(/\\/g, '/');
  const segments = filePath.slice(3).split('/');
  if (!segments.length || segments.some(seg => !seg || seg === '.' || seg === '..')) return null;
  const line = match[2] ? Number.parseInt(match[2], 10) : null;
  const col = match[3] ? Number.parseInt(match[3], 10) : null;
  return { path: filePath, line: Number.isSafeInteger(line) ? line : null, col: Number.isSafeInteger(col) ? col : null };
}

const md = new MarkdownIt({ html: false, linkify: false, typographer: false, breaks: true });
const escape = md.utils.escapeHtml;
md.validateLink = value => Boolean(externalUrl(value) || localFileDestination(value));
md.renderer.rules.link_open = (tokens, index, _options, env) => {
  const href = tokens[index].attrGet('href');
  const url = externalUrl(href);
  env.__linkStack ??= [];
  if (url) {
    env.__linkStack.push('a');
    return `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">`;
  }
  const local = localFileDestination(href);
  if (local) {
    env.__linkStack.push('button');
    const lineAttr = local.line ? ` data-local-line="${local.line}"` : '';
    const title = local.line ? `${local.path}:${local.line}` : local.path;
    return `<button type="button" class="local-file-link" data-local-path="${escape(local.path)}"${lineAttr} title="${escape(title)}">`;
  }
  env.__linkStack.push('span');
  return '<span>';
};
md.renderer.rules.link_close = (_tokens, _index, _options, env) => {
  const tag = env?.__linkStack?.pop?.() ?? 'a';
  return `</${tag}>`;
};
// Model output never loads images or other remote resources automatically.
md.renderer.rules.image = (tokens, index) => `<span class="image-reference">图片：${escape(tokens[index].content || '未命名图片')}（未加载）</span>`;
md.renderer.rules.fence = (tokens, index) => {
  const token = tokens[index];
  const language = token.info.trim().split(/\s+/)[0].slice(0, 40) || 'text';
  return `<section class="code-block"><div class="code-toolbar"><span>${escape(language)}</span><button type="button" class="copy-button" data-copy-code aria-live="polite">复制代码</button></div><pre tabindex="0" aria-label="${escape(language)} 代码"><code>${escape(token.content)}</code></pre></section>`;
};
md.renderer.rules.code_block = (tokens, index) => md.renderer.rules.fence(tokens, index);
const tableOpen = md.renderer.rules.table_open;
md.renderer.rules.table_open = (...args) => '<div class="table-scroll" tabindex="0" role="region" aria-label="表格">' + (tableOpen ? tableOpen(...args) : '<table>');
md.renderer.rules.table_close = () => '</table></div>';

export function renderMarkdown(value) {
  // Long output remains available as literal text; avoid pathological parser work.
  const text = typeof value === 'string' ? value : '';
  if (text.length > 100000) return `<pre class="literal-output">${escape(text)}</pre>`;
  return md.render(text);
}

export function diffLines(value, limit = 500) {
  const lines = String(value ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  let oldLine = null, newLine = null;
  const rows = lines.slice(0, limit).map(text => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    let type = 'context', old = '', next = '';
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); type = 'hunk'; }
    else if (/^(diff |index |--- |\+\+\+ |new file |deleted file |rename |similarity |Binary files|GIT binary patch)/.test(text)) type = 'meta';
    else if (text.startsWith('+')) { type = 'add'; next = newLine ?? ''; if (newLine !== null) newLine++; }
    else if (text.startsWith('-')) { type = 'delete'; old = oldLine ?? ''; if (oldLine !== null) oldLine++; }
    else if (text.startsWith(' ')) { old = oldLine ?? ''; next = newLine ?? ''; if (oldLine !== null) oldLine++; if (newLine !== null) newLine++; }
    else type = 'meta';
    return { text, type, old, next };
  });
  return { rows, total: lines.length, remaining: Math.max(0, lines.length - limit) };
}
