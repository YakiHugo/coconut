import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm,readFile,readdir,appendFile,writeFile,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createLibraryStore} from '../desktop/library-store.mjs';
import {createSourceMediaStore} from '../desktop/source-media.mjs';
import {createSourceJobs} from '../desktop/source-jobs.mjs';
import {createPublicFetcher} from '../desktop/public-http.mjs';
import {createPodcastSources} from '../desktop/podcast-sources.mjs';

// Only the socket destination is injected. Exercise real HTTP responses,
// interrupted streams, the SQLite task ledger and private media files together.
const hash=value=>createHash('sha256').update(value).digest('hex');
const mediaUrl='http://media.example.org/show.mp3',feedUrl='http://publisher.example.org/feed.xml';
const bytes=Buffer.from('ID3 authored podcast fixture with a tail');
const cut=11,etag='"episode-v1"',type='audio/mpeg',key='resume-fixture';
const headers={'Content-Type':type,'Content-Length':bytes.length,ETag:etag};
const suffixHeaders={'Content-Type':type,ETag:etag,'Content-Length':bytes.length-cut,
 'Content-Range':'bytes '+cut+'-'+(bytes.length-1)+'/'+bytes.length};

async function until(read,accept,label){
 for(let index=0;index<500;index++){
  const value=await read();
  if(accept(value))return value;
  await delay(10);
 }
 assert.fail('Timed out waiting for '+label);
}

