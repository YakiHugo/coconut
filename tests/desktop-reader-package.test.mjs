/** Node-only module-scope regressions; no Electron, browser or network launch. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,copyFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {verifyReaderResources} from '../desktop/reader-package.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),execute=promisify(execFile);
async function layout(t,kind,{boundary=true}={}) {
  const work=await mkdtemp(path.join(tmpdir(),'coconut-reader-modules-'));
  t.after(()=>rm(work,{recursive:true,force:true}));
  let app,serverDir,reader;
  if(kind==='source'){
    app=path.join(work,'source/desktop');serverDir=path.join(work,'source/server');reader=path.join(work,'source/reader');
  }else{
    const resources=path.join(work,kind==='direct'?'direct/desktop/dist/Coconut-darwin-arm64/Coconut.app/Contents/Resources':'extracted/Coconut.app/Contents/Resources');
    // A plain directory models package scope only; real ASAR is checked in CI.
    app=path.join(resources,'app.asar');serverDir=path.join(resources,'server');reader=path.join(resources,'reader');
    if(kind==='direct'){
      const desktop=path.join(work,'direct/desktop');await mkdir(desktop,{recursive:true});
      await copyFile(path.join(root,'desktop/package.json'),path.join(desktop,'package.json'));
    }
  }
  await mkdir(app,{recursive:true});await mkdir(serverDir,{recursive:true});await mkdir(reader,{recursive:true});
  await writeFile(path.join(app,'package.json'),JSON.stringify({type:'module'}));
  for(const name of ['podcast-sources.mjs','podcast-download-policy.mjs','public-http.mjs','source-network.mjs','podcast-xml.mjs','caption-service.mjs','transcription-context.mjs'])await copyFile(path.join(root,'server',name),path.join(serverDir,name));
  await copyFile(path.join(root,'desktop/local-media.mjs'),path.join(app,'local-media.mjs'));
  const entries=['index.html'];
  const index=(await Promise.all(entries.map(entry=>readFile(path.join(root,'reader',entry),'utf8')))).join('\n');
  const scripts=[...index.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map(match=>match[1].split('?')[0]);
  for(const name of [...entries,...new Set(scripts),...(boundary?['package.json']:[])])await copyFile(path.join(root,'reader',name),path.join(reader,name));
  return {app,serverDir,reader};
}
async function loadReader({app,serverDir,reader}) {
  const source=pathToFileURL(path.join(serverDir,'podcast-sources.mjs')).href;
  const caption=pathToFileURL(path.join(serverDir,'caption-service.mjs')).href;
  const media=pathToFileURL(path.join(app,'local-media.mjs')).href;
  const code=`import assert from 'node:assert/strict';
    import {parsePublisherTranscript} from ${JSON.stringify(source)};
    import {createCaptionService} from ${JSON.stringify(caption)};
    import {createLocalMediaService} from ${JSON.stringify(media)};
    const cues=parsePublisherTranscript('WEBVTT\\n\\n00:00.000 --> 00:01.000\\n<v Ren&eacute;>Hello</v>','text/vtt');
    assert.equal(cues[0].speaker,'René');
    assert.equal(createCaptionService({readerDirectory:${JSON.stringify(reader)}}).available,false);
    const mediaService=createLocalMediaService({readerDirectory:${JSON.stringify(reader)},userDataDirectory:${JSON.stringify(path.join(app,'authored-profile'))}});
    assert.equal((await mediaService.reconcile([],'11111111-1111-4111-8111-111111111111')).status,'reconciled');await mediaService.shutdown();
    console.log('reader module scope passed');`;
  return execute(process.execPath,['--input-type=module','-e',code],{timeout:15000,maxBuffer:1024*1024});
}
for(const kind of ['source','direct','extracted'])test('explicit reader CommonJS boundary loads in '+kind+' layout',async t=>{
  const fixture=await layout(t,kind);
  await verifyReaderResources(fixture.reader);
  const {stdout}=await loadReader(fixture);assert.match(stdout,/reader module scope passed/);
});
test('direct build under an ESM desktop parent reproduces the missing-boundary failure',async t=>{
  const fixture=await layout(t,'direct',{boundary:false});
  await assert.rejects(loadReader(fixture),error=>/does not provide an export named 'default'/.test(error.stderr));
  await assert.rejects(verifyReaderResources(fixture.reader),{code:'ENOENT'});
});
test('verification rejects wrong module type and missing reader dependencies',async t=>{
  const fixture=await layout(t,'extracted');
  await writeFile(path.join(fixture.reader,'package.json'),JSON.stringify({type:'module'}));
  await assert.rejects(verifyReaderResources(fixture.reader),/must declare type:commonjs/);
  await copyFile(path.join(root,'reader/package.json'),path.join(fixture.reader,'package.json'));
  await rm(path.join(fixture.reader,'summary.js'));
  await assert.rejects(verifyReaderResources(fixture.reader),/Cannot find module/);
});
test('verification rejects a missing page-declared save coordinator before packaging',async t=>{
  const fixture=await layout(t,'extracted');
  await rm(path.join(fixture.reader,'library-store.js'));
  await assert.rejects(verifyReaderResources(fixture.reader),error=>error.code==='ENOENT'&&error.path.endsWith('library-store.js'));
});
test('packager stages the boundary and checks each output before signing; exact ZIP proof also verifies it',async()=>{
  const source=await readFile(path.join(root,'desktop/package.mjs'),'utf8');
  assert.match(source,/\['package.json','index.html','summary.js','interview.js','editions.js','disfluency.js','task-client.js','core.js'/);
  const index=await readFile(path.join(root,'reader/index.html'),'utf8');
  const stagedNames=source.match(/for \(const name of (\['package.json','index.html'[^\]]+\])/)[1];
  for(const [,src] of index.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"/g))assert.ok(stagedNames.includes("'"+src.split('?')[0]+"'"),'packager stages '+src);
  const staged=source.indexOf('await verifyReaderResources(reader)'),pack=source.indexOf('await packager('),output=source.indexOf('await verifyReaderResources(readerResources)'),sign=source.indexOf('await signDevelopmentBundle(');
  assert.ok(staged>=0&&staged<pack&&pack<output&&output<sign);
  const proof=await readFile(path.join(root,'tests/desktop-caption-helper-packaged-proof.mjs'),'utf8');
  assert.match(proof,/await verifyReaderResources\(path.join\(candidate,'reader'\)\)/);
  assert.match(proof,/reader\/package.json/);
  // The exact-ZIP proof must compare the current compiled renderer, not a
  // retired source file which the packager no longer stages.
  assert.match(proof,/assert\.deepEqual\(await fs\.readFile\(path\.join\(candidate,'reader\/react-app\.js'\)\),await fs\.readFile\(path\.join\(root,'reader\/react-app\.js'\)\)/);
  const comparedAssets=[...proof.matchAll(/path\.join\(candidate,'reader\/([^']+)'\)/g)].map(match=>match[1]);
  assert.deepEqual(comparedAssets,['package.json','react-app.js']);
  for(const asset of comparedAssets)assert.ok(stagedNames.includes("'"+asset+"'"),'exact-ZIP comparison asset is staged: '+asset);

});
test('canonical adapter is staged exactly and missing or corrupted packaged bytes fail closed',async t=>{
 const fixture=await layout(t,'extracted'),name='canonical-library.js';
 assert.deepEqual(await readFile(path.join(fixture.reader,name)),await readFile(path.join(root,'reader',name)));
 await verifyReaderResources(fixture.reader);
 await writeFile(path.join(fixture.reader,name),'/* corrupted canonical adapter */');
 await assert.rejects(verifyReaderResources(fixture.reader),/asset bytes do not match page token: canonical-library.js/);
 await rm(path.join(fixture.reader,name));
 await assert.rejects(verifyReaderResources(fixture.reader),error=>error.code==='ENOENT'&&error.path.endsWith(name));
});

