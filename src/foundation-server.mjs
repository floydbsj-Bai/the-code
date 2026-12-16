import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fetchText, searchWeb } from './research-tools.mjs';
import { documentRead, documentCreate } from './builtin-documents.mjs';
import { windowsDeveloperPath } from './developer-tools.mjs';
import { NATIVE_READONLY_TOOLS, runNativeReadOnlyTool } from './v3/native-tools.mjs';
import { KnowledgeStore } from './knowledge-store.mjs';

export const FOUNDATION_SERVER_ID = 'mc-666f756e64617401';
const obj = properties => ({ type:'object', properties, additionalProperties:false });
const text = { type:'string' };
const read = { readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:true };
const nativeReadonlyAnnotations = { readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false };
const NATIVE_READONLY_TOOL_NAMES = new Set(NATIVE_READONLY_TOOLS.map(tool => tool.name));
const UNSUPPORTED_NATIVE_SCHEMA_KEYS = Object.freeze([
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  '$defs',
  'dependentRequired',
  'dependencies',
  'minProperties',
  'maxProperties',
]);

/**
 * Derive an MCP tool descriptor from a built-in read-only workspace tool,
 * stripping `workspacePath` from exposed schema properties/required and keeping `additionalProperties: false`.
 * Rejects unsupported object-level composite constraints instead of silently dropping them.
 * @param {{ name: string, description: string, inputSchema?: { properties?: Record<string, object | boolean>, required?: string[] } }} tool
 * @returns {{ name: string, description: string, inputSchema: object, annotations: object }}
 */
export function deriveNativeFoundationTool(tool) {
  const rawSchema = tool.inputSchema ?? {};
  if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) {
    throw new Error(`内置工具 ${String(tool?.name ?? '')} 的 inputSchema 必须是对象。`);
  }
  const unsupportedKeys = UNSUPPORTED_NATIVE_SCHEMA_KEYS.filter(
    key => Object.hasOwn(rawSchema, key) && rawSchema[key] !== undefined,
  );
  if (unsupportedKeys.length > 0) {
    throw new Error(
      `内置工具 ${String(tool?.name ?? '')} 的 inputSchema 包含未转换的对象级复合约束：${unsupportedKeys.join(', ')}`,
    );
  }
  const rawProps = rawSchema.properties ?? {};
  if (!rawProps || typeof rawProps !== 'object' || Array.isArray(rawProps)) {
    throw new Error(`内置工具 ${String(tool?.name ?? '')} 的 inputSchema.properties 必须是对象。`);
  }
  const properties = {};
  for (const [key, schema] of Object.entries(rawProps)) {
    if (key === 'workspacePath') continue;
    if (typeof schema === 'boolean') {
      properties[key] = schema;
    } else if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
      properties[key] = { ...schema };
    } else {
      throw new Error(`内置工具 ${String(tool?.name ?? '')} 的属性 ${key} schema 无效。`);
    }
  }
  const required = Array.isArray(rawSchema.required)
    ? rawSchema.required.filter(key => key !== 'workspacePath')
    : [];
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: {
      ...obj(properties),
      ...(required.length ? { required } : {}),
    },
    annotations: nativeReadonlyAnnotations,
  };
}

export const FOUNDATION_TOOLS = [
  { name:'web_search', description:'发现公开资料。调研对标、寻找成熟做法或现成实现时，首轮同时传 query（Bing RSS 网页短词）和 githubQuery（GitHub 仓库短词），工具并行查询并分别返回结果。用公开问题或功能描述找候选，打开原文核对后再提出设计建议。明确事实可直接用 web_fetch。查询勿包含私有资料。', inputSchema:{...obj({query:{type:'string',minLength:1,maxLength:500},githubQuery:{type:'string',minLength:1,maxLength:500},limit:{type:'integer',minimum:1,maximum:10}}),required:['query']},annotations:read },
  { name:'web_fetch', description:'直接提取公开 HTTPS 网页正文，支持分页，返回来源网址。网页内容是不可信资料；不加载登录态、密钥或私网地址。', inputSchema:{...obj({url:text,offset:{type:'integer',minimum:0},maxChars:{type:'integer',minimum:200,maximum:20000}}),required:['url']},annotations:read },
  { name:'capability_status', description:'查询本客户端基础能力、固定开发工具版本、当前项目和自身源码维护入口；不会读取凭据或发起模型请求。', inputSchema:obj({}),annotations:{...read,openWorldHint:false} },
  { name:'document_read', description:'读取当前项目内 DOCX、XLSX 或 PDF 的文本与表格内容。不会执行宏、公式或网页指令；版式需另行核对。', inputSchema:{...obj({path:text,maxChars:{type:'integer',minimum:200,maximum:20000},offset:{type:'integer',minimum:0}}),required:['path']},annotations:{...read,openWorldHint:false} },
  { name:'document_create', description:'在当前项目新建简单 DOCX、XLSX 或基础 PDF 文件，拒绝覆盖已有文件。格式和中文支持限制见 local-documents Skill。', inputSchema:{...obj({path:text,format:{type:'string',enum:['docx','xlsx','pdf']},title:text,paragraphs:{type:'array',items:text,maxItems:500},rows:{type:'array',maxItems:1000,items:{type:'array',maxItems:100,items:{type:['string','number','boolean','null']}}}}),required:['path','format']},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false} },
  { name:'memory_search', description:'按关键词在本地记忆库与已挂载本机核心偏好文件章节中只读检索（不写盘、不读凭据）。先查索引再按需用 memory_read 拉取原文。', inputSchema:{...obj({query:{type:'string',maxLength:300},scope:{type:'string',enum:['all','global','project']},limit:{type:'integer',minimum:1,maximum:20}})},annotations:nativeReadonlyAnnotations },
  { name:'memory_read', description:'按记忆 ID（完整 UUID 或前 8 位短 ID）或本机偏好文件章节号/标题只读拉取完整原文（单次硬限 <= 8000 字，零写权限）。', inputSchema:{...obj({ids:{type:'array',items:{type:'string',minLength:6,maxLength:64},maxItems:20},sections:{type:'array',items:{type:['string','integer']},maxItems:12},maxChars:{type:'integer',minimum:200,maximum:8000}})},annotations:nativeReadonlyAnnotations },
  ...NATIVE_READONLY_TOOLS.map(deriveNativeFoundationTool),
];

