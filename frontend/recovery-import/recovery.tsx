import {ChoicePicker} from '../reader-workspace/controls';
import React, { useEffect, useRef, useMemo, useSyncExternalStore } from 'react';
import {useOwnedPicker} from '../native-shell/owned-picker-hook';
import {ReadingReviewChoice,useReadingReviewChoice} from '../app/reading-review-choice';
import {queueReadingReview} from '../app/reading-review-state';
import { attachTranscript } from '../app/attach-transcript';
import type { Document } from '../app/contracts';
import type { AppStore } from '../app/store';
import { createRecoveryController, type Domain, type AttachScope, type RecoveryController } from './controller';
// Session lifetime only. Closing this panel or navigating never erases a paste draft.
const sessions = new WeakMap<AppStore, Map<string, RecoveryController>>();
export function SubtitleRecovery({store,targetKey,label,panel,active=true}: {
  store: AppStore; targetKey?: string; label?: string; panel?: 'file'|'paste'; active?: boolean;
}) {
  const attach=Boolean(panel&&targetKey);
  const controller = useMemo(() => {
    let group = sessions.get(store);
    if (!group) { group = new Map(); sessions.set(store, group); }
    const sessionKey = panel ? JSON.stringify([panel,targetKey]) : targetKey || 'standalone';
    let existing = group.get(sessionKey);
    if (!existing) {
      const runtime = window as unknown as { Coconut: Domain & { validate(value: unknown): Record<string, unknown>; attachProjectTranscript(project: unknown, source: unknown): Record<string, unknown> }; CoconutCanonicalLibrary: { project(raw: unknown, normalized: unknown): Document } };
      const sourceIdentity = () => [store.getMedia(targetKey!), store.getRemoteMedia(targetKey!), store.getFile(targetKey!)];
      const current = (scope: AttachScope) => !!scope.sourceIdentity?.every((value, index) => value === sourceIdentity()[index]) && store.getSnapshot().activeKey === scope.key && store.getDocument(scope.key) === scope.identity && store.getRevision(scope.key) === scope.revision && store.getDocument(scope.key)?.project_kind === 'audio_only';
      existing = createRecoveryController(store, runtime.Coconut, targetKey ? {
        capture() { const doc = store.getDocument(targetKey); return doc?.project_kind === 'audio_only' && store.getSnapshot().activeKey === targetKey ? { key: targetKey, revision: store.getRevision(targetKey), title: doc.title, identity: doc, sourceIdentity: sourceIdentity() } : null; },
        current,
        async commit(source, scope) {
          if (!current(scope) || store.getSnapshot().dirty) return false;
          const next = attachTranscript(scope.identity as Document, source, runtime.Coconut, runtime.CoconutCanonicalLibrary.project);
          if (!current(scope)) return false;
          const receipt = store.commitDocument(next, {key: scope.key, revision: scope.revision});
          // A confirmed import is complete input. Start writing without the typing delay.
          if (store.getDocument(scope.key) !== scope.identity) void store.flush();
          return receipt;
        },
      } : undefined, 'subtitle-recovery:' + sessionKey);
      group.set(sessionKey, existing);
    }
    return existing;
  }, [store, targetKey, panel]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const reviewChoice=useReadingReviewChoice(!state.paused&&state.rows.some(row=>!!row.parsed&&row.reviewed));
  const offerReview=(value:unknown)=>{
    const document=typeof value==='string'?store.getDocument(value):value as Document|null;
    if(document?.segments?.length)void queueReadingReview(store,document,reviewChoice.provider);
  };
  const input = useRef<HTMLInputElement>(null);
  // A project import always binds the one selected transcript to a fresh target.
  // Reopening a draft must not reuse the earlier project's review confirmation.
  useEffect(()=>{
    if(attach)controller.chooseMode('attach');
    else if(panel&&controller.getSnapshot().paused)controller.resume();
  },[controller,attach,panel]);
  const picker=useOwnedPicker({scope:'subtitle:'+ (targetKey||'standalone'),setActivity:store.setActivity,reason:'正在选择字幕文件'});
  const wasActive=useRef(active);
  useEffect(()=>{
    if(wasActive.current&&!active){picker.controller.retire();controller.pause();}
    wasActive.current=active;
  },[active,picker.controller,controller]);
  useEffect(()=>{
    const retire=()=>controller.pause();
    window.addEventListener('pagehide',retire);
    return ()=>{
      window.removeEventListener('pagehide',retire);
      picker.controller.retire();
      // An accepted attach optimistically replaces the audio-only page while its
      // save receipt is pending. Allow the confirmed receipt to clear the draft.
      if(attach&&controller.getSnapshot().applying&&store.getDocument(targetKey!)?.project_kind!=='audio_only'){
        const unsubscribe=controller.subscribe(()=>{
          if(controller.getSnapshot().applying)return;
          unsubscribe();controller.pause();
        });
      }else retire();
    };
  },[controller,attach,store,targetKey,picker.controller]);
  const chooseFiles=()=>{
    if(state.busy||state.applying)return;
    const captured=store.getSnapshot(),scope=controller.getSnapshot(),doc=targetKey?store.getDocument(targetKey):null;
    picker.controller.begin(input.current,()=>{
      const value=store.getSnapshot(),current=controller.getSnapshot();
      return value.workspace===captured.workspace&&value.activeKey===captured.activeKey&&
        (!targetKey||store.getDocument(targetKey)===doc)&&current.mode===scope.mode&&current.target===scope.target;
    });
  };
  const count=state.rows.filter(row=>row.parsed&&row.reviewed).length;
  const content=<>
    {attach&&<p className="import-target">附加到：{state.target?.title||store.getDocument(targetKey!)?.title}</p>}
    {panel?<p className="import-hint">{panel==='file'?'支持 SRT 或 VTT，每份最大 15 MiB。':'需包含每条字幕的起止时间。'}刷新或关闭页面会丢失草稿。</p>:<>
      <p>字幕在本机读取。启用精校时会发送文字稿与节目资料。</p>
      <p>关闭或刷新页面会丢失未导入的草稿。</p>
    </>}
    {state.paused&&<button type="button" onClick={()=>attach?controller.chooseMode('attach'):controller.resume()}>继续核对保留的草稿</button>}
    {targetKey&&!panel&&<section aria-label="选择字幕恢复目标">
      <button disabled={state.applying} aria-pressed={state.mode==='new'} onClick={()=>controller.chooseMode('new')}>新增独立内容</button>
      <button disabled={state.applying} aria-pressed={state.mode==='attach'} onClick={()=>controller.chooseMode('attach')}>补充到当前原声项目（重新核对）</button>
      {state.mode==='attach'&&<p>{state.target?'附加到：'+state.target.title:'附加目标尚未确认，请重新选择。'}</p>}
    </section>}
    <fieldset disabled={state.applying}><legend className={panel?'visually-hidden':''}>字幕预览与核对</legend>
      {panel!=='file'&&<>
        {!attach&&<label>字幕标题<input value={state.title} maxLength={200} onChange={event=>controller.edit({title:event.target.value})}/></label>}
        <ChoicePicker label="字幕格式" value={state.format} disabled={state.applying}
          options={[{value:'auto',label:'自动识别'},{value:'srt',label:'SRT'},{value:'vtt',label:'VTT'}]}
          onChange={format=>controller.edit({format})}/>
        <label>粘贴带完整起止时间的字幕<textarea value={state.text} rows={5} onChange={event=>controller.edit({text:event.target.value})}/></label>
        <button type="button" className={state.rows.length?'':'import-primary'} disabled={!!panel&&!state.text.trim()} onClick={()=>controller.previewPaste()}>预览粘贴字幕</button>
      </>}
      {panel!=='paste'&&<>
        {(!attach||!state.rows.length)&&<button type="button" className={state.rows.length?'':'import-primary'} data-native-command={panel?undefined:'import-transcript'} disabled={state.busy} onClick={chooseFiles}>
          {attach?'选择字幕文件':'选择字幕文件（可多选）'}
        </button>}
        <input key={picker.inputKey} ref={input} hidden type="file" accept=".srt,.vtt" multiple={!attach} onChange={event=>{
          const element=event.currentTarget,files=Array.from(element.files||[]);
          void picker.controller.accept(element,async({current})=>{if(current())await controller.chooseFiles(files);});
        }}/>
      </>}
      {state.rows.length>0&&<ol>{state.rows.map(row=><li key={row.id}>
        <h3>{row.name}</h3>
        {row.bytes&&<ChoicePicker label="原始文件编码" value={row.encoding} disabled={state.applying}
          options={controller.encodings().filter(option=>option.available).map(option=>({value:option.id,label:option.label}))}
          onChange={encoding=>controller.encoding(row.id,encoding)}/>}
        {row.error&&row.error!=='等待读取'&&<p role="alert">{row.error}</p>}
        {row.parsed&&<>
          <p>{(row.parsed.document as {segments:unknown[]}).segments.length} 条字幕。{row.parsed.diagnostics.length>0&&`部分字幕未导入：${row.parsed.diagnostics.length} 项诊断。请先检查原文。`}</p>
          {row.parsed.diagnostics.length>0&&<pre tabIndex={0} aria-label="字幕解析诊断">{JSON.stringify(row.parsed.diagnostics,null,2)}</pre>}
          <pre tabIndex={0} aria-label="原始字幕全文" className="subtitle-preview">{row.text}</pre>
          <label><input type="checkbox" checked={row.reviewed} onChange={event=>controller.review(row.id,event.target.checked)}/>我已核对文字、编码和诊断，确认加入</label>
        </>}
        <button type="button" className="import-secondary" onClick={()=>controller.remove(row.id)}>移除此预览</button>
      </li>)}</ol>}
    </fieldset>
    <ReadingReviewChoice value={reviewChoice} when="导入后" disabled={state.applying}/>
    <p role="status">{state.busy?'正在读取字幕…':state.message}</p>
    {attach&&state.message&&!state.applying&&!state.paused&&<button type="button" onClick={()=>controller.chooseMode('attach')}>重新核对目标项目</button>}
    <div className="import-actions">
      {(!panel||state.rows.length>0)&&<button type="button" className="import-primary"
        disabled={state.applying||state.busy||state.paused||!count||attach&&(!state.target||count!==1)}
        onClick={()=>void controller.apply(reviewChoice.checked?offerReview:undefined)}>
        {state.mode==='attach'?'将已核对字幕附加到目标项目':'加入已核对的字幕'}
      </button>}
      {(!panel||state.busy)&&<button type="button" onClick={()=>controller.pause()}>取消读取 / 保留草稿</button>}
    </div>
  </>;
  if(panel)return <section className="subtitle-recovery" aria-label="字幕预览与核对">{content}</section>;
  return <section className="subtitle-recovery" aria-label={label||'导入本地字幕'}>
    <h3>{label||'导入本地字幕'}</h3>
    {content}
  </section>;
}
