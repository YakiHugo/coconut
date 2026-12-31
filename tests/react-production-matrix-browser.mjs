import {backupLibrary,openSettings,closeSettings} from './helpers/settings-browser.mjs';
/**
 * Authored browser matrix against the actual bundled React entry.
 * Real browser + Node child process + SQLite for authority/persistence.
 * Provider, source acquisition, and native bridge are explicitly fakes.
 * No upstream platform, proxy, ASR, downloaded model, or macOS proof is claimed.
 * Saved record fixtures and readback use the real API; edits use React UI.
 */
import assert from 'node:assert/strict';
import {openOriginal} from './helpers/open-original.mjs';
import {fork} from 'node:child_process';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium,expect} from '@playwright/test';
import {encodingFixtures,bytesFor} from './helpers/subtitle-encoding-fixtures.mjs';
import {notebookSources} from './helpers/notebook-source-fixtures.mjs';

const output=process.env.COCONUT_REACT_ARTIFACTS||'/tmp/coconut-react-authored';
const root=await mkdtemp(path.join(tmpdir(),'coconut-react-matrix-'));
const checks=[],contexts=new Set(),services=new Set(),errors=[],blocked=[],forbidden=[],sourceMediaWrites=[];
let browser,stage='startup',serial=0;
const documentA={schema_version:1,key:'matrix-a',title:'Authored source A',language:'en',notes:{cue:'Original note'},project_note:'Seeded durable project note',timestamp_bookmarks:[{id:'seed-bookmark',time:1.25,note:'Seeded durable bookmark'}],opaque:{keep:'source extension'},segments:[{id:'cue',start:0,end:2,text:'Read the authored source carefully.',speaker:'Authored speaker',opaque:{keep:true}}]};
const documentB={...documentA,key:'matrix-b',title:'Authored source B',notes:{},segments:[{id:'cue',start:0,end:2,text:'A different authored source.'}]};
const original=JSON.stringify({documents:[documentA,documentB],active:documentA.key});
const pass=(name,details={})=>{checks.push({name,...details});console.log('PASS '+name);};
function startService(name,port=0){
 const directory=path.join(root,name),child=fork(new URL('./fixtures/react-matrix-server.mjs',import.meta.url),[String(port),directory],{execArgv:[],stdio:['ignore','pipe','pipe','ipc']});
 const asks=[],acks=new Map();let diagnostic='',exited=false;
 child.stdout.resume();child.stderr.on('data',bytes=>{diagnostic=(diagnostic+bytes).slice(-12000);});
 return new Promise((resolve,reject)=>{
  const timeout=setTimeout(()=>{child.kill();reject(Error('Fixture startup deadline: '+diagnostic));},15000);
  child.once('error',reject);child.once('exit',code=>{exited=true;clearTimeout(timeout);reject(Error('Fixture exit '+code+': '+diagnostic));});
  child.on('message',message=>{
   if(message.type==='ask')asks.push(message.data);
   if(message.type==='ack'){acks.get(message.id)?.();acks.delete(message.id);}
   if(message.type==='ready'){
    clearTimeout(timeout);
    const service={origin:'http://127.0.0.1:'+message.port,port:message.port,asks,name,
     command(type,value){return new Promise((resolve,reject)=>{const id=++serial,timer=setTimeout(()=>{acks.delete(id);reject(Error('Fixture command deadline'));},10000);acks.set(id,()=>{clearTimeout(timer);resolve();});child.send({type,value,id});});},
     close(){services.delete(service);if(exited)return Promise.resolve();return new Promise(resolve=>{const timer=setTimeout(()=>child.kill(),5000);child.once('exit',()=>{clearTimeout(timer);resolve();});child.send({type:'close'});});}};
    services.add(service);resolve(service);
   }
  });
 });
}
async function contextFor(service,{seed=original,legacySeed=null,unavailable=false,width=1360,bridge=false,preferences={},remembered=[],allowSourceMediaSave=false}={}){
 const seeded=seed?JSON.parse(seed):null;if(seeded)await seedLibrary(service,seeded.documents);
 // Last-read selection is a client preference, never a canonical-library field.
 if(seeded?.active)preferences={'coconut-reader-last-active-v1':seeded.active,'coconut-reading-view-defaults-v1':JSON.stringify({version:1,views:seeded.documents.filter(doc=>doc.segments?.length).map(doc=>[doc.key,doc.segments[0].id,'transcript'])}),...preferences};
 const context=await browser.newContext({viewport:{width,height:960},acceptDownloads:true,serviceWorkers:'block'});contexts.add(context);
 await context.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin===service.origin){if(unavailable&&url.pathname.startsWith('/api/v1/library'))return route.abort('failed');if(route.request().method()==='POST'&&!['/api/ask','/api/v1/library/batch'].includes(url.pathname)){if(allowSourceMediaSave&&url.pathname==='/api/v1/source-media'){allowSourceMediaSave=false;const bytes=route.request().postDataBuffer();sourceMediaWrites.push({key:url.searchParams.get('key'),name:url.searchParams.get('name'),type:route.request().headers()['content-type'],size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});return route.continue();}forbidden.push(url.pathname);return route.abort('blockedbyclient');}return route.continue();}if(['blob:','data:'].includes(url.protocol))return route.continue();
  blocked.push(url.origin+url.pathname);return route.abort('blockedbyclient');
 });
 if(legacySeed)await context.addInitScript(raw=>{if(!localStorage.getItem('matrix-seeded')){localStorage.setItem('coconut-reader-v1',raw);localStorage.setItem('matrix-seeded','yes');}},legacySeed);
 await context.addInitScript(({preferences,remembered})=>{if(!localStorage.getItem('matrix-preferences-seeded')){for(const [key,value]of Object.entries(preferences))localStorage.setItem(key,value);localStorage.setItem('matrix-preferences-seeded','yes');}if(remembered.length&&!sessionStorage.getItem('matrix-native-seeded')){sessionStorage.setItem('authored-remembered',JSON.stringify(remembered));sessionStorage.setItem('matrix-native-seeded','yes');}},{preferences,remembered});
 if(bridge)await context.exposeBinding('reportAuthoredUpdateAction',(_source,action)=>forbidden.push('native-update:'+action));
 if(bridge)await context.addInitScript(nativeWav=>{
  const calls=[];window.authoredNativeCalls=calls;
  const forbiddenUpdate=action=>async()=>{calls.push({kind:'unexpected-update',action});await window.reportAuthoredUpdateAction(action);throw Error('Authored matrix forbids update action: '+action);};
  window.coconutUpdates={state:async()=>{calls.push({kind:'update-state'});return {status:'idle',version:'authored-fixture',arch:'arm64',developer:false,message:'Authored read-only update fixture; no release check performed.'};},subscribe:()=>{calls.push({kind:'update-subscribe'});return ()=>calls.push({kind:'update-unsubscribe'});},...Object.fromEntries(['check','download','install','cancel','developer'].map(action=>[action,forbiddenUpdate(action)]))};
  window.coconutLocalMedia={
   reconcile:async owners=>{calls.push({kind:'reconcile',owners});return {status:'reconciled',rememberedKeys:JSON.parse(sessionStorage.getItem('authored-remembered')||'[]')};},
   remember:async(owner,file,identity)=>{calls.push({kind:'remember',owner,name:file.name,identity});sessionStorage.setItem('authored-remembered',JSON.stringify([owner.key]));return {status:'remembered'};},
   resolve:async owner=>{calls.push({kind:'resolve',owner});if(!JSON.parse(sessionStorage.getItem('authored-remembered')||'[]').includes(owner.key))return {status:'not-remembered'};return {status:'ready',token:'authored-native-token',url:URL.createObjectURL(new Blob([Uint8Array.from(atob(nativeWav),character=>character.charCodeAt(0))],{type:'audio/wav'})),kind:'audio',name:'Authored native mock',identity:'authored-native-identity'};},
   forget:async owner=>{calls.push({kind:'forget',owner});sessionStorage.removeItem('authored-remembered');return {status:'forgotten'};},
   release:async token=>{calls.push({kind:'release',token});}
  };
 },wav(150).toString('base64'));
 const page=await context.newPage();page.setDefaultTimeout(20000);page.on('pageerror',error=>errors.push({stage,message:error.message}));
 await page.goto(service.origin+'/index.html');await expect(page.getByRole('heading',{name:unavailable?'暂时无法打开书架':'coconut',exact:true})).toBeVisible();
 assert.equal(await page.locator('script[src="app.js"], #transcript, .shell').count(),0,'No legacy renderer');
 return {context,page};
}
async function openStorage(page){await openSettings(page);await expect(page.locator('.storage-settings')).toBeVisible();}
async function seedLibrary(service,documents){
 const status=await (await fetch(service.origin+'/api/v1/library')).json();
 const response=await fetch(service.origin+'/api/v1/library/batch',{method:'POST',headers:{origin:service.origin,'content-type':'application/json'},body:JSON.stringify({protocolVersion:2,epoch:status.epoch,commands:documents.map(document=>({action:'put',key:document.key,expected:null,expectedIdentity:null,receiptKey:'authored-seed-'+document.key,document}))})});
 assert.equal(response.status,200,await response.text());
}
async function noBrowserPrimary(page){
 assert.equal(await page.evaluate(()=>localStorage.getItem('coconut-reader-v1')),null,'No legacy primary writes');
 assert.deepEqual(await page.evaluate(async()=> (await indexedDB.databases()).map(db=>db.name)),[],'Fresh client must not create an IndexedDB primary');
 await expect(page.getByTestId('storage-begin')).toHaveCount(0);await expect(page.getByTestId('storage-connect')).toHaveCount(0);
}

