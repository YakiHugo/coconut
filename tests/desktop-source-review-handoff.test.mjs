import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createLibraryStore} from '../desktop/library-store.mjs';
import {createSourceMediaStore} from '../desktop/source-media.mjs';
import {createSourceJobs} from '../desktop/source-jobs.mjs';
import {createTranscriptReviewJobs} from '../desktop/transcript-review-jobs.mjs';
import {createTranscriptReviewer} from '../desktop/transcript-review.mjs';
import R from '../shared/transcript-review.js';

const episode={title:'Authored episode',source_url:'https://example.test/ep',
 podcast_source:{feed_url:'https://example.test/feed',episode_id:'f'.repeat(64),media_url:'https://example.test/ep.mp3',media_kind:'audio'}};
const transcript={...episode,segments:[{id:'a',start:0,end:1,text:'Author words.'}],provenance:{kind:'publisher_transcript'}};
const until=async get=>{
 for(let i=0;i<200;i++){const value=await get();if(value)return value;await delay(5);}
 throw Error('Timed out');
};
async function fixture(t,{captions=async()=>({status:'ready',document:transcript}),onReview,offline=false}={}){
 const root=await mkdtemp(path.join(tmpdir(),'coconut-review-handoff-'));
 const library=await createLibraryStore({directory:path.join(root,'library')});
 const commit=document=>library.commit({protocolVersion:1,epoch:library.describe().epoch,key:document.key,
  receiptKey:randomUUID(),expected:library.get(document.key)?.token||null,action:'put',document});
 const seed=key=>commit({...episode,key,project_kind:'audio_only',segments:[],project_note:'private project note'});
 seed('episode');
 const media=await createSourceMediaStore({directory:path.join(root,'media'),libraryStore:library});
 const calls=[],events=[];
 let runs=0,source,reviews;
 const reviewer=createTranscriptReviewer({providers:{structured:async(provider,input,_schema,_prompt,options)=>{
  calls.push({provider,input});
  await onReview?.(options.signal,calls.length);
  return {edits:[],issues:[],headings:[],joins:[]};
 }}});
 const open=async()=>{
  reviews=await createTranscriptReviewJobs({directory:path.join(root,'review'),libraryStore:library,reviewer});
  reviews.subscribe(event=>events.push(event));
  source=await createSourceJobs({directory:path.join(root,'source'),libraryStore:library,mediaStore:media,
   reviewJobs:offline?null:reviews,reviewProvider:'codex',reviewer,
   podcastSources:{importEpisode:captions,downloadMedia:async()=>({type:'audio/mpeg',body:Buffer.from('ID3 authored')})},
   transcriber:{profile:{backend:'qwen-mlx'},status:async()=>({available:true,local_only:true,model_download:false}),
    run:async({workDirectory})=>{runs++;await writeFile(path.join(workDirectory,'result.json'),
     JSON.stringify({title:episode.title,segments:[{id:'a',start:0,end:1,text:'Local words.'}]}));}}});
 };
 const stop=async()=>{await source.shutdown();await reviews.shutdown();};
 await open();
 t.after(async()=>{await stop();await media.shutdown();library.close();await rm(root,{recursive:true,force:true});});
 const request=(key='episode',provider='kimi')=>({protocolVersion:1,libraryId:library.describe().epoch,key,source:media.owner(key).source,
  operation_id:randomUUID(),consent:true,after_transcription_review:provider});
 return {calls,events,commit,seed,request,get runs(){return runs;},get source(){return source;},get reviews(){return reviews;},
  acquire:(...args)=>source.acquire(request(...args)),document:(key='episode')=>library.get(key).document,
  async restart(edit){
   await stop();
   offline=false;
   if(edit){
    const a=new DatabaseSync(path.join(root,'source','source-jobs.sqlite')),b=new DatabaseSync(path.join(root,'review','review.sqlite'));
    try{edit(a,b);}finally{a.close();b.close();}
   }
   await open();
  }};
}

for(const mode of ['captions','transcribe','download_transcribe'])test('background review follows published '+mode+' without a client',async t=>{
 const f=await fixture(t,{captions:mode==='captions'?undefined:async()=>({status:'author_captions_absent'})});
 if(mode==='download_transcribe'){
  await f.source.create({...f.request(),kind:mode,saveResult:true,localOnly:true,acquisitionMode:'incremental-experimental-v1'});
 }else await f.acquire();
 const review=await until(()=>f.document().reading_review);
 const saved=f.document(),job=await f.source.get(review.job_id);
 assert.equal(job.kind,mode);
 assert.equal(job.state,'ready');
 assert.equal(job.reviewHandoff.state,'submitted');
 assert.equal(review.job_id,saved.source_workflow_job);
 assert.equal(saved.project_note,'private project note');
 assert.equal(f.runs,mode==='captions'?0:1);
 assert.equal(f.calls.length,1);
 assert.equal(f.calls[0].provider,'kimi');
 assert.ok(!f.calls[0].input.includes(saved.project_note));
 assert.ok(f.events.some(event=>event.type==='document'&&event.key===saved.key));
 assert.ok(f.events.some(event=>event.type==='review-job'&&event.state==='applied'));
 const duplicate={protocolVersion:1,consent:true,key:saved.key,kind:'reading',operation_id:job.id,provider:'kimi',source_signature:R.signature(saved)};
 assert.equal(f.reviews.create(duplicate).state,'applied');
 assert.throws(()=>f.reviews.create({...duplicate,provider:'codex'}),/另一份校对请求/);
 // Simulate stopping just after the second queue accepted the request.
 await f.restart(db=>db.prepare("UPDATE review_handoffs SET state='pending' WHERE job_id=?").run(job.id));
 assert.equal((await f.source.get(job.id)).reviewHandoff.state,'submitted');
 assert.equal(f.reviews.list(saved.key).length,1);
 assert.equal(f.calls.length,1);
});

