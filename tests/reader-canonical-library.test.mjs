// Shared reader domain regressions used by the React application.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createLibraryStore} from '../desktop/library-store.mjs';

const require=createRequire(import.meta.url);
const canonical=require('../reader/canonical-library.js');
const legacyModule=require('../reader/library-store.js');

const doc=(key='a')=>({key,title:'Authored '+key,segments:[{id:'cue',start:0,end:1,text:'Authored text'}],notes:{cue:'kept'},unknown:{history:['retained']}});

async function fixture(t,{seed=[doc()],validate=d=>d}={}){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'coconut-client-')),server=await createLibraryStore({directory});
 t.after(async()=>{server.close();await fs.rm(directory,{recursive:true,force:true});});
 const epoch=server.describe().epoch;
 for(const item of seed)server.commit({protocolVersion:1,epoch,key:item.key,action:'put',expected:null,receiptKey:'seed-'+item.key,document:item});
 const control={},calls=[];
 const fetch=async(url,options={})=>{
  const parsed=new URL(url,'http://localhost'),body=options.body&&JSON.parse(options.body);calls.push({url,body,raw:options.body});
  if(control.before)await control.before(body,parsed);
  let value,status=200;
  try{
   if(parsed.pathname.endsWith('/batch'))value=server.commitBatch(body);
   else if(parsed.pathname.endsWith('/catalog'))value=server.list({limit:100,after:parsed.searchParams.get('after')||'',expectedSequence:parsed.searchParams.has('sequence')?Number(parsed.searchParams.get('sequence')):undefined});
   else if(parsed.pathname.endsWith('/document'))value={record:server.get(parsed.searchParams.get('key'))};
   else value=server.describe();
  }catch(e){status=e.status||503;value={code:e.libraryCode,error:e.message};}
  if(control.after)await control.after(body,value);
  return {ok:status<400,status,json:async()=>structuredClone(value)};
 };
 const client=canonical.create({fetch,validate});
 return {server,client,control,calls,fetch};
}

test('lossless preflight rejects structured clone values, sparse arrays, accessors and unsafe numbers',()=>{
 for(const value of [undefined,NaN,-0,Infinity,2**53,new Date(),new Map(),{x:undefined},[,,],Object.defineProperty({},'length',{value:2}),Object.defineProperty({},'x',{enumerable:true,get(){return 1;}}),{[Symbol('hidden')]:1}])assert.throws(()=>canonical.json(value));
 assert.equal(canonical.json({text:'\ud800',unknown:[null,true,1.25]}),'{"text":"\\ud800","unknown":[null,true,1.25]}');
});

test('server initialization loads exact records and writes through immutable CAS captures',async t=>{
 const f=await fixture(t);
 const loaded=await f.client.initializeServer();
 assert.deepEqual(loaded.loaded.documents,[doc()]);
 assert.equal(loaded.adapter.documentEpoch('a'),1);
 assert.equal((await loaded.adapter.mediaLibraryIdentity()).identity,f.server.describe().binding.mediaLibraryIdentity);
 const updated={...doc(),notes:{cue:'New'}};
 const capture=loaded.adapter.prepareChanges([{key:'a',identity:updated,kind:'update',generation:4}]);
 updated.notes.cue='Later';
 const saved=await loaded.adapter.write(capture);
 assert.equal(saved.ok,true);assert.equal(saved.receipts[0].generation,4);
 assert.equal(f.server.get('a').document.notes.cue,'New');
});

