/**
 * Bundled ES module migrated from legacy ui/extensions.mjs.
 * @module ui-src/lib/legacy-modules/extensions
 */
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const asList = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
const labelFor = value => text(value?.name ?? value?.id ?? value);
const shortDigest = value => value ? String(value).slice(0, 16) : '未提供';
let activeFrozenIcons = null;
function icon(name) {
  const spec = activeFrozenIcons?.getFrozenIconSpec?.(name) ?? null;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  if (spec) {
    svg.setAttribute('viewBox', spec.viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'none');
    svg.setAttribute('data-frozen-icon', spec.id);
    for (const { tag, ...attrs } of spec.elements) {
      const child = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [key, val] of Object.entries(attrs)) child.setAttribute(key, val);
      svg.append(child);
    }
    return svg;
  }
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}
function control(label, handler, { primary = false, disabled = false, small = true, tone = '' } = {}) {
  const node = el('button', ['button', primary ? 'primary' : '', small ? 'small' : '', tone].filter(Boolean).join(' '), label);
  node.type = 'button'; node.disabled = disabled;
  node.addEventListener('click', handler); return node;
}
// 状态徽标：语气 success / info / warning / error，默认中性。
function badge(label, tone = '') { return el('span', `badge ext-status${tone ? ' ' + tone : ''}`, label); }
function chip(label, kind = '') { return el('span', `ext-chip${kind ? ' ' + kind : ''}`, label); }
function note(label) { return el('p', 'field-note', label); }
function detail(label, value) {
  const row = el('div', 'ext-meta-row'); row.append(el('dt', '', label), el('dd', '', value || '未提供')); return row;
}
function details(label, content, className = 'ext-details') {
  const node = el('details', className); node.append(el('summary', '', label), content); return node;
}
function emptyState(iconName, title, description, action) {
  const node = el('div', 'empty-state ext-empty');
  node.append(icon(iconName), el('p', 'empty-state-title', title));
  if (description) node.append(el('p', '', description));
  if (action) node.append(action);
  return node;
}
// 长操作：按钮显示忙碌并禁用，结束后恢复，防止重复点击。
function setBusy(button, busy) {
  if (!button) return;
  if (busy) { button.setAttribute('aria-busy', 'true'); button.disabled = true; }
  else button.removeAttribute('aria-busy');
}

// —— 逐项能力证据的用户文案 ——
export const CAPABILITY_STATUS_LABELS = Object.freeze({
  verified: ['已加载核验', 'success'],
  listed: ['已列举 · 未全部调用', 'info'],
  called: ['指定工具调用通过', 'success'],
  metadata: ['仅包元数据', 'info'],
  mismatch: ['实测与声明不一致', 'warning'],
  declared: ['仅声明 · 未实测', 'info'],
  'needs-config': ['缺配置或凭据', 'warning'],
  unsupported: ['不支持', ''],
  failed: ['失败', 'error'],
});
const CAPABILITY_TYPE_LABELS = { skill: '技能', 'mcp-server': 'MCP 服务', 'package-metadata':'包元数据', unsupported: '未接入类别' };
const KIND_LABELS = { skill: '技能包', mcp: 'MCP 服务', mixed: '混合插件（技能 + MCP）', tool: '工具类插件', ui: '界面类插件' };
const MARKET_KIND_LABELS = { github: 'GitHub', npm: 'npm · MCP 服务', 'mcp-registry': 'MCP Registry' };
const safeName = value => typeof value === 'string' && value.length <= 90 &&
  /^(?:@[a-z0-9._-]+\/)?[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/iu.test(value) &&
  !/^(?:sk-|gh[pousr]_|github_pat_|eyJ)/i.test(value) ? value : '';
const safeVersion = value => typeof value === 'string' && /^v?\d+(?:\.\d+){0,3}(?:[-+][a-z0-9.-]{1,32})?$/i.test(value) ? value : '';
function publicPluginSource(source) {
  if (!source || typeof source.locator !== 'string') return '';
  if (source.kind === 'npm' && /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]{1,80}$/i.test(source.locator)) return `npm:${source.locator}`;
  if (source.kind === 'github') {
    let locator = source.locator;
    try {
      const url = new URL(locator);
      if (url.origin !== 'https://github.com' || url.username || url.password) return '';
      locator = url.pathname.slice(1);
    } catch { /* Catalogue records also use owner/repository. */ }
    if (/^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/i.test(locator)) return `https://github.com/${locator}`;
  }
  return '';
}
const ANALYSIS_REASONS = Object.freeze({
  listed: '已列举工具，调用结果需逐项核对。', declared: '只有声明，当前端尚未验证。',
  'needs-config': '缺少必需的配置或凭据，请说明需要配置的类型。',
  failed: '隔离试装或指定工具调用失败。',
  mismatch: '声明与试装实际发现的能力不一致。',
  unsupported: '当前应用未适配该宿主组件、协议或安装方式。',
  metadata: '只识别到包元数据，尚无可用的技能或 MCP 入口。',
  unknown: '未能识别当前来源的插件清单或可用入口。',
  'read-failed': '无法读取或校验当前来源，需核对来源格式与访问情况。',
  legacy: '旧报告缺少逐项证据，请重新试装。',
  verified: '已在隔离环境加载该技能。', called: '指定工具调用成功。',
});
const isAdapted = item => ['verified', 'listed', 'called'].includes(item.status);
function analysisReason(entry) {
  if (entry.type === 'tool' && entry.status === 'failed') return '工具已列举，但指定调用失败。';
  if (entry.type === 'tool' && entry.status === 'listed') return '服务列举了此工具，尚无调用结果。';
  if (entry.status === 'unsupported' && ['hooks','commands','agents','outputStyles','lspServers','apps'].includes(entry.name)) {
    return '此组件依赖原宿主提供相应接口，当前应用未接入。';
  }
  return ANALYSIS_REASONS[entry.status] ?? ANALYSIS_REASONS.unknown;
}
export function pluginAnalysisPrompt({ name, version, source, problems = [], available = [] }) {
  const lines = ['请先理解我想完成的任务，再分析这个插件怎样接入。仅做分析，请勿安装、执行或修改任何内容。',
    '', `插件：${safeName(name) || '未识别的插件'}`];
  const publicSource = publicPluginSource(source);
  if (safeVersion(version)) lines.push(`版本：${safeVersion(version)}`);
  if (publicSource) lines.push(`公开来源：${publicSource}`);
  function evidence(items, heading) {
    if (!items.length) return;
    lines.push('', heading);
    for (const item of items.slice(0, 10)) {
      const label = [safeName(item.service), safeName(item.name)].filter(Boolean).join(' / ') || '未命名组件';
      lines.push(`- ${label}：${analysisReason(item)}`);
    }
    if (items.length > 10) lines.push('其余项目可在插件中心查看。');
  }
  evidence(available, '现有证据');
  evidence(problems, '需要处理');
  lines.push('', '我实际想完成的任务（请补充）：', '', '请比较已有可用能力与所需适配，给出一个可验证的下一步。如果目标不清楚，只问一个最关键的问题。');
  return lines.join('\n');
}
async function pluginAnalysisDraftId(context) {
  let locator = context.source?.locator;
  if (context.source?.kind === 'local' && locator) {
    locator = locator.trim().replaceAll('\\','/').replace(/\/+$/, '');
    if (/^[a-z]:\//i.test(locator)) locator = locator.toLowerCase();
  }
  const subject = locator ? [context.source.kind, locator] : [safeName(context.name), safeVersion(context.version)];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(subject)));
  const hex = Array.from(new Uint8Array(digest).subarray(0, 12), byte => byte.toString(16).padStart(2, '0')).join('');
  return `new-plugin-analysis-${hex}`;
}

// 试装记录的总体结论：只按逐项证据说话，旧报告明确提示重新试装。
export function recordVerdict(record) {
  switch (record?.state) {
    case 'diagnosis-failed': return ['诊断未通过', 'error'];
    case 'held-high-risk': return ['高风险 · 已扣押', 'error'];
    case 'installed': return ['已安装', 'success'];
    case 'probed-diff': return ['试装有差异', 'warning'];
    case 'probed-ok': {
      const evidence = record.evidence;
      if (!evidence || record.evidenceVersion !== 2) return ['旧证据 · 需重新核对', 'info'];
      if(evidence.failedTools)return ['具体工具调用有失败','warning'];
      if (evidence.failed || evidence.mismatch) return ['试装有差异', 'warning'];
      const usable = (evidence.verified||0)+(evidence.called||0)+(evidence.listed||0)+(evidence.declared||0)+(evidence['needs-config']||0);
      if (evidence['needs-config']) return ['试装通过 · 缺配置或凭据', 'warning'];
      if(evidence.listed)return ['已列举 · 调用需逐项验证','info'];
      if(evidence.metadata)return ['只识别到包元数据','info'];
      if (usable && (evidence.verified||0)+(evidence.called||0) === usable) return ['已核对 · 仍以逐项证据为准', 'success'];
      if (evidence.verified||evidence.called) return ['部分已核对 · 其余未验证', 'info'];
      return ['仅声明 · 未实测', 'info'];
    }
    default: return [text(record?.state || '未知状态'), ''];
  }
}
export function evidenceSummaryText(evidence) {
  if (!evidence) return '旧版报告没有逐项证据，请重新试装。';
  const parts = [];
  for (const [key, label] of [['verified', '已加载'], ['listed','仅列举'],['called','指定调用通过'],['calledTools','工具调用成功'],['failedTools','工具调用失败'],['listedTools','工具仅列举'],['metadata','仅元数据'],['mismatch', '有差异'], ['declared', '未实测'], ['needs-config', '缺配置'], ['failed', '失败'], ['unsupported', '不支持']]) {
    if (evidence[key]) parts.push(`${label} ${evidence[key]}`);
  }
  return parts.length ? parts.join(' · ') : '没有可用能力';
}

// Raw legacy reports may contain a package-level optimistic conclusion. Do not
// present it as current per-component verification before the store re-evaluates.
export function reportCapabilityView(report) {
  if(!Array.isArray(report?.capabilities))return null;
  if(report.evidenceVersion===2)return report.capabilities;
  return report.capabilities.map(item=>{
    if(item.type!=='mcp-server')return item.type==='skill'&&item.status==='verified'&&!asList(report.diffs).some(diff=>diff.type==='skill'&&diff.capability===item.name&&diff.verdict==='match')?{...item,status:'declared',detail:'旧报告缺少此技能的独立加载证据，需重新核对。'}:item;
    const { toolEvidence, ...base } = item;
    if(['needs-config','unsupported','failed'].includes(item.status))return base;
    const details=asList(report.mcpDetails).filter(detail=>detail.server===item.name&&detail.transport===item.transport);
    const detail=details.length===1?details[0]:null;
    return detail&&item.transport==='stdio'&&detail.probed===true&&!detail.error&&Array.isArray(detail.tools)
      ?{...base,status:'listed',detail:`旧报告只证明此服务列出 ${detail.tools.length} 个工具，未证明工具调用。`}
      :{...base,status:'declared',detail:'旧报告没有此服务的独立探测记录，不能借用包内其他组件的结果。'};
  });
}

