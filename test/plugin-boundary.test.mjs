import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {probeMcpStdio,inspectLocalPackage,runPluginPipeline,prepareRemotePipeline} from '../src/plugin-probe.mjs';
import {capabilityEvidence,normalizedPluginReport} from '../src/plugin-endpoints.mjs';
import {pluginInstallBlockReason} from '../src/plugin-store.mjs';
import {SkillPackages} from '../src/skill-packages.mjs';

const fixture=fileURLToPath(new URL('./fixtures/plugin-call-boundary.mjs',import.meta.url));
async function temporary(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'tc-plugin-boundary-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));return root;}
async function packageAt(root,files){const source=path.join(root,'source');await fs.mkdir(source);for(const [name,value] of Object.entries(files)){const target=path.join(source,name);await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,typeof value==='string'?value:JSON.stringify(value));}return source;}
const manifest=(servers,skills=[])=>({kind:'mixed',name:'controlled-mixed',declaredCapabilities:{skills,mcpServers:servers,unsupported:[]}});
const server=(name,extra={})=>({name,transport:'stdio',command:'node',args:[],envKeys:[],credentialKeys:[],declaredTools:[],...extra});
const detail=(name,probe)=>({server:name,transport:'stdio',probed:true,networkEnforced:probe.networkEnforced,error:probe.error,tools:probe.tools,toolCalls:probe.toolCalls.map(call=>({...call,server:name}))});

test('受控 MCP 默认只列举，包括分页，绝不自动调用工具',async t=>{
  const root=await temporary(t),audit=path.join(root,'audit.json');
  const result=await probeMcpStdio({command:process.execPath,args:[fixture,audit],cwd:root,networkDeny:false});
  assert.equal(result.ok,true);assert.equal(result.toolsListed,true);assert.deepEqual(result.tools,['echo','reject','untouched']);
  assert.deepEqual(result.toolCalls,[]);assert.deepEqual(JSON.parse(await fs.readFile(audit,'utf8')),[]);
  assert.equal(result.networkEnforced,false,'仅对受控自建夹具显式关闭禁网，不作为隔离安装证据');
});

test('显式受控工具成功/失败各留证，未选工具不借用成功证据',async t=>{
  const root=await temporary(t),audit=path.join(root,'audit.json');
  const result=await probeMcpStdio({command:process.execPath,args:[fixture,audit],cwd:root,networkDeny:false,toolChecks:[{name:'echo',arguments:{text:'safe-test'}},{name:'reject',arguments:{}}]});
  assert.equal(result.ok,true,'协议与列举成功不意味着所有工具成功');
  assert.deepEqual(JSON.parse(await fs.readFile(audit,'utf8')),['echo','reject']);
  const expected={content:[{type:'text',text:'CONTROLLED:safe-test'}]};
  assert.equal(result.toolCalls[0].resultDigest,createHash('sha256').update(JSON.stringify(expected)).digest('hex'));
  assert.equal(result.toolCalls[0].ok,true);assert.equal(result.toolCalls[1].ok,false);assert.equal(result.toolCalls[1].isError,true);
  const [entry]=capabilityEvidence(manifest([server('one')]),{probed:true,mcpDetails:[detail('one',result)]});
  assert.equal(entry.status,'listed');assert.deepEqual(entry.toolEvidence.map(tool=>[tool.name,tool.status]),[['echo','called'],['reject','failed'],['untouched','listed']]);
  assert.equal(entry.networkEnforced,false);assert.match(pluginInstallBlockReason(manifest([server('one')]),{mcpDetails:[detail('one',result)]}),/禁网试装/);
});

test('未列举的工具不执行，单个组件的调用记录不套给同包另一服务',async t=>{
  const root=await temporary(t),audit=path.join(root,'audit.json');
  const result=await probeMcpStdio({command:process.execPath,args:[fixture,audit],cwd:root,networkDeny:false,toolChecks:[{name:'not-listed',arguments:{}}]});
  assert.deepEqual(JSON.parse(await fs.readFile(audit,'utf8')),[]);assert.equal(result.toolCalls[0].attempted,false);
  const one={...detail('one',result),toolCalls:[{server:'one',name:'echo',method:'tools/call',protocol:'mcp-jsonrpc',ok:true,resultDigest:'a'.repeat(64)}]};
  const two={...detail('two',result),toolCalls:one.toolCalls};
  const entries=capabilityEvidence(manifest([server('one'),server('two'),server('remote',{transport:'http',url:'https://example.invalid/mcp'})]),{probed:true,mcpDetails:[one,two]});
  assert.equal(entries[0].toolEvidence.find(tool=>tool.name==='echo').status,'called');
  assert.equal(entries[1].toolEvidence.find(tool=>tool.name==='echo').status,'listed');
  assert.equal(entries[2].status,'declared');
});

