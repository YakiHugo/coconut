import test from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import {createRequire} from 'node:module';
import {build} from 'esbuild';
import {notebookSources} from './helpers/notebook-source-fixtures.mjs';
const require=createRequire(import.meta.url),C=require('../reader/core.js');
const app=await build({entryPoints:['frontend/app/main.tsx'],bundle:true,format:'iife',platform:'browser',target:['es2022'],minify:true,define:{'process.env.NODE_ENV':'"production"'},outdir:'reader',write:false});
const script=app.outputFiles.find(file=>file.path.endsWith('.js')).text,page=await readFile('reader/index.html','utf8');
const sources=await Promise.all([...page.matchAll(/<script src="([^"]+)"/g)].map(match=>match[1].split('?')[0]).filter(name=>name!=='react-app.js').map(name=>readFile('reader/'+name,'utf8')));
const defaults='coconut-reading-view-defaults-v1';
const wait=async check=>{for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}assert.ok(check(),'UI did not settle');};
const button=(w,text)=>[...w.document.querySelectorAll('button')].find(node=>node.textContent===text);
const input=(w,node,value)=>{Object.getOwnPropertyDescriptor(node.tagName==='TEXTAREA'?w.HTMLTextAreaElement.prototype:w.HTMLInputElement.prototype,'value').set.call(node,value);node.dispatchEvent(new w.Event('input',{bubbles:true}));};
async function setup(fixtures=notebookSources(C)){const w=new Window({url:'http://localhost/'});w.document.body.innerHTML='<div id="react-root"></div>';Object.defineProperty(w,'crypto',{value:webcrypto});w.structuredClone=structuredClone;w.HTMLElement.prototype.scrollIntoView=()=>{};let plays=0;w.HTMLMediaElement.prototype.play=async()=>{plays++;};w.HTMLMediaElement.prototype.pause=()=>{};
 w.localStorage.setItem('coconut-reader-v1',JSON.stringify({documents:fixtures.documents,active:fixtures.long.key}));const view=JSON.stringify({version:1,views:fixtures.documents.filter(doc=>doc.segments.length).map(doc=>[doc.key,'cue-3','summary'])});w.localStorage.setItem(defaults,view);
 w.fetch=async path=>{assert.equal(path,'api/health','No publisher, AI, or ASR requests');return {ok:true,json:async()=>({})};};for(const code of sources)w.eval(code);const adapter=w.CoconutLibraryStore.createLegacyAdapter({getStorage:()=>w.localStorage,validate:w.Coconut.validate}),loaded=adapter.load();w.CoconutStorageProvider={initialize:async()=>({ok:true,adapter,loaded})};w.eval(script);await wait(()=>w.document.querySelector('.app-brand'));return {w,fixtures,view,plays:()=>plays,loaded};}
async function notebook(w,query){[...w.document.querySelectorAll('.app-sidebar nav button')].find(node=>node.textContent.startsWith('我的内容')).click();await wait(()=>w.document.querySelector('#library-query'));button(w,'笔记与摘录').click();input(w,w.document.querySelector('#library-query'),query);await wait(()=>w.document.querySelector('[data-notebook-source]'));}

