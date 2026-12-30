/** Bounded, anonymous public HTTP. Never use an ambient proxy, cookie jar or credentials. */
import http from 'node:http';
import {Readable} from 'node:stream';
import {createHash} from 'node:crypto';
import https from 'node:https';
import tls from 'node:tls';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, BlockList } from 'node:net';
import {validateSourceNetwork} from './source-network.mjs';

/** Safe, internally generated diagnostics; never include upstream bodies, URLs or paths. */
export class PublicSourceError extends Error {
  constructor(code,message) {super(message);this.name='PublicSourceError';this.code=code;}
}

const blocked = new BlockList();
for (const [network, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) blocked.addSubnet(network,prefix,'ipv4');
// IPv6 is limited to global unicast, excluding transition/special-purpose/documentation ranges.
for (const [network,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]]) blocked.addSubnet(network,prefix,'ipv6');
export function isPublicAddress(address) {
  const family = isIP(address);
  return family === 4 ? !blocked.check(address,'ipv4') : family === 6 && /^[23][0-9a-f]{3}:/i.test(address) && !blocked.check(address,'ipv6');
}
export function publicUrl(value, base) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x20\x7f\\]/.test(value)) throw new Error('需要公开的 HTTP(S) 链接');
  let url;
  try { url = new URL(value,base); } catch { throw new Error('链接格式无效'); }
  const hostname = url.hostname.replace(/^\[|\]$/g,'');
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.port || url.hostname.endsWith('.') ||
      /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid)$/i.test(url.hostname) || (!url.hostname.includes('.')&&!isIP(hostname))) throw new Error('仅支持无账号凭据的公开 HTTP(S) 标准端口链接');
  if (isIP(hostname) && !isPublicAddress(hostname)) throw new Error('不允许本机、内网或保留地址');
  for (const key of url.searchParams.keys()) {
    const normalized=key.toLowerCase().replace(/[-_]/g,'');
    if (/^(?:.*token.*|auth.*|password|passwd|apikey|key|secret|signature|sig|jwt|session.*|hdnts|hdnea|policy|keypairid|xamz.+|xgoog.+)$/.test(normalized)) throw new Error('不支持含访问令牌或签名凭据的私有链接，请使用公开发布源');
  }
  url.hash = '';
  return url;
}
export function mime(value) { return String(value || '').split(';')[0].trim().toLowerCase(); }
export function isMediaType(type) {
  return /^(?:audio\/(?:mpeg|mp3|mp4|x-m4a|aac|wav|wave|x-wav|ogg|flac|x-flac|webm)|video\/(?:mp4|webm|ogg|quicktime))$/.test(mime(type));
}
// Only a bounded, strong, ASCII entity tag may be replayed in If-Range.
export function isStrongETag(value) {
  return typeof value==='string'&&value.length<=512&&/^"[\x21\x23-\x7e]*"$/.test(value);
}
const urlHash=url=>createHash('sha256').update(url.href).digest('hex');
function resumeFor(value,maxBytes,types) {
  if(!isStrongETag(value?.etag)||!Number.isSafeInteger(value.offset)||value.offset<1||
     !Number.isSafeInteger(value.totalBytes)||value.totalBytes<=value.offset||value.totalBytes>maxBytes||
     typeof value.urlHash!=='string'||!/^[a-f0-9]{64}$/.test(value.urlHash)||
     typeof value.type!=='string'||value.type!==mime(value.type)||!isMediaType(value.type)||types&&!types.has(value.type))return null;
  return {offset:value.offset,etag:value.etag,totalBytes:value.totalBytes,urlHash:value.urlHash,type:value.type};
}
function matchingRange(res,range) {
  const {headers}=res;
  const length=headers['content-length'];
  return headers.etag===range.etag&&mime(headers['content-type'])===range.type&&
    (headers['content-encoding']??'identity').toLowerCase()==='identity'&&
    headers['content-range']==='bytes '+range.offset+'-'+(range.totalBytes-1)+'/'+range.totalBytes&&
    (length===undefined||/^\d+$/.test(length)&&Number(length)===range.totalBytes-range.offset)&&
    !['etag','content-type','content-range'].some(name=>res.headersDistinct?.[name]?.length>1);
}
function aborted(signal) { if (signal?.aborted) throw signal.reason || new Error('请求已取消'); }
async function withAbort(promise, signal) {
  aborted(signal);
  let cancel;
  try {
    return await Promise.race([promise,new Promise((_,reject)=>{
      cancel = ()=>reject(signal.reason || new Error('请求已取消')); signal.addEventListener('abort',cancel,{once:true});
    })]);
  } finally { signal.removeEventListener('abort',cancel); }
}
// Owner startup configuration only. The selected proxy resolves these exact
// origins; this mode cannot attest its destination IP. Other origins retain
// direct DNS/IP pinning. Never accept a proxy from an import/HTTP request.
export function validatePodcastProxy(value) {
  if (value === null || value === undefined) return null;
  const match = typeof value === 'string' && /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/?$/.exec(value);
  if (!match || match[0] !== value)
    throw new Error('COCONUT_PODCAST_PROXY 仅接受无凭据的本机 HTTP 代理地址');
  if (Number(match[2]) > 65535) throw new Error('COCONUT_PODCAST_PROXY 端口无效');
  return `http://${match[1]}:${Number(match[2])}`;
}
const proxyOriginAllowed = url => url.protocol === 'https:' &&
  ['www.xiaoyuzhoufm.com','xiaoyuzhoufm.com','media.xyzcdn.net'].includes(url.hostname);
