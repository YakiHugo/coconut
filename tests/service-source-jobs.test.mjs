import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Readable} from 'node:stream';
import {createLibraryStore} from '../desktop/library-store.mjs';
import {createSourceMediaStore} from '../desktop/source-media.mjs';
import {createSourceJobs} from '../desktop/source-jobs.mjs';
import {PublicSourceError,createPublicFetcher} from '../desktop/public-http.mjs';
import {createPodcastSources} from '../desktop/podcast-sources.mjs';
import {EventEmitter} from 'node:events';
import {createVideoAudioService,VideoSourceError} from '../desktop/video-audio-service.mjs';
import {startService} from '../server/main.mjs';
import {createTranscriptReviewer} from '../desktop/transcript-review.mjs';
const doc={key:'server-podcast',title:'Authored episode',source_url:'https://example.test/episode',project_kind:'audio_only',podcast_source:{kind:'direct_media',media_url:'https://example.test/audio.mp3',media_kind:'audio'},segments:[]};
const videoDoc={key:doc.key,title:'Authored video',source_url:'https://www.youtube.com/watch?v=abcdefghijk',segments:[{id:'one',start:0,end:1,text:'原文'}]};
function commit(library,document,action='put'){return library.commit({protocolVersion:1,epoch:library.describe().epoch,key:document.key,receiptKey:randomUUID(),expected:library.get(document.key)?.token||null,action,...(action==='put'?{document}:{})});}
const missing=()=>Object.assign(Error('not found'),{taskCode:'ingestion_operation_not_found'});
async function until(fn,predicate){for(let attempt=0;attempt<100;attempt++){const value=await fn();if(predicate(value))return value;await delay(10);}throw Error('Timed out');}
async function fixture(t,{download,transcriber,reviewer,reviewProvider,videoAudioService,captionService,cleanReadingJobs,importEpisode}={}){
 const directory=await mkdtemp(path.join(tmpdir(),'coconut-source-jobs-'));
 const library=await createLibraryStore({directory});commit(library,doc);
 const media=await createSourceMediaStore({directory:path.join(directory,'media'),libraryStore:library});
 let calls=0;const podcastSources={importEpisode,downloadMedia:async(request,options)=>{calls++;return download?download(request,options):{body:Buffer.from('ID3 authored media'),type:'audio/mpeg'};}};
 transcriber??={profile:{backend:'authored'},status:async()=>({available:true}),run:async({workDirectory})=>{await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({schema_version:1,title:'Authored',segments:[{id:'a',start:0,end:1,text:'Authored'}]}));}};
 const options={directory:path.join(directory,'jobs'),libraryStore:library,mediaStore:media,podcastSources,videoAudioService,captionService,cleanReadingJobs,transcriber,reviewer,reviewProvider};let jobs=await createSourceJobs(options);
 t.after(async()=>{await jobs.shutdown();await media.shutdown();library.close();await rm(directory,{recursive:true,force:true});});
 const create=(kind,extra={})=>jobs.create({protocolVersion:1,operation_id:randomUUID(),libraryId:library.describe().epoch,key:doc.key,source:media.owner(doc.key).source,kind,consent:true,...extra});
 const acquire=(extra={})=>jobs.acquire({protocolVersion:1,operation_id:randomUUID(),libraryId:library.describe().epoch,key:doc.key,source:media.owner(doc.key).source,consent:true,...extra});
 return {directory,library,media,create,acquire,transcriber,options,get jobs(){return jobs;},get calls(){return calls;},async restart(){await jobs.shutdown();jobs=await createSourceJobs(options);}};
}
test('download persists directly on the server, deduplicates concurrent browsers and survives restart',async t=>{
 const f=await fixture(t);assert.equal(f.calls,0);const [a,b]=await Promise.all([f.create('download'),f.create('download')]);assert.equal(a.id,b.id);
 await until(()=>f.jobs.get(a.id),j=>j.state==='ready');const receipt=await f.media.read(doc.key);assert.equal(receipt.type,'audio/mpeg');assert.equal(f.calls,1);
 await f.restart();assert.equal((await f.jobs.list(doc.key))[0].id,a.id);assert.equal((await f.create('download')).id,a.id);assert.equal(f.calls,1);assert.deepEqual(await f.media.read(doc.key),receipt);
});
test('download persists bounded live byte progress and always saves final counters across restart',async t=>{
 let now=1000000;t.mock.method(Date,'now',()=>now);
 let onProgress,finish;
 const f=await fixture(t,{download:async(_request,options)=>{
  onProgress=options.onProgress;
  return new Promise(resolve=>{finish=resolve;});
 }});
 const job=await f.create('download');
 assert.deepEqual(JSON.parse((await f.jobs.get(job.id)).phase),{phase:'resolve'});
 await until(()=>onProgress,Boolean);
 onProgress({receivedBytes:0,totalBytes:100,url:'must not persist'});
 assert.deepEqual(JSON.parse((await f.jobs.get(job.id)).phase),{phase:'download',receivedBytes:0,totalBytes:100});
 for(let receivedBytes=1;receivedBytes<50;receivedBytes++)onProgress({receivedBytes,totalBytes:100});
 assert.equal(JSON.parse((await f.jobs.get(job.id)).phase).receivedBytes,0);
 now+=1000;onProgress({receivedBytes:50,totalBytes:100});
 assert.deepEqual(JSON.parse((await f.jobs.get(job.id)).phase),{phase:'download',receivedBytes:50,totalBytes:100});
 now+=1;onProgress({receivedBytes:99,totalBytes:100});
 assert.equal(JSON.parse((await f.jobs.get(job.id)).phase).receivedBytes,50);
 finish({body:Buffer.alloc(100),type:'audio/mpeg'});
 const ready=await until(()=>f.jobs.get(job.id),value=>value.state==='ready');
 assert.deepEqual(JSON.parse(ready.phase),{phase:'save',receivedBytes:100,totalBytes:100});
 now+=1000;onProgress({receivedBytes:100,totalBytes:200});
 assert.equal((await f.jobs.get(job.id)).phase,ready.phase);
 await f.restart();assert.equal((await f.jobs.get(job.id)).phase,ready.phase);
 assert.equal((await f.media.read(doc.key)).size,100);
});
test('download retries reset stale counters and ignore invalid, cancelled or previous-attempt progress',async t=>{
 let attempt=0,previousProgress,onProgress;
 const f=await fixture(t,{download:async(_request,options)=>{
  onProgress=options.onProgress;
  if(++attempt===1){
   previousProgress=onProgress;onProgress({receivedBytes:42,totalBytes:null});
   throw new PublicSourceError('SOURCE_TRANSFER','公开来源传输中断');
  }
  await delay(10000,null,{signal:options.signal});
 }});
 const job=await f.create('download'),failed=await until(()=>f.jobs.get(job.id),value=>value.state==='failed');
 assert.deepEqual(JSON.parse(failed.phase),{phase:'download',receivedBytes:42,totalBytes:null});
 await f.jobs.action(job.id,'retry');await until(async()=>attempt,value=>value===2);
 const resolving={phase:'resolve'};
 assert.deepEqual(JSON.parse((await f.jobs.get(job.id)).phase),resolving);
 previousProgress({receivedBytes:100,totalBytes:100});
 for(const invalid of [{receivedBytes:-1,totalBytes:null},{receivedBytes:Infinity,totalBytes:null},{receivedBytes:20,totalBytes:10},{receivedBytes:1,totalBytes:'secret'}])onProgress(invalid);
 assert.deepEqual(JSON.parse((await f.jobs.get(job.id)).phase),resolving);
 onProgress({receivedBytes:1,totalBytes:null});
 const live=(await f.jobs.get(job.id)).phase;
 assert.deepEqual(JSON.parse(live),{phase:'download',receivedBytes:1,totalBytes:null});
 await f.jobs.action(job.id,'cancel');onProgress({receivedBytes:2,totalBytes:null});
 assert.equal((await f.jobs.get(job.id)).phase,live);
 await f.restart();assert.equal((await f.jobs.get(job.id)).state,'cancelled');
});
test('public HTTP media bytes flow through podcast sources into a running job before a saved player asset exists',async t=>{
 let now=1000000;t.mock.method(Date,'now',()=>now);
 let response;
 const fetchResource=createPublicFetcher({lookup:async()=>[{address:'93.184.216.34',family:4}],request:(_url,_options,callback)=>{
  const req=new EventEmitter();
  req.end=()=>{
   response=new Readable({read(){}});
   response.statusCode=200;response.headers={'content-type':'audio/mpeg'};
   callback(response);
  };
  return req;
 }});
 const sources=createPodcastSources({fetchResource});
 const f=await fixture(t,{download:(request,options)=>sources.downloadMedia(request,options)});
 commit(f.library,{...doc,podcast_source:{...doc.podcast_source,media_url:'https://publisher.example.org/episode.mp3'}});
 const job=await f.create('download');await until(async()=>response,Boolean);
 assert.deepEqual(JSON.parse((await f.jobs.get(job.id)).phase),{phase:'download',receivedBytes:0,totalBytes:null});
 now+=1000;response.push(Buffer.from('ID3 live bytes'));
 await until(()=>f.jobs.get(job.id),value=>JSON.parse(value.phase).receivedBytes>0);
 const live=await f.jobs.get(job.id);
 assert.equal(live.state,'running');assert.equal(JSON.parse(live.phase).receivedBytes,14);
 assert.equal(await f.media.read(doc.key),null);
 response.push(Buffer.from(' final'));response.push(null);
 const ready=await until(()=>f.jobs.get(job.id),value=>value.state==='ready');
 assert.deepEqual(JSON.parse(ready.phase),{phase:'save',receivedBytes:20,totalBytes:null});
 assert.equal((await f.media.read(doc.key)).size,20);
});
test('legacy task ledgers gain optional error details without restarting saved work',async t=>{
 const f=await fixture(t),job=await f.create('download');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');
 await f.jobs.shutdown();const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(path.join(f.directory,'jobs','source-jobs.sqlite'));
 try{db.exec('ALTER TABLE jobs DROP COLUMN error_details');}finally{db.close();}
 await f.restart();const restored=await f.jobs.get(job.id);assert.equal(restored.state,'ready');assert.equal(restored.error_details,null);assert.equal(f.calls,1);
});
test('download retains safe typed source failures, including total timeout and HTTP status',async t=>{
 const cases=[
  ['SOURCE_TIMEOUT','来源请求已取消或超时','原声下载超过总时限，请检查网络后重试。'],
  ['SOURCE_IDLE_TIMEOUT','来源传输长时间没有收到数据，请检查网络后重试。'],
  ['SOURCE_CANCELLED','来源请求已取消或超时'],
  ['SOURCE_NETWORK','无法解析或连接公开来源'],
  ['SOURCE_HTTP','公开来源返回 HTTP 503；未使用登录、Cookie 或识别回退'],
  ['SOURCE_TYPE','来源返回了不支持的内容类型'],
  ['SOURCE_LIMIT','来源文件超过允许大小'],
  ['SOURCE_TRANSFER','来源文件传输不完整'],
  ['SOURCE_REDIRECT','来源重定向过多或缺少目标'],
 ];
 for(const [code,message,expected=message] of cases)await t.test(code,async t=>{
  const f=await fixture(t,{download:async()=>{throw new PublicSourceError(code,message);}});
  const job=await f.create('download'),failed=await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
  assert.equal(failed.error,expected);assert.equal(await f.media.read(doc.key),null);assert.equal(f.calls,1);
  await f.restart();assert.equal((await f.jobs.get(job.id)).error,expected);assert.equal(f.calls,1);
 });
});
test('download hides unknown diagnostics even when an Error spoofs a safe source code and name',async t=>{
 const secret='https://secret.example/audio?token=top-secret /private/owner/audio.mp3';
 const error=Object.assign(Error(secret),{name:'PublicSourceError',code:'SOURCE_TIMEOUT'});
 const f=await fixture(t,{download:async()=>{throw error;}});
 const job=await f.create('download'),failed=await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 assert.equal(failed.error,'原声下载未完成，请检查网络或来源后明确重试。');
 assert.doesNotMatch(failed.error,/secret|private|token|保留.*进度/);assert.equal(await f.media.read(doc.key),null);
 await f.restart();assert.equal((await f.jobs.get(job.id)).error,failed.error);assert.equal(f.calls,1);
});
test('download only forwards saved episode URLs for exact Xiaoyuzhou feed hosts',async t=>{
 const episodeUrl='https://www.xiaoyuzhoufm.com/episode/0123456789abcdef01234567';
 for(const [feedUrl,withEpisode] of [
  ['https://www.xiaoyuzhoufm.com/podcast/0123456789abcdef01234567',true],
  ['https://xiaoyuzhoufm.com/podcast/0123456789abcdef01234567',true],
  [episodeUrl,true],
  ['https://publisher.example/feed.xml',false],
  ['https://www.xiaoyuzhoufm.com.publisher.example/feed.xml',false],
 ])await t.test(feedUrl,async t=>{
  let captured;
  const f=await fixture(t,{download:async request=>{captured=request;return {body:Buffer.from('ID3 authored media'),type:'audio/mpeg'};}});
  commit(f.library,{...doc,source_url:episodeUrl,podcast_source:{feed_url:feedUrl,episode_id:'a'.repeat(64),media_url:doc.podcast_source.media_url,media_kind:'audio'}});
  const job=await f.create('download');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');
  assert.deepEqual(captured,{feedUrl,episodeId:'a'.repeat(64),mediaUrl:doc.podcast_source.media_url,...(withEpisode?{episodeUrl}:{})});
 });
});
test('download without a saved episode URL leaves permanent Xiaoyuzhou feed validation available',async t=>{
 for(const sourceUrl of [undefined,''])await t.test(sourceUrl===undefined?'missing source_url':'empty source_url',async t=>{
  const feedUrl='https://www.xiaoyuzhoufm.com/episode/0123456789abcdef01234567';
  let captured;
  const f=await fixture(t,{download:async request=>{
   captured=request;assert.equal(Object.hasOwn(request,'episodeUrl'),false);
   return {body:Buffer.from('ID3 authored media'),type:'audio/mpeg'};
  }});
  const document={...doc,podcast_source:{feed_url:feedUrl,episode_id:'a'.repeat(64),media_url:doc.podcast_source.media_url,media_kind:'audio'}};
  if(sourceUrl===undefined)delete document.source_url;else document.source_url=sourceUrl;
  commit(f.library,document);
  const job=await f.create('download');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');
  assert.deepEqual(captured,{feedUrl,episodeId:'a'.repeat(64),mediaUrl:doc.podcast_source.media_url});assert.equal(f.calls,1);
 });
});
test('source replacement during acquisition never gives the new project old bytes',async t=>{
 let release;const gate=new Promise(resolve=>release=resolve),f=await fixture(t,{download:async()=>{await gate;return {body:Buffer.from('ID3 old'),type:'audio/mpeg'};}});
 const job=await f.create('download');await until(async()=>f.calls,n=>n===1);commit(f.library,{...doc,source_url:'https://example.test/new'});release();
 const interrupted=await until(()=>f.jobs.get(job.id),j=>j.state==='interrupted');assert.equal(interrupted.error,'原项目来源已变化，旧任务不能接入此项目');assert.equal(await f.media.read(doc.key),null);assert.deepEqual(await f.jobs.list(doc.key),[]);await assert.rejects(f.jobs.action(job.id,'retry'),/来源已变化/);
});
test('download cancellation is explicit and shutdown never automatically retries interrupted acquisition',async t=>{
 const f=await fixture(t,{download:async(_,{signal})=>{await delay(10000,null,{signal});return {body:Buffer.from('late'),type:'audio/mpeg'};}});
 const first=await f.create('download');await until(async()=>f.calls,n=>n===1);assert.equal((await f.jobs.action(first.id,'cancel')).state,'cancelled');await f.restart();assert.equal(f.calls,1);assert.equal(await f.media.read(doc.key),null);
 await f.jobs.action(first.id,'retry');await until(async()=>f.calls,n=>n===2);await f.restart();assert.equal((await f.jobs.get(first.id)).state,'interrupted');await delay(30);assert.equal(f.calls,2);
});
test('typed cancellation cannot turn an explicitly cancelled download into failure',async t=>{
 const f=await fixture(t,{download:async(_,{signal})=>new Promise((_,reject)=>{
  signal.addEventListener('abort',()=>reject(new PublicSourceError('SOURCE_CANCELLED','来源请求已取消或超时')),{once:true});
 })});
 const job=await f.create('download');await until(async()=>f.calls,n=>n===1);await f.jobs.action(job.id,'cancel');
 await f.restart();const cancelled=await f.jobs.get(job.id);
 assert.equal(cancelled.state,'cancelled');assert.equal(cancelled.error,null);assert.equal(f.calls,1);assert.equal(await f.media.read(doc.key),null);
});
test('transcription reads the owned file directly, persists progress and attaches after restart',async t=>{
 let runs=0,release;const gate=new Promise(resolve=>release=resolve);
 const f=await fixture(t,{transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async({inputPath,workDirectory,onProgress,signal})=>{runs++;assert.equal((await readFile(inputPath)).toString(),'ID3 authored bytes');onProgress({phase:'align'});await gate;signal.throwIfAborted();await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({schema_version:1,title:'Authored',segments:[{id:'a',start:0,end:1,text:'Authored'}]}));}}});
 const source=f.media.owner(doc.key).source;await f.media.save(doc.key,source,Readable.from(['ID3 authored bytes']),{type:'audio/mpeg',name:'episode.mp3'});
 const job=await f.create('transcribe');await until(()=>f.jobs.get(job.id),j=>j.phase.includes('align'));assert.equal(runs,1);assert.equal((await f.create('transcribe')).id,job.id);
 release();await until(()=>f.jobs.get(job.id),j=>j.state==='ready');await f.restart();assert.equal((await f.jobs.result(job.id)).ingestion.transcript.document.segments[0].text,'Authored');assert.equal(runs,1);
 commit(f.library,{...doc,project_note:'keep notes',title:'Edit title'});assert.equal((await f.jobs.result(job.id)).job.id,job.id);
 commit(f.library,doc,'delete');commit(f.library,doc,'restore');assert.deepEqual(await f.jobs.list(doc.key),[]);await assert.rejects(f.jobs.result(job.id),/来源已变化/);
});
test('MOSS native timing and chunk-scoped speakers survive the service queue and result round trip',async t=>{
 let runs=0;
 const native={schema_version:1,title:'Authored MOSS episode',language:'zh',provenance:{kind:'local_asr',backend:'moss-mlx',model:'authored-moss',caption_method:'asr',review_status:'unreviewed'},segments:[
  {id:'moss-first',start:1.25,end:3.5,text:'第一块的原生句段',speaker:'说话人 1',speaker_id:'speaker-0001',speaker_status:'native_chunk_local',speaker_scope:'chunk',provider_speaker:'0:S01',chunk_index:0,timing_basis:'native_segment',alignment_status:'unavailable'},
  {id:'moss-second',start:1801.5,end:1804.75,text:'第二块的原生句段',speaker:'说话人 2',speaker_id:'speaker-0002',speaker_status:'native_chunk_local',speaker_scope:'chunk',provider_speaker:'1:S01',chunk_index:1,timing_basis:'native_segment',alignment_status:'unavailable'},
 ]};
 const f=await fixture(t,{transcriber:{profile:{backend:'moss-mlx',asr_model:'/authored/moss',align_model:'',segmentation:'',embedding:''},status:async()=>({available:true}),run:async({workDirectory,onProgress})=>{
  runs++;onProgress({phase:'recognize',chunk:2,chunks:2});await writeFile(path.join(workDirectory,'result.json'),JSON.stringify(native));
 }}});
 await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['ID3 authored MOSS audio']),{type:'audio/mpeg',name:'source.mp3'});
 const job=await f.create('transcribe');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');await f.restart();
 const output=(await f.jobs.result(job.id)).ingestion.transcript.document;
 assert.equal(output.provenance.backend,'moss-mlx');assert.equal(output.provenance.model,'authored-moss');assert.equal(runs,1);
 for(const [index,cue] of output.segments.entries()){
  for(const field of ['id','start','end','text','speaker','speaker_id','speaker_status','speaker_scope','provider_speaker','chunk_index','timing_basis','alignment_status'])assert.deepEqual(cue[field],native.segments[index][field],field);
  assert.equal(Object.hasOwn(cue,'words'),false);
 }
 assert.notEqual(output.segments[0].speaker_id,output.segments[1].speaker_id);
 assert.notEqual(output.segments[0].speaker,output.segments[1].speaker);
});
test('corrupt saved bytes are rejected before a Python task starts',async t=>{
 const f=await fixture(t),source=f.media.owner(doc.key).source,receipt=await f.media.save(doc.key,source,Readable.from(['original']),{type:'audio/mpeg',name:'source.mp3'});
 await writeFile(path.join(f.directory,'media',receipt.sha256+'.media'),'changed!');await assert.rejects(f.create('transcribe'),/changed|integrity/);
});
test('transcription receives episode title and participant names from source identity evidence',async t=>{
 let captured;
 const f=await fixture(t,{transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async request=>{
  captured=request;await writeFile(path.join(request.workDirectory,'result.json'),JSON.stringify({schema_version:1,title:'Authored',segments:[{id:'a',start:0,end:1,text:'Authored'}]}));
 }}});
 commit(f.library,{...doc,title:'对话张元',transcription_glossary:[{term:'Manus',source:'节目简介'}],speaker_identity_evidence:{speakers:[{name:'张元',verified_asr_aliases:['张源','张晶','陈旌']},{name:'陈旌',verified_asr_aliases:['陈晶','张晶']},{name:'张元'},{name:42}]}});
 await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['authored']),{type:'audio/mpeg',name:'source.mp3'});
 const job=await f.create('transcribe');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');
 assert.equal(captured.title,'对话张元');assert.deepEqual(captured.hotwords,['张元','陈旌','Manus']);
 assert.deepEqual(captured.nameCorrections,{'张源':'张元','陈晶':'陈旌'});
});
test('configured post-ASR review runs after recognition and retains usable original output on model failure',async t=>{
 for(const fail of [false,true]){
  let recognitions=0,reviews=0;
  const reviewer=createTranscriptReviewer({providers:{structured:async()=>{reviews++;if(fail)throw Error('CLI unavailable');return {edits:[{cue_id:'a',original:'刘源',replacement:'刘元',category:'entity',basis:'节目标题'}],issues:[]};}}});
  const f=await fixture(t,{reviewer,reviewProvider:'kimi',transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async({workDirectory})=>{recognitions++;await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({schema_version:1,title:'对话刘元',segments:[{id:'a',start:0,end:1,text:'刘源来了',speaker:null}]}));}}});
  commit(f.library,{...doc,title:'对话刘元'});await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['authored audio']),{type:'audio/mpeg',name:'source.mp3'});
  const job=await f.create('transcribe');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');const result=(await f.jobs.result(job.id)).ingestion.transcript.document;
  assert.equal(result.segments[0].text,fail?'刘源来了':'刘元来了');assert.equal(result.provenance.review_status,fail?'pending':'automatic_unreviewed:1;issues:0');
  const original=JSON.parse(await readFile(path.join(f.directory,'jobs',job.id,'original-asr.json'),'utf8'));assert.equal(original.segments[0].text,'刘源来了');assert.equal(recognitions,1);assert.equal(reviews,1);
 }
});
test('failed stages retry the same work directory; cancellation and restart never rerun automatically',async t=>{
 let runs=0,work,waiting=false;
 const f=await fixture(t,{transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async({workDirectory,signal})=>{runs++;if(work)assert.equal(workDirectory,work);work=workDirectory;if(runs===1)throw Error('authored alignment failure');waiting=true;await delay(10000,null,{signal});}}});
 await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['original']),{type:'audio/mpeg',name:'source.mp3'});
 const job=await f.create('transcribe');const failed=await until(()=>f.jobs.get(job.id),j=>j.state==='failed');assert.equal(failed.error,'任务未完成，已保留处理进度。请检查本地环境后明确重试。');await f.restart();assert.equal(runs,1);
 await f.jobs.action(job.id,'retry');await until(async()=>waiting,Boolean);await f.jobs.action(job.id,'cancel');await f.restart();assert.equal((await f.jobs.get(job.id)).state,'cancelled');assert.equal(runs,2);
});
test('typed source errors during transcription retain its generic checkpoint message',async t=>{
 const f=await fixture(t,{transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async({workDirectory,onProgress})=>{
  onProgress({phase:'align'});await writeFile(path.join(workDirectory,'checkpoint.json'),'authored checkpoint');
  throw new PublicSourceError('SOURCE_TIMEOUT','来源请求已取消或超时');
 }}});
 await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['original']),{type:'audio/mpeg',name:'source.mp3'});
 const job=await f.create('transcribe'),failed=await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 assert.equal(failed.error,'任务未完成，已保留处理进度。请检查本地环境后明确重试。');assert.equal(JSON.parse(failed.phase).phase,'align');
 await f.restart();assert.equal((await f.jobs.get(job.id)).error,failed.error);assert.equal(await readFile(path.join(f.directory,'jobs',job.id,'checkpoint.json'),'utf8'),'authored checkpoint');
});
test('explicit retry repairs a completed download while ordinary status reads never reacquire bytes',async t=>{
 const f=await fixture(t),job=await f.create('download');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');const receipt=await f.media.read(doc.key);
 await writeFile(path.join(f.directory,'media',receipt.sha256+'.media'),Buffer.alloc(receipt.size));await assert.rejects(f.media.read(doc.key),/integrity/);
 assert.equal((await f.create('download')).id,job.id);assert.equal(f.calls,1);
 await f.jobs.action(job.id,'retry');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');assert.equal(f.calls,2);assert.deepEqual(await f.media.read(doc.key),receipt);
});
test('once transcription owns an asset, a different download cannot replace it',async t=>{
 const f=await fixture(t),source=f.media.owner(doc.key).source;
 const media=await f.media.save(doc.key,source,Readable.from(['first audio']),{type:'audio/mpeg',name:'first.mp3'});const first=await f.create('transcribe');await until(()=>f.jobs.get(first.id),j=>j.state==='ready');
 await assert.rejects(f.media.save(doc.key,source,Readable.from(['second audio']),{type:'audio/mpeg',name:'second.mp3'}),/未替换旧原声/);assert.deepEqual(await f.media.read(doc.key),media);assert.equal((await f.jobs.result(first.id)).job.id,first.id);
});
test('asset replacement during readiness cannot reserve previous bytes',async t=>{
 let release,checking=false;const gate=new Promise(resolve=>release=resolve),f=await fixture(t,{transcriber:{profile:{backend:'authored'},status:async()=>{checking=true;await gate;return {available:true};}}}),source=f.media.owner(doc.key).source;
 await f.media.save(doc.key,source,Readable.from(['old audio']),{type:'audio/mpeg',name:'old.mp3'});const creation=f.create('transcribe');const rejected=assert.rejects(creation,/原声已变化/);await until(async()=>checking,Boolean);
 await f.media.save(doc.key,source,Readable.from(['new audio']),{type:'audio/mpeg',name:'new.mp3'});release();await rejected;assert.deepEqual(await f.jobs.list(doc.key),[]);
});
test('missing consent, conflicting operation identity and stale source fail before any fetch',async t=>{
 const f=await fixture(t),base={protocolVersion:1,operation_id:randomUUID(),libraryId:f.library.describe().epoch,key:doc.key,source:f.media.owner(doc.key).source,kind:'download'};
 await assert.rejects(f.jobs.create(base));await assert.rejects(f.jobs.create({...base,consent:true,source:'0'.repeat(64)}));assert.equal(f.calls,0);
 await f.jobs.create({...base,consent:true});await assert.rejects(f.jobs.create({...base,consent:true,kind:'transcribe'}),/另一份来源/);
});
test('same-source transcription waits for acquisition and can be cancelled',async t=>{
 let runs=0;const f=await fixture(t,{download:async(_,{signal})=>{await delay(10000,null,{signal});return {body:Buffer.from('late'),type:'audio/mpeg'};},transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async()=>{runs++;}}});
 const first=await f.create('download');await until(async()=>f.calls,n=>n===1);
 const second={...doc};commit(f.library,second);const source=f.media.owner(second.key).source;await f.media.save(second.key,source,Readable.from(['ID3 second']),{type:'audio/mpeg',name:'source.mp3'});
 const job=await f.jobs.create({protocolVersion:1,libraryId:f.library.describe().epoch,operation_id:randomUUID(),key:second.key,source,kind:'transcribe',consent:true});assert.equal(job.state,'queued');
 assert.equal((await f.jobs.action(job.id,'cancel')).state,'cancelled');await f.jobs.action(first.id,'cancel');await delay(30);assert.equal(runs,0);
});
test('real authenticated HTTP accepts a source task independently of the response connection',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'coconut-source-task-http-'));let release;const gate=new Promise(resolve=>release=resolve);
 const {server,origin}=await startService({env:{COCONUT_PORT:'0',COCONUT_DATA_DIRECTORY:directory},podcastSources:{downloadMedia:async()=>{await gate;return {body:Buffer.from('ID3 independent'),type:'audio/mpeg'};}}});t.after(async()=>{await server.shutdown();await rm(directory,{recursive:true,force:true});});
 const post=async(route,value)=>{const response=await fetch(origin+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(value)});assert.ok(response.ok);return response.json();};
 const epoch=(await(await fetch(origin+'/api/v1/library')).json()).epoch;await post('/api/v1/library/commit',{protocolVersion:1,epoch,key:doc.key,receiptKey:randomUUID(),expected:null,action:'put',document:doc});
 const {createHash}=await import('node:crypto'),{sourceMediaIdentity}=await import('../shared/source-media.js');const source=createHash('sha256').update(sourceMediaIdentity(doc)).digest('hex');
 assert.equal((await fetch(origin+'/api/health').then(r=>r.json())).client.capabilities.sourceJobs,true);
 const {job}=await post('/api/v1/source-jobs',{protocolVersion:1,operation_id:randomUUID(),libraryId:epoch,key:doc.key,source,kind:'download',consent:true});release();
 await until(async()=>fetch(origin+'/api/v1/source-jobs/'+job.id).then(r=>r.json()),value=>value.job.state==='ready');
 const receipt=await fetch(origin+'/api/v1/source-media?'+new URLSearchParams({key:doc.key,source})).then(r=>r.json());assert.ok(receipt.media.sha256);
 assert.equal((await fetch(origin+'/api/v1/source-jobs',{method:'POST',headers:{Origin:'https://evil.example','Content-Type':'application/json'},body:'{}'})).status,403);
});
test('switching Qwen to MOSS creates a new task and cannot retry the old profile or adopt its checkpoints',async t=>{
 const work=[];
 const transcriber={profile:{backend:'qwen-mlx',asr_model:'/authored/qwen'},status:async()=>({available:true}),run:async({workDirectory})=>{
  work.push(workDirectory);
  if(transcriber.profile.backend==='qwen-mlx'){
   await writeFile(path.join(workDirectory,'authored-qwen-checkpoint.json'),JSON.stringify({backend:'qwen-mlx'}));throw Error('authored interrupted Qwen stage');
  }
  await assert.rejects(readFile(path.join(workDirectory,'authored-qwen-checkpoint.json')),{code:'ENOENT'});
  await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({schema_version:1,title:'MOSS result',provenance:{kind:'local_asr',backend:'moss-mlx'},segments:[{id:'moss',start:0,end:1,text:'MOSS新任务'}]}));
 }};
 const f=await fixture(t,{transcriber});await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['original']),{type:'audio/mpeg',name:'source.mp3'});
 const first=await f.create('transcribe');await until(()=>f.jobs.get(first.id),j=>j.state==='failed');assert.equal((await f.jobs.get(first.id)).currentProfile,true);
 f.transcriber.profile={backend:'moss-mlx',asr_model:'/authored/moss'};assert.equal((await f.jobs.get(first.id)).currentProfile,false);
 await assert.rejects(f.jobs.action(first.id,'retry'),/模型配置已变化/);assert.equal(work.length,1);
 const second=await f.create('transcribe');assert.notEqual(second.id,first.id);await until(()=>f.jobs.get(second.id),j=>j.state==='ready');assert.equal((await f.jobs.list(doc.key)).length,2);
 assert.equal(work.length,2);assert.notEqual(work[0],work[1]);assert.equal((await f.jobs.get(first.id)).state,'failed');
 assert.equal((await f.jobs.result(second.id)).ingestion.transcript.document.provenance.backend,'moss-mlx');
 assert.deepEqual(JSON.parse(await readFile(path.join(work[0],'authored-qwen-checkpoint.json'),'utf8')),{backend:'qwen-mlx'});
});
test('publisher roster reaches ASR before recognition and provider failure retains local ASR',async t=>{
 for(const unavailable of [false,true]){
  const steps=[];
  const reviewer={prepareContext:async d=>{steps.push('context');if(unavailable)throw Error('CLI unavailable');return {...d,speaker_identity_evidence:{expected_speakers:2,speakers:[{name:'张元'}]},transcription_glossary:[{term:'Manus',source:'publisher'}]};},identifySpeakers:async d=>{steps.push('identity');return {...d,segments:d.segments.map(s=>({...s,speaker:'张元（嘉宾）'}))};},review:async d=>{steps.push('review');return {result:d};}};
  const context={source_url:doc.source_url,platform:'xiaoyuzhou',show:'测试播客',description:'嘉宾张元，话题 Manus。'};
  const f=await fixture(t,{reviewer,reviewProvider:'codex',transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async request=>{steps.push('asr');assert.deepEqual(request.context,unavailable?context:{...context,participants:[{name:'张元',role:''}]});assert.deepEqual(request.hotwords,unavailable?[]:['张元','Manus']);assert.equal(request.speakerCount,unavailable?undefined:2);await writeFile(path.join(request.workDirectory,'result.json'),JSON.stringify({schema_version:1,title:'Authored',segments:[{id:'a',start:0,end:1,text:'原识别',speaker_id:'speaker-0001'}]}));}}});
  commit(f.library,{...doc,transcription_context:context});
  await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['ID3 authored']),{type:'audio/mpeg',name:'source.mp3'});const job=await f.create('transcribe');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');
  const result=(await f.jobs.result(job.id)).ingestion.transcript.document;
  assert.deepEqual(steps,['context','asr','identity','review']);assert.equal(result.segments[0].speaker,'张元（嘉宾）');assert.deepEqual(result.transcription_context,context);
  const original=JSON.parse(await readFile(path.join(f.directory,'jobs',job.id,'original-asr.json'),'utf8'));assert.equal(original.segments[0].speaker,undefined);
 }
});

