/** One task process. Node owns scheduling/storage; Python owns computation only. */
import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
const script=fileURLToPath(new URL('../transcription.py',import.meta.url));
const offline={HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_IMPLICIT_TOKEN:'1'};
const phases=new Set(['prepare','recognize','align','speakers','save','done']);
const STDERR_LIMIT=16384;
const ALLOWED_ENV_KEYS=new Set([
 'PATH','HOME','USER','LOGNAME','TMPDIR','TEMP','TMP','LANG','LC_ALL','LC_CTYPE',
 'SSL_CERT_FILE','SSL_CERT_DIR','REQUESTS_CA_BUNDLE','XDG_CACHE_HOME',
 'HF_HOME','HF_HUB_CACHE','HUGGINGFACE_HUB_CACHE','HF_HUB_OFFLINE','TRANSFORMERS_OFFLINE',
 'COCONUT_PCM_CACHE','COCONUT_PUNCTUATION_MODEL',
 'SYSTEMROOT','COMSPEC','LOCALAPPDATA','USERPROFILE','PATHEXT',
]);
const ALLOWED_ENV_PREFIXES=['MLX_','PYTORCH_','OMP_','OPENBLAS_','VECLIB_','COCONUT_ASR_','COCONUT_ALIGN_','COCONUT_SPEAKER_','COCONUT_VAD_','COCONUT_MODEL_'];
export function classifyTranscriberFailure(stderr){
 if(!stderr)return '本地转录未完成；已保存阶段可以明确重试';
 if(/Audio duration does not match/.test(stderr))return '原声时长与文字稿不一致，未继续转录';
 if(/Decoded PCM frame limit exceeded/.test(stderr))return '原声解码时长超出本地上限';
 if(/ASR shorter-window retry returned incomplete|ASR decoding failed/.test(stderr))return '本地语音识别输出异常或重复，已丢弃残缺结果；可重试';
 if(/Missing local .* model|Incomplete local MLX model|Missing local tokenizer|Missing local MLX weights/.test(stderr))return '本地转录模型文件不完整，请检查设置中的模型目录';
 if(/ModuleNotFoundError:/.test(stderr))return '本地转录 Python 依赖未就绪，请检查运行环境';
 if(/Truncated audio chunk|InvalidDataError|av\.error/.test(stderr))return '原声音频文件损坏或格式无法解码，请重新获取原声';
 if(/MemoryError|OutOfMemory|kIOGPUCommandBufferCallbackErrorOutOfMemory/.test(stderr))return '本机内存不足，转录中断；请关闭占用较高的程序后重试';
 return '本地转录未完成；已保存阶段可以明确重试';
}
export function transcriberEnvironment(source=process.env,{pcmCache,modelCache}={}){
 const env={};
 for(const [key,value] of Object.entries(source)){
  if(value===undefined)continue;
  if(ALLOWED_ENV_KEYS.has(key)||ALLOWED_ENV_PREFIXES.some(prefix=>key.startsWith(prefix)))env[key]=value;
 }
 return {...env,...offline,COCONUT_PCM_CACHE:path.isAbsolute(pcmCache||'')?pcmCache:'',...(modelCache?{HF_HOME:modelCache}:{})};
}
export function createTranscriber({python,profile,scriptPath=script}={}){
 const configured=Boolean(python);
 async function execute(request,{probe=false,signal,pcmCache,onProgress=()=>{}}={}){
  if(!configured)throw Error('本地转录环境未配置');
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
   const child=spawn(python,['-u',scriptPath,...(probe?['--probe']:[])],{shell:false,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe'],env:transcriberEnvironment(process.env,{pcmCache,modelCache:profile?.model_cache})});
   let buffer='',stderrTail='',receipt,reason,killer;const decoder=new StringDecoder('utf8'),stderrDecoder=new StringDecoder('utf8');
   const stop=()=>{reason??=signal?.reason||Error('转录已取消');try{if(process.platform!=='win32')process.kill(-child.pid,'SIGTERM');else child.kill('SIGTERM');}catch{}killer??=setTimeout(()=>{try{if(process.platform!=='win32')process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{}},3000);};
   const timer=setTimeout(()=>{reason=Error(probe?'转录环境检查超时':'转录任务超时');stop();},probe?15000:12*3600*1000);
   signal?.addEventListener('abort',stop,{once:true});
   child.stdin.on('error',()=>{});
   // Retain only a bounded stderr tail for local diagnostic logging and safe error classification.
   child.stderr.on('data',chunk=>{stderrTail=(stderrTail+stderrDecoder.write(chunk)).slice(-STDERR_LIMIT);});
   child.stdout.on('data',chunk=>{
    buffer+=decoder.write(chunk);
    if(buffer.length>65536){reason=Error('转录进度回执过大');stop();return;}
    let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{const value=JSON.parse(line);if(probe)receipt=value;else if(phases.has(value.phase))onProgress({phase:value.phase,...(Number.isInteger(value.chunk)&&Number.isInteger(value.chunks)?{chunk:value.chunk,chunks:value.chunks}:{})});else throw Error();}catch{reason=Error('转录进度回执无效');stop();}}
   });
   const settle=error=>{clearTimeout(timer);clearTimeout(killer);signal?.removeEventListener('abort',stop);child.stdin.destroy();error?reject(error):resolve(receipt);};
   child.once('error',()=>settle(Error('无法启动本地转录 Python')));
   child.once('close',code=>{
    stderrTail=(stderrTail+stderrDecoder.end()).slice(-STDERR_LIMIT);
    const failure=reason||(code!==0?Object.assign(Error(classifyTranscriberFailure(stderrTail)),{transcriberMessage:true}):probe&&typeof receipt?.available!=='boolean'?Error('转录环境回执无效'):null);
    if(!probe&&!reason&&code!==0&&stderrTail.trim()&&typeof request.work==='string'&&path.isAbsolute(request.work)){
     void writeFile(path.join(request.work,'worker.stderr.log'),stderrTail,{mode:0o600}).catch(()=>{}).finally(()=>settle(failure));
    }else settle(failure);
   });
   child.stdin.write(JSON.stringify({...request,profile})+'\n');
   if(probe)child.stdin.end();
   if(signal?.aborted)stop();
  });
 }
 return {
  profile,
  async alignmentStatus(){const base={local_only:true,model_download:false,automatic:false,backend:'qwen-align-mlx',upload_operations:0};if(!configured)return {...base,available:false,code:'alignment_not_configured',message:'本地对齐 Python 未配置'};try{return {...base,...await execute({operation:'align_existing'},{probe:true})};}catch{return {...base,available:false,code:'alignment_executor_unavailable',message:'本地对齐环境检查失败'};}},
  align({inputPath,sha256,workDirectory,document,signal,pcmCache,onProgress}){if(!path.isAbsolute(inputPath)||!path.isAbsolute(workDirectory))throw Error('对齐只接受服务已保存的音频');return execute({operation:'align_existing',input:inputPath,sha256,work:workDirectory,document},{signal,pcmCache,onProgress});},
  async status(){const base={local_only:true,model_download:false,automatic:false,backend:profile?.backend||'qwen-mlx',upload_operations:0};if(!configured)return {...base,available:false,code:'asr_not_configured',message:'请配置本地转录 Python 与模型目录；不会自动下载模型。'};try{return {...base,...await execute({}, {probe:true})};}catch{return {...base,available:false,code:'asr_executor_unavailable',message:'本地转录环境检查失败；阅读仍可使用。'};}},
  run({inputPath,sha256,workDirectory,title,context,hotwords,nameCorrections,speakerCount,mediaDuration,signal,pcmCache,onProgress}){if(!path.isAbsolute(inputPath)||!path.isAbsolute(workDirectory))throw Error('转录只接受服务已保存的音频');return execute({input:inputPath,sha256,work:workDirectory,title,context,hotwords,name_corrections:nameCorrections,speaker_count:speakerCount,media_duration:mediaDuration},{signal,pcmCache,onProgress});},
 };
}