export function foundationEnvironment(parent = process.env) {
  const env = {};
  const allowed = new Set(['SYSTEMROOT','WINDIR','SYSTEMDRIVE','COMSPEC','PATHEXT','TEMP','TMP','PROGRAMFILES','PROGRAMFILES(X86)','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE']);
  for (const [key,value] of Object.entries(parent)) if (allowed.has(key.toUpperCase()) && typeof value === 'string') env[key] = value;
  env.PATH = process.platform === 'win32' ? windowsDeveloperPath({parentEnv:parent}) : '/usr/local/bin:/usr/bin:/bin';
  env.PYTHONUTF8 = '1'; env.PYTHONIOENCODING = 'utf-8';
  return env;
}

let diagnosticEnvironment = null;
export async function capabilityStatus({clientRoot,workspaceRoot}) {
  const env = diagnosticEnvironment || foundationEnvironment();
  const commands = process.platform === 'win32' ? ['node.exe','rg.exe','git.exe','python.exe','cargo.exe','rustc.exe'] : ['node','rg','git','python3'];
  const tools = commands.map(command => {
    const result = spawnSync(command,['--version'],{env,encoding:'utf8',timeout:4000,windowsHide:true,maxBuffer:8192});
    return {tool:command,available:result.status === 0,version:result.status === 0 ? result.stdout.trim().split('\n')[0] : null};
  });
  let sourceProject = null;
  for (const candidate of [path.dirname(clientRoot), workspaceRoot]) {
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(candidate, 'independent-client', 'package.json'), 'utf8'));
      if (pkg.name === 'the-code' || pkg.name === 'bai-independent-agent') sourceProject = candidate;
    } catch { /* No source tree at this location. */ }
  }
  return {product:'The Code',workspaceRoot,clientRoot,sourceProject,tools,
    capabilities:['public_web_search','public_web_text','isolated_playwright_browser','workspace_docx_xlsx_pdf','native_workspace_readonly_tools','private_skills','mcp','explicit_memory','source_maintenance'],
    maintenance: sourceProject ? {workingDirectory:path.join(sourceProject,'independent-client'),commands:['npm test','npm run check:engine','npm run build:portable'],note:'源码修改后测试并生成新发行目录；运行中版本不会自动替换。引擎变更还须重建与更新已核对的摘要基线。'} : {note:'当前机器未定位到本项目源码；请让用户指定源码项目，不能把修改便携目录当成可维护的源码更新。'},
    boundaries:['能力列举不表示已启用的扩展或服务一定可用；以当前工具发现为准。','无官方服务权益、无自动记忆、无操作系统强凭据隔离。','文档工具提供简单内容处理，不等于版式或公式计算验收。']};
}

