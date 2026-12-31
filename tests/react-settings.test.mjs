import test from 'node:test';
import assert from 'node:assert/strict';
import {mountedSourceApp,wait} from './helpers/mounted-source-app.mjs';

test('closing settings retains a subtitle draft, pauses its owner and can resume without importing',async()=>{
 const x=await mountedSourceApp({service:{ingest:async()=>{throw Error('No request expected');}}});
 try{
  const settings=x.w.document.querySelector('.app-settings'),panel=settings.querySelector('.settings-panel'),trigger=settings.querySelector('.app-settings-trigger'),subtitles=settings.querySelector('.subtitle-recovery');
  const main=x.w.document.querySelector('#main-content');
  trigger.click();await wait(()=>!panel.hidden && main.inert);
  assert.equal(panel.getAttribute('role'),'dialog');
  const area=subtitles.querySelector('textarea'),text='1\n00:00:00,000 --> 00:00:02,000\nKeep this source draft.';
  Object.getOwnPropertyDescriptor(x.w.HTMLTextAreaElement.prototype,'value').set.call(area,text);area.dispatchEvent(new x.w.Event('input',{bubbles:true}));
  await wait(()=>area.value===text);
  settings.querySelector('[aria-label="关闭设置"]').click();await wait(()=>panel.hidden && !main.inert);
  trigger.click();await wait(()=>!panel.hidden);
  assert.equal(area.value,text);
  await wait(()=>[...subtitles.querySelectorAll('button')].some(node=>node.textContent==='继续核对保留的草稿'));
  assert.equal(x.docs().length,0);assert.equal(x.requests.length,0);
 }finally{await x.w.happyDOM.close();}
});