test('ambiguous batch retries exact bytes and receipt keys; corrupt receipt cannot move lifetime',async t=>{
 const f=await fixture(t);const {adapter}=await f.client.initializeServer();
 const change={key:'a',identity:{...doc(),title:'Edited'},kind:'update',generation:1};let lost=true;
 f.control.after=body=>{if(body?.protocolVersion===2&&lost){lost=false;throw Error('lost');}};
 const first=adapter.prepareChanges([change]);assert.equal((await adapter.write(first)).ok,false);
 const retry=adapter.prepareChanges([change]);assert.equal(retry,first);assert.equal((await adapter.write(retry)).ok,true);
 const batches=f.calls.filter(c=>c.body?.protocolVersion===2);assert.equal(batches[0].raw,batches[1].raw);assert.equal(f.server.get('a').token.revision,2);
 f.control.after=(body,value)=>{if(body?.protocolVersion===2)value.receipts[0].identity.lifetime=99;};
 const bad=adapter.prepareChanges([{...change,generation:2,identity:{...doc(),title:'Again'}}]);
 assert.equal((await adapter.write(bad)).error.code,'uncertain');assert.equal(adapter.documentEpoch('a'),1);
});

test('atomic multi-document adapter failure does not save any member; deletion and restore separate lifetime from transport epoch',async t=>{
 const f=await fixture(t);const epoch=f.server.describe().epoch,a=(await f.client.initializeServer()).adapter,b=(await f.client.initializeServer()).adapter;
 const changed=(key,generation=1)=>({key,identity:doc(key),kind:'update',generation});
 assert.equal((await b.write(b.prepareChanges([changed('a')]))).ok,true);
 const group=a.prepareChanges([changed('new'),changed('a')]);assert.equal((await a.write(group)).ok,false);assert.equal(f.server.get('new'),null);
 const remove=b.prepareChanges([{key:'a',identity:doc(),kind:'remove',generation:2}]);assert.equal((await b.write(remove)).ok,true);assert.equal(b.documentEpoch('a'),null);
 const restore=b.prepareChanges([changed('a',3)]);assert.equal((await b.write(restore)).ok,true);assert.equal(b.documentEpoch('a'),2);
 assert.equal(f.server.get('a').token.epoch,epoch);assert.equal(f.server.get('a').identity.position,1);
});

test('real Coconut validator null-prototype note dictionaries persist through canonical reader pipeline',async t=>{
 const Coconut=require('../reader/core.js'),f=await fixture(t,{validate:Coconut.validate});
 const result=await f.client.initializeServer(),documents=result.loaded.documents;
 assert.equal(Object.getPrototypeOf(documents[0].notes),null);documents[0].notes.cue='Real validator note';
 const store=legacyModule.create({adapter:result.adapter,getDocuments:()=>documents});store.queueDocument('a',documents[0]);
 assert.equal((await store.flush()).ok,true);assert.equal(f.server.get('a').document.notes.cue,'Real validator note');
});

test('newer save pipeline generation resolves earlier ambiguous commit before advancing its captured CAS',async t=>{
 const f=await fixture(t);const {adapter,loaded}=await f.client.initializeServer(),documents=loaded.documents,store=legacyModule.create({adapter,getDocuments:()=>documents});let once=true;
 f.control.after=body=>{if(body?.protocolVersion===2&&once){once=false;throw Error('lost first receipt');}};
 documents[0].title='First committed';store.queueDocument('a',documents[0]);assert.equal((await store.flush()).ok,false);assert.equal(f.server.get('a').document.title,'First committed');
 documents[0].title='Newer edit';store.queueDocument('a',documents[0]);assert.equal((await store.flush()).ok,true);assert.equal(f.server.get('a').document.title,'Newer edit');assert.equal(f.server.get('a').token.revision,3);assert.equal(store.status().unsaved,0);
 const calls=f.calls.filter(c=>c.body?.protocolVersion===2);assert.equal(calls[0].raw,calls[1].raw);assert.equal(calls[2].body.commands[0].expected.revision,2);
});

test('first canonical note save preserves unknown nested segment and provenance fields',async t=>{
 const raw=doc();raw.segments[0].unknownCue={text:'Keep \r\n雪'};raw.provenance={kind:'authored',unknownProvenance:{x:'Keep'}};
 const f=await fixture(t,{seed:[raw],validate:require('../reader/core.js').validate});
 const result=await f.client.initializeServer(),documents=result.loaded.documents;
 documents[0].notes.cue='New note';const store=legacyModule.create({adapter:result.adapter,getDocuments:()=>documents});store.queueDocument('a',documents[0]);
 assert.equal((await store.flush()).ok,true);
 assert.deepEqual(f.server.get('a').document.segments[0].unknownCue,raw.segments[0].unknownCue);
 assert.deepEqual(f.server.get('a').document.provenance.unknownProvenance,raw.provenance.unknownProvenance);
});

