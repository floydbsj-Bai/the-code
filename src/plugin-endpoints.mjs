export const ENDPOINTS = Object.freeze(['desktop', 'phone', 'server']);

const VERDICT_PRIORITY = Object.freeze({
  available: 0,
  partial: 1,
  unsupported: 2,
});

function tableEntry(verdict, missing = []) {
  return Object.freeze({
    verdict,
    missing: Object.freeze([...missing]),
  });
}

function endpointEntries(desktop, phone, server) {
  return Object.freeze({ desktop, phone, server });
}

export const CAPABILITY_TABLE = Object.freeze({
  skill: endpointEntries(
    tableEntry('available'),
    tableEntry('partial', ['手机端可同步技能内容，但本地执行未接入']),
    tableEntry('available'),
  ),
  'mcp-stdio': endpointEntries(
    tableEntry('available'),
    tableEntry('unsupported', ['手机端不能运行本机程序型 MCP 服务']),
    tableEntry('available'),
  ),
  'mcp-http': endpointEntries(
    tableEntry('available'),
    tableEntry('partial', ['手机端远程 MCP 尚未实测']),
    tableEntry('available'),
  ),
  tool: endpointEntries(
    tableEntry('unsupported', ['工具类插件本批未接入']),
    tableEntry('unsupported', ['工具类插件本批未接入']),
    tableEntry('unsupported', ['工具类插件本批未接入']),
  ),
  ui: endpointEntries(
    tableEntry('unsupported', ['界面件本批未接入']),
    tableEntry('unsupported', ['界面件本批未接入']),
    tableEntry('unsupported', ['界面件本批未接入']),
  ),
});

function mergeVerdicts(current, incoming) {
  // 合并顺序：不支持 > 部分可用 > 可用。
  return VERDICT_PRIORITY[incoming] > VERDICT_PRIORITY[current]
    ? incoming
    : current;
}

function createUniformMarks(verdict, evidence, missing) {
  return Object.fromEntries(
    ENDPOINTS.map((endpoint) => [
      endpoint,
      {
        verdict,
        evidence,
        missing: [...missing],
      },
    ]),
  );
}

function declaredNames(skills, mcpServers) {
  return [...new Set(
    [...skills, ...mcpServers]
      .map((capability) => capability?.name)
      .filter((name) => typeof name === 'string' && name.length > 0),
  )];
}

function capabilityCategories(manifest, skills, mcpServers) {
  const categories = new Set();

  if (skills.length > 0) {
    categories.add('skill');
  }

  for (const server of mcpServers) {
    if (server?.transport === 'stdio') {
      categories.add('mcp-stdio');
    } else if (server?.transport === 'http') {
      categories.add('mcp-http');
    }
  }

  if (skills.length === 0 && mcpServers.length === 0) {
    if (manifest?.kind === 'tool' || manifest?.kind === 'ui') {
      categories.add(manifest.kind);
    }
  }

  return categories;
}

// —— 逐项能力证据 ——
// 每一项声明的能力单独给出状态，绝不用包级 probed 布尔值推导“全部实测”。
//   verified      已实测可用：试装里真的加载/启动并注册成功
//   mismatch      实测有差异：启动成功，但与声明不一致（缺工具、身份不符）
//   declared      仅声明未实测：本次没有、也不能做试装（如远程 HTTP 服务）
//   needs-config  缺配置或凭据：需要环境变量、认证头或令牌才能实际使用
//   unsupported   不支持：本产品尚未接入的类别（hooks、commands 等）
//   failed        失败：诊断未通过、解析或启动失败、技能未能物化
export const CAPABILITY_STATUSES = Object.freeze([
  'verified', 'listed', 'called', 'metadata', 'mismatch', 'declared', 'needs-config', 'unsupported', 'failed',
]);

const UNSUPPORTED_REASONS = Object.freeze({
  hooks: '钩子会在事件发生时自动运行命令，本产品未接入，不会运行。',
  commands: '斜杠命令本产品未接入，不会出现在输入框里。',
  agents: '子代理定义本产品未接入。',
  outputStyles: '输出风格本产品未接入。',
  lspServers: '语言服务（LSP）本产品未接入。',
  apps: '应用连接器本产品未接入。',
  mcpServers: 'plugin.json 里内联的 MCP 声明暂不读取；请把服务写在包根的 .mcp.json。',
  'npm-metadata': '只读到了 npm 包元数据；未发现技能或 MCP 协议声明，不会安装或执行包入口。',
  'registry-package': '已发现 Registry 包声明，但该安装渠道尚未适配，不会下载或执行。',
});