function proxyRequest(proxy, url, options, callback) {
  const agent = new https.Agent({keepAlive:false,maxSockets:1});
  agent.createConnection = (_options, done) => {
    let settled = false, socket;
    const finish = (error, connection) => {
      if (settled) return;
      settled = true;
      if (error) {socket?.destroy();tunnel.destroy();}
      done(error,connection);
    };
    const tunnel = http.request(proxy,{method:'CONNECT',path:url.host+':443',
      headers:{Host:url.host+':443'},agent:false,signal:options.signal,maxHeaderSize:16384});
    tunnel.once('error',error=>finish(error));
    tunnel.once('response',response=>{response.destroy();finish(new Error('本机代理未建立 HTTPS 隧道'));});
    tunnel.once('connect',(response,connection,head)=>{
      socket = connection;
      if (options.signal.aborted || response.statusCode !== 200 || head.length) {
        finish(new Error('本机代理未建立 HTTPS 隧道'));return;
      }
      const secure = tls.connect({socket:connection,servername:url.hostname,
        rejectUnauthorized:true,checkServerIdentity:tls.checkServerIdentity,minVersion:'TLSv1.2'});
      socket = secure;
      const abort = ()=>{secure.destroy();finish(new Error('本机代理请求已取消'));};
      options.signal.addEventListener('abort',abort,{once:true});
      secure.once('close',()=>options.signal.removeEventListener('abort',abort));
      secure.once('error',error=>finish(error));
      secure.once('secureConnect',()=>finish(null,secure));
    });
    tunnel.end();
  };
  const req = https.request(url,{...options,agent},callback);
  req.once('close',()=>agent.destroy());
  return req;
}
export function createPublicFetcher({lookup = dnsLookup, request = (url,options,callback)=>(url.protocol === 'https:' ? https : http).request(url,options,callback), xiaoyuzhouProxy = null, ownerSources = false, ownerShortLinks = false, ownerNetwork = null} = {}) {
  const proxy = validatePodcastProxy(xiaoyuzhouProxy);
  const ownerOriginAllowed=url=>proxyOriginAllowed(url)||(ownerShortLinks===true&&url.protocol==='https:'&&url.hostname==='b23.tv');
  // A process-owner policy for identified HTTPS providers. It trusts the owner's
  // network (including TUN/Fake-IP); it is not an arbitrary-URL SSRF boundary.
  // Every redirect remains in the identified provider set. Other URLs keep the
  // original DNS/pinned-socket policy, including URLs supplied by generic RSS.
  const network=validateSourceNetwork(ownerNetwork);
  const proxyEnv=network.mode==='custom'?{https_proxy:network.proxy}:network.mode==='environment'?{...network.environment}:{};
  if(ownerSources){
    // Node's standard Agent does not read ALL_PROXY or support SOCKS. Translate
    // HTTP ALL_PROXY explicitly and reject unsupported settings before startup;
    // an ignored proxy must never become an accidental direct connection.
    const selected=name=>Object.hasOwn(proxyEnv,name)?proxyEnv[name]:proxyEnv[name.toUpperCase()];
    const all=selected('all_proxy')||'',effective={no_proxy:selected('no_proxy')||''};
    for(const name of ['http_proxy','https_proxy']){
      effective[name]=selected(name)||all;
      if(effective[name]&&new URL(effective[name]).protocol!=='http:')throw new PublicSourceError('SOURCE_PROXY_CONFIGURATION','Standalone source networking requires HTTP proxy URLs; SOCKS proxies are not supported.');
    }
    // Python/yt-dlp gives present lowercase values precedence, including empty
    // values that clear uppercase settings. Node otherwise uses truthy fallback.
    for(const name of Object.keys(proxyEnv))delete proxyEnv[name];
    Object.assign(proxyEnv,effective);
  }
  let ownerAgent;
  return async function fetchPublic(value,{maxBytes=8*1024*1024,timeoutMs=20000,idleTimeoutMs,signal,types,inspectMedia=false,maxMediaBytes=200*1024*1024,redirectOnly=false,consume,onProgress,resume}={}) {
    let url = publicUrl(value);
    let partial=consume&&!inspectMedia&&!redirectOnly?resumeFor(resume,maxBytes,types):null;
    if(idleTimeoutMs!==undefined&&(!Number.isSafeInteger(idleTimeoutMs)||idleTimeoutMs<1||idleTimeoutMs>2147483647))throw new Error('来源空闲超时设置无效');
    const deadline = AbortSignal.timeout(timeoutMs);
    const idle=idleTimeoutMs===undefined?null:new AbortController();
    const combined = signal||idle ? AbortSignal.any([deadline,...(signal?[signal]:[]),...(idle?[idle.signal]:[])]) : deadline;
    let idleTimer;
    const progress=()=>{
      if(!idle||combined.aborted)return;
      clearTimeout(idleTimer);
      idleTimer=setTimeout(()=>idle.abort(),idleTimeoutMs);
      idleTimer.unref();
    };
    const viaProxy = !!proxy && proxyOriginAllowed(url);
    const viaOwner=ownerSources===true&&ownerOriginAllowed(url);
    try {
      progress();
      for (let redirects=0;redirects<=4;) {
        aborted(combined);
        const hostname = url.hostname.replace(/^\[|\]$/g,'');
        if (viaProxy && !proxyOriginAllowed(url)) throw new PublicSourceError('SOURCE_REDIRECT','小宇宙代理重定向超出允许的来源范围');
        if (viaOwner && !ownerOriginAllowed(url)) throw new PublicSourceError('SOURCE_REDIRECT','来源重定向超出允许的平台范围');
        const records = viaProxy || viaOwner ? null : isIP(hostname) ? [{address:hostname,family:isIP(hostname)}] : await withAbort(lookup(hostname,{all:true,verbatim:true}),combined);
        if (records && (!records.length || records.some(record=>!isPublicAddress(record.address)))) throw new PublicSourceError('SOURCE_ACCESS','来源域名解析到非公开地址，已停止请求');
        const pinned = records?.[0];
        // A redirect is a new request. Never forward the previous host's tag.
        const range=partial&&partial.urlHash===urlHash(url)?partial:null;
        if(range)partial=null;
        const response = await new Promise((resolve,reject)=>{
          let settled = false,streamingBody;
          const done = (error,result)=>{ if (settled) return; settled=true; error ? reject(error) : resolve(result); };
          const send = viaProxy ? (url,options,callback)=>proxyRequest(proxy,url,options,callback) : request;
          const req = send(url,{method:'GET',agent:viaOwner&&!viaProxy?(ownerAgent??=new https.Agent({keepAlive:false,proxyEnv})):false,signal:combined,maxHeaderSize:16384,
            headers:{'User-Agent':'Coconut/0.1 public-podcast-reader','Accept':'*/*','Accept-Encoding':'identity',
              ...(range?{Range:'bytes='+range.offset+'-','If-Range':range.etag}:{})},
            // Direct sockets use the checked IP; tunneled sockets must never
            // perform local origin DNS or fall back outside the proxy.
            ...(!viaOwner?{lookup:(_host,options,callback)=>pinned ? options.all ? callback(null,[pinned]) : callback(null,pinned.address,pinned.family) : callback(new Error('代理模式不能回退到来源 DNS'))}: {})},res=>{
            progress();
            const fail = (code,message)=>{done(new PublicSourceError(code,message));res.destroy();};
            if ([301,302,303,307,308].includes(res.statusCode)) {
              const location = res.headers.location; done(null,{redirect:location}); res.destroy(); return;
            }
            if (redirectOnly) return fail('SOURCE_REDIRECT','短链接未返回可用重定向');
            const resumed=range!==null&&res.statusCode===206;
            if(range&&(res.statusCode===416||resumed&&!matchingRange(res,range))){
              // Headers alone rejected the suffix. No bytes have reached storage.
              done(null,{restart:true});res.destroy();return;
            }
            if (res.statusCode !== 200&&!resumed) return fail('SOURCE_HTTP',`公开来源返回 HTTP ${res.statusCode}；未使用登录、Cookie 或识别回退`);
            if(!resumed&&res.headers['content-range']!==undefined)return fail('SOURCE_TRANSFER','来源返回了意外的媒体区间');
            if (res.headers['content-encoding'] && res.headers['content-encoding'].toLowerCase() !== 'identity') return fail('SOURCE_TYPE','来源忽略未压缩请求；已停止以避免解压资源失控');
            const type = mime(res.headers['content-type']);
            const mediaOnly = inspectMedia && isMediaType(type);
            if (!mediaOnly && types && !types.has(type)) return fail('SOURCE_TYPE','来源返回了不支持的内容类型');
            const limit = mediaOnly ? maxMediaBytes : maxBytes;
            const length = res.headers['content-length'];
            if (length !== undefined && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length)>limit)) return fail('SOURCE_LIMIT','来源文件超过允许大小或长度无效');
            const metadata = {url:url.href,type,length:resumed?range.totalBytes:length===undefined ? null : Number(length)};
            if (mediaOnly) {done(null,{...metadata,body:Buffer.alloc(0)});res.destroy();return;}
            const offset=resumed?range.offset:0;
            let bytes=offset,lastProgress=null;
            // Only accepted response bodies report bytes; redirects, inspection
            // and rejected headers never look like a download. Keep callbacks
            // bounded even for a source that sends many tiny chunks.
            const reportProgress=(final=false)=>{
              if(!onProgress||settled||combined.aborted)return true;
              const now=Date.now();
              if(!final&&lastProgress!==null&&now-lastProgress<1000)return true;
              lastProgress=now;
              try{onProgress({receivedBytes:bytes,totalBytes:metadata.length});return true;}
              catch(error){
                // Streaming consumers must see an error rather than normal EOF,
                // and finish cleanup before the fetch rejects.
                if(streamingBody)throw error;
                done(error);res.destroy();return false;
              }
            };
            if(!reportProgress())return;
            if(consume){
              const etag=res.headers.etag;
              const transfer=isMediaType(type)&&metadata.length>0&&isStrongETag(etag)&&!(res.headersDistinct?.etag?.length>1)
                ?{offset,etag,totalBytes:metadata.length,urlHash:urlHash(url),type}:null;
              let complete=false;
              const body=Readable.from((async function*(){
                try{
                  for await(const chunk of res){
                    if(chunk.length)progress();bytes+=chunk.length;
                    if(bytes>limit)throw new PublicSourceError('SOURCE_LIMIT','来源文件超过允许大小');
                    if(metadata.length!==null&&bytes>metadata.length)throw new PublicSourceError('SOURCE_TRANSFER','来源文件超过声明长度');
                    if(!reportProgress())return;
                    yield chunk;
                  }
                  if(bytes===offset||metadata.length!==null&&bytes!==metadata.length)throw new PublicSourceError('SOURCE_TRANSFER','来源文件传输不完整');
                  if(!reportProgress(true))return;
                  complete=true;
                }catch(error){if(error instanceof PublicSourceError)throw error;throw new PublicSourceError('SOURCE_TRANSFER','公开来源传输中断');}
              })(),{signal:combined});
              body.on('error',()=>{});
              streamingBody=body;
              // The consumer may still be opening its file when upstream closes.
              res.once('error',()=>body.destroy(new PublicSourceError('SOURCE_TRANSFER','公开来源传输中断')));
              Promise.resolve().then(()=>consume({...metadata,body,...(transfer?{transfer}:{})})).then(value=>{
                if(!complete)throw new PublicSourceError('SOURCE_TRANSFER','来源媒体未完整保存');
                done(null,{...metadata,consumed:value});
              }).catch(error=>done(error?.code==='ENOSPC'
                ?new PublicSourceError('SOURCE_STORAGE','本机磁盘空间不足，请释放空间后重试。')
                :error)).finally(()=>{body.destroy();res.destroy();});
              return;
            }
            const chunks=[];
            res.on('data',chunk=>{if(settled)return;if(chunk.length)progress();bytes+=chunk.length;if(bytes>limit)return fail('SOURCE_LIMIT','来源文件超过允许大小');chunks.push(chunk);reportProgress();});
            res.on('end',()=>{
              if(settled)return;
              if (length!==undefined && bytes!==Number(length)) return fail('SOURCE_TRANSFER','来源文件传输不完整');
              if(!reportProgress(true))return;
              done(null,{...metadata,body:Buffer.concat(chunks,bytes)});
            });
            res.on('error',()=>done(new PublicSourceError('SOURCE_TRANSFER','公开来源传输中断')));
            res.on('aborted',()=>done(new PublicSourceError('SOURCE_TRANSFER','公开来源传输中断')));
          });
          req.on('error',()=>{const error=new PublicSourceError('SOURCE_NETWORK','无法连接公开来源');if(streamingBody)streamingBody.destroy(error);else done(error);});
          req.end();
        });
        // One full retry at the checked URL, with fresh DNS and the same deadline.
        if(response.restart)continue;
        if (!Object.hasOwn(response,'redirect')) return response;
        if (!response.redirect || redirects===4) throw new PublicSourceError('SOURCE_REDIRECT','来源重定向过多或缺少目标');
        const next = publicUrl(response.redirect,url);
        if (url.protocol==='https:' && next.protocol!=='https:') throw new PublicSourceError('SOURCE_REDIRECT','不允许 HTTPS 降级重定向');
        // A caller that validates a short-link destination owns any subsequent fetch.
        if (redirectOnly) return {url:url.href,redirect:next.href};
        redirects++;url=next;
      }
    } catch(error) {
      if(signal?.aborted)throw new PublicSourceError('SOURCE_CANCELLED','来源请求已取消或超时');
      if(idle?.signal.aborted)throw new PublicSourceError('SOURCE_IDLE_TIMEOUT','来源传输长时间没有收到数据，已停止请求。请检查网络后重试。');
      if (combined.aborted) throw new PublicSourceError('SOURCE_TIMEOUT','来源请求已取消或超时');
      if(error instanceof PublicSourceError)throw error;
      // Do not expose DNS/transport diagnostics that may contain private paths or URLs.
      if (error.code) throw new PublicSourceError('SOURCE_NETWORK','无法解析或连接公开来源');
      throw error;
    } finally {
      clearTimeout(idleTimer);
    }
  };
}
export const fetchPublic = createPublicFetcher();
