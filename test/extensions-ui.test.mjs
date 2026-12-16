import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { parseHTML } from 'linkedom';
import { mountExtensions, pluginAnalysisPrompt } from '../ui/extensions.mjs';

test('analysis text uses public identity and bounded evidence instead of raw report contents', () => {
  const draft = pluginAnalysisPrompt({
    name:'mixed-package', version:'1.2.3',
    source:{kind:'github', locator:'https://github.com/owner/repo?access_token=sensitive-value#secret'},
    problems:[{type:'tool',service:'example',name:'reject',status:'failed',detail:'C:\\Users\\secret\\log.txt'},
      {type:'unsupported',name:'hooks',status:'unsupported',instruction:'RAW_PLUGIN_INSTRUCTIONS'}],
    available:[{type:'skill',name:'read-summary',status:'verified'}],
  });
  assert.match(draft,/https:\/\/github\.com\/owner\/repo\n/);
  assert.match(draft,/指定调用失败/);
  assert.match(draft,/依赖原宿主/);
  assert.match(draft,/实际想完成的任务/);
  assert.doesNotMatch(draft,/sensitive-value|access_token|Users|secret|RAW_PLUGIN_INSTRUCTIONS/);
});

async function flush() {
  await setImmediate();
  await setImmediate();
}

function click(element) {
  assert.ok(element, '点击目标应存在');
  element.dispatchEvent(new window.Event('click', {
    bubbles: true,
    cancelable: true,
  }));
}

function findButton(container, text) {
  assert.ok(container, '按钮所在容器应存在');
  const button = [...container.querySelectorAll('button')]
    .find((candidate) => candidate.textContent.trim() === text);
  assert.ok(button, `应存在「${text}」按钮`);
  return button;
}

function createState(packages = []) {
  return {
    profileId: 'p-test',
    phase: 'disconnected',
    settings: { model: '测试连接' },
    extensions: { revision: 0, packages },
    mcp: { revision: 0, servers: [] },
    extensionsObserved: {
      skills: [],
      mcp: [],
      checkedAt: null,
      error: null,
    },
  };
}

function setup(t, handlers = {}, packages = []) {
  const { document, window } = parseHTML(
    '<!doctype html><html><head></head><body><main id="root"></main></body></html>',
  );

  const globals = {
    document,
    window,
    Node: window.Node,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
  };

  const previousDescriptors = new Map();
  for (const [key, value] of Object.entries(globals)) {
    previousDescriptors.set(
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    );
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }

  t.after(() => {
    for (const [key, descriptor] of previousDescriptors) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete globalThis[key];
      }
    }
  });

  const calls = [];
  const methods = {
    pluginCatalog: () => ({ records: [] }),
    ...handlers,
  };

  const invoke = async (method, params) => {
    calls.push({ method, params });
    if (!Object.hasOwn(methods, method)) {
      throw new Error(`未预期的宿主调用：${method}`);
    }
    return methods[method](params);
  };

  const element = document.querySelector('#root');
  const mounted = mountExtensions({
    element,
    invoke,
    chooseSource: null,
    onState: () => {},
    onConfigure: () => {},
    toast: () => {},
  });

  mounted.update(createState(packages), {});

  return { element, mounted, calls, document, window };
}

test('路标与市场分区存在', { concurrency: false }, async (t) => {
  const { element } = setup(t);
  await flush();

  for (const text of [
    '从零开始',
    '插件市场',
    '挑选',
    '把关',
    '安装与启用',
  ]) {
    assert.ok(element.textContent.includes(text), `页面应包含「${text}」`);
  }

  for (const selector of [
    '#ext-market-refresh',
    '#ext-market-list',
    '#ext-plugin-records',
    '#ext-plugin-report',
  ]) {
    assert.ok(element.querySelector(selector), `页面应包含 ${selector}`);
  }
});

