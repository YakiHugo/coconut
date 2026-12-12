import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import {createHash} from 'node:crypto';
import { createPublicFetcher, isPublicAddress, publicUrl } from '../desktop/public-http.mjs';
import {createPodcastSources,parsePodcastFeed} from '../desktop/podcast-sources.mjs';
import {createCaptionShortLinkResolver} from '../desktop/caption-short-link.mjs';
const allowed=new Set(['text/plain']);
function fakeTransport(responses) {
 const calls=[];
 const request=(url,options,callback)=>{
  calls.push({url:url.href,options});const req=new EventEmitter();
  req.end=()=>queueMicrotask(()=>{
   const spec=responses.shift();if(!spec){req.emit('error',new Error('No fixture'));return;}
   if(spec.error){req.emit('error',spec.error);return;}
   const stream=Readable.from(spec.chunks||[Buffer.from(spec.body||'OK')]);stream.statusCode=spec.status||200;stream.headers={'content-type':'text/plain',...(spec.headers||{})};callback(stream);
  });return req;
 };
 return {calls,request};
}
const lookup=async()=>[{address:'93.184.216.34',family:4}];
test('official Bilibili short link checks and pins only its first request, returning canonical identity',async()=>{
 const target='https://www.bilibili.com/video/BV1xx411c7mD?share=1';
 const t=fakeTransport([{status:302,headers:{location:target,'set-cookie':'secret=value'}},{body:'MUST NOT FETCH'}]);
 const names=[];const resolve=createCaptionShortLinkResolver({fetch:createPublicFetcher({lookup:async host=>{names.push(host);return lookup();},request:t.request})});
 assert.equal(await resolve('https://b23.tv/Ab12'),'https://www.bilibili.com/video/BV1xx411c7mD');
 assert.deepEqual(names,['b23.tv']);assert.equal(t.calls.length,1);assert.equal(t.calls[0].options.headers.Cookie,undefined);assert.equal(t.calls[0].options.agent,false);
 t.calls[0].options.lookup('b23.tv',{},(error,address)=>{assert.equal(error,null);assert.equal(address,'93.184.216.34');});
});
test('Bilibili short resolver refuses nonofficial input before transport',async()=>{
 let calls=0;const resolve=createCaptionShortLinkResolver({fetch:async()=>{calls++;throw Error('unexpected');}});
 for(const url of ['http://b23.tv/Ab12','https://www.b23.tv/Ab12','https://b23.tv.evil.org/Ab12','https://b23.tv/Ab12?share=1','https://b23.tv/Ab12#fragment','https://b23.tv/Ab12/','https://b23.tv/a/b','https://user@b23.tv/Ab12','https://b23.tv:443/Ab12'])await assert.rejects(resolve(url));
 assert.equal(calls,0);
});
test('Bilibili short redirect cannot follow chains, private/signed targets, other providers or downgrade',async()=>{
 for(const location of ['https://b23.tv/Other','/Other','https://127.0.0.1/video/BV1xx411c7mD','https://www.bilibili.com/video/BV1xx411c7mD?token=PRIVATE','http://www.bilibili.com/video/BV1xx411c7mD','https://youtu.be/BaW_jenozKc','https://evil.org/video/BV1xx411c7mD','https://www.bilibili.com/video/BV1xx411c7mD?p=2','https://www.bilibili.com/video/BV1xx411c7mD?p=1&p=2',undefined]){
  const t=fakeTransport([{status:302,headers:{location}},{body:'MUST NOT FETCH'}]);
  const resolve=createCaptionShortLinkResolver({fetch:createPublicFetcher({lookup,request:t.request})});await assert.rejects(resolve('https://b23.tv/Ab12'));assert.equal(t.calls.length,1);
 }
 const plain=fakeTransport([{status:200,body:'not a redirect'}]);await assert.rejects(createCaptionShortLinkResolver({fetch:createPublicFetcher({lookup,request:plain.request})})('https://b23.tv/Ab12'));assert.equal(plain.calls.length,1);
 const privateDNS=fakeTransport([]);await assert.rejects(createCaptionShortLinkResolver({fetch:createPublicFetcher({lookup:async()=>[{address:'127.0.0.1',family:4}],request:privateDNS.request})})('https://b23.tv/Ab12'));assert.equal(privateDNS.calls.length,0);
});
test('public IP validation covers IPv4 obfuscation, mapped IPv6, link-local, reserved and transition ranges',()=>{
 for(const ip of ['127.0.0.1','0.0.0.0','10.1.2.3','100.64.0.1','169.254.169.254','172.16.5.1','192.168.1.1','192.0.0.8','192.0.2.1','198.18.0.1','224.0.0.1','255.255.255.255','::1','::ffff:8.8.8.8','fe80::1','fc00::1','2001:db8::1','2002:7f00:1::','2001::1','3fff::1'])assert.equal(isPublicAddress(ip),false,ip);
 for(const ip of ['8.8.8.8','93.184.216.34','2606:4700:4700::1111'])assert.equal(isPublicAddress(ip),true,ip);
 for(const url of ['http://2130706433/a','http://0177.0.0.1/a','http://0x7f000001/a','http://[::1]/a','http://localhost/a','http://foo.local/a','https://u:p@example.org/a','file:///etc/passwd','https://example.org:444/a','https://example.org/a?token=secret','https://example.org/a?X-Amz-Signature=secret','https://example.org./a'])assert.throws(()=>publicUrl(url),undefined,url);
 assert.equal(publicUrl('https://[2606:4700:4700::1111]/a').hostname,'[2606:4700:4700::1111]');
});
test('DNS is checked once per request and socket lookup is pinned to exactly that public record',async()=>{
 let resolutions=0;const {request,calls}=fakeTransport([{body:'hello',headers:{'content-length':'5'}}]);
 const fetch=createPublicFetcher({lookup:async()=>{resolutions++;return lookup();},request});const response=await fetch('https://example.org/feed',{types:allowed});
 assert.equal(response.body.toString(),'hello');assert.equal(resolutions,1);assert.equal(calls[0].options.agent,false);assert.deepEqual(calls[0].options.headers,{'User-Agent':'Coconut/0.1 public-podcast-reader','Accept':'*/*','Accept-Encoding':'identity'});
 calls[0].options.lookup('attacker.example',{},(error,address,family)=>{assert.equal(error,null);assert.equal(address,'93.184.216.34');assert.equal(family,4);});
 calls[0].options.lookup('attacker.example',{all:true},(error,records)=>{assert.equal(error,null);assert.deepEqual(records,[{address:'93.184.216.34',family:4}]);});
});
test('mixed public/private DNS answers fail closed without making a request',async()=>{
 const {request,calls}=fakeTransport([]);const fetch=createPublicFetcher({lookup:async()=>[...await lookup(),{address:'10.0.0.1',family:4}],request});
 await assert.rejects(fetch('https://example.org/feed'),/非公开地址/);assert.equal(calls.length,0);
});
test('every redirect destination is revalidated and DNS pinned without forwarding cookies',async()=>{
 const {request,calls}=fakeTransport([{status:302,headers:{location:'https://cdn.example.org/feed','set-cookie':'secret=value'}},{body:'final'}]);
 const names=[];const fetch=createPublicFetcher({lookup:async host=>{names.push(host);return lookup();},request});const result=await fetch('https://example.org/feed',{types:allowed});
 assert.equal(result.body.toString(),'final');assert.deepEqual(names,['example.org','cdn.example.org']);assert.equal(calls[1].options.headers.Cookie,undefined);
 for(const location of ['http://127.0.0.1/secret','http://cdn.example.org/feed','https://user:secret@example.org/feed','https://cdn.example.org/feed?access_token=secret']){
  const t=fakeTransport([{status:302,headers:{location}}]);await assert.rejects(createPublicFetcher({lookup,request:t.request})('https://example.org/feed'));assert.equal(t.calls.length,1);
 }
});
test('redirect DNS rebinding to private and unbounded redirect loops fail closed',async()=>{
 const t=fakeTransport([{status:302,headers:{location:'https://evil.example.org/feed'}}]);let n=0;
 await assert.rejects(createPublicFetcher({lookup:async()=>++n===1?lookup():[{address:'127.0.0.1',family:4}],request:t.request})('https://example.org/feed'),/非公开/);assert.equal(t.calls.length,1);
 const loop=fakeTransport(Array.from({length:5},()=>({status:302,headers:{location:'/again'}})));await assert.rejects(createPublicFetcher({lookup,request:loop.request})('https://example.org/feed'),/重定向过多/);assert.equal(loop.calls.length,5);
});
test('body, declared length, content type, compression and HTTP status are bounded before parser use',async()=>{
 const cases=[{body:'abcd',headers:{'content-length':'4'}},{chunks:[Buffer.from('ab'),Buffer.from('cd')]},{headers:{'content-length':'NaN'}},{body:'ab',headers:{'content-length':'3'}},{headers:{'content-type':'text/html'}},{headers:{'content-encoding':'gzip'}},{status:401},{status:206}];
 for(const spec of cases){const t=fakeTransport([spec]);await assert.rejects(createPublicFetcher({lookup,request:t.request})('https://example.org/feed',{maxBytes:3,types:allowed}));}
});
test('download progress reports accepted bytes at most once per second plus completion with known or unknown totals',async t=>{
 let now=1000;t.mock.method(Date,'now',()=>now);
 for(const totalBytes of [4,null]){
  const progress=[];
  async function* chunks(){for(let index=0;index<4;index++){now+=400;yield Buffer.from('a');}}
  const transport=fakeTransport([{chunks:chunks(),headers:totalBytes===null?{}:{'content-length':String(totalBytes)}}]);
  const result=await createPublicFetcher({lookup,request:transport.request})('https://example.org/audio',{onProgress:value=>progress.push(value)});
  assert.equal(result.body.toString(),'aaaa');
  assert.deepEqual(progress,[{receivedBytes:0,totalBytes},{receivedBytes:3,totalBytes},{receivedBytes:4,totalBytes}]);
 }
});
test('download progress ignores redirects and rejected headers, and never reports over-limit or incomplete bytes as completed',async()=>{
 for(const [response,maxBytes,expected] of [
  [{status:403},3,[]],
  [{headers:{'content-length':'4'}},3,[]],
  [{chunks:[Buffer.from('abcd')]},3,[{receivedBytes:0,totalBytes:null}]],
  [{body:'ab',headers:{'content-length':'3'}},3,[{receivedBytes:0,totalBytes:3}]],
 ]){
  const progress=[],transport=fakeTransport([{status:302,headers:{location:'/final'}},response]);
  await assert.rejects(createPublicFetcher({lookup,request:transport.request})('https://example.org/audio',{maxBytes,onProgress:value=>progress.push(value)}));
  assert.deepEqual(progress,expected);
 }
});
test('media inspection only accepts supported actual MIME and stops before downloading body',async()=>{
 const t=fakeTransport([{headers:{'content-type':'audio/mpeg','content-length':'100'},body:'must not download'}]);
 const response=await createPublicFetcher({lookup,request:t.request})('https://example.org/media',{maxBytes:1,maxMediaBytes:100,inspectMedia:true,types:allowed,onProgress:()=>assert.fail('inspection must not report downloaded bytes')});
 assert.equal(response.body.length,0);assert.equal(response.length,100);assert.equal(response.type,'audio/mpeg');
 const hls=fakeTransport([{headers:{'content-type':'application/vnd.apple.mpegurl'},body:'playlist'}]);await assert.rejects(createPublicFetcher({lookup,request:hls.request})('https://example.org/media',{inspectMedia:true,types:allowed}),/内容类型/);
});
test('abort during DNS and DNS timeout do not start a connection; diagnostic errors contain no URLs',async()=>{
 const t=fakeTransport([]),controller=new AbortController();const fetch=createPublicFetcher({lookup:()=>new Promise(()=>{}),request:t.request});
 const pending=fetch('https://example.org/feed',{signal:controller.signal});controller.abort();await assert.rejects(pending,/取消或超时/);assert.equal(t.calls.length,0);
 const keepAlive=setTimeout(()=>{},100);try{await assert.rejects(fetch('https://example.org/feed',{timeoutMs:10}),/取消或超时/);}finally{clearTimeout(keepAlive);}
 const error=Object.assign(new Error('PRIVATE PATH OR SECRET'),{code:'ENOTFOUND'});await assert.rejects(createPublicFetcher({lookup:async()=>{throw error;},request:t.request})('https://example.org/feed'),e=>!e.message.includes('SECRET'));
});
test('known CDN signatures and credential naming variants are refused before DNS',()=>{
 for(const key of ['auth_key','hdnts','hdnea','accessToken','access-token','Policy','Key-Pair-Id','X-Amz-Credential','apiKey','refresh_token'])assert.throws(()=>publicUrl('https://example.org/a?'+key+'=secret'),/访问令牌|签名/);
});
test('deadline and cancellation terminate requests waiting for headers or stalled mid-body',async()=>{
 for(const mode of ['headers','body'])for(const cancel of [false,true]){
  let destroyed=false;const controller=new AbortController();
  const request=(_url,options,callback)=>{
   const req=new EventEmitter();req.end=()=>queueMicrotask(()=>{
    let stream;
    if(mode==='body'){stream=new Readable({read(){}});stream.statusCode=200;stream.headers={'content-type':'text/plain'};callback(stream);stream.push(Buffer.from('a'));}
    options.signal.addEventListener('abort',()=>{destroyed=true;stream?.destroy(new Error('aborted'));req.emit('error',new Error('aborted'));},{once:true});
   });return req;
  };
  const hold=setTimeout(()=>{},100),fetch=createPublicFetcher({lookup,request});
  try{const pending=fetch('https://example.org/feed',{timeoutMs:20,signal:controller.signal});if(cancel)setTimeout(()=>controller.abort(),5);await assert.rejects(pending,/取消或超时/);assert.equal(destroyed,true);}finally{clearTimeout(hold);}
 }
});
test('stream consumption receives bounded chunks and no buffered body receipt',async()=>{
 const t=fakeTransport([{chunks:[Buffer.from('abc'),Buffer.from('def')],headers:{'content-length':'6'}}]);
 let count=0;const result=await createPublicFetcher({lookup,request:t.request})('https://example.com/audio',{types:allowed,consume:async({body,length})=>{assert.equal(length,6);for await(const chunk of body)count+=chunk.length;return 'saved';}});
 assert.equal(count,6);assert.equal(result.body,undefined);assert.equal(result.consumed,'saved');
});
test('stream validator fails before EOF for truncated, oversized or empty media',async()=>{
 for(const spec of [{body:'abc',headers:{'content-length':'4'}},{body:'123456'},{chunks:[]}]){
  const t=fakeTransport([spec]);let ended=false;
  await assert.rejects(createPublicFetcher({lookup,request:t.request})('https://example.com/audio',{types:allowed,maxBytes:5,consume:async({body})=>{for await(const chunk of body){}ended=true;}}));
  assert.equal(ended,false,'consumer must not commit after invalid EOF');
 }
});
test('partial or rejected consumers do not produce a successful download receipt',async()=>{
 for(const consume of [async()=>{},async()=>{throw Error('storage full');}]){
  const t=fakeTransport([{body:'abc'}]);await assert.rejects(createPublicFetcher({lookup,request:t.request})('https://example.com/audio',{types:allowed,consume}));
 }
});
test('storage exhaustion during streaming does not report a network failure or a private path',async()=>{
 const t=fakeTransport([{body:'abc'}]);
 await assert.rejects(createPublicFetcher({lookup,request:t.request})('https://example.com/audio',{
  types:allowed,consume:async()=>{throw Object.assign(Error('PRIVATE/path'),{code:'ENOSPC'});}
 }),error=>error.code==='SOURCE_STORAGE'&&/磁盘空间不足/.test(error.message)&&!error.message.includes('PRIVATE'));
});
test('stream abort waits for consumer cleanup before rejecting the operation',async()=>{
 const controller=new AbortController();let cleaned=false;
 const t=fakeTransport([{body:'abc'}]);
 const fetcher=createPublicFetcher({lookup,request:t.request});
 await assert.rejects(fetcher('https://example.com/audio',{types:allowed,signal:controller.signal,consume:async({body})=>{
  try{controller.abort();for await(const chunk of body){}}finally{await new Promise(resolve=>setTimeout(resolve,10));cleaned=true;}
 }}));assert.equal(cleaned,true);
});
test('stream progress failures reject the consumer before commit and wait for cleanup',async t=>{
 let now=1000;t.mock.method(Date,'now',()=>now+=1000);
 for(const failure of ['chunk','completion']){
  let callbacks=0,committed=false,cleaned=false;
  const received=[];
  async function* chunks(){for(const text of ['first','second'])yield Buffer.from(text);}
  const transport=fakeTransport([{chunks:chunks()}]);
  await assert.rejects(createPublicFetcher({lookup,request:transport.request})('https://example.com/audio',{
   types:allowed,
   onProgress:()=>{if(++callbacks===(failure==='chunk'?3:4))throw Error('progress failure');},
   consume:async({body})=>{
    try{for await(const chunk of body)received.push(chunk.toString());committed=true;}
    finally{await new Promise(resolve=>setImmediate(resolve));cleaned=true;}
   },
  }),/公开来源传输中断/);
  assert.equal(committed,false);
  assert.equal(cleaned,true);
  assert.deepEqual(received,failure==='chunk'?['first']:['first','second']);
 }
});

