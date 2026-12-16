/**
 * Bundled ES module migrated from legacy ui/conversation-find.mjs.
 * @module ui-src/lib/legacy-modules/conversation-find
 */
// Finds only text already mounted by the message renderer. Ranges leave the
// rendered nodes and their listeners intact; nothing is loaded from archives.
const ROOTS = '.message-text, .message .markdown-body, .command-full, .execution-output pre, .diff-code, .unknown-activity';
const EXCLUDE = 'button, input, textarea, select, option, svg, script, style, [hidden], [aria-hidden="true"], [role="menu"], [role="menuitem"], .message-meta, .execution-meta, .execution-status, .code-toolbar, .content-note, .message-actions, .message-action-menu, .diff-number';
const BLOCKS = new Set(['P', 'DIV', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'TD', 'TH']);
const MAX_CHARACTERS = 2_000_000;
const MAX_MATCHES = 1000;
const MAX_NODES = 100_000;
const owners = new WeakMap();
const ALL = 'conversation-find-all', CURRENT = 'conversation-find-current';
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function searchableRoots(container) {
  if (!container) return [];
  const roots = [...container.querySelectorAll(ROOTS)].filter(node => !node.closest(EXCLUDE));
  return roots.filter(node => { const parent = node.parentElement?.closest(ROOTS); return !parent || !container.contains(parent); });
}

function textIndex(root, budget) {
  const parts = [], segments = [];
  let length = 0, visited = 0, limited = false;
  const append = value => { if (!value) return; parts.push(value); length += value.length; };
  const breakLine = () => { if (length && parts.at(-1)?.at(-1) !== '\n' && length < budget) append('\n'); };
  const visit = node => {
    if (length >= budget || visited++ >= MAX_NODES) { limited = true; return; }
    if (node.nodeType === 3) {
      const value = node.data.slice(0, budget - length);
      if (value.length !== node.data.length) limited = true;
      if (value) { segments.push({ node, start: length, end: length + value.length }); append(value); }
    } else if (node.nodeType === 1) {
      if (node.matches(EXCLUDE)) { breakLine(); return; }
      if (node.tagName === 'BR') { breakLine(); return; }
      const block = node !== root && BLOCKS.has(node.tagName);
      if (block) breakLine();
      for (const child of node.childNodes) { visit(child); if (length >= budget || visited >= MAX_NODES) { limited = true; break; } }
      if (block) breakLine();
    }
  };
  visit(root);
  return { text: parts.join(''), segments, length, limited };
}

function segmentAt(segments, offset) {
  let low = 0, high = segments.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1, part = segments[middle];
    if (offset < part.start) high = middle - 1;
    else if (offset >= part.end) low = middle + 1;
    else return part;
  }
  return null;
}

function matchRange(document, index, start, end) {
  const first = segmentAt(index.segments, start), last = segmentAt(index.segments, end - 1);
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, start - first.start); range.setEnd(last.node, end - last.start);
  return range;
}