test('readability worker and shared planner retain their module boundary in packaged layouts',async t=>{
 for(const kind of ['source','direct','extracted']){
  const {serverDir}=await layout(t,kind),shared=path.resolve(serverDir,'../shared');await mkdir(shared,{recursive:true});
  for(const name of ['package.json','transcript-resources.js'])await copyFile(path.join(root,'shared',name),path.join(shared,name));
  await copyFile(path.join(root,'server/readability-jobs.mjs'),path.join(serverDir,'readability-jobs.mjs'));
  const code=`import assert from 'node:assert/strict';import {createReadabilityJobs} from ${JSON.stringify(pathToFileURL(path.join(serverDir,'readability-jobs.mjs')).href)};assert.equal(typeof createReadabilityJobs,'function');`;
  await execute(process.execPath,['--input-type=module','-e',code]);
 }
 const packaging=await readFile(path.join(root,'desktop/package.mjs'),'utf8');
 for(const name of ['readability-jobs.mjs','transcript-resources.js'])assert.ok(packaging.includes("'"+name+"'"),name+' must be staged');
 const {TRANSCRIPTION_RESOURCES}=await import('../desktop/transcription-package.mjs');
 for(const name of ['transcript_readability.py','audio_pipeline.py','audio_speakers.py'])assert.ok(TRANSCRIPTION_RESOURCES.includes(name),name+' must be staged');
 assert.match(packaging,/stageTranscriptionResources\(/);
});
