import {useId,useState} from 'react';
import {ReaderDialog} from '../reader-workspace/controls';
import type {AiCommands, AiSnapshot} from './contracts';

export function SummaryConfirmation({snapshot:s, commands, onClose, onShowTasks}:{
    snapshot: AiSnapshot;
    commands: AiCommands;
    onClose: () => void;
    onShowTasks: () => void;
}) {
    const id=useId(),[submitted,setSubmitted]=useState(false);
    const background=s.execution==='background';
    const ready=s.connected&&s.readiness.ready&&!s.unsavedContent&&!s.busy&&s.purpose==='summary';
    const configure=(patch:Parameters<AiCommands['configure']>[0])=>{
        setSubmitted(false);
        commands.configure(patch);
    };
    return <ReaderDialog open title="整篇摘要" onClose={onClose}>
        <div className="summary-confirmation">
            <div className="summary-settings">
                <fieldset disabled={s.busy}>
                    <legend>提供商</legend>
                    <label><input type="radio" name={`summary-provider-${id}`} checked={s.provider==='codex'} onChange={()=>configure({provider:'codex'})}/>Codex CLI</label>
                    <label><input type="radio" name={`summary-provider-${id}`} checked={s.provider==='claude'} onChange={()=>configure({provider:'claude'})}/>Claude CLI</label>
                </fieldset>
                <label className="summary-model">模型
                    <input type="text" value={s.model} disabled={s.busy} placeholder="留空使用 CLI 默认模型" onChange={event=>configure({model:event.target.value})}/>
                </label>
                <fieldset disabled={s.busy}>
                    <legend>执行方式</legend>
                    <label><input type="radio" name={`summary-execution-${id}`} checked={!background} onChange={()=>configure({execution:'foreground'})}/>保持此页打开，逐批保存</label>
                    <label><input type="radio" name={`summary-execution-${id}`} checked={background} onChange={()=>configure({execution:'background'})}/>本机后台执行，关闭页面后继续</label>
                </fieldset>
            </div>
            <div className="summary-readiness">
                <button type="button" disabled={s.busy} onClick={()=>{setSubmitted(false);void commands.connect();}}>检查本地 AI 连接</button>
                <p role="status">{!s.connected&&s.message?s.message:s.readiness.reason}</p>
            </div>
            <div className="summary-scope">{s.scopeNotice.split('\n').map((line,index)=>
                <p key={index}>{line}</p>)}</div>
            <label className="summary-consent">
                <input type="checkbox" checked={s.consent} disabled={!ready} onChange={event=>commands.consent(event.target.checked)}/>
                我确认上述范围、提供商与模型，同意发送原文并使用订阅额度{background?'，离开页面后继续执行':''}。
            </label>
            {s.busy?<p role="status">{background?'正在提交后台任务…':'正在生成摘要…'}</p>
                :s.connected&&(submitted||s.unsavedContent)&&s.message&&<p role="status">{s.message}</p>}
            <div className="summary-actions">
                {s.unsavedContent&&<>
                    <button type="button" onClick={()=>void commands.retrySave()}>重试保存当前文稿</button>
                    <button type="button" onClick={commands.exportCurrentDocument}>下载当前文稿 JSON 备份</button>
                </>}
                {background&&!s.busy&&<button type="button" onClick={onShowTasks}>查看后台任务</button>}
                {s.busy?<button type="button" onClick={commands.stop}>{background?'停止后续提交':'停止生成'}</button>
                    :<button type="button" className="summary-generate" disabled={!ready||!s.consent} onClick={()=>{setSubmitted(true);void commands.submit();}}>
                        {background?'确认在后台生成':'确认生成摘要'}
                    </button>}
            </div>
        </div>
    </ReaderDialog>;
}
