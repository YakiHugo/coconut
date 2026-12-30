import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createTranscriber} from '../server/transcriber.mjs';
import {serviceConfig} from '../server/config.mjs';
import {startService} from '../server/main.mjs';
const python=execFileSync('python3',['-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
async function directory(t){const value=await mkdtemp(path.join(tmpdir(),'coconut-worker-'));t.after(()=>rm(value,{recursive:true,force:true}));return value;}
test('direct transcription rejects executor URLs, unknown backends and non-local model paths',()=>{
 for(const env of [{COCONUT_ASR_PYTHON:'relative'},{COCONUT_MODEL_DIRECTORY:'relative'},{COCONUT_ASR_EXECUTOR_URL:'http://127.0.0.1:1234'},{COCONUT_ASR_BACKEND:'unknown'},{COCONUT_ASR_MODEL:'Qwen/model'}])assert.throws(()=>serviceConfig(env));
 assert.equal(serviceConfig({COCONUT_ASR_PYTHON:python}).asrProfile.backend,'qwen-mlx');
});
test('default Qwen recipe and explicit Whisper configuration remain compatible',()=>{
 const root=path.join(homedir(),'.coconut','models');
 assert.deepEqual(serviceConfig({}).asrProfile,{backend:'qwen-mlx',model_cache:undefined,
  asr_model:path.join(root,'Qwen3-ASR-1.7B-8bit'),align_model:path.join(root,'Qwen3-ForcedAligner-0.6B-8bit'),segmentation:'',embedding:''});
 const env={COCONUT_ASR_BACKEND:'faster-whisper',COCONUT_ASR_MODEL:'/models/asr',COCONUT_ALIGN_MODEL:'/models/align',COCONUT_SPEAKER_SEGMENTATION_MODEL:'/models/segmentation',COCONUT_SPEAKER_EMBEDDING_MODEL:'/models/embedding'};
 assert.deepEqual(serviceConfig(env).asrProfile,{backend:'faster-whisper',model_cache:undefined,
  asr_model:'/models/asr',align_model:'/models/align',segmentation:'/models/segmentation',embedding:'/models/embedding'});
});
test('MOSS selects its own model and excludes inactive Qwen/acoustic configuration from job identity',()=>{
 const env={COCONUT_ASR_BACKEND:'moss-mlx',COCONUT_MODEL_DIRECTORY:'/models'};
 const profile=serviceConfig(env).asrProfile;
 assert.deepEqual(profile,{backend:'moss-mlx',model_cache:'/models',asr_model:'/models/MOSS-Transcribe-Diarize-MLX-8bit',align_model:'',segmentation:'',embedding:''});
 assert.deepEqual(serviceConfig({...env,COCONUT_ALIGN_MODEL:'unused/aligner',COCONUT_SPEAKER_SEGMENTATION_MODEL:'/missing/segmentation',COCONUT_SPEAKER_EMBEDDING_MODEL:'/missing/embedding'}).asrProfile,profile);
 const overridden=serviceConfig({...env,COCONUT_ASR_MODEL:'/other/moss'}).asrProfile;
 assert.equal(overridden.asr_model,'/other/moss');assert.notDeepEqual(overridden,profile);
 assert.throws(()=>serviceConfig({...env,COCONUT_ASR_MODEL:'MOSS/model'}));
});
test('offline MOSS probe reports the selected engine unavailable without fallback or a download',async t=>{
 const data=await directory(t),config=serviceConfig({COCONUT_ASR_BACKEND:'moss-mlx',COCONUT_ASR_PYTHON:python,COCONUT_MODEL_DIRECTORY:path.join(data,'missing')});
 const status=await createTranscriber({python,profile:config.asrProfile}).status();
 assert.equal(status.backend,'moss-mlx');assert.equal(status.available,false);assert.equal(status.local_only,true);
 assert.equal(status.model_download,false);assert.equal(status.upload_operations,0);
});
test('real offline probe needs no model or listener and service remains usable',async t=>{
 const data=await directory(t),config=serviceConfig({COCONUT_PORT:'0',COCONUT_DATA_DIRECTORY:data,COCONUT_ASR_PYTHON:python,COCONUT_MODEL_DIRECTORY:path.join(data,'missing')});
 const runner=createTranscriber({python,profile:config.asrProfile});const status=await runner.status();assert.equal(status.available,false);assert.equal(status.model_download,false);assert.equal(status.upload_operations,0);
 const started=await startService({config});t.after(()=>started.server.shutdown());assert.deepEqual(await (await fetch(started.origin+'/healthz')).json(),{status:'ok'});
 assert.equal((await (await fetch(started.origin+'/api/v1/ingestions/capabilities')).json()).transcription.available,false);
 await started.server.shutdown();const reopened=await startService({config});await reopened.server.shutdown();
});
test('one task streams bounded JSON progress, remains offline and cancellation settles the process',async t=>{
 const data=await directory(t),script=path.join(data,'authored.py');await writeFile(script,`import sys,json,time,os\nr=json.loads(sys.stdin.readline())\nassert os.environ['HF_HUB_OFFLINE']=='1'\nprint(json.dumps({'phase':'recognize','chunk':1,'chunks':2}),flush=True)\ntime.sleep(20)\n`);
 const runner=createTranscriber({python,profile:{backend:'authored'},scriptPath:script}),controller=new AbortController(),events=[];
 const pending=runner.run({inputPath:path.join(data,'audio'),sha256:'a'.repeat(64),workDirectory:data,signal:controller.signal,onProgress:value=>{events.push(value);controller.abort();}});
 await assert.rejects(pending);assert.equal(events[0].phase,'recognize');
});
test('malformed worker output and missing Python are explicit failures',async t=>{
 const data=await directory(t),script=path.join(data,'invalid.py');await writeFile(script,"print('invalid receipt',flush=True)\n");
 const runner=createTranscriber({python,profile:{},scriptPath:script});assert.equal((await runner.status()).available,false);
 assert.equal((await createTranscriber({python:path.join(data,'missing'),profile:{}}).status()).available,false);
});
test('parent death terminates the real task parent-control path without an orphan',async t=>{
 const data=await directory(t),script=path.join(data,'held.py'),pidFile=path.join(data,'pid');
 await writeFile(script,`import sys,time,os\nsys.path.insert(0,${JSON.stringify(process.cwd())})\nimport transcription\ntranscription.probe=lambda _: {'available':True}\ndef held(request, *, pipeline_options):\n assert pipeline_options['cancel_event'].is_set() is False\n open(${JSON.stringify(pidFile)},'w').write(str(os.getpid()))\n transcription.emit(phase='recognize')\n time.sleep(30)\ntranscription.run=held\ntranscription.main()\n`);
 const module=new URL('../server/transcriber.mjs',import.meta.url).href;
 const child=spawn(process.execPath,['--input-type=module','-e',`import {createTranscriber} from ${JSON.stringify(module)};await createTranscriber(${JSON.stringify({python,profile:{backend:'authored'},scriptPath:script})}).run(${JSON.stringify({inputPath:path.join(data,'audio'),workDirectory:data,sha256:'a'.repeat(64)})});`],{stdio:['ignore','ignore','ignore']});t.after(()=>child.kill('SIGKILL'));
 let pid;for(let i=0;i<100;i++){try{pid=Number(await readFile(pidFile,'utf8'));if(pid)break;}catch{}await delay(20);}assert.ok(pid);child.kill('SIGKILL');
 let gone=false;for(let i=0;i<100;i++){try{process.kill(pid,0);}catch{gone=true;break;}await delay(20);}assert.equal(gone,true);
});
test('normal completion exits cleanly while the production parent watcher is waiting',async t=>{
 const data=await directory(t),script=path.join(data,'completed.py');
 await writeFile(script,`import sys\nsys.path.insert(0,${JSON.stringify(process.cwd())})\nimport transcription\ntranscription.run=lambda _, **options: transcription.emit(phase='done')\ntranscription.main()\n`);
 const phases=[];await createTranscriber({python,profile:{backend:'authored'},scriptPath:script}).run({inputPath:path.join(data,'audio'),sha256:'a'.repeat(64),workDirectory:data,onProgress:value=>phases.push(value.phase)});
 assert.deepEqual(phases,['done']);
});
test('existing text alignment uses explicit operation and independent probe without ASR',async t=>{
 const data=await directory(t),script=path.join(data,'align.py');
 await writeFile(script,`import sys,json\nr=json.loads(sys.stdin.readline())\nassert r['operation']=='align_existing'\nif '--probe' in sys.argv: print(json.dumps({'available':True}))\nelse:\n assert r['document']['segments'][0]['id']=='cue'\n print(json.dumps({'phase':'align'}),flush=True)\n`);
 const runner=createTranscriber({python,profile:{align_model:'/local/align'},scriptPath:script});
 assert.equal((await runner.alignmentStatus()).available,true);
 const phases=[];await runner.align({inputPath:path.join(data,'audio'),sha256:'a'.repeat(64),workDirectory:data,document:{segments:[{id:'cue'}]},onProgress:p=>phases.push(p.phase)});
 assert.deepEqual(phases,['align']);
 assert.throws(()=>runner.align({inputPath:'relative',workDirectory:data,document:{}}));
 assert.equal((await createTranscriber({}).alignmentStatus()).available,false);
});

test('transcriber spawns Python with allowlisted environment excluding owner token and API keys',async t=>{
 const {transcriberEnvironment}=await import('../server/transcriber.mjs');
 const filtered=transcriberEnvironment({
  PATH:'/usr/bin:/bin',HOME:'/tmp/home',TMPDIR:'/tmp',LANG:'en_US.UTF-8',
  COCONUT_VAD_MODEL:'/models/vad.onnx',MLX_METAL_DEBUG:'1',PYTORCH_ENABLE_MPS_FALLBACK:'1',
  COCONUT_OWNER_TOKEN:'super-secret-owner-token',OPENAI_API_KEY:'sk-secret',ANTHROPIC_API_KEY:'ak-secret',HF_TOKEN:'hf_secret',
 },{pcmCache:'/tmp/pcm',modelCache:'/tmp/models'});
 assert.equal(filtered.PATH,'/usr/bin:/bin');
 assert.equal(filtered.COCONUT_VAD_MODEL,'/models/vad.onnx');
 assert.equal(filtered.MLX_METAL_DEBUG,'1');
 assert.equal(filtered.PYTORCH_ENABLE_MPS_FALLBACK,'1');
 assert.equal(filtered.COCONUT_PCM_CACHE,'/tmp/pcm');
 assert.equal(filtered.HF_HOME,'/tmp/models');
 assert.equal(filtered.HF_HUB_OFFLINE,'1');
 assert.equal(filtered.TRANSFORMERS_OFFLINE,'1');
 assert.equal(filtered.COCONUT_OWNER_TOKEN,undefined);
 assert.equal(filtered.OPENAI_API_KEY,undefined);
 assert.equal(filtered.ANTHROPIC_API_KEY,undefined);
 assert.equal(filtered.HF_TOKEN,undefined);

 const data=await directory(t),script=path.join(data,'env-check.py');
 await writeFile(script,`import sys,json,os\nsys.stdin.readline()\nassert 'COCONUT_OWNER_TOKEN' not in os.environ\nassert 'OPENAI_API_KEY' not in os.environ\nassert os.environ.get('HF_HUB_OFFLINE')=='1'\nprint(json.dumps({'available':True}),flush=True)\n`);
 const prevOwner=process.env.COCONUT_OWNER_TOKEN,prevApi=process.env.OPENAI_API_KEY;
 process.env.COCONUT_OWNER_TOKEN='leaked-owner-token-value-1234567890';
 process.env.OPENAI_API_KEY='leaked-api-key';
 t.after(()=>{
  if(prevOwner===undefined)delete process.env.COCONUT_OWNER_TOKEN;else process.env.COCONUT_OWNER_TOKEN=prevOwner;
  if(prevApi===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=prevApi;
 });
 const runner=createTranscriber({python,profile:{backend:'authored'},scriptPath:script});
 assert.equal((await runner.status()).available,true);
});

test('transcriber classifies known stderr errors without leaking paths and writes private worker log',async t=>{
 const data=await directory(t),script=path.join(data,'fail-duration.py');
 await writeFile(script,`import sys\nsys.stdin.readline()\nsys.stderr.write('Traceback: /private/secret/path\\nValueError: Audio duration does not match the transcript source\\n')\nsys.exit(1)\n`);
 const runner=createTranscriber({python,profile:{backend:'authored'},scriptPath:script});
 await assert.rejects(
  runner.run({inputPath:path.join(data,'audio'),sha256:'a'.repeat(64),workDirectory:data}),
  error=>{
   assert.equal(error.transcriberMessage,true);
   assert.match(error.message,/原声时长与文字稿不一致/);
   assert.ok(!error.message.includes('/private/secret/path'));
   return true;
  }
 );
 const log=await readFile(path.join(data,'worker.stderr.log'),'utf8');
 assert.match(log,/Audio duration does not match/);
});
