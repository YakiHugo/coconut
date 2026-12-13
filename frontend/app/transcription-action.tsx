import {useEffect, useRef, useState} from 'react';
import {ReaderDialog} from '../reader-workspace/controls';
import {ReadingReviewChoice, useReadingReviewChoice} from './reading-review-choice';

type Check = {state:'checking'|'ready'} | {state:'failed'; reason:string};

/** Checking service availability does not grant permission to send a file or start a job. */
export function TranscriptionAction({title, file, busy, check, onConfirm}: {
    title: string;
    file?: File;
    busy: boolean;
    check: () => Promise<string | null>;
    onConfirm: (reviewProvider?:string) => void;
}) {
    const [status,setStatus]=useState<Check|null>(null);
    const request=useRef(0);
    const review=useReadingReviewChoice(status?.state==='ready');
    const close=()=>{request.current++;setStatus(null);};
    useEffect(()=>{
        window.addEventListener('coconut-client-changed',close);
        return ()=>{request.current++;window.removeEventListener('coconut-client-changed',close);};
    },[]);
    useEffect(()=>{close();},[file]);
    const open=async()=>{
        const id=++request.current;
        setStatus({state:'checking'});
        try{
            const reason=await check();
            if(request.current===id)setStatus(reason?{state:'failed',reason}:{state:'ready'});
        }catch(error){
            if(request.current===id)setStatus({state:'failed',reason:error instanceof Error?error.message:'无法连接本机识别服务。'});
        }
    };
    return <>
        <button className="transcribe-action" type="button" aria-haspopup="dialog" disabled={busy}
            onClick={event=>{event.currentTarget.focus({preventScroll:true});void open();}}>生成文字稿</button>
        {status&&<ReaderDialog open iconClose title="本机转录" onClose={close}>
            <div className="transcription-confirmation">
                <strong>{title}</strong>
                {status.state==='checking'&&<p role="status">正在检查本机识别服务…</p>}
                {status.state==='failed'&&<>
                    <p role="alert">{status.reason}</p>
                    <button type="button" className="transcribe-action" onClick={()=>void open()}>重新检查</button>
                </>}
                {status.state==='ready'&&<>
                    <p>{file?'将此文件发送到本机识别服务。':'使用本机已配置的模型转录已保存的原声。'}关闭页面后任务仍会继续。</p>
                    <ReadingReviewChoice value={review} when="转录后" disabled={busy}/>
                    <button className="transcribe-action" type="button" disabled={busy} onClick={()=>{
                        close();
                        onConfirm(review.checked?review.provider:undefined);
                    }}>{file?'发送并转录':'开始转录'}</button>
                </>}
            </div>
        </ReaderDialog>}
    </>;
}