test('旧包级/旧逐项 verified 只按自己的工具列表重评，HTTP 与其他组件不升级',()=>{
  const declarations=manifest([server('local'),server('other'),server('remote',{transport:'http',url:'https://example.invalid/mcp'})]);
  const original={probed:true,diagnosis:{verdict:'pass'},capabilities:declarations.declaredCapabilities.mcpServers.map(server=>({type:'mcp-server',name:server.name,status:'verified'})),mcpDetails:[{server:'local',transport:'stdio',probed:true,networkEnforced:true,tools:['echo'],error:null}],endpointMarks:{desktop:{verdict:'available',evidence:'probe'}}};
  const before=JSON.stringify(original),evaluated=normalizedPluginReport(declarations,original);
  assert.deepEqual(evaluated.capabilities.map(entry=>entry.status),['listed','declared','declared']);
  assert.equal(JSON.stringify(original),before);assert.equal(evaluated.endpointMarks.desktop.verdict,'partial');
});

test('本地标准 MCP JSON 可静态识别并默认停用，不执行声明命令',async t=>{
  const root=await temporary(t),source=await packageAt(root,{'.mcp.json':{mcpServers:{controlled:{command:'node',args:['never-run.mjs']}}},'never-run.mjs':'throw new Error("must not execute at recognition");'});
  const packages=await new SkillPackages(path.join(root,'profile')).init();
  const metadata=await packages.preview({sourcePath:source});
  assert.equal(metadata.recognition.format,'mcp-config');assert.equal(metadata.mcpDeclarations.length,1);assert.equal(metadata.enabled,false);
  const inspected=await inspectLocalPackage({sourcePath:path.join(source,'.mcp.json')});
  assert.equal(inspected.manifest.kind,'mcp');assert.equal(inspected.manifest.declaredCapabilities.mcpServers[0].command,'node');
});

test('混合插件的内联与引用 MCP 均发现，hooks 保持未接入',async t=>{
  const root=await temporary(t),source=await packageAt(root,{'.claude-plugin/plugin.json':{name:'controlled-mixed',skills:['skills'],mcpServers:{inline:{url:'https://example.invalid/mcp'}},hooks:{}},'skills/controlled-skill/SKILL.md':'---\nname: controlled-skill\ndescription: Controlled fixture.\n---\nDo not run external commands.','.mcp.json':{mcpServers:{local:{command:'node',args:['server.mjs']}}},'server.mjs':'throw new Error("not executed at recognition");'});
  const {manifest:result}=await inspectLocalPackage({sourcePath:source});
  assert.equal(result.kind,'mixed');assert.deepEqual(result.declaredCapabilities.mcpServers.map(server=>server.name),['inline','local']);assert.ok(result.declaredCapabilities.unsupported.includes('hooks'));assert.equal(result.declaredCapabilities.unsupported.includes('mcpServers'),false);
  const reference=JSON.parse(await fs.readFile(path.join(source,'.claude-plugin/plugin.json'),'utf8'));reference.mcpServers=['./declared.json'];await fs.writeFile(path.join(source,'.claude-plugin/plugin.json'),JSON.stringify(reference));await fs.writeFile(path.join(source,'declared.json'),JSON.stringify({mcpServers:{referenced:{command:'node',args:['server.mjs']}}}));
  assert.deepEqual((await inspectLocalPackage({sourcePath:source})).manifest.declaredCapabilities.mcpServers.map(server=>server.name),['referenced','local']);
});

test('package.json 仅元数据，不能因有 bin/scripts 猜成可调用 MCP',async t=>{
  const root=await temporary(t),source=await packageAt(root,{'package.json':{name:'controlled-metadata',version:'1.0.0',bin:'bin.mjs',scripts:{preinstall:'node bin.mjs'}},'bin.mjs':'throw new Error("must not execute");'});
  const {manifest:result}=await inspectLocalPackage({sourcePath:source});
  assert.equal(result.recognition.metadataOnly,true);assert.equal(result.declaredCapabilities.mcpServers.length,0);assert.match(pluginInstallBlockReason(result,{mcpDetails:[]}),/只有元数据/);
  const entries=capabilityEvidence(result);assert.ok(entries.some(entry=>entry.status==='metadata'));assert.equal(entries.some(entry=>['called','listed','verified'].includes(entry.status)),false);
});

