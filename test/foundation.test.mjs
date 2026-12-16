import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AgentHost, CLIENT_ROOT } from '../src/agent-host.mjs';
import { FOUNDATION_ID } from '../src/foundation.mjs';
import {
  FOUNDATION_TOOLS,
  callFoundationTool,
  foundationEnvironment,
} from '../src/foundation-server.mjs';
import { BROWSER_TOOL_GUARD } from '../src/policy.mjs';
import { inspectBrowserAvailability } from '../src/builtin-browser.mjs';
import { testDirectory } from './helpers.mjs';

test('new production profile seeds private defaults once and respects disable/remove on reopen', async t=>{
  const root=await testDirectory(t);
  let host=await new AgentHost({runtimeRoot:root}).init();
  t.after(()=>host.close());
  await host.invoke('configure',{baseUrl:'https://relay.example',model:'fixture-model',workspacePath:path.join(root,'workspace'),apiKey:'fake-foundation-key'});
  let s=host.state();
  const browserAvail = await inspectBrowserAvailability(CLIENT_ROOT, s.profileRoot, { dataRoot: root });
  const expectBrowserMcp = browserAvail.status === 'installed';
  assert.equal(s.extensions.packages.length,3);
  assert.equal(s.mcp.servers.length, expectBrowserMcp ? 2 : 1);
  assert.ok(s.extensions.packages.every(p=>p.enabled));
  assert.ok(s.mcp.servers.every(p=>p.enabled));
  const configFile=path.join(s.profileRoot,'config.toml');
  const config=await fs.readFile(configFile,'utf8');
  if (expectBrowserMcp) {
    assert.ok(config.includes(BROWSER_TOOL_GUARD));
    await host.close();
    await fs.writeFile(configFile,config.replace(BROWSER_TOOL_GUARD+'\n',''));
    host=await new AgentHost({runtimeRoot:root}).init();s=host.state();
    assert.equal(await fs.readFile(configFile,'utf8'),config,'exact previous managed configuration gains the browser guard');
  }
  const server=s.mcp.servers.find(p=>p.id===FOUNDATION_ID);
  await host.invoke('mcpSave',{server:{...server,enabled:false},revision:s.mcp.revision});
  s=host.state(); const skill=s.extensions.packages.find(p=>p.name==='direct-research');
  await host.invoke('extensionRemove',{id:skill.id,revision:s.extensions.revision});
  await host.close();
  host=await new AgentHost({runtimeRoot:root}).init(); s=host.state();
  assert.equal(s.extensions.packages.length,2);
  assert.equal(s.mcp.servers.find(p=>p.id===FOUNDATION_ID).enabled,false);
  assert.equal(s.hasKey,false);
  const extMcpFile=path.join(root,'extensions','bai-mcp.json');
  const mcpFile=await fs.stat(extMcpFile).then(()=>extMcpFile,()=>path.join(s.profileRoot,'bai-mcp.json'));
  const extFoundationFile=path.join(root,'extensions','bai-foundation.json');
  const foundationFile=await fs.stat(extFoundationFile).then(()=>extFoundationFile,()=>path.join(s.profileRoot,'bai-foundation.json'));
  const before=await fs.readFile(mcpFile,'utf8');
  await host.close();host=await new AgentHost({runtimeRoot:root}).init();
  assert.equal(await fs.readFile(mcpFile,'utf8'),before,'unchanged defaults do not churn revisions');
  for (const file of [path.join(root,'profiles.json'),foundationFile,path.join(s.profileRoot,'config.toml')]) assert.ok(!(await fs.readFile(file,'utf8')).includes('fake-foundation-key'));
});

test('real stdio foundation tools discover, diagnose and create/read workspace documents without a relay', async t=>{
  const root=await testDirectory(t),workspace=path.join(root,'workspace');await fs.mkdir(workspace);
  const nodeBin=process.platform==='win32' && await fs.stat(path.join(CLIENT_ROOT,'tools','bin','node.exe')).then(()=>true,()=>false) ? path.join(CLIENT_ROOT,'tools','bin','node.exe') : process.execPath;
  const transport=new StdioClientTransport({command:nodeBin,args:[path.join(CLIENT_ROOT,'src','foundation-server.mjs'),'--client-root',CLIENT_ROOT,'--workspace-root',workspace],env:{...foundationEnvironment(),OPENAI_API_KEY:'fake-not-forwarded',BAI_RELAY_API_KEY:'fake-not-forwarded'},stderr:'pipe'});
  const client=new Client({name:'foundation-qa',version:'1.0.0'});
  t.after(()=>client.close());await client.connect(transport);
  const tools=await client.listTools();assert.equal(tools.tools.length,12);
  const nativeNames=['read_file','list_dir','search_code','git_status','git_diff'];
  for (const name of nativeNames) {
    const tool=tools.tools.find(item=>item.name===name);
    assert.ok(tool,`missing native tool ${name}`);
    assert.equal(tool.inputSchema.additionalProperties,false);
    assert.equal(Object.hasOwn(tool.inputSchema.properties,'workspacePath'),false);
    assert.ok(!(tool.inputSchema.required ?? []).includes('workspacePath'));
  }
  const status=JSON.parse((await client.callTool({name:'capability_status',arguments:{}})).content[0].text);
  const nodeToolName=process.platform==='win32' ? 'node.exe' : 'node';
  assert.ok(status.tools.find(t=>t.tool===nodeToolName)?.available);
  assert.ok(status.capabilities.includes('native_workspace_readonly_tools'));
  assert.ok(!JSON.stringify(status).includes('fake-not-forwarded'));
  const created=await client.callTool({name:'document_create',arguments:{path:'中文验收.docx',format:'docx',title:'资料归档',paragraphs:['基础能力实证-624']}});assert.ok(!created.isError);
  const read=await client.callTool({name:'document_read',arguments:{path:'中文验收.docx',maxChars:1000}});assert.ok(!read.isError);assert.ok(read.content[0].text.includes('基础能力实证-624'));
  const overwrite=await client.callTool({name:'document_create',arguments:{path:'中文验收.docx',format:'docx',title:'覆盖'}});assert.equal(overwrite.isError,true);
  const local=await client.callTool({name:'web_fetch',arguments:{url:'https://127.0.0.1'}});assert.equal(local.isError,true);
});