test('downloaded publisher background survives restart; retry freezes it while new context creates separate recognition',async t=>{
 const context={source_url:doc.source_url,platform:'bilibili',publisher:'测试发布者',description:'讨论 SGLang。'},seen=[];
 const f=await fixture(t,{download:async()=>({body:Buffer.from('original audio'),type:'audio/mpeg',source:{transcription_context:context}}),
  transcriber:{profile:{backend:'qwen-mlx'},status:async()=>({available:true}),run:async({context,workDirectory})=>{
   seen.push(context);if(seen.length===1)throw Error('interrupted alignment');
   await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({title:'识别稿',segments:[{id:'one',start:0,end:1,text:'原识别'}]}));
  }}});
 const download=await f.create('download');await until(()=>f.jobs.get(download.id),j=>j.state==='ready');await f.restart();
 const job=await f.create('transcribe');await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 const updated={...context,description:'讨论 RadixArk。'};
 commit(f.library,{...doc,transcription_context:updated});
 assert.equal((await f.jobs.get(job.id)).currentProfile,false);
 await f.jobs.action(job.id,'retry');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');
 assert.deepEqual(seen,[context,context]);
 assert.deepEqual((await f.jobs.result(job.id)).ingestion.transcript.document.transcription_context,context);
 const next=await f.create('transcribe');assert.notEqual(next.id,job.id);
 await until(()=>f.jobs.get(next.id),j=>j.state==='ready');assert.deepEqual(seen[2],updated);
});

