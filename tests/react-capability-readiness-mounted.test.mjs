import test from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startDevelopmentBridge} from '../server/dev.mjs';
import {createProviders} from '../server/providers.mjs';
const script=await readFile('reader/react-app.js','utf8'),page=await readFile('reader/index.html','utf8');
const sources=await Promise.all([...page.matchAll(/<script src="([^"]+)"/g)].map(match=>match[1].split('?')[0]).filter(name=>name!=='react-app.js').map(name=>readFile('reader/'+name,'utf8')));
const wait=async check=>{for(let i=0;i<150;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}assert.ok(check(),'UI did not settle');};
async function setup(options={}, {localImport=false}={}){
 const dir=await mkdtemp(join(tmpdir(),'coconut-readiness-'));
 const {server,origin}=await startDevelopmentBridge({port:0,taskDirectory:join(dir,'tasks'),libraryDirectory:join(dir,'library'),captionPython:'',providers:createProviders({find:async()=>null}),...options});
 const w=new Window({url:origin+'/'}),calls=[];w.document.body.innerHTML='<div id="react-root"></div>';Object.defineProperty(w,'crypto',{value:webcrypto});w.structuredClone=value=>w.eval('JSON.parse')(JSON.stringify(value));w.TextEncoder=TextEncoder;w.File=File;
 Object.defineProperty(w.navigator,'locks',{value:{request:async(name,run)=>run()}});
 // These fixtures are JSON-only. Recreate clones and JSON responses in the renderer
 // realm, so the canonical adapter's strict plain-object validation remains real.
 // Happy DOM's AbortSignal is not a native Node fetch signal. Network responses otherwise use the real bridge.
 w.fetch=async(path,init)=>{calls.push({path,method:init?.method||'GET'});if(init?.method&&init.method!=='GET')assert.ok(localImport&&(new URL(path,origin).pathname.startsWith('/api/v1/library/')||String(path).startsWith('api/v1/source-media?')),'only explicit local import persistence may write; readiness must never run inference');const response=await fetch(new URL(path,origin+'/'),{...init,headers:{...init?.headers,Origin:origin},signal:undefined});return {ok:response.ok,status:response.status,headers:response.headers,json:async()=>w.eval('JSON.parse')(await response.text())};};
 w.localStorage.setItem('coconut-reader-v1',JSON.stringify({documents:[{key:'source',title:'Saved source',language:'en',segments:[{id:'a',start:0,end:2,text:'Original source'}],notes:{}}],active:'source'}));
 for(const source of sources)w.eval(source);const adapter=w.CoconutLibraryStore.createLegacyAdapter({getStorage:()=>w.localStorage,validate:w.Coconut.validate});if(!localImport)w.CoconutStorageProvider={initialize:async()=>({ok:true,adapter,loaded:adapter.load()})};w.eval(script);
 await wait(()=>w.document.querySelector('.app-brand'));
 const button=text=>[...w.document.querySelectorAll('button')].find(node=>(node.getAttribute('aria-label')||node.textContent)===text);
 const choose=async(label,value)=>{const choice=[...w.document.querySelectorAll('.ai-workspace .rw-choice')].find(node=>node.querySelector('.rw-choice-label')?.textContent===label);if(choice){choice.querySelector('[role=combobox]').click();await wait(()=>choice.querySelector(`[role=option][data-value="${value}"]`));choice.querySelector(`[role=option][data-value="${value}"]`).click();await new Promise(r=>setTimeout(r,0));return;}const select=[...w.document.querySelectorAll('.ai-workspace select')].find(node=>node.parentElement.textContent.startsWith(label));select.value=value;select.dispatchEvent(new w.Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,0));};
 const open=async()=>{button('继续阅读').click();await wait(()=>w.document.querySelector('.react-ai-trigger'));w.document.querySelector('.react-ai-trigger').click();await wait(()=>button('使用内置 AI'));button('使用内置 AI').click();await wait(()=>button('检查本地 AI 连接'));button('检查本地 AI 连接').click();await wait(()=>w.document.querySelector('[data-testid=ai-readiness]')?.textContent);};
 const consent=()=>[...w.document.querySelectorAll('.ai-workspace input[type=checkbox]')].find(node=>node.parentElement.textContent.startsWith('我确认'));
 return {w,calls,button,choose,open,consent,origin,close:async()=>{await w.happyDOM.close();await server.shutdown();await rm(dir,{recursive:true,force:true});}};
}
test('actual default Node API missing CLI reason reaches mounted React and disables foreground and background submission',async()=>{
 const h=await setup();try{
  const language=await fetch(h.origin+'/api/language-tools').then(r=>r.json());assert.equal(language.ai.codex.ready,false);
  await h.open();const status=()=>h.w.document.querySelector('[data-testid=ai-readiness]').textContent;assert.equal(status(),language.ai.codex.reason);
  await h.choose('任务','summary');h.consent().click();await wait(()=>h.consent().checked);assert.equal(h.button('执行本次任务').disabled,true);
  await h.choose('执行方式','background');h.consent().click();assert.equal(h.button('执行本次任务').disabled,true);assert.equal(status(),language.ai.codex.reason);
  await h.choose('提供商','claude');assert.equal(status(),language.ai.claude.reason);assert.equal(h.consent().checked,false);
  await h.choose('任务','translation');
  const engine=[...h.w.document.querySelectorAll('.ai-workspace .rw-choice')].find(node=>node.querySelector('.rw-choice-label')?.textContent==='翻译方式');
  if(engine){engine.querySelector('[role=combobox]').click();await wait(()=>engine.querySelector('[role=option][data-value="offline"]'));assert.equal(engine.querySelector('[role=option][data-value="offline"]').getAttribute('aria-disabled'),'true');}
  else assert.equal(h.w.document.querySelector('option[value=offline]').disabled,true);
  assert.ok(h.calls.every(call=>call.method==='GET'));assert.equal(h.w.localStorage.getItem('coconut-background-summary-v1'),null);
 }finally{await h.close();}
});
test('ready provider enables only supported mode and model without claiming quota was checked',async()=>{
 const h=await setup({taskDirectory:null,providers:{status:async name=>({ready:name==='codex',reason:'Claude CLI needs subscription login',model_selection:{supported:false}})}});try{
  await h.open();assert.match(h.w.document.querySelector('[data-testid=ai-readiness]').textContent,/未验证指定模型、可用额度或账单/);
  await h.choose('任务','summary');h.consent().click();await wait(()=>!h.button('执行本次任务').disabled);
  await h.choose('执行方式','background');assert.equal(h.button('执行本次任务').disabled,true);assert.match(h.w.document.querySelector('[data-testid=ai-readiness]').textContent,/保持此页打开/);
  await h.choose('执行方式','foreground');await h.choose('提供商','claude');assert.equal(h.button('执行本次任务').disabled,true);assert.match(h.w.document.querySelector('[data-testid=ai-readiness]').textContent,/subscription login/);
 }finally{await h.close();}
});
test('local import does not claim ASR is unconfigured when actual Node API reports a configured executor',async()=>{
 const h=await setup({ingestionExecutor:{status:async()=>({available:true,model_download:false,message:'本地识别服务已就绪。'})}},{localImport:true});try{
  h.w.URL.createObjectURL=()=> 'blob:local-fixture';h.w.URL.revokeObjectURL=()=>{};h.w.HTMLInputElement.prototype.click=function(){};
  h.button('打开音频或视频文件').click();const input=h.w.document.querySelector('input[accept="audio/*,video/*"]');Object.defineProperty(input,'files',{value:[new h.w.File(['RIFF local fixture'],'fixture.wav',{type:'audio/wav'})]});input.dispatchEvent(new h.w.Event('change',{bubbles:true}));
  await wait(()=>h.button('生成文字稿'));
  assert.ok(h.w.document.querySelector('.rw-transcript-actions .transcribe-action'));
  assert.equal(h.button('检查本地识别服务'),undefined);
  assert.equal(h.button('发送并转录'),undefined);
  h.button('生成文字稿').click();
  await wait(()=>h.button('发送并转录'));
  const confirmation=h.w.document.querySelector('dialog[open] .transcription-confirmation');
  assert.match(confirmation.textContent,/将此文件发送到本机识别服务/);
  assert.ok(!h.w.document.body.textContent.includes('尚未配置语音识别'));
  assert.ok(h.calls.some(call=>call.method==='GET'&&String(call.path).endsWith('ingestions/capabilities')));
  confirmation.closest('dialog').querySelector('.rw-dialog-heading button').click();
  await wait(()=>!h.button('发送并转录'));
  const writes=h.calls.filter(call=>call.method!=='GET');assert.equal(writes.filter(call=>String(call.path).startsWith('api/v1/source-media?')).length,1);assert.ok(writes.every(call=>new URL(call.path,h.origin).pathname.startsWith('/api/v1/library/')||String(call.path).startsWith('api/v1/source-media?')));
 }finally{await h.close();}
});
