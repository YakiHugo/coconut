import {memo,useMemo} from 'react';
import type { Document } from './contracts';
import { time } from '../reader-workspace/domain';
import {summaryLead} from '../reader-workspace/summary';
import {librarySource} from './library-index';

type Summary = {answer:string;citations:string[]};
type PreviewCore = {
    latestSummary:(doc:Document)=>Summary|null;
    summaryFreshness:(summary:Summary,doc:Document)=>string;
    documentDuration:(doc:Document)=>number;
};

function preview(doc:Document) {
    const core=(window as unknown as {Coconut:PreviewCore}).Coconut;
    if(doc.project_kind==='reading_collection'){
        const items=Array.isArray(doc.items)?doc.items:[];
        return {size:`${items.length} 条`,text:String(items[0]?.snapshot?.note||items[0]?.snapshot?.text||'')};
    }
    const duration=core.documentDuration(doc);
    const size=duration>0?time(duration):'';
    if(!doc.segments.length)return {size,text:'',status:doc.transcript_status==='processing'?'转写中':'待转写'};
    const answer=core.latestSummary(doc);
    const current=answer&&core.summaryFreshness(answer,doc)==='current';
    const lead=current?summaryLead(answer.answer,answer.citations):'';
    const context=doc.transcription_context as {description?:string;chapters?:{title:string}[]}|undefined;
    const chapters=Array.isArray(doc.reading_chapters)&&doc.reading_chapters.length?doc.reading_chapters:context?.chapters;
    const topics=Array.isArray(chapters)?chapters.slice(0,4).flatMap(item=>typeof item?.title==='string'?[item.title]:[]).join(' · '):'';
    const description=typeof context?.description==='string'?context.description.trim():'';
    // Keep an excerpt visibly separate from generated text. Don't scan a long
    // transcript just to fill two lines in the shelf.
    const text=lead||topics||description||
        doc.segments.slice(0,8).map(cue=>cue.text.slice(0,240).trim()).join(' ');
    return {size,text:text.slice(0,240),summary:!!answer,status:answer?(current?'AI 摘要':'旧摘要'):undefined};
}

function Cover({source}:{source:string}) {
    const video=['youtube','bilibili','x'].includes(source);
    const page=source==='text'||source==='collection';
    return <span className="document-card-cover" data-cover={source} aria-hidden="true">
        <svg viewBox="0 0 64 76" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 0v76" opacity=".25" strokeWidth="1"/>
            {video?<path d="M28 25v26l20-13z" fill="currentColor"/>:
                page?<path d="M24 27h23M24 34h23M24 41h23M24 48h13"/>:
                <path d="M20 36v4m6-10v16m6-25v34m6-29v24m6-18v12m6-8v4"/>}
        </svg>
    </span>;
}

export const DocumentCard=memo(function DocumentCard({document:doc,onOpen,onReadSummary}:{
    document:Document;onOpen:(key:string)=>void;onReadSummary?:(doc:Document)=>void;
}){
    const source=librarySource(doc);
    const {text,size,status,summary}=useMemo(()=>preview(doc),[doc]);
    const shortcut=summary&&onReadSummary;
    return <>
        <button type="button" className="document-card" onClick={()=>onOpen(doc.key)}>
            <Cover source={source.value}/>
            <span className="document-card-details">
                <strong translate="no">{doc.title}</strong>
                {text&&<span translate="no" className="document-card-excerpt">{text}</span>}
                <small>{source.label}{size&&<span>{size}</span>}{status&&!shortcut&&<span>{status}</span>}</small>
            </span>
        </button>
        {shortcut&&<button className="document-summary-link" type="button" aria-label={`查看${status} · ${doc.title}`} onClick={()=>onReadSummary(doc)}>
            {status}<svg width="13" height="13" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5" fill="none" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg>
        </button>}
    </>;
});