test('lost create followed by Remove and lost delete followed by Undo reconcile exact lifecycle receipts',async t=>{
 const f=await fixture(t);const {adapter}=await f.client.initializeServer();let lose=true;
 f.control.after=body=>{if(body?.protocolVersion===2&&lose){lose=false;throw Error('lost');}};
 assert.equal((await adapter.write(adapter.prepareChanges([{key:'new',identity:doc('new'),kind:'update',generation:1}]))).ok,false);
 assert.equal((await adapter.write(adapter.prepareChanges([{key:'new',identity:doc('new'),kind:'remove',generation:2}]))).ok,true);assert.equal(f.server.get('new').deleted,true);
 lose=true;assert.equal((await adapter.write(adapter.prepareChanges([{key:'a',identity:doc(),kind:'remove',generation:3}]))).ok,false);
 assert.equal((await adapter.write(adapter.prepareChanges([{key:'a',identity:doc(),kind:'restore',generation:4}]))).ok,true);assert.equal(f.server.get('a').deleted,false);assert.equal(adapter.documentEpoch('a'),2);
});

test('reconciling own unknown receipt cannot overwrite an intervening other-tab edit',async t=>{
 const f=await fixture(t);const {adapter}=await f.client.initializeServer();let once=true;
 f.control.after=body=>{if(body?.protocolVersion===2&&once){once=false;throw Error('lost');}};
 assert.equal((await adapter.write(adapter.prepareChanges([{key:'a',identity:{...doc(),title:'Own prior'},kind:'update',generation:1}]))).ok,false);
 const other=(await f.client.initializeServer()).adapter;assert.equal((await other.write(other.prepareChanges([{key:'a',identity:{...doc(),title:'Other tab'},kind:'update',generation:1}]))).ok,true);
 assert.equal((await adapter.write(adapter.prepareChanges([{key:'a',identity:{...doc(),title:'Own newer'},kind:'update',generation:2}]))).ok,false);assert.equal(f.server.get('a').document.title,'Other tab');
});

test('unrelated adapter write never replays an uncertain structural intent',async t=>{
 const f=await fixture(t);const {adapter}=await f.client.initializeServer();let once=true;
 f.control.before=body=>{if(body?.protocolVersion===2&&once){once=false;throw Error('network failed before server');}};
 const uncertain=await adapter.write(adapter.prepareChanges([{key:'a',identity:doc(),kind:'remove',generation:1}]));assert.equal(uncertain.uncertain,true);
 assert.equal((await adapter.write(adapter.prepareChanges([{key:'other',identity:doc('other'),kind:'update',generation:2}]))).ok,true);assert.equal(f.server.get('a').deleted,false);assert.equal(f.calls.filter(c=>c.body?.commands?.some(command=>command.action==='delete')).length,1);
});

test('generated cue IDs preserve unknown source fields without resurrecting explicitly deleted fields',async t=>{
 const raw=doc();delete raw.segments[0].id;raw.segments[0].unknownCue={keep:'authored'};raw.obsolete='remove deliberately';
 const f=await fixture(t,{seed:[raw],validate:require('../reader/core.js').validate});
 const {adapter,loaded}=await f.client.initializeServer();delete loaded.documents[0].obsolete;
 assert.equal((await adapter.write(adapter.prepareChanges([{key:'a',identity:loaded.documents[0],kind:'update',generation:1}]))).ok,true);
 assert.deepEqual(f.server.get('a').document.segments[0].unknownCue,raw.segments[0].unknownCue);assert.equal('obsolete'in f.server.get('a').document,false);
});

