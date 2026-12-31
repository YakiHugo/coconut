import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {createAiRequest} from './ai-request';
import { createAiController } from '../ai-workspace/controller';
import { AiWorkspace } from '../ai-workspace/workspace';
import { SummaryConfirmation } from '../ai-workspace/summary-confirmation';
import {ReaderDialog} from '../reader-workspace/controls';
import '../ai-workspace/summary-confirmation.css';
import type { AiSelection } from '../ai-workspace/contracts';
import type { AppStore } from './store';
import type { Document } from './contracts';
export type SelectionAiRequest={id:number;intent:'understand'|'translate';selection:AiSelection};
export function AiEntry({trigger,documentKey,open,saved,onOpen}:{
    trigger:React.RefObject<HTMLButtonElement|null>;documentKey:string;open:boolean;saved:boolean;onOpen:()=>void;
}){
    const [handoff,setHandoff]=useState('');
    const [manual,setManual]=useState(false);
    function choose(){
        const current=(window as Window & {CoconutClientCapabilities?:{current?:{mode:string;libraryId?:string}}}).CoconutClientCapabilities?.current;
        // Never turn arbitrary imported identifiers, a title or a URL into shell input.
        if(current?.mode!=='local'||!current.libraryId||!/^[a-f0-9-]{36}$/.test(current.libraryId)
            ||!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(documentKey)||location.protocol!=='http:'){
            onOpen();
            return;
        }
        setManual(false);
        setHandoff(`请用 Coconut Skill 阅读这篇文字稿，概括核心观点并标注原文片段和时间。仅在对话中回答。\ncoconut transcript ${documentKey} --port ${location.port||80} --library ${current.libraryId} --json`);
    }
    async function copy(){
        if(!navigator.clipboard?.writeText){setManual(true);return;}
        try{await navigator.clipboard.writeText(handoff);setHandoff('');}
        catch{setManual(true);}
    }
    return <>
        <button ref={trigger} type="button" className={open?'rw-ai-button':'rw-ai-button react-ai-trigger'}
            aria-label="AI 与译文核对" aria-expanded={open||!!handoff} onClick={choose}>
            <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <path d="M3 3.5h14v10H9l-4.5 3v-3H3zM6 7h8M6 10h5"/>
            </svg>AI
        </button>
        {handoff&&<ReaderDialog open title="交给 AI 阅读" onClose={()=>setHandoff('')} iconClose>
            <div className="ai-handoff">
                <p>将读取指令粘贴到装有 Coconut CLI 和 Skill 的本机助手。执行后，助手可读取本篇完整文字稿。</p>
                {!saved&&<p role="status">请先保存当前修改。</p>}
                {saved&&manual&&<textarea readOnly aria-label="本篇读取指令" value={handoff} onFocus={event=>event.currentTarget.select()}/>}
                <div>
                    <button type="button" disabled={!saved} onClick={copy}>复制给 AI</button>
                    <button type="button" onClick={()=>{setHandoff('');onOpen();}}>使用内置 AI</button>
                </div>
            </div>
        </ReaderDialog>}
    </>;
}