test('production notebook opens cue 80 in the continuous source, preserves return/query/selection',async()=>{const {w,view,plays}=await setup();try{
 await notebook(w,'Needle cue note');w.document.querySelector('.library-page input[type=checkbox]').click();button(w,'打开来源').click();await wait(()=>w.document.activeElement?.dataset.sourceId==='cue-80');
 assert.equal(w.document.querySelector('.rw-current').dataset.cueId,'cue-80');assert.equal(w.document.querySelector('[data-cue-id="cue-80"] textarea'),null);assert.equal(w.document.querySelector('.rw-records'),null);assert.equal(w.document.querySelector('[role=tab][aria-selected=true]').dataset.mode,'transcript');assert.deepEqual(JSON.parse(w.localStorage.getItem(defaults)).views.sort(),JSON.parse(view).views.sort());assert.equal(plays(),0);
 for(let attempt=0;attempt<2;attempt++){await notebook(w,'Needle cue note');await wait(()=>w.document.activeElement?.hasAttribute('data-notebook-source'));assert.equal(w.document.querySelector('#library-query').value,'Needle cue note');assert.equal(w.document.querySelector('.library-page input[type=checkbox]').checked,true);button(w,'打开来源').click();await wait(()=>w.document.activeElement?.dataset.sourceId==='cue-80');}
 await notebook(w,'Needle cue note');button(w,'内容').click();input(w,w.document.querySelector('#library-query'),'Notebook authored long source');await wait(()=>[...w.document.querySelectorAll('.library-page li button')].find(node=>node.textContent.startsWith('Notebook authored long source')));[...w.document.querySelectorAll('.library-page li button')].find(node=>node.textContent.startsWith('Notebook authored long source')).click();await wait(()=>w.document.querySelector('.rw-summary'));assert.equal(w.document.querySelector('[role=tab][aria-selected=true]').dataset.mode,'summary');assert.deepEqual(JSON.parse(w.localStorage.getItem(defaults)).views.sort(),JSON.parse(view).views.sort());assert.equal(plays(),0);
 }finally{await w.happyDOM.close();}});

test('production exact source targets preserve current/stale/missing/reordered histories without guessing',async()=>{const {w,fixtures,view}=await setup();try{
 for(const doc of fixtures.excerpts){const kind=doc.key.slice('notebook-'.length),historical=JSON.stringify(doc.exact_excerpts);await notebook(w,'Needle '+kind+' excerpt');button(w,'打开来源').click();if(kind==='current'||kind==='stale'){await wait(()=>w.document.activeElement?.dataset.sourceId==='cue-80');assert.equal(w.document.querySelector('.rw-current').dataset.cueId,'cue-80');assert.match(w.document.querySelector('.reader-workspace > [role=status]').textContent,kind==='stale'?/来源已更新/:/当前原文/);}else{await wait(()=>w.document.activeElement?.classList.contains('reader-workspace'));assert.match(w.document.querySelector('.reader-workspace > [role=status]').textContent,/未猜测当前原文/);assert.equal(w.document.querySelector('.rw-cues .rw-current[data-cue-id="cue-80"]'),null);}
 assert.equal(JSON.stringify(JSON.parse(w.localStorage.getItem('coconut-reader-v1')).documents.find(item=>item.key===doc.key).exact_excerpts),historical);assert.deepEqual(JSON.parse(w.localStorage.getItem(defaults)).views.sort(),JSON.parse(view).views.sort());
 }
 }finally{await w.happyDOM.close();}});

test('production opens transcript-free bookmark and project note without loading or playing media',async()=>{const {w,plays}=await setup();try{await notebook(w,'Needle bookmark');button(w,'打开来源').click();await wait(()=>w.document.activeElement?.classList.contains('reader-workspace'));assert.equal(w.document.querySelector('[data-bookmark-id]'),null);assert.match(w.document.querySelector('.reader-workspace > [role=status]').textContent,/01:15.*原声尚未载入/);assert.equal(w.document.querySelector('audio'),null);await notebook(w,'Needle project note');button(w,'打开来源').click();await wait(()=>w.document.activeElement?.classList.contains('reader-workspace'));assert.match(w.document.querySelector('.reader-workspace > [role=status]').textContent,/项目笔记/);assert.equal(w.document.querySelector('[aria-label="项目笔记"]'),null);assert.equal(plays(),0);}finally{await w.happyDOM.close();}});