function serverDiffs(diffs, name) {
  return diffs.filter((item) => item?.capability === name
    || (typeof item?.capability === 'string' && item.capability.startsWith(`${name}/`)));
}

function skillEvidence(skill, { probed, diffs }) {
  const entry = { type: 'skill', name: skill.name };
  if (!probed) {
    return { ...entry, status: 'declared', detail: '本次未试装加载。' };
  }
  const found = diffs.find((item) => item?.type === 'skill' && item.capability === skill.name);
  if (found?.verdict === 'match') {
    return { ...entry, status: 'verified', stage: 'loaded', detail: '隔离环境中已加载并读到此技能；不代表模型已采用或完成任务。' };
  }
  return {
    ...entry,
    status: 'failed',
    detail: found?.detail || '隔离环境中没有读到这个技能。',
  };
}

function serverEvidence(server, { probed, diffs, mcpDetails }) {
  const transport = server.transport === 'http' ? 'http' : 'stdio';
  const entry = { type: 'mcp-server', name: server.name, transport };
  if (Array.isArray(server.unsupportedParameters) && server.unsupportedParameters.length) {
    return { ...entry, status: 'unsupported', stage: 'discovered', detail: `已发现服务声明，但尚未适配：${server.unsupportedParameters.join('、')}。不会按兼容服务启动。` };
  }
  const credentials = [
    ...(Array.isArray(server.credentialKeys) ? server.credentialKeys : []),
    ...(Array.isArray(server.envKeys) ? server.envKeys : []),
  ];
  const needs = credentials.length
    ? `需要提供 ${[...new Set(credentials)].join('、')}。`
    : '';

  if (transport === 'stdio' && !server.command && !server.install) {
    return { ...entry, status: 'needs-config', stage: 'discovered', detail: '已发现本地 MCP 声明，但缺少启动命令或安装入口；未启动。' };
  }

  if (transport === 'http') {
    if (needs) {
      return { ...entry, status: 'needs-config', detail: `远程服务${needs}本版本只支持在 MCP 服务里补充 Bearer 令牌。` };
    }
    return {
      ...entry,
      status: 'declared',
      detail: '远程服务不做隔离试装。安装后启用并重启引擎，再到“引擎实际加载”核对。',
    };
  }
  if(needs)return {...entry,status:'needs-config',stage:'discovered',detail:`本地服务${needs}当前不会代填环境变量或参数占位符，未将其视为可调用。`};

  const matches = mcpDetails.filter((item) => item?.server === server.name && item.transport === transport);
  const detail = matches.length === 1 ? matches[0] : null;
  if (!detail) {
    return { ...entry, status: 'declared', detail: '本次未试装启动。' };
  }
  if (detail.probed !== true || detail.error) {
    // 本机缺少禁网隔离环境时没法试装，这是环境限制而不是插件本身失败。
    if (/禁网|网络隔离/.test(String(detail.error ?? '')) && detail.networkEnforced !== true) {
      return {
        ...entry,
        status: 'declared',
        detail: '这台电脑没有可用的禁网隔离环境（需要 WSL），本地服务未能试装，也不能安装。',
      };
    }
    if (needs) {
      return { ...entry, status: 'needs-config', detail: `试装未能启动：${needs}` };
    }
    return { ...entry, status: 'failed', detail: detail.error || '试装未能启动该服务。' };
  }
  if (needs) {
    return {
      ...entry,
      status: 'needs-config',
      detail: `试装能启动，但实际调用${needs}本版本不接受自定义环境变量。`,
    };
  }
  const problems = serverDiffs(diffs, server.name)
    .filter((item) => item.verdict === 'declared-only' || item.verdict === 'identity-mismatch');
  const names = Array.isArray(detail.tools) ? detail.tools.map(tool => typeof tool === 'string' ? tool : tool?.name).filter(name => typeof name === 'string' && name) : [];
  const toolEvidence = [...new Set([...names,...(server.declaredTools??[])])].map(name => {
    if(!names.includes(name))return {name,status:'mismatch',detail:'清单声明了此工具，但实际 tools/list 未列出，未执行调用。'};
    const calls = (Array.isArray(detail.toolCalls) ? detail.toolCalls : []).filter(call => call?.server === server.name && call.name === name && call.method === 'tools/call' && call.protocol === 'mcp-jsonrpc');
    const success = calls.find(call => call.ok === true && call.isError !== true && /^[a-f0-9]{64}$/.test(call.resultDigest ?? ''));
    const failure = calls.find(call => call.ok === false);
    return { name, status: success ? 'called' : failure ? 'failed' : 'listed', detail: success ? '此工具已用报告中的指定参数成功调用；不代表其他工具或其他输入通过。' : failure ? `此工具调用失败：${failure.error || '服务返回错误'}` : 'tools/list 已列举此工具；尚未执行 tools/call。' };
  });
  const successful = toolEvidence.filter(tool => tool.status === 'called').length;
  const allCalled = toolEvidence.length > 0 && successful === toolEvidence.length;
  return { ...entry, status: problems.length?'mismatch':allCalled ? 'called' : 'listed', stage: allCalled ? 'called' : 'listed', networkEnforced: detail.networkEnforced === true, toolEvidence,
    detail: `${problems.map(item=>item.detail||`${item.capability} 声明有、实际没有`).join('；')}${problems.length?'。':''}已完成 tools/list，列出 ${names.length} 个工具；其中 ${successful} 个已完成指定参数的成功调用。${allCalled ? '仅证明本次输入。' : '列举不等于调用，其他工具仍未验证。'}${detail.networkEnforced === true ? '' : '本次未禁网，不满足隔离安装条件。'}` };
}