test('unchecked acquisition cannot inherit a CLI default or gain a new authorization by reuse',async t=>{
 const f=await fixture(t,{captions:async()=>({status:'language_required',languages:['zh']})});
 const [,caption]=await f.acquire('episode',false);
 await until(async()=>(await f.source.get(caption.id)).state==='language_required');
 await assert.rejects(f.acquire(),/精校选择不同/);
 assert.equal((await f.source.get(caption.id)).readingReviewProvider,undefined);
 assert.equal(f.calls.length,0);
});

test('an unchecked published transcript never invokes the configured default provider',async t=>{
 const f=await fixture(t,{captions:async()=>({status:'author_captions_absent'})});
 await f.acquire('episode',false);
 await until(()=>f.document().segments.length);
 await f.restart();
 assert.equal(f.runs,1);
 assert.equal(f.calls.length,0);
 assert.equal(f.reviews.list('episode').length,0);
});

for(const changed of [false,true])test('startup finishes only a pending handoff for the published source, changed='+changed,async t=>{
 const f=await fixture(t,{offline:true});
 const [,caption]=await f.acquire();
 await until(async()=>(await f.source.get(caption.id)).state==='ready');
 const current=f.document();
 f.commit({...current,project_note:'post-publication note',...(changed?{segments:[{...current.segments[0],text:'Human revision.'}]}:{})});
 await f.restart(db=>{
  // Crash between the library commit and accepting the CLI job.
  db.prepare("UPDATE review_handoffs SET state='pending',error=NULL WHERE job_id=?").run(caption.id);
  db.prepare("UPDATE jobs SET state='running',document_revision=NULL WHERE id=?").run(caption.id);
 });
 const recovered=await f.source.get(caption.id);
 assert.equal(recovered.state,'ready');
 assert.equal(recovered.reviewHandoff.state,changed?'failed':'submitted');
 if(changed){
  assert.match(recovered.reviewHandoff.error,/已变化/);
  assert.equal(f.calls.length,0);
 }else{
  await until(()=>f.document().reading_review);
  assert.equal(f.calls.length,1);
  assert.ok(!f.calls[0].input.includes('post-publication note'));
 }
 assert.equal(f.document().project_note,'post-publication note');
});

test('failed submission leaves the base manuscript readable and old receipts cannot trigger a new request',async t=>{
 const f=await fixture(t,{offline:true});
 const [,caption]=await f.acquire();
 await until(async()=>(await f.source.get(caption.id)).state==='ready');
 assert.equal(f.document().segments[0].text,'Author words.');
 assert.equal((await f.source.get(caption.id)).reviewHandoff.state,'failed');
 await f.restart(db=>db.exec('DELETE FROM review_handoffs'));
 assert.equal(f.reviews.list('episode').length,0);
 assert.equal((await f.source.get(caption.id)).reviewHandoff,undefined);
});

for(const change of ['title','media'])test('queued review blocks changed '+change+' before sending',async t=>{
 const gate=Promise.withResolvers();
 const f=await fixture(t,{onReview:async signal=>Promise.race([gate.promise,new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))])});
 await f.acquire();
 await until(()=>f.calls.length);
 f.seed('other');
 const [,caption]=await f.acquire('other');
 await until(()=>f.reviews.list('other')[0]?.state==='queued');
 const original=f.document('other');
 const patch=change==='title'?{title:'Manual change'}:{podcast_source:{...original.podcast_source,media_url:'https://example.test/replaced.mp3'}};
 f.commit({...original,...patch});
 gate.resolve();
 await until(()=>f.reviews.get(caption.id).state==='failed');
 assert.equal(f.calls.length,1);
 assert.equal(f.document('other').reading_review,undefined);
 for(const [field,value] of Object.entries(patch))assert.deepEqual(f.document('other')[field],value);
 await assert.rejects(f.reviews.action(caption.id,'retry'),/已变化/);
});

test('cancelled review survives replay, manual resumption does not repeat ASR',async t=>{
 const f=await fixture(t,{captions:async()=>({status:'author_captions_absent'}),
  onReview:async(signal,n)=>{if(n===1)await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));}});
 await f.acquire();
 await until(()=>f.calls.length);
 const id=f.document().source_workflow_job;
 await f.reviews.action(id,'cancel');
 await f.restart(db=>db.prepare("UPDATE review_handoffs SET state='pending' WHERE job_id=?").run(id));
 assert.equal(f.reviews.get(id).state,'cancelled');
 assert.equal(f.calls.length,1);
 await f.reviews.action(id,'retry');
 await until(()=>f.reviews.get(id).state==='applied');
 assert.equal(f.calls.length,2);
 assert.equal(f.runs,1);
});

test('terminal review history never occupies active review capacity',async t=>{
 const f=await fixture(t);
 await f.acquire();
 await until(()=>f.document().reading_review);
 await f.restart((_db,reviews)=>{
  const copy=reviews.prepare("INSERT INTO jobs SELECT ?,document_key,binding,digest,request,'applied',phase,error,created FROM jobs LIMIT 1");
  for(let i=0;i<256;i++)copy.run(randomUUID());
 });
 const job=f.reviews.create({protocolVersion:1,consent:true,key:'episode',operation_id:randomUUID(),
  kind:'reading',source_signature:R.signature(f.document()),provider:'claude'});
 await until(()=>f.reviews.get(job.id).state==='applied');
 assert.deepEqual(f.calls.map(call=>call.provider),['kimi','claude']);
});
