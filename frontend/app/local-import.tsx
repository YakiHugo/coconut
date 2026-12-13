import React, {useEffect, useId, useRef, useState} from 'react';
import {useOwnedPicker} from '../native-shell/owned-picker-hook';
import {ReaderDialog} from '../reader-workspace/controls';
import {SubtitleRecovery} from '../recovery-import/recovery';
import {inspectFile} from './ingestion';
import {saveSourceMedia} from './source-media';
import type {Document} from './contracts';
import type {AppStore} from './store';

type ImportMode = 'media' | 'file' | 'paste';
type CheckedMedia = {file: File; source: Awaited<ReturnType<typeof inspectFile>>['source']};
type PendingMedia = {
    document: Document;
    media: ReturnType<AppStore['getMedia']>;
    original: File | null;
};
type MediaStep =
    | {phase: 'checking'; file: File}
    | {phase: 'choose'; file: File; source: CheckedMedia['source']; keys: string[]}
    | {phase: 'saving'; file: File}
    | {phase: 'failed'; file: File; message: string; pending?: PendingMedia};

function ImportModes({mode, onChange, project}: {
    mode: ImportMode; onChange: (mode: ImportMode) => void; project?: boolean;
}) {
    return <div role="group" className="import-modes" aria-label="导入方式">
        {!project && <button type="button" aria-pressed={mode==='media'} onClick={()=>onChange('media')}>音频或视频</button>}
        <button type="button" aria-pressed={mode==='file'} onClick={()=>onChange('file')}>字幕文件</button>
        <button type="button" aria-pressed={mode==='paste'} onClick={()=>onChange('paste')}>粘贴字幕</button>
    </div>;
}

function MatchingMedia({store,step,confirm}:{
    store:AppStore;
    step:Extract<MediaStep,{phase:'choose'}>;
    confirm:(media:CheckedMedia,key?:string)=>Promise<void>;
}) {
    const group=useId();
    const [target,setTarget]=useState(step.keys.length===1?step.keys[0]:'');
    const single=step.keys.length===1?store.getDocument(step.keys[0]):null;
    return <section aria-label="核对原声项目" className="import-match">
        <strong>{step.file.name}</strong>
        <p>{single
            ? (single.title===step.file.name?'文件采样与同名项目一致。':`文件采样与「${single.title}」一致。`)
            : `文件采样与 ${step.keys.length} 个项目一致。`}关联会替换原声，保留文字稿和笔记。</p>
        {step.keys.length>1&&<fieldset>
            <legend>选择要关联的项目</legend>
            {step.keys.map((key,index)=>{
                const doc=store.getDocument(key);
                const notes=Object.keys(doc?.notes||{}).length;
                return doc&&<label key={key}>
                    <input type="radio" name={group} checked={target===key} onChange={()=>setTarget(key)}/>
                    <span>{doc.title}<small>第 {index+1} 次导入 · {doc.segments.length?doc.segments.length+' 个片段':'暂无文字稿'}{notes>0&&' · '+notes+' 条笔记'}</small></span>
                </label>;
            })}
        </fieldset>}
        <div className="import-actions">
            <button className="import-primary" type="button" disabled={!target} onClick={()=>void confirm(step,target)}>关联到已有项目</button>
            <button className="import-secondary" type="button" onClick={()=>void confirm(step)}>新建独立项目</button>
        </div>
    </section>;
}