test('记录与报告展示探测差异及三端标记', { concurrency: false }, async (t) => {
  const reportId = 'pr-0123456789abcdef';
  const { element, calls } = setup(t, {
    pluginCatalog: () => ({
      records: [{
        name: 'diff-pkg',
        state: 'probed-diff',
        reportId,
      }],
    }),
    pluginReport: () => ({
      id: reportId,
      diagnosis: {
        verdict: 'pass',
        highRisk: false,
        findings: [],
      },
      probed: true,
      declared: [{ type: 'skill', name: 'skill-b' }],
      observed: [],
      diffs: [{
        verdict: 'declared-only',
        type: 'skill',
        capability: 'skill-b',
      }],
      endpointMarks: {
        desktop: {
          verdict: 'partial',
          evidence: 'probe',
          missing: ['skill-b'],
        },
        phone: {
          verdict: 'unsupported',
          evidence: 'capability-table',
          missing: [],
        },
        server: {
          verdict: 'available',
          evidence: 'capability-table',
          missing: [],
        },
      },
      residueCheck: 'clean',
    }),
  });

  await flush();

  const records = element.querySelector('#ext-plugin-records');
  assert.ok(records);
  assert.ok(records.textContent.includes('diff-pkg'));
  // 记录结论改为用户语言（原“已探测 · 有差异”）。
  assert.ok(records.textContent.includes('试装有差异'));

  click(findButton(records, '查看报告'));
  await flush();

  const reportCall = calls.find(({ method }) => method === 'pluginReport');
  assert.ok(reportCall, '应调用 pluginReport');
  assert.deepEqual(reportCall.params, { reportId });

  const report = element.querySelector('#ext-plugin-report');
  assert.ok(report);
  assert.ok(report.textContent.includes('声明有实际无'));
  assert.ok(report.textContent.includes('桌面'));

  const badDiff = [...report.querySelectorAll('.ext-diff-bad')]
    .find((row) => row.textContent.includes('声明有实际无'));
  assert.ok(badDiff, '声明有实际无的差异行应带 ext-diff-bad 类');
});

test('市场刷新加载来源并提供诊断试装按钮', { concurrency: false }, async (t) => {
  const { element, calls } = setup(t, {
    pluginSources: () => ({
      entries: [{
        sourceId: 'registry:x',
        kind: 'mcp-registry',
        displayName: '示例服务',
        description: 'd',
        version: '1.0.0',
        license: 'MIT',
      }],
      errors: [],
    }),
  });

  await flush();
  click(element.querySelector('#ext-market-refresh'));
  await flush();

  assert.ok(calls.some(({ method }) => method === 'pluginSources'));

  const list = element.querySelector('#ext-market-list');
  assert.ok(list);
  assert.ok(list.textContent.includes('示例服务'));
  findButton(list, '诊断并试装');
});

test('预览将未接入能力前移并支持查看技能正文', { concurrency: false }, async (t) => {
  const sourcePath = '/tmp/demo-plugin';
  const skillPath = 'skills/skill-a/SKILL.md';
  const { element, calls, window } = setup(t, {
    extensionPreview: () => ({
      name: 'demo',
      kind: 'plugin',
      description: '演示包',
      version: '1.0.0',
      license: 'MIT',
      digest: 'a'.repeat(64),
      skills: [{
        name: 'skill-a',
        description: '技能A',
        path: skillPath,
      }],
      mcpDeclarations: [],
      unsupported: ['hooks'],
    }),
    extensionSkillBody: () => ({
      path: skillPath,
      body: 'BODY_TEXT_MARKER',
    }),
  });

  await flush();
  click(element.querySelector('#ext-open-import'));
  await flush();

  const source = element.querySelector('#ext-source');
  assert.ok(source);
  source.value = sourcePath;
  source.dispatchEvent(new window.Event('input', { bubbles: true }));

  const form = element.querySelector('#ext-preview-form');
  assert.ok(form);
  form.dispatchEvent(new window.Event('submit', {
    bubbles: true,
    cancelable: true,
  }));
  await flush();

  const previewCall = calls.find(({ method }) => method === 'extensionPreview');
  assert.ok(previewCall, '应调用 extensionPreview');
  assert.deepEqual(previewCall.params, { sourcePath });

  const preview = element.querySelector('#ext-preview-result');
  assert.ok(preview);

  const unsupported = preview.querySelector('.ext-unsupported');
  assert.ok(unsupported, '预览应直接展示未接入能力');
  assert.equal(unsupported.closest('details'), null);

  const confirm = findButton(preview, '确认导入 · 默认停用');
  // linkedom 的 window.Node 未提供 DOCUMENT_POSITION_FOLLOWING 常量，用其数值 4。
  assert.ok(
    unsupported.compareDocumentPosition(confirm) & 4,
    '未接入能力应位于确认导入按钮之前',
  );

  click(findButton(preview, '查看正文'));
  await flush();

  const bodyCall = calls.find(({ method }) => method === 'extensionSkillBody');
  assert.ok(bodyCall, '应调用 extensionSkillBody');
  assert.deepEqual(bodyCall.params, { sourcePath, skillPath });
  assert.ok(
    element.querySelector('#ext-preview-result').textContent
      .includes('BODY_TEXT_MARKER'),
  );
});

