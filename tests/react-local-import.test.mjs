import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Window} from 'happy-dom';
import {build} from 'esbuild';

const bundle=await build({
    stdin:{contents:`
        import React,{useSyncExternalStore} from 'react';
        import {createRoot} from 'react-dom/client';
        import {Discover} from './frontend/app/discover';
        import {ProjectSubtitleImport} from './frontend/app/local-import';
        import {ToastProvider} from './frontend/app/toast';
        import {createAppStore} from './frontend/app/store';
        window.makeStore=createAppStore;
        function App(){
            const store=window.store,state=useSyncExternalStore(store.subscribe,store.getSnapshot);
            const doc=store.getDocument();
            if(state.workspace==='discover')return <ToastProvider><Discover store={store}/></ToastProvider>;
            return doc?.project_kind==='audio_only'?<ProjectSubtitleImport store={store} documentKey={doc.key}/>:<article>{doc?.title}</article>;
        }
        const root=createRoot(document.getElementById('root'));
        window.mount=()=>root.render(<App/>);
        window.unmount=()=>root.unmount();
    `,loader:'tsx',resolveDir:process.cwd()},
    bundle:true,write:false,platform:'browser',format:'iife',define:{'process.env.NODE_ENV':'"production"'}
});
const domain=await Promise.all(['summary','core','canonical-library'].map(name=>readFile('reader/'+name+'.js','utf8')));
const wait=async check=>{
    for(let n=0;n<150;n++){if(check())return;await new Promise(resolve=>setTimeout(resolve,5));}
    assert.ok(check(),'import view did not settle');
};
const words='1\n00:00:01,000 --> 00:00:02,000\nA test line.\n';
const suffix='.local-import-dialog';
async function mount(t,{failFirst=false}={}){
    const w=new Window({url:'http://localhost/'}),doc=w.document;
    doc.body.innerHTML='<div id="root"></div>';
    Object.defineProperty(w,'crypto',{value:webcrypto});
    Object.assign(w,{TextEncoder,TextDecoder,structuredClone,File});
    for(const code of domain)w.eval(code);
    w.eval(bundle.outputFiles[0].text);
    const writes=[];
    w.fetch=async(url,init)=>{
        assert.match(url,/^api\/v1\/source-media\?/);
        writes.push({url,body:init.body});
        if(failFirst&&writes.length===1)return Response.json({error:'磁盘空间不足'},{status:503});
        return Response.json({media:{protocolVersion:1,binding:'a'.repeat(64),sha256:'b'.repeat(64),size:8,type:'audio/mp4',name:'test.m4a',kind:'audio'}});
    };
    const store=w.store=w.makeStore({
        documents:[],active:null,validate:w.Coconut.validate,project:w.CoconutCanonicalLibrary.project,
        createPipeline:()=>({status:()=>({status:'saved',unsaved:0}),preflightDocuments:()=>({ok:true}),
            queueDocument:()=>({committed:Promise.resolve({ok:true})}),subscribe:()=>()=>{},flush:async()=>({ok:true})})
    });
    w.mount();
    t.after(async()=>{w.unmount();await w.happyDOM.close();});
    const find=selector=>doc.querySelector(selector);
    const button=text=>[...doc.querySelectorAll('button')].find(el=>el.textContent.trim()===text);
    const click=async text=>{await wait(()=>button(text)&&!button(text).disabled);button(text).click();};
    const choose=async(text,files)=>{
        await click(text);
        const input=find(suffix+' input[type=file]');
        Object.defineProperty(input,'files',{value:files,configurable:true});
        input.dispatchEvent(new w.Event('change',{bubbles:true}));
    };
    await click('导入本地文件');
    await wait(()=>find('dialog[open] '+suffix));
    return {store,find,button,click,w,choose,writes};
}

