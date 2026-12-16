import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {AgentHost} from '../src/agent-host.mjs';
import {executionItemKey, projectExecutionItem} from '../src/execution-items.mjs';
import {testDirectory} from './helpers.mjs';

const user=(turnId,text)=>projectExecutionItem({id:'item-1',type:'userMessage',content:[{type:'text',text}]},{turnId,phase:'completed'});

test('conversation memory source selects the requested turn and rejects ambiguous legacy ids',async()=>{
  const host=Object.create(AgentHost.prototype),written=[];
  host.assertNoSavedKey=()=>{};
  host.store={selected:{projectId:'project',settings:{workspacePath:'C:/controlled'}},thread(){}};
  host.items=new Map([['thread',[user('old-turn','earlier statement'),user('new-turn','new statement')]]]);
  host.knowledge={async saveMemory(...args){written.push(args);}};
  host.publish=()=>{};host.state=()=>({});
  await assert.rejects(host.saveMemory({source:{threadId:'thread',itemId:'item-1'},text:'manual selection'}),/来源消息不可用/);
  assert.equal(written.length,0);
  await host.saveMemory({source:{threadId:'thread',turnId:'new-turn',itemId:'item-1'},text:'manual selection'});
  assert.equal(written.length,1);
  assert.deepEqual(written[0][2],{type:'conversation',threadId:'thread',itemId:'item-1',turnId:'new-turn',role:'user',digest:createHash('sha256').update('new statement').digest('hex')});
  host.store.selected.id='selected-profile';
  await assert.rejects(host.saveMemory({source:{profileId:'other-profile',threadId:'thread',turnId:'new-turn',itemId:'item-1'},text:'manual selection'}),/来源所属的连接/);
  assert.equal(written.length,1,'an identical thread/item id in another connection cannot be quoted as the selected source');
});

test('automatic memory sees new-turn messages even when their raw ids were used in the previous turn',()=>{
  const host=Object.create(AgentHost.prototype),queued=[];
  const old=user('old-turn','old text'),fresh=user('new-turn','new text');
  host.items=new Map([['thread',[old,fresh]]]);
  host.autoMemoryMarks=new Map([['thread',new Set([executionItemKey(old)])]]);
  host.autoMemory={enqueue:entry=>queued.push(entry)};
  host.threadProjectContext=()=>({workspacePath:'C:/controlled',projectId:'project'});
  host.enqueueAutoMemory({},'thread','new-turn');
  assert.equal(queued.length,1);assert.deepEqual(queued[0].messages,[{role:'user',text:'new text'}]);
  host.enqueueAutoMemory({},'thread','new-turn');assert.equal(queued.length,1);
});

test('resume live-update bookkeeping protects only the changed item in its own turn',async t=>{
  const host=Object.create(AgentHost.prototype);
  const old=user('old-turn','old text'),fresh=user('new-turn','new live text');
  const before=new Map([[executionItemKey(old),old]]);
  host.items=new Map([['thread',[old,fresh]]]);host.store={selected:{},root:await testDirectory(t)};
  host.localConversations={observe(){}};host.secrets=()=>[];
  host.hydrate({id:'thread',turns:[
    {id:'old-turn',status:'completed',items:[{id:'item-1',type:'userMessage',content:[{type:'text',text:'old text'}]}]},
    {id:'new-turn',status:'completed',items:[{id:'item-1',type:'userMessage',content:[{type:'text',text:'stale snapshot'}]}]},
  ]},before);
  assert.deepEqual(host.items.get('thread').map(item=>[item.turnId,item.text]),[['old-turn','old text'],['new-turn','new live text']]);
});