/** One active find bar per document. Global shortcuts remain with the caller. */
export function mountConversationFind({ element, getContainer, getScrollContainer }) {
  const document = element.ownerDocument, view = document.defaultView;
  const make = (tag, className, text) => { const node = document.createElement(tag); node.className = className; if (text) node.textContent = text; return node; };
  element.classList.add('conversation-find'); element.hidden = true;
  element.setAttribute('role', 'search'); element.setAttribute('aria-label', '会话内查找');
  const row = make('div', 'conversation-find-row');
  const input = make('input', 'conversation-find-input'); input.type = 'search'; input.maxLength = 256;
  input.placeholder = '在当前会话中查找'; input.setAttribute('aria-label', '查找已加载的会话内容'); input.autocomplete = 'off'; input.spellcheck = false;
  const count = make('span', 'conversation-find-count', '输入关键词'); count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite'); count.setAttribute('aria-atomic', 'true');
  const controls = make('div', 'conversation-find-controls');
  const button = (label, title, symbol, iconClass = '') => {
    const node = make('button', 'icon-button small'); node.type = 'button'; node.setAttribute('aria-label', label); node.title = title;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('aria-hidden', 'true');
    if (iconClass) svg.setAttribute('class', iconClass);
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use'); use.setAttribute('href', `#${symbol}`); svg.append(use); node.append(svg);
    controls.append(node); return node;
  };
  const previous = button('上一个匹配', '上一个匹配（Shift+Enter）', 'i-arrow-down', 'conversation-find-up');
  const next = button('下一个匹配', '下一个匹配（Enter）', 'i-arrow-down');
  const dismiss = button('关闭查找', '关闭查找（Esc）', 'i-close');
  const note = make('p', 'conversation-find-note');
  row.append(input, count, controls); element.replaceChildren(row, note);
  let opened = false, returnFocus = null, ranges = [], active = -1, limited = false, timer = null, boundContainer = null;
  const supported = Boolean(view.CSS?.highlights && typeof view.Highlight === 'function');
  const clearHighlights = () => { view.CSS?.highlights?.delete(ALL); view.CSS?.highlights?.delete(CURRENT); };
  const paint = () => {
    clearHighlights();
    if (supported && ranges.length) {
      view.CSS.highlights.set(ALL, new view.Highlight(...ranges));
      if (active >= 0) view.CSS.highlights.set(CURRENT, new view.Highlight(ranges[active]));
    }
    previous.disabled = next.disabled = ranges.length === 0;
    count.textContent = !input.value.trim() ? '输入关键词' : !ranges.length ? '没有匹配' : `${active + 1} / ${ranges.length.toLocaleString()}${limited ? '+' : ''}`;
    count.setAttribute('aria-label', !ranges.length ? count.textContent : `第 ${active + 1} 处，共 ${ranges.length.toLocaleString()}${limited ? ' 处以上' : ' 处'}匹配`);
    const parts = [];
    if (limited) parts.push('内容较长：最多检索前200万字符、显示前1,000处匹配。');
    if (!supported) parts.push('当前环境不支持文字高亮，可用上下箭头定位。');
    note.textContent = parts.join(' ');
    note.hidden = parts.length === 0;
  };
  const disclosureChanged = event => {
    if (event.type === 'click' && !event.target.closest?.('.show-more')) return;
    queueMicrotask(() => { if (opened) refresh(); });
  };
  const bindContainer = () => {
    const target = getContainer?.() ?? null;
    if (target === boundContainer) return target;
    boundContainer?.removeEventListener('toggle', disclosureChanged, true);
    boundContainer?.removeEventListener('click', disclosureChanged);
    boundContainer = target;
    boundContainer?.addEventListener('toggle', disclosureChanged, true);
    boundContainer?.addEventListener('click', disclosureChanged);
    return target;
  };
  function refresh() {
    if (!opened) return;
    clearTimeout(timer); timer = null;
    ranges = []; limited = false;
    const container = bindContainer(), query = input.value.trim();
    if (query && container) {
      let characters = 0;
      const roots = searchableRoots(container);
      search: for (const root of roots) {
        const budget = MAX_CHARACTERS - characters;
        if (budget <= 0) { limited = true; break; }
        const index = textIndex(root, budget); characters += index.length; limited ||= index.limited;
        for (const match of index.text.matchAll(new RegExp(escapeRegExp(query), 'giu'))) {
          if (ranges.length === MAX_MATCHES) { limited = true; break search; }
          const range = matchRange(document, index, match.index, match.index + match[0].length);
          if (range) ranges.push(range);
        }
      }
    }
    active = ranges.length ? Math.max(0, Math.min(active, ranges.length - 1)) : -1;
    paint();
  }
  function reveal() {
    const range = ranges[active]; if (!range?.startContainer.isConnected) return;
    const parent = range.startContainer.parentElement;
    for (let details = parent?.closest('details'); details; details = details.parentElement?.closest('details')) details.open = true;
    const output = parent?.closest('.execution-output');
    if (output?.querySelector('pre.folded')) output.querySelector('button.show-more')?.click();
    const expectedQuery = input.value;
    view.requestAnimationFrame(() => {
      const selected = ranges[active];
      if (!opened || input.value !== expectedQuery || !selected?.startContainer.isConnected) return;
      const stop = getScrollContainer?.() ?? getContainer?.();
      for (let node = selected.startContainer.parentElement; node; node = node.parentElement) {
        const rect = selected.getClientRects()[0]; if (!rect) break;
        const bounds = node.getBoundingClientRect(), style = view.getComputedStyle(node);
        if (node.scrollHeight > node.clientHeight && /auto|scroll|hidden/.test(style.overflowY)) {
          if (node === stop || rect.top < bounds.top || rect.bottom > bounds.bottom) node.scrollTop += rect.top - bounds.top - Math.max(0, (node.clientHeight - rect.height) / 2);
        }
        if (node.scrollWidth > node.clientWidth && /auto|scroll|hidden/.test(style.overflowX)) {
          if (rect.left < bounds.left) node.scrollLeft += rect.left - bounds.left;
          else if (rect.right > bounds.right) node.scrollLeft += rect.right - bounds.right;
        }
        if (node === stop) break;
      }
    });
  }
  function move(direction) {
    if (timer) refresh();
    if (!ranges.length) return;
    active = (active + direction + ranges.length) % ranges.length; paint(); reveal();
  }
  function open() {
    if (!opened) {
      owners.get(document)?.close(); returnFocus = document.activeElement; opened = true; owners.set(document, api);
      element.hidden = false;
    }
    refresh(); input.focus({ preventScroll: true }); input.select();
    if (ranges.length) reveal();
  }
  function close() {
    if (!opened) return;
    opened = false; clearTimeout(timer); timer = null; clearHighlights(); ranges = []; active = -1;
    boundContainer?.removeEventListener('toggle', disclosureChanged, true); boundContainer?.removeEventListener('click', disclosureChanged); boundContainer = null;
    element.hidden = true; if (owners.get(document) === api) owners.delete(document);
    if (returnFocus?.isConnected && returnFocus.getClientRects().length) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  }
  input.addEventListener('input', () => { active = -1; clearTimeout(timer); timer = setTimeout(() => { refresh(); if (ranges.length) reveal(); }, 90); });
  element.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); move(event.shiftKey ? -1 : 1); }
  });
  previous.addEventListener('click', () => move(-1)); next.addEventListener('click', () => move(1)); dismiss.addEventListener('click', close);
  const api = { open, close, refresh, isOpen: () => opened };
  paint(); return api;
}
