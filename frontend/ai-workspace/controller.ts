import type {AiCommands,AiSelection,AiSnapshot,SourceCue} from './contracts';
// Core's validated document format remains the domain boundary during migration.
type Domain = Record<string, any>;
export interface AiDependencies {
 core: Domain; summary: Domain; tasks: Domain;
 document(): Domain | null; documents(): Domain[];
 commit(document: Domain, expected:{key:string;revision:number}): Promise<{ok:boolean}>;
 getRevision(key:string):number;
 request(path:string, body?:Domain, signal?:AbortSignal): Promise<any>;
 access: {refresh():Promise<unknown>; allows(name:string):boolean; identity():string|null; readonly generation:number;local?():boolean;current?:{mode:string}|null};
 journal: {read():string|null; write(value:string):void};
 navigate(id:string):void; uuid():string; download?(filename:string,text:string):void;
}
const clone=<T,>(value:T):T=>JSON.parse(JSON.stringify(value));
function freezeTree<T>(value:T):T{if(value&&typeof value==='object'&&!Object.isFrozen(value)){for(const child of Object.values(value))freezeTree(child);Object.freeze(value);}return value;}
const signature=(doc:Domain|null)=>doc?JSON.stringify([doc.key,doc.background_summary_lifetime,doc.language,doc.title,doc.source_url,doc.segments?.map(({id,text,start,end,speaker}:SourceCue)=>[id,text,start,end,speaker])]):'';
const terminal=new Set(['succeeded','failed','interrupted','cancelled']);
const taskIdentity=(task:Domain)=>({taskId:task.taskId,attemptId:task.attemptId,inputDigest:task.inputDigest});
const identityKey=(task:Domain)=>JSON.stringify(taskIdentity(task));
export function createAiController(d:AiDependencies) {
 const {core,summary,tasks}=d, client=tasks.createClient();
 let deferredDocument:{next:Domain|null;externalRevision:string;nextSelection?:AiSelection|null}|null=null;
 let recoveries:Domain[]=[];
 let unsavedContent=false,glossarySaving=false,pendingGlossary:Domain|null=null;
 let live:Domain|null=null, pendingWrite=false, languageStatus:Domain|null=null;const glossaryDrafts=new Map<string,string>();
 let doc:Domain|null=null, sourceRevision='', selection:AiSelection|null=null, revision=0, capability:Domain|null=null;
 let state:AiSnapshot={providers:summary.providers,documentKey:null,revision:'',title:'',purpose:'question',provider:'codex',model:'',target:'zh',source:'en',question:'',execution:'foreground',consent:false,scopeNotice:'请先打开原文。',selection:null,busy:false,connected:false,readiness:{status:'not_checked',ready:false,reason:'请先检查本地 AI 连接。'},message:'',localErrorAvailable:false,localError:null,tasks:[],answers:[],review:null,reviewQueue:[],resumeKey:null,translationEngine:'subscription',offlineAvailable:false,allowDownload:false,glossary:'',glossaryDirty:false,hasDirtyDrafts:false,unsavedContent:false,recoveries:[]};
 const answerCache=new WeakMap<object,{source:string;value:{freshness:string;citations:Array<{id:string;available:boolean}>}}>();
 const planCache=new WeakMap<object,number>();let historySource:unknown=null,historyLength=-1,historyView:AiSnapshot['answers']=[];
 function requestCount(e:Domain){let count=planCache.get(e);if(count===undefined){count=summary.plan({segments:e.payload.segments}).requests;planCache.set(e,count!);}return count!;}
 function history(){const list=doc?.ai_answers||[];if(historySource!==list||historyLength!==list.length){historySource=list;historyLength=list.length;historyView=freezeTree(clone(list));}return historyView;}
 const ownSelectionAliases=new Set<string>();
 const listeners=new Set<()=>void>(), drafts=new Map<string,Domain>();
 let externalTasks:Domain[]=[],archiveCursor='',resumeReviewIdentity='',connectionChecks=0,connectionEpoch=0;
 const archiveReservations=new Map<string,boolean>();
 const resumeSignature=(e:Domain)=>JSON.stringify([taskIdentity(e.task),e.task.resume]);
 let entries:Domain[]=[], previous:string|null=null, journalError='', owner:Domain|null=null, review:Domain|null=null, localDetails:string|null=null, closed=false;
 const reads=new Map<string,number>();
 try {
 previous=d.journal.read();
 if(previous){
 const value=JSON.parse(previous);
 if(![1,2,3].includes(value.version)||!Array.isArray(value.entries)||value.entries.length>2176||value.entries.filter((e:Domain)=>!e.task?.archivedAt).length>128||value.entries.filter((e:Domain)=>e.task?.archivedAt).length>2048)throw Error('任务关联格式不可用');
 const keys=new Set<string>();entries=value.entries;
 for(const e of entries){
 if(typeof e.key!=='string'||keys.has(e.key)||typeof e.lifetime!=='string'||!/^[a-f0-9-]{36}$/.test(e.lifetime)||e.payload?.idempotencyKey!==e.key||e.payload.protocolVersion!==1||e.payload.kind!=='summary'||e.payload.consent!==true)throw Error('任务身份无效');keys.add(e.key);
 tasks.submission({key:e.payload.document.key,segments:e.payload.segments},{revision:e.payload.document.revision,provider:e.payload.provider,model:e.payload.model,idempotencyKey:e.key,consent:true});
 if(e.task&&!validTask(e,e.task))throw Error('保存的任务身份无效');
 if(e.task&&Object.hasOwn(e.task,'archivedAt')&&(value.version<2||typeof e.task.archivedAt!=='string'||!Number.isFinite(Date.parse(e.task.archivedAt))||!(['succeeded','failed'].includes(e.task.status)||(e.task.status==='cancelled'&&e.task.cancellation?.executionSettled===true))))throw Error('保存的归档状态无效');
 if(e.resumeIntent){const intent=e.resumeIntent,p=intent.payload;if(!p||intent.taskId!==e.task?.taskId||p.protocolVersion!==1||p.consent!==true||typeof p.resumeKey!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(p.resumeKey)||typeof p.attemptId!=='string'||!p.attemptId||typeof p.inputDigest!=='string'||p.inputDigest!==e.task?.inputDigest)throw Error('保存的续跑身份无效');if(intent.receipt){validateResumeReceipt(e,intent.receipt,e.task);}else if(e.task.attemptId!==p.attemptId)throw Error('保存的续跑执行身份无效');}
 delete e.retrying;delete e.accepting;
 }
 }
 }catch {entries=[];journalError='无法读取任务关联；未覆盖原记录。';}
 function journalReady(){if(journalError)throw Error(journalError);try{if(d.journal.read()!==previous)throw Error('其他页面已更新任务关联，请刷新后继续。');}catch(error){journalError=error instanceof Error?error.message:'任务关联无法核验，请刷新后继续。';throw Error(journalError);}}
 function saveJournal(){
 if(entries.filter(e=>!e.task?.archivedAt).length>128||entries.filter(e=>e.task?.archivedAt).length>2048)throw Error('任务关联已达上限，请先归档已结束任务。');
 journalReady();try{const value=JSON.stringify({version:3,entries:entries.map(({retrying,accepting,...e})=>({...e,...(e.task?{task:{...e.task,result:undefined}}:{})}))});d.journal.write(value);if(d.journal.read()!==value)throw Error('任务关联写入未确认');previous=value;}catch(error){journalError=error instanceof Error?error.message:'任务关联写入未确认';throw Error(journalError);}
 }
 function entryBound(e:Domain){return e.clientBinding?e.clientBinding===d.access.identity():d.access.local?.()===true&&(!d.access.current||d.access.current.mode==='local');}
 function entryOwner(e:Domain){return entryBound(e)?(doc?.key===e.payload.document.key&&doc?.background_summary_lifetime===e.lifetime?doc:d.documents().find(item=>item.key===e.payload.document.key&&item.background_summary_lifetime===e.lifetime)):null;}
 function sourceMatches(e:Domain,item:Domain|undefined|null){return !!item&&JSON.stringify(item.segments.map(({id,text}:SourceCue)=>({id,text})))===JSON.stringify(e.payload.segments);}
 function accepted(e:Domain){return !!entryOwner(e)?.background_summary_receipts?.includes(e.task?.taskId);}
 function resumable(e:Domain){
 const r=e.task?.resume;
 if(e.missing||e.identityConflict)return false;
 if(!(capability?.execution?.resume==='explicit_checkpoint_with_identity'&&!e.cancelRequested&&!e.task?.archivedAt&&sourceMatches(e,entryOwner(e))&&r?.eligible===true&&typeof e.task.attemptId==='string'&&typeof e.task.inputDigest==='string'))return false;
 try{const plan=summary.plan({segments:e.payload.segments}),completed=r.completedBatches;return Number.isInteger(completed)&&completed>=0&&completed<plan.requests&&completed<=plan.chunks.length&&(plan.chunks.length>1||completed===0)&&e.task.progress?.total===plan.requests&&r.remainingRequests===plan.requests-completed&&typeof r.outcomeUnknown==='boolean';}catch{return false;}
 }
 function receivable(e:Domain){return !!(state.connected&&d.access.allows('aiActions')&&d.access.allows('backgroundTasks')&&entryOwner(e)===doc&&!e.missing&&!e.identityConflict&&!journalError&&!e.cancelRequested&&!e.task?.archivedAt&&!accepted(e)&&tasks.matchesResult(e.task,entryOwner(e),e.payload.document.revision));}
 function taskReadiness(choice:Pick<AiSnapshot,'purpose'|'execution'|'provider'|'model'|'translationEngine'|'source'|'target'>=state):AiSnapshot['readiness']{
 const unavailable=(reason:string):AiSnapshot['readiness']=>({status:'unavailable',ready:false,reason});
 if(!state.connected)return {status:'not_checked',ready:false,reason:'请检查本地 AI 连接，确认当前服务与提供商状态。'};
 if(!d.access.allows('aiActions'))return unavailable('当前连接未授权 AI 操作；请检查连接。');
 if(choice.purpose==='translation'&&choice.translationEngine==='offline'){
  if(!state.offlineAvailable)return unavailable('当前服务未启用离线翻译。可选择 AI 上下文翻译，或连接已配置的本地语言服务。');
  if(choice.source===choice.target)return unavailable('原文与目标语言相同，请选择不同的目标语言。');
  return {status:'ready',ready:true,reason:'本机离线翻译服务可用；模型是否已安装将在执行时检查，不会自动允许下载。'};
 }
 const provider=languageStatus?.ai?.[choice.provider],name=summary.providerLabel(choice.provider);
 if(!provider||typeof provider.ready!=='boolean')return {status:'not_checked',ready:false,reason:`尚未确认 ${name} 的连接，请重新检查本地 AI 连接。`};
 if(!provider.ready)return unavailable(typeof provider.reason==='string'&&provider.reason?provider.reason:`${name} 尚未就绪，请检查安装与配置。`);
 if(choice.provider==='ollama'&&(!choice.model||choice.model!==provider.model_selection?.default))return unavailable('本机 Ollama 模型已变化。请恢复原模型，或重新选择 Ollama 并确认新任务。');
 if(choice.model&&provider.model_selection?.supported!==true)return unavailable('此服务未声明支持指定模型。请清空模型使用 CLI 默认模型，或连接支持指定模型的服务。');
 if(choice.purpose==='summary'&&choice.execution==='background'){
  if(!d.access.allows('backgroundTasks'))return unavailable('当前连接未授权后台任务；可选择保持此页打开执行。');
  if(capability?.protocolVersion!==1||!capability.enabled||capability.executor?.type!=='local-node'||capability.executor?.online!==true||!capability.supportedTaskKinds?.includes('summary')||capability.execution?.disconnect!=='continue'||capability.execution?.restart!=='interrupt_without_retry'||capability.execution?.cancel!=='request_then_settle'||!capability.providers?.[choice.provider]?.supported)return unavailable('本机后台执行器未就绪或不支持当前提供商。可选择保持此页打开执行，或检查本机后台任务服务。');
  if(choice.model&&capability.providers[choice.provider].model_selection?.supported!==true)return unavailable('后台执行器未声明支持指定模型。请清空模型使用 CLI 默认模型，或选择前台执行。');
 }
 if(choice.provider==='ollama')return {status:'ready',ready:true,reason:'已检测到本机模型，尚未运行推理。'};
 if(choice.provider==='kimi')return {status:'ready',ready:true,reason:'已检测到 Kimi CLI，未验证登录、模型或额度。'};
 return {status:'ready',ready:true,reason:`${name} 已检测到订阅连接，未验证指定模型、可用额度或账单。`};
 }
 function retryReadiness(e:Domain){return taskReadiness({...state,purpose:'summary',execution:'background',provider:e.payload.provider,model:e.payload.model||''});}
 function scopeNotice(){
  if(!doc)return '请先打开原文。';
  const local=state.provider==='ollama',usage=summary.usage(state.provider);
  if(state.resumeKey){
   const task=entries.find(e=>e.key===state.resumeKey)?.task;
   return `原任务 ${task.taskId}；原执行 ${task.attemptId}；已保存 ${task.resume.completedBatches} 批，剩余 ${task.resume.remainingRequests} 次。发送剩余原文及汇总所需的分批笔记与引用。${usage}${local?'':'上次请求可能已消耗额度。'}`;
  }
  if(state.purpose==='summary'){
   const plan=summary.plan(doc),saved=state.execution==='foreground'?summary.clean(doc.summary_job):null;
   const job=saved&&summary.current(saved,doc)&&saved.provider===state.provider&&(saved.model||'')===state.model?saved:null;
   const notice=summary.notice(plan,job,!unsavedContent,state.provider);
   return !local&&!state.busy&&job?.status==='interrupted'?notice+' 上次请求可能已消耗额度。':notice;
  }
  const count=selection?.segments.length||0;
  if(!count)return '请回到精读稿选择原文，或将任务切换为「整篇摘要」。';
  if(state.purpose==='translation'&&state.translationEngine==='offline')return `本机离线翻译 ${count} 段。${state.allowDownload?'允许下载所需模型，下载可能连接模型供应方。':'不允许下载模型，缺少模型时停止。'}粗稿不能保证上下文一致。`;
  const scope=selection?.exactText?'选文所在的':count===doc.segments.length?'全文':'所选';
  return `发送${scope} ${count} 段原文${state.purpose==='translation'?'及上下文、匹配术语和相关译文':''}给 ${summary.providerLabel(state.provider)}${state.model?' · '+state.model:local?'':' · CLI 默认'}。不发送媒体与阅读笔记。${usage}`;
 }
 function emit(){if(closed)return;if(state.resumeKey){const e=entries.find(e=>e.key===state.resumeKey);if(!e?.task||resumeSignature(e)!==resumeReviewIdentity)invalidate();}
 let notice:string;
 try{notice=scopeNotice();}catch(error){notice=(error as Error).message;}
 state={...state,readiness:taskReadiness(),unsavedContent,recoveries:recoveries.map(r=>({id:r.id,title:r.document.title||r.document.key,canRetry:r.owner===doc&&r.authority===live&&r.revision===d.getRevision(r.document.key)})),hasDirtyDrafts:recoveries.length>0||unsavedContent||drafts.size>0||glossaryDrafts.size>0||!!state.review&&state.review.text!==state.review.baseline,revision:String(++revision),documentKey:doc?.key||null,title:doc?.title||'',selection:selection?clone(selection):null,scopeNotice:notice,answers:history(),reviewQueue:doc?.segments?.length?(()=>{const queue=new Map<number,Domain>(core.translationReviewQueue(doc,state.target,true).entries.map((e:Domain)=>[e.position,e]));return doc!.segments.map((cue:SourceCue,position:number)=>({id:cue.id,text:cue.text,status:queue.get(position)?.status||'current',reason:queue.get(position)?.reason||'没有待核对提示，仍可修正译文'}));})():[],tasks:entries.filter(entryBound).map(e=>({key:e.key,binding:d.access.identity(),generation:d.access.generation,title:e.title||e.payload.document.key,...(e.task?taskIdentity(e.task):{}),provider:e.payload.provider,model:e.payload.model||'',status:e.task?.status||'提交结果待确认',accepted:accepted(e),canAccept:receivable(e),canResume:entryOwner(e)===doc&&resumable(e),canCancel:!e.task||!terminal.has(e.task.status)||!!(e.resumeIntent&&!e.resumeIntent.receipt),canRetry:!!e.missing&&!e.task&&!e.cancelRequested&&sourceMatches(e,entryOwner(e))&&retryReadiness(e).ready,retryUnavailableReason:e.missing&&!e.task&&!e.cancelRequested&&!retryReadiness(e).ready?retryReadiness(e).reason:undefined,requestCount:requestCount(e),archived:!!e.task?.archivedAt,canArchive:!!e.task&&!e.task.archivedAt&&(['succeeded','failed'].includes(e.task.status)||(e.task.status==='cancelled'&&e.task.cancellation?.executionSettled===true)),unknown:!e.task||!!(e.resumeIntent&&!e.resumeIntent.receipt)})).concat(externalTasks.filter(t=>!entries.some(e=>e.task?.taskId===t.taskId)).map(t=>({key:'external:'+t.taskId,binding:d.access.identity(),generation:d.access.generation,title:t.document?.key||'独立任务',...taskIdentity(t),provider:t.provider,model:t.model||'',status:t.status,accepted:false,canAccept:false,canResume:false,canCancel:['queued','running','cancel_requested'].includes(t.status),canRetry:false,retryUnavailableReason:undefined,requestCount:0,unknown:false,archived:!!t.archivedAt,canArchive:!t.archivedAt&&(['succeeded','failed'].includes(t.status)||(t.status==='cancelled'&&t.cancellation?.executionSettled===true))}))) };listeners.forEach(fn=>fn());}
 function error(value:unknown){state.message=value instanceof Error?value.message:'操作未完成，请重试查询。';const details=(value as Domain)?.localProviderDetails;localDetails=details?[details.upstreamCode,details.message].filter(v=>typeof v==='string').join('：').slice(0,300):null;state.localErrorAvailable=!!localDetails;state.localError=null;emit();}
 function clearError(){localDetails=null;state.localError=null;state.localErrorAvailable=false;}
 function invalidate(){state.consent=false;state.resumeKey=null;if(owner){owner.stop=true;owner.abort?.abort();}clearError();}
 function isCurrent(o:Domain){return !closed&&!o.retired&&owner===o&&d.document()===live&&doc===o.doc&&signature(doc)===o.signature&&d.access.identity()===o.binding&&d.access.generation===o.generation;}
 async function admission(o:Domain,background=false){const generation=d.access.generation;await d.access.refresh();if(o.stop||!isCurrent(o)||generation!==d.access.generation||!d.access.allows('aiActions')||(background&&!d.access.allows('backgroundTasks')))throw Error('连接、身份或原文已变化，未发送请求。');}
 async function persist(item:Domain){
 const expected={key:item.key,revision:d.getRevision(item.key)},authority=live;
 if(item!==doc||d.document()!==authority)throw Error('原文已被其他操作替换，未保存旧结果。');
 if(selection)ownSelectionAliases.add(JSON.stringify(selection));pendingWrite=true;
 const failed=()=>{unsavedContent=true;const existing=recoveries.find(r=>r.owner===item);const recovery={id:existing?.id||d.uuid(),document:clone(item),owner:item,authority:live,revision:d.getRevision(item.key)};recoveries=[...recoveries.filter(r=>r.owner!==item),recovery];if(owner?.doc===item){owner.persistenceFailed=true;owner.stop=true;}state.message='内容暂留本页，保存未成功。请重试保存或下载当前文稿 JSON 备份；后续请求已停止。';emit();return Error(state.message);};
 try{
 let receipt:{ok:boolean};try{receipt=await d.commit(clone(item),expected);}catch(error){if(d.document()===authority&&d.getRevision(item.key)===expected.revision)throw failed();throw error;}
 const current=d.document(),currentRevision=d.getRevision(item.key);
 if(!receipt.ok&&current===authority&&currentRevision===expected.revision)throw failed();
 if(!current||current.key!==item.key||currentRevision!==expected.revision+1){invalidate();throw Error('保存期间文稿已变化，请重新打开。');}
 live=current;sourceRevision=signature(doc);if(selection)selection={...selection,revision:String(expected.revision+1)};
 if(!receipt.ok)throw failed();unsavedContent=false;recoveries=recoveries.filter(r=>r.owner!==item);
 }finally{pendingWrite=false;if(deferredDocument){const deferred=deferredDocument;deferredDocument=null;setDocument(deferred.next,deferred.externalRevision,deferred.nextSelection);}}
 }
 function validTask(e:Domain,t:Domain){return typeof t?.taskId==='string'&&t.taskId.length>0&&t.taskId.length<=128&&t.kind==='summary'&&t.provider===e.payload.provider&&(t.model||'')===(e.payload.model||'')&&t.document?.key===e.payload.document.key&&t.document?.revision===e.payload.document.revision&&['queued','running','cancel_requested','cancelled','succeeded','failed','interrupted'].includes(t.status)&&(t.attemptId===undefined||typeof t.attemptId==='string'&&t.attemptId.length>0&&t.attemptId.length<=128)&&(t.inputDigest===undefined||typeof t.inputDigest==='string'&&t.inputDigest.length>0&&t.inputDigest.length<=128);}
 function applyTask(e:Domain,t:Domain){if(!validTask(e,t))throw Error('任务回执与原文、模型或提交身份不一致。');if(e.task&&e.task.taskId!==t.taskId)throw Error('任务标识已变化，拒绝接收。');if(e.task?.attemptId&&e.task.attemptId!==t.attemptId&&!(e.resumeIntent?.receipt?.fromAttemptId===e.task.attemptId&&e.resumeIntent.receipt.attemptId===t.attemptId))throw Error('执行身份已变化，未接收未知执行。');if(e.task?.inputDigest&&e.task.inputDigest!==t.inputDigest)throw Error('任务输入身份已变化。');if(e.task&&(!e.task.attemptId||e.task.attemptId===t.attemptId)&&terminal.has(e.task.status)&&e.task.status!==t.status)throw Error('终态回执冲突，请查询原执行器。');e.task=t;e.missing=false;e.identityConflict=false;}
 function validateResumeReceipt(e:Domain,r:Domain,t:Domain){
 const p=e.resumeIntent?.payload,plan=summary.plan({segments:e.payload.segments});
 if(!p||!r||r.key!==p.resumeKey||r.fromAttemptId!==p.attemptId||typeof r.attemptId!=='string'||!r.attemptId||r.attemptId===p.attemptId||!Number.isInteger(r.completedBatches)||r.completedBatches<0||r.completedBatches>=plan.requests||r.completedBatches>plan.chunks.length||(plan.chunks.length===1&&r.completedBatches!==0)||typeof r.outcomeUnknown!=='boolean'||t?.attemptId!==r.attemptId||t?.taskId!==e.resumeIntent.taskId||t?.inputDigest!==p.inputDigest)throw Error('续跑回执与执行身份不一致。');
 }
 function resumeReceipt(e:Domain,r:Domain,t:Domain){
 validateResumeReceipt(e,r,t);
 const candidate:Domain={...e,resumeIntent:{...e.resumeIntent,receipt:clone(r)}};
 applyTask(candidate,t);
 e.resumeIntent=candidate.resumeIntent;e.task=candidate.task;e.missing=false;e.identityConflict=false;
 }
 async function queryEntry(e:Domain){
 const token=(reads.get(e.key)||0)+1;reads.set(e.key,token);const binding=d.access.identity(),generation=d.access.generation;
 const current=()=>!closed&&binding===d.access.identity()&&generation===d.access.generation&&reads.get(e.key)===token;
 let result:Domain;
 try{result=e.resumeIntent&&!e.resumeIntent.receipt?await client.findResume(e.task.taskId,e.resumeIntent.payload.resumeKey):e.task?await client.get(e.task.taskId):await client.findSubmission(e.key);}
 catch(error){if(!current())return false;const detail=error as Domain;if(detail?.status===404&&detail?.code==='not_found'){e.missing=true;saveJournal();}throw error;}
 if(!current())return false;
 if(result.protocolVersion!==1){e.identityConflict=true;saveJournal();throw Error('原任务查询协议不匹配。');}
 if(!result.task){e.missing=true;saveJournal();return false;}
 try{if(e.resumeIntent&&!e.resumeIntent.receipt&&result.receipt)resumeReceipt(e,result.receipt,result.task);else applyTask(e,result.task);}catch(error){e.identityConflict=true;saveJournal();throw error;}
 saveJournal();return true;
 }
 async function runQuestion(o:Domain){const input=clone(selection!);let question=state.question.trim();if(!question||!input.segments.length||question.length>4000)throw Error('请填写不超过 4000 字符的问题并选择有效原文范围。');let exact:Domain|undefined;
 if(input.exactText!==undefined){if(input.scope?.kind!=='exact_source_selection')throw Error('精确选文依据缺失，请重新选择。');if(input.exactText.length>100000)throw Error('精确选文超过 100,000 字符，请缩小范围；尚未发送请求。');
  if(languageStatus?.ask_exact_selection===1)exact={version:1,cue_ids:input.segments.map((cue:SourceCue)=>cue.id),from:input.scope.from,to:input.scope.to,separators:input.scope.separators,text:input.exactText};
  else{question+='\n\n所选原文：\n'+input.exactText+'\n【所选原文结束】';if(question.length>4000)throw Error('当前服务不支持较长的精确选文，请更新服务后重新检查 AI 连接；尚未发送请求。');}}
 const snapshot={version:1,segments:input.segments.map(({id,text})=>({id,text})),...(input.scope?{scope:{kind:'passage',passage_ids:input.segments.map(c=>c.id),expanded:false,source_title:o.doc.title||'',source_url:o.doc.source_url||'',source_language:o.doc.language||'',cues:input.segments.map(({id,start,end,speaker})=>({id,start,end,speaker:speaker??null})),...(input.scope.kind==='exact_source_selection'?{exact_selection:{version:1,from:input.scope.from,to:input.scope.to,separators:input.scope.separators,text:input.exactText}}:input.scope),provider:state.provider,answer_language:state.target}}:{})};
 if(input.scope&&core.answerFreshness({input_snapshot:snapshot},o.doc)!=='current')throw Error('所选范围或精确原文依据无效，请重新选择。');
 const limit=core.answerInputLimitReason(snapshot);if(limit)throw Error(limit);
 const payload={question,language:state.target,provider:state.provider,...(state.model?{model:state.model}:{}),segments:snapshot.segments,...(exact?{exact_selection:exact}:{}),consent:true};
 if(JSON.stringify(payload).length>250000)throw Error('本次请求过大，请缩小范围。');
 await admission(o);
 const answer=await d.request('ask',payload,o.abort.signal);
 if(!isCurrent(o)||o.stop)return;
 if(!summary.matchesProvider(answer,payload.provider,payload.model))throw Error('回答的提供商或模型与请求不符，未保存。');
 if(typeof answer.answer!=='string'||!answer.answer.trim()||!Array.isArray(answer.citations)||!answer.citations.length||answer.citations.some((id:string)=>!snapshot.segments.some(c=>c.id===id)))throw Error('回答或引用无效，未保存。');
 o.doc.ai_answers||=[];
 o.doc.ai_answers.push({answer:answer.answer,citations:[...new Set(answer.citations)],question,purpose:'question',input_snapshot:snapshot,provider:summary.providerIdentity(payload.provider),...(payload.model?{requested_model:payload.model}:{})});
 await persist(o.doc);state.message='回答已保存。请对照原文核对。';
 }
 async function runSummary(o:Domain){const plan=summary.plan(o.doc),existing=summary.clean(o.doc.summary_job);const job=existing&&summary.current(existing,o.doc)&&existing.provider===state.provider&&(existing.model||'')===state.model?existing:summary.create(plan,state.provider,state.model);o.doc.summary_job=job;o.summaryJob=job;job.status='running';await persist(o.doc);while(isCurrent(o)&&!o.stop){await admission(o);if(o.stop)return;job.in_flight=job.results.length;await persist(o.doc);if(!isCurrent(o)||o.stop)return;const answer=await d.request('ask',summary.request(plan,job),o.abort.signal);if(!isCurrent(o))return;if(o.stop)throw new DOMException('Request cancelled','AbortError');const final=summary.accept(plan,job,answer);if(final){o.doc.ai_answers||=[];o.doc.ai_answers.push(final);o.doc.summary_job=null;await persist(o.doc);state.message='整篇摘要已保存；仍需核对引用。';return;}await persist(o.doc);}if(!isCurrent(o)||o.doc.summary_job!==job)return;job.status='paused';await persist(o.doc);state.message='已停止后续请求；保存的分批进度需再次确认后继续。';}
 async function runTranslation(o:Domain){
  if(state.source===state.target)throw Error('请选择不同的原文与目标语言。');
  const {provider,model,source,target}=state,providerName=summary.providerIdentity(provider)+'_translation';
  const plan=core.subscriptionPlan(o.doc,selection!.segments.map(c=>c.id),source,target,providerName,model);
  for(const window of plan.windows){
   if(!isCurrent(o)||o.stop)return;
   const before=window.segments.map((cue:SourceCue)=>JSON.stringify(o.doc.segments.find((s:SourceCue)=>s.id===cue.id)?.translations?.[target]));
   await admission(o);if(o.stop)return;
   const result=await d.request('translate-subscription',{source,target,provider,...(model?{model}:{}),segments:window.segments,context:window.context,glossary:window.glossary,memory:window.memory,consent:true},o.abort.signal);
   if(!isCurrent(o)||o.stop)return;
   if(!core.sameCueSnapshot(o.doc,window.snapshot)||JSON.stringify(core.relevantGlossary(o.doc,target,window.snapshot))!==JSON.stringify(window.glossary)||window.segments.some((cue:SourceCue,i:number)=>JSON.stringify(o.doc.segments.find((s:SourceCue)=>s.id===cue.id)?.translations?.[target])!==before[i]))throw Error('原文、上下文或人工译文已变化，未覆盖。');
   if(!Array.isArray(result.translations)||result.translations.length!==window.segments.length||result.translations.some((t:Domain,i:number)=>!summary.matchesProvider(t,provider,model,true)||t.id!==window.segments[i].id||t.source_text!==window.segments[i].text||typeof t.text!=='string'||!t.text.trim()||t.text.length>12000))throw Error('译文与原文或所选模型不符，未保存。');
   const contextId=d.uuid();o.doc.translation_contexts||={};o.doc.translation_contexts[contextId]=window.snapshot;
   for(const item of result.translations){
    const segment=o.doc.segments.find((s:SourceCue)=>s.id===item.id);segment.translations||={};
    segment.translations[target]={text:item.text,source_text:item.source_text,source_language:source,document_language:o.doc.language||'',provider:providerName,...(model?{requested_model:model}:{}),context_id:contextId,context_version:2,target_language:target,glossary_snapshot:window.glossary,input_revision:item.input_revision,quality_warnings:Array.isArray(item.quality_warnings)?item.quality_warnings.filter((code:string)=>core.translationQualityMessage({quality_warnings:[code]})):[]};
   }
   o.doc.translation_contexts=core.cleanContexts(o.doc.translation_contexts,o.doc.segments);core.invalidateSearch(o.doc);await persist(o.doc);emit();
  }
  state.message='所选范围的译文已保存，请在译文核对中检查。';
 }
 function settleLocalDrafts(){
 for(const [key,draft] of drafts){const saved=draft.segment?.translations?.[draft.target];if(draft.doc===doc&&draft.draftText===saved?.text&&draft.expected===JSON.stringify(saved)){drafts.delete(key);delete draft.draftText;}}
 if(pendingGlossary?.doc===doc){const pending=pendingGlossary;if(glossaryDrafts.get(pending.key)===pending.text)glossaryDrafts.delete(pending.key);if(glossaryKey()===pending.key&&state.glossary===pending.text)syncGlossary();pendingGlossary=null;}
 }
 function glossaryKey(){return JSON.stringify([doc?.key,state.target]);}
 function savedGlossary(){return (doc?.translation_glossary?.[state.target]||[]).map((t:Domain)=>JSON.stringify(t.source)+' = '+JSON.stringify(t.target)).join('\n');}
 function syncGlossary(){const saved=savedGlossary();state.glossary=glossaryDrafts.get(glossaryKey())??saved;state.glossaryDirty=state.glossary!==saved;}
 async function runOffline(o:Domain){
 if(!state.offlineAvailable||state.source===state.target)throw Error('当前服务没有可用离线翻译，或原文与目标语言相同。');
 const selected=new Set(selection!.segments.map(cue=>cue.id));
 const source=state.source,target=state.target,pending=o.doc.segments.filter((s:Domain)=>selected.has(s.id)&&!(core.translationCurrent(s,o.doc,s.translations?.[target])&&(s.translations[target].manual_review||s.translations[target].source_language===source)));
 for(const batch of core.offlineTranslationBatches(pending)){if(!isCurrent(o)||o.stop)return;const versions=batch.map((s:Domain)=>JSON.stringify(s.translations?.[target]));await admission(o);if(o.stop)return;const result=await d.request('translate',{source,target,segments:batch,allow_download:state.allowDownload},o.abort.signal);if(!isCurrent(o)||o.stop)return;
 if(!Array.isArray(result.translations)||result.translations.length!==batch.length||new Set(result.translations.map((t:Domain)=>t.id)).size!==batch.length||result.translations.some((t:Domain)=>!batch.some((s:Domain)=>s.id===t.id&&s.text===t.source_text)||typeof t.text!=='string'||!t.text.trim()||t.text.length>12000))throw Error('离线译文与原文不完整对应，未保存。');
 if(batch.some((s:Domain,i:number)=>JSON.stringify(o.doc.segments.find((c:Domain)=>c.id===s.id)?.translations?.[target])!==versions[i]))throw Error('译文已被修改，未覆盖。');
 for(const item of result.translations){const cue=o.doc.segments.find((s:Domain)=>s.id===item.id);cue.translations||={};cue.translations[target]={text:item.text,source_text:item.source_text,source_language:source,document_language:o.doc.language||'',provider:item.provider};}core.invalidateSearch(o.doc);await persist(o.doc);emit();}state.message='离线粗稿已保存，请核对术语与上下文。';
 }
 async function background(o:Domain){journalReady();await admission(o,true);journalReady();if(capability?.protocolVersion!==1||!capability.enabled||capability.executor?.type!=='local-node'||capability.executor?.online!==true||!capability.supportedTaskKinds?.includes('summary')||capability.execution?.disconnect!=='continue'||capability.execution?.restart!=='interrupt_without_retry'||capability.execution?.cancel!=='request_then_settle'||!capability.providers?.[state.provider]?.supported)throw Error('执行器未声明所需后台协议。');if(!(state.purpose==='translation'&&state.translationEngine==='offline')&&state.model&&!capability?.providers?.[state.provider]?.model_selection?.supported)throw Error('此执行器未声明支持指定模型。');if(state.resumeKey){const e=entries.find(e=>e.key===state.resumeKey)!;if(resumeSignature(e)!==resumeReviewIdentity||!resumable(e))throw Error('任务已变化，请重新核对续跑范围。');const reviewed=resumeReviewIdentity,reviewKey=state.resumeKey;await queryEntry(e);await admission(o,true);if(o.stop||!isCurrent(o)||state.resumeKey!==reviewKey||resumeSignature(e)!==reviewed||!resumable(e))throw Error('执行身份已变化，请重新核对。');if(e.resumeIntent&&!e.resumeIntent.receipt){state.message='原续跑意图仍待确认，请查询原任务；不会再次发送。';return;}e.resumeIntent={taskId:e.task.taskId,payload:{protocolVersion:1,consent:true,resumeKey:d.uuid(),attemptId:e.task.attemptId,inputDigest:e.task.inputDigest}};saveJournal();const result=await client.resume(e.task.taskId,e.resumeIntent.payload);if(!isCurrent(o))return;if(result.protocolVersion!==1)throw Error('续跑协议不匹配。');resumeReceipt(e,result.receipt,result.task);saveJournal();if(e.cancelRequested){await cancelEntry(e);return;}state.message='已确认续跑原任务。';return;}
 if(entries.some(e=>entryOwner(e)===o.doc&&sourceMatches(e,o.doc)&&(!e.task||!terminal.has(e.task.status)||!!(e.resumeIntent&&!e.resumeIntent.receipt))))throw Error('已有相同原文任务，请先查询或取消。');if(!o.doc.background_summary_lifetime){o.doc.background_summary_lifetime=d.uuid();o.signature=signature(o.doc);sourceRevision=o.signature;await persist(o.doc);}await admission(o,true);if(o.stop||!isCurrent(o))throw Error('文稿身份已变化。');const key=d.uuid(),e:Domain={key,lifetime:o.doc.background_summary_lifetime,clientBinding:d.access.identity(),title:o.doc.title,payload:tasks.submission(o.doc,{revision:o.doc.background_summary_lifetime+':'+d.uuid(),provider:state.provider,model:state.model,idempotencyKey:key,consent:true})};entries.push(e);try{saveJournal();}catch(error){entries.pop();throw error;}const result=await client.submit(e.payload);if(!isCurrent(o))return;if(result.protocolVersion!==1)throw Error('任务协议不匹配。');applyTask(e,result.task);saveJournal();if(e.cancelRequested){await cancelEntry(e);return;}state.message='后台任务已确认；结果需明确接收后写入原文稿。';}
 async function cancelEntry(e:Domain){
 const binding=d.access.identity(),generation=d.access.generation;
 await d.access.refresh();if(closed||binding!==d.access.identity()||generation!==d.access.generation||!entryBound(e)||!d.access.allows('backgroundTasks'))throw Error('连接已变化，取消意图保留。');
 if(!e.task||(e.resumeIntent&&!e.resumeIntent.receipt))await queryEntry(e);
 if(!e.task||(e.resumeIntent&&!e.resumeIntent.receipt)){state.message='取消意图已保存；原提交或续跑仍待确认，只查询后取消，绝不重发。';emit();return;}
 if(closed||binding!==d.access.identity()||generation!==d.access.generation)return;
 if(terminal.has(e.task.status)){state.message='任务已结束，已放弃接收其结果。';emit();return;}
 const options=e.task.attemptId&&e.task.inputDigest?{expected:taskIdentity(e.task)}:{};
 const response=await client.cancel(e.task.taskId,options);if(closed||binding!==d.access.identity()||generation!==d.access.generation)return;if(response.protocolVersion!==1)throw Error('取消协议不匹配');applyTask(e,response.task);saveJournal();state.message='取消已请求，等待执行收尾；结果不会被接收。';emit();
 }
 function prepareSummary(){
  if(!doc||state.busy)return;
  // Only the same source, provider and model can continue a foreground checkpoint.
  const saved=summary.clean(doc.summary_job);
  invalidate();
  state.purpose='summary';
  state.execution='foreground';
  if(saved&&summary.current(saved,doc)){
   state.provider=saved.provider;
   state.model=saved.model||'';
  }
  if(!unsavedContent)state.message='';
  emit();
 }
 function ollamaModel(){
  const configured=languageStatus?.ai?.ollama?.model_selection?.default;
  return typeof configured==='string'?configured:'';
 }
 const commands:AiCommands={
 providerLabel:summary.providerLabel,
 configure(patch){
  invalidate();
  const newProvider=patch.provider&&patch.provider!==state.provider;
  state={...state,...(newProvider?{model:patch.provider==='ollama'?ollamaModel():''}:{}),...patch};
  syncGlossary();emit();
 },
 consent(value){state.consent=value===true;clearError();emit();},
 async connect(){const check=++connectionChecks;invalidate();capability=null;languageStatus=null;state.connected=false;state.offlineAvailable=false;state.consent=false;state.message='正在检查本地 AI 连接…';emit();try{
 await d.access.refresh();if(closed||check!==connectionChecks)return;
 const binding=d.access.identity(),generation=d.access.generation,epoch=connectionEpoch;
 let nextCapability:Domain|null=null,nextLanguage:Domain|null=null;
 try{nextCapability=await client.describe();}catch{/* A foreground-only service need not expose the executor. */}
 try{nextLanguage=await d.request('language-tools');}catch{/* Existing reading remains available. */}
 if(closed||check!==connectionChecks||epoch!==connectionEpoch||binding!==d.access.identity()||generation!==d.access.generation)return;
 capability=nextCapability;languageStatus=nextLanguage;state.offlineAvailable=languageStatus?.local_translation===true;
 if(state.provider==='ollama'&&!state.model)state.model=ollamaModel();
 state.connected=d.access.allows('aiActions')&&!!(languageStatus||capability);
 state.message=state.connected?'':d.access.allows('aiActions')?'未能读取本地 AI 服务状态，请检查服务是否运行并重新检查连接。':'当前连接未授权 AI 操作；阅读不受影响。';emit();
 }catch(e){if(!closed&&check===connectionChecks){state.connected=false;error(e);}}},
 async submit(){
  if(unsavedContent||state.busy||!state.consent||!doc||(!selection?.segments.length&&state.purpose!=='summary'))return;
  const readiness=taskReadiness();if(!readiness.ready){state.consent=false;state.message=readiness.reason;emit();return;}
  const o:Domain={doc,signature:signature(doc),binding:d.access.identity(),generation:d.access.generation,stop:false,abort:new AbortController()};
  owner=o;state.busy=true;state.consent=false;clearError();emit();
  try{
   const offlineMode=state.purpose==='translation'&&state.translationEngine==='offline';
   if(!offlineMode)summary.model(state.model,state.provider);
   if(state.purpose==='summary'&&state.execution==='background')await background(o);
   else if(state.purpose==='summary')await runSummary(o);
   else if(state.purpose==='translation')await (offlineMode?runOffline(o):runTranslation(o));
   else await runQuestion(o);
  }catch(e){
   if(isCurrent(o)){
    if(!o.persistenceFailed&&o.summaryJob&&o.doc.summary_job===o.summaryJob){
     o.summaryJob.status=o.summaryJob.in_flight===null?'failed':'interrupted';
     try{await persist(o.doc);}catch{/* Retain only the current owner's failed checkpoint in memory. */}
    }
    if(isCurrent(o)&&!o.stop)error(e);
   }
  }finally{if(owner===o){owner=null;state.busy=false;state.resumeKey=null;emit();}}
 },
 async retrySave(){if(!doc||!unsavedContent||state.busy)return;const recovery=recoveries.find(r=>r.owner===doc);if(!recovery||recovery.authority!==live||recovery.revision!==d.getRevision(doc.key)){error(Error('原文已变化，请下载保留的未保存结果，不能覆盖新来源。'));return;}try{await persist(doc);settleLocalDrafts();state.message='当前文稿已保存。';emit();}catch(e){if(!unsavedContent)error(e);}},
 exportCurrentDocument(){if(!doc)return;try{if(!d.download)throw Error('下载功能未连接');d.download((doc.title||'reader')+'.json',JSON.stringify(doc,null,2));}catch(e){error(e);}},
 exportRecovery(id){const recovery=recoveries.find(r=>r.id===id);if(!recovery)return;try{if(!d.download)throw Error('下载功能未连接');d.download((recovery.document.title||'reader')+'.unsaved.json',JSON.stringify(recovery.document,null,2));}catch(e){error(e);}},
 discardRecovery(id){const recovery=recoveries.find(r=>r.id===id);if(!recovery)return;recoveries=recoveries.filter(r=>r!==recovery);if(recovery.owner===doc){unsavedContent=false;doc=live?clone(live):null;review=null;state.review=null;sourceRevision=signature(doc);ownSelectionAliases.clear();syncGlossary();}emit();},
 async resetSummary(){if(!doc||state.busy)return;invalidate();try{doc.summary_job=null;await persist(doc);state.message='已清除分批摘要进度；新摘要需重新核对全部范围并确认。';emit();}catch(e){error(e);}},
 stop(){if(owner){owner.stop=true;owner.abort?.abort();}state.consent=false;state.message='已请求中止当前前台请求，并停止后续发送。'+(state.provider==='ollama'?'':'已用额度无法撤回。')+'后台任务请使用任务取消按钮。';clearError();emit();},
 async refreshTasks(){try{await d.access.refresh();if(!d.access.allows('backgroundTasks'))throw Error('当前连接不可查询后台任务。');const binding=d.access.identity(),generation=d.access.generation,failures:string[]=[];for(const e of entries.filter(entryBound)){try{await queryEntry(e);if(e.cancelRequested)await cancelEntry(e);}catch(error){failures.push(error instanceof Error?error.message:'原任务查询失败');if(journalError)break;}}if(client.list&&!journalError){const response=await client.list();if(binding===d.access.identity()&&generation===d.access.generation&&response.protocolVersion===1&&Array.isArray(response.tasks))externalTasks=[...externalTasks.filter(t=>t.archivedAt),...response.tasks];}state.message=failures.length?failures.join('；'):'已查询原任务；不会自动续跑。';emit();}catch(e){error(e);}},
 async loadArchivedTasks(){try{if(!client.listArchived)throw Error('执行器不支持归档查询。');const binding=d.access.identity(),generation=d.access.generation;await d.access.refresh();if(binding!==d.access.identity()||generation!==d.access.generation||!d.access.allows('backgroundTasks'))throw Error('连接已变化。');const response=await client.listArchived({after:archiveCursor,limit:20});if(binding!==d.access.identity()||generation!==d.access.generation)return;if(response.protocolVersion!==1||!Array.isArray(response.tasks))throw Error('归档回执无效');externalTasks=[...externalTasks.filter(t=>!response.tasks.some((n:Domain)=>n.taskId===t.taskId)),...response.tasks];archiveCursor=response.nextAfter||response.nextCursor||'';emit();}catch(e){error(e);}},
 async lookupTask(id){if(!id.trim())return;try{const binding=d.access.identity(),generation=d.access.generation;await d.access.refresh();if(binding!==d.access.identity()||!d.access.allows('backgroundTasks'))throw Error('连接已变化。');const response=await client.get(id.trim());if(generation!==d.access.generation||response.protocolVersion!==1||response.task?.taskId!==id.trim())throw Error('任务查询身份不一致');externalTasks=[...externalTasks.filter(t=>t.taskId!==response.task.taskId),response.task];emit();}catch(e){error(e);}},
 reviewResume(key){const e=entries.find(e=>e.key===key);if(!e||!resumable(e)||entryOwner(e)!==doc)return;invalidate();resumeReviewIdentity=resumeSignature(e);state={...state,purpose:'summary',execution:'background',provider:e.payload.provider,model:e.payload.model||'',resumeKey:key};emit();},
 async cancelTask(key){const e=entries.find(e=>e.key===key);if(!e){const external=externalTasks.find(t=>'external:'+t.taskId===key);if(!external)return;const binding=d.access.identity(),generation=d.access.generation,identity=identityKey(external);try{journalReady();await d.access.refresh();if(closed||binding!==d.access.identity()||generation!==d.access.generation||!d.access.allows('backgroundTasks'))throw Error('连接已变化，未取消独立任务。');const checked=await client.get(external.taskId);if(closed||binding!==d.access.identity()||generation!==d.access.generation||checked.protocolVersion!==1||identityKey(checked.task)!==identity)throw Error('独立任务执行身份已变化，未取消新执行。');journalReady();const result=await client.cancel(external.taskId,{expected:taskIdentity(external)});if(closed||binding!==d.access.identity()||generation!==d.access.generation)return;if(result.protocolVersion!==1||identityKey(result.task)!==identity)throw Error('取消回执身份不一致');externalTasks=externalTasks.map(t=>t===external?result.task:t);state.message='独立任务取消已请求，等待执行收尾。';emit();}catch(e){error(e);}return;}if(!entryBound(e))return;try{e.cancelRequested=true;saveJournal();emit();await cancelEntry(e);}catch(e){error(e);}},
 async retrySubmission(key){const e=entries.find(e=>e.key===key);if(!e||e.retrying||e.task||!e.missing||e.cancelRequested||!sourceMatches(e,entryOwner(e)))return;e.retrying=true;const source=entryOwner(e),binding=d.access.identity(),generation=d.access.generation,check=connectionChecks,epoch=connectionEpoch;try{const initialReadiness=retryReadiness(e);if(!initialReadiness.ready)throw Error(initialReadiness.reason);await queryEntry(e);if(e.task){emit();return;}await d.access.refresh();if(e.cancelRequested||closed||check!==connectionChecks||epoch!==connectionEpoch||d.access.identity()!==binding||d.access.generation!==generation||entryOwner(e)!==source||!sourceMatches(e,source)||!d.access.allows('aiActions')||!d.access.allows('backgroundTasks'))throw Error('重试期间连接、原文或取消意图已变化，未重新发送。');const readiness=retryReadiness(e);if(!readiness.ready)throw Error(readiness.reason);saveJournal();const response=await client.submit(e.payload);if(closed||binding!==d.access.identity()||generation!==d.access.generation)return;if(response.protocolVersion!==1)throw Error('重试协议不匹配');applyTask(e,response.task);saveJournal();if(e.cancelRequested)await cancelEntry(e);emit();}catch(e){error(e);}finally{e.retrying=false;}},
 async acceptTask(key){const e=entries.find(e=>e.key===key);if(!e||e.accepting||!receivable(e))return;e.accepting=true;try{journalReady();const authoritative=entryOwner(e)!;const item=authoritative===doc?doc!:clone(authoritative);const result=tasks.resultFor(e.task,item,e.payload.document.revision);if(!result)return;item.background_summary_receipts||=[];if(item.background_summary_receipts.includes(e.task.taskId))return;item.ai_answers||=[];item.ai_answers.push(result);item.background_summary_receipts.push(e.task.taskId);await persist(item);state.message='摘要已接收一次，原文和历史依据保留。';}catch(e){error(e);}finally{e.accepting=false;emit();}},
 showLocalError(show){state.localError=show?localDetails:null;emit();},
 openReview(id){if(!doc)return;const segment=doc.segments.find((s:SourceCue)=>s.id===id);if(!segment)return;invalidate();const key=JSON.stringify([doc.key,id,state.target]),saved=drafts.get(key);review=saved||{key,doc,segment,target:state.target,snapshot:core.manualReviewSnapshot(doc,segment,state.target),expected:JSON.stringify(segment.translations?.[state.target])};const item=segment.translations?.[state.target];state.review={id,target:state.target,source:review!.snapshot.cues.find((c:SourceCue)=>c.id===id)?.text||segment.text,context:[...review!.snapshot.cues.filter((c:SourceCue)=>c.id!==id).map((c:SourceCue)=>c.text),...(review!.snapshot.missing_cue_ids||[]).map((missing:string)=>'历史上下文片段已不在当前文字稿：'+missing+'。保存只确认当前显示的原文与上下文。')],glossary:(review!.snapshot.glossary_snapshot||[]).map((term:Domain)=>term.source+' = '+term.target),original:item?.original_translation?.text||item?.text||'',previous:item?.manual_review?.previous_text||'',text:review!.draftText??item?.text??'',baseline:item?.text||'',status:'保存时会复核当前原文、上下文与译文身份。',busy:false};emit();},
 editReview(text){if(!review||!state.review)return;state.review={...state.review,text};review.draftText=text;drafts.set(review.key,review);emit();},
 async saveReview(){if(!review||!state.review||state.review.busy)return;const r=review,text=state.review.text;if(d.document()!==live||doc!==r.doc||!r.doc.segments.includes(r.segment)){error(Error('原文已替换或切换，请保留草稿并重新核对。'));return;}try{const result=core.saveManualTranslation(r.doc,r.segment,r.target,text,r.snapshot,r.expected);r.expected=JSON.stringify(result);state.review={...state.review,baseline:text,busy:true};await persist(r.doc);if(review===r&&state.review){state.review={...state.review,busy:false,status:'人工译文已保存；不代表内容准确。'};if(state.review.text===text){drafts.delete(r.key);delete r.draftText;}}emit();}catch(e){if(review===r&&state.review)state.review={...state.review,busy:false};error(e);}},
 closeReview(discard=false){if(review){if(discard)drafts.delete(review.key);else if(state.review&&state.review.text!==state.review.baseline){review.draftText=state.review.text;drafts.set(review.key,review);}}review=null;state.review=null;emit();},
 editGlossary(text){invalidate();state.glossary=text;state.glossaryDirty=text!==savedGlossary();if(state.glossaryDirty)glossaryDrafts.set(glossaryKey(),text);else glossaryDrafts.delete(glossaryKey());emit();},
 async saveGlossary(){if(!doc||glossarySaving||unsavedContent||state.busy)return;glossarySaving=true;try{const target=state.target,key=glossaryKey(),submittedDoc=doc,text=state.glossary,entries=text.split(/\r?\n/).filter(line=>line.trim()).map(line=>{const match=line.match(/^("(?:[^"\\]|\\.)*"|[^=]+)\s*=\s*(.+)$/);if(!match)throw Error('请按每行「原词 = 译法」填写。');return {source:match[1].trim().startsWith('"')?JSON.parse(match[1]):match[1].trim(),target:match[2].trim().startsWith('"')?JSON.parse(match[2]):match[2].trim()};});const terms=core.cleanGlossary(entries,true);invalidate();doc.translation_glossary||={};doc.translation_glossary[target]=terms;pendingGlossary={doc:submittedDoc,key,target,text};core.invalidateSearch(doc);await persist(submittedDoc);if(doc===submittedDoc)settleLocalDrafts();state.message='本篇术语已保存；受影响译文需重新核对。';emit();}catch(e){error(e);}finally{glossarySaving=false;}},
 async archiveTask(key,restore=false,expected){const local=entries.find(e=>e.key===key),external=externalTasks.find(t=>'external:'+t.taskId===key),e=local||(external?{task:external}:null);if(!e?.task||archiveReservations.has(key))return false;const preflight=()=>{if(!local)return;const pending=[...archiveReservations].filter(([pendingKey,toActive])=>pendingKey!==key&&toActive===restore&&!!entries.find(item=>item.key===pendingKey)?.task?.archivedAt===restore).length;const count=entries.filter(item=>restore?!item.task?.archivedAt:!!item.task?.archivedAt).length;if((restore&&e.task.archivedAt||!restore&&!e.task.archivedAt)&&count+pending>=(restore?128:2048))throw Error(restore?'未恢复：活动任务关联已达128条上限。':'未归档：归档关联已达2048条上限。');};try{journalReady();preflight();archiveReservations.set(key,restore);if(expected&&((expected.binding!==undefined&&expected.binding!==d.access.identity())||(expected.generation!==undefined&&expected.generation!==d.access.generation)||identityKey(e.task)!==identityKey(expected)))throw Error('任务执行已变化，未归档新执行。');const binding=d.access.identity(),generation=d.access.generation;await d.access.refresh();if(binding!==d.access.identity()||generation!==d.access.generation||!d.access.allows('backgroundTasks'))throw Error('连接已变化，未修改归档。');journalReady();preflight();const response=restore?await client.restore(e.task.taskId):await client.archive(e.task.taskId,{expected:taskIdentity(e.task)});if(binding!==d.access.identity()||generation!==d.access.generation)return false;if(response.protocolVersion!==1)throw Error('归档协议不匹配');if(local){applyTask(e,response.task);saveJournal();}else{if(identityKey(external!)!==identityKey(response.task))throw Error('归档任务身份已变化');externalTasks=externalTasks.map(t=>t===external?response.task:t);}emit();return true;}catch(e){error(e);return false;}finally{archiveReservations.delete(key);}},
 async exportTask(key){const e=entries.find(e=>e.key===key),external=externalTasks.find(t=>'external:'+t.taskId===key);if(!e&&!external)return;try{let task=e?.task;if(e){await queryEntry(e);task=e.task;}else{const binding=d.access.identity(),generation=d.access.generation;await d.access.refresh();if(binding!==d.access.identity()||!d.access.allows('backgroundTasks'))throw Error('连接已变化');const response=await client.get(external!.taskId);if(generation!==d.access.generation||identityKey(response.task)!==identityKey(external!))throw Error('独立结果身份已变化，请重新查询');task=response.task;}const result=tasks.recoveryFor(task);if(!result)throw Error('完整结果尚不可用，未导出。');if(!d.download)throw Error('下载功能未连接，未导出。');d.download('coconut-summary-'+task.taskId+'.json',JSON.stringify(result,null,2));state.message='已发起独立摘要结果下载。包含提交原文与引用，不是书架备份。';emit();}catch(e){error(e);}},
 exportHistory(){if(!doc)return;try{if(!d.download)throw Error('下载功能未连接');d.download((doc.title||'reader')+'.ai-reading.md',core.aiReadingMarkdown(doc));}catch(e){error(e);}},
 answerMetadata(index){const answer=doc?.ai_answers?.[index];if(!answer)return {freshness:'unknown',citations:[]};const cached=answerCache.get(answer);if(cached?.source===sourceRevision)return cached.value;const value={freshness:answer.purpose==='summary'?core.summaryFreshness(answer,doc):core.answerFreshness(answer,doc),citations:(answer.citations||[]).map((id:string)=>({id,available:doc!.segments.some((cue:SourceCue)=>cue.id===id)}))};answerCache.set(answer,{source:sourceRevision,value});return value;},
 navigate(id){if(state.busy)return;invalidate();emit();d.navigate(id);}
 };
 function setDocument(next:Domain|null,externalRevision='',nextSelection?:AiSelection|null){
 if(pendingWrite){deferredDocument={next,externalRevision,nextSelection};return;}
 const nextSignature=signature(next);
 if(next!==live||nextSignature!==sourceRevision){invalidate();commands.closeReview();ownSelectionAliases.clear();unsavedContent=false;live=next;doc=next?clone(next):null;sourceRevision=nextSignature;selection=null;}
 let incoming:AiSelection|null=nextSelection===undefined?(next?{documentKey:next.key,revision:externalRevision,segments:next.segments.map(({id,text,start,end,speaker}:SourceCue)=>({id,text,start,end,speaker}))}:null):nextSelection;
 if(incoming&&next===live&&externalRevision===String(d.getRevision(incoming.documentKey))&&ownSelectionAliases.has(JSON.stringify(incoming)))incoming={...incoming,revision:externalRevision};
 const source=incoming&&next?new Map<string,string>(next.segments.map((cue:SourceCue)=>[cue.id,cue.text])):null;
 if(incoming&&(incoming.documentKey!==next?.key||incoming.revision!==externalRevision||
    incoming.segments.some(cue=>!source?.has(cue.id)||source.get(cue.id)!==cue.text))){
    invalidate();selection=null;state.message='选择的原文依据已变化，请重新选择。';
 }else if(JSON.stringify(selection)!==JSON.stringify(incoming)){
    invalidate();selection=incoming?clone(incoming):null;
 }
 syncGlossary();if(next?.language&&['en','zh','ja','ko','fr','de','es'].includes(next.language))state.source=next.language;emit();}
 return {commands,subscribe(fn:()=>void){listeners.add(fn);return()=>listeners.delete(fn);},getSnapshot:()=>state,
 setDocument,prepareSummary,
 connectionChanged(){connectionEpoch++;capability=null;languageStatus=null;state.offlineAvailable=false;externalTasks=[];archiveCursor='';invalidate();if(owner){owner.stop=true;owner.retired=true;}state.connected=false;state.message='连接已变化，请重新检查；旧请求不会恢复或重试。';emit();},
 clearTransientError(){clearError();emit();},dispose(){closed=true;if(owner){owner.stop=true;owner.abort?.abort();}localDetails=null;listeners.clear();}
 };
}