test('newer atomic-group member reconciles unchanged peer receipt without repeating its delete',async t=>{
 const f=await fixture(t);const {adapter}=await f.client.initializeServer();let once=true;
 f.control.after=body=>{if(body?.protocolVersion===2&&once){once=false;throw Error('lost group');}};
 const a={key:'a',identity:doc(),kind:'remove',generation:1},b={key:'b',identity:doc('b'),kind:'update',generation:2};assert.equal((await adapter.write(adapter.prepareChanges([a,b]))).uncertain,true);
 const saved=await adapter.write(adapter.prepareChanges([a,{...b,generation:3,identity:{...doc('b'),title:'Newer b'}}]));assert.equal(saved.ok,true);assert.equal(saved.receipts.length,2);assert.equal(f.server.get('a').token.revision,2);assert.equal(f.server.get('a').deleted,true);assert.equal(f.server.get('b').document.title,'Newer b');
});

test('real canonical library drains 101 independent changes through bounded batches and reloads every exact document', async t => {
 const f=await fixture(t);const {adapter,loaded}=await f.client.initializeServer(),documents=loaded.documents;
 assert.equal(adapter.maxBatchSize,100);
 const store=legacyModule.create({adapter,getDocuments:()=>documents});
 documents.push(...Array.from({length:100},(_,index)=>doc('independent-'+index)));
 const tickets=documents.map(document=>{document.notes.cue='Saved '+document.key;return store.queueDocument(document.key,document);});
 assert.equal((await store.flush()).ok,true);assert.equal(store.status().unsaved,0);
 assert.deepEqual(f.calls.filter(call=>call.body?.protocolVersion===2).map(call=>call.body.commands.length),[100,1]);
 const receipts=await Promise.all(tickets.map(ticket=>ticket.committed));
 for(let index=0;index<documents.length;index++){
  assert.equal(receipts[index].identity,documents[index]);assert.equal(receipts[index].generation,tickets[index].generation);
  assert.equal(receipts[index].committedGeneration,tickets[index].generation);assert.deepEqual(f.server.get(documents[index].key).document,documents[index]);
 }
 const reloaded=await f.client.initializeServer();assert.deepEqual(reloaded.loaded.documents,documents);
});

for(const boundary of ['before','after'])test('uncertain canonical Remove '+boundary+' server commit stays recoverable without rollback or unrelated replay',async t=>{
 const f=await fixture(t);const {adapter,loaded}=await f.client.initializeServer(),a=loaded.documents[0],b=doc('independent');let documents=[a,b],rollbacks=0,once=true;
 const store=legacyModule.create({adapter,getDocuments:()=>documents});
 f.control[boundary]=body=>{if(body?.protocolVersion===2&&once){once=false;throw Error('Unacknowledged Remove');}};
 documents=[b];const ticket=store.queueDocument(a.key,a,'remove',{rollback(){rollbacks++;documents=[a,b];return true;}});
 assert.equal((await store.flush()).ok,false);assert.equal((await ticket.committed).uncertain,true);assert.equal(rollbacks,0);
 assert.equal(f.server.get('a').deleted,boundary==='after');assert.equal(store.status(a.key).error.code,'uncertain');
 assert.deepEqual(store.snapshotForExport().pendingRemovals,['a']);
 store.queueDocument(b.key,b);assert.equal((await store.flush()).ok,false);assert.equal(f.server.get('independent').document.key,b.key);
 assert.equal(f.calls.filter(call=>call.body?.commands?.some(command=>command.action==='delete')).length,1);
 const barrier=store.acquireBarrier('uncertain-close');assert.equal((await store.discardPending(barrier)).error.code,'uncertain');store.releaseBarrier(barrier);
 assert.equal((await store.retry(a.key)).ok,true);assert.equal(f.server.get('a').deleted,true);assert.equal(f.server.get('a').token.revision,2);
 assert.equal(rollbacks,0);assert.equal(store.status().unsaved,0);
});

