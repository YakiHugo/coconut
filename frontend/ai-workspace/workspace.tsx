import React, {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {ChoicePicker,ReaderDialog} from '../reader-workspace/controls';
import {SummaryText} from '../reader-workspace/summary';
import {consentText,modelPlaceholder,type AiSnapshot,type AiCommands} from './contracts';
const languages = {zh:'中文', en:'英语', ja:'日语', ko:'韩语', fr:'法语', de:'德语', es:'西班牙语'};
const languageChoices = Object.entries(languages).map(([value,label])=>({value,label}));
const pages = [['workspace','本次任务'],['history','阅读记录'],['tasks','后台任务'],['review','译文核对']] as const;
type Page = typeof pages[number][0];
export function AiWorkspace({snapshot:s, commands:c, focusRequest,hasSummaryProgress}:{snapshot:AiSnapshot;commands:AiCommands;focusRequest?:'workspace'|'tasks'|null;hasSummaryProgress?:boolean}) {
 const [page,setPage]=useState<Page>(()=>focusRequest||(!s.selection?.segments.length&&s.answers.length?'history':'workspace'));
 const needsSource=s.purpose!=='summary'&&!s.selection?.segments.length;
 useLayoutEffect(()=>{if(focusRequest)setPage(focusRequest);},[focusRequest]);
 const [taskPage,setTaskPage]=useState(0),[answerPage,setAnswerPage]=useState(()=>Math.max(0,Math.floor((s.answers.length-1)/10))),[reviewPage,setReviewPage]=useState(0),[reviewMode,setReviewMode]=useState('attention'),[contextPage,setContextPage]=useState(0),[glossaryPage,setGlossaryPage]=useState(0);useEffect(()=>{setReviewPage(0);},[s.documentKey,s.target]);useEffect(()=>{setTaskPage(0);},[s.documentKey]);
 const previousHistory=useRef({key:s.documentKey,count:s.answers.length});useEffect(()=>{const previous=previousHistory.current,last=Math.max(0,Math.floor((s.answers.length-1)/10));if(previous.key!==s.documentKey||s.answers.length>previous.count)setAnswerPage(last);else setAnswerPage(page=>Math.min(page,last));previousHistory.current={key:s.documentKey,count:s.answers.length};},[s.documentKey,s.answers.length]);
 useEffect(()=>{setContextPage(0);setGlossaryPage(0);},[s.review?.id,s.review?.target]);
 const activeTaskPage=Math.min(taskPage,Math.max(0,Math.ceil(s.tasks.length/20)-1));
 const reviewRows=page==='review'?s.reviewQueue.filter(row=>reviewMode==='all'||row.status!=='current'):[];
 const answerOffset=page==='history'?answerPage*10:Math.max(0,s.answers.length-1);
 const answers=s.answers.slice(answerOffset,answerOffset+10),queue=reviewRows.slice(reviewPage*30,reviewPage*30+30);
 return <section className="ai-workspace" aria-label="AI 阅读与译文核对">
  <h2 className="visually-hidden" tabIndex={-1}>AI 阅读</h2>
  <nav aria-label="AI 工作区">{pages.map(([key,label])=>
    <button key={key} type="button" aria-current={key===page?'page':undefined}
      disabled={s.busy&&key!==page} onClick={()=>setPage(key)}>{label}
      {key==='tasks'&&s.tasks.length>0&&<small>{s.tasks.length}</small>}
      {key==='history'&&<small>{s.answers.length}</small>}
    </button>)}</nav>
  {page==='workspace'&&<>
  <fieldset disabled={s.busy} aria-label="本次任务">
   <ChoicePicker label="任务" value={s.purpose} disabled={s.busy} options={[{value:'question',label:'围绕原文提问'},{value:'summary',label:'整篇摘要'},{value:'translation',label:'上下文翻译'}]} onChange={value=>c.configure({purpose:value as AiSnapshot['purpose']})}/>
   {!needsSource&&<>
   {!(s.purpose==='translation'&&s.translationEngine==='offline')&&<>
    <ChoicePicker label="提供商" value={s.provider} disabled={s.busy} options={s.providers} onChange={value=>c.configure({provider:value as AiSnapshot['provider']})}/>
    <label>模型<input value={s.model} readOnly={s.provider==='ollama'} placeholder={modelPlaceholder(s.provider)} onChange={e=>c.configure({model:e.target.value})}/></label>
   </>}
   {s.purpose!=='summary'&&<ChoicePicker label="目标语言" value={s.target} disabled={s.busy} options={languageChoices} onChange={value=>c.configure({target:value})}/>}
   {s.purpose==='translation'&&<><ChoicePicker label="翻译方式" value={s.translationEngine} disabled={s.busy} options={[{value:'subscription',label:'AI 上下文翻译'},{value:'offline',label:'本机离线粗稿',disabled:!s.offlineAvailable}]} onChange={value=>c.configure({translationEngine:value as 'subscription'|'offline'})}/>{s.translationEngine==='offline'&&<label><input type="checkbox" checked={s.allowDownload} onChange={e=>c.configure({allowDownload:e.target.checked})}/>允许本次下载所需离线模型</label>}<ChoicePicker label="原文语言" value={s.source} disabled={s.busy} options={languageChoices} onChange={value=>c.configure({source:value})}/></>}
   {s.purpose==='question'&&<label className="ai-question">问题<textarea value={s.question} onChange={e=>c.configure({question:e.target.value})}/></label>}
   {s.purpose==='summary'&&<ChoicePicker label="执行方式" value={s.execution} disabled={s.busy} options={[{value:'foreground',label:'保持此页打开，逐批保存'},{value:'background',label:'本机后台执行，关闭页面后继续'}]} onChange={value=>c.configure({execution:value as AiSnapshot['execution']})}/>}
   </>}
  </fieldset>
  {s.purpose!=='summary'&&s.selection?.exactText!==undefined&&<div><h3>精确选中的原文</h3><p style={{whiteSpace:'pre-wrap'}}>{s.selection.exactText}</p><p>{s.purpose==='question'?'发送时包含所在的完整片段作为上下文。':s.purpose==='translation'?'翻译范围为所选文字所在的完整片段。':''}</p></div>}
  {!needsSource&&s.purpose==='translation'&&<section className="ai-glossary" aria-label="本篇术语表"><h4>本篇术语表</h4><label>每行：原词 = 译法<textarea value={s.glossary} onChange={e=>c.editGlossary(e.target.value)}/></label><button disabled={!s.glossaryDirty||s.busy} onClick={()=>void c.saveGlossary()}>保存术语</button></section>}
  </>}
  {(page==='workspace'&&!needsSource||page==='tasks')&&<div className="ai-connect">
    <button type="button" disabled={s.busy} onClick={()=>void c.connect()}>检查本地 AI 连接</button>
    <p role="status" data-testid="ai-readiness" data-state={s.readiness.status}>{s.connected?s.readiness.reason:''}</p>
  </div>}
  {page==='workspace'&&<>
  <p data-testid="ai-scope">{s.scopeNotice}</p>
  {!needsSource&&<>
  <div className="ai-confirm">
  <label><input type="checkbox" checked={s.consent} disabled={s.busy||!s.documentKey||(!s.selection&&s.purpose!=='summary')} onChange={e=>c.consent(e.target.checked)}/>{consentText(s)}</label>
  <button className="ai-submit" disabled={s.unsavedContent||!s.consent||s.busy||!s.connected||!s.readiness.ready||(!s.selection&&s.purpose!=='summary')} onClick={()=>void c.submit()}>{s.resumeKey?'确认续跑原任务':'执行本次任务'}</button>
  {s.busy&&<button onClick={c.stop}>{s.purpose==='summary'&&s.execution==='background'?'停止本次提交后续步骤':'停止当前请求'}</button>}
  </div>
  {hasSummaryProgress&&s.purpose==='summary'&&s.execution==='foreground'&&<button disabled={s.busy} onClick={()=>void c.resetSummary()}>清除分批进度，重新核对全文</button>}
  </>}
  </>}
  <p role="status">{s.message}</p>{s.unsavedContent&&<div><button disabled={s.busy} onClick={()=>void c.retrySave()}>重试保存当前文稿</button><button onClick={c.exportCurrentDocument}>下载当前文稿 JSON 备份</button></div>}
  {s.recoveries.length>0&&<section aria-label="未保存结果恢复"><h3>保留的未保存结果</h3>{s.recoveries.map(r=><div key={r.id}><p>{r.title}：{r.canRetry?'可重试保存到当前原文':'当前来源已变化，只能导出原结果，不会覆盖新来源'}</p><button onClick={()=>c.exportRecovery(r.id)}>下载这份未保存结果</button><button onClick={()=>{if(window.confirm('放弃这份尚未保存的结果？请先确认已下载需要的备份。'))c.discardRecovery(r.id);}}>放弃这份未保存结果</button></div>)}</section>}
  {s.localErrorAvailable&&<div><button aria-expanded={s.localError!==null} onClick={()=>c.showLocalError(s.localError===null)}>查看本次本机错误详情</button>{s.localError!==null&&<p style={{whiteSpace:'pre-wrap'}}>{s.localError}</p>}</div>}
  {/* Keep the batch owner mounted when changing tabs, including during an archive. */}
  <section className="ai-background-tasks" aria-label="后台任务" hidden={page!=='tasks'}><h3 tabIndex={-1}>后台任务</h3><TaskTools snapshot={s} commands={c}/><button onClick={()=>void c.refreshTasks()}>查询原任务</button><button onClick={()=>void c.loadArchivedTasks()}>查看归档任务</button>{s.tasks.slice(activeTaskPage*20,activeTaskPage*20+20).map(t=><article key={t.key}>
   <p>{t.title} · {t.status} · {c.providerLabel(t.provider)} · {t.model||'CLI 默认模型'}</p><small>任务 {t.taskId||'等待确认'} · 执行 {t.attemptId||'等待确认'}</small>
   {t.unknown&&<p>提交结果待确认。</p>}
   {t.canResume&&<button onClick={()=>{c.reviewResume(t.key);setPage('workspace');}}>核对剩余范围并续跑</button>}
   {t.retryUnavailableReason&&<p>无法重试：{t.retryUnavailableReason}</p>}
   {t.canRetry&&<div><p>重试将按原文与模型发送 {t.requestCount} 次请求{t.provider==='ollama'?'':'，可能再次计费'}。</p><button onClick={()=>void c.retrySubmission(t.key)}>按原键重试这次提交</button></div>}{t.canCancel&&<button onClick={()=>void c.cancelTask(t.key)}>取消并放弃接收</button>}
   {t.canAccept&&<button onClick={()=>void c.acceptTask(t.key)}>接收此摘要一次</button>}{t.accepted&&<span>已接收</span>}{t.canArchive&&<button onClick={()=>void c.archiveTask(t.key)}>归档此任务</button>}{t.archived&&<button onClick={()=>void c.archiveTask(t.key,true)}>恢复归档任务</button>}{t.status==='succeeded'&&<button onClick={()=>void c.exportTask(t.key)}>下载独立摘要结果</button>}
  </article>)}{s.tasks.length>20&&<><button disabled={activeTaskPage===0} onClick={()=>setTaskPage(activeTaskPage-1)}>上一页任务</button><span>{s.tasks.length} 条任务</span><button disabled={(activeTaskPage+1)*20>=s.tasks.length} onClick={()=>setTaskPage(activeTaskPage+1)}>下一页任务</button></>}</section>
  {(page==='history'||(page==='workspace'&&answers[0]?.purpose!=='summary'&&answers.length>0))&&<section className="ai-history" aria-label="AI 阅读记录">
    {page==='history'&&<>{s.answers.length?<button onClick={c.exportHistory}>导出全部 AI 阅读记录</button>:<p>暂无记录</p>}</>}
    {answers.map((a,i)=>{
        const metadata=c.answerMetadata(answerOffset+i);
        return <article key={answerOffset+i}>
            <h4>{a.purpose==='summary'?'整篇摘要':a.question||'原文回答'}</h4>
            {a.purpose==='summary'?<SummaryText text={a.answer}/>:<p className="ai-answer">{a.answer}</p>}
            <small>{c.providerLabel(a.provider)}{a.provider!=='external_agent'&&` · ${a.requested_model||'默认模型'}`}</small>
            {metadata.freshness!=='current'&&<p>{metadata.freshness==='stale'?'原文已变化，请重新核对':'缺少原文依据'}</p>}
            <RetainedSource answer={a}/>
            <div>{metadata.citations.map(({id,available})=>available&&metadata.freshness==='current'?
                <button key={id} disabled={s.busy} onClick={()=>c.navigate(id)}>原文 {id}</button>:null)}</div>
        </article>;
    })}
    {page==='history'&&s.answers.length>10&&<><button disabled={answerPage===0} onClick={()=>setAnswerPage(p=>p-1)}>上一页记录</button><span>{s.answers.length} 条记录</span><button disabled={(answerPage+1)*10>=s.answers.length} onClick={()=>setAnswerPage(p=>p+1)}>下一页记录</button></>}
  </section>}
  {page==='review'&&<section className="ai-review" aria-label="译文核对">
    <ChoicePicker label="目标语言" value={s.target} disabled={s.busy} options={languageChoices} onChange={target=>c.configure({target})}/>
    <ChoicePicker label="核对范围" value={reviewMode} options={[{value:'attention',label:'待核对与缺失译文'},{value:'all',label:'全部译文'}]} onChange={value=>{setReviewMode(value);setReviewPage(0);}}/>
    {!reviewRows.length&&<p>暂无待核对的译文。</p>}
    {queue.map(row=><article key={row.id}><p>{row.text}</p><small>{row.reason}</small><button onClick={()=>c.openReview(row.id)}>核对或自己写译文</button></article>)}
    {reviewRows.length>30&&<><button disabled={reviewPage===0} onClick={()=>setReviewPage(p=>p-1)}>上一页译文</button><span>{reviewRows.length} 条</span><button disabled={(reviewPage+1)*30>=reviewRows.length} onClick={()=>setReviewPage(p=>p+1)}>下一页译文</button></>}
  </section>}
  {s.review&&<ReaderDialog open title={`核对译文 · ${s.review.target}`} onClose={()=>c.closeReview()} iconClose>
   <h4>原文</h4><p>{s.review.source}</p>
   {s.review.context.length>0&&<><h4>上下文</h4>{s.review.context.slice(contextPage*30,contextPage*30+30).map((text,i)=><p key={i}><SourceText text={text}/></p>)}</>}
   {s.review.context.length>30&&<><button disabled={contextPage===0} onClick={()=>setContextPage(p=>p-1)}>上一页上下文</button><span>{s.review.context.length} 条上下文</span><button disabled={(contextPage+1)*30>=s.review.context.length} onClick={()=>setContextPage(p=>p+1)}>下一页上下文</button></>}
   {s.review.glossary.length>0&&<><h4>匹配术语</h4>{s.review.glossary.slice(glossaryPage*30,glossaryPage*30+30).map((term,i)=><p key={i}>{term}</p>)}</>}
   {s.review.glossary.length>30&&<><button disabled={glossaryPage===0} onClick={()=>setGlossaryPage(p=>p-1)}>上一页术语</button><button disabled={(glossaryPage+1)*30>=s.review.glossary.length} onClick={()=>setGlossaryPage(p=>p+1)}>下一页术语</button></>}
   {s.review.original&&<section className="ai-review-history" aria-label="初始译文与上一版"><h4>初始译文与上一版</h4><p>{s.review.original}</p><p>{s.review.previous}</p></section>}
   <label>人工译文<textarea value={s.review.text} onChange={e=>c.editReview(e.target.value)}/></label><button disabled={s.review.busy} onClick={()=>void c.saveReview()}>{s.review.text===s.review.baseline?'保留译文，确认已核对当前原文':'保存人工译文'}</button><button onClick={()=>c.closeReview()}>关闭，保留草稿</button><button onClick={()=>c.closeReview(true)}>放弃本次草稿</button>
   <p role="status">{s.review.status}</p>
   {s.message&&<p role="status">{s.message}</p>}
  </ReaderDialog>}
 </section>;
}

function RetainedSource({answer}:{answer:AiSnapshot['answers'][number]}){
 const [open,setOpen]=useState(false),[page,setPage]=useState(0);const cues=answer.input_snapshot?.segments,scope=answer.input_snapshot?.scope as {source_title?:string;source_url?:string;cues?:Array<{id:string;start:number;end:number;speaker:string|null}>;exact_selection?:{text:string}}|undefined;
 const external=answer.provider==='external_agent';
 return <div><button aria-haspopup="dialog" onClick={()=>setOpen(true)}>{external?'查看提交时的原文':'查看当时发送的原文依据'}</button>
    {open&&<ReaderDialog open title={external?'提交时的原文':'发送时的原文依据'} onClose={()=>setOpen(false)} iconClose>
        {cues?<div>
            {scope&&<div><p>{scope.source_title}</p><p>{scope.source_url}</p>{scope.exact_selection&&<p>当时精确选中的文字：<SourceText text={scope.exact_selection.text}/></p>}</div>}
            {cues.slice(page*20,page*20+20).map(cue=>{
                const meta=scope?.cues?.find(meta=>meta.id===cue.id);
                return <p key={cue.id}>{cue.id} · {meta&&<span>{meta.start}–{meta.end} 秒 · {meta.speaker||''} · </span>}<SourceText text={cue.text}/></p>;
            })}
            {cues.length>20&&<><button disabled={page===0} onClick={()=>setPage(p=>p-1)}>上一页依据</button><button disabled={(page+1)*20>=cues.length} onClick={()=>setPage(p=>p+1)}>下一页依据</button></>}
        </div>:<p>未保留原文依据。</p>}
    </ReaderDialog>}
 </div>;
}

function SourceText({text}:{text:string}){const [offset,setOffset]=useState(0);return <span>{text.slice(offset,offset+4000)}{text.length>4000&&<span><button disabled={offset===0} onClick={()=>setOffset(n=>Math.max(0,n-4000))}>上一段文字</button><span>{offset+1}–{Math.min(text.length,offset+4000)} / {text.length} 字符</span><button disabled={offset+4000>=text.length} onClick={()=>setOffset(n=>n+4000)}>下一段文字</button></span>}</span>;}

function TaskTools({snapshot:s,commands:c}:{snapshot:AiSnapshot;commands:AiCommands}){
 const [lookup,setLookup]=useState(''),[selected,setSelected]=useState<string[]>([]),[review,setReview]=useState<AiSnapshot['tasks']|null>(null),[running,setRunning]=useState(false),[results,setResults]=useState<Record<string,string>>({});const stopped=useRef(false);
 useEffect(()=>()=>{stopped.current=true;},[]);
 async function archive(){if(!review||running)return;stopped.current=false;setRunning(true);const outcome:Record<string,string>={};for(const task of review){if(stopped.current){outcome[task.key]='未处理';continue;}outcome[task.key]=(await c.archiveTask(task.key,false,{taskId:task.taskId,attemptId:task.attemptId,inputDigest:task.inputDigest,binding:task.binding,generation:task.generation}))?'已确认归档':'未确认，请重新查询原任务';setResults({...outcome});}setResults({...outcome});setRunning(false);setSelected([]);}
 return <section className="ai-task-tools" aria-label="查找与批量归档"><h4>查找与批量归档</h4><label>任务标识<input value={lookup} onChange={e=>setLookup(e.target.value)}/></label><button onClick={()=>void c.lookupTask(lookup)}>查询指定任务</button>
 {!review&&<div>{s.tasks.filter(t=>t.canArchive).slice(0,128).map(t=><label key={t.key}><input type="checkbox" checked={selected.includes(t.key)} onChange={e=>setSelected(old=>e.target.checked?[...old,t.key]:old.filter(key=>key!==t.key))}/>{t.title} · {t.taskId}</label>)}<button disabled={!selected.length} onClick={()=>{setReview(s.tasks.filter(t=>t.canArchive&&selected.includes(t.key)).map(t=>({...t})));setResults({});}}>核对所选归档范围</button></div>}
 {review&&<div><p>归档后可恢复，原文与摘要保留。</p>{review.map(t=><p key={t.key}>{t.title} · {t.taskId} · {t.attemptId} · {results[t.key]||'待确认'}</p>)}<button disabled={running||Object.keys(results).length>0} onClick={()=>void archive()}>确认归档这 {review.length} 条</button>{running?<button onClick={()=>{stopped.current=true;}}>停止剩余归档</button>:<button onClick={()=>setReview(null)}>关闭归档核对</button>}</div>}</section>;
}