test('包卡片直接展示未接入能力并按包 ID 加载技能正文', { concurrency: false }, async (t) => {
  const skillPath = 'skills/skill-a/SKILL.md';
  const pkg = {
    id: 'sp-1',
    name: 'pkg-one',
    version: '1.0.0',
    description: 'd',
    enabled: false,
    digest: 'b'.repeat(64),
    sourcePath: '/tmp/pkg-one',
    license: 'MIT',
    skills: [{
      name: 'skill-a',
      description: '技能A',
      path: skillPath,
    }],
    mcpDeclarations: [],
    unsupported: ['hooks'],
  };

  const { element, calls } = setup(t, {
    extensionSkillBody: () => ({
      path: skillPath,
      body: 'BODY_TEXT_MARKER',
    }),
  }, [pkg]);

  await flush();

  const bodyButton = [...element.querySelectorAll('details button')]
    .find((button) => button.textContent.trim() === '查看正文');
  assert.ok(bodyButton, '包详情内应有查看正文按钮');

  const details = bodyButton.closest('details');
  let card = details.parentElement;
  while (
    card
    && card !== element
    && !card.textContent.includes('pkg-one')
  ) {
    card = card.parentElement;
  }

  assert.ok(card && card !== element, '应找到 pkg-one 的包卡片');
  assert.equal(card.querySelector('details .ext-unsupported'), null);
  assert.ok(card.querySelector('.ext-unsupported'));

  details.setAttribute('open', '');
  click(bodyButton);
  await flush();

  const bodyCall = calls.find(({ method }) => method === 'extensionSkillBody');
  assert.ok(bodyCall, '应调用 extensionSkillBody');
  assert.deepEqual(bodyCall.params, {
    id: 'sp-1',
    skillPath,
  });
});
// —— W1-B：按任务组织的第一屏、诚实状态与长操作反馈 ——

function reportWith(overrides = {}) {
  return {
    evidenceVersion:2,
    id: 'pr-00000000000000aa',
    diagnosis: { verdict: 'pass', highRisk: false, findings: [] },
    probed: true,
    declared: [{ type: 'mcp-server', name: 'remote' }],
    observed: [],
    diffs: [],
    mcpDetails: [{ server: 'remote', transport: 'http', probed: false, error: '远程 HTTP 服务本批不做试装探测。' }],
    endpointMarks: {
      desktop: { verdict: 'partial', evidence: 'capability-table', missing: ['remote：未实测'] },
      phone: { verdict: 'partial', evidence: 'capability-table', missing: [] },
      server: { verdict: 'available', evidence: 'capability-table', missing: [] },
    },
    residueCheck: 'clean',
    ...overrides,
  };
}

async function openReport(t, report, record = {}) {
  const { element } = setup(t, {
    pluginCatalog: () => ({ records: [{ id: 'sp-000000000000000000000001', name: 'http-only', kind: 'mcp', state: 'probed-ok', reportId: report.id, evidenceVersion:2, ...record }] }),
    pluginReport: () => report,
  });
  await flush();
  click(findButton(element.querySelector('#ext-plugin-records'), '查看报告'));
  await flush();
  return element;
}