export function AiPanel({ store, open, onOpenChange:setOpen, trigger, selection, openRequest, onNavigate, selectionRequest, onReturnToReading }: {
    store: AppStore;
    open:boolean;
    onOpenChange:(open:boolean)=>void;
    trigger:React.RefObject<HTMLButtonElement|null>;
    selection: AiSelection | null;
    selectionRequest?:SelectionAiRequest|null;
    onReturnToReading?:()=>void;
    openRequest?:{id:number;documentKey:string;revision:number}|null;
    onNavigate:(cueId:string)=>void;
}) {
    const navigation=useRef(onNavigate);navigation.current=onNavigate;
    const [confirmSummary,setConfirmSummary]=useState(false);
    const [focusRequest,setFocusRequest]=useState<'workspace'|'tasks'|null>(null);
    const panel=useRef<HTMLElement|null>(null),restoreTrigger=useRef(false),handledSelection=useRef(0),handledSummary=useRef(0);
    const [controller] = useState(() => {
        const runtime = window as any;
        return createAiController({ core: runtime.Coconut, summary: runtime.CoconutSummary, tasks: runtime.CoconutTasks, document: () => store.getDocument(), documents: () => [...store.getSnapshot().documents], getRevision: store.getRevision,
            commit: async (next, expected) => ({ ok: await store.commitDocument(next as Document, expected) }),
            request: createAiRequest(fetch,( )=>runtime.CoconutClientCapabilities.local()&&runtime.CoconutClientCapabilities.current?.mode==='local'),
            access: runtime.CoconutClientCapabilities, journal: { read: () => localStorage.getItem('coconut-background-summary-v1'), write: value => localStorage.setItem('coconut-background-summary-v1', value) }, navigate: id => navigation.current(id), download: (name, text) => { const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' })); const link = window.document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000); }, uuid: () => crypto.randomUUID() });
    });
    const app = useSyncExternalStore(store.subscribe, store.getSnapshot), snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    const document = store.getDocument(), revision = document ? store.getRevision(document.key) : -1;
    useEffect(()=>{store.setActivity('ai',snapshot.busy?'AI 请求仍在进行':null);return()=>store.setActivity('ai',null);},[store,snapshot.busy]);
    const dirty = snapshot.hasDirtyDrafts;
    useEffect(() => { store.setDirty(dirty, 'ai'); return () => store.setDirty(false, 'ai'); }, [store, dirty]);
    useEffect(() => { controller.setDocument(document, String(revision), confirmSummary?null:selection); }, [controller, document, revision, selection, confirmSummary]);
    useEffect(() => { const changed = () => controller.connectionChanged(), hidden = () => { controller.connectionChanged(); controller.clearTransientError(); }; window.addEventListener('coconut-client-changed', changed); window.addEventListener('offline', changed); window.addEventListener('pagehide', hidden); return () => { window.removeEventListener('coconut-client-changed', changed); window.removeEventListener('offline', changed); window.removeEventListener('pagehide', hidden); controller.dispose(); }; }, [controller]);
    useEffect(()=>{
        if(!openRequest||handledSummary.current===openRequest.id||document?.key!==openRequest.documentKey||revision!==openRequest.revision)return;
        handledSummary.current=openRequest.id;
        controller.prepareSummary();
        const current=controller.getSnapshot();
        if(!current.busy&&!current.answers.some(answer=>answer.purpose==='summary')){
            setConfirmSummary(true);
            return;
        }
        setOpen(true);
        setFocusRequest('workspace');
    },[openRequest,document,revision,controller]);
    useEffect(()=>{
        if(confirmSummary&&!snapshot.busy&&!snapshot.unsavedContent&&snapshot.answers.some(answer=>answer.purpose==='summary'))setConfirmSummary(false);
    },[confirmSummary,snapshot.busy,snapshot.unsavedContent,snapshot.answers]);
    function closeConfirmation(){
        if(snapshot.busy)controller.commands.stop();
        else controller.commands.consent(false);
        setConfirmSummary(false);
    }
    useEffect(()=>{
        const request=selectionRequest;if(!request||handledSelection.current===request.id||request.selection!==selection||request.selection.documentKey!==document?.key||request.selection.revision!==String(revision))return;
        handledSelection.current=request.id;
        controller.commands.configure({purpose:'question',execution:'foreground',question:request.intent==='translate'?'请只将所选原文翻译为目标语言。其余原文只作上下文，不要翻译未选中的内容。':'请结合上下文解释所选原文的意思，说明关键概念；若依据不足，请明确指出。'});
        setOpen(true);setFocusRequest('workspace');
    },[selectionRequest,selection,document,revision,controller]);
    useLayoutEffect(()=>{
        if(!open){
            if(restoreTrigger.current)trigger.current?.focus({preventScroll:true});
            restoreTrigger.current=false;
            return;
        }
        const node=panel.current;
        if(node)node.scrollTop=0;
        node?.querySelector<HTMLElement>('.ai-workspace h2')?.focus({preventScroll:true});
    },[open,trigger]);
    useEffect(()=>{if(open&&focusRequest)setFocusRequest(null);},[open,focusRequest]);
    const close=(returnSelection=false)=>{
        if(snapshot.busy)controller.commands.stop();
        else controller.commands.consent(false);
        controller.clearTransientError();
        restoreTrigger.current=!returnSelection;
        setOpen(false);
        if(returnSelection)onReturnToReading?.();
    };
    const watching = snapshot.connected && snapshot.tasks.some(task => task.unknown || ['queued', 'running', 'cancel_requested'].includes(task.status));
    useEffect(() => { if (!watching)
        return; let active = true, timer: ReturnType<typeof setTimeout>; const poll = async () => { await controller.commands.refreshTasks(); if (active)
        timer = setTimeout(() => void poll(), 4000); }; timer = setTimeout(() => void poll(), 4000); return () => { active = false; clearTimeout(timer); }; }, [controller, watching]);
    return <>
        {confirmSummary&&<SummaryConfirmation snapshot={snapshot} commands={controller.commands} onClose={closeConfirmation}
            onShowTasks={()=>{closeConfirmation();setOpen(true);setFocusRequest('tasks');}}/>}
        <section id="reading-ai-panel" ref={panel} className="react-ai-panel" hidden={!open} data-open={open||undefined} aria-label="AI 与译文核对"
            onKeyDown={event=>{
                if(event.key!=='Escape'||event.defaultPrevented||event.nativeEvent.isComposing||event.target instanceof Element&&event.target.closest('dialog'))return;
                event.preventDefault();close();
            }}>
            {open&&<>
                <div className="react-ai-panel-header">
                    <strong translate="no">{document?.title}</strong>
                    {selectionRequest?.selection.documentKey===document?.key&&onReturnToReading&&<button type="button" onClick={()=>close(true)}>{snapshot.busy?'停止并返回所选原文':'返回所选原文'}</button>}
                    <button type="button" className="react-ai-trigger react-ai-close" aria-label={snapshot.busy?'停止并关闭 AI 面板':'关闭 AI 面板'} onClick={()=>close()}>×</button>
                </div>
                <AiWorkspace snapshot={snapshot} commands={controller.commands} focusRequest={focusRequest} hasSummaryProgress={!!document?.summary_job}/>
            </>}
        </section>
    </>;
}
