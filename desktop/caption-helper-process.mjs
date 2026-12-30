import {readHelperMedia,cleanupHelperMedia} from './caption-helper-media.mjs';
import {validateSourceNetwork,helperNetworkEnvironment} from '../server/source-network.mjs';
import {captionSource,captionLanguages,CAPTION_FAILURE_STATUSES,captionDiagnostic} from '../server/caption-service.mjs';
/**
 * Only pinned bytes, fixed protocol operations, no inherited credentials or shell.
 * The authored-fixture operation is an internal CI seam, never a bridge route.
 * This is process hygiene, not an OS sandbox or a public-network policy.
 */
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open, readFile, mkdir, mkdtemp, writeFile, rm, lstat, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

const lock = JSON.parse(await readFile(new URL('./caption-helper-lock.json',import.meta.url),'utf8'));
export const HELPER_LIMITS = Object.freeze({timeoutMs:130000, outputBytes:1500000, captionBytes:1024*1024, concurrency:1});
const active=new Set();
const idleWaiters=new Set();
export function waitForCaptionHelperIdle(){return active.size?new Promise(resolve=>idleWaiters.add(resolve)):Promise.resolve();}

export class CaptionHelperError extends Error {
  constructor(code,message) { super(message); this.name='CaptionHelperError'; this.code=code; }
}
const fail = (code,message) => new CaptionHelperError(code,message);
const publicProviders=Object.freeze(['x','youtube','bilibili']);
/** Older, verified artifacts advertise only the original X route. */
export function captionHelperProviders(value) {
  if(value===undefined)return ['x'];
  if(!Array.isArray(value)||!value.length||value.length>publicProviders.length||new Set(value).size!==value.length||value.some(provider=>!publicProviders.includes(provider)))throw fail('CAPTION_VERSION','字幕助手来源能力不匹配');
  return publicProviders.filter(provider=>value.includes(provider));
}
function cancelled(signal) { if (signal?.aborted) throw fail('CAPTION_CANCELLED','字幕请求已取消'); }
export function helperEnvironment(directory) {
  // Intentionally do not read process.env. No PATH lookup, proxy, netrc, Python,
  // TLS override, loader injection, Electron or authentication variables pass.
  return {HOME:path.join(directory,'home'), XDG_CONFIG_HOME:path.join(directory,'config'),
    XDG_CACHE_HOME:path.join(directory,'cache'), XDG_DATA_HOME:path.join(directory,'data'),
    TMPDIR:path.join(directory,'tmp'), TMP:path.join(directory,'tmp'), TEMP:path.join(directory,'tmp'),
    PATH:path.join(directory,'empty-bin'), LANG:'en_US.UTF-8', LC_ALL:'en_US.UTF-8',
    PYTHONNOUSERSITE:'1', PYTHONSAFEPATH:'1'};
}
export async function verifiedHelperBytes(resourcesPath, artifact) {
  if (typeof resourcesPath!=='string' || !path.isAbsolute(resourcesPath) || !artifact || artifact.name!=='coconut-caption' ||
      !/^[a-f0-9]{64}$/.test(artifact.sha256) || !Number.isSafeInteger(artifact.bytes) || artifact.bytes<1 || artifact.bytes>80*1024*1024 ||
      artifact.protocol!==1 || artifact.ytDlpVersion!==lock.ytDlpVersion || artifact.platform!==process.platform || artifact.arch!==process.arch) {
    throw fail('CAPTION_UNAVAILABLE','缺少已固定的应用字幕资源');
  }
  captionHelperProviders(artifact.publicProviders);
  const directory=path.join(resourcesPath,'caption-helper');let handle;
  try {
    const parent=await lstat(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw fail('CAPTION_INTEGRITY','字幕助手资源不是普通目录');
    handle=await open(path.join(directory,artifact.name),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat=await handle.stat();
    if (!stat.isFile() || stat.size!==artifact.bytes) throw fail('CAPTION_INTEGRITY','字幕助手大小校验失败');
    const bytes=Buffer.alloc(artifact.bytes);let offset=0;
    while(offset<bytes.length){const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}
    const extra=await handle.read(Buffer.alloc(1),0,1,bytes.length);
    if (offset!==artifact.bytes || extra.bytesRead!==0 || createHash('sha256').update(bytes).digest('hex')!==artifact.sha256) throw fail('CAPTION_INTEGRITY','字幕助手完整性校验失败');
    return bytes;
  } catch(error) {
    if(error instanceof CaptionHelperError)throw error;
    throw fail(error.code==='ENOENT'?'CAPTION_UNAVAILABLE':'CAPTION_INTEGRITY','字幕助手不可用或完整性校验失败');
  } finally {await handle?.close();}
}

function fixtureEndpoint(value) {
  let url;try{url=new URL(value);}catch{throw fail('CAPTION_FIXTURE','无效的本地证明夹具');}
  if (url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !/^\d+$/.test(url.port) || url.username || url.password ||
      url.search || url.hash || !['/authored.vtt','/slow.vtt','/oversized.vtt'].includes(url.pathname))throw fail('CAPTION_FIXTURE','证明夹具仅可使用固定回环字幕路径');
  return url.href;
}

/** Internal filesystem seam for the live output monitor's rename-race proof. */
export async function inspectCaptionOutputFiles(directory,{listEntries=readdir,readStat=lstat}={}) {
  const entries=await listEntries(directory,{withFileTypes:true});
  for(const entry of entries) {
    if(entry.name!=='caption.en.vtt' && entry.name!=='caption.en.vtt.part')continue;
    let stat;
    try {stat=await readStat(path.join(directory,entry.name));}
    catch(error) {
      // yt-dlp atomically renames .part to the finished VTT. A directory
      // snapshot may include a path which has disappeared before lstat.
      // Only that per-file disappearance is harmless; all other I/O fails.
      if(error.code==='ENOENT')continue;
      throw error;
    }
    if(!stat.isFile() || stat.size>HELPER_LIMITS.captionBytes)throw fail('CAPTION_FILE_LIMIT','字幕文件超过安全限制');
  }
}

export function playerRuntimeEnv(runtime) {
  if (runtime == null) return {};
  if (typeof runtime !== 'string' || !path.isAbsolute(runtime) || path.basename(runtime) !== 'deno') throw fail('CAPTION_CONFIGURATION','播放器脚本运行时必须是 Deno 的绝对路径');
  return {COCONUT_DENO:runtime};
}
export function runCaptionProcess(executable,input,{directory,signal,timeoutMs,maxOutputBytes,onSpawn,onProgress,spawnProcess=spawn,args=['--protocol=1'],detached=process.platform!=='win32',playerRuntime=null}) {
  return new Promise((resolve,reject)=>{
    let child, timer, monitor, reading=false, firstError, closed=false, outputBytes=0;
    const chunks=[];let progressBuffer='',lastReceived=0;
    const stop=error=>{
      firstError ||= error;
      if (!child || closed) return;
      try {if(detached && process.platform!=='win32' && child.pid)process.kill(-child.pid,'SIGKILL'); else child.kill('SIGKILL');}
      catch {try{child.kill('SIGKILL');}catch{}}
    };
    const abort=()=>stop(fail('CAPTION_CANCELLED','字幕请求已取消'));
    const finish=(error,result)=>{
      if(closed)return;closed=true;clearTimeout(timer);clearInterval(monitor);signal?.removeEventListener('abort',abort);
      error?reject(error):resolve(result);
    };
    try {
      if(typeof detached!=='boolean')throw fail('CAPTION_CONFIGURATION','无效的字幕进程组配置');
      cancelled(signal);
      child=spawnProcess(executable,args,{cwd:directory,env:{...helperEnvironment(directory),...helperNetworkEnvironment(input.network),...playerRuntimeEnv(playerRuntime)},shell:false,
        stdio:['pipe','pipe','pipe'],detached});
    } catch(error) {finish(error instanceof CaptionHelperError?error:fail('CAPTION_START','无法启动字幕助手'));return;}
    child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(input));
    signal?.addEventListener('abort',abort,{once:true});
    timer=setTimeout(()=>stop(fail('CAPTION_TIMEOUT','字幕助手超时，未保存不完整结果')),timeoutMs);
    // Avoid holding the concurrency slot or deleting its extraction directory
    // until the process group was killed and Node observed child close.
    child.once('error',()=>{firstError ||= fail('CAPTION_START','无法启动字幕助手');});
    child.once('close',code=>finish(firstError || (code!==0?fail('CAPTION_EXIT','字幕助手未完成，未保存不完整结果'):null),Buffer.concat(chunks).toString('utf8')));
    for(const [stream,capture] of [[child.stdout,true],[child.stderr,false]]) {
      stream.on('data',chunk=>{
        outputBytes+=chunk.length;
        if(outputBytes>maxOutputBytes){stop(fail('CAPTION_OUTPUT_LIMIT','字幕助手输出超过安全限制'));return;}
        if(capture)chunks.push(chunk);
        else if(onProgress){
          const lines=(progressBuffer+chunk.toString('utf8')).split('\n');
          progressBuffer=(lines.pop()||'').slice(-128);
          for(const line of lines){
            const match=/^coconut-download (\d{1,9}) (\d{1,9})$/.exec(line);
            if(!match)continue;
            const receivedBytes=Number(match[1]),totalBytes=Number(match[2])||null;
            if(receivedBytes<lastReceived||receivedBytes>200*1024*1024||totalBytes!==null&&(totalBytes<receivedBytes||totalBytes>200*1024*1024))continue;
            lastReceived=receivedBytes;onProgress({receivedBytes,totalBytes});
          }
        }
      });
    }
    monitor=setInterval(async()=>{
      if(reading||closed)return;reading=true;
      try {
        await inspectCaptionOutputFiles(directory);
      } catch(error) {if(!closed)stop(error instanceof CaptionHelperError?error:fail('CAPTION_OUTPUT','无法验证字幕临时文件'));}
      finally {reading=false;}
    },25);
    if(signal?.aborted)abort();
    try{onSpawn?.({pid:child.pid,directory,env:{...helperEnvironment(directory),...helperNetworkEnvironment(input.network),...playerRuntimeEnv(playerRuntime)}});}catch{stop(fail('CAPTION_START','字幕助手证明回调失败'));}
  });
}

/** Internal-only test hooks cannot be supplied through the bridge or renderer. */
export async function runPinnedCaptionHelper({resourcesPath,artifact,operation,fixtureUrl,url,language=null,network=null,purpose=null,signal,consume,authorOnly=false,audioOnly=false,onProgress,
  timeoutMs=HELPER_LIMITS.timeoutMs,maxOutputBytes=HELPER_LIMITS.outputBytes,onSpawn,
  tempRoot=tmpdir(),spawnProcess=spawn}={}) {
  if(!['version','authored-fixture','extract','extract-audio'].includes(operation))throw fail('CAPTION_OPERATION','不支持的字幕助手操作');
  if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>(operation==='extract-audio'?910000:HELPER_LIMITS.timeoutMs) ||
      !Number.isInteger(maxOutputBytes)||maxOutputBytes<1||maxOutputBytes>HELPER_LIMITS.outputBytes)throw fail('CAPTION_LIMIT','无效的字幕助手限制');
  let input={operation},source;
  if(operation==='authored-fixture')input.endpoint=fixtureEndpoint(fixtureUrl);
  if(['extract','extract-audio'].includes(operation)) {
    try{source=captionSource(url);}catch{throw fail('CAPTION_INPUT','仅支持已启用来源的公开单视频链接和有效原语');}
    if(source.url!==url || (language!==null && (typeof language!=='string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(language))))throw fail('CAPTION_INPUT','仅支持规范的公开单视频链接和有效原语');
    if(!captionHelperProviders(artifact?.publicProviders).includes(source.provider))throw fail('CAPTION_PROVIDER_UNAVAILABLE','此安装包的字幕助手尚未启用该来源');
    input={operation,url,language,...(network&&source.provider!=='x'?{network:validateSourceNetwork(network)}:{}),...(purpose?{purpose}:{}),...(authorOnly?{authorOnly:true}:{}),...(audioOnly?{audioOnly:true}:{})};
    if(operation==='extract-audio'&&(!['youtube','bilibili'].includes(source.provider)||purpose!==null&&purpose!=='source'))throw fail('CAPTION_INPUT','媒体来源或目的无效');
  }
  cancelled(signal);
  const lane=operation==='extract-audio'&&purpose==='source'?'audio':'captions';
  if(active.has(lane)||operation==='version'&&active.size)throw fail('CAPTION_BUSY','已有同类来源请求正在运行');
  active.add(lane);let directory,consumed=false;
  try {
    const bytes=await verifiedHelperBytes(resourcesPath,artifact);cancelled(signal);
    directory=await mkdtemp(path.join(tempRoot,'coconut-caption-'));
    for(const name of ['home','tmp','config','cache','data','empty-bin','bin'])await mkdir(path.join(directory,name),{mode:0o700});
    // Execute a private verified snapshot, closing the resource hash-to-exec race.
    const executable=path.join(directory,'bin','coconut-caption');
    await writeFile(executable,bytes,{mode:0o500,flag:'wx'});
    const stdout=await runCaptionProcess(executable,input,{directory,signal,timeoutMs,maxOutputBytes,onSpawn,onProgress,spawnProcess});
    cancelled(signal);let result;
    try{result=JSON.parse(stdout);}catch{throw fail('CAPTION_OUTPUT','字幕助手没有返回完整元数据');}
    if(!result || typeof result!=='object' || Array.isArray(result))throw fail('CAPTION_OUTPUT','字幕助手没有返回完整元数据');
    if(operation==='extract-audio'&&result.status==='media_ready'){const value=await readHelperMedia(directory,result,{consume,signal});consumed=!!consume;return value;}
    if(operation==='extract-audio'&&['media_unavailable','captions_available'].includes(result.status))return {status:result.status};
    if(['extract','extract-audio'].includes(operation) && CAPTION_FAILURE_STATUSES.includes(result.status)){
      const diagnostic=captionDiagnostic(result.diagnostic);
      return {status:result.status,...(result.status==='language_required'?{languages:captionLanguages(result.languages)}:{}),...(diagnostic?{diagnostic}:{})};
    }
    if(result.status!=='ok')throw fail(operation==='version'?'CAPTION_VERSION':'CAPTION_UNAVAILABLE',operation==='version'?'安装包字幕助手的依赖或启动检查未通过':'字幕助手未返回完整原语字幕');
    if(operation==='version') {
      if(result.protocol!==1 || result.version!==lock.ytDlpVersion || result.python!==artifact.python || result.publicExtraction!==true || result.guardProtocol!==1 || result.tlsRootsVerified!==true)throw fail('CAPTION_VERSION','字幕助手版本不匹配');
      const providers=captionHelperProviders(result.publicProviders);
      if(JSON.stringify(providers)!==JSON.stringify(captionHelperProviders(artifact.publicProviders)))throw fail('CAPTION_VERSION','字幕助手来源能力与安装包记录不匹配');
      return {version:result.version,python:result.python,protocol:1,publicProviders:providers,...(result.ownerLocalVideoProtocol===1?{ownerLocalVideoProtocol:1}:{})};
    }
    if(!result.source || typeof result.source.title!=='string' || result.source.title.length>1000 ||
       typeof result.source.url!=='string' || typeof result.source.id!=='string' || result.source.id.length>100 ||
       typeof result.source.language!=='string' || typeof result.source.automatic!=='boolean' ||
       result.source.translated!==false || result.source.live!==false ||
       !Number.isFinite(result.source.duration) || result.source.duration<=0 || result.source.duration>21600 ||
       result.track?.language!==result.source.language || !['vtt','srt'].includes(result.format) ||
       typeof result.captionBase64!=='string' || result.captionBase64.length>Math.ceil(HELPER_LIMITS.captionBytes/3)*4 ||
       !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.captionBase64))throw fail('CAPTION_OUTPUT','字幕助手没有返回预期原语字幕');
    if(operation==='authored-fixture' && (result.source.id!=='coconut-authored-proof' || result.source.language!=='en' || result.format!=='vtt'))throw fail('CAPTION_OUTPUT','字幕助手没有返回预期证明字幕');
    if(operation==='extract' && (result.source.url!==url || !(source.provider==='x'?/^\d{1,20}$/.test(result.source.id):result.source.id===source.mediaId)))throw fail('CAPTION_OUTPUT','字幕助手返回来源不匹配');
    const body=Buffer.from(result.captionBase64,'base64');
    if(!body.length || body.length>HELPER_LIMITS.captionBytes || result.format==='vtt'&&!/^\uFEFF?WEBVTT(?:[ \t].*)?\r?\n/.test(body.toString('utf8')))throw fail('CAPTION_OUTPUT','字幕文件无效');
    const allowed=new Set(['home','tmp','config','cache','data','empty-bin','bin','caption.en.vtt']);
    if((await readdir(directory)).some(name=>!allowed.has(name)))throw fail('CAPTION_OUTPUT','字幕助手写入了未允许的文件');
    return {source:result.source,track:result.track,bytes:body,format:result.format};
  } finally {try{await cleanupHelperMedia(directory,consumed);}finally{active.delete(lane);if(!active.size){for(const resolve of idleWaiters)resolve();idleWaiters.clear();}}}
}