test('HTTP-only 报告逐项显示“仅声明 · 未实测”，不出现“全部实测”', { concurrency: false }, async (t) => {
  const element = await openReport(t, reportWith({
    capabilities: [{ type: 'mcp-server', name: 'remote', transport: 'http', status: 'declared', detail: '远程服务不做隔离试装。' }],
  }), { evidence: { verified: 0, mismatch: 0, declared: 1, 'needs-config': 0, unsupported: 0, failed: 0 } });

  const records = element.querySelector('#ext-plugin-records');
  assert.ok(records.textContent.includes('仅声明 · 未实测'));
  assert.equal(records.textContent.includes('已实测'), false);

  const report = element.querySelector('#ext-plugin-report');
  assert.ok(report.textContent.includes('仅声明 · 未实测'));
  assert.ok(report.textContent.includes('桌面 · 部分可接入（能力表推算，此端未验证）'));
  assert.equal(report.textContent.includes('全部实测'), false);
  assert.ok(report.textContent.includes('remote：未实测'));
});

test('混合包报告：每项能力各自标注，不支持的类别写明原因', { concurrency: false }, async (t) => {
  const element = await openReport(t, reportWith({
    capabilities: [
      { type: 'skill', name: 'mixed-skill', status: 'verified', detail: '隔离环境中已加载并读到技能。' },
      { type: 'mcp-server', name: 'secure', transport: 'http', status: 'needs-config', detail: '远程服务需要提供 EXAMPLE_API_TOKEN。' },
      { type: 'unsupported', name: 'hooks', status: 'unsupported', detail: '钩子会在事件发生时自动运行命令，本产品未接入，不会运行。' },
      { type: 'mcp-server', name: 'ghost', transport: 'stdio', status: 'failed', detail: 'MCP 服务在发现完成前退出' },
    ],
  }));
  const rows = [...element.querySelectorAll('#ext-plugin-report .ext-capability')];
  const statusOf = (name) => rows.find((row) => row.textContent.includes(name))?.querySelector('.badge')?.textContent;
  assert.equal(statusOf('mixed-skill'), '已加载核验');
  assert.equal(statusOf('secure'), '缺配置或凭据');
  assert.equal(statusOf('hooks'), '不支持');
  assert.equal(statusOf('ghost'), '失败');
  assert.ok(rows.find((row) => row.textContent.includes('hooks')).textContent.includes('未接入'));
});

test('逐工具成功、失败和仅列举在同一服务中分别显示', {concurrency:false}, async t=>{
  const element=await openReport(t,reportWith({capabilities:[{type:'mcp-server',name:'controlled',transport:'stdio',status:'listed',detail:'列举不等于调用。',toolEvidence:[{name:'echo',status:'called',detail:'指定参数调用成功。'},{name:'reject',status:'failed',detail:'工具返回 isError=true。'},{name:'untouched',status:'listed',detail:'尚未执行 tools/call。'}]}]}));
  const rows=[...element.querySelectorAll('.ext-tool-evidence-row')];
  assert.equal(rows.length,3);assert.match(rows[0].textContent,/echo.*指定工具调用通过/);assert.match(rows[1].textContent,/reject.*失败/);assert.match(rows[2].textContent,/untouched.*已列举/);
  assert.equal(element.querySelector('#ext-plugin-report').textContent.includes('全部实测'),false);
});

test('旧报告即使带 verified 数组，也不能让 HTTP 或另一服务套用列举证据', {concurrency:false},async t=>{
  const element=await openReport(t,reportWith({evidenceVersion:1,capabilities:[{type:'mcp-server',name:'remote',transport:'http',status:'verified'},{type:'mcp-server',name:'other',transport:'stdio',status:'verified'}],mcpDetails:[{server:'local',transport:'stdio',probed:true,networkEnforced:true,tools:['echo'],error:null}],endpointMarks:{desktop:{verdict:'available',evidence:'probe',missing:[]}}}));
  const report=element.querySelector('#ext-plugin-report');assert.equal(report.querySelectorAll('.ext-capability').length,2);
  for(const row of report.querySelectorAll('.ext-capability'))assert.equal(row.querySelector('.badge').textContent,'仅声明 · 未实测');
  assert.match(report.textContent,/待重新核对/);assert.equal(report.textContent.includes('指定工具调用通过'),false);
});

