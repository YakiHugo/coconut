import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {createAiRequest} from './ai-request';
import { createAiController } from '../ai-workspace/controller';
import { AiWorkspace } from '../ai-workspace/workspace';
import { SummaryConfirmation } from '../ai-workspace/summary-confirmation';
import '../ai-workspace/summary-confirmation.css';
import type { AiSelection } from '../ai-workspace/contracts';
import type { AppStore } from './store';
import type { Document } from './contracts';
export type SelectionAiRequest={id:number;intent:'understand'|'translate';selection:AiSelection};
export function AiPanel({ store, selection, openRequest, onNavigate, selectionRequest, onReturnToReading }: {
    store: AppStore;
    selection: AiSelection | null;
    selectionRequest?:SelectionAiRequest|null;
    onReturnToReading?:()=>void;
    openRequest?:{id:number;documentKey:string;revision:number}|null;
    onNavigate:(cueId:string)=>void;
}) {
    const navigation=useRef(onNavigate);navigation.current=onNavigate;
    const [open,setOpen]=useState(false),[confirmSummary,setConfirmSummary]=useState(false);
    const [focusRequest,setFocusRequest]=useState<'workspace'|'tasks'|null>(null);
    const panel=useRef<HTMLElement|null>(null),trigger=useRef<HTMLButtonElement|null>(null),handledSelection=useRef(0),handledSummary=useRef(0);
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
    useEffect(()=>{
        if(!open||!focusRequest)return;
        // Let the AI panel become visible after the source toolbar retires;
        // focusing during that commit can leave keyboard focus on body.
        const frame=window.requestAnimationFrame(()=>{
            if(!panel.current?.hasAttribute('data-open'))return;
            const target=panel.current.querySelector<HTMLElement>(focusRequest==='tasks'?'.ai-background-tasks h3':'.ai-workspace h2');
            const anchor=focusRequest==='tasks'?target:panel.current;
            anchor?.scrollIntoView?.({block:'start'});
            target?.focus({preventScroll:true});
            setFocusRequest(null);
        });
        return()=>window.cancelAnimationFrame(frame);
    },[open,focusRequest]);
    const togglePanel=(next:boolean)=>{
        setOpen(next);
        if(!next){controller.commands.stop();controller.clearTransientError();}
    };
    const watching = snapshot.connected && snapshot.tasks.some(task => task.unknown || ['queued', 'running', 'cancel_requested'].includes(task.status));
    useEffect(() => { if (!watching)
        return; let active = true, timer: ReturnType<typeof setTimeout>; const poll = async () => { await controller.commands.refreshTasks(); if (active)
        timer = setTimeout(() => void poll(), 4000); }; timer = setTimeout(() => void poll(), 4000); return () => { active = false; clearTimeout(timer); }; }, [controller, watching]);
    return <>
        {confirmSummary&&<SummaryConfirmation snapshot={snapshot} commands={controller.commands} onClose={closeConfirmation}
            onShowTasks={()=>{closeConfirmation();setOpen(true);setFocusRequest('tasks');}}/>}
        <section ref={panel} className="react-ai-panel" data-open={open||undefined} aria-label="AI 与译文核对">
            <div className="react-ai-panel-header">
                <button ref={trigger} type="button" className="react-ai-trigger" aria-expanded={open} onClick={()=>togglePanel(!open)}>AI 与译文核对</button>
                {open&&<button type="button" className="react-ai-close" onClick={()=>{togglePanel(false);trigger.current?.focus();}}>关闭 AI 面板</button>}
            </div>
            {open&&<>
                {selectionRequest?.selection.documentKey===document?.key&&onReturnToReading&&<button type="button" onClick={()=>{togglePanel(false);onReturnToReading();}}>{snapshot.busy?'停止并返回所选原文':'返回所选原文'}</button>}
                <AiWorkspace snapshot={snapshot} commands={controller.commands}/>
            </>}
        </section>
    </>;
}
