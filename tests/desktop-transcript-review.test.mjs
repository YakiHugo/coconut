import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createTranscriptReviewer} from '../server/transcript-review.mjs';
import {createReviewProviders} from '../server/review-providers.mjs';
const doc=()=>({key:'recording',title:'对话刘元',segments:[{id:'a',start:0,end:1,text:'刘源',speaker:null}]});
test('completed batches resume without another model request; changed context uses separate work',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'coconut-review-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const d=doc();d.segments=Array.from({length:90},(_,i)=>({id:String(i),start:i,end:i+1,text:'一段话。'.repeat(20),speaker:null}));
 let calls=0,fail=true;const providers={structured:async()=>{calls++;if(calls===2&&fail)throw Error('interrupted');return {edits:[],issues:[]};}};
 const reviewer=createTranscriptReviewer({providers});await assert.rejects(reviewer.review(d,{directory}),/interrupted/);fail=false;
 await reviewer.review(d,{directory});assert.equal(calls,3);await reviewer.review(d,{directory});assert.equal(calls,3);
 await reviewer.review({...d,title:'第二期'},{directory});assert.equal(calls,5);
});
test('Kimi runs a no-tools profile with private input and rejects tool messages',async()=>{
 let calls=0,tool=false;
 const adapter=createReviewProviders({findKimi:async()=>'/kimi',run:async(binary,args,options)=>{
  calls++;if(args.includes('--help'))return {code:0,stdout:'--agent-file --skills-dir --output-format --prompt'};
  const file=args[args.indexOf('--agent-file')+1],profile=await readFile(file,'utf8');assert.match(profile,/tools: \[\]/);assert.match(profile,/subagents: \[\]/);assert.ok(profile.includes('private transcript'));assert.ok(!args.join(' ').includes('private transcript'));assert.equal(options.cwd,path.dirname(file));
  return {code:0,stdout:JSON.stringify(tool?{role:'assistant',tool_calls:[{}],content:'{}'}:{role:'assistant',content:'{"edits":[],"issues":[]}'})};
 }});
 assert.deepEqual(await adapter.structured('kimi','private transcript',{},'instruction'),{edits:[],issues:[]});tool=true;
 await assert.rejects(adapter.structured('kimi','private transcript',{},'instruction'),/工具/);assert.equal(calls,4);
});

test('Claude review uses the existing Claude Code provider and its exclusive CLI session',async()=>{
 let active=false;
 const signal=new AbortController().signal,schema={type:'object'},response={edits:[],issues:[],joins:[],headings:[]};
 const adapter=createReviewProviders({codex:{
  status(provider,options){assert.equal(provider,'claude');assert.equal(options.signal,signal);return {ready:true};},
  async exclusive(task){active=true;try{return await task();}finally{active=false;}},
  async structured(provider,input,format,instruction,options){
   assert.equal(active,true);assert.equal(provider,'claude');assert.equal(input,'Authored source');
   assert.equal(format,schema);assert.equal(instruction,'Review the transcript');
   assert.deepEqual(options,{signal,model:'sonnet'});return response;
  }
 }});
 assert.deepEqual(await adapter.status('claude',{signal}),{ready:true});
 assert.deepEqual(await adapter.structured('claude','Authored source',schema,'Review the transcript',{signal,model:'sonnet'}),response);
});

test('reviewReading runs independent batches with bounded concurrency and preserves batch order',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'coconut-review-parallel-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const d={key:'parallel',title:'并发测试',segments:Array.from({length:120},(_,i)=>({id:`c${i}`,start:i*2,end:i*2+1,text:'这是一段用于验证并发精校的句子。'.repeat(12),speaker:null}))};
 let active=0,maxActive=0;
 const providers={structured:async(_provider,input)=>{
  active++;maxActive=Math.max(maxActive,active);
  const parsed=JSON.parse(input),firstId=parsed.target_ids[0];
  await new Promise(resolve=>setTimeout(resolve,firstId==='c0'?30:5));
  active--;
  return {edits:[],issues:[{cue_id:firstId,reason:'checked-'+firstId}],headings:[],joins:[]};
 }};
 const reviewer=createTranscriptReviewer({providers});
 const {reading_review}=await reviewer.reviewReading(d,{directory,provider:'kimi',concurrency:3});
 assert.ok(reading_review.batches>=3);
 assert.ok(maxActive>=2&&maxActive<=3,'expected bounded concurrency between 2 and 3, got '+maxActive);
 const expectedOrder=reading_review.issues.map(item=>Number(item.cue_id.slice(1)));
 assert.deepEqual(expectedOrder,[...expectedOrder].sort((a,b)=>a-b));
});