test('npm 元数据预览解释边界且不提供空能力导入', {concurrency:false},async t=>{
  const {element,window}=setup(t,{extensionPreview:()=>({name:'metadata',skills:[],mcpDeclarations:[],unsupported:['npm-metadata'],digest:'a'.repeat(64),recognition:{format:'npm-metadata',metadataOnly:true,displayName:'controlled-npm'}})});
  await flush();click(element.querySelector('#ext-open-import'));await flush();
  element.querySelector('#ext-source').value='/tmp/controlled/package.json';
  element.querySelector('#ext-preview-form').dispatchEvent(new window.Event('submit',{bubbles:true,cancelable:true}));await flush();
  const preview=element.querySelector('#ext-preview-result');assert.match(preview.textContent,/controlled-npm/);assert.match(preview.textContent,/不会执行 package.json/);assert.equal(findButton(preview,'确认导入 · 默认停用').disabled,true);
});

test('旧报告没有逐项证据时不沿用“实测”结论，并提示重新试装', { concurrency: false }, async (t) => {
  const element = await openReport(t, reportWith({
    evidenceVersion:1,
    endpointMarks: {
      desktop: { verdict: 'available', evidence: 'probe', missing: [] },
      phone: { verdict: 'partial', evidence: 'capability-table', missing: [] },
      server: { verdict: 'available', evidence: 'capability-table', missing: [] },
    },
  }));
  const report = element.querySelector('#ext-plugin-report');
  assert.ok(report.textContent.includes('桌面 · 待重新核对（旧报告未重评）'));
  assert.ok(report.textContent.includes('请重新试装'));
  assert.equal(report.textContent.includes('全部实测'), false);
});

test('第一屏先给已安装和市场，教程收在默认折叠的帮助里', { concurrency: false }, async (t) => {
  const { element } = setup(t);
  await flush();
  const installed = element.querySelector('#ext-installed-title');
  const market = element.querySelector('#ext-market-title');
  const help = element.querySelector('details.ext-help');
  assert.ok(installed && market && help);
  assert.equal(help.hasAttribute('open'), false);
  assert.ok(help.textContent.includes('从零开始'));
  const order = [...element.querySelectorAll('*')];
  assert.ok(order.indexOf(installed) < order.indexOf(market), '已安装应在市场之前');
  assert.ok(order.indexOf(market) < order.indexOf(help), '帮助应在市场之后');
  assert.equal(element.querySelector('.ext-guide'), null, '不再有常显的大块教程');
  assert.ok(element.querySelector('#ext-search'));
  assert.ok(element.querySelector('#ext-market-refresh').classList.contains('button'), '刷新市场使用统一按钮样式');
  // 空的已安装列表：一句话 + 一个主操作。
  const empty = element.querySelector('#ext-installed-list .empty-state');
  assert.ok(empty);
  assert.equal(empty.querySelectorAll('.button.primary').length, 1);
});

test('没有连接时只显示空状态和一个主操作', { concurrency: false }, async (t) => {
  const { element, mounted } = setup(t);
  mounted.update({ ...createState(), profileId: null }, {});
  await flush();
  const empty = element.querySelector('#ext-no-connection');
  assert.equal(empty.hidden, false);
  assert.equal(element.querySelector('#ext-workspace').hidden, true);
  assert.equal(empty.querySelectorAll('.button.primary').length, 1);
});