export function capabilityEvidence(manifest, options = {}) {
  const {
    diffs = [],
    mcpDetails = [],
    diagnosisFailed = false,
    probed = false,
  } = options;
  const declared = manifest?.declaredCapabilities;
  const skills = Array.isArray(declared?.skills) ? declared.skills : [];
  const servers = Array.isArray(declared?.mcpServers) ? declared.mcpServers : [];
  const unsupported = Array.isArray(declared?.unsupported) ? declared.unsupported : [];
  const context = {
    probed: probed && !diagnosisFailed,
    diffs: Array.isArray(diffs) ? diffs : [],
    mcpDetails: Array.isArray(mcpDetails) ? mcpDetails : [],
  };

  const result = [];
  for (const skill of skills) {
    result.push(diagnosisFailed
      ? { type: 'skill', name: skill.name, status: 'declared', stage: 'blocked', detail: '包的入场诊断未通过，本技能未试装；不能据此判断技能执行失败。' }
      : skillEvidence(skill, context));
  }
  for (const server of servers) {
    const item = serverEvidence(server, context);
    result.push(diagnosisFailed && !['needs-config','unsupported'].includes(item.status)
      ? { ...item, status: 'declared', stage: 'blocked', detail: '包的入场诊断未通过，本服务未启动；不能据此判断服务调用失败。' }
      : item);
  }
  for (const category of unsupported) {
    result.push({
      type: 'unsupported',
      name: category,
      status: 'unsupported',
      detail: UNSUPPORTED_REASONS[category] ?? '这类能力本产品未接入。',
    });
  }
  if (!skills.length && !servers.length && manifest?.recognition?.metadataOnly) result.push({ type:'package-metadata', name:manifest.name, status:'metadata', stage:'discovered', detail:'已识别包名、版本等元数据；没有足够的技能或 MCP 声明，未执行任何入口。' });
  return result;
}

export function summarizeEvidence(capabilities) {
  const summary = Object.fromEntries(CAPABILITY_STATUSES.map((status) => [status, 0]));
  for (const item of Array.isArray(capabilities) ? capabilities : []) {
    if (Object.hasOwn(summary, item?.status)) summary[item.status] += 1;
    for(const tool of Array.isArray(item?.toolEvidence)?item.toolEvidence:[]){const key={called:'calledTools',failed:'failedTools',listed:'listedTools'}[tool.status];if(key)summary[key]=(summary[key]??0)+1;}
  }
  return summary;
}

