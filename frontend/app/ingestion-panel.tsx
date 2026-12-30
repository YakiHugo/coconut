import React,{useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {createPortal} from 'react-dom';
import type {TaskOverview} from './activity';
import {useToast} from './toast';
import {ingestionBinding} from './ingestion-binding';
import {attachTranscript} from './attach-transcript';
import {TranscriptionAction} from './transcription-action';
import {transcriptionFileIssue} from './ingestion-media';
import {queueReadingReview} from './reading-review-state';
import {createIngestionJobs} from './ingestion-jobs';
import type {AppStore} from './store';
import type {Document} from './contracts';
export function IngestionPanel({store,currentKey,taskHost,uploadHost,onTasksChange}:{store:AppStore;currentKey:string|null;taskHost?:HTMLElement|null;uploadHost?:HTMLElement|null;onTasksChange?:(tasks:TaskOverview)=>void}){
 const notify=useToast();
 const [controller]=useState(()=>createIngestionJobs({
  withLock:run=>{if(!navigator.locks) return Promise.reject(Error('此浏览器不能安全协调多页面任务。请使用支持 Web Locks 的桌面浏览器。'));return navigator.locks.request('coconut-react-ingestion-journal-v1',run);},
  request:async(path,init)=>{const response=await fetch(path,init);let data:any=null;try{data=await response.json();}catch{}if(!response.ok)throw Object.assign(Error(data?.error?.message||(typeof data?.error==='string'?data.error:'')||(data===null&&response.status?`任务请求失败（HTTP ${response.status}）`:'任务请求失败')),{code:data?.code,status:response.status});if(!data||typeof data!=='object')throw Object.assign(Error('任务响应格式无效'),{status:response.status});return data;},
  binding:(key,expected)=>ingestionBinding(store,key,expected),
  restoreMedia:(binding,job)=>{if(job.media)store.setMedia(binding.key,{url:job.media.url,kind:job.media.kind,name:job.media.name||job.source.name,identity:'local-job:'+job.id,availability:'remote'});},
  accept:async(value,binding,jobId,review)=>{const core=(window as any).Coconut,doc=store.getDocument(binding.key);if(!doc||store.getRevision(doc.key)!==binding.revision)return false;const source=core.validate(value);delete source.source_media;if(source.provenance){source.provenance={...source.provenance};delete source.provenance.playback_warning;if(!Object.keys(source.provenance).length)delete source.provenance;}const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(source)));const fingerprint=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');const next={...attachTranscript(doc,value,core,(window as any).CoconutCanonicalLibrary.project),key:doc.key,local_job_binding:{id:jobId,fingerprint}} as Document;const saved=await store.commitDocument(next,{key:doc.key,revision:binding.revision});if(saved&&review)void queueReadingReview(store,next,review.provider,review.operation);return saved;},
  journal:{read:()=>localStorage.getItem('coconut-react-ingestion-jobs-v1'),write:value=>localStorage.setItem('coconut-react-ingestion-jobs-v1',value)},uuid:()=>crypto.randomUUID()
 }));
 const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot),doc=currentKey?store.getDocument(currentKey):null,file=currentKey?store.getFile(currentKey):null;
 const legacyUpload=Boolean(doc?.project_kind==='audio_only'&&file&&!(window as any).CoconutClientCapabilities?.allows('sourceJobs'));
 const autoAccepted=useRef(new Set<string>());
 useEffect(()=>{
  if(!currentKey||doc?.project_kind!=='audio_only'||doc.segments.length||state.busy||store.getSnapshot().dirty||store.getSnapshot().save.unsaved)return;
  const entry=state.entries.find(item=>item.binding.key===currentKey&&item.reviewProvider&&item.job?.state==='ready'&&
    item.binding.revision===store.getRevision(currentKey)&&ingestionBinding(store,currentKey,item.binding)?.fingerprint===item.binding.fingerprint);
  if(!entry||autoAccepted.current.has(entry.operation))return;
  autoAccepted.current.add(entry.operation);
  void controller.commands.accept(entry.operation);
 },[controller,currentKey,doc,state.busy,state.entries,store]);
 useEffect(()=>{store.setActivity('asr',state.busy?'文字稿任务请求尚未完成':null);return()=>store.setActivity('asr',null);},[store,state.busy]);
 useEffect(()=>{const retire=()=>controller.dispose();window.addEventListener('pagehide',retire);return()=>{window.removeEventListener('pagehide',retire);retire();};},[controller]);
 useEffect(()=>{if(state.message)notify({message:state.message});},[state.message,notify]);
 const active=state.entries.filter(entry=>entry.job&&['queued','running'].includes(entry.job.state));
 const activeIds=active.map(entry=>entry.operation).join('|');
 const attention=state.entries.filter(entry=>entry.unknown||['ready','failed','interrupted'].includes(entry.job?.state||'')).length;
 useEffect(()=>{onTasksChange?.({total:state.entries.length,running:active.length,attention});},[onTasksChange,state.entries.length,active.length,attention]);
 useEffect(()=>{if(!activeIds)return;let alive=true,timer:ReturnType<typeof setTimeout>;const poll=async()=>{for(const operation of activeIds.split('|')){if(!alive)return;await controller.commands.refresh(operation);}if(alive)timer=setTimeout(()=>void poll(),3000);};timer=setTimeout(()=>void poll(),3000);return()=>{alive=false;clearTimeout(timer);};},[controller,activeIds]);
 const taskList=<div className="ingestion-task-list"> <p role="status">{state.message}</p>{state.entries.map(entry=><article key={entry.operation}><h3>{entry.name}</h3><p>{({queued:'等待中',running:'识别中',ready:'待接入',failed:'失败',interrupted:'已中断',cancelled:'已取消'} as Record<string,string>)[entry.job?.state||'']||'回执未确认'} · {entry.message}</p>{entry.job&&<><p className="task-identity"><span>任务标识</span> <small>{entry.job.id}</small></p><div><button disabled={state.busy} onClick={()=>void controller.commands.restoreMedia(entry.operation)}>重新打开任务原声</button><button disabled={state.busy} onClick={()=>void controller.commands.refresh(entry.operation)}>刷新状态</button>{['queued','running'].includes(entry.job.state)&&<button disabled={state.busy} onClick={()=>void controller.commands.action(entry.operation,'cancel')}>取消任务</button>}{['failed','interrupted','cancelled'].includes(entry.job.state)&&<button disabled={state.busy} onClick={()=>void controller.commands.action(entry.operation,'retry')}>明确重试原任务</button>}{entry.job.state==='ready'&&<button disabled={state.busy} onClick={()=>void controller.commands.accept(entry.operation)}>将文字稿接入原项目</button>}</div></>}{entry.unknown&&<div><p>上传结果待确认。</p><button disabled={state.busy} onClick={()=>void controller.commands.reconcile(entry.operation)}>核对原上传操作</button>{store.getFile(entry.binding.key)&&<button disabled={state.busy} onClick={()=>{const original=store.getFile(entry.binding.key);if(original)void controller.commands.resend(entry.operation,original);}}>明确重发同一原操作</button>}</div>}</article>)}</div>;
 if(!file&&!state.entries.length&&!state.message)return null;
 const entry=state.entries.find(item=>item.binding.key===currentKey&&(item.unknown||['queued','running','ready'].includes(item.job?.state||'')));
 const issue=file&&legacyUpload?transcriptionFileIssue(file):null;
 const upload=legacyUpload&&doc&&file&&!doc.segments.length?(
    entry?<p role="status">{entry.unknown?'上传结果未确认，请到「任务与状态」核对。'
        :entry.job?.state==='ready'?'文字稿已生成，请到「任务与状态」接入。'
        :entry.job?.state==='queued'?'等待转录…':'正在转录…'}</p>
    :issue?<p role="alert">{issue}</p>
    :<TranscriptionAction key={doc.key} title={doc.title} file={file} busy={state.busy}
        check={async()=>{
            await controller.commands.capabilities();
            const current=controller.getSnapshot();
            return current.available?null:current.capabilityMessage;
        }}
        onConfirm={provider=>{
            if(store.getFile(doc.key)===file&&store.getDocument(doc.key)===doc)void controller.commands.upload(doc.key,file,provider);
        }}/>
 ):null;
 return <>
    {doc?.project_kind==='audio_only'&&file&&(window as any).CoconutClientCapabilities?.allows('sourceJobs')&&!store.getMedia(currentKey!)?.identity?.startsWith('source-media-sha256:')&&<p>请先保存原声，再生成文字稿。</p>}
    {uploadHost&&upload&&createPortal(upload,uploadHost)}
    {taskHost?createPortal(taskList,taskHost):taskList}
 </>;
}
