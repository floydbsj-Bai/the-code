import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { resolveRuntimeLayout, explicitRuntimeRoot } from '../src/runtime-layout.mjs';
import { ProfileStore, acquireRuntimeLock } from '../src/profile-store.mjs';
import { RUNTIME_FORMAT, RUNTIME_FORMAT_FILE } from '../src/runtime-format.mjs';
import { createRuntimeSnapshot, restoreRuntimeSnapshot } from '../src/runtime-snapshot.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bai-runtime-selection-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return {root, data:path.join(root, '独立数据'), workspace:path.join(root, '业务项目')};
}

const packaged = (root, name, data) => resolveRuntimeLayout({clientRoot:path.join(root,name,'resources','app'),
  execPath:path.join(root,name,'IndependentAgent.exe'),argv:['--bai-data-root',data]});

test('two application versions explicitly use the same external runtime without changing their bundled engines', async t => {
  const f = await fixture(t);
  const first = packaged(f.root,'release-1',f.data), second = packaged(f.root,'release-2',f.data);
  assert.equal(first.runtimeRoot,second.runtimeRoot);
  assert.equal(first.dataMode,'external');
  assert.notEqual(first.enginePath,second.enginePath);
  const inherited = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME=path.join(f.root,'foreign-official');
    assert.equal(packaged(f.root,'release-2',f.data).runtimeRoot,f.data);
    assert.equal(resolveRuntimeLayout({clientRoot:path.join(f.root,'release-2','resources','app'),execPath:path.join(f.root,'release-2','IndependentAgent.exe')}).runtimeRoot,path.join(f.root,'release-2','data'));
  } finally { if(inherited===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=inherited; }
});

test('runtime arguments reject duplicates, missing paths, relative paths, official stores and nested installation roots', async t => {
  const f = await fixture(t);
  assert.equal(explicitRuntimeRoot(['--unrelated','value']),null);
  assert.equal(explicitRuntimeRoot([`--bai-data-root=${f.data}`]),f.data);
  for (const args of [['--bai-data-root'],['--bai-data-root','--next'],['--bai-data-root',''],['--bai-data-root',f.data,`--bai-data-root=${f.data}`]]) assert.throws(()=>explicitRuntimeRoot(args));
  for(const data of ['relative',path.parse(f.root).root,path.join(f.root,'.codex','data'),path.join(f.root,'.codex-switcher','skills'),path.join(f.root,'.cc-switch'),path.join(f.root,'Packages','OpenAI.Codex_abc','data'),path.join(f.root,'release-1','data'),f.root]) assert.throws(()=>packaged(f.root,'release-1',data));
  const link=path.join(f.root,'redirect');await fs.mkdir(f.data);await fs.symlink(f.data,link,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>packaged(f.root,'release-1',path.join(link,'nested')),/链接|联接/);
  assert.deepEqual(await fs.readdir(f.data),[]);
});

test('one writer across versions; reopening and snapshot rollback preserve the selected connection and thread index', async t => {
  const f=await fixture(t);await fs.mkdir(f.workspace);
  const first=packaged(f.root,'release-1',f.data),second=packaged(f.root,'release-2',f.data);
  const release=await acquireRuntimeLock(first.runtimeRoot);
  const store=await new ProfileStore(first.runtimeRoot).init();
  const record=await store.configure({baseUrl:'https://relay.example/v1',model:'fixture-model',workspacePath:f.workspace});
  const threadId=randomUUID(), sessions=path.join(store.profileRoot(record.id),'sessions','2026','10','22');
  await fs.mkdir(sessions,{recursive:true});
  await fs.writeFile(path.join(sessions,`rollout-2026-10-22T12-00-00-${threadId}.jsonl`),[
    {timestamp:'2026-10-22T12:00:00.000Z',type:'session_meta',payload:{id:threadId,cwd:f.workspace,model_provider:'bai_relay',source:'cli',cli_version:'0.162.1'}},
    {timestamp:'2026-10-22T12:00:01.000Z',type:'event_msg',payload:{type:'user_message',message:'固定目录恢复测试'}},
  ].map(value=>JSON.stringify(value)+'\n').join(''));
  await store.addThread(record,{id:threadId,modelProvider:'bai_relay'});
  await assert.rejects(acquireRuntimeLock(second.runtimeRoot),/已经在运行/);
  await release();
  const secondRelease=await acquireRuntimeLock(second.runtimeRoot);
  try {const reopened=await new ProfileStore(second.runtimeRoot).init();assert.equal(reopened.selected.id,record.id);assert.equal(reopened.selected.threads[0].id,threadId);}
  finally {await secondRelease();}
  const snapshot=await createRuntimeSnapshot({runtimeRoot:f.data,destination:path.join(f.root,'snapshot')});
  assert.ok(snapshot.manifest.files.some(item=>item.path===RUNTIME_FORMAT_FILE));
  const restored=path.join(f.root,'restored');await restoreRuntimeSnapshot({snapshotRoot:snapshot.snapshotRoot,destination:restored});
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(restored,RUNTIME_FORMAT_FILE),'utf8')),RUNTIME_FORMAT);
  assert.equal((await new ProfileStore(restored).init()).selected.threads[0].id,threadId);
});