test('existing text alignment is durable, isolated from paid review, and fenced by original text',async t=>{
 let runs=0;const f=await fixture(t,{reviewProvider:'codex',reviewer:{review(){assert.fail('alignment must not review text');}},transcriber:{profile:{backend:'qwen-mlx'},alignmentStatus:async()=>({available:true}),align:async({document,workDirectory})=>{runs++;const result=structuredClone(document);result.segments[0].words=[{word:'Hello',start:0,end:1}];await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({document:result,alignment_report:{status:'candidate',source_text_quality:'unverified'},source_snapshot:document}));}}});
 const text={...doc,project_kind:'transcript',segments:[{id:'a',start:0,end:1,text:'Hello'}],provenance:{alignment_required:true}};commit(f.library,text);
 await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['original audio']),{type:'audio/mpeg',name:'source.mp3'});
 await assert.rejects(f.create('transcribe'),/已有文字稿/);
 await assert.rejects(f.jobs.create({protocolVersion:1,operation_id:randomUUID(),libraryId:f.library.describe().epoch,key:doc.key,source:f.media.owner(doc.key).source,kind:'download_transcribe',consent:true,localOnly:true,acquisitionMode:'incremental-experimental-v1'}),/已有文字稿/);
 const job=await f.create('align');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');assert.equal((await f.create('align')).id,job.id);assert.equal(runs,1);
 await f.restart();const result=await f.jobs.result(job.id);assert.equal(result.alignment.document.segments[0].text,'Hello');assert.equal(result.alignment.input.segments[0].text,'Hello');assert.equal(f.library.get(doc.key).document.segments[0].words,undefined);
 commit(f.library,{...text,segments:[{id:'a',start:0,end:1,text:'Changed'}]});await assert.rejects(f.jobs.result(job.id),/原稿已变化/);
 const newJob=await f.create('align');assert.notEqual(newJob.id,job.id);
});
test('alignment saves validated clocks on the existing document revision and retains notes',async t=>{
 const f=await fixture(t,{transcriber:{profile:{backend:'authored'},alignmentStatus:async()=>({available:true}),
  align:async({document,workDirectory})=>{
   const candidate=structuredClone(document);
   candidate.segments[0].words=[{word:'Hello',start:.2,end:.9}];
   await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({
    document:candidate,alignment_report:{status:'candidate',cues:[{cue_id:'a',status:'aligned'}]},alignment_identity:'authored-alignment',
   }));
  }}});
 const text={...doc,project_kind:'transcript',segments:[{id:'a',start:0,end:1,text:'Hello'}],notes:{a:'Keep this note'}};
 commit(f.library,text);
 const media=await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['original audio']),{type:'audio/mpeg',name:'source.mp3'});
 const job=await f.create('align',{saveResult:true});
 const ready=await until(()=>f.jobs.get(job.id),item=>item.state==='ready');
 const saved=f.library.get(doc.key);
 assert.equal(ready.documentRevision,saved.token.revision);
 assert.deepEqual(saved.document.notes,text.notes);
 assert.equal(saved.document.segments[0].text,'Hello');
 assert.deepEqual(saved.document.segments[0].words,[{word:'Hello',start:.2,end:.9}]);
 assert.equal(saved.document.segments[0].alignment_media_sha256,media.sha256);
});

