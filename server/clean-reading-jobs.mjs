/** Durable reading-plan jobs. A failed optional fallback preserves local output. */
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createCleanReadingPlanner,readingSource} from './clean-reading.mjs';
const require=createRequire(import.meta.url),D=require('../reader/disfluency.js'),Core=require('../reader/core.js');
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=(message,status=400)=>Object.assign(Error(message),{status});
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
export async function createCleanReadingJobs({directory,libraryStore,sourceMediaStore=null,planner=createCleanReadingPlanner()}={}){
 if(!path.isAbsolute(directory||'')||!libraryStore)throw fail('阅读整理需要已保存的项目',503);
 await mkdir(directory,{recursive:true,mode:0o700});
 const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(path.join(directory,'reading.sqlite'));
 try{
  db.exec("PRAGMA busy_timeout=1000;CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,document_key TEXT NOT NULL,binding TEXT NOT NULL,digest TEXT NOT NULL,request TEXT NOT NULL,state TEXT NOT NULL,phase TEXT NOT NULL,error TEXT,created INTEGER NOT NULL);CREATE UNIQUE INDEX IF NOT EXISTS live_reading ON jobs(binding) WHERE state IN ('queued','running');UPDATE jobs SET state='interrupted',phase='interrupted' WHERE state='running';");
  // Applied jobs only need their digest, input identity and result for
  // idempotent reads and re-application. Release the transcript snapshot.
  db.exec(`CREATE INDEX IF NOT EXISTS reading_history ON jobs(binding,created DESC);
   UPDATE jobs SET request=json_remove(request,'$.document')
   WHERE state='applied' AND json_type(request,'$.document') IS NOT NULL`);
 }catch(error){db.close();throw error;}
 function checkBudget(request){
  const live=db.prepare("SELECT count(*) AS n,coalesce(sum(length(CAST(request AS BLOB))),0) AS bytes FROM jobs WHERE state IN ('queued','running')").get();
  if(live.n>=64||live.bytes+Buffer.byteLength(request)>64*1024*1024)throw fail('整理队列已满，请等待其他任务完成后重试',409);
 }
 const listeners=new Set();
 const emit=(key,type)=>{for(const listener of listeners)listener({key,type});};
 let closing=false,running=null,controller=null,runningId=null,creation=Promise.resolve(),shutdownPromise;
 const inFlight=new Set();
 const binding=r=>hash({epoch:r.token.epoch,key:r.key,lifetime:r.identity.lifetime});
 const record=key=>{const r=libraryStore.get(key);if(!r||r.deleted)throw fail('整理项目已不存在',409);return r;};
 const row=id=>{if(!uuid(id))throw fail('整理任务标识无效');const r=db.prepare('SELECT * FROM jobs WHERE id=?').get(id);if(!r)throw fail('整理任务不存在',404);return r;};
 const owned=r=>{if(binding(record(r.document_key))!==r.binding)throw fail('原项目已删除或替换，旧整理结果不能接入',409);return r;};
 const describe=r=>{const input=JSON.parse(r.request);return {id:r.id,documentKey:r.document_key,state:r.state,phase:r.phase,error:r.error,automatic:input.automatic===true,provider:input.provider,model:input.model,created:r.created};};
 const update=(id,state,phase=state,error=null)=>db.prepare('UPDATE jobs SET state=?,phase=?,error=? WHERE id=?').run(state,phase,error,id);
 const work=id=>path.join(directory,id);
 async function perform(value){
  if(closing||row(value.id).state!=='queued')return;
  const currentController=new AbortController();
  controller=currentController;runningId=value.id;update(value.id,'running','rules');
  try{
   owned(value);const request=JSON.parse(value.request);
   await mkdir(work(value.id),{recursive:true,mode:0o700});
   if(request.plannerIdentity!==await planner.identity())throw fail('整理策略已变化，请创建新任务',409);
   let audioPath=null;
   if(request.audio){if(!sourceMediaStore)throw fail('任务原声当前不可用',409);audioPath=(await sourceMediaStore.localInput(value.document_key,request.audio.binding,request.audio.sha256)).path;}
   const result=await planner.prepare(request.document,{directory:work(value.id),provider:request.provider,model:request.model,audioPath,signal:currentController.signal,
    onProgress:p=>{if(!closing&&!currentController.signal.aborted)update(value.id,'running',String(p.phase||'processing'));}});
   if(closing||currentController.signal.aborted)return;owned(value);
   if(request.audio)await sourceMediaStore.localInput(value.document_key,request.audio.binding,request.audio.sha256);
   result.reading_cleanup.jobId=value.id;
   await writeFile(path.join(work(value.id),'job-result.tmp'),JSON.stringify({reading_cleanup:result.reading_cleanup,sourceSignature:request.sourceSignature,identity:result.identity}),{mode:0o600});
   await rename(path.join(work(value.id),'job-result.tmp'),path.join(work(value.id),'job-result.json'));
   if(!closing&&!currentController.signal.aborted){
    update(value.id,'ready');
    controller=null;runningId=null;
    if(request.automatic)await action(value.id,'apply');
   }
  }catch(error){if(!closing&&!currentController.signal.aborted)update(value.id,'failed','failed',String(error.message||'整理未完成').slice(0,300));}
  finally{if(controller===currentController){controller=null;runningId=null;}}
 }
 function pump(){if(closing||running)return;const value=db.prepare("SELECT * FROM jobs WHERE state='queued' ORDER BY created LIMIT 1").get();if(!value)return;
  running=new Promise(resolve=>setImmediate(resolve)).then(()=>perform(value)).finally(()=>{running=null;pump();});}
 function enqueueCreate(fn){const next=creation.then(fn);creation=next.catch(()=>{});return next;}
 async function createOne(data,automatic=false){
  if(closing)throw fail('整理服务正在停止',503);
  if(data?.protocolVersion!==1||!uuid(data.operation_id)||typeof data.key!=='string')throw fail('整理请求无效');
  const current=record(data.key),provider=data.fallback===true?'codex':'',model=data.model||'';
  if(provider&&data.consent!==true)throw fail('请确认仅发送疑难片段到 Codex CLI');
  if(typeof model!=='string'||model&&!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(model))throw fail('模型名称无效');
  const document=readingSource(current.document),sourceSignature=D.signature(document);
  if(!document.segments.length||data.source_signature!==sourceSignature)throw fail('文字稿已变化，请重新发起整理',409);
  const owner=binding(current);
  // Reuse already-saved local media on automatic runs too so boundary detection
  // can read cached VAD pauses without extra decoding or network access.
  const audio=sourceMediaStore?await sourceMediaStore.read(data.key):null,plannerIdentity=await planner.identity();
  if(closing)throw fail('整理服务正在停止',503);
  const latest=record(data.key);
  if(binding(latest)!==owner||D.signature(readingSource(latest.document))!==sourceSignature)throw fail('文字稿已变化，请重新发起整理',409);
  const request={document,sourceSignature,...(automatic?{automatic:true}:{}),provider,model:provider?model:'',plannerIdentity,audio:audio?{binding:audio.binding,sha256:audio.sha256}:null};
  const digest=hash({request,owner}),previous=db.prepare('SELECT * FROM jobs WHERE id=?').get(data.operation_id);
  if(previous){if(previous.digest!==digest)throw fail('此操作标识已用于另一份整理请求',409);return describe(owned(previous));}
  if(db.prepare("SELECT id FROM jobs WHERE binding=? AND state IN ('queued','running')").get(owner))throw fail('这份稿件已有进行中的整理任务',409);
  const payload=JSON.stringify(request);
  checkBudget(payload);
  db.prepare('INSERT INTO jobs(id,document_key,binding,digest,request,state,phase,created) VALUES(?,?,?,?,?,?,?,?)').run(data.operation_id,data.key,owner,digest,payload,'queued','queued',Date.now());
  pump();return describe(row(data.operation_id));
 }
 function create(data,automatic=false){return enqueueCreate(()=>createOne(data,automatic));}
 function createAutomatic(key){
  return enqueueCreate(async()=>{
   if(closing)throw fail('整理服务正在停止',503);
   const current=record(key),sourceSignature=D.signature(readingSource(current.document));
   if(current.document.reading_cleanup?.sourceSignature===sourceSignature)return;
   const owner=binding(current);
   const previous=db.prepare("SELECT * FROM jobs WHERE binding=? AND json_extract(request,'$.sourceSignature')=? AND json_extract(request,'$.automatic')=1 ORDER BY created DESC,rowid DESC LIMIT 1").get(owner,sourceSignature);
   if(previous){
    if(['ready','interrupted'].includes(previous.state)&&!db.prepare("SELECT id FROM jobs WHERE binding=? AND state IN ('queued','running')").get(owner)){
     checkBudget(previous.request);update(previous.id,'queued');pump();
    }
    return;
   }
   const id=randomUUID();
   return createOne({protocolVersion:1,key,operation_id:id,source_signature:sourceSignature},true);
  });
 }
 async function result(id){const value=owned(row(id));if(!['ready','applied'].includes(value.state))throw fail('整理尚未完成',409);return {...describe(value),...JSON.parse(await readFile(path.join(work(id),'job-result.json'),'utf8'))};}
 async function actionImpl(id,action){
  if(closing)throw fail('整理服务正在停止',503);
  const value=owned(row(id));
  if(action==='cancel'){if(!['queued','running'].includes(value.state))throw fail('此任务不能取消',409);update(id,'cancelled');if(runningId===id)controller?.abort();}
  else if(action==='retry'){
   if(!['failed','interrupted','cancelled'].includes(value.state))throw fail('此任务无需继续',409);
   const request=JSON.parse(value.request),plannerIdentity=await planner.identity();
   if(closing)throw fail('整理服务正在停止',503);
   const latest=owned(row(id));
   if(!['failed','interrupted','cancelled'].includes(latest.state))throw fail('此任务无需继续',409);
   if(D.signature(record(latest.document_key).document)!==request.sourceSignature||request.plannerIdentity!==plannerIdentity)throw fail('原稿或整理策略已变化，请创建新任务',409);
   if(db.prepare("SELECT id FROM jobs WHERE binding=? AND state IN ('queued','running')").get(latest.binding))throw fail('已有整理任务进行中',409);
   checkBudget(latest.request);
   try{update(id,'queued');}catch{throw fail('已有整理任务进行中',409);}
   pump();
  }else if(action==='apply'){
   const output=await result(id),request=JSON.parse(value.request);
   if(request.audio)await sourceMediaStore.localInput(value.document_key,request.audio.binding,request.audio.sha256);
   if(closing)throw fail('整理服务正在停止',503);
   const latest=owned(row(id));
   if(!['ready','applied'].includes(latest.state))throw fail('整理尚未完成',409);
   const current=record(latest.document_key);
   if(D.signature(current.document)!==output.sourceSignature)throw fail('原文、时间或说话人已变化，未应用旧整理结果',409);
   const p=output.reading_cleanup;D.createProjection(current.document,{decisions:p.decisions,marks:p.marks||[],breaks:p.breaks||[],policyVersion:p.policyVersion,sourceSignature:p.sourceSignature});
   // Explicit CLI output for this same text takes precedence over local rules.
   const alreadyApplied=request.automatic&&current.document.reading_cleanup?.sourceSignature===output.sourceSignature;
   if(!alreadyApplied&&JSON.stringify(current.document.reading_cleanup)!==JSON.stringify(p)){
    const document={...current.document,reading_cleanup:p};Core.validate(document);
    libraryStore.commit({protocolVersion:1,epoch:current.token.epoch,key:current.key,receiptKey:id,action:'put',expected:current.token,document});
    if(request.automatic)emit(latest.document_key,'document');
   }
   db.prepare("UPDATE jobs SET state='applied',phase='applied',error=NULL,request=json_remove(request,'$.document') WHERE id=?").run(id);
  }else throw fail('整理操作无效');
  return describe(row(id));
 }
 function action(id,name){const work=actionImpl(id,name);inFlight.add(work);return work.finally(()=>inFlight.delete(work));}
 const list=key=>{const owner=binding(record(key));return db.prepare('SELECT * FROM jobs WHERE binding=? ORDER BY created DESC LIMIT 20').all(owner).map(describe);};
 function shutdown(){return shutdownPromise??=(async()=>{closing=true;if(controller){update(runningId,'interrupted');controller.abort();}await Promise.allSettled([creation,running,...inFlight]);db.close();})();}
 pump();return {create:data=>create(data),createAutomatic,subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},list,get:id=>describe(owned(row(id))),result,action,shutdown,capabilities:()=>({protocolVersion:1,persistent:true,defaultProvider:'',providers:['codex'],automatic:false,maxSourceFraction:.1,maxWindows:12,maxRequests:3,audioUpload:false})};
}