async function fixture(t,{rss=false}={}){
 const directory=await mkdtemp(path.join(tmpdir(),'coconut-resume-')),files=path.join(directory,'media');
 const requests=[];
 let enclosure=mediaUrl,feedReads=0;
 const server=http.createServer((req,res)=>{
  if(req.url==='/feed.xml'){
   feedReads++;
   assert.equal(req.headers['if-range'],undefined);
   res.writeHead(200,{'Content-Type':'application/rss+xml'});
   res.end('<rss><channel><item><guid>episode</guid><enclosure type="'+type+'" url="'+enclosure+'"/></item></channel></rss>');
   return;
  }
  requests.push({headers:req.headers,res});
 });
 let library,media,jobs,jobId;
 async function stop(){
  await jobs?.shutdown();
  await media?.shutdown();
  library?.close();
  jobs=media=library=null;
 }
 t.after(async()=>{
  await stop();
  server.closeAllConnections();
  server.close();
  await rm(directory,{recursive:true,force:true});
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 async function start(){
  library=await createLibraryStore({directory});
  if(!library.get(key)){
   const document={key,title:'Authored podcast',source_url:mediaUrl,project_kind:'audio_only',segments:[],
    podcast_source:{media_url:mediaUrl,media_kind:'audio',...(rss?{feed_url:feedUrl,episode_id:hash('episode')}:{kind:'direct_media'})}};
   library.commit({protocolVersion:1,epoch:library.describe().epoch,key,receiptKey:randomUUID(),expected:null,action:'put',document});
  }
  const fetchResource=createPublicFetcher({
   lookup:async()=>[{address:'93.184.216.34',family:4}],
   request:(url,{headers,signal},callback)=>http.request({hostname:'127.0.0.1',port:server.address().port,path:url.pathname,agent:false,headers,signal},callback)
  });
  media=await createSourceMediaStore({directory:files,libraryStore:library});
  jobs=await createSourceJobs({directory:path.join(directory,'jobs'),libraryStore:library,mediaStore:media,
   podcastSources:createPodcastSources({fetchResource})});
 }
 await start();
 const binding=media.owner(key).binding,part=path.join(files,binding+'.part'),meta=path.join(files,binding+'.resume');
 const state=expected=>until(()=>jobs.get(jobId),job=>job.state===expected,expected);
 const request=index=>until(()=>requests[index],Boolean,'media request '+index);
 const artifacts=async()=> (await readdir(files)).filter(name=>/\.(part|resume|tmp)$/.test(name));
 const retry=()=>jobs.action(jobId,'retry');
 async function startTransfer(responseHeaders=headers){
  const job=await jobs.create({protocolVersion:1,operation_id:randomUUID(),libraryId:library.describe().epoch,
   key,source:media.owner(key).source,kind:'download',consent:true});
  jobId=job.id;
  const first=await request(0);
  assert.equal(first.headers.range,undefined);
  first.res.writeHead(200,responseHeaders);
  first.res.write(bytes.subarray(0,cut));
  return first.res;
 }
 async function interrupt({shutdown=false}={}){
  const response=await startTransfer();
  await until(()=>stat(part).catch(error=>{if(error.code!=='ENOENT')throw error;}),info=>info?.size===cut,'prefix on disk');
  assert.equal(await media.read(key),null);
  if(shutdown){await stop();await start();await state('interrupted');}
  else{response.destroy();await state('failed');}
  assert.equal(await media.read(key),null);
  assert.deepEqual(JSON.parse(await readFile(meta,'utf8')),{binding,offset:cut,etag,totalBytes:bytes.length,type,
   sha256:hash(bytes.subarray(0,cut)),urlHash:hash(mediaUrl)});
 }
 async function verify(expected=bytes){
  const result=await state('ready');
  const digest=hash(expected),record=await media.read(key);
  assert.equal(record.sha256,digest);
  assert.equal(record.size,expected.length);
  assert.deepEqual(await readFile(path.join(files,digest+'.media')),expected);
  assert.deepEqual(JSON.parse(result.phase),{phase:'save',receivedBytes:expected.length,totalBytes:expected.length});
  assert.deepEqual(await artifacts(),[]);
 }
 async function retryFromStart(){
  const count=requests.length;
  await retry();
  const full=await request(count);
  assert.equal(full.headers.range,undefined);
  assert.equal(full.headers['if-range'],undefined);
  full.res.writeHead(200,headers);
  full.res.end(bytes);
  await verify();
 }
 return {requests,request,state,startTransfer,interrupt,artifacts,retry,retryFromStart,verify,part,
  get feedReads(){return feedReads;},set enclosure(url){enclosure=url;},
  restart:async()=>{await stop();await start();},
  cancel:()=>jobs.action(jobId,'cancel'),
  offset:()=>until(()=>jobs.get(jobId),job=>JSON.parse(job.phase||'{}').receivedBytes===cut,'resumed progress')};
}

test('an interrupted publisher transfer resumes after restart, verifies the prefix and discards an uncheckpointed tail',async t=>{
 const f=await fixture(t,{rss:true});
 await f.interrupt();
 await appendFile(f.part,'extra');
 await f.restart();
 assert.equal(f.requests.length,1);
 await f.retry();
 const next=await f.request(1);
 assert.equal(f.feedReads,2);
 assert.equal(next.headers.range,'bytes='+cut+'-');
 assert.equal(next.headers['if-range'],etag);
 next.res.writeHead(206,suffixHeaders);
 next.res.flushHeaders();
 await f.offset();
 next.res.end(bytes.subarray(cut));
 await f.verify();
});

test('shutdown keeps a resumable prefix, while explicit cancellation discards it before another retry',async t=>{
 const f=await fixture(t);
 await f.interrupt({shutdown:true});
 await f.retry();
 const resumed=await f.request(1);
 assert.equal(resumed.headers['if-range'],etag);
 resumed.res.writeHead(206,suffixHeaders);
 resumed.res.flushHeaders();
 await f.offset();
 await f.cancel();
 await until(f.artifacts,names=>!names.length,'cancellation cleanup');
 await f.restart();
 await f.state('cancelled');
 await f.retryFromStart();
});

for(const stage of ['interrupted','resuming'])test('cancel then immediately shut down without retaining a prefix ('+stage+')',async t=>{
 const f=await fixture(t);
 await f.interrupt({shutdown:true});
 if(stage==='resuming'){
  await f.retry();
  const next=await f.request(1);
  next.res.writeHead(206,suffixHeaders);
  next.res.flushHeaders();
  await f.offset();
 }
 await f.cancel();
 await f.restart();
 await f.state('cancelled');
 assert.deepEqual(await f.artifacts(),[]);
 await f.retryFromStart();
});

test('same-length corruption of a local prefix forces an unconditional full request',async t=>{
 const f=await fixture(t);
 await f.interrupt();
 await writeFile(f.part,Buffer.alloc(cut,0x5a));
 await f.retryFromStart();
});

test('weak validators do not turn an incomplete temporary stream into a restartable prefix',async t=>{
 const f=await fixture(t);
 const response=await f.startTransfer({...headers,ETag:'W/'+etag});
 await until(f.artifacts,names=>names.some(name=>name.endsWith('.tmp')),'temporary file');
 response.destroy();
 await f.state('failed');
 assert.deepEqual(await f.artifacts(),[]);
 await f.restart();
 await f.retryFromStart();
});

for(const status of [200,206])test('a changed ETag on HTTP '+status+' never splices two versions of a recording',async t=>{
 const f=await fixture(t);
 await f.interrupt();
 await f.retry();
 const attempted=await f.request(1),changed=Buffer.alloc(bytes.length,0x73);
 assert.equal(attempted.headers['if-range'],etag);
 let full=attempted;
 if(status===206){
  attempted.res.writeHead(206,{...suffixHeaders,ETag:'"episode-v2"'});
  attempted.res.end(changed.subarray(cut));
  full=await f.request(2);
  assert.equal(full.headers.range,undefined);
  assert.equal(full.headers['if-range'],undefined);
 }
 full.res.writeHead(200,{...headers,ETag:'"episode-v2"'});
 full.res.end(changed);
 await f.verify(changed);
});

test('a removed publisher enclosure blocks a retry before any conditional media request',async t=>{
 const f=await fixture(t,{rss:true});
 await f.interrupt();
 f.enclosure='http://media.example.org/other.mp3';
 await f.retry();
 assert.match((await f.state('failed')).error,/enclosure/);
 assert.equal(f.feedReads,2);
 assert.equal(f.requests.length,1);
});

test('a disconnect immediately after resume headers keeps the last checkpoint reusable',async t=>{
 const f=await fixture(t);
 await f.interrupt();
 await f.retry();
 const broken=await f.request(1);
 broken.res.writeHead(206,suffixHeaders);
 broken.res.flushHeaders();
 broken.res.destroy();
 await f.state('failed');
 await f.retry();
 const resumed=await f.request(2);
 assert.equal(resumed.headers.range,'bytes='+cut+'-');
 resumed.res.writeHead(206,suffixHeaders);
 resumed.res.end(bytes.subarray(cut));
 await f.verify();
});
