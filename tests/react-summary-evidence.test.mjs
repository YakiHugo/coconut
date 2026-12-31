/** Production React, authored 10k-cue history; structural bounds, not browser timings. */
import test from 'node:test';import assert from 'node:assert/strict';import {build} from 'esbuild';import {mkdtemp,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {createRequire} from 'node:module';import {Window} from 'happy-dom';
const require=createRequire(import.meta.url),C=require('../reader/core.js'),S=require('../reader/summary.js');
test('summary history continuously renders opened evidence, retains exact order and full export, and resets replacement answers',async()=>{
 const win=new Window(),temp=await mkdtemp(join(tmpdir(),'summary-evidence-')),previous={};for(const name of ['window','document','navigator','HTMLElement','Element','Node','Event']){previous[name]=Object.getOwnPropertyDescriptor(globalThis,name);Object.defineProperty(globalThis,name,{value:win[name]||win,configurable:true,writable:true});}win.Coconut=C;
 const bundled=await build({stdin:{contents:"export {ReaderSummary} from './frontend/reader-workspace/summary';export {createRoot} from 'react-dom/client';export {createElement} from 'react';export {flushSync} from 'react-dom';",resolveDir:process.cwd(),loader:'tsx'},bundle:true,platform:'node',format:'cjs',write:false,define:{'process.env.NODE_ENV':'"production"'}});await writeFile(join(temp,'ui.cjs'),bundled.outputFiles[0].contents);
 const {ReaderSummary,createRoot,createElement,flushSync}=require(join(temp,'ui.cjs')),host=win.document.createElement('div');win.document.body.append(host);const root=createRoot(host);
 const doc={...C.validate({title:'Authored large summary',segments:Array.from({length:10000},(_,i)=>({id:'source-'+i,start:i,end:i+1,text:'Historical source '+i+'.'}))}),key:'authored-summary'},plan=S.plan(doc),job=S.create(plan,'codex');let answer;while(!answer){const request=S.request(plan,job);answer=S.accept(plan,job,{answer:'Authored historical summary',citations:[request.segments.at(-1).id]});}doc.ai_answers=[answer];const before=JSON.stringify(doc);let navigated=null,artifact=null;
 const createURL=URL.createObjectURL,revokeURL=URL.revokeObjectURL;URL.createObjectURL=blob=>{artifact=blob;return 'blob:authored-summary';};URL.revokeObjectURL=()=>{};
 const render=()=>flushSync(()=>root.render(createElement(ReaderSummary,{doc,onNavigate:id=>{navigated=id;},onReturn:()=>{}}))),settle=()=>new Promise(resolve=>setTimeout(resolve,0)),button=text=>[...host.querySelectorAll('button')].find(node=>node.textContent===text),click=text=>flushSync(()=>button(text).click()),trigger=()=>host.querySelector('.rw-summary-evidence-trigger'),dialog=()=>host.querySelector('.rw-summary-evidence dialog'),openEvidence=async()=>{trigger().focus();flushSync(()=>trigger().click());await settle();},closeEvidence=async()=>{flushSync(()=>dialog().querySelector('button').click());await settle();},ids=()=>[...host.querySelectorAll('[data-summary-evidence-id]')].map(node=>node.dataset.summaryEvidenceId);
 try{render();await settle();assert.equal(host.querySelector('details'),null);assert.equal(dialog().open,false);assert.deepEqual(ids(),[]);assert.ok(host.querySelectorAll('*').length<200);await openEvidence();assert.equal(dialog().open,true);assert.deepEqual(ids(),doc.segments.map(cue=>cue.id));assert.equal(host.querySelector('[aria-label="摘要原文依据分页"]'),null);await closeEvidence();assert.equal(dialog().open,false);assert.equal(win.document.activeElement,trigger());assert.deepEqual(ids(),[]);await openEvidence();assert.equal(ids()[0],'source-0');
 const citation=host.querySelector('nav[aria-label="摘要引用"] button');flushSync(()=>citation.click());assert.ok(answer.citations.includes(navigated));click('导出这份摘要');assert.equal(await artifact.text(),C.summaryMarkdown(doc,answer));assert.match(await artifact.text(),/Historical source 9999/);assert.equal(JSON.stringify(doc),before,'view navigation never mutates historical evidence');
 doc.ai_answers=[{...answer,answer:'Replacement summary',input_snapshot:{...answer.input_snapshot,segments:answer.input_snapshot.segments.slice(0,3)}}];render();await settle();assert.equal(dialog().open,false);assert.deepEqual(ids(),[]);await openEvidence();assert.deepEqual(ids(),['source-0','source-1','source-2']);doc.ai_answers=[answer];render();await settle();assert.deepEqual(ids(),[],'returning to an old answer cannot revive its retired page');await openEvidence();assert.equal(ids()[0],'source-0');
 // Answer replacement must mount a fresh closed dialog and ignore late events from the retired one.
 await closeEvidence();const retired=dialog();
 doc.ai_answers=[{...answer,answer:'Replacement during dialog close'}];render();await settle();
 assert.notEqual(dialog(),retired,'answer replacement owns a fresh dialog');assert.equal(dialog().open,false);
 flushSync(()=>retired.dispatchEvent(new win.Event('close')));await settle();
 assert.equal(dialog().open,false,'retired dialog event cannot open replacement evidence');assert.deepEqual(ids(),[]);
 await openEvidence();assert.equal(ids()[0],'source-0','replacement requires its own explicit opening');
 flushSync(()=>dialog().dispatchEvent(new win.Event('cancel',{cancelable:true})));await settle();assert.equal(dialog().open,false);assert.equal(win.document.activeElement,trigger());
 // Imported text can include forged IDs, HTML, or links dressed as real references.
 const mixed={...answer,answer:'## 发现\n- **结论 [source-0]** [absent] [source-2]\n- [source-0](https://example.invalid/) <img src=x>',citations:['source-0','absent']};
 doc.ai_answers=[mixed];render();
 const body=()=>host.querySelector('.rw-summary-body'),references=()=>host.querySelector('nav[aria-label="摘要引用"]');
 assert.equal(body().querySelector('img,a'),null);
 assert.equal(body().querySelectorAll('button').length,1);
 flushSync(()=>body().querySelector('button').click());assert.equal(navigated,'source-0');
 const original=doc.segments;
 doc.segments=[{...original[0],text:'Later replacement text'},...original.slice(1)];
 doc.ai_answers=[{...mixed}];render();
 assert.equal(body().querySelector('button'),null);
 assert.equal(references().querySelector('button'),null);
 assert.match(references().textContent,/Historical source 0/);assert.doesNotMatch(references().textContent,/Later replacement text/);
 doc.segments=original;
 doc.ai_answers=[{...mixed,input_snapshot:undefined}];render();await settle();
 assert.equal(body().querySelector('button'),null);assert.doesNotMatch(references().textContent,/Historical source 0/);
 await openEvidence();assert.match(dialog().textContent,/未保存完整发送原文/);assert.deepEqual(ids(),[]);
 }finally{flushSync(()=>root.unmount());URL.createObjectURL=createURL;URL.revokeObjectURL=revokeURL;for(const name of Object.keys(previous)){if(previous[name])Object.defineProperty(globalThis,name,previous[name]);else delete globalThis[name];}await win.happyDOM.close();await rm(temp,{recursive:true,force:true});}
});