test('helper process timeouts persist a finite source failure and hide the raw message',async t=>{
 const secret='https://secret.example/helper-timeout';
 const service=createVideoAudioService({sourceMedia:true,helper:{extractAudio:async()=>{const error=Error(secret);error.name='CaptionHelperError';error.code='CAPTION_TIMEOUT';throw error;}}});
 const f=await fixture(t,{videoAudioService:service,transcriber:{run:()=>assert.fail('No ASR')}});
 commit(f.library,videoDoc);
 const job=await f.create('download'),failed=await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 assert.equal(failed.error_details.code,'extractor_failed');
 assert.equal(failed.error_details.diagnostic.reason,'helper_error');
 assert.doesNotMatch(JSON.stringify(failed),/secret/);
});
test('existing platform transcript downloads source audio durably without invoking transcription',async t=>{
 let request,invocations=0;
 const f=await fixture(t,{videoAudioService:{sourceAvailable:true,providers:['bilibili'],download:async(data,options)=>{request={data,options};return {body:Buffer.from('authored media'),type:'audio/mp4'};}},transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async()=>{invocations++;}}});
 commit(f.library,{key:doc.key,title:'Existing text',source_url:'https://www.bilibili.com/video/BV1xx411c7mD',provenance:{kind:'platform_subtitles',source_platform:'bilibili',media_id:'BV1xx411c7mD'},segments:[{id:'one',start:0,end:1,text:'原文'}]});
 const task=await f.create('download');await until(()=>f.jobs.get(task.id),j=>j.state==='ready');
 assert.equal(request.options.purpose,'source');assert.equal(request.data.consent,true);assert.equal(invocations,0);assert.equal((await f.media.read(doc.key)).type,'audio/mp4');assert.equal(f.library.get(doc.key).document.segments[0].text,'原文');
});
test('video source failures retain safe reasons and details across restart and only retry explicitly',async t=>{
 const secret='https://secret.example/signed?token=top-secret /private/owner/media.mp4';
 const cases=[
  ['subtitle_token_required','subtitle_token_required',/PO token/,true],
  ['access_restricted','login_required',/明确要求登录或认证/],
  ['access_restricted','subtitle_login_required',/字幕接口明确要求登录/],
  ['access_restricted','http_access_denied',/HTTP 403 \/ 412/],
  ['access_restricted','rate_limited',/请求限流/],
  ['network_unavailable','transport_unavailable',/连接未完成/],
  ['guard_stopped','origin_tls_failed',/TLS 证书校验未通过/],
  ['guard_stopped','budget_exceeded',/15 分钟或 200 MiB/],
  ['media_unavailable',null,/未找到当前支持的公开 M4A 音轨或单文件 MP4/],
 ];
 for(const [code,reason,message,token=false] of cases)await t.test(reason||code,async t=>{
  let calls=0;
  const diagnostic=reason?{stage:'media_download',reason,requests_attempted:2,responses_received:1}:null;
  const service=createVideoAudioService({sourceMedia:true,helper:{extractAudio:async request=>{
   calls++;assert.equal(request.purpose,'source');
   return {status:code,message:secret,diagnostic:diagnostic?{...diagnostic,url:secret,cause:secret}:null,availability:{media:'available'},error:secret,stack:secret};
  }}});
  const f=await fixture(t,{videoAudioService:service,transcriber:{run:()=>assert.fail('No ASR for source failures')}});
  commit(f.library,videoDoc);
  const job=await f.create('download'),failed=await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
  const details={code,...(diagnostic?{diagnostic}:{}),...(token?{availability:{metadata:'unverified',captions:'token_required',media:'unknown'}}:{})};
  assert.match(failed.error,message);assert.deepEqual(failed.error_details,details);
  assert.doesNotMatch(failed.error,/已确认没有匹配字幕/);assert.doesNotMatch(JSON.stringify(failed),/secret|private|signed/);
  assert.equal(await f.media.read(doc.key),null);assert.equal(f.calls,0);assert.equal(calls,1);
  assert.equal((await f.create('download')).id,job.id);assert.equal(calls,1);
  await f.jobs.shutdown();
  const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(path.join(f.directory,'jobs','source-jobs.sqlite'));
  try{
   const stored=db.prepare('SELECT error,error_details FROM jobs WHERE id=?').get(job.id);
   assert.deepEqual(JSON.parse(stored.error_details),details);assert.doesNotMatch(JSON.stringify(stored),/secret|private|signed|stack|cause/);
  }finally{db.close();}
  await f.restart();
  assert.deepEqual((await f.jobs.get(job.id)).error_details,details);assert.equal((await f.jobs.get(job.id)).error,failed.error);
  await delay(30);assert.equal(calls,1);
  await f.jobs.action(job.id,'retry');await until(()=>f.jobs.get(job.id),j=>j.state==='failed');assert.equal(calls,2);
 });
});
test('video configuration failures are failed service errors rather than unavailable platform media',async t=>{
 const f=await fixture(t,{videoAudioService:{sourceAvailable:true,providers:['youtube'],download:async()=>{throw new VideoSourceError('video_media_unavailable');}}});
 commit(f.library,videoDoc);
 const job=await f.create('download'),failed=await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 assert.match(failed.error,/助手未配置/);assert.doesNotMatch(failed.error,/未找到|没有匹配字幕/);
 assert.deepEqual(failed.error_details,{code:'video_media_unavailable'});assert.equal(f.calls,0);
});
test('video-shaped unknown errors cannot expose secrets or change the existing 409 conflict semantics',async t=>{
 for(const status of [undefined,409])await t.test(String(status),async t=>{
  const secret='https://secret.example/signed?token=top-secret /private/owner/media.mp4';
  const error=Object.assign(Error(secret),{name:'VideoSourceError',code:'subtitle_token_required',diagnostic:{stage:'media_download',reason:'login_required',requests_attempted:1,responses_received:1},availability:{media:'available'},status});
  const f=await fixture(t,{videoAudioService:createVideoAudioService({sourceMedia:true,helper:{extractAudio:async()=>{throw error;}}})});
  commit(f.library,videoDoc);
  const job=await f.create('download'),failed=await until(()=>f.jobs.get(job.id),j=>j.state===(status===409?'interrupted':'failed'));
  assert.equal(failed.error_details,null);assert.doesNotMatch(JSON.stringify(failed),/secret|private|signed/);
  await f.restart();assert.equal((await f.jobs.get(job.id)).state,failed.state);assert.equal((await f.jobs.get(job.id)).error,failed.error);
 });
});
test('persisted video failure details are validated again and never trust stored availability',async t=>{
 const f=await fixture(t,{videoAudioService:{sourceAvailable:true,providers:['youtube'],download:async()=>{throw new VideoSourceError('subtitle_token_required');}}});
 commit(f.library,videoDoc);const job=await f.create('download');await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 const availability={metadata:'unverified',captions:'token_required',media:'unknown'},diagnostic={stage:'metadata',reason:'subtitle_token_required',requests_attempted:2,responses_received:1};
 const values=[
  [JSON.stringify({code:'subtitle_token_required',diagnostic:{...diagnostic,url:'secret'},availability:{media:'available'},cause:'secret'}),{code:'subtitle_token_required',diagnostic,availability}],
  [JSON.stringify({code:'subtitle_token_required',diagnostic:{...diagnostic,requests_attempted:-1},availability:{media:'available'}}),{code:'subtitle_token_required',availability}],
  [JSON.stringify({code:'secret',diagnostic,availability}),null],
  ['invalid secret JSON',null],
 ];
 for(const [raw,expected] of values){
  await f.jobs.shutdown();const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(path.join(f.directory,'jobs','source-jobs.sqlite'));
  try{db.prepare('UPDATE jobs SET error_details=? WHERE id=?').run(raw,job.id);}finally{db.close();}
  await f.restart();const restored=await f.jobs.get(job.id);assert.deepEqual(restored.error_details,expected);assert.doesNotMatch(JSON.stringify(restored),/secret/);
 }
});
test('unavailable video source download does not fall through to podcast fetching',async t=>{
 const f=await fixture(t);commit(f.library,{key:doc.key,title:'Video',source_url:'https://www.bilibili.com/video/BV1xx411c7mD',segments:[{id:'one',start:0,end:1,text:'Text'}]});
 await assert.rejects(f.create('download'),/没有可获取的原声/);assert.equal(f.calls,0);
});
test('shutdown preserves queued work as interrupted and restart never silently starts it',async t=>{
 let runs=0;const f=await fixture(t,{download:async(_,{signal})=>{await delay(10000,null,{signal});return {body:Buffer.from('late'),type:'audio/mpeg'};},transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async()=>{runs++;}}});
 await f.create('download');await until(async()=>f.calls,n=>n===1);
 const second={...doc};commit(f.library,second);const source=f.media.owner(second.key).source;await f.media.save(second.key,source,Readable.from(['authored']),{type:'audio/mpeg',name:'source.mp3'});
 const job=await f.jobs.create({protocolVersion:1,libraryId:f.library.describe().epoch,operation_id:randomUUID(),key:second.key,source,kind:'transcribe',consent:true});assert.equal(job.state,'queued');assert.equal(f.jobs.activity().active,2);
 await f.restart();assert.equal((await f.jobs.get(job.id)).state,'interrupted');assert.equal(runs,0);assert.equal(f.jobs.activity().active,0);
});
test('a retry probe settling after shutdown cannot update the closed task ledger',async t=>{
 let probes=0,entered=false,release;const gate=new Promise(resolve=>release=resolve);
 const f=await fixture(t,{transcriber:{profile:{backend:'authored'},status:async()=>{if(++probes>1){entered=true;await gate;}return {available:true};},run:async()=>{throw Error('retry fixture');}}});
 await f.media.save(doc.key,f.media.owner(doc.key).source,Readable.from(['audio']),{type:'audio/mpeg',name:'source.mp3'});
 const job=await f.create('transcribe');await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 const pending=f.jobs.action(job.id,'retry');const rejection=assert.rejects(pending,error=>error.status===503&&/停止/.test(error.message));
 await until(async()=>entered,Boolean);await f.jobs.shutdown();release();await rejection;
 await f.restart();assert.equal((await f.jobs.get(job.id)).state,'failed');assert.equal(probes,2);
});