test('one matching file offers only reassociation or a new project, and closing leaves the original untouched',async t=>{
    const {store,find,button,click,choose,writes}=await mount(t);
    const sameFile=()=>new File(['authored'],'test.m4a',{type:'audio/mp4',lastModified:123456789});
    const first=sameFile(),second=sameFile();
    await choose('选择音频或视频',[first]);
    await wait(()=>button('添加字幕')&&store.closeSnapshot().safe);
    const original=store.getDocument(),media=store.getMedia(original.key);
    const reopen=async()=>{
        if(store.getSnapshot().workspace==='read')store.navigate('discover');
        await click('导入本地文件');
        await choose('选择音频或视频',[second]);
        await wait(()=>button('关联到已有项目'));
    };
    await reopen();
    assert.equal(find(suffix+' [aria-label="导入方式"]'),null);
    assert.deepEqual([...find(suffix).querySelectorAll('button')].map(el=>el.textContent.trim()).sort(),
        ['关联到已有项目','新建独立项目'].sort());
    assert.equal(store.closeSnapshot().safe,false);
    assert.equal(writes.length,1);
    find('dialog .rw-dialog-heading button').click();
    await wait(()=>!find('dialog')&&store.closeSnapshot().safe);
    assert.equal(store.getSnapshot().workspace,'discover');
    assert.equal(store.getSnapshot().documents.length,1);
    assert.equal(store.getDocument(original.key),original);
    assert.equal(store.getMedia(original.key),media);
    assert.equal(store.getFile(original.key),first);
    assert.equal(writes.length,1);

    await reopen();
    await click('关联到已有项目');
    await wait(()=>button('添加字幕')&&store.closeSnapshot().safe);
    assert.equal(store.getDocument(),original);
    assert.equal(store.getSnapshot().documents.length,1);
    assert.equal(store.getFile(original.key),second);
    assert.equal(writes.length,2);
    assert.equal(writes[1].url,writes[0].url);

    const linked=store.getMedia(original.key);
    await reopen();
    await click('新建独立项目');
    await wait(()=>button('添加字幕')&&store.closeSnapshot().safe);
    assert.notEqual(store.getDocument().key,original.key);
    assert.equal(store.getSnapshot().documents.length,2);
    assert.equal(store.getMedia(original.key),linked);
    assert.equal(writes.length,3);
    assert.notEqual(writes[2].url,writes[1].url);

    // Once two projects share the sample, linking needs an explicit choice.
    await reopen();
    assert.ok(button('关联到已有项目').disabled);
    assert.equal(writes.length,3);
    find('.import-match input[type=radio]').click();
    await click('关联到已有项目');
    await wait(()=>button('添加字幕')&&store.closeSnapshot().safe);
    assert.equal(store.getDocument(),original);
    assert.equal(store.getSnapshot().documents.length,2);
    assert.equal(writes[3].url,writes[0].url);
});

test('failed media admission can be retried without creating another project, then project import attaches one file',async t=>{
    const {store,find,click,choose,writes}=await mount(t,{failFirst:true});
    const file=new File(['authored'],'test.m4a',{type:'audio/mp4'});
    await choose('选择音频或视频',[file]);
    await wait(()=>find('.import-media [role=alert]')?.textContent==='磁盘空间不足');
    const [original]=store.getSnapshot().documents;
    assert.equal(store.getSnapshot().workspace,'discover');
    assert.equal(store.getMedia(original.key),null);
    assert.equal(find('.caption-failure'),null);
    await click('重试保存原声');
    await click('添加字幕');
    await wait(()=>find('.import-target')?.textContent.includes('test.m4a'));
    assert.equal(store.getSnapshot().documents.length,1);
    assert.equal(writes.length,2);
    assert.equal(writes[0].url,writes[1].url);
    assert.equal(store.getFile(original.key),file);
    const media=store.getMedia(original.key);
    assert.equal(find(suffix+' input[type=file]').multiple,false);
    await choose('选择字幕文件',[new File([words],'one.srt')]);
    await wait(()=>find('.subtitle-preview'));
    assert.equal(find('.subtitle-preview').textContent,words);
    assert.equal(store.getDocument(original.key).segments.length,0);
    find(suffix+' input[type=checkbox]').click();
    await click('将已核对字幕附加到目标项目');
    await wait(()=>find('article')&&store.closeSnapshot().safe);
    assert.equal(find('dialog'),null);
    assert.equal(store.getSnapshot().documents.length,1);
    assert.equal(store.getDocument(original.key).segments[0].text,'A test line.');
    assert.equal(store.getMedia(original.key),media);
    assert.equal(writes.length,2);
});

test('new pasted subtitles keep their draft on close, then open a reviewed document without sending a media request',async t=>{
    const {store,find,button,click,w,writes}=await mount(t);
    await click('粘贴字幕');
    await wait(()=>find('textarea'));
    const area=find('textarea');
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(area,words);
    area.dispatchEvent(new w.Event('input',{bubbles:true}));
    await wait(()=>store.getSnapshot().dirty);
    find('[aria-label="关闭导入本地文件"]').click();
    await wait(()=>!find('dialog')&&!store.getSnapshot().dirty);
    await click('导入本地文件');
    await click('粘贴字幕');
    await wait(()=>find('textarea')?.value===words);
    await click('预览粘贴字幕');
    await wait(()=>button('加入已核对的字幕'));
    assert.ok(button('加入已核对的字幕').disabled);
    find(suffix+' input[type=checkbox]').click();
    await click('加入已核对的字幕');
    await wait(()=>find('article')&&store.closeSnapshot().safe);
    assert.equal(store.getDocument().segments[0].text,'A test line.');
    assert.equal(writes.length,0);
});