test('source admission rejects stale result identity, forged captures and dirty navigation without modifying saved content',async()=>{const bundled=await build({stdin:{contents:"export {openNotebookSource} from './frontend/app/notebook-source';export {createAppStore} from './frontend/app/store';",loader:'ts',resolveDir:process.cwd()},bundle:true,platform:'node',format:'esm',write:false});const {openNotebookSource,createAppStore}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].contents).toString('base64'));const previous=globalThis.window;globalThis.window={Coconut:C};try{const {long}=notebookSources(C);const pipeline={status:()=>({status:'saved',unsaved:0}),subscribe:()=>()=>{},preflightDocuments:()=>({ok:true}),queueDocument:()=>({accepted:true,committed:Promise.resolve({ok:true})})};const store=createAppStore({documents:[long],active:long.key,validate:C.validate,project:require('../reader/canonical-library.js').project,createPipeline:()=>pipeline});store.navigate('library');const capture=C.libraryCaptures(store.getSnapshot().documents)[0];store.setDirty(true);assert.equal(openNotebookSource(store,capture,1),null);assert.equal(store.getSnapshot().workspace,'library');store.setDirty(false);const changed={...long,notes:{'cue-80':'Changed note'}};assert.equal(await store.commitDocument(changed,{key:long.key,revision:0}),true);assert.equal(openNotebookSource(store,capture,2),null);assert.equal(store.getSnapshot().workspace,'library');const fresh=C.libraryCaptures(store.getSnapshot().documents)[0];assert.equal(openNotebookSource(store,{...fresh},3),null,'cloning IDs cannot forge ownership');const request=openNotebookSource(store,fresh,4);assert.equal(request.source.target.cueId,'cue-80');assert.equal(request.source.document,store.getDocument(long.key));assert.equal(request.revision,1);assert.equal(store.getSnapshot().workspace,'read');store.dispose();}finally{globalThis.window=previous;}});


test('production rejects a notebook search row changed before its click',async()=>{const {w,loaded}=await setup();try{await notebook(w,'Needle cue note');const original=loaded.documents.find(doc=>doc.key==='notebook-long');original.notes['cue-80']='Changed after completed search';button(w,'打开来源').click();await wait(()=>w.document.body.textContent.includes('记录或来源已变化'));assert.ok(w.document.querySelector('.library-page'));assert.equal(w.document.querySelector('.reader-workspace'),null);assert.equal(original.notes['cue-80'],'Changed after completed search');}finally{await w.happyDOM.close();}});

async function library(w) {
    [...w.document.querySelectorAll('.app-sidebar nav button')].find(node => node.textContent.startsWith('我的内容')).click();
    await wait(() => w.document.querySelector('#library-query'));
    return w.document.querySelector('#library-query');
}
async function chooseScope(w, name) {
    const trigger = w.document.querySelector('.library-page .rw-choice > button');
    trigger.click();
    await wait(() => w.document.querySelector('.library-page [role=option]'));
    [...w.document.querySelectorAll('.library-page [role=option]')].find(node => node.textContent.startsWith(name)).click();
    await wait(() => trigger.textContent.includes(name));
}

test('shelf shows real timed source matches, opens the selected cue and preserves the shelf query', async () => {
    const {long} = notebookSources(C);
    for (const index of [4, 79, 82, 88]) long.segments[index].text = index === 4 ? 'Original comet and COMET.' : 'A comet over number ' + index;
    const {w, plays} = await setup({long, documents:[long]});
    try {
        const search = await library(w);
        input(w, search, ' comet ');
        await wait(() => w.document.querySelector('.library-empty'));
        await chooseScope(w, '原文全文');
        await wait(() => w.document.querySelectorAll('.library-match').length === 3);
        const [first, second] = w.document.querySelectorAll('.library-match');
        assert.match(first.textContent, /原文匹配 5 次/);
        assert.match(first.textContent, /00:04.*Original comet and COMET/);
        assert.equal(first.querySelector('mark').textContent, 'comet');
        assert.match(second.textContent, /01:19.*number 79/);
        assert.equal(w.document.querySelector('.resume-entry'), null);
        second.click();
        await wait(() => w.document.querySelector('.rw-current')?.dataset.cueId === 'cue-79');
        assert.equal(w.document.querySelector('.rw-search-panel input').value, 'comet');
        assert.equal(w.document.querySelector('.rw-search-panel').hidden, false);
        const restored = await library(w);
        assert.equal(restored.value, ' comet ');
        assert.equal(w.document.querySelectorAll('.library-match').length, 3);
        input(w, restored, 'source 78. A comet');
        await wait(() => w.document.querySelector('.library-match mark')?.textContent === 'source 78. A comet');
        assert.match(w.document.querySelector('.library-match').textContent, /原文匹配 1 次.*01:18/);
        w.document.querySelector('.library-match').click();
        await wait(() => w.document.querySelector('.rw-current')?.dataset.cueId === 'cue-78');
        assert.equal(plays(), 0);
    } finally { await w.happyDOM.close(); }
});