export function declarationFeedback(declaration) {
  const config=declaration?.config??declaration??{};
  const transport=config.type??(typeof config.transport==='string'?config.transport:null);
  const unsupported=[...asList(config.unsupportedParameters),...(transport&&!['stdio','http','streamable-http'].includes(transport)?[`传输 ${transport}`]:[]),...(config.oauth||config.auth==='oauth'?['OAuth 登录流程']:[])];
  if(unsupported.length)return {label:'此配置未适配',tone:'warning',blocked:true,detail:`已发现声明，但本产品未接入 ${unsupported.join('、')}；不会自动启动。`};
  if(config.args!==undefined&&!Array.isArray(config.args))return {label:'参数格式需修正',tone:'warning',blocked:true,detail:'args 必须是字符串数组，不能把一整段命令行静默拆成参数。'};
  if(!config.url&&!config.command&&!config.install)return {label:'缺少启动入口',tone:'warning',blocked:true,detail:'只发现服务名；缺 command、url 或安装声明，尚不能配置运行。'};
  const required=new Set([...Object.keys(config.env??{}),...Object.keys(config.headers??{}),...['bearer_token_env_var','bearerTokenEnvVar'].map(key=>config[key]).filter(Boolean)]);
  for(const value of [config.url,...asList(config.args)])if(typeof value==='string')for(const match of value.matchAll(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g))required.add(match[1]);
  if(required.size||config.auth==='bearer')return {label:'待补配置',tone:'warning',blocked:false,detail:`尚需提供 ${[...required].join('、')||'Bearer 令牌'}。当前只支持手动 Bearer 令牌；自定义环境变量、认证头和参数占位符不会代填。`};
  return {label:'仅发现声明',tone:'info',blocked:false,detail:'尚未加载或调用。隔离试装只核对加载和工具列举，具体工具仍需实际调用。'};
}

