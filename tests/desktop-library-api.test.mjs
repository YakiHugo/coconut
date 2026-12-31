import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startBridge} from '../server/server.mjs';
import Core from '../reader/core.js';
async function setup(t,enabled=true){const directory=await fs.mkdtemp(path.join(os.tmpdir(),'coconut-library-api-'));const server=await startBridge({port:0,...enabled?{libraryDirectory:directory}:{},providers:{status(){throw Error('No CLI probing');}}});t.after(async()=>{await new Promise(resolve=>server.shutdown(resolve));await fs.rm(directory,{recursive:true,force:true});});const origin=`http://127.0.0.1:${server.address().port}`;return {origin,server,get:url=>fetch(origin+url),post:(data,headers={Origin:origin,'Content-Type':'application/json'})=>fetch(origin+'/api/v1/library/commit',{method:'POST',headers,body:JSON.stringify(data)})};}
test('opt-in discovery never claims browser migration or changes default reader authority',async t=>{const {get}=await setup(t,false);const status=await(await get('/api/v1/library')).json();assert.equal(status.enabled,false);assert.equal(status.browserMigration,'not_started');assert.equal((await get('/api/health')).status,200);assert.equal((await get('/api/v1/library/catalog?protocolVersion=1')).status,503);});
test('versioned API persists snapshots and handles catalog, conflicts, unknown keys and origin boundaries',async t=>{
 const {get,post,origin}=await setup(t),status=await(await get('/api/v1/library')).json();assert.equal(status.enabled,true);assert.equal(status.browserMigration,'not_started');
 const input={protocolVersion:1,epoch:status.epoch,action:'put',key:'a',receiptKey:'create-a',expected:null,document:{key:'a',notes:['private'],translations:{en:'authored'}}};
 for(const Origin of [undefined,'null','https://attacker.example'])assert.equal((await post(input,{'Content-Type':'application/json',...(Origin?{Origin}:{})})).status,403);
 assert.equal((await post(input,{Origin:origin,'Content-Type':'text/plain'})).status,400);
 assert.equal((await post({...input,protocolVersion:2})).status,400);
 const saved=await post(input);assert.equal(saved.status,200);const receipt=await saved.json();assert.equal(receipt.token.revision,1);
 assert.deepEqual(await(await post(input)).json(),receipt);
 assert.equal((await post({...input,receiptKey:'stale'})).status,409);
 assert.equal((await get('/api/v1/library/document?key=a')).status,400);
 assert.deepEqual((await(await get('/api/v1/library/document?protocolVersion=1&key=a')).json()).record.document,input.document);
 assert.equal((await get('/api/v1/library/document?protocolVersion=1&key=missing')).status,404);
 const catalog=await(await get('/api/v1/library/catalog?protocolVersion=1')).json();assert.equal(catalog.entries.length,1);assert.equal(catalog.sequence,1);
 assert.equal((await get('/api/v1/library/catalog?protocolVersion=1&epoch=other')).status,409);
 assert.equal((await fetch(origin+'/api/v1/library',{headers:{Origin:'https://attacker.example'}})).status,403);
 assert.equal((await fetch(origin+'/api/v1/library/commit',{method:'DELETE',headers:{Origin:origin}})).status,405);
 assert.equal((await get('/api/v1/library/unknown')).status,404);
});
test('external summaries and notes only append against a live version, preserving evidence and opaque fields',async t=>{
 const {get,post,origin}=await setup(t),{epoch}=await(await get('/api/v1/library')).json();
 const source={key:'item',title:'Fixture',metadata:{private:'keep'},segments:[
   {id:'a',start:0,end:1,text:'one',custom:{data:true}},{id:'b',start:1,end:2,text:'two'},
 ],notes:{a:'old  ',b:'private'},ai_answers:[{question:'prior',answer:'private',citations:['b']}]};
 const base={protocolVersion:1,key:source.key};
 const {token:expected}=await(await post({...base,epoch,action:'put',receiptKey:'seed',expected:null,document:source})).json();
 const write=(path,data,headers={Origin:origin,'Content-Type':'application/json'})=>
   fetch(`${origin}/api/v1/library/${path}`,{method:'POST',headers,body:JSON.stringify(data)});
 const read=async()=>(await(await get('/api/v1/library/document?protocolVersion=1&key=item')).json()).record;
 const summary={...base,expected,answer:'one [a]',citations:['a']},note={...base,expected,cue:'a',text:'second'};
 assert.equal((await write('note',note,{'Content-Type':'application/json'})).status,403);
 assert.equal((await write('summary',{...summary,expected:{...expected,epoch:'other'}})).status,409);
 for(const patch of [{provider:'codex'},{expected:{...expected,extra:true}},{citations:['absent']},{citations:[]},
   {answer:'\u0085'},{answer:'x'.repeat(8001)},{input_snapshot:{version:1,segments:[]}}]){
   assert.equal((await write('summary',{...summary,...patch})).status,400);
 }
 for(const patch of [{cue:'absent'},{text:'\t'},{document:{}}]){
   assert.equal((await write('note',{...note,...patch})).status,400);
 }
 assert.deepEqual((await read()).document,source);
 const attempts=await Promise.all([write('summary',summary),write('summary',summary)]);
 assert.deepEqual(attempts.map(response=>response.status).sort(),[200,409]);
 const saved=await attempts.find(response=>response.ok).json();
 assert.deepEqual(saved,{...base,token:{epoch,revision:2}});
 assert.equal((await write('note',note)).status,409);
 const updated=await(await write('note',{...note,expected:saved.token})).json();
 assert.deepEqual(updated,{...base,token:{epoch,revision:3}});
 const {document}=await read(),answer=Core.latestSummary(Core.validate(document));
 assert.equal(answer.provider,'external_agent');
 assert.doesNotMatch(Core.summaryMarkdown(document),/实际发送/);
 assert.equal(answer.answer,summary.answer);
 assert.deepEqual(answer.citations,['a']);
 assert.equal(Core.summaryFreshness(answer,document),'current');
 assert.equal(Core.summaryFreshness(answer,{segments:[source.segments[0]]}),'stale');
 assert.deepEqual(document,{...source,notes:{...source.notes,a:'old  \n\nsecond'},ai_answers:[...source.ai_answers,answer]});
 const deleted=await(await post({...base,epoch,action:'delete',receiptKey:'delete',expected:updated.token})).json();
 assert.equal((await write('note',{...note,expected:deleted.token})).status,404);
 assert.equal((await read()).deleted,true);
});
test('failed initialization leaves health and reader available and reports disabled library',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'coconut-library-broken-'));await fs.writeFile(path.join(directory,'library.sqlite'),'authored non-database content',{mode:0o600});
 const server=await startBridge({port:0,libraryDirectory:directory});t.after(async()=>{await new Promise(resolve=>server.shutdown(resolve));await fs.rm(directory,{recursive:true,force:true});});const origin=`http://127.0.0.1:${server.address().port}`;
 const status=await(await fetch(origin+'/api/v1/library')).json();assert.equal(status.enabled,false);assert.equal(status.unavailable.code,'library_unavailable');
 assert.equal((await fetch(origin+'/')).status,200);assert.equal((await(await fetch(origin+'/api/health')).json()).capabilities.canonical_library,false);
 assert.equal(await fs.readFile(path.join(directory,'library.sqlite'),'utf8'),'authored non-database content',{mode:0o600});
});
test('catalog continuation requires identity and sequence; request bodies are byte bounded',async t=>{
 const {get,origin}=await setup(t);
 assert.equal((await get('/api/v1/library/catalog?protocolVersion=1&after=a')).status,400);
 const http=await import('node:http');const status=await new Promise((resolve,reject)=>{const req=http.request(origin+'/api/v1/library/commit',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','Content-Length':17*1024*1024}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end('{}');});assert.equal(status,413);
});
test('older Node capability gate does not load SQLite or prevent serving the reader',async()=>{
 const {spawnSync}=await import('node:child_process');
 const script=`Object.defineProperty(process.versions,'node',{value:'22.0.0'});const {startBridge}=await import('./server/server.mjs');const server=await startBridge({port:0,libraryDirectory:'/unused-runtime-gated-library'});const origin='http://127.0.0.1:'+server.address().port;const status=await(await fetch(origin+'/api/v1/library')).json();if(status.enabled||status.unavailable.code!=='runtime_unsupported'||(await fetch(origin+'/')).status!==200)process.exitCode=1;await new Promise(resolve=>server.shutdown(resolve));`;
 const result=spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:new URL('..',import.meta.url),encoding:'utf8',timeout:10000});assert.equal(result.status,0,result.stderr);
});
test('malformed UTF-8 is rejected before any receipt or mutation',async t=>{
 const {get,origin}=await setup(t),status=await(await get('/api/v1/library')).json();
 const prefix=JSON.stringify({protocolVersion:1,epoch:status.epoch,action:'put',key:'a',receiptKey:'bad-utf8',expected:null,document:{key:'a',notes:'TOKEN'}}).split('TOKEN');
 const body=Buffer.concat([Buffer.from(prefix[0]),Buffer.from([0xc3,0x28]),Buffer.from(prefix[1])]);
 const response=await fetch(origin+'/api/v1/library/commit',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body});assert.equal(response.status,400);
 assert.equal((await(await get('/api/v1/library')).json()).sequence,0);assert.equal((await get('/api/v1/library/document?protocolVersion=1&key=a')).status,404);
});
test('retired migration writes cannot alter empty binding; read-only status remains available',async t=>{
 const {get,origin}=await setup(t),before=await(await get('/api/v1/library')).json();
 for(const action of ['begin','chunk','finalize','cancel']){
  const response=await fetch(origin+'/api/v1/library/migration',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({protocolVersion:1,epoch:before.epoch,migrationId:'33333333-3333-4333-8333-333333333333',action})});assert.equal(response.status,410);assert.equal((await response.json()).code,'migration_retired');
 }
 const status=await get('/api/v1/library/migration?protocolVersion=1&migrationId=33333333-3333-4333-8333-333333333333');assert.equal(status.status,404);assert.equal((await status.json()).state,'absent');
 const after=await(await get('/api/v1/library')).json();assert.deepEqual(after.binding,before.binding);assert.equal(after.sequence,0);assert.equal(after.epoch,before.epoch);
});