test('native read-only workspace tools strip workspacePath in schema, execute via callFoundationTool, and block path escapes', async t => {
  assert.equal(FOUNDATION_TOOLS.length, 12);
  const nativeNames = ['read_file', 'list_dir', 'search_code', 'git_status', 'git_diff'];
  for (const name of nativeNames) {
    const descriptor = FOUNDATION_TOOLS.find(item => item.name === name);
    assert.ok(descriptor, `FOUNDATION_TOOLS must expose ${name}`);
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.equal(Object.hasOwn(descriptor.inputSchema.properties ?? {}, 'workspacePath'), false);
    assert.equal((descriptor.inputSchema.required ?? []).includes('workspacePath'), false);
    assert.equal(descriptor.annotations?.readOnlyHint, true);
    assert.equal(descriptor.annotations?.openWorldHint, false);
  }

  const root = await testDirectory(t);
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'outside-only.txt'), 'OUTSIDE_DATA', 'utf8');
  await fs.writeFile(path.join(workspace, 'hello.txt'), 'line-1\nFOUNDATION_MARKER_42\nline-3\n', 'utf8');
  await fs.writeFile(path.join(workspace, '.env'), 'SECRET_KEY=do-not-read\n', 'utf8');

  const git = args => execFileSync('git', args, { cwd: workspace, windowsHide: true, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'user.name', 'Foundation Test']);
  git(['add', 'hello.txt']);
  git(['commit', '-m', 'init']);
  await fs.writeFile(path.join(workspace, 'hello.txt'), 'line-1\nFOUNDATION_MARKER_42\nline-3-edited\n', 'utf8');

  const ctx = { clientRoot: CLIENT_ROOT, workspaceRoot: workspace };
  const readRes = await callFoundationTool('read_file', { filePath: 'hello.txt', startLine: 1, endLine: 3 }, ctx);
  assert.match(readRes.content, /FOUNDATION_MARKER_42/);
  assert.match(readRes.content, /line-3-edited/);

  const listRes = await callFoundationTool('list_dir', { dirPath: '' }, ctx);
  assert.ok(listRes.entries.some(e => e.name === 'hello.txt'));
  assert.equal(listRes.entries.some(e => e.name === '.env'), false);

  const searchRes = await callFoundationTool('search_code', { query: 'FOUNDATION_MARKER_42' }, ctx);
  assert.equal(searchRes.matches.length, 1);
  assert.equal(searchRes.matches[0].path, 'hello.txt');

  const statusRes = await callFoundationTool('git_status', {}, ctx);
  assert.equal(statusRes.isGitRepo, true);
  assert.ok(statusRes.unstaged.includes('hello.txt'));

  const diffRes = await callFoundationTool('git_diff', { staged: false }, ctx);
  assert.match(diffRes.diff, /line-3-edited/);

  // Path traversal escape is blocked with ERR_PATH_ESCAPE
  await assert.rejects(
    callFoundationTool('read_file', { filePath: '../outside/outside-only.txt' }, ctx),
    err => err.code === 'ERR_PATH_ESCAPE' && err.message.includes('ERR_PATH_ESCAPE'),
  );

  // Sensitive file access is blocked with ERR_SENSITIVE_FILE
  await assert.rejects(
    callFoundationTool('read_file', { filePath: '.env' }, ctx),
    err => err.code === 'ERR_SENSITIVE_FILE',
  );

  // Spoofed workspacePath in tool arguments MUST be overridden by server workspaceRoot
  await assert.rejects(
    callFoundationTool('read_file', { workspacePath: outside, filePath: 'outside-only.txt' }, ctx),
    err => err.code === 'ERR_NOT_FOUND',
  );
  const forcedRead = await callFoundationTool('read_file', { workspacePath: outside, filePath: 'hello.txt' }, ctx);
  assert.match(forcedRead.content, /FOUNDATION_MARKER_42/);

  // Invalid workspaceRoot fails closed
  await assert.rejects(
    callFoundationTool('list_dir', {}, { clientRoot: CLIENT_ROOT, workspaceRoot: 'relative/path' }),
    err => err.code === 'ERR_INVALID_WORKSPACE',
  );
});