test('acknowledged structural peer cannot be rolled back when a newer group member conflicts',async t=>{
 const f=await fixture(t);const {adapter}=await f.client.initializeServer();let once=true;
 f.control.after=body=>{if(body?.protocolVersion===2&&once){once=false;throw Error('lost atomic group');}};
 const a={key:'a',identity:doc(),kind:'remove',generation:1},b={key:'b',identity:doc('b'),kind:'update',generation:2};assert.equal((await adapter.write(adapter.prepareChanges([a,b]))).uncertain,true);
 const current=f.server.get('b');f.server.commit({protocolVersion:1,epoch:current.token.epoch,key:'b',expected:current.token,receiptKey:'external-edit',action:'put',document:{...doc('b'),title:'Other writer'}});
 const result=await adapter.write(adapter.prepareChanges([a,{...b,generation:3,identity:{...doc('b'),title:'Own later'}}]));assert.equal(result.uncertain,true);assert.equal(f.server.get('a').deleted,true);assert.equal(f.server.get('a').token.revision,2);assert.equal(f.server.get('b').document.title,'Other writer');
});

test('normalized non-string source cue identity retains opaque metadata',async t=>{
 const raw=doc();raw.segments[0].id=123;raw.segments[0].opaque={keep:true};
 const f=await fixture(t,{seed:[raw],validate:require('../reader/core.js').validate});
 const result=await f.client.initializeServer();assert.equal(result.loaded.documents[0].segments[0].id,'segment-1');assert.deepEqual(result.loaded.documents[0].segments[0].opaque,{keep:true});
});

test('real canonical byte estimates pack ten 2MiB documents into bounded independent writes', async t => {
 const f=await fixture(t);const {adapter,loaded}=await f.client.initializeServer(),documents=loaded.documents;
 const store=legacyModule.create({adapter,getDocuments:()=>documents});documents.push(...Array.from({length:9},(_,index)=>doc('large-'+index)));
 for(const document of documents){document.unknown.large='x'.repeat(2*1024*1024);store.queueDocument(document.key,document);}
 assert.equal((await store.flush()).ok,true);assert.equal(store.status().unsaved,0);
 const calls=f.calls.filter(call=>call.body?.protocolVersion===2);
 assert.deepEqual(calls.map(call=>call.body.commands.length),[7,3]);
 for(const call of calls)assert.ok(Buffer.byteLength(call.raw)<=adapter.maxBatchBytes);
 for(const document of documents)assert.deepEqual(f.server.get(document.key).document,document);
 const reloaded=await f.client.initializeServer();assert.deepEqual(reloaded.loaded.documents,documents);
});

test('canonical preflight detects exact UTF-8 request bytes, individual document limits, and unsent atomic overflow', async t => {
 const f=await fixture(t);const {adapter,loaded}=await f.client.initializeServer(),documents=loaded.documents,store=legacyModule.create({adapter,getDocuments:()=>documents});
 const document={...doc('measured'),unknown:{text:'雪 😀 \\" \\n'}},change={key:document.key,identity:document,kind:'update',generation:1};
 const expected=adapter.estimateBatchBytes([change]);assert.equal((await adapter.write(adapter.prepareChanges([change]))).ok,true);
 assert.equal(expected,Buffer.byteLength(f.calls.find(call=>call.body?.protocolVersion===2).raw));
 const proposed=Array.from({length:9},(_,index)=>({...doc('atomic-'+index),unknown:{large:'x'.repeat(2*1024*1024)}}));
 const before=f.calls.length,rejected=store.preflightDocuments(proposed.map(identity=>({key:identity.key,identity})));
 assert.equal(rejected.ok,false);assert.equal(rejected.error.code,'atomic_batch_too_large');assert.equal(rejected.error.retryable,false);
 assert.equal(f.calls.length,before);assert.equal(documents.length,1);assert.equal(store.status().unsaved,0);
 const oversized=documents[0];oversized.unknown.large='x'.repeat(8*1024*1024);
 const ticket=store.queueDocument(oversized.key,oversized),receipt=await ticket.committed;
 assert.equal(receipt.error.code,'document_too_large');assert.equal(receipt.error.retryable,false);assert.equal(store.status().unsaved,1);
 assert.equal(store.snapshotForExport().documents[0].unknown.large,oversized.unknown.large);assert.equal((await store.flush()).ok,false);
 assert.equal(f.calls.length,before);assert.equal(f.server.get('a').document.unknown.large,undefined);
});

