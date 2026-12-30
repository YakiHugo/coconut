import {useEffect,useMemo,useRef,useState} from 'react';
import type {AppStore} from './store';
import {time as formatTime} from '../reader-workspace/domain';
import {pendingReadingReview,readingReviewSubmissionFailure,rememberReadingReview,reportReadingReviewSubmission} from './reading-review-state';
import {signature,merge,readingReview,readingBatchCount} from '@coconut/shared/transcript-review';
type Job={id:string;documentKey:string;state:string;phase:string;provider:string;model:string;kind?:string;error?:string};
type Issue={cue_id:string;reason:string;proposal?:{original:string;replacement:string}};
const live=(job:Job|null)=>!!job&&['queued','running'].includes(job.state);
const label:Record<string,string>={queued:'等待校对',running:'正在校对',ready:'校对完成，等待保存',applied:'校对稿已保存',failed:'校对失败',interrupted:'校对已中断',cancelled:'校对已取消'};
async function api(route:string,body?:unknown){const response=await fetch('/api/v1/transcript-review/'+route,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:undefined);let value:any=null;try{value=await response.json();}catch{}if(!response.ok)throw Error(typeof value?.error==='string'?value.error:value===null&&response.status?`校对请求未完成（HTTP ${response.status}）`:'校对请求未完成');if(!value||typeof value!=='object')throw Error('校对响应格式无效');return value;}
export function TranscriptReviewPanel({store,documentKey,onLocate}:{store:AppStore;documentKey:string;onLocate?:(id:string)=>void}){
 const [provider,setProvider]=useState('codex'),[model,setModel]=useState(''),[job,setJob]=useState<Job|null>(null),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[issues,setIssues]=useState<Issue[]>([]),[page,setPage]=useState(0),[loading,setLoading]=useState(false);
 const [reading,setReading]=useState(false),[refresh,setRefresh]=useState(0);
 const [activated,setActivated]=useState(''),panel=useRef<HTMLElement>(null);
 const generation=useRef(0),owner=useRef(documentKey),saving=useRef<number|null>(null),initialDraft=useRef<string|null>(null);owner.current=documentKey;
 const doc=store.getDocument(documentKey),dirty=store.getSnapshot().dirty,unsaved=store.getSnapshot().save.unsaved;
 useEffect(()=>{
  if(typeof IntersectionObserver==='undefined'||!panel.current)return;
  const observer=new IntersectionObserver(entries=>{
   if(entries.some(entry=>entry.isIntersecting)){setActivated(documentKey);observer.disconnect();}
  });
  observer.observe(panel.current);
  return()=>observer.disconnect();
 },[documentKey,Boolean(doc?.segments.length)]);
 useEffect(()=>{
  const started=(event:Event)=>{if((event as CustomEvent<string>).detail===documentKey){setActivated(documentKey);setRefresh(value=>value+1);}};
  const changed=()=>setRefresh(value=>value+1);
  window.addEventListener('coconut-reading-review-started',started);
  window.addEventListener('coconut-client-changed',changed);
  return()=>{window.removeEventListener('coconut-reading-review-started',started);window.removeEventListener('coconut-client-changed',changed);};
 },[documentKey]);
 useEffect(()=>{const request=++generation.current;setJob(null);setIssues([]);setMessage('');setPage(0);setBusy(false);
  if(!doc?.segments.length||activated!==documentKey&&!pendingReadingReview(documentKey))return;
  setLoading(true);
  void Promise.all([api('capabilities'),api('jobs?key='+encodeURIComponent(documentKey))]).then(([caps,list])=>{if(request!==generation.current)return;const latest=list.jobs?.[0]||null;if(refresh===0&&latest?.kind==='reading'&&latest.state==='applied')initialDraft.current=latest.id;setProvider(latest?.provider||caps.defaultProvider||'codex');setModel(latest?.model||'');setJob(latest);setReading(caps.reading===true);}).catch(error=>{if(request===generation.current)setMessage(error.message);}).finally(()=>{if(request===generation.current)setLoading(false);});
  return()=>{generation.current++;};
 },[documentKey,Boolean(doc?.segments.length),refresh,activated]);
 useEffect(()=>{
  if(!job||job.documentKey!==documentKey||!live(job))return;
  const request=generation.current;
  let active=true,timer:ReturnType<typeof setTimeout>;
  const poll=async()=>{
   try{
    const value=await api('jobs/'+job.id);
    if(active&&request===generation.current){setMessage('');setJob(value.job);}
   }catch(error){
    if(active&&request===generation.current){
     setMessage(error instanceof Error?error.message:'暂时无法读取精校进度');
     timer=setTimeout(poll,5000);
    }
   }
  };
  timer=setTimeout(poll,1500);
  return()=>{active=false;clearTimeout(timer);};
 },[job,documentKey]);
 useEffect(()=>{
  if(!job||job.documentKey!==documentKey||!['ready','applied'].includes(job.state)||dirty||unsaved||saving.current===generation.current)return;
  const request=generation.current,active=job;saving.current=request;
  void (async()=>{
   const value=await api('jobs/'+active.id+'/result');if(request!==generation.current)return;
   const output=value.job;setIssues(output.reading_review?.issues||output.result?.transcript_review?.issues||[]);
   if(active.state==='applied'){
    if(active.kind==='reading'&&JSON.stringify(store.getDocument(documentKey)?.reading_review)!==JSON.stringify(output.reading_review)){
     const adopted=await store.adoptReadingReview(documentKey);
     if(request!==generation.current)return;
     if(!adopted)setMessage('精校稿已保存，请重新打开书架载入。');
     else if(initialDraft.current===active.id)window.dispatchEvent(new CustomEvent('coconut-reading-review-opened',{
      detail:{key:documentKey,jobId:active.id}
     }));
    }
    if(request===generation.current&&store.getDocument(documentKey)?.reading_review)rememberReadingReview(documentKey,false);
    return;
   }
   const current=store.getDocument(documentKey);if(!current||store.getSnapshot().dirty||store.getSnapshot().save.unsaved)return;
   if(active.kind==='reading'){
    const next={...current,reading_review:output.reading_review};
    if(!readingReview(next)||output.reading_review.job_id!==active.id)throw Error('原稿已变化，请重新精校');
    if(JSON.stringify(current.reading_review)!==JSON.stringify(output.reading_review)&&
      !await store.commitDocument(next,{key:documentKey,revision:store.getRevision(documentKey)}))throw Error('精校稿尚未确认保存，请处理保存状态');
   }else{
    const prior=current.transcript_review as {job_id?:string}|undefined;
    if(prior?.job_id!==active.id){const next=merge(current,output.input,output.results,{provider:active.provider,model:active.model,jobId:active.id});if(!await store.commitDocument(next,{key:documentKey,revision:store.getRevision(documentKey)}))throw Error('校对稿尚未确认保存，请先处理保存状态');}
   }
   if(request!==generation.current)return;
   const saved=await api('jobs/'+active.id+'/apply',{protocolVersion:1});if(request!==generation.current)return;
   setJob(saved.job);if(active.kind!=='reading')setMessage('校对稿已保存。');
  })().catch(error=>{if(request===generation.current)setMessage(error.message);}).finally(()=>{if(saving.current===request)saving.current=null;});
 },[job,documentKey,dirty,unsaved,store]);
 const estimate=useMemo(()=>{try{return reading&&doc?.segments.length?readingBatchCount(doc):0;}catch{return 0;}},[reading,doc?.segments,doc?.title]);
 if(!doc?.segments.length)return null;
 async function start(){const key=documentKey,request=generation.current;setBusy(true);setMessage('');try{
  const current=store.getDocument(key);if(!current||store.getSnapshot().dirty||store.getSnapshot().save.unsaved)throw Error('请先保存当前编辑，再校对');
  const value=await api('jobs',{protocolVersion:1,operation_id:crypto.randomUUID(),key,provider,model,consent:true,source_signature:signature(current),...(reading?{kind:'reading'}:{})});if(reading){rememberReadingReview(key,true);if(readingReviewSubmissionFailure(key))reportReadingReviewSubmission(key,'');}if(request===generation.current){setJob(value.job);setIssues([]);}
 }catch(error){if(request===generation.current)setMessage(error instanceof Error?error.message:String(error));}finally{if(owner.current===key)setBusy(false);}}
 async function action(verb:string){if(!job)return;const request=generation.current;setBusy(true);try{const value=await api('jobs/'+job.id+'/'+verb,{protocolVersion:1,consent:true});if(request===generation.current)setJob(value.job);}catch(error){if(request===generation.current)setMessage(error instanceof Error?error.message:String(error));}finally{if(request===generation.current)setBusy(false);}}
 const pending=doc.transcript_review as {state?:string;error?:string;issues?:Issue[];changes?:unknown[]}|undefined;
 const review=readingReview(doc);
 const shown=issues.length?issues:review?.issues||pending?.issues||[];
 const partial=job?.kind==='reading'&&job?.state==='applied'&&review?.jobId===job.id&&Boolean(review.fallbackBatches);
 const time=(id:string)=>formatTime(doc.segments.find(c=>c.id===id)?.start||0);
 return <section ref={panel} className="rw-review-panel" aria-label={reading?'AI 精校':'AI 校对文字稿'} onFocusCapture={()=>setActivated(documentKey)} onPointerEnter={()=>setActivated(documentKey)}>
  <h3>{reading?'AI 精校':'AI 校对文字稿'}</h3>
  <p>发送文字稿和节目资料到所选 CLI，使用其额度。{estimate>0?'约 '+estimate+' 批。':''}</p>
  <fieldset disabled={busy||loading||live(job)}><legend>校对提供商</legend>{[['codex','Codex CLI'],['kimi','Kimi CLI'],['claude','Claude Code']].map(([id,name])=><label key={id}><input type="radio" name={'review-provider-'+documentKey} value={id} checked={provider===id} onChange={()=>setProvider(id)}/>{name} </label>)}</fieldset>
  <label>模型 <input type="text" value={model} maxLength={120} disabled={busy||loading||live(job)} placeholder="使用 CLI 默认模型" onChange={event=>setModel(event.target.value)}/></label>
  {job&&(job.kind!=='reading'||job.state!=='applied'||partial)&&<p role="status">{partial?review?.fallbackBatches+' 批待核对':label[job.state]||job.state}{job.phase.startsWith('review:')?' · 第 '+job.phase.slice(7)+' 批':''}{job.error?'：'+job.error:''}</p>}
  {!job&&pending?.state==='pending'&&<p role="status">转录已完成，AI 校对待继续。{pending.error||''}</p>}
  {message&&<p role="status">{message}</p>}
  <button type="button" disabled={busy||loading||live(job)||dirty||!!unsaved||reading&&!estimate} onClick={()=>void start()}>{busy?'正在提交…':reading?'开始精校':'开始全文校对'}</button>
  {job&&(['failed','interrupted','cancelled'].includes(job.state)||partial)&&<button type="button" disabled={busy||dirty||!!unsaved} onClick={()=>void action('retry')}>{partial?'重试未完成批次':'继续原校对任务'}</button>}
  {live(job)&&<button type="button" disabled={busy} onClick={()=>void action('cancel')}>取消校对</button>}
  {shown.length>0&&<div><h4>待核对 · {shown.length} 处</h4><ol start={page*10+1}>{shown.slice(page*10,page*10+10).map((issue,i)=><li key={i}>{onLocate?<button type="button" onClick={()=>onLocate(issue.cue_id)}>{time(issue.cue_id)}</button>:<strong>{time(issue.cue_id)}</strong>} {issue.reason}{issue.proposal&&<p>原词：{issue.proposal.original}；建议：{issue.proposal.replacement}</p>}</li>)}</ol>{shown.length>10&&<nav aria-label="校对疑点分页"><button type="button" disabled={page===0} onClick={()=>setPage(p=>p-1)}>上一页</button><span> {page+1} / {Math.ceil(shown.length/10)} </span><button type="button" disabled={(page+1)*10>=shown.length} onClick={()=>setPage(p=>p+1)}>下一页</button></nav>}</div>}
 </section>;
}
