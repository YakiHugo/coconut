import test from 'node:test';
import assert from 'node:assert/strict';
import {mountedSourceApp,wait} from './helpers/mounted-source-app.mjs';

test('the add surface contains only ingestion; preferences and recovery have one settings home',async()=>{
 const x=await mountedSourceApp({service:{ingest:async()=>{throw Error('No request expected');}}});
 try{
  const settings=x.w.document.querySelector('.app-settings'),panel=settings.querySelector('.settings-panel'),trigger=settings.querySelector('.app-settings-trigger'),main=x.w.document.querySelector('#main-content');
  assert.equal(settings.hasAttribute('data-open'),false);
  assert.equal(panel.hidden,true);
  assert.equal(settings.querySelector('details'),null);
  assert.equal(main.querySelector('.podcast-catalog,.reading-preferences,.recovery-entry,.storage-settings,.subtitle-recovery'),null);
  assert.ok(settings.querySelector('.reading-preferences'));
  assert.ok(settings.querySelector('.subtitle-recovery'));
  assert.ok(settings.querySelector('[data-native-command="backup-library"]'));
  trigger.click();await wait(()=>settings.hasAttribute('data-open')&&!panel.hidden&&main.inert);
  assert.equal(panel.getAttribute('role'),'dialog');
  const theme=[...settings.querySelectorAll('.rw-choice')].find(node=>node.querySelector('.rw-choice-label')?.textContent==='主题');
  theme.querySelector('[role=combobox]').click();await wait(()=>theme.querySelector('[role=option]'));
  [...theme.querySelectorAll('[role=option]')].find(node=>node.textContent.startsWith('深色')).click();await wait(()=>x.w.document.documentElement.dataset.readerTheme==='dark');
  settings.querySelector('[aria-label="关闭设置"]').click();await wait(()=>!settings.hasAttribute('data-open')&&panel.hidden&&!main.inert);
  trigger.click();await wait(()=>settings.hasAttribute('data-open')&&!panel.hidden);
  assert.match(theme.querySelector('[role=combobox]').textContent,/深色/);assert.equal(x.requests.length,0);
 }finally{await x.w.happyDOM.close();}
});

test('closing settings retains a subtitle draft, pauses its owner and can resume without importing',async()=>{
 const x=await mountedSourceApp({service:{ingest:async()=>{throw Error('No request expected');}}});
 try{
  const settings=x.w.document.querySelector('.app-settings'),panel=settings.querySelector('.settings-panel'),trigger=settings.querySelector('.app-settings-trigger'),subtitles=settings.querySelector('.subtitle-recovery');
  trigger.click();await wait(()=>settings.hasAttribute('data-open')&&!panel.hidden);
  const area=subtitles.querySelector('textarea'),text='1\n00:00:00,000 --> 00:00:02,000\nKeep this source draft.';
  Object.getOwnPropertyDescriptor(x.w.HTMLTextAreaElement.prototype,'value').set.call(area,text);area.dispatchEvent(new x.w.Event('input',{bubbles:true}));
  await wait(()=>area.value===text);
  settings.querySelector('[aria-label="关闭设置"]').click();await wait(()=>!settings.hasAttribute('data-open')&&panel.hidden);
  trigger.click();await wait(()=>settings.hasAttribute('data-open')&&!panel.hidden);
  assert.equal(area.value,text);
  await wait(()=>[...subtitles.querySelectorAll('button')].some(node=>node.textContent==='继续核对保留的草稿'));
  assert.equal(x.docs().length,0);assert.equal(x.requests.length,0);
 }finally{await x.w.happyDOM.close();}
});
