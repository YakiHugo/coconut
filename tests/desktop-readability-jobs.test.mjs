import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {createReadabilityJobs} from '../desktop/readability-jobs.mjs';
import {startBridge} from '../desktop/server.mjs';
const document=()=>({schema_version:1,key:'interview',title:'访谈',language:'zh',segments:[{id:'one',start:0,end:2,text:'我们开始吧',speaker:null}],provenance:{kind:'automatic_subtitles'}});
const wait=async(fn)=>{for(let i=0;i<200;i++){const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,5));}assert.fail('Job did not settle');};
async function fixture(t,runWorker){const directory=await mkdtemp(path.join(tmpdir(),'coconut-resource-jobs-'));t.after(()=>rm(directory,{recursive:true,force:true}));const model=path.join(directory,'model.onnx');await writeFile(model,'authored model placeholder');const options={directory,python:process.execPath,punctuationModel:model,segmentationModel:model,embeddingModel:model,runWorker};return {directory,options};}
const stream=bytes=>Object.assign(Readable.from([bytes]),{headers:{'content-type':'application/octet-stream','content-length':String(bytes.length)}});
test('durable jobs select only missing stages; audio upload gates voices, source remains unchanged, restart retains result',async t=>{
 let calls=0;const f=await fixture(t,async({document:doc,steps,media})=>{calls++;assert.deepEqual(steps,['punctuation','speakers']);assert.equal((await readFile(media)).toString(),'authored-audio');doc.segments[0].original_text=doc.segments[0].text;doc.segments[0].text+='。';doc.segments[0].speaker='说话人 1';doc.provenance.punctuation_method='local-reading-v1';doc.provenance.speaker_method='recording-acoustic-v1';return doc;});
 let service=await createReadabilityJobs(f.options);t.after(()=>service.shutdown());
 const input={protocolVersion:1,operation_id:randomUUID(),document:document(),media:{identity:'media:one',name:'source.m4a',size:14}};
 const job=await service.create(input);assert.equal(job.state,'awaiting_media');assert.equal(calls,0);assert.deepEqual(await service.create(input),job);
 await assert.rejects(service.create({...input,document:{...input.document,title:'different'}}),/另一份/);
 await service.upload(job.id,stream(Buffer.from('authored-audio')));
 await wait(()=>service.get(job.id).state==='ready');assert.equal(calls,1);
 const ready=await service.result(job.id);assert.equal(ready.input.segments[0].text,'我们开始吧');assert.equal(ready.result.segments[0].text,'我们开始吧。');assert.equal(input.document.segments[0].text,'我们开始吧');
 await assert.rejects(service.upload(job.id,stream(Buffer.from('different-data'))),/不一致/);
 await service.shutdown();service=await createReadabilityJobs(f.options);assert.equal((await service.result(job.id)).result.segments[0].speaker,'说话人 1');assert.equal(calls,1);
});
test('punctuation-only job needs no audio or ASR; failures can retry and running cancellation keeps source',async t=>{
 let calls=0,started;const f=await fixture(t,async({document:doc,signal})=>{calls++;if(calls===1)throw Error('authored failure');if(calls===3)return new Promise((resolve,reject)=>{started=true;signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true});});doc.segments[0].text+='。';return doc;});const service=await createReadabilityJobs(f.options);t.after(()=>service.shutdown());
 const input={protocolVersion:1,operation_id:randomUUID(),document:document()};const job=await service.create(input);assert.deepEqual(job.steps,['punctuation']);await wait(()=>service.get(job.id).state==='failed');await service.action(job.id,'retry');await wait(()=>service.get(job.id).state==='ready');
 const second=await service.create({...input,operation_id:randomUUID()});await wait(()=>started);await service.action(second.id,'cancel');await wait(()=>service.get(second.id).state==='cancelled');await assert.rejects(service.result(second.id),/尚未完成/);
});
test('HTTP protocol requires reader origin, keeps resource upload separate, and exposes recoverable job/result routes',async t=>{
 const f=await fixture(t,async({document:doc})=>({...doc,segments:doc.segments.map(c=>({...c,text:c.text+'。'}))}));const jobs=await createReadabilityJobs(f.options);const server=await startBridge({port:0,readabilityJobs:jobs});t.after(()=>server.shutdown());const origin='http://127.0.0.1:'+server.address().port;
 const send=(route,data,headers={})=>fetch(origin+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
 assert.equal((await fetch(origin+'/api/v1/readability/capabilities')).status,200);
 const input={protocolVersion:1,operation_id:randomUUID(),document:document()};assert.equal((await send('/api/v1/readability/jobs',input,{Origin:'https://evil.test'})).status,403);
 const response=await send('/api/v1/readability/jobs',input);assert.equal(response.status,201);const {job}=await response.json();await wait(()=>jobs.get(job.id).state==='ready');
 const result=await (await fetch(origin+'/api/v1/readability/jobs/'+job.id+'/result')).json();assert.equal(result.job.result.segments[0].text,'我们开始吧。');assert.equal((await (await fetch(origin+'/api/v1/readability/jobs?key=interview')).json()).jobs.length,1);
 const audioInput={...input,operation_id:randomUUID(),media:{identity:'audio:one',name:'source.m4a',size:14}};
 const audioJob=(await (await send('/api/v1/readability/jobs',audioInput)).json()).job;
 const uploaded=await fetch(origin+'/api/v1/readability/jobs/'+audioJob.id+'/media',{method:'POST',headers:{Origin:origin,'Content-Type':'application/octet-stream'},body:Buffer.from('authored-audio')});assert.equal(uploaded.status,200);
 const route=origin+'/api/v1/readability/jobs/'+audioJob.id+'/media',partial=await fetch(route,{headers:{Range:'bytes=2-6'}});assert.equal(partial.status,206);assert.equal(partial.headers.get('content-range'),'bytes 2-6/14');assert.equal(await partial.text(),'thore');
 const head=await fetch(route,{method:'HEAD'});assert.equal(head.headers.get('content-length'),'14');assert.equal((await head.arrayBuffer()).byteLength,0);
 const invalidRange=await fetch(route,{headers:{Range:'bytes=99-100'}});
 assert.equal(invalidRange.status,416);
 assert.equal(invalidRange.headers.get('content-range'),'bytes */14');
});

test('speaker processing can use verified saved media directly without a browser upload',async t=>{
 const input=document(),fingerprint='a'.repeat(64),binding='fixture-binding';
 let reads=0;
 const f=await fixture(t,async({document:doc,media,steps})=>{
  assert.equal(media,path.join(f.directory,'saved-media'));
  assert.deepEqual(steps,['punctuation','speakers']);
  doc.segments[0].text+='。';
  doc.segments[0].speaker='说话人 1';
  return doc;
 });
 const service=await createReadabilityJobs({...f.options,libraryStore:{get:()=>({document:input})},sourceMediaStore:{
  owner:()=>({binding}),async localInput(key,requestedBinding,sha256){
   assert.equal(key,input.key);assert.equal(requestedBinding,binding);assert.equal(sha256,fingerprint);
   reads++;
   return {path:path.join(f.directory,'saved-media')};
  }
 }});
 t.after(()=>service.shutdown());
 const command={protocolVersion:1,operation_id:randomUUID(),document:input,saved_media:fingerprint};
 const job=await service.create(command);
 assert.equal(job.needsMedia,false);
 assert.equal(job.mediaIdentity,'source-media-sha256:'+fingerprint);
 await wait(()=>service.get(job.id).state==='ready');
 assert.equal(reads,3);
 await assert.rejects(service.create({...command,operation_id:randomUUID(),document:{...input,segments:[{...input.segments[0],text:'改稿'}]}}),/原稿已变化/);
});

test('speaker reruns pass only a bounded participant count to the local CLI', {skip:process.platform==='win32'},async t=>{
 const f=await fixture(t),python=path.join(f.directory,'record-args.cjs');
 await writeFile(python,`#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2),input=args[3],output=args[args.indexOf('-o')+1];
fs.writeFileSync(input+'.argv',JSON.stringify(args));
fs.copyFileSync(input,output);
`,{mode:0o700});
 let canonical=document();
 const service=await createReadabilityJobs({...f.options,python,libraryStore:{get:()=>({document:canonical})}});
 t.after(()=>service.shutdown());
 async function argumentsFor(doc,audio=true){
  const job=await service.create({protocolVersion:1,operation_id:randomUUID(),document:doc,
   ...(audio?{media:{identity:'audio:one',name:'one.wav',size:1}}:{})});
  if(audio)await service.upload(job.id,stream(Buffer.from('a')));
  await wait(()=>service.get(job.id).state==='ready');
  const args=JSON.parse(await readFile(path.join(f.directory,job.id,'input.json.argv'),'utf8'));
  const index=args.indexOf('--speaker-count');
  return index<0?null:args[index+1];
 }
 for(const count of [1,32,0,33,1.5,'2']){
  assert.equal(await argumentsFor({...document(),speaker_identity_evidence:{expected_speakers:count}}),
   [1,32].includes(count)?String(count):null);
 }
 canonical={...document(),speaker_identity_evidence:{expected_speakers:3}};
 assert.equal(await argumentsFor(document()),'3');
 assert.equal(await argumentsFor({...document(),segments:[{...document().segments[0],text:'另一期节目'}]}),null);
 assert.equal(await argumentsFor(canonical,false),null);
});

test('retry checks active document conflict and shutdown waits for in-flight upload before closing',async t=>{
 let failOnce=true;
 const f=await fixture(t,async({document:doc})=>{
  if(failOnce){failOnce=false;throw Error('first failure');}
  return {...doc,segments:doc.segments.map(c=>({...c,text:c.text+'。'}))};
 });
 const service=await createReadabilityJobs(f.options);
 t.after(()=>service.shutdown());
 const first=await service.create({protocolVersion:1,operation_id:randomUUID(),document:document()});
 await wait(()=>service.get(first.id).state==='failed');
 // Create a second active job on the same document (awaiting_media) and ensure retry of first is rejected with 409.
 const active=await service.create({protocolVersion:1,operation_id:randomUUID(),document:document(),media:{identity:'media:two',name:'source.m4a',size:14}});
 assert.equal(active.state,'awaiting_media');
 await assert.rejects(service.action(first.id,'retry'),error=>error.status===409&&/已有整理任务/.test(error.message));
 // Start an upload that yields a chunk, then trigger shutdown() mid-upload.
 let releaseChunk;
 const chunkGate=new Promise(resolve=>{releaseChunk=resolve;});
 const slowStream=Object.assign(Readable.from((async function*(){
  yield Buffer.from('authored');
  await chunkGate;
  yield Buffer.from('-audio');
 })()),{headers:{'content-type':'application/octet-stream','content-length':'14'}});
 const uploading=service.upload(active.id,slowStream);
 const uploadRejected=assert.rejects(uploading,/已取消|已关闭/);
 const stopping=service.shutdown();
 releaseChunk();
 await Promise.all([stopping,uploadRejected]);
});