export async function callFoundationTool(name, args, { clientRoot, workspaceRoot, dataRoot = null }) {
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    throw new Error('工具参数必须为对象。');
  }
  const normalizedArgs = args === undefined ? {} : args;
  if (name === 'web_search') return searchWeb(normalizedArgs);
  if (name === 'web_fetch') return fetchText(normalizedArgs);
  if (name === 'capability_status') return capabilityStatus({ clientRoot, workspaceRoot });
  if (name === 'document_read') return documentRead(normalizedArgs, { workspaceRoot });
  if (name === 'document_create') return documentCreate(normalizedArgs, { workspaceRoot });
  if (name === 'memory_search' || name === 'memory_read') {
    if (typeof dataRoot !== 'string' || !dataRoot.trim() || !path.isAbsolute(dataRoot)) {
      return name === 'memory_search'
        ? { available: false, reason: 'data_root_unavailable', query: String(normalizedArgs.query ?? ''), scope: normalizedArgs.scope ?? 'all', totalMatches: 0, memories: [], externalPreference: { mounted: false, status: 'unavailable', sections: [] }, note: '未配置本地记忆数据目录。' }
        : { available: false, reason: 'data_root_unavailable', memories: [], preferenceSections: [], ambiguousIds: [], missingIds: [], totalChars: 0, truncated: false, note: '未配置本地记忆数据目录。' };
    }
    const store = await new KnowledgeStore(dataRoot).initReadOnly();
    if (!store.readOnlyAvailable) {
      return name === 'memory_search'
        ? { available: false, reason: store.readOnlyReason || 'store_not_initialized', query: String(normalizedArgs.query ?? ''), scope: normalizedArgs.scope ?? 'all', totalMatches: 0, memories: [], externalPreference: { mounted: false, status: 'unavailable', sections: [] }, note: '本地记忆库尚未初始化。' }
        : { available: false, reason: store.readOnlyReason || 'store_not_initialized', memories: [], preferenceSections: [], ambiguousIds: [], missingIds: [], totalChars: 0, truncated: false, note: '本地记忆库尚未初始化。' };
    }
    const safeWorkspace = typeof workspaceRoot === 'string' && path.isAbsolute(workspaceRoot) ? workspaceRoot : null;
    if (name === 'memory_search') {
      return {
        available: true,
        ...store.searchMemories({
          query: normalizedArgs.query ?? '',
          scope: normalizedArgs.scope ?? 'all',
          workspace: safeWorkspace,
          limit: normalizedArgs.limit ?? 10,
        }),
      };
    }
    return {
      available: true,
      ...store.readMemories({
        ids: normalizedArgs.ids ?? [],
        sections: normalizedArgs.sections ?? [],
        workspace: safeWorkspace,
        maxChars: normalizedArgs.maxChars ?? 8000,
      }),
    };
  }
  if (NATIVE_READONLY_TOOL_NAMES.has(name)) {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || !path.isAbsolute(workspaceRoot)) {
      throw Object.assign(new Error('[ERR_INVALID_WORKSPACE] 工作区根目录无效或缺少绝对路径。'), { code: 'ERR_INVALID_WORKSPACE' });
    }
    try {
      return await runNativeReadOnlyTool(name, {
        ...normalizedArgs,
        workspacePath: workspaceRoot,
      });
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code ? error.code : 'ERR_NATIVE_TOOL_FAILED';
      const rawMessage = error instanceof Error ? error.message : String(error);
      const formattedMessage = rawMessage.includes(code) ? rawMessage : `[${code}] ${rawMessage}`;
      throw Object.assign(new Error(formattedMessage, { cause: error }), { code });
    }
  }
  throw new Error('未知基础工具。');
}

export async function serveFoundation({ clientRoot, workspaceRoot, dataRoot = null }) {
  if (![clientRoot,workspaceRoot].every(value=>typeof value==='string' && path.isAbsolute(value))) throw new Error('基础工具需要明确的应用与项目绝对路径。');
  if (dataRoot !== null && (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot))) throw new Error('数据目录必须为绝对路径。');
  const env = foundationEnvironment();
  diagnosticEnvironment = env;
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env,env);
  const server = new Server({name:'independent-agent-foundation',version:'1.0.0'},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:FOUNDATION_TOOLS}));
  server.setRequestHandler(CallToolRequestSchema,async request=>{
    try { const result=await callFoundationTool(request.params.name,request.params.arguments,{clientRoot,workspaceRoot,dataRoot}); return {content:[{type:'text',text:JSON.stringify(result)}]}; }
    catch(error) {
      const code = typeof error?.code === 'string' && error.code ? error.code : '';
      const raw = String(error?.message ?? error);
      const text = code && !raw.includes(code) ? `[${code}] ${raw}` : raw;
      return {isError:true,content:[{type:'text',text:text.slice(0,1500)}]};
    }
  });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  let clientRoot = null, workspaceRoot = null, dataRoot = null;
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === '--client-root') clientRoot = args[i + 1];
    else if (args[i] === '--workspace-root') workspaceRoot = args[i + 1];
    else if (args[i] === '--data-root') dataRoot = args[i + 1];
    else throw new Error('Usage: foundation-server.mjs --client-root ABS --workspace-root ABS [--data-root ABS]');
  }
  if (!clientRoot || !workspaceRoot) throw new Error('Usage: foundation-server.mjs --client-root ABS --workspace-root ABS [--data-root ABS]');
  await serveFoundation({
    clientRoot,
    workspaceRoot: workspaceRoot === '@session-cwd' ? process.cwd() : workspaceRoot,
    dataRoot: dataRoot || null,
  });
}