function createFor(f,document,kind){return f.jobs.create({protocolVersion:1,operation_id:randomUUID(),libraryId:f.library.describe().epoch,key:document.key,source:f.media.owner(document.key).source,kind,consent:true});}
async function saveFor(f,document){commit(f.library,document);await f.media.save(document.key,f.media.owner(document.key).source,Readable.from(['authored']),{type:'audio/mpeg',name:'audio.mp3'});}
test('independent downloads overlap inference, while transcribe and align share one inference lane',async t=>{
 let downloadStarted=false,inference=0,peak=0,aligns=0,release;const gate=new Promise(resolve=>release=resolve);
 const f=await fixture(t,{download:async()=>{downloadStarted=true;return {body:Buffer.from('download'),type:'audio/mpeg'};},transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),alignmentStatus:async()=>({available:true}),run:async({workDirectory})=>{inference++;peak=Math.max(peak,inference);await gate;await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({title:'text',segments:[{id:'a',start:0,end:1,text:'word'}]}));inference--;},align:async()=>{aligns++;peak=Math.max(peak,++inference);inference--;}}});
 t.after(()=>release());
 await saveFor(f,doc);const first=await f.create('transcribe');await until(async()=>inference,n=>n===1);
 const other={...doc,key:'other',segments:[{id:'a',start:0,end:1,text:'word'}]};await saveFor(f,other);const alignment=await createFor(f,other,'align');
 const third={...doc,key:'download'};commit(f.library,third);const download=await createFor(f,third,'download');
 await until(()=>f.jobs.get(download.id),j=>j.state==='ready');assert.equal(downloadStarted,true);assert.equal((await f.jobs.get(first.id)).state,'running');assert.equal((await f.jobs.get(alignment.id)).state,'queued');assert.equal(aligns,0);
 release();await until(()=>f.jobs.get(alignment.id),j=>j.state==='ready');assert.equal(peak,1);assert.equal(aligns,1);
});
test('cancelling either active lane leaves the other active; shutdown aborts both and never restarts work',async t=>{
 let downloads=0,runs=0;const f=await fixture(t,{download:async(_,{signal})=>{downloads++;await delay(10000,null,{signal});},transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async({signal})=>{runs++;await delay(10000,null,{signal});}}});
 await saveFor(f,doc);const inference=await f.create('transcribe');await until(async()=>runs,n=>n===1);
 const other={...doc,key:'download'};commit(f.library,other);const download=await createFor(f,other,'download');await until(async()=>downloads,n=>n===1);
 await f.jobs.action(download.id,'cancel');await delay(15);assert.equal((await f.jobs.get(inference.id)).state,'running');
 await f.jobs.action(download.id,'retry');await until(async()=>downloads,n=>n===2);await f.jobs.action(inference.id,'cancel');await delay(15);assert.equal((await f.jobs.get(download.id)).state,'running');
 await f.jobs.action(inference.id,'retry');await until(async()=>runs,n=>n===2);await f.restart();
 assert.equal((await f.jobs.get(download.id)).state,'interrupted');assert.equal((await f.jobs.get(inference.id)).state,'interrupted');assert.equal(downloads,2);assert.equal(runs,2);
});
test('blocked same-source retry does not block a later independent download',async t=>{
 let release,downloads=0,runs=0;const gate=new Promise(resolve=>release=resolve);
 const f=await fixture(t,{download:async()=>{downloads++;return {body:Buffer.from('authored'),type:'audio/mpeg'};},transcriber:{profile:{backend:'authored'},status:async()=>({available:true}),run:async({workDirectory})=>{runs++;await gate;await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({title:'text',segments:[{id:'a',start:0,end:1,text:'word'}]}));}}});t.after(()=>release());
 const original=await f.create('download');await until(()=>f.jobs.get(original.id),j=>j.state==='ready');const inference=await f.create('transcribe');await until(async()=>runs,n=>n===1);
 await f.jobs.action(original.id,'retry');assert.equal((await f.jobs.get(original.id)).state,'queued');
 const other={...doc,key:'other'};commit(f.library,other);const independent=await createFor(f,other,'download');await until(()=>f.jobs.get(independent.id),j=>j.state==='ready');assert.equal(downloads,2);assert.equal((await f.jobs.get(original.id)).state,'queued');
 release();await until(()=>f.jobs.get(inference.id),j=>j.state==='ready');await until(()=>f.jobs.get(original.id),j=>j.state==='ready');assert.equal(downloads,3);
});
test('source download consumes a stream before adapter cleanup without requesting a Buffer',async t=>{
 let consumed=false,closed=false;const f=await fixture(t,{download:async(_,{consume})=>{assert.equal(typeof consume,'function');await consume({body:Readable.from(['stream',' bytes']),type:'audio/mpeg'});consumed=true;closed=true;return {type:'audio/mpeg'};}});
 const job=await f.create('download');await until(()=>f.jobs.get(job.id),j=>j.state==='ready');assert.equal(consumed,true);assert.equal(closed,true);assert.equal((await f.media.read(doc.key)).size,12);
});

