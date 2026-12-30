import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {serviceConfig} from '../server/config.mjs';
import {startService} from '../server/main.mjs';
import {createOwnerAccess} from '../desktop/owner-access.mjs';
import {startBridge} from '../desktop/server.mjs';
import {createLibraryStore} from '../desktop/library-store.mjs';

const token='authored-owner-test-key-with-at-least-32-characters';
const publicOrigin='https://reader.example.test';
async function setup(t,extra={}){
 const directory=await mkdtemp(path.join(tmpdir(),'coconut-service-'));let server;
 const env={COCONUT_PORT:'0',COCONUT_DATA_DIRECTORY:directory,...extra};
 const started=await startService({env});server=started.server;
 t.after(async()=>{await server.shutdown();await rm(directory,{recursive:true,force:true});});
 const request=(route='/',{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{
  const req=http.request(started.origin+route,{method,headers:{...(env.COCONUT_PUBLIC_ORIGIN?{Host:new URL(env.COCONUT_PUBLIC_ORIGIN).host}:{}),...headers}},res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text,json:()=>JSON.parse(text)}));});req.on('error',reject);req.end(body);
 });
 const login=async()=>{const response=await request('/auth/login',{method:'POST',headers:{Origin:env.COCONUT_PUBLIC_ORIGIN,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token}).toString()});assert.equal(response.status,303);return response.headers['set-cookie'][0].split(';')[0];};
 return {...started,directory,env,request,login,setServer:value=>{server=value;}};
}
test('configuration keeps deployment paths independent of cwd and rejects partial exposure',()=>{
 const config=serviceConfig({COCONUT_DATA_DIRECTORY:'/absolute/data',COCONUT_PORT:'8123'});
 assert.equal(config.host,'127.0.0.1');assert.equal(config.port,8123);assert.equal(config.network.mode,'direct');
 for(const env of [{COCONUT_HOST:'0.0.0.0'},{COCONUT_PORT:'-1'},{COCONUT_PORT:'65536'},{COCONUT_DATA_DIRECTORY:'relative'},
  {COCONUT_PUBLIC_ORIGIN:publicOrigin},{COCONUT_OWNER_TOKEN:token},{COCONUT_PRIVATE_PROXY:'tailscale-serve'},
  {COCONUT_HOST:'0.0.0.0',COCONUT_PUBLIC_ORIGIN:'http://reader.example.test',COCONUT_OWNER_TOKEN:token},
  {COCONUT_SOURCE_NETWORK:'direct',COCONUT_PODCAST_PROXY:'http://127.0.0.1:7897'}])assert.throws(()=>serviceConfig(env));
 const environment=serviceConfig({HTTPS_PROXY:'http://127.0.0.1:7897',NO_PROXY:'localhost'}).network;
 assert.equal(environment.mode,'environment');assert.equal(environment.environment.NO_PROXY,'localhost');
 assert.equal(serviceConfig({COCONUT_SOURCE_NETWORK:'direct',HTTPS_PROXY:'http://127.0.0.1:7897'}).network.mode,'direct');
 assert.throws(()=>createOwnerAccess({origin:publicOrigin,token:'short'}));
});
test('standalone local service opens one canonical library without any model or Electron',async t=>{
 const {request,directory}=await setup(t);assert.equal((await request()).status,200);
 const health=(await request('/api/health')).json();assert.equal(health.client.capabilities.libraryWrite,true);
 assert.equal(health.library_storage.mode,'service');assert.equal(health.library_storage.directory,path.join(directory,'library'));
 assert.equal((await request('/api/v1/executor')).json().enabled,true);
 assert.equal((await request('/api/v1/ingestions/capabilities')).json().transcription.available,false);
});
test('a second service reports the occupied library and leaves the running service usable',async t=>{
 const {env,request,directory}=await setup(t);
 await assert.rejects(startService({env}),error=>{
  assert.equal(error.cause?.libraryCode,'library_in_use');
  assert.ok(error.message.includes(path.join(directory,'library')));
  assert.match(error.message,/Stop the other Coconut service/);
  return true;
 });
 assert.equal((await request('/api/v1/library')).json().enabled,true);
});
for(const entrypoint of ['bridge','service'])for(const storage of ['library','source-media']){
 test(`${entrypoint} preserves the ${storage} initialization error and existing data`,async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'coconut-startup-failure-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const libraryDirectory=path.join(directory,'library');
  await mkdir(libraryDirectory,{mode:0o700});
  const blocker=path.join(libraryDirectory,storage==='library'?'library.sqlite':'source-media');
  const original=Buffer.from('authored data to preserve');
  await writeFile(blocker,original,{mode:0o600});
  const start=()=>entrypoint==='service'
   ?startService({env:{COCONUT_PORT:'0',COCONUT_DATA_DIRECTORY:directory}})
   :startBridge({port:0,taskDirectory:path.join(directory,'tasks'),libraryDirectory,enableSourceJobs:true});
  await assert.rejects(start(),error=>{
   assert.match(error.message,storage==='library'?/Cannot open library at/:/Cannot open source media storage at/);
   assert.ok(error.message.includes(storage==='library'?libraryDirectory:blocker));
   assert.ok(error.cause instanceof Error);
   assert.doesNotMatch(error.message,/Source tasks require an owned library/);
   return true;
  });
  assert.deepEqual(await readFile(blocker),original);
  if(storage==='source-media'){
   const reopened=await createLibraryStore({directory:libraryDirectory,exclusiveWriter:true});
   reopened.close();
  }
 });
}
test('hosted owner login protects the real HTTP APIs and preserves sessions across service restart',async t=>{
 const setupResult=await setup(t,{COCONUT_HOST:'0.0.0.0',COCONUT_PUBLIC_ORIGIN:publicOrigin,COCONUT_OWNER_TOKEN:token});
 const {request,login,env,directory,setServer}=setupResult;
 assert.equal((await request()).headers.location,'/login');assert.equal((await request('/api/health')).status,401);
 assert.equal((await request('/api/health',{headers:{'Tailscale-User-Login':'owner','X-Forwarded-Proto':'https'}})).status,401);
 assert.equal((await request('/api/health',{headers:{Host:new URL(setupResult.origin).host}})).status,403,'A proxy rewriting Host to localhost cannot downgrade authentication');
 assert.equal((await request('/login')).status,200);
 assert.equal((await request('/auth/login',{method:'POST',headers:{Origin:'https://evil.example','Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token}).toString()})).status,403);
 const wrong=await request('/auth/login',{method:'POST',headers:{Origin:publicOrigin,'Content-Type':'application/x-www-form-urlencoded'},body:'token=wrong'});assert.equal(wrong.status,401);assert.ok(!wrong.text.includes(token));
 const cookie=await login(),headers={Cookie:cookie,Origin:publicOrigin,'Content-Type':'application/json'};
 const health=(await request('/api/health',{headers})).json();assert.equal(health.client.mode,'private-owner');assert.equal(health.library_storage,undefined);assert.equal(health.client.capabilities.localMedia,false);
 for(const route of ['/api/local-media','/api/captions/session'])assert.equal((await request(route,{headers})).status,403);
 assert.equal((await request('/api/health',{headers:{...headers,Origin:'https://evil.example'}})).status,403);
 const epoch=(await request('/api/v1/library',{headers})).json().epoch;
 const document={key:'authored',title:'Across deployments',segments:[],notes:{a:'keep this'}};
 const commit={protocolVersion:1,epoch,receiptKey:randomUUID(),action:'put',key:document.key,expected:null,document};
 assert.equal((await request('/api/v1/library/commit',{method:'POST',headers,body:JSON.stringify(commit)})).status,200);
 await setupResult.server.shutdown();
 // Same data and secret, different listener port: the browser identity remains.
 const restarted=await startService({env});setServer(restarted.server);
 const response=await new Promise((resolve,reject)=>{http.get(restarted.origin+'/api/v1/library/document?protocolVersion=1&key=authored',{headers:{Host:new URL(publicOrigin).host,Cookie:cookie}},res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));}).on('error',reject);});
 assert.equal(response.status,200);assert.deepEqual(response.data.record.document,document);
 const rotated=createOwnerAccess({origin:publicOrigin,token:token+'rotated'});assert.equal(rotated.authenticated({headers:{host:new URL(publicOrigin).host,cookie},rawHeaders:[]}),false);
 assert.ok(directory);
});
test('session validation rejects expiry, duplicate cookies, forged signatures and wrong hosts',()=>{
 let time=1800000000000;const authority=createOwnerAccess({origin:publicOrigin,token,now:()=>time});
 const cookie=authority.discoveryHeaders().Cookie,base={headers:{host:new URL(publicOrigin).host,cookie},rawHeaders:[]};
 assert.equal(authority.authenticated(base),true);
 for(const headers of [{...base.headers,cookie:cookie+'; '+cookie},{...base.headers,cookie:cookie+'x'},{...base.headers,host:'other.example'}])assert.equal(authority.authenticated({...base,headers}),false);
 assert.equal(authority.authenticated({...base,rawHeaders:['Cookie',cookie,'Cookie',cookie]}),false);
 time+=13*60*60*1000;assert.equal(authority.authenticated(base),false);
});
test('source execution follows authenticated owner permission rather than browser location',async t=>{
 const authority=createOwnerAccess({origin:publicOrigin,token});let calls=0;
 const server=await startBridge({port:0,ownerAccess:authority,captionService:{available:true,ownerLocalOnly:true,providers:['youtube'],importCaption:async()=>{calls++;return {status:'ready',document:{title:'Authored',segments:[]}};}}});t.after(()=>server.shutdown());
 const response=await new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/api/v1/ingestions',method:'POST',headers:{Host:new URL(publicOrigin).host,Origin:publicOrigin,...authority.discoveryHeaders(),'Content-Type':'application/json'}},res=>{let body='';res.on('data',b=>body+=b);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(body)}));});req.on('error',reject);req.end(JSON.stringify({protocolVersion:1,source:{kind:'url',url:'https://www.youtube.com/watch?v=BaW_jenozKc'}}));});
 assert.equal(response.status,200);assert.equal(response.data.ingestion.state,'ready');assert.equal(calls,1);
});

test('logout revokes the session cookie server-side and re-login in the same second issues a fresh valid session',async t=>{
 const {request,login}=await setup(t,{COCONUT_HOST:'0.0.0.0',COCONUT_PUBLIC_ORIGIN:publicOrigin,COCONUT_OWNER_TOKEN:token});
 const cookie=await login();
 assert.equal((await request('/api/health',{headers:{Cookie:cookie,Origin:publicOrigin}})).status,200);
 const logout=await request('/auth/logout',{method:'POST',headers:{Cookie:cookie,Origin:publicOrigin}});
 assert.equal(logout.status,303);
 // Replaying the revoked cookie must fail server-side even before expiry.
 assert.equal((await request('/api/health',{headers:{Cookie:cookie,Origin:publicOrigin}})).status,401);
 // Logging back in immediately in the same second must succeed with a distinct cookie.
 const fresh=await login();
 assert.notEqual(fresh,cookie);
 assert.equal((await request('/api/health',{headers:{Cookie:fresh,Origin:publicOrigin}})).status,200);
});

test('login rate limiter anchors full 60s lockout to the 20th failure and bounds concurrent guesses',async()=>{
 const {Readable}=await import('node:stream');
 let time=1800000000000;
 const authority=createOwnerAccess({origin:publicOrigin,token,now:()=>time});
 const sendLogin=(body,delay=false)=>{
  const req=Readable.from(delay?(async function*(){await new Promise(r=>setImmediate(r));yield Buffer.from(body);})():[Buffer.from(body)]);
  req.method='POST';req.url='/auth/login';
  req.headers={host:new URL(publicOrigin).host,origin:publicOrigin,'content-type':'application/x-www-form-urlencoded'};
  req.rawHeaders=[];
  let status,headers={};
  const res={setHeader(k,v){headers[k.toLowerCase()]=v;},writeHead(s,h={}){status=s;for(const [k,v] of Object.entries(h))headers[k.toLowerCase()]=v;},end(){}};
  return authority.handle(req,res).then(()=>({status,headers}));
 };
 // First failure at t=0, then 19 more failures at t=59000 -> lockout must last until t=119000 (full 60s).
 assert.equal((await sendLogin('token=wrong')).status,401);
 time+=59000;
 for(let i=0;i<19;i++)assert.equal((await sendLogin('token=wrong')).status,401);
 time+=2000; // t=61000: previously reset after 60s from first failure!
 const locked=await sendLogin('token=wrong');
 assert.equal(locked.status,429);
 assert.equal(locked.headers['retry-after'],'58');
 time+=58000; // t=119000: lockout expires.
 assert.equal((await sendLogin(new URLSearchParams({token}).toString())).status,303);

 // Concurrent guesses must not exceed 20 in-flight attempts.
 const burst=await Promise.all(Array.from({length:30},()=>sendLogin('token=wrong',true)));
 assert.equal(burst.filter(r=>r.status===401).length,20);
 assert.equal(burst.filter(r=>r.status===429).length,10);
});