test('shelf scopes show the matching field without a false source count', async () => {
    const fixtures = notebookSources(C);
    const cue = fixtures.long.segments[80];
    cue.translations = {fr:{text:'Un bonjour, bonjour !',source_text:cue.text,provider:'manual',source_language:'en'}};
    const {w} = await setup(fixtures);
    try {
        const search = await library(w);
        input(w, search, 'long source');
        await wait(() => w.document.querySelector('.library-match mark'));
        assert.equal(w.document.querySelector('.library-match mark').textContent, 'long source');
        assert.doesNotMatch(w.document.querySelector('.library-match').textContent, /Authored notebook source 0/);
        await chooseScope(w, '笔记');
        input(w, search, 'Needle cue note');
        const result = () => w.document.querySelector('.library-match')?.textContent || '';
        await wait(() => result().includes('片段笔记'));
        assert.match(result(), /01:20.*Needle cue note/);
        assert.doesNotMatch(result(), /原文匹配/);
        input(w, search, 'Needle missing excerpt');
        await wait(() => result().includes('摘录笔记'));
        await chooseScope(w, '译文');
        input(w, search, 'bonjour');
        await wait(() => result().includes('译文匹配 2 次'));
        assert.match(result(), /01:20.*fr.*bonjour/);
        w.document.querySelector('.library-match').click();
        await wait(() => w.document.querySelector('.rw-current')?.dataset.cueId === 'cue-80');
        assert.equal(w.document.querySelector('.rw-search-panel').hidden, true);
    } finally { await w.happyDOM.close(); }
});

test('shelf management keeps backup selections across filters and leaves undo available outside management', async () => {
    const {w, fixtures} = await setup();
    try {
        const search = await library(w);
        const query = selector => w.document.querySelector('.library-page ' + selector);
        const selected = () => query('[aria-label="选择备份 ' + fixtures.long.title + '"]');
        assert.ok(query('.resume-entry'));
        assert.equal(selected(), null);
        assert.equal(button(w, '移除'), undefined);
        assert.equal(button(w, '导出所选篇目 JSON'), undefined);
        button(w, '管理').click();
        await wait(() => selected());
        assert.equal(query('.resume-entry'), null);
        assert.equal(button(w, '导出所选篇目 JSON').disabled, true);
        selected().click();
        await wait(() => !button(w, '导出所选篇目 JSON').disabled);
        input(w, search, fixtures.audio.title);
        await wait(() => !selected() && query('.library-match'));
        assert.match(query('.library-backup').textContent, /已选 1 篇/);
        button(w, '移除').click();
        await wait(() => button(w, '确认移除'));
        button(w, '确认移除').click();
        await wait(() => button(w, '撤销最近移除'));
        button(w, '完成').click();
        await wait(() => !button(w, '导出所选篇目 JSON'));
        button(w, '撤销最近移除').click();
        await wait(() => query('.library-match'));
        assert.equal(button(w, '移除'), undefined);
        input(w, search, '');
        button(w, '管理').click();
        await wait(() => selected()?.checked);
    } finally { await w.happyDOM.close(); }
});

test('shelf note hits use notebook ownership for missing historical sources and audio bookmarks', async () => {
    const {w, plays} = await setup();
    try {
        const search = await library(w);
        await chooseScope(w, '笔记');
        input(w, search, 'Needle missing excerpt');
        await wait(() => w.document.querySelector('.library-match'));
        w.document.querySelector('.library-match').click();
        await wait(() => w.document.querySelector('.reader-workspace > [role=status]')?.textContent.includes('未猜测当前原文'));
        const restored = await library(w);
        input(w, restored, 'Needle bookmark');
        await wait(() => w.document.querySelector('.library-match')?.textContent.includes('时间书签'));
        assert.match(w.document.querySelector('.library-match').textContent, /01:15/);
        w.document.querySelector('.library-match').click();
        await wait(() => w.document.querySelector('.reader-workspace > [role=status]')?.textContent.includes('01:15'));
        assert.equal(plays(), 0);
    } finally { await w.happyDOM.close(); }
});