const episodeProject={...doc,podcast_source:{feed_url:'https://example.test/feed',episode_id:'f'.repeat(64),media_url:doc.podcast_source.media_url,media_kind:'audio'}};
test('automatic acquisition publishes author captions before audio and keeps parallel progress',async t=>{
 let finishDownload,startDownload;const opened=new Promise(resolve=>startDownload=resolve),download=new Promise(resolve=>finishDownload=resolve);
 t.after(()=>finishDownload({body:Buffer.from('ID3'),type:'audio/mpeg'}));
 const cleanup=[],events=[];
 const f=await fixture(t,{download:(_,{onProgress})=>{onProgress({receivedBytes:1,totalBytes:3});startDownload();return download;},
  importEpisode:async(_request,{authorOnly})=>{
   assert.equal(authorOnly,true);await opened;
   return {status:'ready',document:{title:doc.title,source_url:doc.source_url,podcast_source:episodeProject.podcast_source,
    provenance:{kind:'publisher_transcript'},segments:[{id:'first',start:0,end:1,text:'Author caption.'}]}};
  },cleanReadingJobs:{createAutomatic:async key=>cleanup.push(key)}});
 commit(f.library,{...episodeProject,project_note:'Existing note'});
 f.jobs.subscribe(event=>events.push(event));
 const [audio,captions]=await f.acquire();
 await until(()=>f.jobs.get(captions.id),job=>job.state==='ready');
 assert.equal((await f.jobs.get(audio.id)).state,'running');
 assert.equal(f.library.get(doc.key).document.segments[0].text,'Author caption.');
 assert.equal(f.library.get(doc.key).document.project_note,'Existing note');
 assert.deepEqual(cleanup,[doc.key]);
 finishDownload({body:Buffer.from('ID3'),type:'audio/mpeg'});
 await until(()=>f.jobs.get(audio.id),job=>job.state==='ready');
 assert.equal((await f.jobs.list(doc.key)).length,2);
 assert.ok(events.some(event=>event.type==='document'&&event.key===doc.key));
 assert.ok(events.some(event=>event.type==='media'&&event.key===doc.key));
 assert.deepEqual((await f.acquire()).map(job=>job.id),[audio.id]);
});