const audioURL='https://cdn.example.org/episode.mp3';
const digest=url=>createHash('sha256').update(url).digest('hex');
const prefix={offset:3,totalBytes:8,type:'audio/mpeg',etag:'"v1"',urlHash:digest(audioURL)};
const suffix={'content-type':'audio/mpeg','content-range':'bytes 3-7/8','content-length':'5',etag:'"v1"'};
const complete={body:'abcdefgh',headers:{'content-type':'audio/mpeg','content-length':'8',etag:'"v2"'}};
function mediaTransport(responses){
 const {request,calls}=fakeTransport(responses);
 const sources=createPodcastSources({fetchResource:createPublicFetcher({lookup,request})});
 const progress=[],consumed=[];
 const download=(data={url:audioURL},options={})=>sources.downloadMedia(data,{
  resume:prefix,onProgress:value=>progress.push(value),consume:async({transfer,size,body})=>{
   const pieces=[];
   for await(const bytes of body)pieces.push(bytes);
   consumed.push({transfer,size,text:Buffer.concat(pieces).toString()});
  },...options
 });
 return {download,calls,progress,consumed};
}
test('validated media suffixes keep full size and cumulative progress with or without Content-Length',async()=>{
 for(const length of ['5',undefined]){
  const t=mediaTransport([{status:206,headers:{...suffix,'content-length':length},body:'defgh'}]);
  const receipt=await t.download();
  assert.equal(receipt.size,8);
  assert.equal(receipt.transfer,undefined);
  assert.equal(t.calls[0].options.headers.Range,'bytes=3-');
  assert.equal(t.calls[0].options.headers['If-Range'],'"v1"');
  assert.deepEqual(t.progress,[{receivedBytes:3,totalBytes:8},{receivedBytes:8,totalBytes:8}]);
  assert.deepEqual(t.consumed,[{transfer:prefix,size:8,text:'defgh'}]);
 }
});
test('If-Range full responses replace the prefix and only strong, known-sized media can be checkpointed',async()=>{
 for(const etag of ['"v2"',undefined,'W/"weak"','unquoted','"invalid space"','"embedded"quote"','"line\nbreak"','"'+'a'.repeat(511)+'"']){
  const t=mediaTransport([{...complete,headers:{...complete.headers,etag}}]);
  await t.download();
  assert.equal(t.calls.length,1);
  assert.equal(t.progress[0].receivedBytes,0);
  assert.deepEqual(t.consumed,[{text:complete.body,size:8,transfer:etag==='"v2"'?{...prefix,offset:0,etag}:undefined}]);
 }
 const unknown=mediaTransport([{...complete,headers:{...complete.headers,'content-length':undefined}}]);
 await unknown.download();
 assert.deepEqual(unknown.consumed,[{text:complete.body,size:undefined,transfer:undefined}]);
});
test('a rejected or inconsistent byte range retries once without If-Range, before consuming any body',async()=>{
 for(const mismatch of [
  {etag:'"v2"'},{etag:undefined},{etag:'W/"v1"'},{'content-type':'audio/mp4'},{'content-encoding':'gzip'},
  {'content-length':'6'},{'content-length':'invalid'},{'content-range':'bytes 3-7/9'},
  {'content-range':'bytes 2-7/8'},{'content-range':'bytes 3-6/8'},{'content-range':undefined},null
 ]){
  const first=mismatch?{status:206,headers:{...suffix,...mismatch},body:'wrong'}:{status:416};
  const t=mediaTransport([first,complete]);
  await t.download();
  assert.equal(t.calls.length,2);
  assert.equal(t.calls[1].options.headers.Range,undefined);
  assert.equal(t.calls[1].options.headers['If-Range'],undefined);
  assert.equal(t.calls[0].options.signal,t.calls[1].options.signal,'the original deadline is retained');
  assert.deepEqual(t.progress.map(p=>p.receivedBytes),[0,8]);
  assert.deepEqual(t.consumed,[{transfer:{...prefix,offset:0,etag:'"v2"'},size:8,text:complete.body}]);
 }
 for(const status of [206,416]){
  const t=mediaTransport([{status:416},{status,headers:suffix},complete]);
  await assert.rejects(t.download(),{code:'SOURCE_HTTP'});
  assert.equal(t.calls.length,2);
  assert.equal(t.consumed.length,0);
 }
});
test('a range request does not retry failed access or an interrupted, empty or oversized stream',async()=>{
 for(const response of [{status:403},{status:429},{status:206,body:'shorter',headers:suffix},
   {status:206,chunks:[],headers:suffix},{status:206,body:'def',headers:suffix},{status:200,headers:suffix}]){
  const t=mediaTransport([response,complete]);
  await assert.rejects(t.download());
  assert.equal(t.calls.length,1);
  assert.equal(t.consumed.length,0);
 }
});
test('only the exact final URL gets range headers, never another redirect hop or the publisher feed',async()=>{
 const feedUrl='https://publisher.example.org/feed.xml',mediaUrl='https://publisher.example.org/episode';
 const body='<rss><channel><item><guid>episode</guid><enclosure url="'+mediaUrl+'" type="audio/mpeg"/></item></channel></rss>';
 const episodeId=parsePodcastFeed(body,feedUrl).episodes[0].id;
 const feed={body,headers:{'content-type':'application/rss+xml'}};
 const t=mediaTransport([feed,{status:302,headers:{location:audioURL}},{status:206,headers:suffix,body:'defgh'}]);
 await t.download({feedUrl,episodeId,mediaUrl});
 assert.deepEqual(t.calls.map(call=>call.options.headers['If-Range']),[undefined,undefined,prefix.etag]);
 assert.deepEqual(t.calls.map(call=>call.options.headers.Range),[undefined,undefined,'bytes=3-']);
 const moved=audioURL+'?version=2';
 const changed=mediaTransport([{status:302,headers:{location:moved}},complete]);
 await changed.download();
 assert.equal(changed.calls[1].options.headers['If-Range'],undefined);
 assert.equal(changed.consumed[0].transfer.urlHash,digest(moved));
 assert.equal(changed.consumed[0].transfer.offset,0);
 const stale=mediaTransport([feed,complete]);
 await assert.rejects(stale.download({feedUrl,episodeId,mediaUrl:audioURL}),{code:'SOURCE_IDENTITY'});
 assert.equal(stale.calls.length,1);
});
test('invalid, over-budget and client-supplied resume data never control a request',async()=>{
 for(const bad of [{offset:0},{offset:3.5},{offset:8},{totalBytes:9},{etag:'W/"v1"'},{etag:'"ok"\r\nCookie: X'},
   {type:'text/html'},{urlHash:digest(audioURL+'?other=1')},null]){
  const t=mediaTransport([complete]);
  await t.download({url:audioURL,maxBytes:8,resume:prefix},{resume:bad?{...prefix,...bad}:undefined});
  assert.equal(t.calls[0].options.headers.Range,undefined);
  assert.equal(t.calls[0].options.headers['If-Range'],undefined);
  assert.equal(t.consumed[0].transfer.offset,0);
 }
 const t=mediaTransport([complete]);
 assert.equal((await t.download({url:audioURL},{consume:undefined})).body.toString(),complete.body);
 assert.equal(t.calls[0].options.headers.Range,undefined);
});
test('aborting or losing a resumed stream while chapters are pending releases the lookup without publishing a suffix',async()=>{
 for(const failure of ['cancel','disconnect']){
  const controller=new AbortController(),started=Promise.withResolvers();
  const feedUrl='https://publisher.example.org/feed.xml';
  const rss='<rss xmlns:p="https://podcastindex.org/namespace/1.0"><channel><item><guid>episode</guid><enclosure url="'+audioURL+'" type="audio/mpeg"/><p:chapters url="https://publisher.example.org/chapters.json"/></item></channel></rss>';
  const episodeId=parsePodcastFeed(rss,feedUrl).episodes[0].id;
  let chapterSignal,consumed=false;
  const fetchResource=createPublicFetcher({lookup,request:(url,options,callback)=>{
   const req=new EventEmitter();
   req.end=()=>{
    if(url.pathname.endsWith('.json')){
     chapterSignal=options.signal;
     chapterSignal.addEventListener('abort',()=>req.emit('error',Error('aborted')),{once:true});
     return;
    }
    if(url.href===feedUrl){
     callback(Object.assign(Readable.from([Buffer.from(rss)]),{headers:{'content-type':'application/rss+xml'},statusCode:200}));
     return;
    }
    const stream=Object.assign(new Readable({read(){}}),{headers:suffix,statusCode:206});
    callback(stream);
    started.resolve(stream);
   };
   return req;
  }});
  const sources=createPodcastSources({fetchResource});
  const job=sources.downloadMedia({feedUrl,episodeId,mediaUrl:audioURL},{signal:controller.signal,resume:prefix,consume:async()=>{consumed=true;}});
  const rejected=assert.rejects(job,{code:failure==='cancel'?'SOURCE_CANCELLED':'SOURCE_TRANSFER'});
  const stream=await started.promise;
  if(failure==='cancel')controller.abort();else stream.destroy(Error('PRIVATE'));
  await rejected;
  assert.equal(chapterSignal.aborted,true);
  assert.equal(consumed,false);
 }
});

