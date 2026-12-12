/** Loopback HTTP -> sealed media -> real Python child, PyAV and stage checkpoints.
 * Set COCONUT_CODEC_PYTHON to a local Python with PyAV + NumPy. Never load models.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,readFile,stat,unlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import http from 'node:http';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createTranscriber} from '../desktop/transcriber.mjs';
import {createSourceJobs} from '../desktop/source-jobs.mjs';
import {createSourceMediaStore} from '../desktop/source-media.mjs';
import {createLibraryStore} from '../desktop/library-store.mjs';
import {createPublicFetcher} from '../desktop/public-http.mjs';
import {createPodcastSources} from '../desktop/podcast-sources.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),python=process.env.COCONUT_CODEC_PYTHON||'python3';
const options={timeout:60000};
try{
 execFileSync(python,['-c','import av,numpy'],{stdio:'ignore'});
 execFileSync('ffmpeg',['-version'],{stdio:'ignore'});
}catch{options.skip='Requires ffmpeg and a Python with PyAV and NumPy';}

const worker=String.raw`import json, sys, time, traceback
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, ${JSON.stringify(root)})
for runtime in ('mlx', 'mlx_audio', 'onnxruntime', 'sherpa_onnx'):
    sys.modules[runtime] = None
import audio_pipeline, audio_vad, transcription

base = Path(__file__).parent
def record(stage, key=None):
    with (base / 'events').open('a') as output:
        output.write(json.dumps([stage, key]) + '\n')

decode = audio_pipeline._prepare_audio_local
def counted_decode(*args, **kwargs):
    record('decode')
    return decode(*args, **kwargs)

class AuthoredBackend:
    cache_key = {'fixture': 'codec-v1'}
    def __init__(self, profile, work, **kwargs):
        pass

    def release(self, stage):
        pass

    def recognize_text(self, window, duration, key, directory):
        def recognize():
            frames = audio_pipeline._wav_frames(window)
            assert frames == round(duration * 16000)
            assert audio_pipeline.aligner_audio(window, 0, frames).any()
            record('recognize', key)
            return {'segments': [dict(start=10., end=11., text='Fixture ' + key[:8] + '.')]}
        return transcription.checkpoint(directory / ('recognition-' + key + '.json'), recognize)

    def align_recognition(self, audio, raw, duration, key, directory, *, origin, check):
        def align():
            check()
            if (base / 'block').exists() and any(directory.glob('alignment-*.json')):
                (base / 'paused').touch()
                while True:
                    time.sleep(.02)
            record('align', key)
            cue = raw['segments'][0]
            word = dict(word=cue['text'], start=cue['start'], end=cue['end'])
            return {'language': 'en', 'segments': [dict(cue, words=[word])]}
        return transcription.checkpoint(directory / ('alignment-' + key + '.json'), align)

audio_pipeline._prepare_audio_local = counted_decode
audio_vad._probabilities = lambda *args: iter(())
transcription.probe = lambda profile: {'available': True}
transcription.QwenBackend = AuthoredBackend
try:
    transcription.main()
except InterruptedError:
    raise
except Exception:
    (base / 'worker-error').write_text(traceback.format_exc())
    raise
`;

async function fileInfo(file){
 try{return await stat(file);}catch(error){if(error.code!=='ENOENT')throw error;}
}

async function fixture(t,codec,{block=false}={}){
 const dir=await mkdtemp(path.join(tmpdir(),'coconut-codec-contract-'));
 const audio=path.join(dir,'fixture.'+codec),script=path.join(dir,'fixture-worker.py');
 const files=path.join(dir,'media'),mediaUrl='http://media.example.org/audio.'+codec;
 let library,media,jobs,downloads=0,response;
 const server=http.createServer((req,res)=>{
  downloads++;
  res.writeHead(200,{'Content-Type':codec==='mp3'?'audio/mpeg':'audio/flac','Content-Length':bytes.length,ETag:'"fixture"'});
  if(downloads===1){
   response=res;
   res.write(bytes.subarray(0,cut));
  }else res.end(bytes);
 });
 t.after(async()=>{
  await jobs?.shutdown();
  await media?.shutdown();
  library?.close();
  server.closeAllConnections();
  server.close();
  await rm(dir,{recursive:true,force:true});
 });
 execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','anoisesrc=duration=510:sample_rate=44100:seed=123',
  '-c:a',codec==='mp3'?'libmp3lame':'flac',...(codec==='mp3'?['-b:a','128k']:[]),audio]);
 const bytes=await readFile(audio),digest=createHash('sha256').update(bytes).digest('hex'),cut=Math.floor(bytes.length*.65);
 await writeFile(script,worker);
 if(block)await writeFile(path.join(dir,'block'),'');
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const fetchResource=createPublicFetcher({
  lookup:async()=>[{address:'93.184.216.34',family:4}],
  request:(url,{headers,signal},callback)=>http.request({hostname:'127.0.0.1',port:server.address().port,path:url.pathname,agent:false,headers,signal},callback)
 });
 library=await createLibraryStore({directory:path.join(dir,'library')});
 const doc={key:'fixture',title:'Codec fixture',source_url:mediaUrl,project_kind:'audio_only',
  podcast_source:{kind:'direct_media',media_url:mediaUrl,media_kind:'audio'},segments:[]};
 library.commit({protocolVersion:1,epoch:library.describe().epoch,key:doc.key,receiptKey:randomUUID(),expected:null,action:'put',document:doc});
 media=await createSourceMediaStore({directory:files,libraryStore:library});
 const transcriber=createTranscriber({python,scriptPath:script,profile:{
  backend:'qwen-mlx',asr_model:'/fixture/no-model',align_model:'/fixture/no-model',vad_model:script}});
 const config={directory:path.join(dir,'jobs'),libraryStore:library,mediaStore:media,transcriber,podcastSources:createPodcastSources({fetchResource})};
 jobs=await createSourceJobs(config);
 const owner=media.owner(doc.key);
 const {id}=await jobs.create({protocolVersion:1,operation_id:randomUUID(),libraryId:library.describe().epoch,key:doc.key,
  source:owner.source,kind:'download_transcribe',consent:true,localOnly:true,acquisitionMode:'incremental-experimental-v1'});
 const work=path.join(config.directory,id),local=path.join(work,'stages','audio.wav');
 const shared=path.join(media.pcmCacheDirectory,digest,'audio.wav'),resultFile=path.join(work,'result.json');
 async function until(condition,label){
  for(let index=0;index<1500;index++){
   const job=await jobs.get(id);
   if(await condition(job))return job;
   if(['ready','failed','cancelled','interrupted'].includes(job.state)){
    const error=path.join(dir,'worker-error');
    assert.fail('Unexpected terminal state waiting for '+label+' '+JSON.stringify(job)+(await fileInfo(error)?await readFile(error,'utf8'):''));
   }
   await delay(20);
  }
  assert.fail('Timed out waiting for '+label);
 }
 // Wait for the actual bytes on disk. Even several minutes of decodable audio
 // must not trigger inference while the HTTP response is still open.
 const partial=await until(async()=>(await fileInfo(path.join(files,owner.binding+'.part')))?.size===cut,'partial media');
 assert.equal(partial.mediaReady,false);
 assert.equal(await media.read(doc.key),null);
 assert.equal(await fileInfo(path.join(dir,'events')),undefined);
 await assert.rejects(jobs.result(id),/尚未完成/);
 response.end(bytes.subarray(cut));

 async function events(){
  const entries=(await readFile(path.join(dir,'events'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const keys=stage=>entries.filter(([name])=>stage===name).map(([,key])=>key);
  return {decodes:keys('decode').length,recognized:keys('recognize'),aligned:keys('align')};
 }
 async function verifyMedia(){
  const saved=await media.read(doc.key,owner.binding,{verify:true});
  assert.equal(saved.sha256,digest);
  assert.equal(saved.size,bytes.length);
  assert.equal(downloads,1);
 }
 async function completed(){
  const done=await until(job=>job.state==='ready','ready');
  assert.equal(done.mediaReady,true);
  assert.equal(done.resultAvailable,true);
  await verifyMedia();
  const {job,ingestion}=await jobs.result(id);
  assert.equal(job.assetSha256,digest);
  const raw=JSON.parse(await readFile(resultFile,'utf8'));
  assert.equal(raw.provenance.source_sha256,digest);
  assert.equal(raw.provenance.backend,'qwen-mlx');
  assert.ok(Math.abs(raw.media_duration-510)<.1);
  const {decodes,recognized,aligned}=await events();
  assert.equal(decodes,1);
  assert.ok(recognized.length>=2);
  assert.equal(new Set(recognized).size,recognized.length);
  assert.equal(recognized.length,raw.provenance.chunking.chunks);
  assert.deepEqual(aligned,recognized);
  const cues=ingestion.transcript.document.segments;
  assert.deepEqual(cues.map(c=>c.text),recognized.map(key=>'Fixture '+key.slice(0,8)+'.'));
  assert.equal(cues[0].start,10);
  assert.ok(cues.at(-1).start>200);
  const pcm=await readFile(shared);
  assert.equal(pcm.readUInt16LE(22),1);
  assert.equal(pcm.readUInt32LE(24),16000);
  assert.equal(pcm.readUInt16LE(34),16);
  assert.equal((pcm.length-44)/32000,raw.media_duration);
  assert.equal(await fileInfo(local),undefined);
  assert.equal(await fileInfo(path.join(work,'stages','window.wav')),undefined);
  assert.equal((await stat(shared)).nlink,1);
  t.diagnostic(codec+' '+bytes.length+' bytes, '+raw.media_duration+'s, '+recognized.length+' chunks, one decode');
 }
 return {id,dir,shared,local,resultFile,until,events,verifyMedia,completed,get jobs(){return jobs;},
  async restart(){await jobs.shutdown();jobs=await createSourceJobs(config);}};
}

for(const codec of ['mp3','flac'])test('real '+codec+' waits for sealed media, decodes and releases the worker PCM link',options,async t=>{
 const f=await fixture(t,codec);
 await f.completed();
});

test('real child cancellation preserves media and checkpoints for retry after restart',options,async t=>{
 const f=await fixture(t,'mp3',{block:true});
 const paused=await f.until(()=>fileInfo(path.join(f.dir,'paused')),'second alignment');
 assert.equal(paused.mediaReady,true);
 const shared=await stat(f.shared);
 assert.equal((await stat(f.local)).ino,shared.ino);
 assert.equal(shared.nlink,2);
 await f.jobs.action(f.id,'cancel');
 await f.restart();
 assert.equal((await f.jobs.get(f.id)).state,'cancelled');
 await f.verifyMedia();
 await assert.rejects(f.jobs.result(f.id),/尚未完成/);
 assert.equal(await fileInfo(f.resultFile),undefined);
 const partial=await f.events();
 assert.ok(partial.recognized.length>=2);
 assert.deepEqual(partial.aligned,partial.recognized.slice(0,1));
 await unlink(path.join(f.dir,'block'));
 await f.jobs.action(f.id,'retry');
 await f.completed();
 assert.deepEqual((await f.events()).recognized,partial.recognized);
 assert.equal((await stat(f.shared)).ino,shared.ino);
});