test('future, foreign or corrupt runtime formats fail before modifying existing files', async t => {
  const f=await fixture(t);await fs.mkdir(f.data);
  for(const marker of [{...RUNTIME_FORMAT,dataVersion:2},{...RUNTIME_FORMAT,minWriterVersion:2},{...RUNTIME_FORMAT,engineGeneration:'future-engine'},{...RUNTIME_FORMAT,product:'other-app'},null,'corrupt']) {
    const bytes=marker==='corrupt'?'{bad':JSON.stringify(marker);
    await fs.writeFile(path.join(f.data,RUNTIME_FORMAT_FILE),bytes);
    await assert.rejects(new ProfileStore(f.data).init());
    assert.equal(await fs.readFile(path.join(f.data,RUNTIME_FORMAT_FILE),'utf8'),bytes);
    assert.deepEqual(await fs.readdir(f.data),[RUNTIME_FORMAT_FILE]);
  }
});

test('unmarked foreign folders are rejected; application-owned legacy data acquires a format marker', async t => {
  const f=await fixture(t);await fs.mkdir(f.data);await fs.writeFile(path.join(f.data,'auth.json'),'FAKE_NOT_A_CREDENTIAL');
  await assert.rejects(new ProfileStore(f.data).init(),/外来文件/);
  assert.deepEqual(await fs.readdir(f.data),['auth.json']);
  await fs.unlink(path.join(f.data,'auth.json'));
  const store=await new ProfileStore(f.data).init();
  await fs.mkdir(f.workspace);const record=await store.configure({baseUrl:'https://relay.example/v1',model:'fixture-model',workspacePath:f.workspace});
  await fs.unlink(path.join(f.data,RUNTIME_FORMAT_FILE));
  assert.equal((await new ProfileStore(f.data).init()).selected.id,record.id);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.data,RUNTIME_FORMAT_FILE),'utf8')),RUNTIME_FORMAT);
});

test('simultaneous independent processes cannot both own a runtime while recovering a dead owner', {timeout:15000}, async t => {
  const f=await fixture(t);await fs.mkdir(f.data);
  await fs.writeFile(path.join(f.data,'host.lock'),JSON.stringify({pid:2147483646,token:'dead-fixture-owner'}));
  const moduleUrl=pathToFileURL(path.resolve('src/profile-store.mjs')).href;
  const code=`import {acquireRuntimeLock} from ${JSON.stringify(moduleUrl)};
    console.log('ready');
    process.stdin.once('data',async()=>{
      try { const release=await acquireRuntimeLock(process.argv[1]);console.log('owned');process.stdin.once('data',async()=>{await release();process.exit(0);}); }
      catch {console.log('blocked');process.exit(0);}
    });`;
  const children=Array.from({length:4},()=>{
    const child=spawn(process.execPath,['--input-type=module','-e',code,f.data],{windowsHide:true,stdio:['pipe','pipe','ignore'],env:{SystemRoot:process.env.SystemRoot}});
    const lines=createInterface({input:child.stdout}),buffer=[],pending=[];
    lines.on('line',line=>pending.length?pending.shift()(line):buffer.push(line));
    child.next=()=>buffer.length?Promise.resolve(buffer.shift()):new Promise(resolve=>pending.push(resolve));
    child.exited=new Promise(resolve=>child.once('exit',resolve));
    return child;
  });
  t.after(()=>{for(const child of children)if(child.exitCode===null)child.kill();});
  assert.deepEqual(await Promise.all(children.map(child=>child.next())),['ready','ready','ready','ready']);
  for(const child of children)child.stdin.write('acquire\n');
  const outcomes=await Promise.all(children.map(child=>child.next()));
  assert.equal(outcomes.filter(value=>value==='owned').length,1);
  assert.equal(outcomes.filter(value=>value==='blocked').length,3);
  const owner=children[outcomes.indexOf('owned')];owner.stdin.write('release\n');
  await Promise.all(children.map(child=>child.exited));
  assert.deepEqual(await fs.readdir(f.data),[]);
});