test('only verified author-caption absence starts a configured local ASR and saves its result',async t=>{
 let captionAttempts=0,runs=0;
 const f=await fixture(t,{
  importEpisode:async()=>++captionAttempts===1?{status:'access_restricted',message:'字幕需要登录'}:{status:'author_captions_absent'},
  transcriber:{profile:{backend:'authored'},status:async()=>({available:true,local_only:true,model_download:false}),
   run:async({workDirectory})=>{runs++;await writeFile(path.join(workDirectory,'result.json'),JSON.stringify({
    title:doc.title,language:'en',segments:[{id:'asr',start:0,end:2,text:'Verified local transcript.'}]}));}},
 });
 commit(f.library,episodeProject);
 const [audio,captions]=await f.acquire();
 await until(()=>f.jobs.get(captions.id),job=>job.state==='failed');
 await until(()=>f.jobs.get(audio.id),job=>job.state==='ready');
 assert.equal(runs,0);
 await f.jobs.action(captions.id,'retry');
 await until(()=>f.jobs.list(doc.key),jobs=>jobs.some(job=>job.kind==='transcribe'&&job.state==='ready'));
 assert.equal((await f.jobs.get(captions.id)).state,'absent');
 assert.equal(f.library.get(doc.key).document.segments[0].text,'Verified local transcript.');
 assert.equal(f.calls,1);assert.equal(runs,1);
});