/** Both the native command and the + shortcut must open the OS chooser in the original gesture. */
export function useLocalImport(store:AppStore, disabled:boolean, onFileChosen:()=>void) {
    const [mode,setMode]=useState<ImportMode|null>(null);
    const [step,setStep]=useState<MediaStep|null>(null);
    const fileInput=useRef<HTMLInputElement>(null);
    const picker=useOwnedPicker({scope:'raw-media',setActivity:store.setActivity,reason:'正在选择原声文件'});
    const owner=useRef<AbortController|null>(null);
    const busy=step?.phase==='checking'||step?.phase==='saving';
    const release=()=>{
        owner.current?.abort();
        owner.current=null;
        store.setActivity('local-import',null);
    };
    useEffect(()=>{
        window.addEventListener('pagehide',release);
        return ()=>{window.removeEventListener('pagehide',release);release();};
    },[store]);
    const retire=()=>{
        picker.controller.retire();
        release();
        setStep(null);
        setMode(null);
    };
    const pickMedia=()=>{
        if(disabled||busy||store.closeSnapshot().nonContentReasons.length)return;
        store.invalidateMedia();
        const captured=store.getSnapshot();
        picker.controller.begin(fileInput.current,()=>{
            const value=store.getSnapshot();
            return value.workspace===captured.workspace&&value.activeKey===captured.activeKey&&value.documents===captured.documents;
        });
    };
    const save=async(file:File,pending:PendingMedia)=>{
        if(owner.current)return;
        const controller=new AbortController();
        owner.current=controller;
        const {document:doc,media,original}=pending;
        setStep({phase:'saving',file});
        try{
            if(store.getDocument(doc.key)!==doc||store.getMedia(doc.key)!==media||store.getFile(doc.key)!==original){
                setStep({phase:'failed',file,message:'原声或项目已变化，请重新选择文件并核对。'});
                return;
            }
            await saveSourceMedia(store,doc.key,file,controller.signal);
            if(controller.signal.aborted)return;
            if(!store.select(doc.key))setStep({phase:'failed',file,message:'原声已保存，请从「我的内容」打开项目。'});
        }catch(error){
            if(!controller.signal.aborted)setStep({phase:'failed',file,pending,message:error instanceof Error?error.message:'原声尚未保存。'});
        }finally{
            if(owner.current===controller)release();
        }
    };
    const confirm=async({file,source}:CheckedMedia,key?:string)=>{
        release();
        try{
            const existing=key?store.getDocument(key):null;
            if(key&&(!existing||(existing.local_media_source as {fingerprint?:string})?.fingerprint!==source.fingerprint)){
                throw Error('候选项目已变化，请重新选择文件。');
            }
            const doc=existing||store.addDocument({project_kind:'audio_only',title:file.name,local_media_source:source,segments:[]},{select:false});
            if(!doc||store.getSnapshot().dirty)throw Error('请先保存当前修改，再重新选择文件。');
            await save(file,{document:doc,media:store.getMedia(doc.key),original:store.getFile(doc.key)});
        }catch(error){
            setStep({phase:'failed',file,message:error instanceof Error?error.message:'无法创建原声项目。'});
        }
    };
    const inspect=async(file:File,current:()=>boolean)=>{
        onFileChosen();
        setMode('media');
        setStep({phase:'checking',file});
        try{
            if(file.size>200*1024*1024)throw Error('原声文件超过 200 MiB，请选择较小的文件。');
            const {source}=await inspectFile(file);
            if(!current())return;
            const matches=store.getSnapshot().documents.filter(doc=>
                (doc.local_media_source as {fingerprint?:string}|undefined)?.fingerprint===source.fingerprint);
            if(matches.length){
                store.setActivity('local-import','正在核对候选原文件');
                setStep({phase:'choose',file,source,keys:matches.map(doc=>doc.key)});
            }else await confirm({file,source});
        }catch(error){
            if(current())setStep({phase:'failed',file,message:error instanceof Error?error.message:'文件无法打开。'});
        }
    };
    const input=<input key={picker.inputKey} ref={fileInput} type="file" accept="audio/*,video/*" hidden onChange={event=>{
        const node=event.currentTarget,file=node.files?.[0];
        void picker.controller.accept(node,async({current})=>{if(file&&current())await inspect(file,current);});
    }}/>;
    const view=<>
        <button type="button" className="local-import-trigger" aria-haspopup="dialog" disabled={disabled}
            onClick={()=>{picker.controller.retire();setMode('media');}}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 7a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>
            </svg>
            导入本地文件
        </button>
        {!mode&&input}
        {mode&&<ReaderDialog open iconClose title={step?.phase==='choose'?'发现相似原声':'导入本地文件'} onClose={retire}>
            <div className="local-import-dialog">
                {!step&&<ImportModes mode={mode} onChange={setMode}/>}
                {step?.phase==='choose'?<MatchingMedia store={store} step={step} confirm={confirm}/>
                :mode==='media'?<section className="import-media" data-phase={step?.phase} aria-label="导入音频或视频">
                    {input}
                    {step&&<strong>{step.file.name}</strong>}
                    {busy&&<div role="status"><p>{step?.phase==='checking'?'正在核对文件…':'正在保存原声…'}</p>
                        <progress aria-label="正在导入原声"/></div>}
                    {step?.phase==='failed'&&<p role="alert">{step.message}</p>}
                    {step?.phase==='failed'&&step.pending&&<section aria-label="原声保存待完成">
                        <p>项目已创建。关闭后需重新选择原文件。</p>
                        <div className="import-actions">
                            <button type="button" className="import-primary" onClick={()=>void save(step.file,step.pending!)}>重试保存原声</button>
                            <button type="button" className="import-secondary" onClick={()=>store.select(step.pending!.document.key)}>打开项目</button>
                        </div>
                    </section>}
                    {(!step||step.phase==='failed'&&!step.pending)&&<>
                        <button type="button" className="import-primary" onClick={pickMedia}>{step?'重新选择文件':'选择音频或视频'}</button>
                        <p>原文件将保存到当前书架服务，最大 200 MiB。</p>
                    </>}
                </section>:<SubtitleRecovery store={store} panel={mode}/>}
            </div>
        </ReaderDialog>}
    </>;
    return {pickMedia,retire,view};
}

export function ProjectSubtitleImport({store,documentKey}:{store:AppStore;documentKey:string}){
    const [mode,setMode]=useState<ImportMode|null>(null);
    return <>
        <button type="button" className="add-subtitles" aria-label="给本篇添加字幕" aria-haspopup="dialog" onClick={()=>setMode('file')}>添加字幕</button>
        {mode&&mode!=='media'&&<ReaderDialog open iconClose title="给本篇添加字幕" onClose={()=>setMode(null)}>
            <div className="local-import-dialog">
                <ImportModes mode={mode} onChange={setMode} project/>
                <SubtitleRecovery store={store} targetKey={documentKey} panel={mode}/>
            </div>
        </ReaderDialog>}
    </>;
}