test('API-only canonical namespace survives reopen and is separate from library epoch',async t=>{
 const f=await fixture(t,{seed:[]});assert.ok(f.server.describe().binding.mediaLibraryIdentity);
 const epoch=f.server.describe().epoch;
 f.server.commit({protocolVersion:1,epoch,key:'api',action:'put',expected:null,receiptKey:'namespace-test',document:doc('api')});
 const identity=f.server.describe().binding.mediaLibraryIdentity;assert.notEqual(identity,epoch);
 assert.equal((await f.client.initializeServer()).loaded.documents[0].key,'api');
});

test('private capabilities fence old library writes after identity or capability change',async t=>{
 let identity='private-owner:library-a';const allowed=new Set(['libraryRead','libraryWrite']);
 globalThis.CoconutClientCapabilities={identity:()=>identity,allows:name=>allowed.has(name)};t.after(()=>{delete globalThis.CoconutClientCapabilities;});
 const f=await fixture(t);
 await f.client.request();const calls=f.calls.length;identity='different-owner:library-a';
 await assert.rejects(f.client.request('/batch',{protocolVersion:2}),error=>error.code==='connection_changed');assert.equal(f.calls.length,calls);
 identity='private-owner:library-a';allowed.delete('libraryWrite');await assert.rejects(f.client.request('/batch',{}),error=>error.code==='connection_changed');assert.equal(f.calls.length,calls);
});

test('canonical late response cannot apply after connection identity changes',async t=>{
 let identity='owner:library';globalThis.CoconutClientCapabilities={identity:()=>identity,generation:1,allows:()=>true};t.after(()=>{delete globalThis.CoconutClientCapabilities;});
 const f=await fixture(t);let release,started;const gate=new Promise(r=>release=r),ready=new Promise(r=>started=r);f.control.after=async()=>{started();await gate;};
 const pending=f.client.request();await ready;identity='other-owner:library';globalThis.CoconutClientCapabilities.generation++;release();await assert.rejects(pending,error=>error.code==='connection_changed');
});

test('a remote browser missing its capability module cannot read or mutate canonical state',async t=>{
 globalThis.location={hostname:'reader.example.test'};t.after(()=>{delete globalThis.location;});
 const f=await fixture(t);await assert.rejects(f.client.request(),error=>error.code==='unsupported');assert.equal(f.calls.length,0);
});

test('a saved review can advance the canonical token without resaving user data',async t=>{
 const f=await fixture(t);
 const {adapter,loaded}=await f.client.initializeServer();
 const original=loaded.documents[0],record=f.server.get('a');
 f.server.commit({protocolVersion:1,epoch:record.token.epoch,key:'a',receiptKey:'review-delta',action:'put',expected:record.token,
  document:{...record.document,reading_review:{job_id:'fixture'}}});
 let adopted;
 assert.equal(await adapter.adoptReadingReview(original,()=>false),false);
 assert.equal(await adapter.adoptReadingReview(original,(next,advance)=>{adopted=next;advance();return true;}),true);
 assert.equal(adopted.reading_review.job_id,'fixture');
 const outcome=await adapter.write(adapter.prepareChanges([{key:'a',identity:{...adopted,notes:{cue:'after review'}},kind:'update',generation:1}]));
 assert.equal(outcome.ok,true);
 assert.equal(f.server.get('a').document.notes.cue,'after review');
 assert.equal(f.server.get('a').document.reading_review.job_id,'fixture');
 assert.equal(await adapter.adoptReadingReview(original,()=>assert.fail('personal data differed')),false);
});