export function endpointMarks(manifest, options = {}) {
  const {
    diffs = [],
    diagnosisFailed = false,
    probed = false,
    capabilities,
  } = options;

  const declared = manifest?.declaredCapabilities;
  const skills = Array.isArray(declared?.skills) ? declared.skills : [];
  const mcpServers = Array.isArray(declared?.mcpServers)
    ? declared.mcpServers
    : [];

  if (diagnosisFailed) {
    return createUniformMarks(
      'unsupported',
      'diagnosis',
      [...new Set([
        ...declaredNames(skills, mcpServers),
        '入场诊断未通过',
      ])],
    );
  }

  const categories = capabilityCategories(manifest, skills, mcpServers);

  // 空声明规则优先：即使 kind 为 tool 或 ui，也不能据此声称存在可用能力。
  if (
    (skills.length === 0 && mcpServers.length === 0)
    || categories.size === 0
  ) {
    return createUniformMarks(
      'unsupported',
      'capability-table',
      ['未声明任何可用能力'],
    );
  }

  const marks = {};
  // 桌面端是否“实测”只看逐项证据：所有可用能力都实测通过才算 probe；
  // 只有部分实测为 mixed；一项都没实测仍然是按能力表推算。
  const evidence = Array.isArray(capabilities)
    ? capabilities
    : capabilityEvidence(manifest, { ...options, probed });
  const usable = evidence.filter((item) => item.type !== 'unsupported');
  const verifiedCount = usable.filter((item) => ['verified','listed','called'].includes(item.status)).length;
  const desktopEvidence = !probed || verifiedCount === 0
    ? 'capability-table'
    : verifiedCount === usable.length ? 'probe' : 'mixed';

  for (const endpoint of ENDPOINTS) {
    let verdict = 'available';
    const missing = new Set();

    for (const category of categories) {
      const entry = CAPABILITY_TABLE[category][endpoint];
      verdict = mergeVerdicts(verdict, entry.verdict);

      for (const message of entry.missing) {
        missing.add(message);
      }
    }

    marks[endpoint] = {
      verdict,
      evidence: endpoint === 'desktop' ? desktopEvidence : 'capability-table',
      missing: [...missing],
    };
  }

  // 桌面端：未实测、缺凭据、失败或有差异的能力逐项写进 missing，并把结论降为部分可用。
  {
    const missing = new Set(marks.desktop.missing);
    for (const item of usable) {
      if (item.status === 'verified' || item.status === 'called') continue;
      const label = {
        declared: '未实测',
        'needs-config': '缺配置或凭据',
        failed: '试装失败',
        mismatch: '与声明不一致',
        listed: '已列举工具，尚未逐工具调用验证',
        metadata: '只有元数据，尚未发现可执行能力',
        unsupported: '当前未适配',
      }[item.status] ?? item.status;
      missing.add(`${item.name}：${label}`);
      for(const tool of Array.isArray(item.toolEvidence)?item.toolEvidence:[])if(tool.status==='failed')missing.add(`${item.name}/${tool.name}：具体工具调用失败`);
      marks.desktop.verdict = mergeVerdicts(marks.desktop.verdict, 'partial');
    }
    for (const item of evidence.filter(item => item.type === 'unsupported')) { missing.add(`${item.name}：当前未接入`); marks.desktop.verdict = mergeVerdicts(marks.desktop.verdict, 'partial'); }
    marks.desktop.missing = [...missing];
  }

  if (probed && Array.isArray(diffs)) {
    const missing = new Set(marks.desktop.missing);

    for (const diff of diffs) {
      if (
        diff?.verdict !== 'declared-only'
        && diff?.verdict !== 'identity-mismatch'
      ) {
        continue;
      }

      marks.desktop.verdict = mergeVerdicts(
        marks.desktop.verdict,
        'partial',
      );

      if (
        typeof diff.capability === 'string'
        && diff.capability.length > 0
      ) {
        missing.add(diff.capability);
      }
    }

    marks.desktop.missing = [...missing];
  }

  return marks;
}

// Re-evaluate stored reports from their own per-component observations. Never
// rewrite the sealed file, trust a package-level probed flag or borrow another
// component's tool list/call. Legacy capability arrays are display hints only.
export function normalizedPluginReport(manifest, report) {
  const options = { probed:report?.probed === true, diagnosisFailed:report?.diagnosis?.verdict === 'fail', diffs:report?.diffs, mcpDetails:report?.mcpDetails };
  const capabilities = capabilityEvidence(manifest, options);
  return { ...report, evidenceVersion:2, evidenceReevaluated:true, capabilities, endpointMarks:endpointMarks(manifest,{...options,capabilities}) };
}
