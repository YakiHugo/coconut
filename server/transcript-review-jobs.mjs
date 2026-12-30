/** Durable owner-bound review queue. Completed model batches survive retries. */
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createTranscriptReviewer} from './transcript-review.mjs';
const require=createRequire(import.meta.url),R=require('../shared/transcript-review.js'),Core=require('../reader/core.js');
const {sourceMediaIdentity}=require('../shared/source-media.js');
const fail=(message,status=400)=>Object.assign(Error(message),{status});
const uuid=id=>typeof id==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Bind the source and actual review inputs, excluding personal notes and
// reading progress. A matching transcript alone does not identify its media.
export function readingInputDigest(document){
 const context=Core.transcriptionContext(document.transcription_context);
 return hash([sourceMediaIdentity(document),R.signature(document),context,Boolean(context?.chapters?.length||document.reading_chapters?.length)]);
}
export async function createTranscriptReviewJobs({directory,libraryStore,reviewer=createTranscriptReviewer(),defaultProvider='codex'}={}){
 if(!path.isAbsolute(directory||'')||!libraryStore)throw fail('校对需要已保存的项目',503);
 if(!R.REVIEW_PROVIDERS.includes(defaultProvider))throw fail('默认校对提供商无效');
 await mkdir(directory,{recursive:true,mode:0o700});
 const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(path.join(directory,'review.sqlite'));
 try{
  db.exec("PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, document_key TEXT NOT NULL, binding TEXT NOT NULL, digest TEXT NOT NULL, request TEXT NOT NULL, state TEXT NOT NULL, phase TEXT NOT NULL, error TEXT, created INTEGER NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS active_review ON jobs(binding) WHERE state IN ('queued','running'); UPDATE jobs SET state='interrupted',phase='interrupted' WHERE state='running';");
  db.exec(`CREATE INDEX IF NOT EXISTS review_history ON jobs(binding,created DESC);
   CREATE INDEX IF NOT EXISTS queued_review ON jobs(created) WHERE state='queued'`);
 }catch(error){db.close();throw error;}
 let closing=false,running=null,controller=null,runningId=null,shutdownPromise;
 const inFlight=new Set();
 const listeners=new Set();
 const emit=(key,type,details={})=>{for(const listener of listeners)listener({key,type,...details});};
 const binding=record=>hash({epoch:record.token.epoch,lifetime:record.identity.lifetime,key:record.key});
 const record=key=>{const r=libraryStore.get(key);if(!r||r.deleted)throw fail('校对项目已不存在',409);return r;};
 const row=id=>{if(!uuid(id))throw fail('校对任务标识无效');const r=db.prepare('SELECT * FROM jobs WHERE id=?').get(id);if(!r)throw fail('校对任务不存在',404);return r;};
 function owned(value){if(binding(record(value.document_key))!==value.binding)throw fail('原项目已删除或替换，旧校对任务不能接入',409);return value;}
 const work=id=>path.join(directory,id);
 const describe=value=>{const request=JSON.parse(value.request);return {id:value.id,documentKey:value.document_key,state:value.state,phase:value.phase,kind:request.kind||'legacy',error:value.error,provider:request.provider,model:request.model,created:value.created};};
 function publishReading(value,result){
  const current=record(value.document_key),request=JSON.parse(value.request);
  owned(value);
  const document={...current.document,reading_review:result};
  if(result?.job_id!==value.id||!R.readingReview(document)||R.signature(current.document)!==R.signature(request.document))
   throw fail('原稿或节目资料已变化，精校稿未接入',409);
  if(JSON.stringify(current.document.reading_review)===JSON.stringify(result))return;
  Core.validate(document);
  const receipt=libraryStore.commit({protocolVersion:1,epoch:current.token.epoch,key:current.key,receiptKey:value.id+'-'+hash(result).slice(0,16),action:'put',expected:current.token,document});
  emit(current.key,'document',{revision:receipt.token.revision});
 }
 function update(id,state,phase=state,error=null){
  const {document_key}=db.prepare('UPDATE jobs SET state=?,phase=?,error=? WHERE id=? RETURNING document_key').get(state,phase,error,id);
  emit(document_key,'review-job',{jobId:id,state,phase});
 }
 function checkAutomaticInput(value,request){
  if(!request.sourceDigest)return;
  const current=record(value.document_key).document;
  if(current.source_workflow_job!==value.id||readingInputDigest(current)!==request.sourceDigest)
   throw fail('原稿或节目资料已变化，请重新确认精校',409);
 }
 async function perform(value){
  // The queue dispatches in a microtask. Cancellation can happen before this
  // callback starts, when there is no controller to abort yet.
  if(closing||row(value.id).state!=='queued')return;
  controller=new AbortController();runningId=value.id;update(value.id,'running','review');
  try{
   owned(value);const request=JSON.parse(value.request);
   checkAutomaticInput(value,request);
   const options={directory:work(value.id),provider:request.provider,model:request.model,jobId:value.id,signal:controller.signal,onProgress:p=>{
    if(!closing&&!controller.signal.aborted)update(value.id,'running',p.phase==='review'?`review:${p.chunk}/${p.chunks}`:p.phase);}};
   const output=request.kind==='reading'?await reviewer.reviewReading(request.document,options):await reviewer.review(request.document,options);
   if(closing||controller.signal.aborted)return;
   owned(value);await writeFile(path.join(work(value.id),'result.tmp'),JSON.stringify(output),{mode:0o600});await rename(path.join(work(value.id),'result.tmp'),path.join(work(value.id),'result.json'));
   if(!closing&&!controller.signal.aborted){
    if(request.kind==='reading'){checkAutomaticInput(value,request);publishReading(value,output.reading_review);update(value.id,'applied');}
    else update(value.id,'ready');
   }
  }catch(error){if(!closing&&!controller.signal.aborted)update(value.id,'failed','failed',String(error.message||'校对失败').slice(0,300));}
  finally{controller=null;runningId=null;}
 }
 function pump(){if(closing||running)return;const next=db.prepare("SELECT * FROM jobs WHERE state='queued' ORDER BY created LIMIT 1").get();if(!next)return;running=Promise.resolve().then(()=>perform(next)).finally(()=>{running=null;pump();});}
 function ensureCapacity(){
  if(db.prepare("SELECT count(*) AS n FROM jobs WHERE state IN ('queued','running')").get().n>=256)throw fail('精校队列已满，请等待任务完成后重试',409);
 }
 function createFromSource({id,key,provider,digest}){
  const current=record(key);
  if(!uuid(id)||!R.REVIEW_PROVIDERS.includes(provider))throw fail('精校授权无效');
  // The source and review queues have separate ledgers. A crash after enqueue
  // must return the original receipt even when the job was since cancelled.
  const previous=db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  if(previous){
   const request=JSON.parse(owned(previous).request);
   if(previous.document_key!==key||request.provider!==provider||request.sourceDigest!==digest)throw fail('精校请求与原任务不一致',409);
   return describe(previous);
  }
  if(current.document.source_workflow_job!==id||current.document.reading_review||readingInputDigest(current.document)!==digest)
   throw fail('原稿或节目资料已变化，请重新确认精校',409);
  return admit({protocolVersion:1,operation_id:id,key,consent:true,provider,kind:'reading',source_signature:R.signature(current.document)},digest);
 }
 function admit(data,sourceDigest){
  if(closing)throw fail('校对服务正在停止',503);
  if(data?.protocolVersion!==1||data.consent!==true||!uuid(data.operation_id)||typeof data.key!=='string')throw fail('请确认使用所选 CLI 校对文字稿');
  if(data.kind!==undefined&&data.kind!=='reading')throw fail('校对任务类型无效');
  const current=record(data.key),provider=data.provider||defaultProvider,model=data.model||'';
  if(!R.REVIEW_PROVIDERS.includes(provider)||typeof model!=='string'||model&&!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(model))throw fail('校对提供商或模型无效');
  if(data.source_signature!==R.signature(current.document))throw fail('文字稿或节目资料已变化，请重新发起校对',409);
  const evidence=current.document.speaker_identity_evidence;
  const c=R.context(current.document),document={key:data.key,title:c.title,source_url:c.source_url,podcast_source:{description:c.description},speaker_identity_evidence:{source_url:evidence?.source_url||'',speakers:c.participants,...(evidence?.metadata_status?{metadata_status:evidence.metadata_status}:{}),...(evidence?.context_digest?{context_digest:evidence.context_digest}:{})},transcription_glossary:c.terms,segments:R.snapshot(current.document).segments};
  if(data.kind==='reading'){
   const context=Core.transcriptionContext(current.document.transcription_context);
   if(context)document.transcription_context=context;
   document.reading_has_chapters=Boolean(context?.chapters?.length||current.document.reading_chapters?.length);
  }
  if(data.kind==='reading')R.readingPlan(document);else R.plan(document);
  const request={document,provider,model,...(data.kind?{kind:data.kind}:{}),...(sourceDigest?{sourceDigest}:{})},owner=binding(current),digest=hash({request,owner}),previous=db.prepare('SELECT * FROM jobs WHERE id=?').get(data.operation_id);
  if(previous){
   // Older clients may still submit the same authorized request after a
   // server handoff. Verify the complete snapshot and return its receipt.
   const prior=JSON.parse(previous.request);
   const sameHandoff=!sourceDigest&&prior.sourceDigest&&prior.sourceDigest===readingInputDigest(current.document)&&
    previous.digest===hash({request:{...request,sourceDigest:prior.sourceDigest},owner});
   if(previous.digest!==digest&&!sameHandoff)throw fail('此操作标识已用于另一份校对请求',409);
   return describe(owned(previous));
  }
  if(db.prepare("SELECT id FROM jobs WHERE binding=? AND state IN ('queued','running')").get(owner))throw fail('这份稿件已有进行中的校对任务',409);
  ensureCapacity();
  db.prepare('INSERT INTO jobs(id,document_key,binding,digest,request,state,phase,created) VALUES(?,?,?,?,?,?,?,?)').run(data.operation_id,data.key,owner,digest,JSON.stringify(request),'queued','queued',Date.now());
  emit(data.key,'review-job',{jobId:data.operation_id,state:'queued',phase:'queued'});
  pump();return describe(row(data.operation_id));
 }
 async function result(id){const value=owned(row(id));if(!['ready','applied'].includes(value.state))throw fail('校对尚未完成',409);return {...describe(value),...JSON.parse(await readFile(path.join(work(id),'result.json'),'utf8'))};}
 async function actionImpl(id,action){
  if(closing)throw fail('校对服务正在停止',503);
  const value=owned(row(id));
  if(action==='cancel'){
   if(!['queued','running'].includes(value.state))throw fail('此校对任务不能取消',409);update(id,'cancelled');if(runningId===id)controller?.abort();
  }else if(action==='retry'){
   const request=JSON.parse(value.request);
   const ready=request.kind==='reading'&&['ready','applied'].includes(value.state)?await result(id):null;
   if(closing)throw fail('校对服务正在停止',503);
   const latest=owned(row(id));
   if(latest.state!==value.state)throw fail('此校对任务状态已变化，请刷新后核对',409);
   if(!['failed','interrupted','cancelled'].includes(latest.state)&&!ready?.reading_review?.fallback_batches)throw fail('此校对任务无需重试',409);
   const current=record(latest.document_key).document;
   checkAutomaticInput(latest,request);
   if(R.signature(current)!==R.signature(request.document))throw fail('原稿已变化，请为新稿创建校对任务',409);
   ensureCapacity();
   if(db.prepare("SELECT id FROM jobs WHERE binding=? AND state IN ('queued','running')").get(latest.binding))throw fail('已有校对任务正在进行',409);
   try{update(id,'queued');}catch{throw fail('已有校对任务正在进行',409);}
   pump();
  }else if(action==='apply'){
   if(!['ready','applied'].includes(value.state))throw fail('校对结果尚未完成',409);
   const output=await result(id);
   if(closing)throw fail('校对服务正在停止',503);
   const latest=owned(row(id));
   if(!['ready','applied'].includes(latest.state))throw fail('校对结果尚未完成',409);
   const current=record(latest.document_key);
   if(output.kind==='reading'){
    if(latest.state!=='applied')publishReading(latest,output.reading_review);
   }else if(current.document.transcript_review?.job_id!==id){
    const request=JSON.parse(latest.request),document=R.merge(current.document,output.input,output.results,{provider:request.provider,model:request.model,jobId:id});Core.validate(document);
    libraryStore.commit({protocolVersion:1,epoch:current.token.epoch,key:current.key,receiptKey:id,action:'put',expected:current.token,document});
   }
   update(id,'applied');
  }else throw fail('校对操作无效');
  return describe(row(id));
 }
 function action(id,name){const work=actionImpl(id,name);inFlight.add(work);return work.finally(()=>inFlight.delete(work));}
 function list(key){const owner=binding(record(key));return db.prepare('SELECT * FROM jobs WHERE binding=? ORDER BY created DESC LIMIT 20').all(owner).map(describe);}
 function shutdown(){return shutdownPromise??=(async()=>{closing=true;if(controller){update(runningId,'interrupted');controller.abort();}await Promise.allSettled([running,...inFlight]);db.close();})();}
 pump();return {create:data=>admit(data),createFromSource,list,get:id=>describe(owned(row(id))),result,action,shutdown,
  subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
  capabilities:()=>({protocolVersion:1,providers:R.REVIEW_PROVIDERS,defaultProvider,persistent:true,reading:true,automatic:true,audio_upload:false}),providerStatus:reviewer.status};
}