const record=async(service,key=documentA.key)=>{
 const response=await fetch(service.origin+'/api/v1/library/document?protocolVersion=1&key='+encodeURIComponent(key));assert.equal(response.status,200);return (await response.json()).record;
};
async function openA(page){await page.getByRole('button',{name:/^我的内容/}).click();await page.locator('.library-page li button').filter({hasText:documentA.title}).first().click();await expect(page.getByRole('heading',{name:documentA.title,exact:true})).toBeVisible();}
async function openBuiltin(page){
 await page.locator('.react-ai-trigger').click();
 await page.getByRole('button',{name:'使用内置 AI',exact:true}).click();
}
async function saveExcerpt(page,length){
 await page.locator('[data-source-id="cue"]').evaluate((node,length)=>{
  const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT),text=walker.nextNode(),range=document.createRange();
  range.setStart(text,0);range.setEnd(text,length);
  getSelection().removeAllRanges();getSelection().addRange(range);node.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
 },length);
 await page.getByRole('button',{name:'保存精确摘录',exact:true}).click();
}
const excerptText=length=>documentA.segments[0].text.slice(0,length);
async function seedSavedRecords(service,current,document){
 const status=await (await fetch(service.origin+'/api/v1/library')).json();
 const response=await fetch(service.origin+'/api/v1/library/batch',{method:'POST',headers:{origin:service.origin,'content-type':'application/json'},body:JSON.stringify({protocolVersion:2,epoch:status.epoch,commands:[{action:'put',key:document.key,expected:current.token,expectedIdentity:current.identity,receiptKey:'authored-saved-records-'+(++serial),document}]})});
 assert.equal(response.status,200,await response.text());return record(service,document.key);
}
const saved=page=>expect(page.locator('.save-indicator')).toHaveAttribute('data-state','saved');
async function shot(page,name,width){await page.setViewportSize({width,height:960});const geometry=await page.evaluate(()=>({width:innerWidth,document:document.documentElement.scrollWidth,body:document.body.scrollWidth}));assert.ok(geometry.document<=width+1&&geometry.body<=width+1,JSON.stringify(geometry));await page.screenshot({path:path.join(output,`matrix-${name}-${width}.png`),fullPage:true});return geometry;}
async function assertReaderFlow(page,width){
 await page.setViewportSize({width,height:960});const player=page.locator('.rw-player');await expect(player).toHaveCSS('position','fixed');const evidence=[];
 await expect(page.locator('.rw-project-note,.rw-records,.rw-reading-controls')).toHaveCount(0);
 for(const target of [page.getByRole('button',{name:'继续阅读全文',exact:true}),page.locator('.rw-summary').getByText('Authored saved whole-source summary',{exact:true})]){
  await target.evaluate(node=>node.scrollIntoView({block:'center'}));await expect(target).toBeVisible();const proof=await target.evaluate(node=>{const player=document.querySelector('.rw-player'),p=player.getBoundingClientRect(),r=node.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);return {viewport:innerHeight,playerBottom:p.bottom,targetTop:r.top,targetBottom:r.bottom,targetInViewport:r.top>=0&&r.bottom<=innerHeight,hit:!!hit&&(hit===node||node.contains(hit)),overlap:p.left<r.right&&p.right>r.left&&p.top<r.bottom&&p.bottom>r.top};});assert.equal(proof.targetInViewport,true);assert.equal(proof.overlap,false,'Player must not cover reading or editing after scroll');assert.equal(proof.hit,true,'Reading target must receive real pointer hit');evidence.push(proof);
 }
 await page.evaluate(()=>window.scrollTo(0,0));return {width,targets:evidence};
}
// These checks deliberately run before focus/click: Playwright actionability can
// scroll an offscreen toolbar into view and hide the regression under test.
async function selectionViewportProof(page,label){
 const proof=await page.evaluate(()=>{
  const rect=r=>({left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height});
  const inViewport=r=>r.width>0&&r.height>0&&r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight;
  const selection=getSelection(),range=selection?.rangeCount?selection.getRangeAt(0):null;
  const source=range?.startContainer.parentElement,bar=document.querySelector('.rw-selection');
  const selected=range?[...range.getClientRects()].filter(r=>r.width&&r.height):[];
  const hit=(node,r)=>{const top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!top&&(top===node||node.contains(top));};
  const b=bar?.getBoundingClientRect();
  return {viewport:{width:innerWidth,height:innerHeight},scroll:{x:scrollX,y:scrollY},text:selection?.toString(),bar:b?rect(b):null,
   selected:selected.map(r=>({...rect(r),inViewport:inViewport(r),hit:!!source&&hit(source,r),overlap:!!b&&b.left<r.right&&b.right>r.left&&b.top<r.bottom&&b.bottom>r.top})),
   buttons:bar?[...bar.querySelectorAll('button')].map(node=>{const r=node.getBoundingClientRect();return {text:node.getAttribute('aria-label')||node.textContent,...rect(r),inViewport:inViewport(r),hit:hit(node,r),disabled:node.disabled};}):[]};
 });
 const diagnostic=label+' '+JSON.stringify(proof);
 assert.equal(proof.text,'Original phrase',diagnostic);assert.ok(proof.selected.length,diagnostic);
 for(const r of proof.selected){assert.equal(r.inViewport,true,diagnostic);assert.equal(r.hit,true,diagnostic);assert.equal(r.overlap,false,diagnostic);}
 const expectedDisabled={'保存精确摘录':false,'写摘录笔记':false,'理解选中文字':false,'翻译选中文字':false,'复制原话':false,'关闭选文操作':false};
 assert.deepEqual(proof.buttons.map(button=>button.text).sort(),Object.keys(expectedDisabled).sort(),diagnostic);
 // This authored fixture has no translation, so bilingual capture is omitted.
 for(const button of proof.buttons){assert.equal(button.inViewport,true,diagnostic);assert.equal(button.hit,true,diagnostic);assert.equal(button.disabled,expectedDisabled[button.text],diagnostic);}
 return {label,...proof};
}
async function selectVisiblePhrase(page,id){
 const source=page.locator(`[data-source-id="${id}"]`);
 // Only the source is explicitly positioned, before making the native selection.
 await source.evaluate(element=>{element.scrollIntoView({block:'center'});(element.closest('.rw-original')||element).focus({preventScroll:true});});
 await source.evaluate(element=>{const range=document.createRange();range.setStart(element.firstChild,0);range.setEnd(element.firstChild,15);getSelection().removeAllRanges();getSelection().addRange(range);element.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));});
 await expect(page.getByRole('complementary',{name:'选中文字操作'})).toBeAttached();
}
async function downloadJSON(page,button){await expect(button).toBeVisible();await expect(button).toBeEnabled();const [download]=await Promise.all([page.waitForEvent('download'),button.click()]);assert.equal(await download.failure(),null);const chunks=[];for await(const chunk of await download.createReadStream())chunks.push(chunk);return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
async function chooseFile(page,button,file){const [chooser]=await Promise.all([page.waitForEvent('filechooser'),button.click()]);await chooser.setFiles(file);}
async function backup(page){return backupLibrary(page);}
function wav(seconds=1){const b=Buffer.alloc(44+16000*seconds);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(b.length-44,40);return b;}

try{
 await mkdir(output,{recursive:true});
 browser=await chromium.launch({headless:true,...(process.env.COCONUT_CHROMIUM_EXECUTABLE?{executablePath:process.env.COCONUT_CHROMIUM_EXECUTABLE}:{})});
 stage='Canonical authority, durable save, restart, independent binding and CAS';
 let service=await startService('canonical');const first=await contextFor(service);const {page}=first;
 await noBrowserPrimary(page);await openA(page);await saveExcerpt(page,4);await saved(page);
 let durable=await record(service);assert.equal(durable.document.exact_excerpts.at(-1).text,excerptText(4));assert.deepEqual(durable.document.notes,documentA.notes);assert.equal(durable.document.project_note,documentA.project_note);assert.deepEqual(durable.document.timestamp_bookmarks,documentA.timestamp_bookmarks);assert.deepEqual(durable.document.opaque,documentA.opaque);assert.deepEqual(durable.document.segments[0].opaque,documentA.segments[0].opaque);
 const beforeRestart=durable;const port=service.port;await service.close();service=await startService('canonical',port);await page.reload();await expect(page.getByRole('heading',{name:documentA.title,exact:true})).toBeVisible();await expect(page).toHaveURL(new RegExp('#read/'+documentA.key+'$'));
 await expect(page.locator('.rw-passage').first()).toContainText(documentA.segments[0].text);await expect(page.locator('.rw-records,.rw-project-note')).toHaveCount(0);assert.deepEqual(await record(service),beforeRestart);
 pass('React save survives actual Node process restart and SQLite readback',{authoritySetup:'automatic server SQLite default, no migration or connection step'});
 const second=await contextFor(service,{seed:null});await noBrowserPrimary(second.page);await openA(second.page);
 await saveExcerpt(page,8);await saved(page);const winner=await record(service);
 await saveExcerpt(second.page,12);await expect(second.page.locator('.save-indicator')).toHaveText('保存未完成');assert.deepEqual(await record(service),winner);
 const conflictBackup=await backup(second.page),conflictDocument=conflictBackup.documents.find(d=>d.key===documentA.key);assert.equal(conflictDocument.exact_excerpts.at(-1).text,excerptText(12));assert.deepEqual(conflictDocument.notes,documentA.notes);assert.deepEqual(conflictDocument.timestamp_bookmarks,documentA.timestamp_bookmarks);
 pass('Independent canonical binding rejects stale CAS and retains recoverable React edit');
 await second.context.close();contexts.delete(second.context);
 await page.reload();await openA(page);const prior=await record(service);let dropped=false,requests=[];
 await page.route('**/api/v1/library/batch',async route=>{requests.push(route.request().postDataJSON());if(!dropped){dropped=true;const response=await route.fetch();assert.equal(response.status(),200);await response.dispose();return route.abort('failed');}return route.continue();});
 await saveExcerpt(page,16);await expect(page.locator('.save-indicator')).toHaveText('保存未完成');const committed=await record(service);assert.equal(committed.document.exact_excerpts.at(-1).text,excerptText(16));assert.equal(committed.token.revision,prior.token.revision+1);
 await page.getByRole('button',{name:'重试保存',exact:true}).click();await saved(page);await expect(page.locator('.app-toast [role=status]')).toHaveText('保存已确认。');await expect(page.locator('.app-message[role=status]')).toHaveCount(0);await expect(page.locator('.reader-workspace > p[role=status]')).toHaveText('已保存');await expect(page.getByText('保存结果尚未确认。请重试同一操作或导出未保存内容；不要把它视为已撤销。',{exact:true})).toHaveCount(0);await expect(page.getByText('尚未保存。内容可能已更新或存储暂不可用，请保留草稿后重试。',{exact:true})).toHaveCount(0);assert.deepEqual(await record(service),committed);assert.ok(requests.length>=2);assert.deepEqual(requests[0],requests[1],'Retry exact receipt identity, no duplicate write');await page.unroute('**/api/v1/library/batch');
 await shot(page,'canonical-reading',1360);await shot(page,'canonical-reading',390);pass('Lost successful write acknowledgment retries identical receipt without another SQLite revision');

 const live=await record(service),status=await (await fetch(service.origin+'/api/v1/library')).json();
 const lifecycle=async(action,current,document)=>{const response=await fetch(service.origin+'/api/v1/library/batch',{method:'POST',headers:{origin:service.origin,'content-type':'application/json'},body:JSON.stringify({protocolVersion:2,epoch:status.epoch,commands:[{action,key:documentA.key,expected:current.token,expectedIdentity:current.identity,receiptKey:'external-'+action, ...(document?{document}: {})}]})});assert.equal(response.status,200,await response.text());return record(service);};
 const removed=await lifecycle('delete',live),epochRestored=await lifecycle('restore',removed,live.document);assert.ok(epochRestored.identity.lifetime>live.identity.lifetime);
 await saveExcerpt(page,20);await expect(page.locator('.save-indicator')).toHaveText('保存未完成');assert.deepEqual(await record(service),epochRestored);assert.equal((await backup(page)).documents.find(doc=>doc.key===documentA.key).exact_excerpts.at(-1).text,excerptText(20));
 pass('Delete and restore document epoch rejects stale UI write while exporting the unsaved draft');
 await first.context.close();contexts.delete(first.context);await service.close();

 stage='Fresh browser server failure cannot create a local primary';
 const unavailableService=await startService('unavailable'),unavailable=await contextFor(unavailableService,{seed:null,unavailable:true});await noBrowserPrimary(unavailable.page);await expect(unavailable.page.locator('.react-app')).toHaveCount(0);await expect(unavailable.page.getByRole('button',{name:'打开音频或视频文件',exact:true})).toHaveCount(0);assert.equal((await(await fetch(unavailableService.origin+'/api/v1/library/catalog?protocolVersion=1')).json()).entries.length,0);
 pass('Fresh browser blocks startup when server is unavailable without writing or falling back to IndexedDB');await unavailable.context.close();contexts.delete(unavailable.context);await unavailableService.close();

 stage='Legacy browser content is read-only recovery, never canonical adoption';
 const legacyRaw=JSON.stringify({documents:[{...documentA,title:'Old browser copy',notes:{cue:'Browser must not win'}}],active:documentA.key}),recoveryService=await startService('legacy-recovery'),recovery=await contextFor(recoveryService,{seed:original,legacySeed:legacyRaw});
 const idbOriginal={document:{...documentA,title:'Old IndexedDB copy'},opaque:{keep:['all','recovery','fields']}};
 await recovery.page.evaluate(value=>new Promise((resolve,reject)=>{const request=indexedDB.open('coconut-reader-library-v1',1);request.onupgradeneeded=()=>request.result.createObjectStore('documents');request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result,tx=db.transaction('documents','readwrite');tx.objectStore('documents').put(value,'old-document');tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>reject(tx.error);};}),idbOriginal);
 await recovery.context.addInitScript(()=>{window.authoredIDBWrites=[];const transaction=IDBDatabase.prototype.transaction;IDBDatabase.prototype.transaction=function(stores,mode,...args){if(mode&&mode!=='readonly')window.authoredIDBWrites.push({stores,mode});return transaction.call(this,stores,mode,...args);};});
 await recovery.page.reload();await expect(recovery.page.getByRole('heading',{name:'coconut',exact:true})).toBeVisible();
 const recoveryBefore=await record(recoveryService);await openStorage(recovery.page);
 const fullRecovery=await downloadJSON(recovery.page,recovery.page.getByTestId('storage-export-recovery'));assert.deepEqual(fullRecovery.stores.documents,[{key:'old-document',value:idbOriginal}]);assert.equal(fullRecovery.legacyRaw,legacyRaw);

 const raw=await downloadJSON(recovery.page,recovery.page.getByTestId('storage-export-raw'));assert.deepEqual(raw,JSON.parse(legacyRaw),'Raw recovery preserves all original fields');
 await openA(recovery.page);await saveExcerpt(recovery.page,24);await saved(recovery.page);
 assert.equal((await record(recoveryService)).document.exact_excerpts.at(-1).text,excerptText(24));assert.deepEqual((await record(recoveryService)).document.notes,documentA.notes);assert.equal(await recovery.page.evaluate(()=>localStorage.getItem('coconut-reader-v1')),legacyRaw,'Canonical writes leave original browser bytes unchanged');
 assert.equal(recoveryBefore.document.title,documentA.title);assert.deepEqual(await recovery.page.evaluate(()=>authoredIDBWrites),[],'Inspect, export and canonical editing must never open a browser write transaction');await expect(recovery.page.getByTestId('storage-begin')).toHaveCount(0);await expect(recovery.page.getByTestId('storage-connect')).toHaveCount(0);
 pass('Existing browser content remains exact read-only recovery and cannot overwrite canonical documents');await recovery.context.close();contexts.delete(recovery.context);await recoveryService.close();

 stage='Native startup close barrier over actual canonical load and failure';
 const startupService=await startService('native-startup'),startupFixture=await contextFor(startupService,{bridge:true,legacySeed:original});const sp=startupFixture.page;
 const originalRecord=await record(startupService);let releaseLoad,finishLoad,loadArrived=false;
 const loadGate=new Promise(resolve=>{releaseLoad=resolve;}),loadFinished=new Promise(resolve=>{finishLoad=resolve;});
 await startupFixture.context.addInitScript(()=>{window.authoredStartupAborts=0;const fetch=window.fetch;window.fetch=function(input,options){if(input==='/api/v1/library')options?.signal?.addEventListener('abort',()=>window.authoredStartupAborts++,{once:true});return fetch.call(this,input,options);};});
 await sp.route('**/api/v1/library',async route=>{loadArrived=true;await loadGate;await route.continue();finishLoad();});
 await sp.reload();await expect(sp.getByRole('heading',{name:'正在打开 Coconut',exact:true})).toBeVisible();await expect.poll(()=>loadArrived).toBe(true);
 assert.equal(await sp.evaluate(()=>coconutPrepareClose('inspect').safe),false);assert.equal(await sp.evaluate(()=>coconutPrepareUpdate(false,{id:100,kind:'update',expiresAt:Date.now()+20000})),false);
 await sp.evaluate(()=>{window.authoredStartupClose=null;window.authoredStartupRequest={id:101,kind:'close',expiresAt:Date.now()+20000};coconutPrepareClose('safe',authoredStartupRequest).then(result=>{window.authoredStartupClose=result;});});
 await expect.poll(()=>sp.evaluate(()=>authoredStartupAborts)).toBe(1);await expect.poll(()=>sp.evaluate(()=>authoredStartupClose)).toBe(true);await expect(sp.locator('.react-app')).toHaveCount(0);assert.deepEqual(await record(startupService),originalRecord);releaseLoad();await loadFinished;await expect(sp.locator('.react-app')).toHaveCount(0);assert.deepEqual(await record(startupService),originalRecord);assert.equal(await sp.evaluate(()=>localStorage.getItem('coconut-reader-v1')),original);
 assert.equal(await sp.evaluate(()=>coconutPrepareClose('release',authoredStartupRequest)),true);assert.equal(await sp.evaluate(()=>coconutPrepareClose('safe',authoredStartupRequest)),false,'Retired native receipt cannot close another lifetime');await sp.unroute('**/api/v1/library');
 await sp.route('**/api/v1/library',route=>route.abort('failed'));await sp.reload();await expect(sp.getByRole('heading',{name:'暂时无法打开书架',exact:true})).toBeVisible();await expect(sp.getByTestId('storage-export-recovery')).toBeVisible();await expect.poll(()=>sp.evaluate(()=>coconutPrepareClose('inspect').safe)).toBe(true);assert.equal(await sp.evaluate(()=>coconutPrepareUpdate(false,{id:102,kind:'update',expiresAt:Date.now()+20000})),false);assert.equal(await sp.evaluate(()=>coconutPrepareClose('safe',{id:103,kind:'close',expiresAt:Date.now()+20000})),true);assert.equal(await sp.evaluate(()=>localStorage.getItem('coconut-reader-v1')),original);assert.deepEqual(await record(startupService),originalRecord);
 pass('Native startup mock close aborts held canonical fetch before release, blocks admission, retires receipt and preserves failed-load recovery');await startupFixture.context.close();contexts.delete(startupFixture.context);await startupService.close();

 stage='Legacy preferences, saved summary reading and scoped keyboard behavior';
 const require=createRequire(import.meta.url),core=require('../reader/core.js'),summary=require('../reader/summary.js');
 const summaryDoc={...core.validate({title:'Authored saved summary source',language:'en',segments:Array.from({length:65},(_,i)=>({id:'summary-cue-'+i,start:i*2,end:i*2+2,text:'Original summary source '+i}))}),key:'matrix-summary',local_media_source:{version:1,kind:'audio',name:'Authored native mock',size:wav(150).length,last_modified:1,type:'audio/wav',fingerprint:'a'.repeat(64)}};
 const summaryPlan=summary.plan(summaryDoc),summaryJob=summary.create(summaryPlan,'codex');let savedSummary;while(!savedSummary){const request=summary.request(summaryPlan,summaryJob);savedSummary=summary.accept(summaryPlan,summaryJob,{answer:'Authored saved whole-source summary',citations:[request.segments.at(-1).id]});}summaryDoc.ai_answers=[savedSummary];assert.equal(core.summaryFreshness(savedSummary,summaryDoc),'current');
 const staleSummary={...structuredClone(summaryDoc),key:'matrix-summary-stale',title:'Authored stale summary source'};staleSummary.segments[64].text='Changed current source 64';assert.equal(core.summaryFreshness(savedSummary,staleSummary),'stale');
 const missingSummary={...structuredClone(summaryDoc),key:'matrix-summary-missing',title:'Authored missing summary source',segments:summaryDoc.segments.slice(0,64)};assert.equal(core.summaryFreshness(savedSummary,missingSummary),'stale');
 const prefKeys={theme:'coconut-reading-theme-v1',measure:'coconut-reading-measure-v1',layout:'coconut-reading-layout-v1',shortcuts:'coconut-reading-shortcuts-v1'};
 const preferenceSeed={[prefKeys.theme]:'dark',[prefKeys.measure]:'narrow',[prefKeys.layout]:'spacious',[prefKeys.shortcuts]:'off','coconut-reading-view-defaults-v1':JSON.stringify({version:1,views:[[summaryDoc.key,'summary-cue-64','summary']]})};
 const readingService=await startService('reading-defaults'),reading=await contextFor(readingService,{bridge:true,remembered:[summaryDoc.key],preferences:preferenceSeed,seed:JSON.stringify({documents:[summaryDoc,staleSummary,missingSummary],active:summaryDoc.key})}),rp=reading.page;
 await expect(rp.locator('html')).toHaveAttribute('data-reader-theme','dark');await expect(rp.locator('html')).toHaveCSS('background-color','rgb(25, 26, 29)');await expect(rp.locator('html')).toHaveCSS('color','rgb(237, 237, 238)');await expect(rp.locator('html')).toHaveAttribute('data-reading-measure','narrow');await expect(rp.locator('html')).toHaveAttribute('data-reading-layout','spacious');
 await openSettings(rp);const prefs=rp.locator('.reading-preferences');await expect(prefs.getByRole('combobox',{name:'主题',exact:true})).toContainText('深色');await expect(prefs.getByLabel('启用单字符阅读快捷键',{exact:true})).not.toBeChecked();await prefs.getByRole('combobox',{name:'主题',exact:true}).click();await prefs.getByRole('option',{name:'跟随系统',exact:true}).click();await rp.emulateMedia({colorScheme:'light'});await expect(rp.locator('html')).toHaveAttribute('data-reader-theme','light');await expect(rp.locator('html')).toHaveCSS('background-color','rgb(250, 250, 249)');await rp.emulateMedia({colorScheme:'dark'});await expect(rp.locator('html')).toHaveAttribute('data-reader-theme','dark');await expect(rp.locator('html')).toHaveCSS('background-color','rgb(25, 26, 29)');await expect(rp.locator('html')).toHaveCSS('color','rgb(237, 237, 238)');await prefs.getByRole('combobox',{name:'行宽',exact:true}).click();await prefs.getByRole('option',{name:'完整宽度',exact:true}).click();await prefs.getByRole('combobox',{name:'阅读排版',exact:true}).click();await prefs.getByRole('option',{name:'大字',exact:true}).click();
 const other=await reading.context.newPage();await other.goto(readingService.origin+'/index.html');await expect(other.getByRole('heading',{name:'coconut'})).toBeVisible();await openSettings(other);await other.getByRole('combobox',{name:'主题',exact:true}).click();await other.getByRole('option',{name:'浅色',exact:true}).click();await expect(rp.locator('html')).toHaveAttribute('data-reader-theme','light');await expect(rp.locator('html')).toHaveCSS('background-color','rgb(250, 250, 249)');await expect(prefs.getByRole('status')).toHaveCount(0);await other.close();
 await rp.reload();await expect(rp.getByRole('heading',{name:'coconut'})).toBeVisible();assert.deepEqual(await rp.evaluate(keys=>Object.fromEntries(Object.entries(keys).map(([name,key])=>[name,localStorage.getItem(key)])),prefKeys),{theme:'light',measure:'full',layout:'large',shortcuts:'off'});
 await rp.getByRole('button',{name:'继续阅读',exact:true}).click();const mode=rp.locator('.rw-mode-tabs [aria-selected=true]'),search=rp.getByRole('searchbox',{name:'搜索文字稿'});await expect(mode).toHaveAttribute('data-mode','summary');await expect(rp.locator('.rw-summary-freshness')).toHaveText('AI 摘要 · 待核对');assert.equal(readingService.asks.length,0);
 await rp.getByRole('navigation',{name:'摘要引用'}).getByRole('button',{name:/· 核对原文$/}).last().click();await expect(mode).toHaveAttribute('data-mode','passages');await expect(rp.locator('.rw-summary')).toHaveCount(0);await expect(rp.locator('[data-cue-id="summary-cue-64"]')).toBeVisible();await rp.locator('.rw-mode-tabs [data-mode="summary"]').click();await rp.getByRole('button',{name:'继续阅读全文',exact:true}).click();await expect(rp.locator('.rw-current')).toHaveAttribute('data-cue-id','summary-cue-64');
 await rp.locator('.rw-mode-tabs [data-mode="passages"]').click();await rp.getByRole('button',{name:'搜索文字稿',exact:true}).click();await search.fill('source 6');const matchingPassages=await rp.locator('.rw-passages').textContent();await rp.locator('.rw-mode-tabs [data-mode="summary"]').click();await rp.getByRole('button',{name:'继续阅读全文',exact:true}).click();await expect(mode).toHaveAttribute('data-mode','passages');await expect(search).toHaveValue('source 6');assert.equal(await rp.locator('.rw-passages').textContent(),matchingPassages);
 const currentParagraph=rp.locator('.rw-original').filter({has:rp.locator('[data-source-id="summary-cue-64"]')});assert.equal(await currentParagraph.evaluate(node=>node!==document.querySelector('.rw-original')),true,'fixture current cue must be in a later passage');await expect(rp.locator('.rw-records,.rw-reading-controls,.rw-project-note')).toHaveCount(0);await rp.locator('.rw-mode-tabs [data-mode="summary"]').click();await rp.getByRole('navigation',{name:'摘要引用'}).getByRole('button',{name:/· 核对原文$/}).last().click();await expect(currentParagraph).toBeFocused();await expect(rp.locator('.rw-current')).toHaveAttribute('data-cue-id','summary-cue-64');await rp.getByRole('button',{name:'搜索文字稿',exact:true}).click();await search.fill('No authored passage matches this');await expect(rp.locator('[data-source-id]')).toHaveCount(65);await expect(rp.getByRole('button',{name:'返回正文',exact:true})).toHaveCount(0);await expect(rp.locator('.rw-search-count')).toHaveText('无匹配');

 await search.fill('');await openOriginal(rp);await expect.poll(()=>rp.locator('audio').evaluate(player=>player.duration)).toBe(150);assert.equal(await rp.locator('audio').evaluate(player=>player.paused),true);
 const source=rp.locator('.rw-original').first();await source.focus();await source.press('/');await expect(source).toBeFocused();await source.press('Control+f');await expect(search).toBeFocused();await search.press('l');await expect(search).toHaveValue('l');await search.fill('');
 await openSettings(rp);await prefs.getByLabel('启用单字符阅读快捷键',{exact:true}).check();const layoutPicker=prefs.getByRole('combobox',{name:'阅读排版',exact:true});await layoutPicker.click();await rp.keyboard.press('Escape');await expect(layoutPicker).toHaveAttribute('aria-expanded','false');await expect(layoutPicker).toBeFocused();await expect(rp.getByRole('dialog',{name:'设置',exact:true})).toBeVisible();await closeSettings(rp);
 await rp.locator('audio').evaluate(player=>{player.currentTime=20;});await source.focus();await source.press('l');await expect.poll(()=>rp.locator('audio').evaluate(player=>player.currentTime)).toBe(25);await source.press('j');await expect.poll(()=>rp.locator('audio').evaluate(player=>player.currentTime)).toBe(20);
 await source.dispatchEvent('compositionstart');await source.press('l');assert.equal(await rp.locator('audio').evaluate(player=>player.currentTime),20);await source.dispatchEvent('compositionend');
 assert.equal(await source.evaluate(node=>{const event=new KeyboardEvent('keydown',{key:'l',bubbles:true,cancelable:true,isComposing:true});node.dispatchEvent(event);return event.defaultPrevented;}),false);assert.equal(await source.evaluate(node=>{const event=new KeyboardEvent('keydown',{key:'l',bubbles:true,cancelable:true,repeat:true});node.dispatchEvent(event);return event.defaultPrevented;}),false);assert.equal(await rp.locator('audio').evaluate(player=>player.currentTime),20);
 await source.press('?');const help=rp.getByRole('dialog',{name:'阅读快捷键'}),closeHelp=help.getByRole('button',{name:'关闭快捷键帮助'});await expect(closeHelp).toBeFocused();await rp.keyboard.press('Tab');await expect.poll(()=>help.evaluate(node=>node.contains(document.activeElement))).toBe(true);await rp.keyboard.press('Shift+Tab');await expect.poll(()=>help.evaluate(node=>node.contains(document.activeElement))).toBe(true);await closeHelp.press('l');assert.equal(await rp.locator('audio').evaluate(player=>player.currentTime),20);await closeHelp.press('Escape');await expect(help).toHaveCount(0);await expect(source).toBeFocused();await source.press('/');await expect(search).toBeFocused();await search.press('l');await expect(search).toHaveValue('l');assert.equal(await rp.locator('audio').evaluate(player=>player.currentTime),20);await search.fill('');
 await source.focus();await source.press('k');await expect.poll(()=>rp.locator('audio').evaluate(player=>player.paused)).toBe(false);await source.press('k');await expect.poll(()=>rp.locator('audio').evaluate(player=>player.paused)).toBe(true);await expect(rp.locator('.reader-workspace > p[role=status]')).not.toContainText('播放未能开始');await source.press('g');await expect(rp.locator('.rw-current')).toBeVisible();
 await rp.locator('.rw-mode-tabs [data-mode="summary"]').click();const readingGeometry=[];for(const width of [1360,390]){readingGeometry.push(await assertReaderFlow(rp,width));await expect(rp.locator('.reader-workspace > p[role=status]')).not.toContainText('播放未能开始');await shot(rp,'summary-preferences',width);}pass('Persistent player remains visible without covering summary, or return controls after scrolling',{geometry:readingGeometry});const nativeFind=await rp.evaluate(()=>{const issuedAt=Date.now();return window.coconutFileCommand('find-transcript',{issuedAt,expiresAt:issuedAt+1500});});assert.equal(nativeFind,true);await expect(search).toBeFocused();await search.press('Escape');await expect(search).toHaveCount(0);await rp.locator('.rw-mode-tabs [data-mode="summary"]').click();await rp.getByRole('button',{name:'查看 AI 计划与记录',exact:true}).click();await expect(rp.locator('.react-ai-panel')).toHaveAttribute('data-open','true');assert.equal(readingService.asks.length,0,'Summary reading and opening plan never run inference');
 for(const stale of [staleSummary,missingSummary]){await rp.getByRole('button',{name:/^我的内容/}).click();await rp.locator('.library-page li button').filter({hasText:stale.title}).first().click();await rp.locator('.rw-mode-tabs [data-mode="summary"]').click();await expect(rp.getByRole('region',{name:'摘要阅读'})).toContainText('可能过期');await expect(rp.getByRole('navigation',{name:'摘要引用'}).getByRole('button')).toHaveCount(0);await rp.locator('.rw-summary-evidence-trigger').click();const evidenceDialog=rp.getByRole('dialog',{name:'摘要生成时保存的原文依据',exact:true});await expect(evidenceDialog).toContainText('Original summary source 64');await rp.keyboard.press('Escape');await expect(evidenceDialog).toBeHidden();if(stale===missingSummary)await expect(rp.getByRole('navigation',{name:'摘要引用'})).toContainText('原片段已不存在');}
 await rp.getByRole('button',{name:'添加内容',exact:true}).click();const urlInput=rp.getByRole('textbox',{name:'播客或视频链接'});await urlInput.focus();assert.equal(await urlInput.evaluate(node=>{const e=new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true,cancelable:true});node.dispatchEvent(e);return e.defaultPrevented;}),false);assert.equal(readingService.asks.length,0);
 pass('Legacy preference keys persist and synchronize; saved summary restores scope/provenance; real keyboard input, IME, modal and focus boundaries',{media:'Authored WAV through explicitly mocked native receipt, actual browser playback'});await reading.context.close();contexts.delete(reading.context);await readingService.close();


 stage='Notebook captured source navigation and preserved reading return';
 for(const width of [1360,390]){
  const fixtures=notebookSources(core),viewKey='coconut-reading-view-defaults-v1',view=JSON.stringify({version:1,views:fixtures.documents.filter(doc=>doc.segments.length).map(doc=>[doc.key,'cue-3','summary'])});
  delete fixtures.audio.podcast_source;fixtures.audio.local_media_source={version:1,kind:'audio',name:'Authored native mock',size:wav(150).length,last_modified:1,type:'audio/wav',fingerprint:'b'.repeat(64)};for(const document of fixtures.documents)core.validate(document);
  const service=await startService('notebook-'+width),notebook=await contextFor(service,{width,bridge:true,remembered:[fixtures.audio.key],preferences:{[viewKey]:view},seed:JSON.stringify({documents:fixtures.documents,active:fixtures.long.key})}),page=notebook.page;
  if(width===390){
   const viewport=page.viewportSize();
   await page.setViewportSize({width,height:568});
   await page.getByRole('button',{name:/^我的内容/}).click();
   const last=page.locator('.library-documents .document-card').last();
   await last.scrollIntoViewIfNeeded();
   const before=await last.evaluate(node=>({top:node.getBoundingClientRect().top,scrollY}));
   assert.ok(before.scrollY>0);
   await last.click();
   await expect(page.locator('.reader-workspace')).toBeVisible();
   await page.goBack();
   await expect(last).toBeFocused();
   assert.ok(Math.abs((await last.boundingBox()).y-before.top)<2);
   await page.setViewportSize(viewport);
  }
  const openNotebook=async query=>{await page.getByRole('button',{name:/^我的内容/}).click();await page.getByRole('button',{name:'笔记与摘录',exact:true}).click();await page.getByRole('searchbox',{name:'查找笔记与摘录',exact:true}).fill(query);await expect(page.getByRole('button',{name:'打开来源',exact:true})).toHaveCount(1);};
  await openNotebook('Needle cue note');await page.locator('.library-page input[type=checkbox]').check();await page.getByRole('button',{name:'打开来源',exact:true}).click();
  await expect(page.locator('[data-source-id="cue-80"]')).toBeFocused();await expect(page.locator('.rw-current')).toHaveAttribute('data-cue-id','cue-80');await expect(page.locator('[data-cue-id="cue-80"] details,.rw-records')).toHaveCount(0);assert.deepEqual((await record(service,fixtures.long.key)).document.notes,{...fixtures.long.notes});await expect(page.getByRole('navigation',{name:'片段分页'})).toHaveCount(0);await shot(page,'notebook-source',width);assert.deepEqual(JSON.parse(await page.evaluate(key=>localStorage.getItem(key),viewKey)).views.sort(),JSON.parse(view).views.sort());
  await page.goBack();await expect(page.getByRole('searchbox',{name:'查找笔记与摘录',exact:true})).toHaveValue('Needle cue note');await expect(page.locator('.library-page input[type=checkbox]')).toBeChecked();await expect(page.getByRole('button',{name:'打开来源',exact:true})).toBeFocused();await page.getByRole('button',{name:'打开来源',exact:true}).click();await expect(page.locator('[data-source-id="cue-80"]')).toBeFocused();
  await openNotebook('Needle cue note');await page.getByRole('button',{name:'内容',exact:true}).click();await page.getByRole('searchbox',{name:'查找内容',exact:true}).fill(fixtures.long.title);await page.locator('.library-page li button').filter({hasText:fixtures.long.title}).click();await expect(page.locator('.rw-mode-tabs [aria-selected=true]')).toHaveAttribute('data-mode','summary');assert.deepEqual(JSON.parse(await page.evaluate(key=>localStorage.getItem(key),viewKey)).views.sort(),JSON.parse(view).views.sort());
  for(const kind of ['current','stale','missing','reordered']){
   await openNotebook('Needle '+kind+' excerpt');await page.getByRole('button',{name:'打开来源',exact:true}).click();
   if(kind==='current'||kind==='stale'){await expect(page.locator('[data-source-id="cue-80"]')).toBeFocused();await expect(page.locator('.reader-workspace > p[role=status]')).toContainText(kind==='stale'?'来源已更新':'当前原文');}
   else {await expect(page.locator('.reader-workspace')).toBeFocused();await expect(page.locator('.reader-workspace > p[role=status]')).toContainText('未猜测当前原文');}
   assert.deepEqual((await record(service,'notebook-'+kind)).document.exact_excerpts,fixtures.excerpts.find(doc=>doc.key==='notebook-'+kind).exact_excerpts);
  }
  await openNotebook('Needle bookmark');await page.getByRole('button',{name:'打开来源',exact:true}).click();await expect(page.locator('.reader-workspace')).toBeFocused();await expect.poll(()=>page.locator('audio').evaluate(player=>player.duration)).toBe(150);assert.equal(await page.locator('audio').evaluate(player=>player.currentTime),0,'Late media attachment must not inherit a deferred seek');assert.equal(await page.locator('audio').evaluate(player=>player.paused),true);
  await openNotebook('Needle bookmark');await page.getByRole('button',{name:'打开来源',exact:true}).click();await expect(page.locator('.rw-player-play')).toBeFocused();await expect.poll(()=>page.locator('audio').evaluate(player=>player.currentTime)).toBe(75);assert.equal(await page.locator('audio').evaluate(player=>player.paused),true);await expect(page.locator('.reader-workspace > p[role=status]')).toContainText('未自动播放');
  await openNotebook('Needle project note');await page.getByRole('button',{name:'打开来源',exact:true}).click();await expect(page.locator('.reader-workspace')).toBeFocused();await expect(page.getByRole('textbox',{name:'项目笔记',exact:true})).toHaveCount(0);const audioRecord=(await record(service,fixtures.audio.key)).document;assert.equal(audioRecord.project_note,fixtures.audio.project_note);assert.deepEqual(audioRecord.timestamp_bookmarks,fixtures.audio.timestamp_bookmarks);assert.equal(await page.locator('audio').evaluate(player=>player.paused),true);assert.deepEqual(JSON.parse(await page.evaluate(key=>localStorage.getItem(key),viewKey)).views.sort(),JSON.parse(view).views.sort());
  assert.deepEqual(service.asks,[]);pass('Notebook opens owned cue/excerpt/bookmark/project targets, retains query and normal reading return, guards dirty browser Back and never autoplays',{width,source:'authored fixtures',media:'authored WAV with explicit native mock'});await notebook.context.close();contexts.delete(notebook.context);await service.close();
 }

 stage='Large saved-summary evidence expands continuously without truncating exports';
 const longDoc={...core.validate({title:'Authored ten-thousand-cue summary',segments:Array.from({length:10000},(_,i)=>({id:'long-summary-'+i,start:i,end:i+1,text:'Historical authored source '+i+'.'}))}),key:'matrix-summary-long'};
 const longPlan=summary.plan(longDoc),longJob=summary.create(longPlan,'codex');let longAnswer;while(!longAnswer){const request=summary.request(longPlan,longJob);longAnswer=summary.accept(longPlan,longJob,{answer:'Authored large saved summary',citations:[request.segments.at(-1).id]});}longDoc.ai_answers=[longAnswer];
 const evidenceService=await startService('summary-evidence'),evidence=await contextFor(evidenceService,{seed:JSON.stringify({documents:[longDoc],active:longDoc.key}),preferences:{'coconut-reading-view-defaults-v1':JSON.stringify({version:1,views:[[longDoc.key,'long-summary-0','summary']]})}}),ep=evidence.page;
 await ep.getByRole('button',{name:'继续阅读',exact:true}).click();await expect(ep.getByRole('region',{name:'摘要阅读'})).toContainText('Authored large saved summary');const sourceRows=ep.locator('[data-summary-evidence-id]'),evidenceTrigger=ep.locator('.rw-summary-evidence-trigger'),evidenceDialog=ep.getByRole('dialog',{name:'摘要生成时保存的原文依据',exact:true});await expect(sourceRows).toHaveCount(0);
 for(const width of [1360,390]){await ep.setViewportSize({width,height:960});await evidenceTrigger.focus();await ep.keyboard.press('Enter');await expect(evidenceDialog).toBeVisible();await expect(sourceRows).toHaveCount(10000);await expect(sourceRows.first()).toHaveAttribute('data-summary-evidence-id','long-summary-0');await sourceRows.last().scrollIntoViewIfNeeded();await expect(sourceRows.last()).toBeInViewport();await expect(ep.getByRole('navigation',{name:'摘要原文依据分页'})).toHaveCount(0);await ep.screenshot({path:path.join(output,`matrix-summary-evidence-${width}.png`)});await ep.keyboard.press('Escape');await expect(evidenceDialog).toBeHidden();await expect(sourceRows).toHaveCount(0);await expect(evidenceTrigger).toBeFocused();}
 const [summaryExport]=await Promise.all([ep.waitForEvent('download'),ep.getByRole('button',{name:'导出这份摘要',exact:true}).click()]);assert.equal(await readFile(await summaryExport.path(),'utf8'),core.summaryMarkdown(longDoc,longAnswer),'Continuous reading retains full historical source export');await ep.getByRole('navigation',{name:'摘要引用'}).getByRole('button',{name:/· 核对原文$/}).last().click();await expect(ep.locator('[data-cue-id="'+longAnswer.citations.at(-1)+'"]')).toBeVisible();assert.deepEqual(evidenceService.asks,[]);pass('10,000-cue summary evidence is continuous, collapsible and complete; original citation and full export preserved');await evidence.context.close();contexts.delete(evidence.context);await evidenceService.close();
 stage='Actual Node provider readiness surfaced in Chromium without inference';
 for(const width of [1360,390]){
  const readinessService=await startService('provider-readiness-'+width);await readinessService.command('mode','unavailable');
  const readiness=await contextFor(readinessService,{width}),page=readiness.page,posts=[];
  page.on('request',request=>{if(request.method()==='POST')posts.push(new URL(request.url()).pathname);});
  await openA(page);
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copied=text;}}}));
  await page.locator('.react-ai-trigger').click();
  await page.getByRole('button',{name:'复制给 AI',exact:true}).click();
  const {copied,libraryId}=await page.evaluate(()=>({copied:window.copied,libraryId:window.CoconutClientCapabilities.current.libraryId}));
  assert.equal(copied.split('\n').at(-1),`coconut transcript matrix-a --port ${new URL(readinessService.origin).port} --library ${libraryId} --json`);
  for(const privateText of [documentA.title,documentA.notes.cue,documentA.project_note,documentA.segments[0].text])assert.ok(!copied.includes(privateText));
  await openBuiltin(page);
  const state=page.getByTestId('ai-readiness'),run=page.getByRole('button',{name:'执行本次任务',exact:true}),confirmation=page.getByRole('checkbox',{name:/我确认上述范围、提供商与模型/});
  await expect(run).toBeDisabled();await page.getByRole('button',{name:'检查本地 AI 连接',exact:true}).click();
  const unavailable=await (await page.request.get(readinessService.origin+'/api/language-tools')).json();assert.equal(unavailable.ai.codex.ready,false);
  await expect(state).toHaveText(unavailable.ai.codex.reason);await expect(state).toBeVisible();
  await page.locator('.ai-workspace').getByRole('combobox',{name:'任务',exact:true}).click();await page.locator('.ai-workspace').getByRole('option',{name:'整篇摘要',exact:true}).click();await page.locator('.ai-workspace').getByRole('combobox',{name:'执行方式',exact:true}).click();await page.locator('.ai-workspace').getByRole('option',{name:'保持此页打开，逐批保存',exact:true}).click();
  await confirmation.check();await expect(run).toBeDisabled();assert.deepEqual(posts,[]);assert.deepEqual(readinessService.asks,[]);
  await shot(page,'ai-provider-unavailable',width);
  await readinessService.command('mode','answer');await page.getByRole('button',{name:'检查本地 AI 连接',exact:true}).click();
  await expect(state).toContainText('Codex CLI 已检测到订阅连接');await expect(state).toContainText('未验证指定模型、可用额度或账单');await expect(confirmation).not.toBeChecked();await expect(run).toBeDisabled();
  const available=await (await page.request.get(readinessService.origin+'/api/language-tools')).json();assert.equal(available.ai.codex.ready,true);
  await page.locator('.ai-workspace').getByLabel('模型',{exact:true}).fill('authored-unverified-model');await expect(run).toBeDisabled();await confirmation.check();await expect(run).toBeEnabled();await expect(state).toContainText('未验证指定模型、可用额度或账单');
  await shot(page,'ai-provider-ready',width);assert.deepEqual(posts,[],'Checking status and granting consent never POSTs');assert.deepEqual(readinessService.asks,[],'This scenario never invokes even the authored provider');
  pass('Provider readiness and one-use consent are visible in real Chromium',{width,unavailableReason:unavailable.ai.codex.reason,modelAndQuotaVerified:false,posts,inferenceRequests:readinessService.asks.length});
  await readiness.context.close();contexts.delete(readiness.context);await readinessService.close();
 }
 // First and middle sources on a full 50-cue page, never the short final page.
 // Height resize preserves the chosen short range while exercising sticky reflow.
 const viewportDoc={key:'selection-viewport',title:'Authored selection viewport',language:'en',segments:Array.from({length:65},(_,i)=>({id:'viewport-'+i,start:i*8,end:i*8+2,text:'Original phrase '+i+'. More authored context for reading.'}))};
 stage='Selection viewport, pointer hit and keyboard access';
 const viewportEvidence=[];
 for(const width of [1360,390]){
  const viewportService=await startService('selection-viewport-'+width);
  const testContext=await contextFor(viewportService,{seed:JSON.stringify({documents:[viewportDoc],active:viewportDoc.key}),width}),p=testContext.page;
  await p.getByRole('button',{name:'继续阅读',exact:true}).click();
  for(const mode of ['transcript','passages']){
   if(mode==='transcript')await openOriginal(p);else await p.locator('.rw-mode-tabs [data-mode="passages"]').click();
   for(const index of [0,25]){
    await p.setViewportSize({width,height:960});await selectVisiblePhrase(p,'viewport-'+index);
    assert.equal(await p.locator('[data-source-id="viewport-49"]').evaluate(node=>node.getBoundingClientRect().top>innerHeight),true,'Selection must leave unread source below the viewport');
    viewportEvidence.push(await selectionViewportProof(p,`${mode}/${width}/${index}/selected`));
    await p.setViewportSize({width,height:800});
    const proof=await selectionViewportProof(p,`${mode}/${width}/${index}/resized`);viewportEvidence.push(proof);
    // Raw mouse coordinates cannot scroll the target into view on our behalf.
    const button=proof.buttons.find(b=>b.text==='理解选中文字');await p.mouse.click(button.left+button.width/2,button.top+button.height/2);
    await expect(p.locator('.ai-workspace h2')).toBeFocused();assert.equal(viewportService.asks.length,0);
    await p.getByRole('button',{name:'返回所选原文',exact:true}).click();
    const source=p.locator(`[data-source-id="viewport-${index}"]`),focusTarget=mode==='passages'?p.locator('.rw-passage .rw-original').filter({has:source}):source;
    await expect(focusTarget).toBeFocused();
    if(index===0){
     await p.keyboard.press('Escape');await selectVisiblePhrase(p,'viewport-'+index);
     viewportEvidence.push(await selectionViewportProof(p,`${mode}/${width}/${index}/keyboard-entry`));
     // Start from the focused source, not a programmatically focused action.
     const understand=p.getByRole('button',{name:'理解选中文字',exact:true});let tabs=0;
     while(tabs<6&&!await p.evaluate(()=>document.activeElement?.closest('.rw-selection')&&document.activeElement?.getAttribute('aria-label')==='理解选中文字')){await p.keyboard.press('Tab');tabs++;}
     const keyboardProof=await p.evaluate(()=>({focus:{tag:document.activeElement?.tagName,text:document.activeElement?.textContent?.slice(0,160),label:document.activeElement?.getAttribute('aria-label')},reached:!!document.activeElement?.closest('.rw-selection')&&document.activeElement?.getAttribute('aria-label')==='理解选中文字'}));
     assert.equal(keyboardProof.reached,true,JSON.stringify({mode,width,index,tabs,limit:6,...keyboardProof}));
     await expect(understand).toBeFocused();await p.keyboard.press('Enter');await expect(p.locator('.ai-workspace h2')).toBeFocused();
     await p.getByRole('button',{name:'返回所选原文',exact:true}).click();await expect(focusTarget).toBeFocused();
     await p.keyboard.press('Tab');await expect(p.getByRole('button',{name:'复制原话',exact:true})).toBeFocused();
     await p.keyboard.press('Shift+Tab');await expect(focusTarget).toBeFocused();await expect(p.locator('.rw-selection')).toHaveCount(1);
     await p.keyboard.press('Tab');await p.keyboard.press('Escape');await expect(focusTarget).toBeFocused();await expect(p.locator('.rw-selection')).toHaveCount(0);
     await p.keyboard.press('Shift+Tab');await expect(focusTarget).not.toBeFocused();
    }
    await p.keyboard.press('Escape');await expect(p.locator('.rw-selection')).toHaveCount(0);
   }
  }
  assert.equal(viewportService.asks.length,0);await testContext.context.close();contexts.delete(testContext.context);await viewportService.close();
 }
 pass('Long-document selection actions are in viewport and pointer-hit reachable before any action scrolling, across first/middle sources, reading modes and resize',{geometry:viewportEvidence,keyboard:'Native Tab from source then Enter; exact source focus restored; no provider request'});
 stage='Selection understanding and translation retain reading position and cancel transport';
 const selectionDoc={key:'selection-flow',title:'Authored long selection',language:'en',segments:Array.from({length:65},(_,i)=>({id:'cue-'+i,start:i*2,end:i*2+2,text:'Original phrase '+i+'. More context.'}))};
 const selectionService=await startService('selection-flow'),selectionContext=await contextFor(selectionService,{seed:JSON.stringify({documents:[selectionDoc],active:selectionDoc.key})}),selectionPage=selectionContext.page;
 await selectionPage.getByRole('button',{name:'继续阅读',exact:true}).click();await openOriginal(selectionPage);await selectionPage.locator('[data-source-id="cue-55"]').scrollIntoViewIfNeeded();await expect(selectionPage.locator('[data-source-id="cue-55"]')).toBeVisible();
 await selectionPage.locator('[data-source-id="cue-55"]').evaluate(element=>{const range=document.createRange();range.setStart(element.firstChild,0);range.setEnd(element.firstChild,15);getSelection().removeAllRanges();getSelection().addRange(range);element.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));});
 const understand=selectionPage.getByRole('button',{name:'理解选中文字',exact:true}),translateSelection=selectionPage.getByRole('button',{name:'翻译选中文字',exact:true});
 await understand.focus();await understand.press('Enter');await expect(selectionPage.locator('.ai-workspace h2')).toBeFocused();assert.equal(selectionService.asks.length,0);
 await expect(selectionPage.getByRole('textbox',{name:'问题',exact:true})).toHaveValue(/解释所选原文/);await selectionPage.getByRole('button',{name:'返回所选原文',exact:true}).click();await expect(selectionPage.locator('[data-source-id="cue-55"]')).toBeFocused();
 await translateSelection.click();await expect(selectionPage.locator('.ai-workspace h2')).toBeFocused();await expect(selectionPage.getByRole('textbox',{name:'问题',exact:true})).toHaveValue(/只将所选原文翻译/);assert.equal(selectionService.asks.length,0);
 await selectionPage.getByRole('button',{name:'检查本地 AI 连接',exact:true}).click();await expect(selectionPage.locator('[data-testid=ai-readiness]')).toContainText('已检测到');
 await selectionPage.getByRole('checkbox',{name:/我确认上述范围、提供商与模型/}).check();await selectionPage.getByRole('button',{name:'执行本次任务',exact:true}).click();await expect(selectionPage.getByText('回答已保存。请对照原文核对。',{exact:true})).toBeVisible();await saved(selectionPage);
 const selectedAnswer=(await record(selectionService,selectionDoc.key)).document.ai_answers[0];assert.equal(selectedAnswer.input_snapshot.scope.exact_selection.text,'Original phrase');assert.deepEqual(selectionService.asks[0].segments.map(cue=>cue.id),['cue-55']);assert.match(selectionService.asks[0].question,/只将所选原文翻译/);
 await selectionPage.getByRole('button',{name:'返回所选原文',exact:true}).click();await expect(selectionPage.locator('[data-source-id="cue-55"]')).toBeFocused();await expect(selectionPage.locator('[data-source-id="cue-64"]')).toHaveCount(1);await shot(selectionPage,'selection-return',1360);
 await understand.click();await expect(selectionPage.locator('.ai-workspace h2')).toBeFocused();await expect(selectionPage.getByRole('checkbox',{name:/我确认上述范围、提供商与模型/})).not.toBeChecked();await selectionService.command('mode','hold');await selectionPage.getByRole('checkbox',{name:/我确认上述范围、提供商与模型/}).check();await selectionPage.getByRole('button',{name:'执行本次任务',exact:true}).click();await expect.poll(()=>selectionService.asks.length).toBe(2);
 const stoppedFetch=selectionPage.waitForEvent('requestfailed',request=>request.url().endsWith('/api/ask'));await selectionPage.getByRole('button',{name:'停止并返回所选原文',exact:true}).click();await stoppedFetch;await expect(selectionPage.locator('[data-source-id="cue-55"]')).toBeFocused();await selectionService.command('release');assert.equal((await record(selectionService,selectionDoc.key)).document.ai_answers.length,1);
 const selectionMode=selectionPage.locator('.rw-mode-tabs [aria-selected=true]');await selectionPage.locator('.rw-mode-tabs [data-mode="passages"]').click();
 await selectionPage.locator('[data-source-id="cue-55"]').evaluate(element=>{const range=document.createRange();range.setStart(element.firstChild,0);range.setEnd(element.firstChild,15);getSelection().removeAllRanges();getSelection().addRange(range);element.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));});
 await understand.click();await expect(selectionPage.locator('.ai-workspace h2')).toBeFocused();await selectionPage.getByRole('button',{name:'返回所选原文',exact:true}).click();await expect(selectionPage.locator('.rw-passage .rw-original').filter({has:selectionPage.locator('[data-source-id="cue-55"]')})).toBeFocused();await expect(selectionMode).toHaveAttribute('data-mode','passages');
 await selectionPage.getByRole('button',{name:/^我的内容/}).click();await selectionPage.getByRole('button',{name:'继续阅读',exact:true}).click();await expect(selectionPage.locator('.react-ai-panel')).not.toHaveAttribute('data-open');await expect(selectionPage.getByRole('button',{name:'返回所选原文',exact:true})).toHaveCount(0);assert.equal(selectionService.asks.length,2);
 pass('Selection actions explicitly choose intent, focus the panel, retain exact evidence, return to the original source and abort an active request',{provider:'authored fake',selection:'native browser Range over authored source'});await selectionContext.context.close();contexts.delete(selectionContext.context);await selectionService.close();
 stage='React AI explicit consent, provenance, late source and transient errors';
 const aiService=await startService('ai'),ai=await contextFor(aiService);await openA(ai.page);
 await openBuiltin(ai.page);assert.equal(aiService.asks.length,0);await ai.page.getByRole('button',{name:'检查本地 AI 连接',exact:true}).click();await expect(ai.page.getByTestId('ai-readiness')).toHaveAttribute('data-state','ready');
 const consent=ai.page.getByRole('checkbox',{name:/我确认上述范围、提供商与模型/}),submit=ai.page.getByRole('button',{name:'执行本次任务',exact:true});
 await ai.page.locator('.ai-workspace fieldset label').filter({hasText:/^问题/}).locator('textarea').fill('Explain this authored source');await expect(submit).toBeDisabled();assert.equal(aiService.asks.length,0);
 await consent.check();await ai.page.locator('.ai-workspace').getByLabel('模型',{exact:true}).fill('authored-model');await expect(consent).not.toBeChecked();await expect(submit).toBeDisabled();await consent.check();await submit.click();await expect(ai.page.getByText('回答已保存。请对照原文核对。',{exact:true})).toBeVisible();
 assert.equal(aiService.asks.length,1);assert.equal(aiService.asks[0].consent,true);assert.equal(aiService.asks[0].model,'authored-model');assert.deepEqual(aiService.asks[0].segments,[{id:'cue',text:documentA.segments[0].text}]);await saved(ai.page);
 let answer=(await record(aiService)).document.ai_answers[0];assert.equal(answer.input_snapshot.segments[0].text,documentA.segments[0].text);assert.deepEqual(answer.citations,['cue']);await ai.page.getByRole('button',{name:'查看当时发送的原文依据',exact:true}).click();
 await expect(ai.page.getByRole('dialog',{name:'发送时的原文依据'})).toContainText(documentA.segments[0].text);await ai.page.keyboard.press('Escape');
 await expect(ai.page.locator('.ai-workspace fieldset label').filter({hasText:/^问题/}).locator('textarea')).toHaveValue('Explain this authored source');await aiService.command('mode','hold');await ai.page.locator('.ai-workspace fieldset label').filter({hasText:/^问题/}).locator('textarea').fill('Delayed source A question');await consent.check();await submit.click();await expect.poll(()=>aiService.asks.length).toBe(2);
 const cancelledFetch=ai.page.waitForEvent('requestfailed',request=>request.url().endsWith('/api/ask'));
 await ai.page.getByRole('button',{name:/^我的内容/}).click();await ai.page.locator('.library-page li button').filter({hasText:documentB.title}).first().click();await expect(ai.page.getByRole('heading',{name:documentB.title,exact:true})).toBeVisible();
 await cancelledFetch;await aiService.command('release');await openBuiltin(ai.page);
 await ai.page.getByRole('button',{name:/^阅读记录/}).click();await expect(ai.page.getByText('暂无记录',{exact:true})).toBeVisible();await ai.page.getByRole('button',{name:'本次任务',exact:true}).click();
 assert.equal((await record(aiService,documentB.key)).document.ai_answers?.length||0,0);assert.equal((await record(aiService)).document.ai_answers.length,1);
 await aiService.command('mode','error');await ai.page.getByRole('button',{name:'检查本地 AI 连接',exact:true}).click();await expect(ai.page.getByTestId('ai-readiness')).toHaveAttribute('data-state','ready');await ai.page.locator('.ai-workspace fieldset label').filter({hasText:/^问题/}).locator('textarea').fill('Error details fixture');await consent.check();await submit.click();await expect(ai.page.getByRole('button',{name:'查看本次本机错误详情',exact:true})).toBeVisible();await expect(ai.page.getByText(/AUTHORED_LOCAL_DETAIL/)).toHaveCount(0);await ai.page.getByRole('button',{name:'查看本次本机错误详情',exact:true}).click();await expect(ai.page.getByText(/AUTHORED_LOCAL_DETAIL/)).toBeVisible();assert.ok(!JSON.stringify(await backup(ai.page)).includes('AUTHORED_LOCAL_DETAIL'));await shot(ai.page,'ai-error-details',1360);await shot(ai.page,'ai-error-details',390);
 await ai.page.locator('.react-ai-trigger').click();await openBuiltin(ai.page);await expect(ai.page.getByRole('button',{name:'查看本次本机错误详情',exact:true})).toHaveCount(0);
 pass('React AI uses consent-bound fake provider, preserves citations, rejects late source results and keeps diagnostics transient');
 await ai.context.close();contexts.delete(ai.context);await aiService.close();

 stage='Authored native bridge mock receipts, subtitle encoding and JSON recovery';
 const localService=await startService('local'),local=await contextFor(localService,{seed:null,bridge:true,width:390,allowSourceMediaSave:true}),p=local.page;
 await expect(p.locator('.subtitle-recovery')).toBeHidden();await expect(p.locator('.recovery-entry')).toBeHidden();await expect(p.getByRole('button',{name:'打开音频或视频文件',exact:true})).toBeVisible();await expect(p.locator('.discover > details,.podcast-catalog')).toHaveCount(0);await shot(p,'source-first-home',390);await shot(p,'source-first-home',1360);
 // Real browser picker ownership with a MOCK native bridge; empty selection is not an OS cancel proof.
 const [emptyChooser]=await Promise.all([p.waitForEvent('filechooser'),p.getByRole('button',{name:'打开音频或视频文件',exact:true}).click()]);
 const picking=await p.evaluate(()=>coconutPrepareClose('inspect'));assert.equal(picking.safe,false);assert.equal(picking.flushable,false);assert.equal(await p.evaluate(()=>coconutPrepareUpdate()),false);assert.equal(await p.evaluate(()=>coconutPrepareClose('safe',{id:11,kind:'close',expiresAt:Date.now()+10000})),false);
 await emptyChooser.setFiles([]);await expect.poll(()=>p.evaluate(()=>coconutPrepareClose('inspect').safe)).toBe(true);await expect(p.getByRole('heading',{name:'coconut'})).toBeVisible();assert.equal(await p.locator('audio,video,.reader-workspace').count(),0);pass('Real picker blocks close/update until an empty selection retires its owner',{limitation:'Empty browser selection, not native OS cancel; native lifecycle bridge is a mock'});
 await chooseFile(p,p.getByRole('button',{name:'打开音频或视频文件',exact:true}),{name:'authored-native.wav',mimeType:'audio/wav',buffer:wav()});await expect(p.getByRole('heading',{name:'authored-native.wav',exact:true})).toBeVisible();await saved(p);assert.equal(await p.locator('audio').evaluate(player=>player.paused),true);assert.equal(await p.locator('.rw-cue').count(),0);await expect(p.locator('.rw-project-note,.rw-records,.rw-corrections')).toHaveCount(0);
 await p.getByRole('checkbox',{name:'在这台电脑记住原文件',exact:true}).click();await expect(p.getByRole('checkbox',{name:'在这台电脑记住原文件',exact:true})).toBeChecked();await expect(p.getByText(/已在这台电脑记住原文件/)).toBeVisible();const nativeBefore=await p.evaluate(()=>authoredNativeCalls);assert.equal(nativeBefore.filter(c=>c.kind==='remember').length,1);const nativeOwner=nativeBefore.find(c=>c.kind==='remember').owner;const nativeStatus=await (await fetch(localService.origin+'/api/v1/library')).json();assert.equal(nativeOwner.library,nativeStatus.binding.mediaLibraryIdentity);assert.equal(nativeOwner.epoch,(await record(localService,(await backup(p)).documents[0].key)).identity.lifetime);await noBrowserPrimary(p);
 const imported=(await backup(p)).documents[0],importedRecord=await record(localService,imported.key),seededNative=await seedSavedRecords(localService,importedRecord,{...imported,project_note:'Keep this project note',timestamp_bookmarks:[{id:'native-seeded-bookmark',time:.25,note:'Keep this bookmark'}]});
 // The selected local file is now durably copied before entering the project.
 // Permit only that new local write; ASR, provider downloads, and task submissions remain forbidden.
 const expectedWav=wav();assert.deepEqual(sourceMediaWrites,[{key:imported.key,name:'authored-native.wav',type:'audio/wav',size:expectedWav.length,sha256:createHash('sha256').update(expectedWav).digest('hex')}]);
 const savedMediaUrl=new URL(await p.locator('audio').getAttribute('src'),localService.origin);assert.equal(savedMediaUrl.pathname,'/api/v1/source-media/content');const savedMediaResponse=await fetch(savedMediaUrl);assert.equal(savedMediaResponse.status,200);assert.deepEqual(Buffer.from(await savedMediaResponse.arrayBuffer()),expectedWav);
 await p.reload();await expect(p.locator('.rw-media-only')).toBeVisible();await expect(p.locator('audio')).toHaveCount(1);await expect(p.getByRole('button',{name:'播放原声',exact:true})).toBeVisible();assert.equal(await p.locator('audio').evaluate(player=>player.paused),true);await expect(p.getByText(/已载入原文件/)).toBeVisible();const rawBackup=await backup(p),rawDoc=rawBackup.documents[0];assert.equal(rawDoc.project_note,'Keep this project note');assert.deepEqual(rawDoc.timestamp_bookmarks,seededNative.document.timestamp_bookmarks);assert.ok(!JSON.stringify(rawBackup).includes('authored-native-token'));await p.getByRole('button',{name:'不再记住',exact:true}).click();await expect(p.getByText(/已不再记住原文件/)).toBeVisible();assert.equal(await p.locator('audio').count(),1,'Forget preserves loaded session');
 const closeInspection=await p.evaluate(()=>coconutPrepareClose('inspect'));assert.equal(closeInspection.safe,true);
 await expect(p.locator('.rw-media-only .rw-tools,.react-ai-panel,.rw-tool-nav')).toHaveCount(0);
 await p.getByRole('button',{name:'给本篇添加字幕',exact:true}).click();
 await p.getByRole('button',{name:'粘贴字幕',exact:true}).click();const subtitleDraft=p.getByRole('textbox',{name:'粘贴带完整起止时间的字幕',exact:true});await subtitleDraft.fill('1\n00:00:00,000 --> 00:00:01,000\nUnsaved native close guard');assert.equal(await p.evaluate(()=>coconutPrepareClose('inspect').safe),false);assert.equal(await p.evaluate(()=>coconutPrepareClose('safe',{id:12,kind:'close',expiresAt:Date.now()+10000})),false);await expect(subtitleDraft).toHaveValue(/Unsaved native close guard/);assert.deepEqual(await record(localService,rawDoc.key),seededNative);await subtitleDraft.fill('');await expect.poll(()=>p.evaluate(()=>coconutPrepareClose('inspect').safe)).toBe(true);
 pass('Native bridge MOCK receives persisted owners, remember/resolve/forget receipts and rejects close with dirty draft',{limitation:'Browser-injected mock; no macOS/Electron/native file proof'});
 await p.getByRole('button',{name:'字幕文件',exact:true}).click();
 const encoded=encodingFixtures.find(item=>item.name==='gb18030.srt');await chooseFile(p,p.getByRole('button',{name:'选择字幕文件',exact:true}),{name:encoded.name,mimeType:'application/x-subrip',buffer:bytesFor(encoded)});
 const encodingPicker=p.locator('.local-import-dialog .subtitle-recovery').getByRole('combobox',{name:'原始文件编码',exact:true});
 const chooseEncoding=async name=>{await encodingPicker.click();await p.getByRole('option',{name,exact:true}).click();};
 await expect(encodingPicker).toBeVisible();await expect(p.getByRole('button',{name:'将已核对字幕附加到目标项目',exact:true})).toBeDisabled();await chooseEncoding('GB18030 / GBK（简体中文）');const reviewed=p.getByRole('checkbox',{name:'我已核对文字、编码和诊断，确认加入',exact:true});await reviewed.check();await chooseEncoding('UTF-8');await expect(reviewed).toHaveCount(0);await chooseEncoding('GB18030 / GBK（简体中文）');await expect(reviewed).not.toBeChecked();await reviewed.check();
 // The local text becomes visible before the server acknowledges the import.
 let releaseSubtitle;
 const subtitleReceipt=new Promise(resolve=>{releaseSubtitle=resolve;});
 await p.route(localService.origin+'/api/v1/library/batch',async route=>{await subtitleReceipt;await route.continue();},{times:1});
 try{
  await p.getByRole('button',{name:'将已核对字幕附加到目标项目',exact:true}).click();
  await expect(p.locator('.rw-original')).toContainText('中文测试𠀀');
  await p.setViewportSize({width:320,height:720});
  await expect(p.locator('.save-indicator[data-state=pending]')).toBeVisible();
  await expect(p.getByRole('button',{name:'重试保存',exact:true})).toHaveCount(0);
  await expect(p.getByText('正在保存…',{exact:true}).filter({visible:true})).toHaveCount(1);
 }finally{releaseSubtitle();}
 await saved(p);assert.equal(await p.locator('audio').count(),1);
 const attached=await backup(p);assert.ok(!JSON.stringify(attached).includes('authored-native-token'),'Resolved native token never enters portable backup');assert.equal(attached.documents.length,1);assert.equal(attached.documents[0].key,rawDoc.key);assert.equal(attached.documents[0].project_note,'Keep this project note');assert.deepEqual(attached.documents[0].timestamp_bookmarks,rawDoc.timestamp_bookmarks);assert.deepEqual(attached.documents[0].local_media_source,rawDoc.local_media_source);assert.equal(attached.documents[0].segments[0].text,'中文测试𠀀\n第二行');await shot(p,'attached-subtitle',390);
 assert.equal(await p.evaluate(()=>coconutPrepareClose('safe',{id:13,kind:'close',expiresAt:Date.now()+10000})),true);await expect.poll(()=>p.evaluate(()=>authoredNativeCalls.filter(c=>c.kind==='release').map(c=>c.token))).toEqual(['authored-native-token']);assert.equal(await p.locator('#react-root').evaluate(node=>node.inert),true);assert.equal(await p.evaluate(()=>coconutPrepareClose('release',{id:13,kind:'close',expiresAt:Date.now()+10000})),true);
 const restoreService=await startService('restore'),restored=await contextFor(restoreService,{seed:null,width:390});await openSettings(restored.page);await expect(restored.page.locator('.recovery-entry')).toBeVisible();await chooseFile(restored.page,restored.page.getByRole('button',{name:'恢复书架备份',exact:true}),{name:'authored-backup.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(attached))});await expect(restored.page.getByText('备份内容已恢复并保存。',{exact:true})).toBeVisible();await saved(restored.page);const recovered=await backup(restored.page);assert.deepEqual(recovered.documents,attached.documents);await restored.page.reload();await restored.page.getByRole('button',{name:/^我的内容/}).click();await restored.page.locator('.library-page li button').filter({hasText:rawDoc.title}).first().click();await expect(restored.page.getByRole('heading',{name:rawDoc.title,exact:true})).toBeVisible();await expect(restored.page.locator('.rw-original')).toContainText('中文测试𠀀');await expect(restored.page.getByRole('textbox',{name:'项目笔记',exact:true})).toHaveCount(0);const restoredRecord=await record(restoreService,rawDoc.key);assert.equal(restoredRecord.document.project_note,'Keep this project note');assert.deepEqual(restoredRecord.document.timestamp_bookmarks,rawDoc.timestamp_bookmarks);assert.equal(await restored.page.locator('audio').count(),0,'JSON does not serialize a native session URL');
 pass('Real GB18030 bytes require renewed review; attach preserves raw project identity and JSON recovery reload');
 assert.deepEqual(localService.asks,[],'Recovery/native flow never invokes inference');
 assert.deepEqual(errors,[]);assert.deepEqual(blocked,[]);assert.deepEqual(forbidden,[],'No ASR, provider download, or task submission; only the explicitly selected local audio was saved');assert.equal(sourceMediaWrites.length,1);
 await writeFile(path.join(output,'react-production-matrix.json'),JSON.stringify({status:'passed',checks,boundaries:['fake provider','fake source acquisition in companion smoke','native bridge mock','no upstream/ASR/model/Mac verification'],errors,blocked,forbidden},null,2));
 console.log('PASS production React authored matrix');
}catch(error){await writeFile(path.join(output,'react-production-matrix-failure.json'),JSON.stringify({stage,message:error.message,stack:error.stack,checks,errors,blocked,forbidden},null,2));throw error;}
finally{for(const context of contexts)await context.close().catch(()=>{});await browser?.close();for(const service of [...services])await service.close();await rm(root,{recursive:true,force:true});}
