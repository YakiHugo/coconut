import React, { useState, useEffect, useMemo, useSyncExternalStore, useRef } from 'react';
import type { AppStore } from './store';
import {listeningPreference} from './preferences';
import {Settings} from './settings';
import {NativeClose} from './native-close';
import {Library,Collection} from './library';
import {openNotebookSource} from './notebook-source';
import type {ReaderNavigationRequest,ReaderView} from '../reader-workspace/contracts';
import {NativeMedia} from './native-media';
import {SourceJobsPanel} from './source-jobs-panel';
import {IngestionPanel} from './ingestion-panel';
import {CleanReadingPanel} from './clean-reading-panel';
import {ReadabilityPanel} from './readability-panel';
import {TranscriptReviewPanel} from './transcript-review-panel';
import {useNavigation} from './navigation';
import {SavedSourceMedia} from './saved-source-media';
import { MediaSource } from './media-source';
import { AiEntry,AiPanel, type SelectionAiRequest } from './ai';
import type { AiSelection } from '../ai-workspace/contracts';
import {ProjectSubtitleImport} from './local-import';
import { Discover } from './discover';
import {ToastProvider, useToast} from './toast';
import {ActivityCenter,type TaskOverview} from './activity';
import { ReaderWorkspace } from '../reader-workspace/workspace';
import '../reader-workspace/workspace.css';
import '../reader-workspace/player.css';
import {useReadingPreferences} from '../reading-preferences/preferences';
import '../reading-preferences/preferences.css';
export function Application({ store,storageSettings }: {
    store: AppStore;storageSettings?:React.ReactNode;
}) {
    return <ToastProvider><ApplicationContent store={store} storageSettings={storageSettings}/></ToastProvider>;
}
function ApplicationContent({store,storageSettings}: {store:AppStore;storageSettings?:React.ReactNode}) {
    const [settingsOpen,setSettingsOpen]=useState(false);
    const [taskHost,setTaskHost]=useState<HTMLDivElement|null>(null);
    const [sourcePanelHost,setSourcePanelHost]=useState<HTMLDivElement|null>(null);
    const [uploadHost,setUploadHost]=useState<HTMLDivElement|null>(null);
    const [processingHost,setProcessingHost]=useState<HTMLDivElement|null>(null);
    const [tasks,setTasks]=useState<TaskOverview>({total:0,running:0,attention:0});
    const [sourceTasks,setSourceTasks]=useState<TaskOverview>({total:0,running:0,attention:0});
    const notify = useToast();
    const preferences=useReadingPreferences();
    const [summaryRequest,setSummaryRequest]=useState<{id:number;documentKey:string;revision:number}|null>(null);
    const [summaryEntry,setSummaryEntry]=useState<ReaderView|null>(null);
    const [aiKey,setAiKey]=useState<string|null>(null);
    const aiTrigger=useRef<HTMLButtonElement>(null);
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot), [selection, setSelection] = useState<AiSelection | null>(null), [navigationRequest,setNavigationRequest]=useState<ReaderNavigationRequest|null>(null);
    const navigationId=useRef(0);
    const [selectionRequest,setSelectionRequest]=useState<SelectionAiRequest|null>(null),[aiReturnRequest,setAiReturnRequest]=useState<{id:number;documentKey:string}|undefined>();
    const [readingViews]=useState(()=>(window as any).Coconut.createReadingViews({getSessionStorage:()=>sessionStorage,getStorage:()=>localStorage}));
    useNavigation(store,state);
    const document = store.getDocument(), unsaved = state.save.unsaved > 0;
    const aiOpen=state.workspace==='read'&&aiKey===document?.key&&!!document.segments.length;
    useEffect(()=>{if(!aiOpen)setAiKey(null);},[aiOpen]);
    useEffect(() => {if (state.message && !unsaved) notify({message: state.message});}, [state.message, unsaved, notify]);
    useEffect(()=>{
        setSelectionRequest(previous=>state.workspace!=='read'||previous?.selection.documentKey!==document?.key?null:previous);
        setSelection(previous=>state.workspace!=='read'||previous?.documentKey!==document?.key?null:previous);
        if(state.workspace!=='read')setAiReturnRequest(undefined);
    },[state.workspace,document?.key]);
    useEffect(()=>{
        setSettingsOpen(false);
        setSummaryRequest(null);
        setSummaryEntry(null);
    },[state.workspace,state.activeKey]);
    const media=document?store.getMedia(document.key):null;
    const provenance=document?.provenance as {kind?:string;source_platform?:string}|undefined;
    const publisher=provenance?.kind==='publisher_transcript';
    const sourceJobsInReader=state.workspace==='read'&&Boolean(document?.podcast_source||document?.video_source||provenance?.source_platform==='youtube'||provenance?.source_platform==='bilibili'||media?.identity.startsWith('source-media-sha256:'))&&(window as any).CoconutClientCapabilities?.allows('sourceJobs')===true;
    const sourcePanel=publisher&&!sourceJobsInReader&&document&&store.getRemoteMedia(document.key)?<MediaSource key={'media:'+document.key} store={store} documentKey={document.key}/>:undefined;
    const listening=useMemo(()=>document&&media?listeningPreference(document.key,media.identity,localStorage,store.setMessage):null,[document?.key,media?.identity]);
    const previousView=document?readingViews.get(document.key):null;
    const savedView=summaryEntry&&summaryEntry.documentKey===document?.key?summaryEntry:
        previousView?.mode==='transcript'?{...previousView,mode:'passages' as const}:previousView;
    const exportBackup = () => { const url = URL.createObjectURL(new Blob([JSON.stringify({ format: 'coconut-library', version: 1, documents: store.recoveryDocuments(), active: state.activeKey })], { type: 'application/json' })); const link = window.document.createElement('a'); link.href = url; link.download = 'coconut-reading-backup.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000); };
    const navigate = (workspace: 'discover' | 'library') => {
        setSettingsOpen(false);
        store.navigate(workspace);
    };
    return <div className="react-app" data-workspace={state.workspace}>
        <NativeClose store={store}/>
        <header className="app-sidebar notranslate" translate="no" default-translate="no">
            <a className="app-brand" href="#discover" aria-label="返回 Coconut 首页" onClick={event => {event.preventDefault();navigate('discover');}}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                    <path d="M4 11v2m4-6v10m4-13v16m4-11v6m4-5v4"/>
                </svg>
            </a>
            <nav aria-label="主要导航">
                <button aria-current={state.workspace === 'discover' ? 'page' : undefined} disabled={state.dirty} onClick={() => navigate('discover')}>添加内容</button>
                <button aria-current={state.workspace === 'library' ? 'page' : undefined} disabled={state.dirty} onClick={() => navigate('library')}>我的内容 <span>{state.documents.length}</span></button>
            </nav>
            <div className="sidebar-foot">
                <div className="app-save-state">
                    <span className={state.save.status === 'saved' ? 'save-indicator visually-hidden' : 'save-indicator'} data-state={state.save.status} role="status">
                        {state.save.status === 'saved' ? '已保存' : state.save.status === 'pending' ? '正在保存…' : '保存未完成'}
                    </span>
                    {unsaved && state.save.status !== 'pending' && <button onClick={() => void store.retry()}>重试保存</button>}
                </div>
                <ActivityCenter save={state.save} tasks={{total:tasks.total+sourceTasks.total,running:tasks.running+sourceTasks.running,attention:tasks.attention+sourceTasks.attention}} onTaskHost={setTaskHost}/>
                <Settings store={store} preferences={preferences} open={settingsOpen} onOpenChange={setSettingsOpen} onExportBackup={exportBackup} storageSettings={storageSettings}/>
            </div>
        </header>
        <main id="main-content" inert={settingsOpen}>
            {state.message && unsaved && <p className="app-message notranslate" translate="no" default-translate="no" role="status">{state.message}</p>}
            {state.dirty && <p className="app-message notranslate" translate="no" default-translate="no">请先保存或取消编辑。</p>}
            {state.workspace === 'discover' && <Discover store={store}/>}

 {state.workspace === 'library' && <Library store={store}
    onReadSummary={doc=>{
        if(store.getDocument(doc.key)!==doc||!doc.segments.length||state.dirty)return;
        const last=readingViews.get(doc.key);
        const position=last&&doc.segments.some(cue=>cue.id===last.cueId)?last:{cueId:doc.segments[0].id};
        setSummaryEntry({...position,documentKey:doc.key,mode:'summary'});
        store.select(doc.key);
    }}
    onOpenMatch={(documentKey,cueId,query)=>{
        const revision=store.getRevision(documentKey);
        if(store.select(documentKey))setNavigationRequest({id:++navigationId.current,documentKey,cueId,revision,libraryMatch:{query}});
    }}
    onOpenSource={capture=>{const request=openNotebookSource(store,capture,++navigationId.current);if(request)setNavigationRequest(request);}}/>}
 {state.workspace === 'read' && document && <div inert={aiOpen} style={{display:'contents'}}>
    <SavedSourceMedia key={'saved-media:'+document.key} store={store} documentKey={document.key}/>
    {!publisher&&<MediaSource key={'media:' + document.key} store={store} documentKey={document.key}/>}
 </div>}
 {state.workspace === 'read' && document?.project_kind==='reading_collection'&&<Collection store={store} document={document}/>}
 {state.workspace === 'read' && document && document.project_kind!=='reading_collection' && <ReaderWorkspace
    aiOpen={aiOpen} aiTrigger={<AiEntry key={document.key} trigger={aiTrigger} documentKey={document.key}
        open={aiOpen} saved={state.save.status==='saved'&&!state.dirty} onOpen={()=>setAiKey(document.key)}/>}
    subtitleImport={document.project_kind==='audio_only'?<>
        {!sourceJobsInReader&&<div className="transcription-host" ref={setUploadHost}/>}
        <ProjectSubtitleImport store={store} documentKey={document.key}/>
    </>:undefined}
    sourcePanel={sourcePanel} sourceStatus={sourceJobsInReader?<div ref={setSourcePanelHost}/>:undefined} chineseScript={preferences.values.chineseScript} resourcePanel={document.segments.length>0?<>{sourceJobsInReader&&<div ref={setProcessingHost}/>}<CleanReadingPanel store={store} documentKey={document.key}/><ReadabilityPanel store={store} documentKey={document.key}/><TranscriptReviewPanel store={store} documentKey={document.key} onLocate={cueId=>setNavigationRequest({id:++navigationId.current,cueId,reviewIssue:true,documentKey:document.key,revision:store.getRevision(document.key)})}/></>:undefined} key={'reader:'+document.key} document={document} revision={store.getRevision(document.key)} media={media} initialView={savedView?{documentKey:document.key,...savedView}:undefined} aiReturnRequest={aiReturnRequest} shortcutsEnabled={preferences.values.shortcuts!=='off'} onOpenSummary={()=>{
        setSelectionRequest(null);
        setSummaryRequest({id:++navigationId.current,documentKey:document.key,revision:store.getRevision(document.key)});
    }} onViewChange={view=>readingViews.record(view.documentKey,view.cueId,view.mode,view.speechFrom)}
    resumePosition={listening?.record} onMediaProgress={(seconds,duration)=>listening?.save(seconds,duration)}
    saveStatus={state.save.status} onSaveDocument={store.commitDocument} onReadingPosition={() => { }}
    onDirtyChange={store.setDirty} navigationRequest={navigationRequest}
    onNavigationHandled={request=>setNavigationRequest(current=>current===request?null:current)}
    onVisibleSelection={({key,revision,cueIds})=>setSelection(previous=>{
        if(!cueIds.length)return null;
        const visible=new Set(cueIds);
        if(previous?.documentKey===key){
            // Preserve an exact selection through an AI save without broadening its scope.
            if(previous.exactText){
                const source=new Map(document.segments.map(cue=>[cue.id,cue.text]));
                if(previous.segments.every(cue=>visible.has(cue.id)&&source.get(cue.id)===cue.text))return previous;
            }else if(previous.revision===String(revision)&&previous.segments.length===cueIds.length&&
                previous.segments.every((cue,i)=>cue.id===cueIds[i]))return previous;
        }
        return {documentKey:key,revision:String(revision),segments:document.segments.filter(cue=>visible.has(cue.id))};
    })}
    onRequestAi={value=>{
        const ids=new Set(value.cueIds);
        const selection={documentKey:value.key,revision:String(value.revision),exactText:value.text,
            scope:value.scope,segments:document.segments.filter(cue=>ids.has(cue.id))};
        setSelection(selection);
        setSelectionRequest({id:++navigationId.current,intent:value.intent||'understand',selection});
    }}/>}
 {state.workspace === 'read' && document && document.segments.length>0 && document.project_kind!=='reading_collection' && <AiPanel
    key={'ai:'+document.key} store={store} open={aiOpen} onOpenChange={next=>setAiKey(next?document.key:null)}
    trigger={aiTrigger} selectionRequest={selectionRequest} onReturnToReading={()=>setAiReturnRequest({id:++navigationId.current,documentKey:document.key})}
    openRequest={summaryRequest} onNavigate={cueId=>{setAiKey(null);setNavigationRequest({id:++navigationId.current,cueId,documentKey:document.key,revision:store.getRevision(document.key)});}}
    selection={selection?.documentKey === document.key ? selection : null}/>}
 <NativeMedia store={store} documentKey={state.workspace==='read'?state.activeKey:null}/>
 <SourceJobsPanel store={store} currentKey={state.workspace==='read'?state.activeKey:null} taskHost={taskHost} panelHost={sourceJobsInReader?sourcePanelHost:undefined} processingHost={processingHost} onTasksChange={setSourceTasks}/>
 <IngestionPanel store={store} currentKey={state.workspace==='read'?state.activeKey:null} taskHost={taskHost} uploadHost={uploadHost} onTasksChange={setTasks}/>
 </main></div>;
}
