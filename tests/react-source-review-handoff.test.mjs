import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {Window} from 'happy-dom';

const panel=await build({stdin:{contents:`
 import React from 'react';
 import {createRoot} from 'react-dom/client';
 import {SourceJobsPanel} from './frontend/app/source-jobs-panel';
 import {TranscriptReviewPanel} from './frontend/app/transcript-review-panel';
 const root=createRoot(document.getElementById('target'));
 window.mount=()=>root.render(<>
  <SourceJobsPanel store={window.store} currentKey="one" onTasksChange={()=>{}}/>
  <TranscriptReviewPanel store={window.store} documentKey="one"/>
 </>);
 window.unmount=()=>root.unmount();`,resolveDir:process.cwd(),loader:'tsx'},
 bundle:true,format:'iife',write:false,define:{'process.env.NODE_ENV':'"production"'}});
const until=async predicate=>{for(let i=0;i<200;i++){if(predicate())return;await delay(5);}assert.ok(predicate());};
async function mount(t,reviewHandoff){
 const w=new Window({url:'http://localhost'});
 w.document.body.innerHTML='<div id="target"></div>';
 w.IntersectionObserver=undefined;
 w.EventSource=undefined;
 w.CoconutClientCapabilities={allows:()=>true,identity:()=> 'client',generation:1,current:{libraryId:'library'}};
 const doc={key:'one',title:'Authored',source_url:'https://www.youtube.com/watch?v=abcdefghijk',
  source_workflow_job:'published',segments:[{id:'a',start:0,end:1,text:'Authored sentence.'}]};
 let loads=0;
 const job={id:'published',documentKey:'one',kind:'captions',state:'ready',automatic:true,
  documentRevision:2,readingReviewProvider:'kimi',reviewHandoff};
 const review={id:job.id,documentKey:'one',kind:'reading',provider:'kimi',state:'interrupted',phase:'interrupted'};
 w.store={getDocument:()=>doc,getMedia:()=>null,getSnapshot:()=>({dirty:false,save:{unsaved:0}}),
  refreshDocument:async()=>{loads++;return true;},flush:async()=>({ok:true})};
 const posts=[],gets=[];
 w.fetch=async(url,options)=>{
  if(options?.method==='POST'){
   posts.push(url);
   return Response.json({job:{...review,state:'queued',phase:'queued'}});
  }
  gets.push(url);
  if(url==='api/v1/source-jobs?key=one')return Response.json({jobs:[job]});
  if(url==='/api/v1/transcript-review/capabilities')return Response.json({reading:true,defaultProvider:'codex'});
  if(url==='/api/v1/transcript-review/jobs?key=one')return Response.json({jobs:reviewHandoff?.state==='submitted'?[review]:[]});
  throw Error('Unexpected request '+url);
 };
 t.after(async()=>{w.unmount();await w.happyDOM.close();});
 w.eval(panel.outputFiles[0].text);w.mount();
 await until(()=>loads&&w.document.body.textContent.includes('作者字幕'));
 return {w,posts,gets};
}

test('a fresh browser discovers the server review and resumes only on explicit action',async t=>{
 const {w,posts}=await mount(t,{state:'submitted',error:null});
 const resume=()=>[...w.document.querySelectorAll('button')].find(button=>button.textContent==='继续原校对任务');
 await until(()=>resume());
 assert.ok(w.document.body.textContent.includes('校对已中断'));
 assert.deepEqual(posts,[]);
 resume().click();
 await until(()=>posts.length);
 assert.deepEqual(posts,['/api/v1/transcript-review/jobs/published/retry']);
});
test('failed review handoff is visible without a new model request',async t=>{
 const {w,posts}=await mount(t,{state:'failed',error:'原稿已变化，请重新确认精校'});
 await until(()=>w.sessionStorage.getItem('coconut-reading-review-error:one'));
 assert.equal(w.sessionStorage.getItem('coconut-reading-review-error:one'),'原稿已变化，请重新确认精校');
 assert.deepEqual(posts,[]);
});
test('historical published manuscripts without a handoff do not get submitted on reopen',async t=>{
 const {w,posts,gets}=await mount(t,undefined);
 w.mount();await delay(20);
 assert.deepEqual(posts,[]);
 assert.ok(!gets.some(url=>url.includes('transcript-review')));
});