test('history does not use live slots and acquisition never publishes a rejected half-pair',async t=>{
 const f=await fixture(t);
 await f.jobs.shutdown();
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(path.join(f.directory,'jobs','source-jobs.sqlite'));
 const captionId=randomUUID(),owner=f.media.owner(doc.key);
 try{
  const insert=db.prepare("INSERT INTO jobs(id,document_key,binding,source,kind,state,request,created,updated) VALUES(?,?,?,?,?,?,'{}',1,1)");
  db.exec('BEGIN');
  for(let i=0;i<256;i++)insert.run(randomUUID(),'history-'+i,'old-'+i,'archived','download','ready');
  insert.run(captionId,doc.key,owner.binding,owner.source,'captions','failed');
  db.exec('COMMIT');
 }finally{db.close();}
 await f.restart();
 await assert.rejects(f.acquire({after_transcription_review:'codex'}),/精校选择不同/);
 assert.deepEqual((await f.jobs.list(doc.key)).map(j=>j.id),[captionId]);
 assert.equal(f.calls,0);
 const [download,caption]=await f.acquire();
 assert.equal(caption.id,captionId);
 await until(()=>f.jobs.get(download.id),j=>j.state==='ready');
 await f.restart();
 assert.equal((await f.acquire())[0].id,download.id);
 assert.equal(f.calls,1);
});
test('two enclosure hosts can transfer together, a busy host cannot block the other slot',async t=>{
 const entered=new Map();
 const f=await fixture(t,{download:async({url},{signal})=>{
  await new Promise((resolve,reject)=>{
   entered.set(url,resolve);
   signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  return {body:Buffer.from(url),type:'audio/mpeg'};
 }});
 const inputs=[doc,...['example.test','second.test','third.test'].map((host,i)=>({
  ...doc,key:'concurrent-'+i,podcast_source:{...doc.podcast_source,media_url:'https://'+host+'/'+i+'.mp3'}
 }))];
 const jobs=[];
 for(const document of inputs){if(document!==doc)commit(f.library,document);jobs.push(await createFor(f,document,'download'));}
 const url=i=>inputs[i].podcast_source.media_url;
 await until(()=>entered.size,n=>n===2);
 assert.deepEqual(new Set(entered.keys()),new Set([url(0),url(2)]));
 assert.equal((await f.jobs.get(jobs[1].id)).state,'queued');
 assert.equal((await f.jobs.get(jobs[3].id)).state,'queued');
 entered.get(url(2))();
 await until(()=>entered.has(url(3)),Boolean);
 assert.ok(!entered.has(url(1)));
 await f.jobs.action(jobs[0].id,'cancel');
 await until(()=>entered.has(url(1)),Boolean);
 for(const i of [1,3])entered.get(url(i))();
 await until(()=>f.jobs.activity().active,n=>n===0);
 for(const i of [1,2,3])assert.equal((await f.jobs.get(jobs[i].id)).state,'ready');
});
test('a new transcription verifies at admission and on both sides of inference',async t=>{
 const f=await fixture(t);
 await saveFor(f,doc);
 const snapshots=[],read=f.media.read,input=f.media.localInput;
 t.mock.method(f.media,'read',(...args)=>{snapshots.push(args[2]?.verify===false?'metadata':'admission');return read(...args);});
 t.mock.method(f.media,'localInput',(...args)=>{snapshots.push('worker');return input(...args);});
 const job=await f.create('transcribe');
 await until(()=>f.jobs.get(job.id),j=>j.state==='ready');
 assert.deepEqual(snapshots,['metadata','admission','worker','worker']);
});
test('a capacity failure is actionable and distinct from a network error',async t=>{
 const f=await fixture(t,{download:async()=>({body:Buffer.from('1234'),size:4,type:'audio/mpeg'})});
 const small=await createSourceMediaStore({directory:path.join(f.directory,'small'),libraryStore:f.library,budget:3});
 t.after(()=>small.shutdown());
 t.mock.method(f.media,'save',small.save);
 const job=await f.create('download');
 const failed=await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 assert.match(failed.error,/COCONUT_SOURCE_MEDIA_BUDGET_MIB/);
 assert.doesNotMatch(failed.error,/网络/);
});

test('one remaining live slot cannot start half of a two-task acquisition',async t=>{
 const f=await fixture(t,{download:async(_,{signal})=>delay(30000,null,{signal})});
 const ids=Array.from({length:255},()=>randomUUID());
 const {binding,source}=f.media.owner(doc.key);
 await f.jobs.shutdown();
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(path.join(f.directory,'jobs','source-jobs.sqlite'));
 try{
  db.exec('BEGIN');
  const insert=db.prepare("INSERT INTO jobs(id,document_key,binding,source,kind,state,request,created,updated) VALUES(?,?,?,?,'download','interrupted','{}',1,1)");
  for(const id of ids)insert.run(id,doc.key,binding,source);
  db.exec('COMMIT');
 }finally{db.close();}
 await f.restart();
 for(const id of ids)await f.jobs.action(id,'retry');
 assert.equal(f.jobs.activity().active,255);
 const next={...doc,key:'last-slot'};commit(f.library,next);
 const data={key:next.key,source:f.media.owner(next.key).source};
 await assert.rejects(f.acquire(data),/来源任务队列已满/);
 assert.deepEqual(await f.jobs.list(next.key),[]);
 assert.equal(f.jobs.activity().active,255);
 await f.jobs.action(ids.at(-1),'cancel');
 assert.deepEqual((await f.acquire(data)).map(j=>j.kind),['download','captions']);
});

test('retry re-checks transcript presence and conflicting active jobs after async probes',async t=>{
 let probes=0,entered=false,release;
 const gate=new Promise(resolve=>{release=resolve;});
 const f=await fixture(t,{transcriber:{profile:{backend:'authored'},status:async()=>{if(++probes>1){entered=true;await gate;}return {available:true};},run:async()=>{throw Error('retry test');}}});
 await saveFor(f,doc);
 const job=await f.create('transcribe');
 await until(()=>f.jobs.get(job.id),j=>j.state==='failed');
 const retrying=f.jobs.action(job.id,'retry');
 const rejected=assert.rejects(retrying,error=>error.status===409&&/已有文字稿/.test(error.message));
 await until(async()=>entered,Boolean);
 // Add a transcript while retry is awaiting transcriber.status().
 commit(f.library,{...doc,segments:[{id:'a',start:0,end:1,text:'Added transcript'}]});
 release();
 await rejected;
 assert.equal((await f.jobs.get(job.id)).state,'failed');
});
