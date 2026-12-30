import test from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
const script=await readFile('reader/react-app.js','utf8'),page=await readFile('reader/index.html','utf8');
const sources=await Promise.all([...page.matchAll(/<script src="([^"]+)"/g)].map(m=>m[1].split('?')[0]).filter(name=>name!=='react-app.js').map(name=>readFile('reader/'+name,'utf8')));
const wait=async check=>{for(let i=0;i<250;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}assert.ok(check(),'UI did not settle');};
async function setup(){
 const w=new Window({url:'http://localhost/'});w.document.body.innerHTML='<div id="react-root"></div>';Object.defineProperty(w,'crypto',{value:webcrypto});w.structuredClone=structuredClone;
 const scrolled=[];w.HTMLElement.prototype.scrollIntoView=function(){scrolled.push(this);};
 const doc={key:'selection',title:'Authored source',language:'en',notes:{'cue-0':'Initial note'},segments:Array.from({length:65},(_,i)=>({id:'cue-'+i,start:i*2,end:i*2+2,text:'Original phrase '+i+'. More context.'}))};
 w.localStorage.setItem('coconut-reader-v1',JSON.stringify({documents:[doc],active:doc.key}));
 w.sessionStorage.setItem('coconut-reading-view-v1',JSON.stringify({version:1,views:[[doc.key,doc.segments[0].id,'transcript']]}));
 const calls=[];let held=false,observed,aborts=0;
 w.fetch=async(path,options={})=>{
  if(path==='api/health')return {ok:true,json:async()=>({})};
  if(path==='api/language-tools')return {ok:true,json:async()=>({ai:{codex:{ready:true,model_selection:{supported:true}}}})};
  if(path==='api/v1/executor')return {ok:true,json:async()=>({protocolVersion:1,enabled:false})};
  assert.equal(path,'api/ask');const body=JSON.parse(options.body);calls.push(body);
  if(held)return new Promise((resolve,reject)=>{observed=options.signal;observed.addEventListener('abort',()=>{aborts++;reject(new w.DOMException('Cancelled','AbortError'));},{once:true});});
  return {ok:true,json:async()=>({answer:'Authored response',citations:[body.segments[0].id]})};
 };
 for(const code of sources)w.eval(code);const adapter=w.CoconutLibraryStore.createLegacyAdapter({getStorage:()=>w.localStorage,validate:w.Coconut.validate});w.CoconutStorageProvider={initialize:async()=>({ok:true,adapter,loaded:adapter.load()})};w.eval(script);
 const button=text=>[...w.document.querySelectorAll('button')].find(b=>(b.getAttribute('aria-label')||b.textContent)===text);
 await wait(()=>button('继续阅读'));button('继续阅读').click();await wait(()=>w.document.querySelector('.rw-passage'));button('本篇工具').click();await wait(()=>w.document.querySelector('dialog[open]'));button('逐句原文').click();await wait(()=>w.document.querySelector('.rw-cue'));
 const selectText=async(id,from=0,to=15)=>{const el=w.document.querySelector(`[data-source-id="${id}"]`),range=w.document.createRange();range.setStart(el.firstChild,from);range.setEnd(el.firstChild,to);w.getSelection().removeAllRanges();w.getSelection().addRange(range);el.dispatchEvent(new w.MouseEvent('mouseup',{bubbles:true}));await wait(()=>button('理解选中文字'));};
 const consent=()=>[...w.document.querySelectorAll('.ai-workspace input[type=checkbox]')].find(el=>el.parentElement.textContent.startsWith('我确认'));
 return {w,doc,calls,scrolled,button,selectText,consent,hold:()=>held=true,get observed(){return observed;},get aborts(){return aborts;},saved:()=>JSON.parse(w.localStorage.getItem('coconut-reader-v1')).documents[0]};
}
test('empty summary opens a focused whole-document confirmation, discards old selection consent and returns without sending',async()=>{
 const h=await setup(),{w}=h;try{
  await h.selectText('cue-55');h.button('理解选中文字').click();
  await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));
  h.button('检查本地 AI 连接').click();await wait(()=>w.document.querySelector('[data-testid=ai-readiness]').textContent.includes('已检测到'));
  h.consent().click();await wait(()=>!h.button('执行本次任务').disabled);
  h.button('返回所选原文').click();await wait(()=>w.document.activeElement?.dataset.sourceId==='cue-55');
  w.document.querySelector('[data-mode=summary]').click();await wait(()=>h.button('生成整篇摘要'));
  const trigger=h.button('生成整篇摘要');trigger.click();
  await wait(()=>w.document.querySelector('.summary-confirmation')?.closest('dialog').open);
  const dialog=w.document.querySelector('.summary-confirmation').closest('dialog');
  assert.equal(dialog.contains(w.document.activeElement),true);
  assert.match(dialog.textContent,/整篇 65 段/);assert.match(dialog.textContent,/订阅额度/);
  assert.doesNotMatch(dialog.textContent,/Original phrase|精确选中|解释所选原文/);
  assert.equal(h.button('返回所选原文'),undefined);assert.equal(h.button('确认生成摘要').disabled,true);
  const consent=dialog.querySelector('input[type=checkbox]');assert.equal(consent.checked,false);
  consent.click();await wait(()=>!h.button('确认生成摘要').disabled);
  dialog.querySelectorAll('input[name^="summary-provider"]')[1].click();
  await wait(()=>h.button('确认生成摘要').disabled);assert.equal(consent.checked,false);
  dialog.dispatchEvent(new w.Event('cancel',{cancelable:true}));
  await wait(()=>!dialog.open&&w.document.activeElement===trigger);
  assert.equal(h.calls.length,0);
 }finally{await w.happyDOM.close();}
});
test('whole-document confirmation requires readiness and explicit consent, then opens the saved summary without another request',async()=>{
 const h=await setup(),{w}=h;try{
  w.document.querySelector('[data-mode=summary]').click();await wait(()=>h.button('生成整篇摘要'));
  const trigger=h.button('生成整篇摘要');trigger.click();
  await wait(()=>w.document.querySelector('.summary-confirmation'));
  const dialog=w.document.querySelector('.summary-confirmation'),consent=dialog.querySelector('input[type=checkbox]');
  assert.equal(consent.disabled,true);assert.equal(h.button('确认生成摘要').disabled,true);
  h.button('检查本地 AI 连接').click();await wait(()=>!consent.disabled);
  assert.equal(h.calls.length,0);assert.equal(h.button('确认生成摘要').disabled,true);
  consent.click();await wait(()=>!h.button('确认生成摘要').disabled);h.button('确认生成摘要').click();
  await wait(()=>w.document.querySelector('.rw-summary-body')&&!w.document.querySelector('.summary-confirmation')&&w.document.activeElement===trigger);
  assert.equal(h.calls.length,1);assert.equal(h.calls[0].segments.length,h.doc.segments.length);
  assert.equal(h.calls[0].exact_selection,undefined);assert.equal(h.calls[0].language,'zh');
  assert.equal(h.saved().ai_answers[0].purpose,'summary');
  h.button('查看 AI 计划与记录').click();await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));
  assert.equal(h.calls.length,1);assert.equal(h.consent().checked,false);
 }finally{await w.happyDOM.close();}
});
test('production selection actions reset stale task intent, focus the panel, preserve exact evidence and return to the continuous source',async()=>{
 const h=await setup(),{w}=h;try{
  await wait(()=>w.document.querySelector('[data-source-id="cue-55"]'));
  w.document.querySelector('.react-ai-trigger').click();await wait(()=>w.document.querySelector('.ai-workspace'));
  const taskChoice=()=>[...w.document.querySelectorAll('.ai-workspace .rw-choice')].find(node=>node.querySelector('.rw-choice-label')?.textContent==='任务');
  if(taskChoice()){taskChoice().querySelector('[role=combobox]').click();await wait(()=>taskChoice().querySelector('[role=option][data-value="summary"]'));taskChoice().querySelector('[role=option][data-value="summary"]').click();await wait(()=>taskChoice().querySelector('[role=combobox]').textContent.includes('整篇摘要'));}
  else{const task=w.document.querySelector('.ai-workspace select');task.value='summary';task.dispatchEvent(new w.Event('change',{bubbles:true}));await wait(()=>task.value==='summary');}
  w.document.querySelector('.react-ai-trigger').click();await wait(()=>!w.document.querySelector('.ai-workspace'));
  await h.selectText('cue-55');h.button('理解选中文字').click();await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));
  assert.equal(taskChoice()?taskChoice().querySelector('[role=combobox]').textContent.includes('围绕原文提问'):w.document.querySelector('.ai-workspace select').value==='question',true);assert.match(w.document.querySelector('.ai-workspace textarea').value,/解释所选原文/);assert.equal(h.calls.length,0);assert.equal(h.consent().checked,false);
  h.button('返回所选原文').click();await wait(()=>w.document.activeElement?.dataset.sourceId==='cue-55');assert.equal(w.document.querySelector('.react-ai-panel').hasAttribute('data-open'),false);assert.ok(w.document.querySelector('[data-source-id="cue-64"]'));
  h.button('翻译选中文字').click();await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));assert.match(w.document.querySelector('.ai-workspace textarea').value,/只将所选原文翻译/);assert.equal(h.calls.length,0);assert.match(w.document.querySelector('.ai-workspace').textContent,/完整片段作为上下文/);
  h.button('检查本地 AI 连接').click();await wait(()=>w.document.querySelector('[data-testid=ai-readiness]').textContent.includes('已检测到'));
  h.consent().click();await wait(()=>!h.button('执行本次任务').disabled);h.button('执行本次任务').click();await wait(()=>h.saved().ai_answers?.length===1);
  assert.equal(h.calls.length,1);assert.deepEqual(h.calls[0].segments.map(c=>c.id),['cue-55']);assert.match(h.calls[0].question,/只将所选原文翻译/);assert.equal(h.saved().ai_answers[0].input_snapshot.scope.exact_selection.text,'Original phrase');assert.deepEqual(h.saved().segments[55].translations,{});
  h.button('返回所选原文').click();await wait(()=>w.document.activeElement?.dataset.sourceId==='cue-55');assert.ok(h.button('理解选中文字'));assert.equal(w.document.querySelector('.rw-selection>p'),null);
  h.button('理解选中文字').click();await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));assert.match(w.document.querySelector('.ai-workspace textarea').value,/解释所选原文/);assert.equal(h.consent().checked,false);assert.equal(h.calls.length,1);
 }finally{await w.happyDOM.close();}
});
for(const cancel of ['stop','close','return'])test('production '+cancel+' cancels the current frontend fetch, without saving or resending',async()=>{
 const h=await setup(),{w}=h;try{
  await h.selectText('cue-0');h.button('翻译选中文字').click();await wait(()=>w.document.querySelector('.react-ai-panel').hasAttribute('data-open'));h.button('检查本地 AI 连接').click();await wait(()=>w.document.querySelector('[data-testid=ai-readiness]').textContent.includes('已检测到'));
  h.hold();h.consent().click();await wait(()=>!h.button('执行本次任务').disabled);h.button('执行本次任务').click();await wait(()=>h.observed);
  if(cancel==='stop')h.button('停止当前请求').click();else if(cancel==='close')w.document.querySelector('.react-ai-trigger').click();else h.button('停止并返回所选原文').click();
  await wait(()=>h.aborts===1);assert.equal(h.observed.aborted,true);await wait(()=>!h.button('停止当前请求'));assert.equal(h.saved().ai_answers,undefined);assert.equal(h.calls.length,1);
  if(cancel==='return')await wait(()=>w.document.activeElement?.dataset.sourceId==='cue-0');
  if(cancel!=='stop'){w.document.querySelector('.react-ai-trigger').click();await wait(()=>h.consent());}
  assert.equal(h.consent().checked,false);
 }finally{await w.happyDOM.close();}
});
test('leaving the reading session retires old selection intent and its return affordance',async()=>{
 const h=await setup(),{w}=h;try{
  await h.selectText('cue-0');h.button('理解选中文字').click();await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));
  h.button('返回所选原文').click();await wait(()=>w.document.activeElement?.dataset.sourceId==='cue-0');
  [...w.document.querySelectorAll('.app-sidebar nav button')].find(b=>b.textContent.startsWith('我的内容')).click();await wait(()=>w.document.querySelector('.library-page'));
  h.button('继续阅读').click();await wait(()=>w.document.querySelector('.reader-workspace'));await new Promise(r=>setTimeout(r,20));
  assert.equal(w.document.querySelector('.react-ai-panel').hasAttribute('data-open'),false);assert.equal(h.button('返回所选原文'),undefined);assert.equal(h.calls.length,0);
  await h.selectText('cue-0');h.button('翻译选中文字').click();await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));assert.match(w.document.querySelector('.ai-workspace textarea').value,/只将所选原文翻译/);
 }finally{await w.happyDOM.close();}
});
test('passage return target is explicitly focusable in real browsers and retains passage mode',async()=>{
 const h=await setup(),{w}=h;try{
  w.document.querySelector('[role=tab][data-mode=passages]').click();await wait(()=>w.document.querySelector('.rw-passage'));
  await h.selectText('cue-0');h.button('理解选中文字').click();await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));h.button('返回所选原文').click();await wait(()=>w.document.activeElement?.className==='rw-original');
  assert.equal(w.document.activeElement.getAttribute('tabindex'),'0');assert.equal(w.document.querySelector('[role=tab][aria-selected=true]').dataset.mode,'passages');assert.equal(w.document.activeElement.contains(w.document.querySelector('[data-source-id="cue-0"]')),true);
 }finally{await w.happyDOM.close();}
});
function key(w,target,name,options={}){target.focus();const event=new w.KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true,...options});target.dispatchEvent(event);return event;}
for(const modeName of ['transcript','passages'])test('selection keyboard entry is local, reversible and dismissible in '+modeName,async()=>{
 const h=await setup(),{w}=h;try{
  if(modeName==='passages'){w.document.querySelector('[role=tab][data-mode=passages]').click();await wait(()=>w.document.querySelector('.rw-passage'));}
  await h.selectText('cue-0');const source=w.document.querySelector('[data-source-id="cue-0"]').closest('.rw-original');
  assert.equal(key(w,source,'Tab').defaultPrevented,true);assert.equal(w.document.activeElement,h.button('复制原话'));
  assert.equal(key(w,h.button('复制原话'),'Tab').defaultPrevented,false,'Normal toolbar Tab remains native');
  assert.equal(key(w,h.button('复制原话'),'Tab',{shiftKey:true}).defaultPrevented,true);assert.equal(w.document.activeElement,source);
  assert.equal(key(w,source,'Tab',{shiftKey:true}).defaultPrevented,false,'Reverse Tab can leave the source');
  key(w,source,'Tab');assert.equal(key(w,h.button('理解选中文字'),'Escape').defaultPrevented,true);await wait(()=>!w.document.querySelector('.rw-selection'));assert.equal(w.document.activeElement,source);assert.equal(w.getSelection().rangeCount,0);
  source.dispatchEvent(new w.KeyboardEvent('keyup',{key:'Escape',bubbles:true}));assert.equal(key(w,source,'Tab').defaultPrevented,false,'Escape keyup cannot recapture the dismissed range');
  await h.selectText('cue-0');h.button('理解选中文字').click();await wait(()=>w.document.activeElement===w.document.querySelector('.ai-workspace h2'));h.button('返回所选原文').click();await wait(()=>w.document.activeElement===source);source.dispatchEvent(new w.KeyboardEvent('keyup',{key:'Enter',bubbles:true}));await new Promise(resolve=>setTimeout(resolve,20));assert.ok(w.document.querySelector('.rw-selection'),'Keyboard activation release after AI return keeps the selection');
  assert.equal(key(w,source,'Tab').defaultPrevented,true,'Restored selection keeps the local keyboard entry');assert.equal(w.document.activeElement,h.button('复制原话'));
  key(w,h.button('复制原话'),'Tab',{shiftKey:true});source.dispatchEvent(new w.KeyboardEvent('keyup',{key:'Tab',shiftKey:true,bubbles:true}));source.dispatchEvent(new w.KeyboardEvent('keyup',{key:'Shift',bubbles:true}));await new Promise(resolve=>setTimeout(resolve,20));assert.ok(w.document.querySelector('.rw-selection'),'Navigation keyup does not recapture a collapsed native range after AI return');
  const close=[...w.document.querySelectorAll('.rw-selection button')].find(b=>b.getAttribute('aria-label')==='关闭选文操作');close.click();await wait(()=>!w.document.querySelector('.rw-selection'));assert.equal(w.document.activeElement,source);assert.equal(key(w,source,'Tab').defaultPrevented,false);assert.equal(h.calls.length,0);
 }finally{await w.happyDOM.close();}
});
test('selection keyboard does not intercept editing controls, other sources, modifiers, IME or cleared selections',async()=>{
 const h=await setup(),{w}=h;try{
  await h.selectText('cue-0');const source=w.document.querySelector('[data-source-id="cue-0"]'),other=w.document.querySelector('[data-source-id="cue-3"]');
  for(const target of [other,w.document.querySelector('input[type=search]')]){assert.equal(key(w,target,'Tab').defaultPrevented,false);assert.equal(key(w,target,'Escape').defaultPrevented,false);}
  for(const options of [{isComposing:true},{keyCode:229},{ctrlKey:true},{metaKey:true},{altKey:true}]){assert.equal(key(w,source,'Tab',options).defaultPrevented,false);assert.equal(key(w,source,'Escape',options).defaultPrevented,false);}
  w.getSelection().removeAllRanges();source.dispatchEvent(new w.MouseEvent('mouseup',{bubbles:true}));await wait(()=>!w.document.querySelector('.rw-selection'));assert.equal(key(w,source,'Tab').defaultPrevented,false);
  await h.selectText('cue-0');[...w.document.querySelectorAll('.app-sidebar nav button')].find(b=>b.textContent.startsWith('我的内容')).click();await wait(()=>w.document.querySelector('.library-page'));h.button('继续阅读').click();await wait(()=>w.document.querySelector('.rw-passage'));assert.equal(key(w,w.document.querySelector('[data-source-id="cue-0"]'),'Tab').defaultPrevented,false,'A new reading session never inherits the old entry');
 }finally{await w.happyDOM.close();}
});