function bindSelect(button, list) {
  const close = () => { list.hidden = true; button.setAttribute('aria-expanded', 'false'); };
  const emit = () => { for (const type of ['input', 'change']) button.dispatchEvent(new Event(type, { bubbles: true })); };
  Object.defineProperty(button, 'value', {
    get() { return button.dataset.value ?? ''; },
    set(value) {
      button.dataset.value = String(value ?? '');
      button.textContent = [...list.children].find(option => option.dataset.value === button.dataset.value)?.textContent ?? '请选择';
      for (const option of list.children) option.setAttribute('aria-selected', String(option.dataset.value === button.dataset.value));
    },
  });
  const open = () => {
    if (button.disabled) return;
    list.hidden = false; button.setAttribute('aria-expanded', 'true');
    (list.querySelector('[aria-selected="true"]:not(:disabled)') ?? list.querySelector('button:not(:disabled)'))?.focus();
  };
  button.addEventListener('click', () => { if (list.hidden) open(); else close(); });
  button.addEventListener('keydown', event => { if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); open(); } });
  list.addEventListener('keydown', event => {
    const options = [...list.children].filter(option => !option.disabled);
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); button.focus({ preventScroll: true }); }
    else if (event.key === 'Tab') close();
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && options.length) {
      event.preventDefault();
      const index = options.indexOf(document.activeElement);
      options[event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus();
    }
  });
  document.addEventListener('pointerdown', event => { if (!button.parentElement.contains(event.target)) close(); });
  return { setOptions(options, value = button.value) {
    close(); list.replaceChildren();
    for (const item of options) {
      const option = document.createElement('button');
      option.type = 'button'; option.className = 'custom-select-option'; option.disabled = Boolean(item.disabled);
      option.dataset.value = String(item.value); option.textContent = item.label;
      option.setAttribute('role', 'option');
      option.addEventListener('click', () => { if (button.disabled || option.disabled) return; button.value = item.value; close(); button.focus({ preventScroll: true }); emit(); });
      list.append(option);
    }
    button.value = value;
  }};
}
function bindSwitch(button) {
  Object.defineProperty(button, 'checked', {
    get() { return button.dataset.value === 'true'; },
    set(value) { button.dataset.value = String(Boolean(value)); button.setAttribute('aria-checked', String(Boolean(value))); },
  });
  button.checked = button.dataset.value === 'true';
  button.addEventListener('click', () => {
    if (button.disabled) return;
    button.checked = !button.checked;
    button.dispatchEvent(new Event('input', { bubbles: true }));
    button.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

export function mountExtensions({ element, invoke, chooseSource, onState, onConfigure, onAnalyze, listAnalysisDrafts, toast = () => {}, draftPersistence, formDrafts, frozenIcons = null }) {
  activeFrozenIcons = frozenIcons;
  const pluginsIconMarkup = frozenIcons?.renderFrozenIconSvgString?.('plugins', 24) || '<svg aria-hidden="true"><use href="#i-extensions"/></svg>';
  const searchIconMarkup = frozenIcons?.renderFrozenIconSvgString?.('search', 16) || '<svg aria-hidden="true"><use href="#i-search"/></svg>';
  element.innerHTML = `
    <div class="extensions-content">
      <header class="page-heading ext-heading">
        <div><h1 id="extensions-title" tabindex="-1">插件中心</h1><p class="page-intro">为当前连接添加技能和 MCP 服务，并确认它们真的能用。</p></div>
        <div id="extensions-scope" class="ext-scope"><span class="ext-scope-label">当前连接</span><strong id="ext-scope-title">未保存</strong><button id="ext-scope-action" class="text-button" type="button">连接设置</button></div>
      </header>
      <div id="ext-analysis-resume" class="ext-editor-actions" hidden></div>
      <div id="ext-no-connection" class="empty-state ext-no-connection" hidden>
        ${pluginsIconMarkup}
        <p class="empty-state-title">先保存一个连接</p>
        <p>技能和 MCP 服务跟随连接保存，换连接就是另一套。</p>
        <button id="ext-connect" class="button primary" type="button">去连接设置</button>
      </div>
      <div id="ext-workspace" class="ext-workspace">
        <div id="ext-engine-notice" class="notice warning" role="status" hidden><svg aria-hidden="true"><use href="#i-alert"/></svg><div class="notice-body"><strong id="ext-engine-title">暂时不能修改</strong><p id="ext-scope-note"></p></div></div>
        <div id="extensions-error-box" class="notice error" role="alert" hidden><svg aria-hidden="true"><use href="#i-x-circle"/></svg><div class="notice-body"><strong>操作没有完成</strong><p id="extensions-error"></p></div><div class="notice-actions"><button id="ext-error-dismiss" type="button" class="button small ghost">知道了</button></div></div>
        <p id="extensions-feedback" class="ext-feedback sr-only"></p>
        <div class="ext-toolbar">
          <div class="ext-search">${searchIconMarkup}<input id="ext-search" type="search" class="input small" placeholder="搜索已安装与市场" aria-label="搜索已安装与市场" autocomplete="off"></div>
          <div class="segmented" role="group" aria-label="按类型筛选"><button type="button" data-filter="all" aria-pressed="true">全部</button><button type="button" data-filter="skill" aria-pressed="false">技能</button><button type="button" data-filter="mcp" aria-pressed="false">MCP 服务</button></div>
          <div class="ext-toolbar-actions"><button id="ext-open-import" type="button" class="button"><svg aria-hidden="true"><use href="#i-folder"/></svg>从本地导入</button><button id="ext-add-mcp" type="button" class="button"><svg aria-hidden="true"><use href="#i-plus"/></svg>手动添加 MCP</button><button id="ext-goto-market" type="button" class="button ghost"><svg aria-hidden="true"><use href="#i-arrow-down"/></svg>浏览市场</button></div>
        </div>
        <section id="ext-import-editor" class="ext-editor" aria-labelledby="ext-import-title" hidden>
          <div class="ext-editor-heading"><h3 id="ext-import-title" tabindex="-1">从本地导入</h3><button id="ext-close-import" type="button" class="button small ghost">取消</button></div>
          <form id="ext-preview-form"><label for="ext-source">文件夹或 SKILL.md 路径</label><div class="directory-field"><input id="ext-source" placeholder="包含 SKILL.md 或插件清单的文件夹" autocomplete="off" required><button id="ext-choose-source" type="button" class="button">选择文件夹</button></div><p id="ext-source-help" class="field-note" hidden>当前环境请直接输入路径。</p><p class="field-note">支持技能、Codex / Claude 插件、MCP JSON 与 Registry server.json；package.json 只识别元数据。识别只读取文件，不运行任何脚本。</p><div class="ext-editor-actions"><button id="ext-preview" type="submit" class="button primary">识别内容</button></div></form>
          <div id="ext-preview-result" class="ext-preview" hidden></div>
        </section>
        <section id="ext-mcp-editor" class="ext-editor" aria-labelledby="ext-mcp-editor-title" hidden>
          <div class="ext-editor-heading"><h3 id="ext-mcp-editor-title" tabindex="-1">手动添加 MCP 服务</h3><button id="ext-close-mcp" type="button" class="button small ghost">取消</button></div>
          <p id="ext-mcp-next-steps" class="notice info" role="status" hidden>还差：补全路径或地址 → 保存 → 启用 → 重启引擎生效。</p>
          <form id="ext-mcp-form">
            <div class="form-row"><div><label for="ext-mcp-name">服务名称</label><input id="ext-mcp-name" maxlength="80" placeholder="例如：浏览器工具" autocomplete="off" required></div><div><label for="ext-mcp-transport">服务在哪里</label><div class="custom-select settings-select"><button id="ext-mcp-transport" type="button" class="custom-select-trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="ext-mcp-transport-listbox" data-value="stdio">本机程序 · stdio</button><div id="ext-mcp-transport-listbox" class="custom-select-menu settings-select-listbox" role="listbox" aria-label="服务在哪里" hidden></div></div></div></div>
            <div id="ext-stdio-fields"><label for="ext-mcp-command">程序的绝对路径</label><input id="ext-mcp-command" placeholder="C:\\工具目录\\server.exe" autocomplete="off"><details class="ext-advanced"><summary>高级：启动参数</summary><label for="ext-mcp-args">启动参数 <span class="optional">每行一个参数</span></label><textarea id="ext-mcp-args" rows="3" placeholder="--mode&#10;read-only" spellcheck="false"></textarea></details><p class="field-note">直接启动该程序，不经过 shell；本版本不接受自定义环境变量。</p></div>
            <div id="ext-http-fields" hidden><label for="ext-mcp-url">MCP 地址</label><input id="ext-mcp-url" type="url" placeholder="https://example.com/mcp" autocomplete="off"><details class="ext-advanced"><summary>高级：认证方式</summary><label for="ext-mcp-auth">认证方式</label><div class="custom-select settings-select"><button id="ext-mcp-auth" type="button" class="custom-select-trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="ext-mcp-auth-listbox" data-value="none">无需认证</button><div id="ext-mcp-auth-listbox" class="custom-select-menu settings-select-listbox" role="listbox" aria-label="认证方式" hidden></div></div><p id="ext-token-after-save" class="field-note">选择 Bearer 后先保存，再为此服务添加本次令牌。</p></details><p class="field-note">远程服务需 HTTPS，本机回环地址可用 HTTP；不提供 OAuth 登录。</p></div>
            <div class="field-switch ext-field-switch"><span id="ext-mcp-enabled-label">下次启动引擎时启用</span><button id="ext-mcp-enabled" type="button" class="switch" role="switch" aria-checked="false" aria-labelledby="ext-mcp-enabled-label" data-value="false"></button></div>
            <div class="ext-editor-actions"><button id="ext-save-mcp" type="submit" class="button primary">保存服务</button><span id="ext-mcp-dirty" class="field-note"></span></div>
          </form>
          <section id="ext-token-editor" class="ext-token-editor" aria-labelledby="ext-token-title" hidden><h4 id="ext-token-title">本次服务令牌</h4><p id="ext-token-state" class="field-note">尚未设置</p><label for="ext-mcp-token">Bearer 令牌</label><input id="ext-mcp-token" type="password" autocomplete="off" spellcheck="false" placeholder="令牌只保留在本次应用内存中"><div class="ext-editor-actions"><button id="ext-save-token" type="button" class="button">保存本次令牌</button><button id="ext-clear-token" type="button" class="button ghost">清除内存令牌</button></div></section>
        </section>
        <section class="ext-section" aria-labelledby="ext-installed-title">
          <div class="ext-section-heading">
            <div><h2 id="ext-installed-title">已安装 <span id="ext-installed-count" class="ext-count">0</span></h2><p id="ext-observed-time" class="field-note">还没核对过引擎。</p></div>
            <div class="ext-section-actions"><button id="ext-refresh" type="button" class="button small" aria-describedby="ext-refresh-reason"><svg aria-hidden="true"><use href="#i-refresh"/></svg>核对引擎加载</button></div>
          </div>
          <p id="ext-refresh-reason" class="field-note" hidden>任务进行中，结束后可核对。</p>
          <div id="ext-restart-notice" class="notice info" role="status" hidden><svg aria-hidden="true"><use href="#i-info"/></svg><div class="notice-body"><strong id="ext-restart-title">下次启动引擎时生效</strong><p id="ext-restart-text"></p></div></div>
          <div id="ext-installed-list" class="ext-list"></div>
          <details id="ext-observed-details" class="ext-details" hidden><summary>引擎上报明细</summary><div id="ext-observed-content"></div></details>
        </section>
        <section class="ext-section ext-market" aria-labelledby="ext-market-title">
          <div class="ext-section-heading">
            <div><h2 id="ext-market-title">插件市场</h2><p class="field-note">内置精选可直接试装；刷新后加入 MCP 官方 Registry 与 GitHub 的结果。安装前都会先诊断并隔离试装。</p></div>
            <div class="ext-section-actions"><button id="ext-market-refresh" type="button" class="button small"><svg aria-hidden="true"><use href="#i-refresh"/></svg>刷新市场</button></div>
          </div>
          <p id="ext-market-status" class="ext-progress" role="status" aria-live="polite" hidden></p>
          <div id="ext-market-errors" aria-live="polite"></div>
          <div id="ext-market-list" class="ext-market-grid"></div>
          <div id="ext-records-block" class="ext-records" hidden>
            <h3 class="ext-subtitle">试装记录</h3>
            <div id="ext-plugin-records" class="ext-list"></div>
          </div>
          <div id="ext-plugin-report" aria-live="polite"></div>
        </section>
        <details class="ext-help">
          <summary>怎么用：从零开始</summary>
          <ol class="ext-guide-steps">
            <li><strong>挑选</strong>：在插件市场选一个，或从本地导入文件夹。</li>
            <li><strong>把关</strong>：先诊断并隔离试装，报告逐项写明哪些已实测、哪些只是声明。</li>
            <li><strong>安装与启用</strong>：安装后默认停用；打开开关，下次启动引擎生效。</li>
            <li><strong>核对</strong>：引擎启动后点“核对引擎加载”，看到“引擎已加载”才算真能用。</li>
          </ol>
          <p>技能保存一套工作方法（例如怎样审阅代码）；MCP 服务提供外部工具（例如浏览器、数据库）。</p>
          <p>钩子（hooks）、斜杠命令（commands）、子代理等暂未接入：导入不会运行它们，报告会标为“不支持”并写明原因。启用的 MCP 服务会随引擎运行其程序或连接其地址；本应用不会导入其他客户端的凭据。</p>
        </details>
      </div>
    </div>`;
  const $ = id => element.querySelector('#' + id);
  bindSelect($('ext-mcp-transport'), $('ext-mcp-transport-listbox')).setOptions([
    { value: 'stdio', label: '本机程序 · stdio' }, { value: 'http', label: '远程地址 · HTTP' },
  ]);
  bindSelect($('ext-mcp-auth'), $('ext-mcp-auth-listbox')).setOptions([
    { value: 'none', label: '无需认证' }, { value: 'bearer', label: 'Bearer 令牌 · 仅本次应用内存' },
  ]);
  bindSwitch($('ext-mcp-enabled'));
  $('ext-scope-action').addEventListener('click', () => onConfigure?.());
  $('ext-connect').addEventListener('click', () => onConfigure?.());
  let state, online = true, globalBusy = false, pending = false, preview = null, previewFailure = null, previewSource = '', editorId = null;
  let profileId, mcpBaseline = '', mcpBaselinePayload = null, sourceBaseline = '', renderedLists = '';
  let highlightedServerId = null, highlightTimer;
  let analysisListSignature = '';
  let filter = 'all', query = '';
  // Form drafts persist the MCP editor and the import source through the
  // shared draft queue. The bearer token is never part of a draft: it stays
  // session-memory only, exactly as the token editor itself promises.
  const formKey = identity => `${identity.formId}/${identity.scopeId}`;
  const mcpIdentity = () => ({ kind: 'form', formId: 'mcp', scopeId: `${profileId ?? 'unconfigured'}:${editorId ?? 'new'}` });
  const importIdentity = () => ({ kind: 'form', formId: 'import', scopeId: profileId ?? 'unconfigured' });
  const mcpPayload = () => ({ name: $('ext-mcp-name').value, transport: $('ext-mcp-transport').value, command: $('ext-mcp-command').value, args: $('ext-mcp-args').value, url: $('ext-mcp-url').value, auth: $('ext-mcp-auth').value, enabled: $('ext-mcp-enabled').checked });
  function storeDraft(identity, payload) { formDrafts?.set(formKey(identity), payload); draftPersistence?.set(identity, { ...identity, text: JSON.stringify(payload) }); }
  function clearDraft(identity) { formDrafts?.delete(formKey(identity)); draftPersistence?.set(identity, null); }
  function captureMcpDraft() {
    if (!draftPersistence || $('ext-mcp-editor').hidden) return;
    const identity = mcpIdentity(), payload = mcpPayload();
    if (mcpBaselinePayload && JSON.stringify(payload) === JSON.stringify(mcpBaselinePayload)) clearDraft(identity);
    else storeDraft(identity, payload);
  }
  function captureImportDraft() {
    if (!draftPersistence) return;
    const identity = importIdentity(), source = $('ext-source').value;
    if (!source) clearDraft(identity);
    else storeDraft(identity, { source });
  }
  const packages = () => asList(state?.extensions?.packages);
  const servers = () => asList(state?.mcp?.servers);
  const canManage = () => Boolean(state?.profileId && state.phase === 'disconnected' && online && !globalBusy && !pending);
  const signature = () => JSON.stringify(['ext-mcp-name', 'ext-mcp-transport', 'ext-mcp-command', 'ext-mcp-args', 'ext-mcp-url', 'ext-mcp-auth'].map(id => $(id).value).concat($('ext-mcp-enabled').checked));
  const editorDirty = () => !$('ext-mcp-editor').hidden && (signature() !== mcpBaseline || Boolean($('ext-mcp-token').value));
  const importDirty = () => !$('ext-import-editor').hidden && Boolean(preview || $('ext-source').value !== sourceBaseline);
  const hasUnsavedChanges = () => pending || editorDirty() || importDirty();
  function clearError() { $('extensions-error-box').hidden = true; $('extensions-error').textContent = ''; }
  function setError(error) { $('extensions-error').textContent = error?.message || String(error); $('extensions-error-box').hidden = false; }
  $('ext-error-dismiss').addEventListener('click', clearError);
  function feedback(message) { $('extensions-feedback').textContent = message; toast(message); }
  function analysisButton(context) {
    const button = control('在新会话中分析', async () => {
      const clickedProfile = profileId;
      try {
        const id = await pluginAnalysisDraftId(context);
        if (clickedProfile === profileId) await onAnalyze?.({ id, text:pluginAnalysisPrompt(context) });
      } catch { toast('暂时无法打开分析草稿，请从该插件的报告重试。'); }
    }, { tone:'ghost', disabled:!onAnalyze });
    button.dataset.analysis = 'true';
    return button;
  }
  // attempt：返回 { result, error }，供需要就地显示失败并重试的操作使用。
  async function attempt(method, params, message, { quiet = false } = {}) {
    if (!online || globalBusy || pending) return { result: null, error: null };
    pending = true; clearError(); syncControls();
    try {
      const result = await invoke(method, params);
      if (result?.product) onState(result);
      if (message) feedback(message);
      return { result, error: null };
    } catch (error) { if (!quiet) setError(error); return { result: null, error }; }
    finally { pending = false; syncControls(); }
  }
  async function run(method, params, message) { return (await attempt(method, params, message)).result; }
  function matchesQuery(...values) {
    if (!query) return true;
    return values.some(value => text(value).toLowerCase().includes(query));
  }
  function closeImport(force = false) {
    if (!force && importDirty() && !window.confirm('取消导入会清除当前来源与识别结果。继续吗？')) return false;
    if (!force) clearDraft(importIdentity());
    preview = null; previewFailure = null; previewSource = ''; $('ext-source').value = ''; sourceBaseline = ''; $('ext-preview-result').hidden = true;
    $('ext-import-editor').hidden = true; return true;
  }
  function closeEditor(force = false) {
    if (!force && editorDirty()) {
      const token = $('ext-mcp-token').value;
      if (!window.confirm(token ? '放弃当前 MCP 配置草稿与令牌输入？令牌只保留在本次应用内存中，放弃后无法恢复。' : '放弃当前 MCP 配置草稿？')) return false;
      clearDraft(mcpIdentity());
    }
    $('ext-mcp-token').value = ''; $('ext-mcp-editor').hidden = true; editorId = null; return true;
  }
  function openEditor(server = {}, { restoreDraft = true } = {}) {
    if (!closeEditor()) return;
    editorId = server.id ?? null;
    $('ext-mcp-next-steps').hidden = true;
    for (const id of ['ext-mcp-command', 'ext-mcp-url']) $(id).setCustomValidity('');
    $('ext-mcp-name').value = server.name ?? '';
    $('ext-mcp-transport').value = server.transport === 'http' ? 'http' : 'stdio';
    $('ext-mcp-command').value = server.command ?? '';
    $('ext-mcp-args').value = asList(server.args).join('\n');
    $('ext-mcp-url').value = server.url ?? '';
    $('ext-mcp-auth').value = server.auth === 'bearer' ? 'bearer' : 'none';
    $('ext-mcp-enabled').checked = server.enabled === true;
    $('ext-mcp-token').value = '';
    $('ext-mcp-editor-title').textContent = editorId ? '编辑 MCP 服务' : '手动添加 MCP 服务';
    $('ext-mcp-editor').hidden = false; mcpBaseline = signature(); mcpBaselinePayload = mcpPayload();
    if (restoreDraft) applyMcpDraft();
    syncTransport(); syncControls();
    $('ext-mcp-editor').scrollIntoView?.({ block: 'nearest' }); $('ext-mcp-name').focus({ preventScroll: true });
  }
  function applyMcpDraft() {
    const draft = formDrafts?.get(formKey(mcpIdentity()));
    if (!draft || JSON.stringify(draft) === JSON.stringify(mcpBaselinePayload)) return;
    $('ext-mcp-name').value = draft.name ?? ''; $('ext-mcp-transport').value = draft.transport ?? 'stdio';
    $('ext-mcp-command').value = draft.command ?? ''; $('ext-mcp-args').value = draft.args ?? '';
    $('ext-mcp-url').value = draft.url ?? ''; $('ext-mcp-auth').value = draft.auth ?? 'none';
    $('ext-mcp-enabled').checked = draft.enabled === true;
  }
  function syncTransport() {
    const http = $('ext-mcp-transport').value === 'http';
    $('ext-http-fields').hidden = !http; $('ext-stdio-fields').hidden = http;
    $('ext-mcp-command').required = !http; $('ext-mcp-url').required = http;
    $('ext-token-editor').hidden = !http || $('ext-mcp-auth').value !== 'bearer' || !editorId;
    $('ext-token-after-save').hidden = $('ext-mcp-auth').value !== 'bearer' || Boolean(editorId);
    // S4-08: the advanced groups start collapsed, but never hide a
    // value that is actually in use -- existing args / a bearer choice
    // open their group automatically.
    const argsDetails = $('ext-stdio-fields').querySelector('details.ext-advanced');
    if (argsDetails && $('ext-mcp-args').value.trim()) argsDetails.open = true;
    const authDetails = $('ext-http-fields').querySelector('details.ext-advanced');
    if (authDetails && $('ext-mcp-auth').value === 'bearer') authDetails.open = true;
  }
  function publicServer(value) {
    return { ...(value.id ? { id: value.id } : {}), name: value.name, transport: value.transport,
      command: value.command ?? '', args: asList(value.args), url: value.url ?? '', auth: value.auth ?? 'none', enabled: value.enabled === true };
  }
  function appendSkillBody(container, fetchParams) {
    let bodyNode = null, loading = false;
    const button = control('查看正文', async () => {
      if (loading) return;
      if (bodyNode) {
        bodyNode.remove();
        bodyNode = null;
        button.textContent = '查看正文';
        return;
      }
      loading = true;
      setBusy(button, true);
      try {
        const result = await invoke('extensionSkillBody', fetchParams);
        bodyNode = el('pre', 'ext-skill-body');
        bodyNode.textContent = result.body;
        container.append(bodyNode);
        button.textContent = '收起正文';
      } catch (error) {
        setError(error);
      } finally {
        loading = false;
        setBusy(button, false);
        button.disabled = false;
      }
    }, { tone: 'ghost' });
    container.append(button);
  }

  // —— 本地导入：识别 → 诊断/试装 或 直接导入 ——
  function drawPreview() {
    const target = $('ext-preview-result'); target.replaceChildren(); target.hidden = !preview && !previewFailure;
    if (previewFailure) {
      const problem = { name: '本地来源', status: previewFailure };
      target.append(el('h3', '', '需要处理'), el('p', 'ext-next', analysisReason(problem)),
        note('可以选择含清单的文件夹或具体清单文件，也可以先说明想用到的功能。'),
        analysisButton({ source:{kind:'local',locator:$('ext-source').value.trim()}, problems:[problem] }));
      return;
    }
    if (!preview) return;
    const skills = asList(preview.skills);
    const declarations = declarationList(preview.mcpDeclarations);
    const unsupportedValues = unsupportedList(preview.unsupportedCapabilities ?? preview.unsupported);
    const heading = el('div', 'ext-card-heading'), title = el('div', 'ext-card-title');
    title.append(el('h3', '', preview.recognition?.displayName || preview.name || '识别结果'), el('span', 'ext-card-version', preview.version || ''));
    heading.append(title, badge(declarations.length ? (skills.length ? '混合插件' : 'MCP 插件') : skills.length ? '技能包' : '仅元数据 / 未接入内容', 'info'));
    target.append(heading, el('p', 'ext-card-description', preview.description || '来源未提供说明。'));
    const recognized = [`${skills.length} 个技能`, `${declarations.length} 个 MCP 服务`];
    if (unsupportedValues.length) recognized.push(`${unsupportedValues.length} 项暂不支持`);
    target.append(el('p', 'ext-next', `识别到：${recognized.join('、')}。`));
    if(preview.recognition){
      const formats={skill:'SKILL.md 技能','codex-plugin':'Codex 插件清单','claude-plugin':'Claude 插件清单','mcp-config':'MCP JSON 配置','mcp-registry':'MCP Registry 清单','npm-metadata':'npm 包元数据'};
      target.append(note(`来源格式：${formats[preview.recognition.format]||preview.recognition.format}。发现声明不代表已经加载、列举或调用。`));
      if(preview.recognition.metadataOnly)target.append(el('p','ext-next','只有包名、版本等元数据，没有可安装的技能或 MCP 协议入口。不会执行 package.json 中的脚本或 bin。'));
    }
    appendUnsupported(target, unsupportedValues);
    const skillList = el('ul', 'ext-component-list');
    for (const skill of skills) {
      const row = el('li'); row.append(el('strong', '', labelFor(skill)), el('span', '', skill.description ?? '技能'));
      if (skill.path) appendSkillBody(row, { sourcePath: previewSource, skillPath: skill.path });
      skillList.append(row);
    }
    if (skillList.childElementCount) target.append(el('h4', 'ext-subheading', '技能'), skillList);
    appendDeclarations(target, preview.mcpDeclarations);
    if (unsupportedValues.length || declarations.length || !skills.length) {
      const problems = unsupportedValues.map(value => ({ name: labelFor(value), status: value === 'npm-metadata' ? 'metadata' : 'unsupported' }));
      for (const declaration of declarations) {
        const boundary = declarationFeedback(declaration);
        problems.push({ name:labelFor(declaration), status:boundary.label === '待补配置' || boundary.label === '缺少启动入口' ? 'needs-config' : boundary.blocked ? 'unsupported' : 'declared' });
      }
      if (!problems.length) problems.push({ name:'插件入口', status:preview.recognition?.metadataOnly ? 'metadata' : 'unknown' });
      target.append(el('h4','ext-subheading','需要处理'), analysisButton({ name:preview.recognition?.displayName ?? preview.name,
        source:{kind:'local',locator:previewSource},version:preview.version, problems }));
    }
    const metadata = el('dl', 'ext-meta'); metadata.append(detail('版本', preview.version), detail('许可证', text(preview.license)), detail('内容摘要', shortDigest(preview.digest)));
    const source = el('code', 'ext-path', previewSource); source.append(el('br'), document.createTextNode(text(preview.digest)));
    const more = el('div'); more.append(metadata, source);
    target.append(details('来源与完整摘要', more));
    // 有 MCP 服务时推荐先诊断试装；纯技能包可直接导入（默认停用）。
    const probeFirst = declarations.length > 0;
    const actions = el('div', 'ext-editor-actions');
    const importButton = control('确认导入 · 默认停用', async () => {
      if (!canManage() || previewSource !== $('ext-source').value.trim() || !skills.length) return;
      setBusy(importButton, true);
      const result = await run('extensionImport', { sourcePath: previewSource, digest: preview.digest, revision: preview.revision }, '已导入，默认停用。打开开关后下次启动引擎生效。');
      setBusy(importButton, false);
      if (result) { clearDraft(importIdentity()); closeImport(true); renderedLists = ''; drawLists(); }
    }, { primary: !probeFirst, disabled: !canManage() || !skills.length, small: false });
    if(!skills.length&&declarations.length){importButton.title='此入口只导入技能；MCP 服务请诊断试装后安装，或转成服务配置。';target.append(note('此包只有 MCP 服务：请使用“诊断并隔离试装”后的安装入口，或逐项转成服务配置。仅导入声明不会让服务运行。'));}
    importButton.id = 'ext-confirm-import';
    const probeButton = control(probeFirst ? '诊断并隔离试装（推荐）' : '诊断并隔离试装', async () => {
      if (!canManage() || previewSource !== $('ext-source').value.trim()) return;
      setBusy(probeButton, true); progress('正在诊断并隔离试装，通常几秒到一分钟…');
      const { result, error } = await attempt('pluginProbe', { sourcePath: previewSource }, '试装完成，结论见“试装记录”。', { quiet:true });
      setBusy(probeButton, false); progress('');
      if (result && result.report) {
        drawPluginReport(result.report, result.manifest ?? preview);
        await refreshRecords();
        $('ext-plugin-report').scrollIntoView?.({ block: 'nearest' });
      } else if (error) {
        previewFailure = 'read-failed';
        drawPreview();
      }
    }, { primary: probeFirst, disabled: !canManage(), small: false });
    probeButton.dataset.action = 'probe';
    if (probeFirst) actions.append(probeButton, importButton); else actions.append(importButton, probeButton);
    target.append(actions);
  }
  function unsupportedList(unsupported) {
    return Array.isArray(unsupported) ? unsupported : unsupported && typeof unsupported === 'object' ? Object.keys(unsupported) : unsupported ? [unsupported] : [];
  }
  function appendUnsupported(target, unsupported) {
    const values = unsupportedList(unsupported);
    if (!values.length) return;
    const block = el('div', 'ext-unsupported');
    // 未接入提示常显在预览与卡片的显眼处，不收进折叠块。
    block.append(el('strong', '', `含未接入能力 ${values.length} 项`), note('这些能力本产品暂未接入，导入后不会运行。'));
    const chips = el('div', 'ext-chips');
    for (const capability of values) chips.append(chip(labelFor(capability), 'muted'));
    block.append(chips);
    target.append(block);
  }
  function declarationList(declarations) {
    return Array.isArray(declarations) ? declarations : declarations && typeof declarations === 'object' ? Object.entries(declarations).map(([name, config]) => ({ name, ...config })) : [];
  }
  function appendDeclarations(target, declarations) {
    const list = declarationList(declarations);
    if (!list.length) return;
    const block = el('div', 'ext-declarations'); block.append(el('h4', 'ext-subheading', 'MCP 服务声明'), note('导入只保存声明。可以走“诊断并隔离试装 → 安装”，或在这里手动转成服务配置。'));
    for (const declaration of list) {
      const row = el('div', 'ext-declaration'); row.append(el('span', '', labelFor(declaration)));
      const boundary=declarationFeedback(declaration);row.append(badge(boundary.label,boundary.tone));
      row.append(control('转成服务配置', () => {
        const config = declaration.config ?? declaration;
        openEditor({ name: declaration.name ?? config.name ?? '', transport: config.url ? 'http' : 'stdio', command: config.command ?? '', args: config.args ?? [], url: config.url ?? '', auth: config.bearer_token_env_var || config.bearerTokenEnvVar || config.auth==='bearer' || Object.keys(config.headers??{}).some(key=>key.toLowerCase()==='authorization') ? 'bearer' : 'none', enabled: false }, { restoreDraft: false });
        if ($('ext-mcp-editor').hidden || editorId !== null) return;
        $('ext-mcp-next-steps').hidden = false;
        mcpBaseline = ''; mcpBaselinePayload = null; feedback('MCP 服务声明已填入草稿，请按编辑器顶部提示完成配置。');
      }, { disabled: !canManage()||boundary.blocked }));row.append(el('p','ext-declaration-boundary',boundary.detail)); block.append(row);
    }
    target.append(block);
  }

  // —— 已安装：每一项都给出真实状态与下一步 ——
  function observedInfo() {
    const observed = state?.extensionsObserved ?? {};
    return { checked: Boolean(observed.checkedAt), skills: asList(observed.skills), mcp: asList(observed.mcp) };
  }
  function packageStatus(pkg) {
    if (!pkg.enabled) return { label: '已停用', tone: '', next: '打开开关启用，下次启动引擎生效。' };
    const observed = observedInfo();
    if (!observed.checked) return { label: '已启用 · 待核对', tone: 'info', next: '' }; // 下一步由分区顶部的“下次启动引擎时生效”提示统一说明
    const names = asList(pkg.skills).map(labelFor);
    if(!names.length&&declarationList(pkg.mcpDeclarations).length)return {label:'仅保存 MCP 声明',tone:'info',next:'此包没有技能可加载；请将声明诊断安装，或转成 MCP 服务配置。'};
    const found = names.filter(name => observed.skills.some(skill => labelFor(skill) === name && skill.enabled !== false));
    if (names.length && found.length === names.length) return { label: '引擎已加载', tone: 'success', next: '' };
    if (found.length) return { label: `引擎只加载了 ${found.length}/${names.length} 个技能`, tone: 'warning', next: '断开并重新启动引擎后再核对；仍缺少时查看来源。' };
    return { label: '引擎未发现', tone: 'warning', next: '断开并重新启动引擎后再核对。' };
  }
  function serverStatus(server) {
    if (server.transport === 'http' && server.auth === 'bearer' && !server.tokenPresent) {
      return { label: '缺令牌', tone: 'warning', next: '先保存本次服务令牌，否则引擎连不上该服务。' };
    }
    if (!server.enabled) return { label: '已停用', tone: '', next: '打开开关启用，下次启动引擎时连接。' };
    const observed = observedInfo();
    if (!observed.checked) return { label: '已启用 · 待核对', tone: 'info', next: '' }; // 下一步由分区顶部的“下次启动引擎时生效”提示统一说明
    const found = observed.mcp.find(item => item.name === server.id || item.name === server.name);
    if (!found) return { label: '引擎未发现', tone: 'warning', next: '断开并重新启动引擎后再核对。' };
    if (found.toolsError) return { label: '连接失败', tone: 'error', next: text(found.toolsError) };
    const tools = found.tools && typeof found.tools === 'object' ? Object.keys(found.tools).length : 0;
    return tools
      ? { label: `引擎已列举 · ${tools} 个工具`, tone: 'info', next: '工具列表不等于成功调用；调用结果须按具体工具在会话中核对。' }
      : { label: '已连接 · 未上报工具', tone: 'warning', next: '服务已连接但没有上报任何工具，确认服务本身是否正常。' };
  }
  function enableSwitch(name, checked, onToggle) {
    const wrap = el('div', 'ext-switch');
    const button = el('button', 'switch'); button.type = 'button';
    button.setAttribute('role', 'switch'); button.setAttribute('aria-checked', String(Boolean(checked)));
    button.setAttribute('aria-label', `启用 ${name}`); button.title = checked ? '点击停用' : '点击启用';
    button.disabled = !canManage();
    button.addEventListener('click', () => { if (!button.disabled) onToggle(button); });
    wrap.append(button, el('span', '', checked ? '已启用' : '已停用'));
    return wrap;
  }
  function cardHead(name, kindLabel, meta, status) {
    const heading = el('div', 'ext-card-heading'), title = el('div', 'ext-card-title');
    title.append(el('h3', '', name), el('span', 'ext-kind', kindLabel));
    if (meta) title.append(el('span', 'ext-card-version', meta));
    heading.append(title, badge(status.label, status.tone));
    return heading;
  }
  function nextLine(status) {
    return status.next ? el('p', `ext-next${status.tone === 'error' ? ' error' : ''}`, status.next) : null;
  }
  function packageCard(pkg) {
    const status = packageStatus(pkg);
    const card = el('article', 'ext-card'); card.dataset.extensionId = pkg.id;
    card.append(cardHead(pkg.name ?? pkg.id, '技能', pkg.version || '本地导入', status));
    card.append(el('p', 'ext-card-description', pkg.description || '此技能未提供说明。'));
    const next = nextLine(status); if (next) card.append(next);
    appendUnsupported(card, pkg.unsupportedCapabilities ?? pkg.unsupported);
    const components = el('div', 'ext-chips');
    for (const skill of asList(pkg.skills)) components.append(chip(labelFor(skill)));
    if (components.childElementCount > 1) card.append(components);
    const actions = el('div', 'ext-card-actions');
    actions.append(enableSwitch(pkg.name ?? pkg.id, pkg.enabled, button => {
      setBusy(button, true);
      run('extensionSetEnabled', { id: pkg.id, enabled: !pkg.enabled, revision: state.extensions.revision }, pkg.enabled ? '已停用，下次启动引擎生效。' : '已启用，下次启动引擎后点“核对引擎加载”确认。');
    }));
    actions.append(control('从此连接移除', async () => {
      if (!window.confirm(`从当前连接移除“${pkg.name ?? pkg.id}”？只删除本应用里的登记，文件与程序本体不动。`)) return;
      await run('extensionRemove', { id: pkg.id, revision: state.extensions.revision }, '已从当前连接移除技能。');
    }, { disabled: !canManage(), tone: 'ghost ext-push' }));
    card.append(actions);
    const content = el('div', 'ext-package-detail');
    const metadata = el('dl', 'ext-meta'); metadata.append(detail('来源', pkg.sourcePath ?? pkg.source), detail('许可证', text(pkg.license)), detail('内容摘要', shortDigest(pkg.digest)));
    content.append(metadata);
    for (const skill of asList(pkg.skills)) {
      const row = el('div', 'ext-skill-row');
      row.append(el('strong', '', labelFor(skill)));
      appendSkillBody(row, { id: pkg.id, skillPath: skill.path });
      content.append(row);
    }
    appendDeclarations(content, pkg.mcpDeclarations);
    card.append(details('详情与技能正文', content)); return card;
  }
  function serverCard(server) {
    const status = serverStatus(server);
    const card = el('article', 'ext-card'); card.dataset.mcpId = server.id;
    if (server.id === highlightedServerId) card.classList.add('ext-card-highlight');
    card.append(cardHead(server.name, 'MCP 服务', server.transport === 'http' ? '远程 HTTP' : '本机程序', status));
    card.append(el('code', 'ext-path', server.transport === 'http' ? server.url : server.command));
    const next = nextLine(status); if (next) card.append(next);
    let tokenAction = null;
    if (server.auth === 'bearer') {
      const tokenForm = el('form', 'ext-token-editor'); tokenForm.hidden = true;
      const tokenLabel = el('label', '', '本次服务令牌');
      const tokenInput = el('input'); tokenInput.type = 'password'; tokenInput.autocomplete = 'off'; tokenInput.spellcheck = false;
      tokenInput.placeholder = '令牌只保留在本次应用内存中'; tokenLabel.append(tokenInput);
      const submit = el('button', 'button small primary', '保存本次令牌'); submit.type = 'submit';
      const cancel = control('取消', () => { tokenInput.value = ''; tokenForm.hidden = true; }, { tone: 'ghost' });
      const tokenActions = el('div', 'ext-editor-actions'); tokenActions.append(submit, cancel);
      tokenForm.append(tokenLabel, note('切换连接或退出应用后需重新输入。'), tokenActions);
      tokenForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (!canManage() || !tokenInput.value) return;
        const token = tokenInput.value; tokenInput.value = '';
        setBusy(submit, true);
        const result = await run('mcpSetToken', { id: server.id, token }, '服务令牌已保存在本次应用内存中。');
        setBusy(submit, false);
        if (result) { renderedLists = ''; drawLists(); }
      });
      if (server.tokenPresent) card.append(note('本次令牌已在内存中。'));
      card.append(tokenForm);
      tokenAction = control(server.tokenPresent ? '更换本次令牌' : '填写本次令牌', () => {
        tokenForm.hidden = false; tokenInput.focus();
      }, { disabled: !canManage(), primary: !server.tokenPresent });
    }
    const actions = el('div', 'ext-card-actions');
    actions.append(enableSwitch(server.name, server.enabled, button => {
      setBusy(button, true);
      run('mcpSave', { server: { ...publicServer(server), enabled: !server.enabled }, revision: state.mcp.revision }, server.enabled ? '服务已停用。' : '服务已启用，下次启动引擎时连接。');
    }));
    if (tokenAction) actions.append(tokenAction);
    actions.append(control('编辑', () => openEditor(server), { disabled: !canManage(), tone: 'ext-push' }),
      control('删除', async () => {
        if (!window.confirm(`删除“${server.name}”在当前连接中的配置及其内存令牌？只删除本应用里的登记，文件与程序本体不动。`)) return;
        const result = await run('mcpRemove', { id: server.id, revision: state.mcp.revision }, '服务已移除。');
        if (result && editorId === server.id) { clearDraft(mcpIdentity()); closeEditor(true); }
      }, { disabled: !canManage(), tone: 'ghost' }));
    card.append(actions);
    return card;
  }
  function drawLists() {
    if (!state) return;
    const signature = JSON.stringify([state.profileId, state.extensions, state.mcp, state.extensionsObserved, canManage(), state.phase, highlightedServerId, filter, query]);
    if (signature === renderedLists) return; renderedLists = signature;
    const list = $('ext-installed-list');
    const openPackage = new Set([...list.querySelectorAll('article')].filter(card => card.querySelector('details[open]')).map(card => card.dataset.extensionId).filter(Boolean));
    const cards = [];
    if (filter !== 'mcp') for (const pkg of packages()) if (matchesQuery(pkg.name, pkg.description, ...asList(pkg.skills).map(labelFor))) cards.push(packageCard(pkg));
    if (filter !== 'skill') for (const server of servers()) if (matchesQuery(server.name, server.url, server.command)) cards.push(serverCard(server));
    list.replaceChildren(...cards);
    for (const card of list.children) if (openPackage.has(card.dataset.extensionId)) card.querySelector('details').open = true;
    const total = packages().length + servers().length;
    $('ext-installed-count').textContent = String(total);
    if (!total) {
      const browse = el('button', 'button primary', '浏览插件市场'); browse.type = 'button';
      browse.addEventListener('click', () => { $('ext-market-title').scrollIntoView?.({ block: 'start' }); $('ext-market-refresh').focus({ preventScroll: true }); });
      list.append(emptyState('i-extensions', '还没有安装任何技能或 MCP 服务', '从插件市场挑一个试装，或从本地导入文件夹。', browse));
    } else if (!cards.length) {
      list.append(emptyState('i-search', '没有匹配的已安装项', '换个关键词，或切回“全部”。'));
    }
    drawRestartNotice();
    drawObserved();
  }
  function drawRestartNotice() {
    const enabled = packages().some(pkg => pkg.enabled) || servers().some(server => server.enabled);
    const observed = observedInfo();
    const show = enabled && !observed.checked;
    $('ext-restart-notice').hidden = !show;
    if (!show) return;
    $('ext-restart-title').textContent = state.phase === 'ready' ? '引擎已在运行，还没核对' : '下次启动引擎时生效';
    $('ext-restart-text').textContent = state.phase === 'ready'
      ? '点“核对引擎加载”，确认已启用的技能与服务真的被引擎加载。'
      : '已启用的技能和服务会在启动引擎时加载。启动后回到这里点“核对引擎加载”。';
  }
  function drawObserved() {
    const observed = state.extensionsObserved ?? {}, target = $('ext-observed-content'); target.replaceChildren();
    const checked = observed.checkedAt ? new Date(observed.checkedAt) : null;
    $('ext-observed-time').textContent = checked && !Number.isNaN(checked.valueOf()) ? `最近核对：${checked.toLocaleString()}${state.phase !== 'ready' ? ' · 当前引擎未连接' : ''}` : '还没核对过引擎。';
    $('ext-observed-details').hidden = !observed.checkedAt && !observed.error;
    if (observed.error) {
      target.append(el('p', 'ext-inline-error', text(observed.error)));
      $('ext-observed-details').open = true;
    }
    if (!observed.checkedAt) return;
    const groups = el('div', 'ext-observed-grid');
    const skillBlock = el('div', 'ext-observed-group'); skillBlock.append(el('h4', '', '技能'));
    const skills = asList(observed.skills);
    if (!skills.length) skillBlock.append(note('这次核对没有发现技能。'));
    for (const skill of skills) {
      const row = el('div', 'ext-observed-row'); row.append(el('strong', '', labelFor(skill)), badge(skill.enabled === false ? '已停用' : '已加载', skill.enabled === false ? '' : 'success'));
      if (skill.description) row.append(note(skill.description)); skillBlock.append(row);
    }
    const mcpBlock = el('div', 'ext-observed-group'); mcpBlock.append(el('h4', '', 'MCP 服务'));
    const mcp = asList(observed.mcp);
    if (!mcp.length) mcpBlock.append(note('这次核对没有发现 MCP 服务。'));
    for (const server of mcp) {
      const row = el('div', 'ext-observed-row');
      const name = servers().find(item => item.id === server.name || item.name === server.name)?.name ?? server.name ?? 'MCP 服务';
      row.append(el('strong', '', name));
      const status = server.runtimeStatus;
      row.append(badge(status ? text(status) : '运行状态未上报', server.toolsError ? 'error' : ''));
      if (server.toolsError) row.append(el('p', 'ext-inline-error', text(server.toolsError)));
      const tools = server.tools && typeof server.tools === 'object' ? Object.entries(server.tools) : [];
      row.append(note(`${tools.length} 个工具已列举；此处没有逐工具调用证据，不能据此认定调用通过。`));
      if (tools.length) {
        const list = el('ul', 'ext-component-list');
        for (const [key, tool] of tools) { const item = el('li'); item.append(el('strong', '', tool.name ?? key), el('span', '', tool.description ?? '')); list.append(item); }
        row.append(details('查看工具', list));
      }
      mcpBlock.append(row);
    }
    groups.append(skillBlock, mcpBlock); target.append(groups);
  }

  // —— 插件市场与试装记录 ——
  let marketEntries = [];
  let marketOnline = false;
  let marketLoading = false;
  let pluginRecords = [];
  let marketRequest = 0;
  let recordsRequest = 0;
  const marketFailures = new Map();
  let marketBusyKey = null;
  const entryKey = entry => text(entry.sourceId ?? `${entry.kind}:${entry.locator ?? entry.name}`);
  function progress(message) {
    $('ext-market-status').hidden = !message;
    $('ext-market-status').replaceChildren();
    if (message) $('ext-market-status').append(el('span', 'spinner'), document.createTextNode(message));
  }

  async function refreshRecords() {
    const request = ++recordsRequest;
    try {
      const result = await invoke('pluginCatalog');
      if (request !== recordsRequest) return;
      // 内置精选来自本地登记，不联网；联网刷新后不再被覆盖。
      if (!marketOnline && Array.isArray(result?.sources) && JSON.stringify(result.sources) !== JSON.stringify(marketEntries)) {
        marketEntries = result.sources; drawMarket();
      }
      const records = asList(result?.records);
      if (JSON.stringify(records) === JSON.stringify(pluginRecords)) return;
      pluginRecords = records;
      drawPluginRecords();
    } catch {}
  }

  async function refreshMarket() {
    if (marketLoading) return;
    const request = ++marketRequest;
    marketLoading = true; setBusy($('ext-market-refresh'), true);
    progress('正在读取 MCP 官方 Registry 和 GitHub…');
    try {
      const result = await invoke('pluginSources');
      if (request !== marketRequest) return;
      marketEntries = asList(result.entries); marketOnline = true;
      const errors = $('ext-market-errors');
      errors.replaceChildren();
      const messages = asList(result.errors).map(error => {
        const message = typeof error === 'string' ? error : error?.message ?? text(error);
        const source = typeof error === 'object' && error?.sourceId ? `${error.sourceId}：` : '';
        return `${source}${message}`;
      });
      if (messages.length) errors.append(marketNotice('部分来源没有读到', messages));
      drawMarket();
    } catch (error) {
      if (request !== marketRequest) return;
      $('ext-market-errors').replaceChildren(marketNotice('市场没有刷新成功', [error?.message ?? String(error)]));
    } finally {
      if (request === marketRequest) { marketLoading = false; setBusy($('ext-market-refresh'), false); progress(''); syncMarketControls(); }
    }
  }
  function marketNotice(title, messages) {
    const box = el('div', 'notice warning'); box.setAttribute('role', 'status');
    const body = el('div', 'notice-body'); body.append(el('strong', '', title));
    for (const message of messages) body.append(el('p', '', message));
    const actions = el('div', 'notice-actions');
    actions.append(control('重试', () => { void refreshMarket(); }));
    box.append(icon('i-alert'), body, actions);
    return box;
  }
  function marketMatchesFilter(entry) {
    if (filter === 'all' || entry.kind === 'github') return true;
    return filter === 'mcp' ? entry.kind === 'npm' || entry.kind === 'mcp-registry' : false;
  }
  async function probeEntry(entry, button) {
    if (!canManage() || marketBusyKey) return;
    const key = entryKey(entry);
    const name = text(entry.displayName ?? entry.name ?? entry.locator);
    marketBusyKey = key; marketFailures.delete(key);
    setBusy(button, true); progress(`正在诊断并隔离试装「${name}」，通常几秒到一分钟…`);
    const { result, error } = await attempt('pluginProbeRemote', { entry }, '试装完成，结论见下方报告。', { quiet: true });
    marketBusyKey = null; progress('');
    if (error) marketFailures.set(key, error?.message ?? String(error));
    drawMarket();
    if (result?.report) {
      drawPluginReport(result.report, { name, version:result.manifest?.version ?? entry.version, source:result.manifest?.source ?? entry });
      await refreshRecords();
    }
  }
  function drawMarket() {
    const list = $('ext-market-list');
    list.replaceChildren();
    const visible = marketEntries.filter(entry => marketMatchesFilter(entry) && matchesQuery(entry.displayName, entry.name, entry.locator, entry.description));
    for (const entry of visible) {
      const key = entryKey(entry);
      const card = el('article', 'ext-card ext-market-card');
      const heading = el('div', 'ext-card-title');
      heading.append(el('h3', '', text(entry.displayName ?? entry.name ?? entry.locator)));
      card.append(heading);
      const chips = el('div', 'ext-chips');
      chips.append(badge(MARKET_KIND_LABELS[entry.kind] ?? text(entry.kind)));
      if (entry.trust === 'official') chips.append(badge('官方', 'info'));
      if (entry.ref || entry.version) chips.append(chip(text(entry.version ?? (String(entry.ref).length > 12 ? String(entry.ref).slice(0, 7) : entry.ref))));
      if (entry.license) chips.append(chip(text(entry.license)));
      card.append(chips);
      if (entry.description) card.append(el('p', 'ext-card-description', text(entry.description)));
      const failure = marketFailures.get(key);
      if (failure) card.append(el('p', 'ext-inline-error', `试装失败：${failure}`));
      const actions = el('div', 'ext-card-actions');
      const button = control(failure ? '重试' : '诊断并试装', () => probeEntry(entry, button), { disabled: !canManage() || Boolean(marketBusyKey), primary: false });
      button.dataset.marketKey = key;
      if (marketBusyKey === key) setBusy(button, true);
      actions.append(button);
      if (failure) actions.append(analysisButton({ name:entry.name ?? entry.displayName, version:entry.version, source:entry, problems:[{name:'市场来源',status:'read-failed'}] }));
      card.append(actions);
      list.append(card);
    }
    if (!visible.length) {
      list.append(emptyState(marketEntries.length ? 'i-search' : 'i-extensions',
        marketEntries.length ? '没有匹配的市场条目' : '市场暂时是空的',
        marketEntries.length ? '换个关键词，或切回“全部”。' : '点“刷新市场”从 MCP Registry 和 GitHub 读取。'));
    }
    syncMarketControls();
  }
  function recordSteps(record) {
    const diagnosisFailed = record.state === 'diagnosis-failed';
    const steps = [
      ['识别', KIND_LABELS[record.kind] ?? text(record.kind || '未知类型'), 'done'],
      ['诊断', diagnosisFailed ? '未通过' : record.state === 'held-high-risk' ? '高风险' : '通过', diagnosisFailed || record.state === 'held-high-risk' ? 'bad' : 'done'],
      ['试装', diagnosisFailed ? '未进行' : evidenceSummaryText(record.evidence), diagnosisFailed ? 'skip' : record.evidence && (record.evidence.failed || record.evidence.mismatch) ? 'warn' : 'done'],
      ['安装', record.state === 'installed' ? '已安装' : record.installBlockReason ? '被阻止' : ['probed-ok', 'probed-diff'].includes(record.state) ? '待安装' : '不可安装', record.state === 'installed' ? 'done' : record.installBlockReason || !['probed-ok', 'probed-diff'].includes(record.state) ? 'skip' : 'todo'],
    ];
    const list = el('ol', 'ext-steps');
    for (const [label, value, tone] of steps) {
      const item = el('li', `ext-step ${tone}`);
      item.append(el('span', 'ext-step-label', label), el('span', 'ext-step-value', value));
      list.append(item);
    }
    return list;
  }
  function drawPluginRecords() {
    const list = $('ext-plugin-records');
    list.replaceChildren();
    $('ext-records-block').hidden = !pluginRecords.length;
    for (const record of pluginRecords) {
      const card = el('article', 'ext-card');
      const [label, tone] = recordVerdict(record);
      card.append(cardHead(text(record.name || record.id), KIND_LABELS[record.kind] ?? '插件', record.version ? text(record.version) : '', { label, tone }));
      card.append(recordSteps(record));
      if (record.installBlockReason) card.append(el('p', 'ext-next error', text(record.installBlockReason)));
      else if (record.state === 'installed') card.append(el('p', 'ext-next', '已安装到当前连接，默认停用。在上方“已安装”里打开开关。'));
      const actions = el('div', 'ext-card-actions');
      if (!record.installBlockReason && (record.state === 'probed-ok' || record.state === 'probed-diff')) {
        const install = control('安装到当前连接', async () => {
          setBusy(install, true);
          const result = await run('pluginInstall', { id: record.id }, '已安装到当前连接（默认停用）。打开开关后下次启动引擎生效。');
          setBusy(install, false);
          if (result == null) return;
          await refreshRecords();
        }, { primary: true, disabled: !canManage() });
        actions.append(install);
      }
      const openReport = control('查看报告', async () => {
        const requestedProfile = profileId;
        try {
          const report = await invoke('pluginReport', { reportId: record.reportId });
          if (profileId === requestedProfile) drawPluginReport(report, record);
        } catch (error) {
          if (profileId === requestedProfile) setError(error);
        }
      }, { disabled: !online });
      openReport.dataset.readReport = 'true';
      actions.append(openReport);
      actions.append(control('移除记录', async () => {
        const result = await run('pluginRemove', { id: record.id });
        if (result == null) return;
        await refreshRecords();
      }, { disabled: !canManage(), tone: 'ghost ext-push' }));
      card.append(actions);
      list.append(card);
    }
    syncMarketControls();
  }

  function drawPluginReport(report, context = {}) {
    if (!report) return;
    const container = $('ext-plugin-report');
    const card = el('article', 'ext-card ext-report');
    const heading = el('div', 'ext-card-heading');
    heading.append(el('h3', '', context.name ? `试装报告 · ${context.name}` : '诊断与试装报告'));
    const close = el('button', 'icon-button small', '');
    close.type = 'button'; close.setAttribute('aria-label', '关闭报告'); close.title = '关闭报告';
    close.append(icon('i-close')); close.addEventListener('click', () => container.replaceChildren());
    heading.append(close);
    card.append(heading);

    const diagnosis = report.diagnosis ?? {};
    const verdict = el('div', 'ext-chips');
    if (diagnosis.verdict === 'pass') verdict.append(badge('入场诊断 · 通过', 'success'));
    else if (diagnosis.verdict === 'fail') verdict.append(badge('入场诊断 · 未通过', 'error'));
    else verdict.append(badge('入场诊断 · 结论未知'));
    if (diagnosis.highRisk) verdict.append(badge('高风险', 'error'));
    if (report.residueCheck === 'clean') verdict.append(badge('试装后无残留', 'success'));
    else if (report.residueCheck === 'dirty') verdict.append(badge('试装后有残留', 'error'));
    card.append(verdict);

    const findings = el('ul', 'ext-findings');
    for (const finding of asList(diagnosis.findings)) {
      const parts = [];
      if (finding.code) parts.push(`[${text(finding.code)}]`);
      if (finding.message) parts.push(text(finding.message));
      if (finding.path) parts.push(`（${text(finding.path)}）`);
      findings.append(el('li', finding.severity === 'fail' ? 'ext-finding-fail' : '', parts.join(' ')));
    }
    if (findings.childNodes.length) card.append(findings);

    const capabilities = reportCapabilityView(report);
    const available = [], problems = [];
    for (const item of capabilities ?? []) {
      const verifiedTools = asList(item.toolEvidence).filter(tool => tool.status === 'called');
      const remainingTools = asList(item.toolEvidence).filter(tool => tool.status !== 'called');
      if (isAdapted(item) || verifiedTools.length) available.push({ ...item, toolEvidence: verifiedTools });
      if (!isAdapted(item) || remainingTools.length) problems.push({ ...item, toolEvidence: remainingTools });
    }
    if (!capabilities?.length) problems.push({ name:'插件能力', status:capabilities ? 'unknown' : 'legacy' });
    for (const [title, entries, outstanding] of [['已适配', available, false], ['需要处理', problems, true]]) {
      const section = el('section','ext-capability-group');
      section.append(el('h4', 'ext-subheading', title));
      if (!entries.length) {
        section.append(note(outstanding ? '本次报告未发现待处理项。仍以逐项证据为准。' : '本次未取得本机加载、工具列举或调用证据。'));
        card.append(section);
        continue;
      }
      const rows = el('ul', 'ext-capabilities');
      for (const item of entries) {
        const [label, tone] = CAPABILITY_STATUS_LABELS[item.status] ?? [text(item.status), ''];
        const row = el('li', 'ext-capability');
        const head = el('div', 'ext-capability-head');
        head.append(el('strong', '', text(item.name)), el('span', 'ext-kind', `${CAPABILITY_TYPE_LABELS[item.type] ?? text(item.type)}${item.transport ? ` · ${item.transport === 'http' ? '远程 HTTP' : '本机程序'}` : ''}`), badge(label, tone));
        row.append(head);
        const reason = item.type === 'unsupported' && item.status === 'unsupported' ? analysisReason(item) : '';
        if (item.detail || outstanding) row.append(el('p', 'ext-capability-detail',
          [item.detail, reason].filter(Boolean).join(' ') || analysisReason(item)));
        if(Array.isArray(item.toolEvidence)&&item.toolEvidence.length){
          const tools=el('ul','ext-tool-evidence');
          for(const tool of item.toolEvidence){const toolRow=el('li','ext-tool-evidence-row');const [label,tone]=tool.status==='listed'?['已列举 · 未调用','info']:CAPABILITY_STATUS_LABELS[tool.status]??['未核对',''];toolRow.append(el('strong','',text(tool.name)),badge(label,tone));if(tool.detail)toolRow.append(el('p','ext-capability-detail',text(tool.detail)));tools.append(toolRow);}
          row.append(tools);
        }
        if (outstanding && item.type === 'mcp-server' && item.status === 'needs-config') {
          const installed = servers().find(server => server.name === item.name && server.transport === item.transport);
          if (installed || item.transport === 'http') {
            const open = control(installed ? '打开服务配置' : '手动配置 HTTP 服务',
              () => { if (canManage()) openEditor(installed ?? {name:item.name,transport:'http'}); }, { disabled:!canManage(),tone:'ghost' });
            open.dataset.reportConfig = 'true';
            row.append(open);
          }
        }
        rows.append(row);
      }
      section.append(rows);
      if (outstanding) {
        const promptEvidence = items => items.flatMap(item => item.toolEvidence?.length
          ? item.toolEvidence.map(tool => ({ name:tool.name, service:item.name, status:tool.status, type:'tool' })) : [item]);
        section.append(analysisButton({ ...context, source:context.source ?? report.analysisSource,
          problems:promptEvidence(problems), available:promptEvidence(available) }));
      }
      card.append(section);
    }

    const diffLabels = { 'declared-only': '声明有实际无', 'observed-only': '实际有声明无', 'identity-mismatch': '身份不一致' };
    const diffs = el('ul', 'ext-diffs');
    for (const diff of asList(report.diffs)) {
      const prefix = diffLabels[diff.verdict];
      if (!prefix) continue;
      const capability = typeof diff.capability === 'object' && diff.capability ? diff.capability.name ?? diff.capability.id ?? '' : diff.capability;
      const parts = [`【${prefix}】`, text(diff.type), text(capability), diff.detail ? `— ${text(diff.detail)}` : ''].filter(Boolean);
      diffs.append(el('li', 'ext-diff-bad', parts.join(' ')));
    }
    if (diffs.childNodes.length) card.append(el('h4', 'ext-subheading', '声明与实际不一致'), diffs);

    const endpointNames = { desktop: '桌面', phone: '手机', server: '服务端' };
    const endpointVerdicts = { available: '可接入', partial: '部分可接入', unsupported: '不支持' };
    const evidenceLabels = { probe: '按逐项加载/列举证据', mixed: '部分组件已核对', 'capability-table': '能力表推算，此端未验证', diagnosis: '诊断未通过' };
    const endpoints = el('div', 'ext-chips');
    for (const [key, endpointName] of Object.entries(endpointNames)) {
      const mark = report.endpointMarks?.[key];
      if (!mark) { endpoints.append(badge(`${endpointName} · 未评估`)); continue; }
      const status = report.evidenceVersion!==2 && mark.verdict==='available'?'待重新核对':endpointVerdicts[mark.verdict] ?? text(mark.verdict || '未知');
      // 旧报告把包级 probed 当作实测，界面不再沿用这个结论。
      const evidence = report.evidenceVersion!==2 ? '旧报告未重评' : evidenceLabels[mark.evidence] ?? text(mark.evidence || '未知依据');
      const tone = mark.verdict === 'available' && mark.evidence === 'probe' && report.evidenceVersion===2 ? 'success' : mark.verdict === 'unsupported' ? 'error' : mark.verdict === 'partial' ? 'warning' : '';
      endpoints.append(badge(`${endpointName} · ${status}（${evidence}）`, tone));
    }
    card.append(el('h4', 'ext-subheading', '各端结论'), endpoints);
    const desktopMissing = asList(report.endpointMarks?.desktop?.missing);
    if (desktopMissing.length) card.append(note(`桌面端还差：${desktopMissing.join('；')}`));

    const columns = el('div', 'ext-report-columns');
    for (const [title, entries] of [['清单声明', report.declared], ['试装实际注册', report.observed]]) {
      const column = el('div', 'ext-report-column');
      column.append(el('h4', '', title));
      const list = el('ul');
      for (const capability of asList(entries)) list.append(el('li', '', `${text(capability.type)} · ${text(capability.name)}`));
      if (!list.childNodes.length) list.append(el('li', '', '无'));
      column.append(list);
      columns.append(column);
    }
    card.append(details('声明与实际注册对照', columns));
    container.replaceChildren(card);
  }

  function syncMarketControls() {
    const disabled = !canManage();
    $('ext-market-refresh').disabled = marketLoading || !online;
    for (const button of $('ext-market-list').querySelectorAll('button')) {
      if (button.getAttribute('aria-busy') === 'true') continue;
      button.disabled = button.dataset.analysis === 'true' ? !onAnalyze : disabled || Boolean(marketBusyKey);
    }
    for (const button of $('ext-plugin-records').querySelectorAll('button')) {
      if (button.getAttribute('aria-busy') === 'true') continue;
      button.disabled = button.dataset.readReport ? !online : disabled;
    }
  }

  function syncControls() {
    const manage = canManage();
    const drafts = listAnalysisDrafts?.() ?? [];
    const signature = JSON.stringify(drafts);
    if (signature !== analysisListSignature) {
      analysisListSignature = signature;
      $('ext-analysis-resume').hidden = !drafts.length;
      $('ext-analysis-resume').replaceChildren(...drafts.map(draft => control(
        drafts.length > 1 && draft.name ? `继续插件分析草稿 · ${draft.name}` : '继续插件分析草稿',
        () => onAnalyze?.({ id:draft.id }))));
    }
    for (const button of $('ext-plugin-report').querySelectorAll('[data-report-config]')) button.disabled = !manage;
    for (const id of ['ext-open-import', 'ext-add-mcp', 'ext-preview', 'ext-save-mcp', 'ext-choose-source']) $(id).disabled = !manage || (id === 'ext-choose-source' && !chooseSource);
    for (const input of element.querySelectorAll('#ext-preview-form input, #ext-mcp-form input, #ext-mcp-form textarea, #ext-mcp-form .custom-select-trigger, #ext-mcp-form .custom-select-option, #ext-mcp-form .switch')) input.disabled = !manage;
    $('ext-close-import').disabled = pending; $('ext-close-mcp').disabled = pending;
    $('ext-refresh').disabled = !online || globalBusy || pending || state?.phase !== 'ready' || Boolean(state?.activeTurn);
    $('ext-refresh').title = state?.phase !== 'ready' ? '引擎启动后才能核对' : state?.activeTurn ? '任务进行中，结束后可核对' : '让引擎重新上报已加载的技能与 MCP 服务';
    $('ext-refresh-reason').hidden = !state?.activeTurn;
    const editedServer = servers().find(item => item.id === editorId);
    $('ext-mcp-token').disabled = !manage || !editedServer || editedServer.auth !== 'bearer' || signature() !== mcpBaseline;
    $('ext-save-token').disabled = $('ext-mcp-token').disabled || !$('ext-mcp-token').value;
    $('ext-clear-token').disabled = $('ext-mcp-token').disabled || !editedServer?.tokenPresent;
    $('ext-token-state').textContent = editedServer?.tokenPresent ? '本次令牌已在内存中。输入新值可替换；现有值不会显示。' : '尚未设置本次令牌。切换连接或退出应用后需重新输入。';
    $('ext-mcp-dirty').textContent = editorDirty() ? '有未保存的修改' : '';
    if ($('ext-confirm-import')) $('ext-confirm-import').disabled = !manage || previewSource !== $('ext-source').value.trim() || !asList(preview?.skills).length;
    for (const button of $('ext-preview-result').querySelectorAll('[data-action=probe]')) if (button.getAttribute('aria-busy') !== 'true') button.disabled = !manage || previewSource !== $('ext-source').value.trim();
    if (pending && $('ext-preview').dataset.busy === 'true') $('ext-preview').setAttribute('aria-busy', 'true');
    else { $('ext-preview').removeAttribute('aria-busy'); delete $('ext-preview').dataset.busy; }
    syncMarketControls();
    drawLists();
  }
  // 筛选与搜索同时作用于已安装和市场。
  for (const button of element.querySelectorAll('[data-filter]')) {
    button.addEventListener('click', () => {
      filter = button.dataset.filter;
      for (const other of element.querySelectorAll('[data-filter]')) other.setAttribute('aria-pressed', String(other === button));
      drawLists(); drawMarket();
    });
  }
  $('ext-search').addEventListener('input', () => {
    query = $('ext-search').value.trim().toLowerCase();
    drawLists(); drawMarket();
  });
  $('ext-open-import').addEventListener('click', () => {
    $('ext-import-editor').hidden = false; sourceBaseline = '';
    const draft = formDrafts?.get(formKey(importIdentity()));
    if (draft?.source && !$('ext-source').value) $('ext-source').value = draft.source;
    $('ext-source').focus();
  });
  $('ext-close-import').addEventListener('click', () => { if (closeImport()) $('ext-open-import').focus(); });
  $('ext-source-help').hidden = Boolean(chooseSource);
  if (chooseSource) {
    $('ext-choose-source').hidden = false;
    $('ext-choose-source').addEventListener('click', async () => {
      try { const selected = await chooseSource(); if (selected) { $('ext-source').value = selected; preview = null; previewFailure = null; drawPreview(); syncControls(); captureImportDraft(); } }
      catch (error) { setError(error); }
    });
  } else {
    $('ext-choose-source').hidden = true;
  }
  $('ext-source').addEventListener('input', () => { preview = null; previewFailure = null; drawPreview(); syncControls(); captureImportDraft(); });
  $('ext-preview-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!canManage()) return;
    preview = null; previewFailure = null; drawPreview(); const sourcePath = $('ext-source').value.trim();
    $('ext-preview').dataset.busy = 'true';
    const requestedProfile = profileId;
    const { result, error } = await attempt('extensionPreview', { sourcePath }, null, { quiet:true });
    if (profileId !== requestedProfile || $('ext-source').value.trim() !== sourcePath) return;
    if (result) { preview = result.preview ?? result; previewSource = sourcePath; }
    else if (error) previewFailure = /入口|清单|SKILL\.md/.test(error.message) ? 'unknown' : 'read-failed';
    drawPreview(); syncControls();
  });
  $('ext-add-mcp').addEventListener('click', () => openEditor());
  $('ext-goto-market').addEventListener('click', () => {
    $('ext-market-title').scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    $('ext-market-refresh').focus({ preventScroll: true });
  });
  $('ext-close-mcp').addEventListener('click', () => { if (closeEditor()) $('ext-add-mcp').focus(); });
  $('ext-mcp-form').addEventListener('input', event => {
    if (event.target === $('ext-mcp-command') || event.target === $('ext-mcp-url')) event.target.setCustomValidity('');
    syncControls(); captureMcpDraft();
  });
  $('ext-mcp-transport').addEventListener('change', () => { $('ext-mcp-command').setCustomValidity(''); $('ext-mcp-url').setCustomValidity(''); });
  for (const id of ['ext-mcp-transport', 'ext-mcp-auth']) $(id).addEventListener('change', () => { $('ext-mcp-token').value = ''; syncTransport(); syncControls(); captureMcpDraft(); });
  $('ext-mcp-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!canManage()) return;
    const http = $('ext-mcp-transport').value === 'http';
    const field = $(http ? 'ext-mcp-url' : 'ext-mcp-command'), value = field.value.trim();
    let validation = '';
    if (http) {
      try {
        const url = new URL(value);
        const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
        if (url.username || url.password) validation = '地址中请勿填写用户名或密码；令牌请在保存后单独输入。';
        else if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) validation = '请输入 HTTPS 地址；仅本机回环地址可使用 HTTP。';
      } catch {
        validation = '请输入完整的 MCP 服务地址，例如 https://example.com/mcp。';
      }
    } else if (!value || /[\r\n\0]/.test(value) || !(/^\//.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value))) {
      validation = '请输入程序的绝对路径；启动参数请填在参数栏。';
    }
    field.setCustomValidity(validation);
    if (validation) { field.reportValidity(); field.focus(); return; }
    field.value = value;
    if (!$('ext-mcp-form').reportValidity()) return;
    const server = { ...(editorId ? { id: editorId } : {}), name: $('ext-mcp-name').value.trim(), transport: http ? 'http' : 'stdio', command: http ? '' : $('ext-mcp-command').value.trim(), args: http || !$('ext-mcp-args').value ? [] : $('ext-mcp-args').value.split(/\r?\n/), url: http ? $('ext-mcp-url').value.trim() : '', auth: http ? $('ext-mcp-auth').value : 'none', enabled: $('ext-mcp-enabled').checked };
    const previousIds = new Set(servers().map(item => item.id));
    const draftIdentity = mcpIdentity();
    setBusy($('ext-save-mcp'), true);
    const result = await run('mcpSave', { server, revision: state.mcp.revision }, '服务配置已保存。下次启动引擎时连接已启用的服务。');
    setBusy($('ext-save-mcp'), false); syncControls();
    if (result) {
      clearDraft(draftIdentity);
      const saved = servers().find(item => editorId ? item.id === editorId : !previousIds.has(item.id));
      closeEditor(true);
      clearTimeout(highlightTimer);
      highlightedServerId = saved?.id ?? null;
      renderedLists = ''; drawLists();
      const card = [...$('ext-installed-list').children].find(item => item.dataset.mcpId === highlightedServerId);
      if (card) {
        card.tabIndex = -1; card.focus({ preventScroll: true }); card.scrollIntoView?.({ block: 'nearest' });
      }
      highlightTimer = setTimeout(() => {
        highlightedServerId = null;
        for (const item of $('ext-installed-list').children) item.classList.remove('ext-card-highlight');
      }, 4000);
    }
  });
  $('ext-mcp-token').addEventListener('input', syncControls);
  $('ext-save-token').addEventListener('click', async () => {
    if ($('ext-save-token').disabled) return;
    const token = $('ext-mcp-token').value; $('ext-mcp-token').value = '';
    await run('mcpSetToken', { id: editorId, token }, '服务令牌已保存在本次应用内存中。');
  });
  $('ext-clear-token').addEventListener('click', async () => {
    if ($('ext-clear-token').disabled) return;
    $('ext-mcp-token').value = ''; await run('mcpSetToken', { id: editorId, token: '' }, '已清除本次服务令牌。');
  });
  $('ext-refresh').addEventListener('click', async () => {
    const button = $('ext-refresh');
    setBusy(button, true);
    await run('extensionsRefresh', {}, '已按引擎上报更新每一项的状态。');
    setBusy(button, false); syncControls();
  });
  $('ext-market-refresh').addEventListener('click', () => { void refreshMarket(); void refreshRecords(); });
  drawMarket();
  return {
    get pending() { return pending; }, hasUnsavedChanges,
    confirmProfileChange() { return !hasUnsavedChanges() || window.confirm('切换连接会清除未保存的技能来源、MCP 服务配置与令牌输入。继续吗？'); },
    update(next, options = {}) {
      const changedProfile = profileId !== next.profileId;
      if (profileId !== undefined && profileId !== next.profileId) { clearTimeout(highlightTimer); highlightedServerId = null; closeImport(true); closeEditor(true); clearError(); $('extensions-feedback').textContent = ''; }
      state = next; profileId = next.profileId; online = options.online ?? online; globalBusy = options.busy ?? globalBusy;
      if (changedProfile) {
        ++recordsRequest;
        pluginRecords = [];
        marketFailures.clear();
        drawPluginRecords();
        $('ext-plugin-report').replaceChildren();
        if (profileId) void refreshRecords();
      }
      const connected = Boolean(state.profileId);
      $('ext-no-connection').hidden = connected;
      $('ext-workspace').hidden = !connected;
      $('extensions-scope').hidden = !connected;
      $('ext-scope-title').textContent = connected ? state.settings?.model ?? '当前连接' : '未保存';
      const blocked = !connected ? '' : !online ? '界面与引擎的连接中断了，恢复后再管理。' : state.phase !== 'disconnected' ? '引擎正在运行。安装、启停和修改前请先断开引擎，避免任务进行中更换能力。' : '';
      $('ext-engine-title').textContent = !online ? '连接中断' : '引擎运行中，暂时不能修改';
      $('ext-scope-note').textContent = blocked;
      $('ext-engine-notice').hidden = !blocked;
      $('ext-scope-action').disabled = !onConfigure;
      syncControls();
    },
  };
}
