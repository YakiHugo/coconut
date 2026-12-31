import {ChoicePicker} from '../reader-workspace/controls';
import {useEffect,useLayoutEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {DocumentCard} from './document-card';
import {createLibraryIndex, defaultLibraryFilters, groupOptions, sortOptions, type LibraryFilters} from './library-index';
import {ResumeEntry} from './discover-home';
import {LibrarySearchResult,type LibraryMatchTarget} from './library-search';
import type {AppStore} from './store';
import type {Document} from './contracts';
import type {NotebookCapture} from './notebook-source';
const searchScopes=[
 {value:'title',label:'标题'},
 {value:'text',label:'原文全文'},
 {value:'translations',label:'译文'},
 {value:'notes',label:'笔记'},
];
type ShelfPosition={key:string;action:number;top:number};
const sessions=new WeakMap<AppStore,{query:string;scope:string;mode:string;limit:number;selected:string[];position?:ShelfPosition;documents:readonly Document[];filters:LibraryFilters}>();
const openAction='.document-card,.document-summary-link,.library-match,[data-notebook-source]';
const core=()=> (window as any).Coconut;
function download(name:string,text:string){const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'})),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);}

function ShelfFacet({label, value, options, onChange}: {
    label:string; value:string; options:{value:string;label:string;count:number}[]; onChange:(value:string)=>void;
}) {
    return <div className="shelf-facet">
        <h2>{label}</h2>
        <div className="shelf-choices" role="group" aria-label={label}>
            {options.map(option => <button key={option.value} type="button" aria-pressed={option.value===value}
                onClick={()=>onChange(option.value)}>
                <span>{option.label}</span><span>{option.count}</span>
            </button>)}
        </div>
    </div>;
}

export function Library({store,onOpenSource,onOpenMatch,onReadSummary}:{
    store:AppStore;
    onOpenSource:(capture:NotebookCapture)=>void;
    onOpenMatch:(documentKey:string,cueId:string,query?:string)=>void;
    onReadSummary:(doc:Document)=>void;
}){
 const session=sessions.get(store);
 const restore=useRef(session?.position),host=useRef<HTMLElement|null>(null);
 const [backupSelection]=useState(()=>core().createLibraryBackupSelection()),[,refreshSelection]=useState(0);
 const [managing,setManaging]=useState(false);
 const state=useSyncExternalStore(store.subscribe,store.getSnapshot);
 const [query,setQuery]=useState(session?.query??''),[scope,setScope]=useState(session?.scope??'title');
 const [mode,setMode]=useState(session?.mode??'documents'),[limit,setLimit]=useState(session?.limit??100);
 const [selected,setSelected]=useState<string[]>(session?.documents===state.documents?session.selected:[]);
 const [title,setTitle]=useState('精选记录'),[removing,setRemoving]=useState<string|null>(null);
 const [filters,setFilters]=useState(session?.filters??defaultLibraryFilters);
 const filtered=filters.source!=='all'||filters.status!=='all';
 const changeFilters=(patch:Partial<LibraryFilters>)=>{
    setFilters(current=>({...current,...patch}));
    setLimit(100);
    setRemoving(null);
 };
 const isNotebook = mode === 'notebook';
 const needle = query.trim().toLocaleLowerCase();
 useEffect(()=>{sessions.set(store,{query,scope,mode,limit,filters,selected,documents:state.documents});},[store,query,scope,mode,limit,filters,selected,state.documents]);
 const [searchTick,refreshSearch]=useState(0);
 const [searchState,setSearchState]=useState<{job:any;query:string;scope:string;documents:readonly Document[]}|null>(null);
 const [notebookState,setNotebookState]=useState<{job:any;query:string;documents:readonly Document[]}|null>(null);
 const [search]=useState(()=>core().createLibrarySearch({getDocuments:()=>store.getSnapshot().documents,getRevision:()=>store.getSnapshot().documents,onChange:()=>refreshSearch(value=>value+1)}));
 const [notebook]=useState(()=>core().createLibraryNotebookSearch({getDocuments:()=>store.getSnapshot().documents,getRevision:()=>store.getSnapshot().documents,onChange:()=>refreshSearch(value=>value+1)}));
 useEffect(()=>{
  if(mode==='documents'){
   notebook.cancel();setNotebookState(null);
   if(!needle){search.cancel();setSearchState(null);return;}
   const next=search.request(query,'all',scope);
   setSearchState(prev=>prev&&prev.job===next&&prev.query===query&&prev.scope===scope&&prev.documents===state.documents?prev:{job:next,query,scope,documents:state.documents});
  }else{
   search.cancel();setSearchState(null);
   const next=notebook.request(query,'all');
   setNotebookState(prev=>prev&&prev.job===next&&prev.query===query&&prev.documents===state.documents?prev:{job:next,query,documents:state.documents});
  }
 },[mode,query,needle,scope,state.documents,search,notebook,searchTick]);
 useEffect(()=>()=>{search.cancel();notebook.cancel();},[search,notebook]);
 const searchJob=mode==='documents'&&searchState&&searchState.query===query&&searchState.scope===scope&&searchState.documents===state.documents?searchState.job:null;
 const notebookJob=mode==='notebook'&&notebookState&&notebookState.query===query&&notebookState.documents===state.documents?notebookState.job:null;
 const captures:NotebookCapture[]=notebookJob?.pending?[]:notebookJob?.captures||[];
 const index=useMemo(()=>createLibraryIndex(state.documents,core()),[state.documents]);
 const pending = isNotebook ? (!notebookJob || notebookJob.pending) : !!needle && (!searchJob || searchJob.pending);
 // Results can arrive after navigation. Restore the chosen row, not a page
 // offset that would drift when the resume shortcut or a new item appears.
 useLayoutEffect(()=>{
    const anchor=restore.current;
    if(pending||!anchor||!host.current)return;
    restore.current=undefined;
    const row=Array.from(host.current.querySelectorAll<HTMLElement>('[data-shelf-key]')).find(node=>node.dataset.shelfKey===anchor.key);
    const actions=row?.querySelectorAll<HTMLButtonElement>(openAction);
    const button=actions?.[anchor.action]??actions?.[0];
    if(!button)return;
    const bounds=button.getBoundingClientRect();
    const header=host.current.closest('.react-app')?.querySelector('.app-sidebar')?.getBoundingClientRect().bottom??0;
    const top=Math.max(header,Math.min(anchor.top,window.innerHeight-bounds.height));
    window.scrollTo?.({top:window.scrollY+bounds.top-top,behavior:'instant'});
    button.focus({preventScroll:true});
 },[pending]);
 // Cooperative searches mutate the job in place. Only publish a finished set,
 // including collections (which have titles but no live transcript).
 const shelf=useMemo(()=>{
    const matches:Document[]|undefined=needle&&!pending&&!isNotebook ? [
        ...searchJob.docs,
        ...state.documents.filter(doc=>doc.project_kind==='reading_collection'&&scope!=='translations'&&doc.title.toLocaleLowerCase().includes(needle)),
    ] : undefined;
    return index.view(filters,matches,isNotebook||pending?0:limit);
 },[index,filters,needle,scope,searchJob,pending,isNotebook,state.documents,limit]);
 const openResult = (doc:Document,target?:LibraryMatchTarget) => {
    const stale = () => store.setMessage('内容已变化，请重新查找。');
    if (!search.isCurrent(searchJob) || store.getDocument(doc.key) !== doc) return stale();
    if (!target) return store.select(doc.key);
    if (target.type === 'text') return onOpenMatch(doc.key,target.id,target.query);
    if (target.type === 'translation') {
        const group = searchJob.translationHits.get(doc)?.find((item:{language:string}) => item.language === target.language);
        const hit = group?.hits[group.positions.get(target.id)];
        if (!hit || !core().libraryTranslationHitCurrent(hit,state.documents)) return stale();
        return onOpenMatch(doc.key,target.id);
    }
    if (target.type === 'exact-excerpt' && !core().librarySavedHitCurrent(target.hit,state.documents)) return stale();
    // Only the notebook domain can resolve a historical record to its
    // source. A missing or reordered excerpt must never guess a live cue.
    for (const capture of core().libraryCaptureSteps([doc])) {
        if (capture?.type === target.type && capture.id === target.id) return onOpenSource(capture);
    }
    stale();
 };
 const create = () => {
    try {
        const chosen = captures.filter(capture => selected.includes(capture.key));
        if (!chosen.length) return;
        const items = chosen.map(capture => core().collectionItemFromCapture(capture, state.documents, {
            id: crypto.randomUUID(), createdAt: new Date().toISOString(),
        }));
        const doc = core().createReadingCollection({key:crypto.randomUUID(),title,items});
        if (store.addDocument(doc)) setSelected([]);
    } catch (error) {
        store.setMessage(error instanceof Error ? error.message : '记录已变化，请重新选择。');
    }
 };
 const exportSelected = () => {
    try {
        download('coconut-selected-backup.json', JSON.stringify(backupSelection.backup(state.documents, state.activeKey)));
    } catch (error) {
        store.setMessage(error instanceof Error ? error.message : '备份选择已变化。');
    }
 };
 const backupCount = managing ? backupSelection.visibleCount(state.documents) : 0;
 const resultCount = isNotebook ? captures.length : shelf.count;
 const showControls=!isNotebook&&(state.documents.length>0||filtered);
 const facets = [
    {label:'来源', options:shelf.sources, value:filters.source, onChange:(source:string)=>changeFilters({source})},
    {label:'状态', options:shelf.statuses, value:filters.status, onChange:(status:string)=>changeFilters({status})},
 ];

 return <section className="library-page" ref={host} aria-labelledby="library-title" onClickCapture={event=>{
    const button=(event.target as Element).closest<HTMLButtonElement>(openAction);
    const row=button?.closest<HTMLElement>('[data-shelf-key]');
    if(!button||!row?.dataset.shelfKey)return;
    const position={key:row.dataset.shelfKey,action:Array.from(row.querySelectorAll(openAction)).indexOf(button),top:button.getBoundingClientRect().top};
    sessions.set(store,{query,scope,mode,limit,filters,selected,position,documents:state.documents});
 }}>
    <header className="library-heading">
        <h1 id="library-title">书架</h1>
        <nav aria-label="书架视图" className="library-tabs">
            <button type="button" aria-pressed={!isNotebook} onClick={() => setMode('documents')}>内容</button>
            <button type="button" aria-pressed={isNotebook} onClick={() => {
                setManaging(false); setRemoving(null); setMode('notebook');
            }}>笔记与摘录</button>
        </nav>
    </header>
    <div className="library-tools">
        <div className="library-search">
            <label className="visually-hidden" htmlFor="library-query">{isNotebook?'查找笔记与摘录':'查找内容'}</label>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                <circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>
            </svg>
            <input id="library-query" type="search" placeholder={isNotebook?'查找笔记与摘录':'查找内容'} value={query}
                onChange={event => {setQuery(event.target.value);setLimit(100);setSelected([]);setRemoving(null);}}/>
            {!isNotebook && <ChoicePicker label="搜索范围" value={scope} onChange={next => {
                setScope(next); setLimit(100); setRemoving(null);
            }} options={searchScopes}/>}
        </div>
        {showControls&&<div className="shelf-order">
            {facets.map(({label,options,value,onChange}) =>
                <div key={label} className="shelf-picker" data-filtered={value!=='all'}>
                    <ChoicePicker label={label} value={value} onChange={onChange}
                        options={options.map(option=>({value:option.value,label:option.value===value
                            ? option.label : `${option.label} · ${option.count}`}))}/>
                </div>)}
            <ChoicePicker label="分组" value={filters.group} options={groupOptions} onChange={group=>changeFilters({group})}/>
            <ChoicePicker label="排序" value={filters.sort} options={sortOptions} onChange={sort=>changeFilters({sort})}/>
        </div>}
        {!isNotebook && (managing || state.documents.length > 0) &&
            <button className="library-secondary library-manage" type="button" aria-pressed={managing} onClick={() => {
                setManaging(!managing); setRemoving(null);
            }}>{managing ? '完成' : '管理'}</button>}
        {store.canUndoRemove() && <button className="library-secondary library-undo" type="button" onClick={() => void store.undoRemove()}>撤销最近移除</button>}
    </div>
    {managing && <div className="library-backup">
        <span role="status">已选 {backupCount} 篇</span>
        <button className="library-secondary library-export" disabled={!backupCount} type="button" onClick={exportSelected}>导出所选篇目 JSON</button>
    </div>}
    <div className={showControls?'shelf-layout':undefined}>
    {showControls&&<aside className="shelf-filters" aria-label="筛选">
        {facets.map(facet=><ShelfFacet key={facet.label} {...facet}/>)}
    </aside>}
    <div className="shelf-content" aria-busy={pending}>
    {!isNotebook && !needle && !managing && !filtered && <ResumeEntry store={store}/>}
    {(needle||filtered)&&!isNotebook&&<div className="shelf-count">
        {!pending&&<span role="status">{resultCount} 篇</span>}
        {filtered&&<button type="button" className="library-secondary shelf-reset" onClick={()=>changeFilters({source:'all',status:'all'})}>清除筛选</button>}
    </div>}
    {isNotebook ? <>
        {captures.length>0&&<div className="library-notebook-tools">
            {selected.length>0&&<>
            <label>精选标题 <input value={title} maxLength={500} onChange={event => setTitle(event.target.value)}/></label>
            <button type="button" className="library-primary" disabled={!selected.length || !title.trim()} onClick={create}>保存所选记录为精选</button>
            </>}
            <button type="button" className="library-secondary" onClick={() => download('coconut-notes.md', core().libraryNotebookMarkdown(
                state.documents, [...new Set(captures.map(capture => capture.documentKey))],
            ))}>导出匹配篇目的全部笔记与摘录</button>
        </div>}
        <ol className="library-captures">{captures.slice(0,limit).map(capture => <li key={capture.key} data-shelf-key={capture.key}>
            <label><input type="checkbox" checked={selected.includes(capture.key)} onChange={event => {
                const checked = event.target.checked;
                setSelected(old => checked ? [...old,capture.key] : old.filter(key => key !== capture.key));
            }}/>{state.documents.find(doc => doc.key === capture.documentKey)?.title}</label>
            {capture.text && <p>{capture.text}</p>}
            {capture.note && <p>{capture.note}</p>}
            <button type="button" className="library-secondary" data-notebook-source={capture.key} onClick={() => onOpenSource(capture)}>打开来源</button>
        </li>)}</ol>
    </> : !pending&&shelf.groups.map(group=><section className="shelf-group" key={group.key}>
        {group.label&&<h2><span translate="no">{group.label}</span><small>{group.count}</small></h2>}
        <ul className={needle ? 'library-results' : 'library-documents'}>{group.documents.map(doc => <li key={doc.key} data-shelf-key={doc.key}>
        {needle ? <LibrarySearchResult doc={doc} query={query} scope={scope} saved={searchJob.savedHits.get(doc)}
            onOpen={target => openResult(doc,target)}/>
            : <DocumentCard document={doc} onOpen={store.select} onReadSummary={managing?undefined:onReadSummary}/>}
        {managing && <div className="library-document-actions">
            <label><input type="checkbox" aria-label={'选择备份 ' + doc.title} checked={backupSelection.has(doc)} onChange={event => {
                backupSelection.toggle(doc,event.target.checked,state.documents);
                refreshSelection(value => value + 1);
            }}/>备份</label>
            <button type="button" className="library-secondary" onClick={() => setRemoving(doc.key)}>移除</button>
        </div>}
        {managing && removing === doc.key && <div className="library-remove">
            <p>原音视频文件将保留。</p>
            <button type="button" className="library-secondary" disabled={state.dirty || !!state.save.unsaved} onClick={() => {
                setRemoving(null);
                void store.removeDocument(doc.key);
            }}>确认移除</button>
            <button type="button" className="library-secondary" onClick={() => setRemoving(null)}>取消</button>
        </div>}
    </li>)}</ul></section>)}
    {pending && <p className="library-empty" role="status">正在搜索…</p>}
    {!pending && !resultCount && <p className="library-empty">
        {needle||(!isNotebook&&filtered) ? '没有匹配的内容。' : isNotebook ? '暂无笔记与摘录。' :
            <button type="button" className="library-primary" onClick={()=>store.navigate('discover')}>添加第一篇内容</button>}
    </p>}
    {!pending&&resultCount > limit && <button type="button" className="library-secondary" onClick={() => setLimit(old => old + 100)}>显示更多</button>}
    </div>
    </div>
 </section>;
}
export function Collection({store,document:doc}:{store:AppStore;document:Document}){const items=(doc.items||[]) as any[];const safeTitle=(doc.title||'collection').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g,'_')||'collection';const save=(next:any[])=>void store.commitDocument({...doc,items:next},{key:doc.key,revision:store.getRevision(doc.key)});return <section><h1>{doc.title}</h1><button onClick={()=>download(safeTitle+'.md',core().readingCollectionMarkdown(doc,store.getSnapshot().documents))}>导出精选 Markdown</button><button onClick={()=>download(safeTitle+'.json',JSON.stringify(doc))}>导出精选 JSON</button><ol>{items.map((item,index)=><li key={item.id}><h2>{item.snapshot.title}</h2><p>{item.snapshot.text}</p><p>{item.snapshot.note}</p><small>{item.created_at} · {core().readingCollectionItemState(item,store.getSnapshot().documents).status==='missing'?'来源标识已不在书架':'历史快照'}</small><button disabled={!index} onClick={()=>{const next=[...items];[next[index-1],next[index]]=[next[index],next[index-1]];save(next);}}>上移</button><button disabled={index===items.length-1} onClick={()=>{const next=[...items];[next[index+1],next[index]]=[next[index],next[index+1]];save(next);}}>下移</button><button onClick={()=>save(items.filter(value=>value!==item))}>移除精选条目</button></li>)}</ol></section>;}