test('publisher SRT aliases interoperate without accepting other formats or malformed timestamps',async()=>{
 const feedUrl='https://publisher.example.org/feed.xml';
 const valid='1\n00:00:01,000 --> 00:00:03,000\nAuthored cue';
 async function importTrack(declared,served,body=valid){
  const rss='<rss xmlns:p="https://podcastindex.org/namespace/1.0"><channel><language>en</language>'+
   '<item><guid>authored</guid><title>Episode</title><p:transcript url="https://captions.example.org/file" type="'+declared+'"/></item></channel></rss>';
  const {request}=fakeTransport([{headers:{'content-type':'application/rss+xml'},body:rss},
   {headers:{'content-type':served+'; charset=utf-8'},body}]);
  const sources=createPodcastSources({fetchResource:createPublicFetcher({lookup,request})});
  const feed=await sources.discover({url:feedUrl});
  return sources.importEpisode({feedUrl,episodeId:feed.episodes[0].id});
 }
 const aliases=['application/srt','application/x-subrip','text/srt'];
 for(const declared of aliases)for(const served of aliases){
  const result=await importTrack(declared,served);
  assert.equal(result.status,'ready');
  assert.equal(result.document.segments[0].start,1);
  assert.equal(result.document.segments[0].text,'Authored cue');
 }
 for(const other of ['text/html','text/vtt','application/json','audio/mpeg']){
  await assert.rejects(importTrack('application/srt',other),{code:'SOURCE_TYPE'});
 }
 for(const declared of ['text/vtt','application/json']){
  await assert.rejects(importTrack(declared,'application/x-subrip'),{code:'SOURCE_TYPE'});
 }
 await assert.rejects(importTrack('text/srt','application/srt','1\ninvalid --> 00:00:04,000\nBad cue'),/时间格式/);
});
