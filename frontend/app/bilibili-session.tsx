import React,{useEffect,useState} from 'react';
import {ChoicePicker} from '../reader-workspace/controls';

type SessionStatus={supported:boolean;connected:boolean;profile:string|null;profiles:{id:string;label:string}[]};
export function BilibiliSession({disabled=false}:{disabled?:boolean}){
 const [status,setStatus]=useState<SessionStatus|null>(null),[profile,setProfile]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 useEffect(()=>{
  const controller=new AbortController();
  void fetch('/api/captions/session',{signal:controller.signal}).then(async response=>{
   if(!response.ok)return;let value:any=null;try{value=await response.json();}catch{return;}
   if(value?.supported===true&&Array.isArray(value.profiles)){
    setStatus(value);setProfile(value.profile||value.profiles[0]?.id||'');
   }
  }).catch(()=>{});
  return()=>controller.abort();
 },[]);
 if(!status?.supported)return null;
 async function change(action:'connect'|'disconnect'){
  setBusy(true);setMessage('');
  try{
   const response=await fetch('/api/captions/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(action==='connect'?{action,browser:'edge',profile}:{action})});
   let value:any=null;try{value=await response.json();}catch{}
   if(!response.ok)throw new Error(typeof value?.error==='string'?value.error:value===null&&response.status?`浏览器连接未完成（HTTP ${response.status}）。`:'浏览器连接未完成。');
   if(!value||typeof value!=='object')throw new Error('浏览器连接响应格式无效。');
   setStatus(value);setMessage(action==='connect'?'已连接。现在可以重试读取 B 站链接。':'已断开 Edge，后续读取将使用匿名入口。');
  }catch(error){setMessage(error instanceof Error?error.message:'浏览器连接未完成。');}finally{setBusy(false);}
 }
 return <section className="bilibili-session" aria-label="B 站账号"><h3>B 站账号 · {status.connected?'已连接 Edge':'未连接'}</h3>
  <p>使用 Edge 中的 B 站登录态，仅用于本机字幕请求。macOS 可能请求钥匙串授权。</p>
  {!status.connected&&<><ChoicePicker label="Edge 配置" value={profile} disabled={busy||disabled||!status.profiles.length} options={status.profiles.map(item=>({value:item.id,label:item.label}))} onChange={setProfile}/>
   {!status.profiles.length&&<p>未找到 Edge 配置。请先打开 Edge 并登录 B 站，再刷新此页。</p>}
   <button disabled={busy||disabled||!profile} onClick={()=>void change('connect')}>{busy?'正在连接 Edge…':'连接 Edge 中的 B 站账号'}</button></>}
  {status.connected&&<><p>正在使用：{status.profiles.find(item=>item.id===status.profile)?.label||status.profile}</p><button disabled={busy||disabled} onClick={()=>void change('disconnect')}>断开 Edge</button></>}
  <p role="status">{message}</p>
 </section>;
}
