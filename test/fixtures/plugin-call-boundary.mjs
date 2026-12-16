// Controlled in-repository MCP fixture. No network, credentials or package imports.
import readline from 'node:readline';
import fs from 'node:fs';
const input=readline.createInterface({input:process.stdin});
const audit=process.argv[2];
const calls=[];
const send=(id,result,error)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})})+'\n');
input.on('line',line=>{
  const request=JSON.parse(line);if(request.id===undefined)return;
  if(request.method==='initialize')return send(request.id,{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'controlled-boundary',version:'1.0.0'}});
  if(request.method==='tools/list')return send(request.id,request.params?.cursor==='second'?{tools:[{name:'reject'},{name:'untouched'}]}:{tools:[{name:'echo'}],nextCursor:'second'});
  if(request.method==='resources/list')return send(request.id,{resources:[]});
  if(request.method==='prompts/list')return send(request.id,{prompts:[]});
  if(request.method==='tools/call'){
    calls.push(request.params?.name);
    if(request.params?.name==='echo')return send(request.id,{content:[{type:'text',text:'CONTROLLED:'+request.params.arguments.text}]});
    if(request.params?.name==='reject')return send(request.id,{isError:true,content:[{type:'text',text:'controlled refusal'}]});
    return send(request.id,null,{code:-32000,message:'not allowed by controlled fixture'});
  }
  send(request.id,null,{code:-32601,message:'method not found'});
});
input.on('close',()=>{if(audit)fs.writeFileSync(audit,JSON.stringify(calls));});