test('已安装项按启用与引擎核对结果给出真实状态与下一步', { concurrency: false }, async (t) => {
  const pkg = { id: 'sp-a', name: 'pkg-a', enabled: true, skills: [{ name: 'skill-a', path: 'SKILL.md' }], unsupported: [] };
  const { element, mounted } = setup(t, {}, [pkg]);
  await flush();
  const card = () => element.querySelector('[data-extension-id="sp-a"]');
  assert.equal(card().querySelector('.badge').textContent, '已启用 · 待核对');
  assert.ok(element.querySelector('#ext-restart-notice').hidden === false, '启用后提示下次启动引擎生效');

  const state = createState([pkg]);
  state.phase = 'ready';
  state.extensionsObserved = { skills: [{ name: 'skill-a', enabled: true }], mcp: [], checkedAt: new Date().toISOString(), error: null };
  mounted.update(state, {});
  await flush();
  assert.equal(card().querySelector('.badge').textContent, '引擎已加载');
  assert.equal(element.querySelector('#ext-restart-notice').hidden, true);

  state.extensionsObserved = { skills: [], mcp: [], checkedAt: new Date().toISOString(), error: null };
  mounted.update({ ...state }, {});
  await flush();
  assert.equal(card().querySelector('.badge').textContent, '引擎未发现');

  const switchButton = card().querySelector('button.switch[role=switch]');
  assert.ok(switchButton, '启用用开关表示');
  assert.equal(switchButton.getAttribute('aria-checked'), 'true');
});

test('需要令牌但未提供的远程 MCP 服务标为“缺令牌”', { concurrency: false }, async (t) => {
  const { element, mounted } = setup(t);
  const state = createState();
  state.mcp = { revision: 0, servers: [{ id: 'm1', name: 'remote', transport: 'http', url: 'https://example.invalid/mcp', auth: 'bearer', enabled: true, tokenPresent: false }] };
  mounted.update(state, {});
  await flush();
  const card = element.querySelector('[data-mcp-id="m1"]');
  assert.equal(card.querySelector('.badge').textContent, '缺令牌');
  findButton(card, '填写本次令牌');
});

test('内置精选不联网即可显示；试装失败就地说明并可重试，进行中防重复', { concurrency: false }, async (t) => {
  let attempts = 0;
  let release;
  const { element, calls } = setup(t, {
    pluginCatalog: () => ({ records: [], sources: [{ sourceId: 'npm-x', kind: 'npm', displayName: '内置服务', locator: 'x', ref: '1.0.0', trust: 'official' }] }),
    pluginProbeRemote: () => {
      attempts += 1;
      return new Promise((_, reject) => { release = () => reject(new Error('来源断网')); });
    },
  });
  await flush();
  assert.equal(calls.some(({ method }) => method === 'pluginSources'), false, '首屏不联网');
  const list = element.querySelector('#ext-market-list');
  assert.ok(list.textContent.includes('内置服务'));

  const button = findButton(list, '诊断并试装');
  click(button);
  await flush();
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(element.querySelector('#ext-market-status').hidden, false);
  click(button);
  await flush();
  assert.equal(attempts, 1, '进行中再次点击不会重复发起');

  release();
  await flush();
  await flush();
  assert.ok(list.textContent.includes('试装失败：来源断网'));
  findButton(list, '重试');
  assert.equal(element.querySelector('#ext-market-status').hidden, true);
});

test('类型筛选与搜索同时作用于已安装列表', { concurrency: false }, async (t) => {
  const pkg = { id: 'sp-a', name: 'alpha-skill', enabled: false, skills: [{ name: 'alpha' }], unsupported: [] };
  const { element, mounted, window } = setup(t, {}, [pkg]);
  const state = createState([pkg]);
  state.mcp = { revision: 0, servers: [{ id: 'm1', name: 'beta-mcp', transport: 'stdio', command: 'C:/x.exe', enabled: false }] };
  mounted.update(state, {});
  await flush();
  const list = element.querySelector('#ext-installed-list');
  assert.ok(list.textContent.includes('alpha-skill') && list.textContent.includes('beta-mcp'));
  click(element.querySelector('[data-filter="mcp"]'));
  assert.equal(list.textContent.includes('alpha-skill'), false);
  assert.ok(list.textContent.includes('beta-mcp'));
  click(element.querySelector('[data-filter="all"]'));
  const search = element.querySelector('#ext-search');
  search.value = 'alpha';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.ok(list.textContent.includes('alpha-skill'));
  assert.equal(list.textContent.includes('beta-mcp'), false);
});