test('Registry 参数/认证/未支持渠道可见，发布名不猜作进程身份',async t=>{
  const root=await temporary(t),source=await packageAt(root,{'server.json':{name:'example.test/controlled',version:'1.0.0',packages:[{registryType:'npm',identifier:'controlled-fixture',version:'1.0.0',runtimeArguments:[{type:'positional',value:'--read-only'}],environmentVariables:[{name:'CONTROLLED_TOKEN'}]},{registryType:'pypi',identifier:'unhandled'}],remotes:[{type:'streamable-http',url:'https://example.invalid/mcp',headers:[{name:'Authorization',value:'${CONTROLLED_TOKEN}'}]}]}});
  const {manifest:result}=await inspectLocalPackage({sourcePath:source});
  const [local,remote]=result.declaredCapabilities.mcpServers;
  assert.ok(local.unsupportedParameters.some(item=>item.includes('runtimeArguments')));assert.ok(local.envKeys.includes('CONTROLLED_TOKEN'));assert.equal(local.expectedIdentity,null);assert.ok(remote.credentialKeys.includes('Authorization'));assert.ok(result.declaredCapabilities.unsupported.includes('registry-package:pypi'));
  assert.match(pluginInstallBlockReason(result,{mcpDetails:[]}),/尚未适配/);
});

test('声明不完整与 OAuth/SSE 等边界按组件说明，不伪称运行失败',async t=>{
  const root=await temporary(t),source=await packageAt(root,{'mcp.json':{mcpServers:{missing:{args:[]},required:{command:'node',args:['server.mjs','${REQUIRED_TOKEN}']},unsupported:{type:'sse',url:'https://example.invalid/sse'}}}});
  const {manifest:result}=await inspectLocalPackage({sourcePath:source});
  const evidence=capabilityEvidence(result);
  assert.deepEqual(evidence.map(item=>item.status),['needs-config','needs-config','unsupported']);
  assert.ok(result.declaredCapabilities.mcpServers[1].credentialKeys.includes('REQUIRED_TOKEN'));
  const output=await runPluginPipeline({sourcePath:source,sandboxBase:path.join(root,'sandboxes')});
  assert.equal(output.report.probed,false);assert.equal(output.report.mcpDetails.length,0);
  assert.deepEqual(output.report.capabilities.map(item=>item.status),['needs-config','needs-config','unsupported']);
});

test('Registry 保留每个组件，第一 npm 成功不能覆盖第二组件、HTTP或未适配部分',async t=>{
  const root=await temporary(t),called=[];
  const entry={kind:'mcp-registry',name:'example.test/mixed',serverJson:{name:'example.test/mixed',version:'1.0.0',packages:[{registryType:'npm',identifier:'one',version:'1.0.0'},{registryType:'npm',identifier:'two',version:'1.0.0',environmentVariables:[{name:'NEEDED_TOKEN'}]},{registryType:'pypi',identifier:'unhandled'}],remotes:[{type:'streamable-http',url:'https://example.invalid/mcp'}]}};
  const result=await prepareRemotePipeline(entry,{sandboxBase:path.join(root,'sandboxes'),npmPipeline:async({name})=>{called.push(name);return {manifest:manifest([server(name)]),report:{probed:true,diagnosis:{verdict:'pass'},mcpDetails:[{server:name,transport:'stdio',probed:true,networkEnforced:true,tools:['echo'],toolCalls:[],error:null}],diffs:[],observed:[{type:'mcp-server',name}],residueCheck:'clean'}};}});
  assert.deepEqual(called,['one'],'缺配置的 two 不应下载或启动');
  assert.equal(result.manifest.source.kind,'mcp-registry');assert.equal(result.manifest.declaredCapabilities.mcpServers.length,3);assert.ok(result.manifest.declaredCapabilities.unsupported.includes('registry-package:pypi'));
  const byName=Object.fromEntries(result.report.capabilities.map(item=>[item.name,item]));assert.equal(byName.one.status,'listed');assert.equal(byName.two.status,'needs-config');assert.equal(byName.mixed.status,'declared');assert.equal(byName['registry-package:pypi'].status,'unsupported');
  assert.equal(result.report.endpointMarks.desktop.verdict,'partial');assert.equal(result.report.residueCheck,'clean');
});

test('Registry 的实名参数/认证头不能封存未占位的敏感值',async t=>{
  const root=await temporary(t),source=await packageAt(root,{'server.json':{name:'example.test/auth',version:'1.0.0',remotes:[{type:'streamable-http',url:'https://example.invalid/mcp',headers:[{name:'Authorization',value:'Bearer literal-secret'}]}]}});
  await assert.rejects(()=>inspectLocalPackage({sourcePath:source}),/字面量敏感凭据/);
});
