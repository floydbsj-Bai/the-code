/**
 * Preview element picker utilities:
 * - Pure CSS selector generation (`buildElementSelector`)
 * - Pure element quote & computed style extraction (`extractElementQuote`)
 * - Sandboxed postMessage bridge injector for opaque `thecode-preview://` iframes
 * - Same-origin direct DOM picker & cross-origin honest fallback (`attachIframeElementPicker`)
 *
 * @module ui-src/lib/preview-picker
 */

const PICKER_UI_ATTR = 'data-thecode-picker-ui';
const MAX_SELECTOR_CHARS = 160;
const MAX_SUMMARY_CHARS = 110;
const MAX_TEXT_CHARS = 48;
const MAX_SNIPPET_CHARS = 260;
const MAX_STYLES_CHARS = 220;
const MAX_URL_CHARS = 200;

/**
 * Strip ASCII control characters, collapse whitespace, and clip length safely.
 * @param {unknown} value
 * @param {number} maxLen
 * @returns {string}
 */
function clipClean(value, maxLen) {
  const clean = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Escape a CSS identifier safely in both browser and Node environments.
 * @param {string} raw
 * @returns {string}
 */
function escapeCssIdent(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (typeof globalThis.CSS?.escape === 'function') {
    return globalThis.CSS.escape(text);
  }
  return text.replace(/(^-?\d)|([^A-Za-z0-9_-])/g, (match, leadDigit) => {
    if (leadDigit) return `\\3${leadDigit} `;
    return `\\${match}`;
  });
}

/**
 * Escape an attribute selector string literal.
 * @param {string} raw
 * @returns {string}
 */
function escapeAttrValue(raw) {
  return String(raw ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

/**
 * Safely read an element's attribute whether DOM node or lightweight test mock.
 * @param {any} el
 * @param {string} name
 * @returns {string}
 */
function readAttr(el, name) {
  if (!el) return '';
  if (typeof el.getAttribute === 'function') {
    const v = el.getAttribute(name);
    return typeof v === 'string' ? v : '';
  }
  if (el.attributes && typeof el.attributes === 'object' && typeof el.attributes[name] === 'string') {
    return el.attributes[name];
  }
  return '';
}

/**
 * Extract stable, human-readable class names from an element.
 * @param {any} el
 * @returns {string[]}
 */
function stableClassesOf(el) {
  let rawList = [];
  if (el?.classList && typeof el.classList[Symbol.iterator] === 'function') {
    rawList = [...el.classList];
  } else {
    const cls = typeof el?.className === 'string' ? el.className : readAttr(el, 'class');
    rawList = cls ? cls.split(/\s+/) : [];
  }
  const clean = [];
  for (const item of rawList) {
    const token = String(item ?? '').trim();
    if (!token) continue;
    if (token.startsWith('__thecode') || token.startsWith('thecode-picker')) continue;
    if (token.length > 48) continue;
    // Skip obvious auto-generated hash-only classes when possible
    if (/^(?:css|sc|emotion)-[a-z0-9]{6,}$/i.test(token)) continue;
    clean.push(token);
    if (clean.length >= 2) break;
  }
  return clean;
}

/**
 * Check whether a CSS selector uniquely matches `el` inside its ownerDocument.
 * @param {any} doc
 * @param {string} selector
 * @param {any} el
 * @returns {boolean}
 */
function isUniqueSelector(doc, selector, el) {
  if (!doc || typeof doc.querySelectorAll !== 'function' || !selector) return false;
  try {
    const matches = doc.querySelectorAll(selector);
    return matches.length === 1 && matches[0] === el;
  } catch {
    return false;
  }
}

/**
 * Check whether an element carries every class name in `requiredClasses`.
 * @param {any} el
 * @param {string[]} requiredClasses
 * @returns {boolean}
 */
function hasAllClasses(el, requiredClasses) {
  if (!requiredClasses.length) return true;
  if (el?.classList && typeof el.classList.contains === 'function') {
    return requiredClasses.every(cls => el.classList.contains(cls));
  }
  const own = new Set(stableClassesOf(el));
  if (el?.classList && typeof el.classList[Symbol.iterator] === 'function') {
    for (const c of el.classList) own.add(String(c));
  } else {
    const raw = typeof el?.className === 'string' ? el.className : readAttr(el, 'class');
    for (const c of raw.split(/\s+/)) if (c) own.add(c);
  }
  return requiredClasses.every(cls => own.has(cls));
}

/**
 * Compute 1-based nth-of-type index among sibling elements with the same tag,
 * plus how many siblings also share `matchClasses`.
 * @param {any} el
 * @param {string[]} [matchClasses]
 * @returns {{ index: number, total: number, sameClassTotal: number }}
 */
function siblingTagRank(el, matchClasses = []) {
  const parent = el?.parentElement;
  const tag = String(el?.tagName || '').toLowerCase();
  if (!parent || !tag) return { index: 1, total: 1, sameClassTotal: 1 };
  const children = parent.children ? [...parent.children] : [];
  let index = 0;
  let total = 0;
  let sameClassTotal = 0;
  for (const child of children) {
    if (String(child?.tagName || '').toLowerCase() === tag) {
      total += 1;
      if (hasAllClasses(child, matchClasses)) sameClassTotal += 1;
      if (child === el) index = total;
    }
  }
  return { index: index || 1, total: total || 1, sameClassTotal: sameClassTotal || 1 };
}

/**
 * Generate a concise, stable CSS selector for a DOM element.
 * Examples: `#hero-title`, `button.cta-primary`, `ul.list > li.item:nth-of-type(2)`.
 *
 * @param {any} el
 * @returns {string}
 */
export function buildElementSelector(el) {
  if (!el || (el.nodeType !== undefined && el.nodeType !== 1)) return '';
  const rawTag = String(el.tagName || el.nodeName || '').toLowerCase();
  if (!rawTag || rawTag === '#document' || rawTag === '#text') return '';
  const doc = el.ownerDocument || null;

  const id = typeof el.id === 'string' && el.id.trim() ? el.id.trim() : readAttr(el, 'id').trim();
  if (id && !/\s/.test(id) && id.length <= 64) {
    const idSel = `#${escapeCssIdent(id)}`;
    if (!doc || typeof doc.querySelectorAll !== 'function' || isUniqueSelector(doc, idSel, el)) {
      return clipClean(idSel, MAX_SELECTOR_CHARS);
    }
  }

  const testId = readAttr(el, 'data-testid') || readAttr(el, 'data-test-id');
  if (testId && testId.length <= 64) {
    const testSel = `${rawTag}[data-testid="${escapeAttrValue(testId)}"]`;
    if (!doc || typeof doc.querySelectorAll !== 'function' || isUniqueSelector(doc, testSel, el)) {
      return clipClean(testSel, MAX_SELECTOR_CHARS);
    }
  }

  const classes = stableClassesOf(el);
  const directCandidate = classes.length
    ? `${rawTag}.${classes.map(escapeCssIdent).join('.')}`
    : rawTag;

  if (classes.length && (!doc || typeof doc.querySelectorAll !== 'function' || isUniqueSelector(doc, directCandidate, el))) {
    return clipClean(directCandidate, MAX_SELECTOR_CHARS);
  }

  const nameAttr = readAttr(el, 'name');
  if (nameAttr && ['input', 'textarea', 'select', 'button', 'form'].includes(rawTag)) {
    const nameSel = `${rawTag}[name="${escapeAttrValue(nameAttr)}"]`;
    if (!doc || typeof doc.querySelectorAll !== 'function' || isUniqueSelector(doc, nameSel, el)) {
      return clipClean(nameSel, MAX_SELECTOR_CHARS);
    }
  }

  if (rawTag === 'body' || rawTag === 'html') return rawTag;

  // Build concise ancestor chain (up to 6 levels, stopping immediately once unique)
  const segments = [];
  let cursor = el;
  for (let depth = 0; cursor && depth < 6; depth += 1) {
    const tag = String(cursor.tagName || cursor.nodeName || '').toLowerCase();
    if (!tag || tag === 'html') break;
    const curId = typeof cursor.id === 'string' && cursor.id.trim() ? cursor.id.trim() : readAttr(cursor, 'id').trim();
    if (curId && !/\s/.test(curId) && curId.length <= 64) {
      const idAnchor = `#${escapeCssIdent(curId)}`;
      if (!doc || typeof doc.querySelectorAll !== 'function' || isUniqueSelector(doc, idAnchor, cursor)) {
        segments.unshift(idAnchor);
        break;
      }
    }
    const curClasses = stableClassesOf(cursor);
    let seg = curClasses.length ? `${tag}.${curClasses.map(escapeCssIdent).join('.')}` : tag;
    if (tag !== 'body') {
      const rank = siblingTagRank(cursor, curClasses);
      // Disambiguate both classless siblings AND same-class siblings with `:nth-of-type(n)`
      if (rank.total > 1 && (curClasses.length === 0 || rank.sameClassTotal > 1)) {
        seg += `:nth-of-type(${rank.index})`;
      }
    }
    segments.unshift(seg);
    const joined = segments.join(' > ');
    if (doc && typeof doc.querySelectorAll === 'function' && isUniqueSelector(doc, joined, el)) {
      return clipClean(joined, MAX_SELECTOR_CHARS);
    }
    if (tag === 'body') break;
    cursor = cursor.parentElement || null;
  }

  return clipClean(segments.join(' > ') || directCandidate, MAX_SELECTOR_CHARS);
}

/**
 * Clean an outerHTML snippet: remove script/style tags, inline event handlers,
 * collapse huge data URIs, and cap length.
 *
 * @param {string} rawHtml
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeElementSnippet(rawHtml, maxLen = MAX_SNIPPET_CHARS) {
  let html = String(rawHtml ?? '');
  if (!html) return '';
  html = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]{32,}/gi, 'data:…')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (html.length <= maxLen) return html;
  return `${html.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Build a concise HTML snippet for an element without serializing massive subtrees.
 * @param {any} el
 * @param {string} readableText
 * @returns {string}
 */
function extractSafeSnippet(el, readableText) {
  if (!el) return '';
  const tag = String(el.tagName || el.nodeName || '').toLowerCase();
  const childCount = typeof el.childElementCount === 'number'
    ? el.childElementCount
    : (Array.isArray(el.children) ? el.children.length : 0);

  if (typeof el.outerHTML === 'string' && childCount <= 8 && el.outerHTML.length <= 1200) {
    return sanitizeElementSnippet(el.outerHTML, MAX_SNIPPET_CHARS);
  }
  if (!tag) return '';

  const attrs = [];
  const id = typeof el.id === 'string' ? el.id.trim() : readAttr(el, 'id').trim();
  if (id) attrs.push(`id="${escapeAttrValue(id)}"`);
  const classes = stableClassesOf(el);
  if (classes.length) attrs.push(`class="${escapeAttrValue(classes.join(' '))}"`);
  for (const attr of ['href', 'src', 'type', 'name', 'aria-label', 'data-testid']) {
    const v = readAttr(el, attr);
    if (v) attrs.push(`${attr}="${escapeAttrValue(clipClean(v, 60))}"`);
  }
  const openTag = `<${tag}${attrs.length ? ` ${attrs.join(' ')}` : ''}>`;
  const inner = readableText ? clipClean(readableText, 80) : (childCount > 0 ? `…(${childCount} 子节点)` : '');
  return sanitizeElementSnippet(`${openTag}${inner}</${tag}>`, MAX_SNIPPET_CHARS);
}

/**
 * Extract key computed styles as a compact CSS-like summary string.
 * @param {any} el
 * @returns {string}
 */
function extractComputedStyleSummary(el) {
  if (!el) return '';
  const win = el.ownerDocument?.defaultView || null;
  let cs = null;
  try {
    if (win && typeof win.getComputedStyle === 'function') {
      cs = win.getComputedStyle(el);
    }
  } catch {
    cs = null;
  }
  const readProp = (kebab, camel) => {
    if (cs) {
      if (typeof cs.getPropertyValue === 'function') {
        const v = cs.getPropertyValue(kebab);
        if (v) return String(v).trim();
      }
      if (typeof cs[camel] === 'string' && cs[camel]) return cs[camel].trim();
    }
    if (el.style && typeof el.style[camel] === 'string' && el.style[camel]) {
      return el.style[camel].trim();
    }
    return '';
  };

  const parts = [];
  const color = readProp('color', 'color');
  if (color) parts.push(`color: ${color}`);

  const bg = readProp('background-color', 'backgroundColor');
  if (bg && !/^(?:transparent|rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\))$/i.test(bg)) {
    parts.push(`background: ${bg}`);
  }

  const fontSize = readProp('font-size', 'fontSize');
  if (fontSize) parts.push(`font-size: ${fontSize}`);

  const fontWeight = readProp('font-weight', 'fontWeight');
  if (fontWeight && fontWeight !== '400' && fontWeight !== 'normal') {
    parts.push(`font-weight: ${fontWeight}`);
  }

  const radius = readProp('border-radius', 'borderRadius');
  if (radius && radius !== '0px' && radius !== '0') {
    parts.push(`border-radius: ${radius}`);
  }

  const padding = readProp('padding', 'padding');
  if (padding && padding !== '0px' && padding !== '0px 0px' && padding !== '0px 0px 0px 0px') {
    parts.push(`padding: ${padding}`);
  }

  const display = readProp('display', 'display');
  if (display && ['flex', 'inline-flex', 'grid', 'inline-grid'].includes(display)) {
    parts.push(`display: ${display}`);
  }

  if (typeof el.getBoundingClientRect === 'function') {
    try {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect?.width || 0);
      const h = Math.round(rect?.height || 0);
      if (w > 0 && h > 0) parts.push(`size: ${w}×${h}px`);
    } catch { /* ignore */ }
  }

  return clipClean(parts.join('; '), MAX_STYLES_CHARS);
}

/**
 * Extract structured quote payload from a DOM element for `addComposerQuote`.
 *
 * @param {any} el
 * @param {string} [pageUrl]
 * @returns {{ kind: 'element', selector: string, summary: string, snippet: string, styles: string, url: string }}
 */
export function extractElementQuote(el, pageUrl = '') {
  const selector = buildElementSelector(el) || String(el?.tagName || 'element').toLowerCase();
  const rawText = (typeof el?.innerText === 'string' && el.innerText.trim())
    ? el.innerText
    : (typeof el?.textContent === 'string' && el.textContent.trim())
      ? el.textContent
      : (readAttr(el, 'aria-label') || readAttr(el, 'alt') || readAttr(el, 'placeholder') || readAttr(el, 'title') || (typeof el?.value === 'string' ? el.value : ''));
  const shortText = clipClean(rawText, MAX_TEXT_CHARS);
  const summary = shortText
    ? clipClean(`${selector}「${shortText}」`, MAX_SUMMARY_CHARS)
    : clipClean(selector, MAX_SUMMARY_CHARS);
  const snippet = extractSafeSnippet(el, shortText);
  const styles = extractComputedStyleSummary(el);
  const url = clipClean(pageUrl, MAX_URL_CHARS);

  return {
    kind: 'element',
    selector,
    summary,
    snippet,
    styles,
    url,
  };
}

/**
 * Sanitize an untrusted element quote payload (e.g. from sandboxed iframe postMessage).
 *
 * @param {any} payload
 * @param {string} [fallbackUrl]
 * @returns {{ kind: 'element', selector: string, summary: string, snippet: string, styles: string, url: string }}
 */
export function sanitizePickedElementPayload(payload, fallbackUrl = '') {
  const selector = clipClean(payload?.selector || 'element', MAX_SELECTOR_CHARS) || 'element';
  const summary = clipClean(payload?.summary || selector, MAX_SUMMARY_CHARS) || selector;
  const snippet = sanitizeElementSnippet(payload?.snippet || '', MAX_SNIPPET_CHARS);
  const styles = clipClean(payload?.styles || '', MAX_STYLES_CHARS);
  const url = clipClean(payload?.url || fallbackUrl || '', MAX_URL_CHARS);
  return {
    kind: 'element',
    selector,
    summary,
    snippet,
    styles,
    url,
  };
}

/**
 * Build an honest page-level quote when an iframe is cross-origin and cannot be DOM-inspected.
 *
 * @param {{ url?: string, viewport?: 'desktop' | 'mobile', title?: string }} [options]
 * @returns {{ kind: 'element', label: string, selector: string, summary: string, styles: string, url: string }}
 */
export function buildFallbackPageQuote({ url = '', viewport = 'desktop', title = '' } = {}) {
  const cleanUrl = clipClean(url, MAX_URL_CHARS);
  const cleanTitle = clipClean(title, 60);
  const vpText = viewport === 'mobile' ? '手机视口 390px' : '桌面视口';
  const targetLabel = cleanTitle || cleanUrl || '当前预览页';
  return {
    kind: 'element',
    label: '预览页面',
    selector: 'document',
    summary: clipClean(`${targetLabel}（${vpText}）`, MAX_SUMMARY_CHARS),
    styles: viewport === 'mobile' ? 'viewport: mobile (390px)' : 'viewport: desktop',
    url: cleanUrl,
  };
}

/**
 * Build a self-contained, dormant element-picker bridge script for Desktop Electron's
 * `thecode-preview://` sandboxed HTML preview (whose CSP permits inline scripts while keeping
 * an opaque origin). Dormant until activated via `postMessage` with matching `token`.
 *
 * @param {string} html
 * @param {string} token
 * @returns {string}
 */
export function injectSandboxedPickerBridge(html, token) {
  const source = String(html ?? '');
  const safeToken = JSON.stringify(String(token ?? ''));
  const scriptBody = `(function(){
var TOKEN=${safeToken};
var ATTR='${PICKER_UI_ATTR}';
var active=false,box=null,tip=null,current=null,history=[],prevCursor='';
function clip(v,n){var s=String(v==null?'':v).replace(/[\\u0000-\\u001f\\u007f]+/g,' ').replace(/\\s+/g,' ').trim();return s.length<=n?s:s.slice(0,Math.max(1,n-1))+'…';}
function esc(s){return typeof CSS!=='undefined'&&CSS.escape?CSS.escape(s):String(s).replace(/[^A-Za-z0-9_-]/g,function(c){return '\\\\'+c;});}
function classes(el){if(!el||!el.classList)return[];var out=[];for(var i=0;i<el.classList.length&&out.length<2;i++){var c=el.classList[i];if(c&&c.length<=48&&c.indexOf('__thecode')!==0&&!/^(?:css|sc|emotion)-[a-z0-9]{6,}$/i.test(c))out.push(c);}return out;}
function selOf(el){
  if(!el||el.nodeType!==1)return'';
  var tag=el.tagName.toLowerCase();
  if(el.id&&!/\\s/.test(el.id)&&el.id.length<=64){var idS='#'+esc(el.id);try{if(document.querySelectorAll(idS).length===1)return idS;}catch(e){}}
  var tid=el.getAttribute('data-testid');
  if(tid&&tid.length<=64){var tS=tag+'[data-testid="'+tid.replace(/"/g,'\\\\"')+'"]';try{if(document.querySelectorAll(tS).length===1)return tS;}catch(e){}}
  var cls=classes(el);
  if(cls.length){var cS=tag+'.'+cls.map(esc).join('.');try{if(document.querySelectorAll(cS).length===1)return cS;}catch(e){}}
  if(tag==='body'||tag==='html')return tag;
  var segs=[],cur=el;
  for(var d=0;cur&&d<6;d++){
    var t=cur.tagName.toLowerCase();if(t==='html')break;
    if(cur.id&&!/\\s/.test(cur.id)&&cur.id.length<=64){var aid='#'+esc(cur.id);try{if(document.querySelectorAll(aid).length===1){segs.unshift(aid);break;}}catch(e){}}
    var cl=classes(cur),seg=cl.length?t+'.'+cl.map(esc).join('.'):t;
    if(t!=='body'&&cur.parentElement){var idx=0,tot=0,sameCls=0,ch=cur.parentElement.children;for(var j=0;j<ch.length;j++){if(ch[j].tagName===cur.tagName){tot++;var ok=true;for(var k=0;k<cl.length;k++){if(!ch[j].classList||!ch[j].classList.contains(cl[k])){ok=false;break;}}if(ok)sameCls++;if(ch[j]===cur)idx=tot;}}if(tot>1&&(!cl.length||sameCls>1))seg+=':nth-of-type('+idx+')';}
    segs.unshift(seg);var full=segs.join(' > ');
    try{var ms=document.querySelectorAll(full);if(ms.length===1&&ms[0]===el)return clip(full,160);}catch(e){}
    if(t==='body')break;cur=cur.parentElement;
  }
  return clip(segs.join(' > ')||tag,160);
}
function quoteOf(el){
  var sel=selOf(el)||'element';
  var txt=clip(el.innerText||el.textContent||el.getAttribute('aria-label')||el.getAttribute('alt')||el.getAttribute('placeholder')||'',48);
  var sum=txt?clip(sel+'「'+txt+'」',110):clip(sel,110);
  var cs=window.getComputedStyle(el),st=[];
  if(cs.color)st.push('color: '+cs.color);
  if(cs.backgroundColor&&!/^(?:transparent|rgba\\(0, 0, 0, 0\\))$/i.test(cs.backgroundColor))st.push('background: '+cs.backgroundColor);
  if(cs.fontSize)st.push('font-size: '+cs.fontSize);
  if(cs.fontWeight&&cs.fontWeight!=='400'&&cs.fontWeight!=='normal')st.push('font-weight: '+cs.fontWeight);
  if(cs.borderRadius&&cs.borderRadius!=='0px')st.push('border-radius: '+cs.borderRadius);
  if(cs.padding&&cs.padding!=='0px')st.push('padding: '+cs.padding);
  var r=el.getBoundingClientRect();
  if(r.width>0&&r.height>0)st.push('size: '+Math.round(r.width)+'×'+Math.round(r.height)+'px');
  var raw=(el.childElementCount<=8&&el.outerHTML&&el.outerHTML.length<=1200)?el.outerHTML:('<'+el.tagName.toLowerCase()+'>'+txt+'</'+el.tagName.toLowerCase()+'>');
  return{kind:'element',selector:sel,summary:sum,snippet:clip(raw,260),styles:clip(st.join('; '),220),url:''};
}
function ensureUi(){
  if(box&&tip)return;
  box=document.createElement('div');box.setAttribute(ATTR,'1');
  box.style.cssText='position:fixed;pointer-events:none;z-index:2147483646;border:1.5px dashed #0d9488;background:rgba(13,148,136,0.10);border-radius:4px;box-sizing:border-box;display:none;transition:all 50ms ease;';
  tip=document.createElement('div');tip.setAttribute(ATTR,'1');
  tip.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;background:#1d1c1a;color:#ffffff;font:11px/1.35 Consolas,monospace;padding:2px 6px;border-radius:4px;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis;display:none;box-shadow:0 4px 12px rgba(0,0,0,0.2);';
  (document.documentElement||document.body).append(box,tip);
}
function paint(el){
  if(!el||!box||!tip||el.nodeType!==1){if(box)box.style.display='none';if(tip)tip.style.display='none';return;}
  var r=el.getBoundingClientRect();
  if(r.width<=0&&r.height<=0){box.style.display='none';tip.style.display='none';return;}
  box.style.display='block';
  box.style.left=r.left+'px';box.style.top=r.top+'px';box.style.width=r.width+'px';box.style.height=r.height+'px';
  tip.textContent=selOf(el)+' · '+Math.round(r.width)+'×'+Math.round(r.height);
  tip.style.display='block';
  var above=r.top>=28;
  tip.style.left=Math.max(4,Math.min(window.innerWidth-200,r.left))+'px';
  tip.style.top=(above?Math.max(4,r.top-24):Math.min(window.innerHeight-24,r.bottom+4))+'px';
}
function validEl(el){return Boolean(el&&el.nodeType===1&&!el.closest('['+ATTR+']')&&el.tagName!=='HTML');}
function onMove(e){if(!active)return;var t=document.elementFromPoint(e.clientX,e.clientY);if(validEl(t)){current=t;history=[];paint(current);}}
function block(e){if(!active)return;e.preventDefault();e.stopPropagation();if(e.stopImmediatePropagation)e.stopImmediatePropagation();}
function onClick(e){if(!active)return;block(e);var target=current||document.elementFromPoint(e.clientX,e.clientY);if(!validEl(target))return;var multi=Boolean(e.ctrlKey||e.metaKey);window.parent.postMessage({type:'thecode-picker:pick',token:TOKEN,multi:multi,quote:quoteOf(target)},'*');if(!multi)setActive(false);else if(box){box.style.borderStyle='solid';setTimeout(function(){if(box)box.style.borderStyle='dashed';},180);}}
function handleKey(key,multi){
  if(!active)return;
  if(key==='Escape'){setActive(false);window.parent.postMessage({type:'thecode-picker:cancel',token:TOKEN},'*');return;}
  if(key==='ArrowUp'&&current&&current.parentElement&&validEl(current.parentElement)){history.push(current);current=current.parentElement;paint(current);return;}
  if(key==='ArrowDown'&&current){var next=history.length?history.pop():current.firstElementChild;if(validEl(next)){current=next;paint(current);}return;}
  if(key==='Enter'&&current&&validEl(current)){window.parent.postMessage({type:'thecode-picker:pick',token:TOKEN,multi:Boolean(multi),quote:quoteOf(current)},'*');if(!multi)setActive(false);}
}
function onKey(e){if(!active)return;if(e.key==='Escape'||e.key==='ArrowUp'||e.key==='ArrowDown'||e.key==='Enter'){block(e);handleKey(e.key,e.ctrlKey||e.metaKey);}}
function onScroll(){if(active&&current)paint(current);}
function setActive(next){
  next=Boolean(next);
  if(next===active){if(next)window.parent.postMessage({type:'thecode-picker:ack',token:TOKEN},'*');return;}
  active=next;
  if(active){
    ensureUi();
    prevCursor=document.documentElement.style.cursor||'';
    document.documentElement.style.cursor='crosshair';
    document.addEventListener('mousemove',onMove,true);
    document.addEventListener('pointerdown',block,true);
    document.addEventListener('mousedown',block,true);
    document.addEventListener('mouseup',block,true);
    document.addEventListener('submit',block,true);
    document.addEventListener('click',onClick,true);
    window.addEventListener('keydown',onKey,true);
    window.addEventListener('scroll',onScroll,true);
    window.addEventListener('resize',onScroll,true);
    window.parent.postMessage({type:'thecode-picker:ack',token:TOKEN},'*');
  }else{
    document.removeEventListener('mousemove',onMove,true);
    document.removeEventListener('pointerdown',block,true);
    document.removeEventListener('mousedown',block,true);
    document.removeEventListener('mouseup',block,true);
    document.removeEventListener('submit',block,true);
    document.removeEventListener('click',onClick,true);
    window.removeEventListener('keydown',onKey,true);
    window.removeEventListener('scroll',onScroll,true);
    window.removeEventListener('resize',onScroll,true);
    if(document.documentElement)document.documentElement.style.cursor=prevCursor;
    if(box){box.remove();box=null;}
    if(tip){tip.remove();tip=null;}
    current=null;history=[];
  }
}
window.addEventListener('message',function(ev){
  var d=ev&&ev.data;
  if(!d||d.token!==TOKEN)return;
  if(d.type==='thecode-picker:set')setActive(Boolean(d.active));
  else if(d.type==='thecode-picker:key')handleKey(d.key,d.multi);
});
})();`;
  const tag = `<script data-thecode-picker-bridge="1">${scriptBody}</` + 'script>';
  if (/<\/body>/i.test(source)) {
    return source.replace(/<\/body>/i, `${tag}</body>`);
  }
  if (/<\/html>/i.test(source)) {
    return source.replace(/<\/html>/i, `${tag}</html>`);
  }
  return `${source}${tag}`;
}

/**
 * Safely inspect whether an iframe's document is same-origin accessible.
 * @param {HTMLIFrameElement | any} iframe
 * @returns {{ accessible: boolean, doc: Document | null, win: Window | null }}
 */
function probeIframeDocument(iframe) {
  if (!iframe) return { accessible: false, doc: null, win: null };
  try {
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (!doc || !win) return { accessible: false, doc: null, win: null };
    // Touching location.href forces a SecurityError check on cross-origin documents
    void doc.location?.href;
    if (!doc.documentElement) return { accessible: false, doc: null, win: null };
    return { accessible: true, doc, win };
  } catch {
    return { accessible: false, doc: null, win: null };
  }
}

/**
 * Attach an interactive element picker to an iframe.
 * - Same-origin iframes: mounts a live teal dashed highlight box + floating tag directly,
 *   intercepts links/buttons, supports ArrowUp/ArrowDown parent/child refinement, Esc exit,
 *   Enter/Click pick, and Ctrl/Meta+Click continuous multi-select.
 * - Sandboxed HTML previews with `bridgeToken`: communicates via authenticated `postMessage`.
 * - Cross-origin iframes: honestly calls `onCrossOrigin` instead of failing silently or throwing.
 *
 * @param {HTMLIFrameElement | any} iframe
 * @param {{
 *   onPick?: (quote: ReturnType<typeof extractElementQuote>, meta: { multi: boolean, element?: any }) => void,
 *   onCancel?: () => void,
 *   onCrossOrigin?: (info: { reason: string, url: string }) => void,
 *   pageUrl?: string,
 *   bridgeToken?: string,
 *   hostWindow?: Window | any,
 *   bridgeTimeoutMs?: number,
 * }} [options]
 * @returns {() => void} Idempotent cleanup function
 */
export function attachIframeElementPicker(iframe, options = {}) {
  const {
    onPick,
    onCancel,
    onCrossOrigin,
    pageUrl = '',
    bridgeToken = '',
    hostWindow = typeof window !== 'undefined' ? window : null,
    bridgeTimeoutMs = 450,
  } = options;

  let disposed = false;
  let innerCleanup = null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      innerCleanup?.();
    } catch { /* ignore cleanup error on detached iframe */ }
    innerCleanup = null;
  };

  if (!iframe) {
    onCrossOrigin?.({ reason: 'missing-iframe', url: pageUrl });
    return dispose;
  }

  const probe = probeIframeDocument(iframe);

  // Path 1: Direct same-origin DOM picker (auto-rebinds cleanly on iframe load/navigation)
  if (probe.accessible && probe.doc && probe.win) {
    let currentDocCleanup = null;

    const bindSameOriginDoc = (doc, win) => {
      const resolvedUrl = pageUrl || (() => {
        try {
          const href = doc.location?.href || '';
          return href && href !== 'about:blank' && href !== 'about:srcdoc' ? href : '';
        } catch {
          return '';
        }
      })();

      let docDisposed = false;
      let current = null;
      const childHistory = [];
      const rootEl = doc.documentElement;
      const prevCursor = rootEl.style?.cursor || '';
      if (rootEl.style) rootEl.style.cursor = 'crosshair';

      const box = doc.createElement('div');
      box.setAttribute(PICKER_UI_ATTR, '1');
      box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:1.5px dashed #0d9488;background:rgba(13,148,136,0.10);border-radius:4px;box-sizing:border-box;display:none;transition:all 50ms ease;';

      const tip = doc.createElement('div');
      tip.setAttribute(PICKER_UI_ATTR, '1');
      tip.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;background:#1d1c1a;color:#ffffff;font:11px/1.35 Consolas,monospace;padding:2px 6px;border-radius:4px;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis;display:none;box-shadow:0 4px 12px rgba(0,0,0,0.2);';

      rootEl.append(box, tip);

      const isSelectable = el => Boolean(
        el
        && el.nodeType === 1
        && String(el.tagName || '').toUpperCase() !== 'HTML'
        && !(typeof el.closest === 'function' && el.closest(`[${PICKER_UI_ATTR}]`))
        && readAttr(el, PICKER_UI_ATTR) !== '1',
      );

      const updateOverlay = el => {
        if (docDisposed || !el || !isSelectable(el)) {
          box.style.display = 'none';
          tip.style.display = 'none';
          return;
        }
        const rect = typeof el.getBoundingClientRect === 'function'
          ? el.getBoundingClientRect()
          : { left: 0, top: 0, width: 0, height: 0, bottom: 0 };
        if (!rect || (rect.width <= 0 && rect.height <= 0)) {
          box.style.display = 'none';
          tip.style.display = 'none';
          return;
        }
        box.style.display = 'block';
        box.style.left = `${rect.left}px`;
        box.style.top = `${rect.top}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;

        const sel = buildElementSelector(el);
        tip.textContent = `${sel} · ${Math.round(rect.width)}×${Math.round(rect.height)}`;
        tip.style.display = 'block';

        const vw = win.innerWidth || 800;
        const vh = win.innerHeight || 600;
        const above = rect.top >= 28;
        tip.style.left = `${Math.max(4, Math.min(vw - 200, rect.left))}px`;
        tip.style.top = above
          ? `${Math.max(4, rect.top - 24)}px`
          : `${Math.min(vh - 24, rect.bottom + 4)}px`;
      };

      const flashMultiConfirm = () => {
        box.style.borderStyle = 'solid';
        setTimeout(() => {
          if (!disposed && !docDisposed && box) box.style.borderStyle = 'dashed';
        }, 180);
      };

      const confirmTarget = (el, multi) => {
        if (!isSelectable(el)) return;
        const quote = extractElementQuote(el, resolvedUrl);
        if (!multi) dispose();
        else flashMultiConfirm();
        onPick?.(quote, { multi: Boolean(multi), element: el });
      };

      const blockInteractive = event => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
      };

      const onMove = event => {
        const target = typeof doc.elementFromPoint === 'function'
          ? doc.elementFromPoint(event.clientX, event.clientY)
          : event.target;
        if (isSelectable(target)) {
          if (target !== current) childHistory.length = 0;
          current = target;
          updateOverlay(current);
        }
      };

      const onClick = event => {
        blockInteractive(event);
        const fallback = typeof doc.elementFromPoint === 'function'
          ? doc.elementFromPoint(event.clientX, event.clientY)
          : event.target;
        const chosen = isSelectable(current) ? current : fallback;
        confirmTarget(chosen, Boolean(event.ctrlKey || event.metaKey));
      };

      const onKeyDown = event => {
        if (event.key === 'Escape') {
          blockInteractive(event);
          dispose();
          onCancel?.();
          return;
        }
        if (event.key === 'ArrowUp' && current?.parentElement && isSelectable(current.parentElement)) {
          blockInteractive(event);
          childHistory.push(current);
          current = current.parentElement;
          updateOverlay(current);
          return;
        }
        if (event.key === 'ArrowDown' && current) {
          const nextChild = childHistory.length
            ? childHistory.pop()
            : (current.firstElementChild || current.children?.[0] || null);
          if (isSelectable(nextChild)) {
            blockInteractive(event);
            current = nextChild;
            updateOverlay(current);
          }
          return;
        }
        if (event.key === 'Enter' && isSelectable(current)) {
          blockInteractive(event);
          confirmTarget(current, Boolean(event.ctrlKey || event.metaKey));
        }
      };

      const onViewportChange = () => {
        if (current) updateOverlay(current);
      };

      doc.addEventListener('mousemove', onMove, true);
      doc.addEventListener('pointerdown', blockInteractive, true);
      doc.addEventListener('mousedown', blockInteractive, true);
      doc.addEventListener('mouseup', blockInteractive, true);
      doc.addEventListener('submit', blockInteractive, true);
      doc.addEventListener('click', onClick, true);
      win.addEventListener('keydown', onKeyDown, true);
      win.addEventListener('scroll', onViewportChange, true);
      win.addEventListener('resize', onViewportChange, true);
      hostWindow?.addEventListener?.('keydown', onKeyDown, true);

      return () => {
        if (docDisposed) return;
        docDisposed = true;
        doc.removeEventListener('mousemove', onMove, true);
        doc.removeEventListener('pointerdown', blockInteractive, true);
        doc.removeEventListener('mousedown', blockInteractive, true);
        doc.removeEventListener('mouseup', blockInteractive, true);
        doc.removeEventListener('submit', blockInteractive, true);
        doc.removeEventListener('click', onClick, true);
        win.removeEventListener('keydown', onKeyDown, true);
        win.removeEventListener('scroll', onViewportChange, true);
        win.removeEventListener('resize', onViewportChange, true);
        hostWindow?.removeEventListener?.('keydown', onKeyDown, true);
        if (rootEl.style) rootEl.style.cursor = prevCursor;
        box.remove?.();
        tip.remove?.();
      };
    };

    const rebindCurrentDocument = () => {
      if (disposed) return;
      try {
        currentDocCleanup?.();
      } catch { /* old doc may already be detached */ }
      currentDocCleanup = null;
      const nextProbe = probeIframeDocument(iframe);
      if (nextProbe.accessible && nextProbe.doc && nextProbe.win) {
        currentDocCleanup = bindSameOriginDoc(nextProbe.doc, nextProbe.win);
      } else {
        dispose();
        onCrossOrigin?.({ reason: 'cross-origin', url: pageUrl || String(iframe.src || '') });
      }
    };

    const onIframeLoad = () => {
      rebindCurrentDocument();
    };

    currentDocCleanup = bindSameOriginDoc(probe.doc, probe.win);
    iframe.addEventListener?.('load', onIframeLoad);

    innerCleanup = () => {
      iframe.removeEventListener?.('load', onIframeLoad);
      try {
        currentDocCleanup?.();
      } catch { /* ignore */ }
      currentDocCleanup = null;
    };

    return dispose;
  }

  // Path 2: Sandboxed HTML preview with authenticated postMessage bridge
  if (bridgeToken && iframe.contentWindow && typeof iframe.contentWindow.postMessage === 'function' && hostWindow) {
    let acked = false;
    let ackTimer = null;

    const sendToBridge = payload => {
      try {
        iframe.contentWindow?.postMessage?.({ ...payload, token: bridgeToken }, '*');
      } catch { /* ignore */ }
    };

    const onMessage = event => {
      if (disposed) return;
      if (event.source !== iframe.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.token !== bridgeToken) return;
      if (data.type === 'thecode-picker:ack') {
        acked = true;
        if (ackTimer) {
          clearTimeout(ackTimer);
          ackTimer = null;
        }
        return;
      }
      if (data.type === 'thecode-picker:pick') {
        const multi = Boolean(data.multi);
        const quote = sanitizePickedElementPayload(data.quote, pageUrl);
        if (!multi) dispose();
        onPick?.(quote, { multi });
        return;
      }
      if (data.type === 'thecode-picker:cancel') {
        dispose();
        onCancel?.();
      }
    };

    const onHostKeyDown = event => {
      if (disposed) return;
      if (event.key === 'Escape' || event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        if (event.key === 'Escape') {
          dispose();
          onCancel?.();
        } else {
          sendToBridge({ type: 'thecode-picker:key', key: event.key, multi: Boolean(event.ctrlKey || event.metaKey) });
        }
      }
    };

    hostWindow.addEventListener('message', onMessage);
    hostWindow.addEventListener('keydown', onHostKeyDown, true);

    sendToBridge({ type: 'thecode-picker:set', active: true });

    ackTimer = setTimeout(() => {
      if (disposed || acked) return;
      dispose();
      onCrossOrigin?.({ reason: 'cross-origin', url: pageUrl || String(iframe.src || '') });
    }, bridgeTimeoutMs);

    innerCleanup = () => {
      if (ackTimer) {
        clearTimeout(ackTimer);
        ackTimer = null;
      }
      sendToBridge({ type: 'thecode-picker:set', active: false });
      hostWindow.removeEventListener('message', onMessage);
      hostWindow.removeEventListener('keydown', onHostKeyDown, true);
    };

    return dispose;
  }

  // Path 3: Cross-origin iframe (honest degradation)
  onCrossOrigin?.({ reason: 'cross-origin', url: pageUrl || String(iframe.src || '') });
  return dispose;
}
