/** Public publisher sources for the zero-Python reader. No accounts, ASR or inference. */
import { createHash } from 'node:crypto';
import Coconut from '../reader/core.js';
import { fetchPublic, publicUrl, mime, isMediaType, PublicSourceError } from './public-http.mjs';
import { parseXml, decodeEntities } from './podcast-xml.mjs';
import {publisherContext,publisherText} from './transcription-context.mjs';
import {DEFAULT_PODCAST_DOWNLOAD_POLICY,podcastDownloadPolicyFromEnvironment,validatePodcastDownloadPolicy} from './podcast-download-policy.mjs';

export const PODCAST_LIMITS=Object.freeze({metadataBytes:8*1024*1024,transcriptBytes:8*1024*1024,mediaBytes:200*1024*1024,mediaTimeoutMs:DEFAULT_PODCAST_DOWNLOAD_POLICY.timeoutMs,mediaIdleTimeoutMs:DEFAULT_PODCAST_DOWNLOAD_POLICY.idleTimeoutMs,episodes:200,segments:30000,duration:21600,concurrent:2});
const CONTENT='http://purl.org/rss/1.0/modules/content/';
const ATOM='http://www.w3.org/2005/Atom',PODCAST='https://podcastindex.org/namespace/1.0',ITUNES='http://www.itunes.com/dtds/podcast-1.0.dtd';
// The namespace's own Podcasting 2.0 feed still uses this earlier published URI.
const PODCAST_URIS=new Set([PODCAST,'https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/1.0.md']);
const FEED_TYPES=new Set(['application/rss+xml','application/atom+xml','application/xml','text/xml','text/plain','application/octet-stream']);
const PAGE_TYPES=new Set([...FEED_TYPES,'text/html','application/xhtml+xml']);
const SRT_TYPES=new Set(['application/x-subrip','application/srt','text/srt']);
const TRANSCRIPT_TYPES=new Set(['text/vtt',...SRT_TYPES,'application/json']);
const JSON_TYPES=new Set(['application/json','text/javascript','application/javascript']);
const FEED_IDENTITIES=Symbol('bounded publisher identity index');
const FEED_SNAPSHOT_LIMITS=Object.freeze({entries:2,ttlMs:60000,sourceBytes:16*1024*1024});
const CHAPTER_CACHE_ENTRIES=8;
const hash=value=>createHash('sha256').update(value).digest('hex');
const plain=value=>String(value??'').replace(/<[^<>]*>/g,'').replace(/\s+/g,' ').trim();
const small=value=>plain(value).slice(0,500);
const nodeText=node=>node ? node.text+node.children.map(nodeText).join('') : '';
const child=(node,name,uri=node.uri)=>node.children.find(item=>item.local===name&&item.uri===uri);
const children=(node,name,uri=node.uri)=>node.children.filter(item=>item.local===name&&item.uri===uri);
const value=(node,name,uri=node.uri)=>nodeText(child(node,name,uri)).trim();
const language=value=>{try{return typeof value==='string'&&value.trim()?Intl.getCanonicalLocales(value.trim())[0].toLowerCase():'';}catch{return '';}};
const languageMetadata=(raw,source)=>({language:language(raw),language_status:raw===undefined||raw===null?'missing':language(raw)?'valid':'invalid',language_source:source});
function transcriptLanguage(node,episode) {
  if(Object.hasOwn(node.attrs,'language'))return languageMetadata(node.attrs.language,'transcript');
  // https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/tags/transcript.md
  // Missing language inherits RSS language. Preserve publisher inheritance
  // as a declared basis, never treat an explicitly invalid value as missing.
  return episode.language&&episode.language_status==='valid'?{language:episode.language,language_status:'valid',language_source:'inherited'}:languageMetadata(undefined,'unknown');
}
/** One policy for both discovery and import. Format preference never overrides language. */
export function selectPublisherTranscript(episode) {
  const available=episode.transcripts.filter(track=>track.supported);
  if(!available.length)return {status:'unavailable'};
  if(!episode.language||episode.language_status!=='valid')return {status:'choice_required',reason:'episode_language_unknown'};
  const matching=available.filter(track=>!track.selection_conflict&&track.language_status==='valid'&&track.language===episode.language);
  if(!matching.length)return {status:'choice_required',reason:'no_exact_language'};
  const rank=type=>type==='text/vtt'?0:SRT_TYPES.has(type)?1:2;
  const selected=[...matching].sort((a,b)=>rank(a.type)-rank(b.type))[0];
  return {status:'default',transcript_url:selected.url,language:selected.language,type:selected.type,language_source:selected.language_source};
}
const isXiaoyuzhou=url=>['xiaoyuzhoufm.com','www.xiaoyuzhoufm.com'].includes(new URL(url).hostname);
function xiaoyuzhouEpisodeUrl(value,episodeId) {
  const url=publicUrl(value),match=url.pathname.match(/^\/episode\/([a-f0-9]{24})\/?$/);
  if(url.protocol!=='https:'||!isXiaoyuzhou(url.href)||url.search||!match||hash(match[1])!==episodeId)throw new PublicSourceError('SOURCE_IDENTITY','小宇宙永久单集链接与所选单集标识不一致');
  return `https://www.xiaoyuzhoufm.com/episode/${match[1]}`;
}
const textBody=resource=>{try{return new TextDecoder('utf-8',{fatal:true}).decode(resource.body);}catch{throw new Error('来源不是有效的 UTF-8 文本');}};
function safeLink(value,base) {try{return publicUrl(value,base).href;}catch{return '';}}
function seconds(value) {
  if(typeof value==='number')return Number.isFinite(value)&&value>0 ? value : null;
  if(!/^\d+(?::[0-5]?\d){0,2}(?:\.\d+)?$/.test(value||''))return null;
  const result=value.split(':').reduce((n,item)=>n*60+Number(item),0);return result>0 ? result : null;
}
function mediaItem(url,type,length,base) {
  const link=safeLink(url,base);type=mime(type);
  if(!link||!isMediaType(type))return null;
  const bytes=/^\d+$/.test(String(length))&&Number.isSafeInteger(Number(length)) ? Number(length) : null;
  return {url:link,type,kind:type.startsWith('video/')?'video':'audio',length:bytes};
}
export function parsePodcastFeed(text,feedUrl) {
  const root=parseXml(text,publicUrl(feedUrl).href);
  const atom=root.uri===ATOM&&['feed','entry'].includes(root.local);
  const channel=!atom&&root.local==='rss'&&root.uri===''?child(root,'channel',''):root;
  if(!channel||(!atom&&channel===root))throw new Error('来源不是 RSS 2.0 或 Atom 播客源');
  const items=atom?(root.local==='entry'?[root]:children(root,'entry',ATOM)):children(channel,'item','');
  const feedLanguage=language(atom?root.language:value(channel,'language',''));
  const seen=new Set(),ambiguous=new Set(),mediaOwners=new Map(),ambiguousMedia=new Set(),episodes=[];
  for(const item of items) {
    // A scoped episode declaration overrides the channel. Otherwise RSS's
    // dedicated language element outranks generic ancestor xml:lang metadata.
    const scoped=Object.hasOwn(item.attrs,'xml:lang'),rssLanguage=!atom?child(channel,'language',''):null;
    const itemMetadata=scoped?languageMetadata(item.attrs['xml:lang'],'xml'):rssLanguage?languageMetadata(nodeText(rssLanguage).trim(),'feed'):languageMetadata(item.languageSpecified?item.language:undefined,'xml');
    const media=(atom?children(item,'link',ATOM).filter(n=>n.attrs.rel==='enclosure').map(n=>mediaItem(n.attrs.href,n.attrs.type,n.attrs.length,n.base)):
      children(item,'enclosure','').map(n=>mediaItem(n.attrs.url,n.attrs.type,n.attrs.length,n.base))).filter(Boolean);
    const transcripts=item.children.filter(n=>n.local==='transcript'&&PODCAST_URIS.has(n.uri)).map(n=>({url:safeLink(n.attrs.url,n.base),type:mime(n.attrs.type),...transcriptLanguage(n,rssLanguage?languageMetadata(nodeText(rssLanguage).trim(),'feed'):itemMetadata),rel:n.attrs.rel==='captions'?'captions':'',supported:TRANSCRIPT_TYPES.has(mime(n.attrs.type))})).filter(t=>t.url);
    // The public API identifies an explicit selection by URL. Conflicting metadata
    // for that same identity must never be resolved by whichever tag came first.
    const identities=new Map(),conflicts=new Set();
    for(const track of transcripts){const signature=JSON.stringify([track.type,track.language,track.language_status]);if(identities.has(track.url)&&identities.get(track.url)!==signature)conflicts.add(track.url);else identities.set(track.url,signature);}
    for(const track of transcripts)if(conflicts.has(track.url))track.selection_conflict=true;
    if(!media.length&&!transcripts.length)continue;
    const linkNode=atom?children(item,'link',ATOM).find(n=>!n.attrs.rel||n.attrs.rel==='alternate'):child(item,'link','');
    const sourceUrl=safeLink(atom?linkNode?.attrs.href:nodeText(linkNode).trim(),linkNode?.base||item.base);
    const guid=value(item,atom?'id':'guid',atom?ATOM:'')||sourceUrl||media[0]?.url||transcripts[0]?.url;
    const id=hash(guid);
    for(const medium of media){const owner=mediaOwners.get(medium.url);if(owner&&owner!==id)ambiguousMedia.add(medium.url);else mediaOwners.set(medium.url,id);}
    if(seen.has(id)){ambiguous.add(id);continue;}seen.add(id);
    // Continue scanning the already byte/node-bounded feed after the display
    // limit: a repeated GUID later in the archive still makes identity unsafe.
    if(episodes.length===PODCAST_LIMITS.episodes)continue;
    const published=small(value(item,atom?'published':'pubDate',atom?ATOM:''));
    const notes=atom?value(item,'content',ATOM)||value(item,'summary',ATOM)
      :value(item,'encoded',CONTENT)||value(item,'description','')||value(item,'summary',ITUNES);
    const context=notes&&publisherContext({source_url:sourceUrl||feedUrl,platform:'podcast_rss',description:notes,
      show:small(value(channel,'title',atom?ATOM:'')),published});
    const chapterLinks=item.children.filter(node=>node.local==='chapters'&&PODCAST_URIS.has(node.uri)&&
      (!node.attrs.type||['application/json+chapters','application/json'].includes(mime(node.attrs.type))))
      .map(node=>safeLink(node.attrs.url,node.base)).filter(Boolean);
    episodes.push({id,title:small(value(item,'title',atom?ATOM:''))||'未命名单集',source_url:sourceUrl||feedUrl,
      ...itemMetadata,duration:seconds(value(item,'duration',ITUNES)),published,media,transcripts,
      ...(context?{transcription_context:context}:{}),...(new Set(chapterLinks).size===1?{chapters_url:chapterLinks[0]}:{})});
  }
  if(!episodes.length)throw new Error('此源中没有可用的公开音视频 enclosure 或发布者文字稿');
  for(const episode of episodes){episode.transcript_selection=selectPublisherTranscript(episode);if(ambiguous.has(episode.id)||episode.media.some(item=>ambiguousMedia.has(item.url)))episode.identity_ambiguous=true;}
  const result={kind:'feed',title:small(value(channel,'title',atom?ATOM:''))||'播客',feed_url:feedUrl,language:feedLanguage,episodes,feeds:[],
    truncated:seen.size>episodes.length,warnings:['发布者提供的文字稿不等于人工校对；没有文字稿时不会自动识别。',...(ambiguous.size||ambiguousMedia.size?['发布者源包含重复的单集标识或媒体地址，无法据此精确匹配 Apple 单集；请核对原站后明确选择。']:[])]};
  // Keep all bounded identities for matching, without exposing the non-displayed
  // archive or inflating API responses. Object spread/JSON omit this index.
  Object.defineProperty(result,FEED_IDENTITIES,{value:{ids:seen,mediaOwners,ambiguous,ambiguousMedia}});
  return result;
}
function htmlAttributes(tag) {
  const result=Object.create(null),text=tag.replace(/^<\/?[^\s/>]+/,'').replace(/\/?>$/,'');
  const pattern=/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;let position=0,count=0;
  while(position<text.length){
    pattern.lastIndex=position;const match=pattern.exec(text);
    if(!match){if(text.slice(position).trim())return Object.create(null);break;}
    if(++count>128)return Object.create(null);
    position=pattern.lastIndex;
    try{const key=match[1].toLowerCase();if(!Object.hasOwn(result,key))result[key]=decodeEntities(match[2]??match[3]??match[4]??'');}catch{return Object.create(null);}
  }
  return result;
}
function* htmlElements(html) {
  // Only actual start tags count. Ignore comments, raw-text elements and inert
  // subtrees; a stale JSON example inside a comment/template is not page state.
  const tagName=/<\/?([a-zA-Z][a-zA-Z0-9:-]*)/y;
  const inert=[];let position=0;
  while(position<html.length) {
    const start=html.indexOf('<',position);if(start<0)return;
    if(html.startsWith('<!--',start)){const end=html.indexOf('-->',start+4);if(end<0)return;position=end+3;continue;}
    if(/^<[!?]/.test(html.slice(start,start+2))){const end=html.indexOf('>',start+2);if(end<0)return;position=end+1;continue;}
    tagName.lastIndex=start;const match=tagName.exec(html);
    if(!match){if(/^<\/?[a-zA-Z]/.test(html.slice(start,start+3)))return;position=start+1;continue;}
    let end=tagName.lastIndex,quote='';
    for(;end<html.length;end++){
      const character=html[end];
      if(quote){if(character===quote)quote='';}
      else if(character==='"'||character==="'")quote=character;
      else if(character==='>')break;
      else if(character==='<')return;
    }
    if(end===html.length)return;
    const tag=html.slice(start,end+1);position=end+1;
    const name=match[1].toLowerCase(),closing=tag.startsWith('</');
    if(closing){if(inert.at(-1)===name)inert.pop();continue;}
    if(name==='plaintext')return;
    if(['template','svg','math'].includes(name)){inert.push(name);continue;}
    if(['script','style','textarea','title','xmp','iframe','noembed','noframes','noscript'].includes(name)) {
      const end=new RegExp('</'+name+'\\s*>','ig');end.lastIndex=position;const finish=end.exec(html);if(!finish)return;
      const body=html.slice(position,finish.index);position=end.lastIndex;
      if(name==='script'&&!inert.length)yield {name,attrs:htmlAttributes(tag),body};
      continue;
    }
    if(!inert.length)yield {name,attrs:htmlAttributes(tag),body:''};
  }
}
export function publisherFeeds(html,url) {
  const feeds=[];
  for(const element of htmlElements(html)) {
    if(element.name!=='link')continue;
    const attrs=element.attrs,href=safeLink(attrs.href,url);
    if(href&&attrs.rel?.toLowerCase().split(/\s+/).includes('alternate')&&['application/rss+xml','application/atom+xml'].includes(mime(attrs.type))&&!feeds.some(item=>item.url===href))feeds.push({url:href,title:small(attrs.title)||'发布者 RSS / Atom'});
    if(feeds.length===10)break;
  }
  return feeds;
}
export function parseXiaoyuzhouPage(html,url) {
  const source=publicUrl(url),match=source.pathname.match(/^\/(podcast|episode)\/([a-f0-9]{24})\/?$/);
  if(!isXiaoyuzhou(url)||!match)throw new PublicSourceError('SOURCE_IDENTITY','请提供小宇宙官方节目或单集分享链接');
  let state;
  for(const element of htmlElements(html)) {
    if(element.name==='script'&&element.attrs.id==='__NEXT_DATA__'&&element.attrs.type==='application/json') {
      if(state)throw new PublicSourceError('SOURCE_TYPE','小宇宙公开页面含重复状态数据');
      try{state=JSON.parse(element.body);}catch{throw new PublicSourceError('SOURCE_TYPE','小宇宙公开页面数据无效');}
    }
  }
  const page=state?.props?.pageProps,show=page?.podcast;
  if((match[1]==='podcast'&&show?.pid!==match[2])||(match[1]==='episode'&&page?.episode?.eid!==match[2]))throw new PublicSourceError('SOURCE_IDENTITY','小宇宙页面未提供与链接匹配的公开节目数据');
  const candidates=match[1]==='episode'?[page.episode]:Array.isArray(show.episodes)?show.episodes:[];
  const episodes=[];
  for(const item of candidates.slice(0,PODCAST_LIMITS.episodes)) {
    if(!/^[a-f0-9]{24}$/.test(item?.eid)||item.status!=='NORMAL'||item.payType!=='FREE'||item.isPrivateMedia!==false||item.media?.source?.mode!=='PUBLIC'||
       (match[1]==='podcast'&&item.pid!==match[2])||item.enclosure?.url!==item.media.source.url)continue;
    const media=mediaItem(item.media.source.url,item.media.mimeType,item.media.size,url);
    if(!media)continue;
    const context=publisherContext({source_url:`https://www.xiaoyuzhoufm.com/episode/${item.eid}`,platform:'xiaoyuzhou',
      show:show?.title||item.podcast?.title,publisher:show?.author||item.podcast?.author,published:item.pubDate,
      description:publisherText(item.shownotes)||publisherText(item.description)});
    episodes.push({id:hash(item.eid),title:small(item.title)||'未命名单集',source_url:`https://www.xiaoyuzhoufm.com/episode/${item.eid}`,
      ...(context?{transcription_context:context}:{}),
      language:'',duration:seconds(item.duration),published:small(item.pubDate),media:[media],transcripts:[]});
  }
  if(!episodes.length)throw new PublicSourceError('SOURCE_ACCESS','此小宇宙页面没有同时明确标记免费、非私有、公开媒体的可导入单集。请使用主播公开 RSS 或合法本地文件');
  return {kind:'feed',source_type:'xiaoyuzhou_public_page',title:small(show?.title||page?.episode?.podcast?.title||page?.episode?.title)||'小宇宙公开播客',feed_url:source.href,language:'',episodes,feeds:[],
    truncated:match[1]==='podcast',warnings:['仅列出此公开页面当前展示、明确免费且非私有的单集，不是完整订阅。','此入口只提供公开媒体；未获取时间戳文字稿，简介、时间轴和平台 AI 摘要不会冒充原文。']};
}
function subtitleText(text) {
  const stripped=text.replace(/<[^<>]*>/g,'');
  try{return decodeEntities(stripped.replace(/&nbsp;/g,' ')).trim();}catch{throw new Error('字幕含不支持的字符实体');}
}
function cueTime(value) {
  if(!/^(?:\d{2,}:)?[0-5]\d:[0-5]\d[.,]\d{3}$/.test(value))throw new Error('文字稿时间格式无效');
  return value.replace(',','.').split(':').reduce((n,v)=>n*60+Number(v),0);
}
export function parsePublisherTranscript(text,type) {
  let segments=[];
  if(mime(type)==='application/json') {
    let data;try{data=JSON.parse(text);}catch{throw new Error('发布者 JSON 文字稿无效');}
    if(!Array.isArray(data?.segments)||data.segments.length>PODCAST_LIMITS.segments)throw new Error('仅支持有界的 Podcasting 2.0 segments 时间戳 JSON');
    segments=data.segments.map(cue=>({start:cue?.startTime??cue?.start,end:cue?.endTime??cue?.end,text:cue?.body??cue?.text,speaker:typeof cue?.speaker==='string'?cue.speaker:null}));
  } else {
    const normalized=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
    if(type==='text/vtt'&&!/^WEBVTT(?:[ \t]|\n|$)/.test(normalized))throw new Error('发布者返回的内容不是 WebVTT');
    const blocks=normalized.split(/\n\s*\n/);
    for(const [blockIndex,block] of blocks.entries()) {
      if(!block.trim())continue;
      if(type==='text/vtt'&&blockIndex===0&&/^WEBVTT(?:[ \t]|\n|$)/.test(block)){
        if(block.includes('-->'))throw new Error('WebVTT 头部与字幕缺少空行');
        continue;
      }
      if(type==='text/vtt'&&/^(?:NOTE(?:\s|$)|STYLE(?:\s|$)|REGION(?:\s|$))/.test(block)){
        if(block.includes('-->'))throw new Error('WebVTT 头部与字幕缺少空行，或元数据含无效时间');
        continue;
      }
      const lines=block.split('\n'),i=lines.findIndex(line=>line.includes('-->'));
      if(i<0||i>1||lines.filter(line=>line.includes('-->')).length!==1)throw new Error('文字稿存在无法识别或缺少分隔的字幕块，未导入部分结果');
      const match=lines[i].match(/^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/);if(!match)throw new Error('文字稿时间格式无效');
      const start=cueTime(match[1]),end=cueTime(match[2]),payload=lines.slice(i+1).join('\n');
      const {text:body,speaker}=type==='text/vtt'?Coconut.vttPayload(payload):{text:subtitleText(payload),speaker:null};
      if(!body)throw new Error('文字稿包含空白字幕，未导入部分结果');
      segments.push({start,end,text:body,speaker});
    }
  }
  if(!segments.length||segments.length>PODCAST_LIMITS.segments)throw new Error('文字稿为空或片段过多');
  let prior=-1;
  return segments.map((cue,index)=>{
    if(!Number.isFinite(cue.start)||!Number.isFinite(cue.end)||cue.start<0||cue.end<cue.start||cue.end>PODCAST_LIMITS.duration||cue.start<prior||typeof cue.text!=='string'||!cue.text.trim()||cue.text.length>12000)throw new Error('发布者文字稿的时间戳或正文无效（最多6小时）');
    prior=cue.start;
    return {id:'segment-'+(index+1),start:cue.start,end:cue.end,text:cue.text.trim(),speaker:type==='text/vtt' ? cue.speaker||null : cue.speaker?.slice(0,120)||null};
  });
}
// Directory titles/dates are display metadata, not identity. Only the requested
// Apple track inside the requested collection can identify a publisher episode.
function appleId(value){return (typeof value==='string'&&/^[1-9]\d{0,19}$/.test(value))||(Number.isSafeInteger(value)&&value>0)?String(value):'';}
export function matchAppleEpisode(results,collectionId,trackId,episodes,identityIndex) {
  const tracks=Array.isArray(results)?results.filter(item=>item?.kind==='podcast-episode'&&appleId(item.collectionId)===collectionId&&appleId(item.trackId)===trackId):[];
  if(tracks.length!==1)return null;
  const track=tracks[0],guid=typeof track.episodeGuid==='string'?track.episodeGuid.trim():'';
  const guidHash=guid&&guid.length<=4096?hash(guid):'';
  const mediaUrl=typeof track.episodeUrl==='string'?safeLink(track.episodeUrl):'';
  if(identityIndex){
    if(identityIndex.ambiguous.has(guidHash)||identityIndex.ambiguousMedia.has(mediaUrl))return null;
    const identities=new Set([identityIndex.ids.has(guidHash)?guidHash:null,identityIndex.mediaOwners.get(mediaUrl)].filter(Boolean));
    // A contradictory identity outside the 200-item UI is still a conflict.
    if(identities.size!==1)return null;
  }
  const matches=episodes.filter(episode=>(guidHash&&episode.id===guidHash)||(mediaUrl&&episode.media.some(media=>media.url===mediaUrl)));
  // Conflicting GUID/enclosure identities or reused media must never silently
  // turn a shared episode into a different episode, even with the same title.
  if(matches.length!==1||matches[0].identity_ambiguous)return null;
  return {episode:matches[0],matched_by:matches[0].id===guidHash?'publisher_guid':'enclosure_url'};
}
// Only normalized, optional chapters are shared. The caller still obtains the
// episode from a checked feed and validates the enclosure before any media GET.
function chapterReader(fetchResource,now) {
  const recent=new Map(),pending=new Map();
  async function read(url,signal) {
    try{
      const sidecar=await fetchResource(url,{signal,maxBytes:256*1024,timeoutMs:5000,
        types:new Set(['application/json+chapters','application/json','text/plain'])});
      const payload=JSON.parse(textBody(sidecar));
      return Coconut.publisherChapters(Array.isArray(payload?.chapters)?payload.chapters.slice(0,500)
        .map(item=>({start:item?.startTime,title:item?.title})):null);
    }catch{return [];}
  }
  return function chapters(feedUrl,episode,signal) {
    const key=hash(JSON.stringify([feedUrl,episode]));
    const hit=recent.get(key),time=now();
    if(hit&&time>=hit.checked&&time-hit.checked<FEED_SNAPSHOT_LIMITS.ttlMs)return hit.chapters;
    recent.delete(key);
    let request=pending.get(key);
    if(!request){
      request={controller:new AbortController(),waiters:new Set()};
      pending.set(key,request);
      read(episode.chapters_url,request.controller.signal).then(chapters=>{
        if(pending.get(key)!==request)return;
        pending.delete(key);
        if(chapters.length){
          if(recent.size>=CHAPTER_CACHE_ENTRIES)recent.delete(recent.keys().next().value);
          recent.set(key,{checked:now(),chapters});
        }
        for(const receive of request.waiters)receive(chapters);
      });
    }
    // Cancelling a subtitle check must not cancel a sibling media request.
    return new Promise((resolve,reject)=>{
      const receive=chapters=>{
        signal?.removeEventListener('abort',cancel);
        resolve(chapters);
      };
      const cancel=()=>{
        request.waiters.delete(receive);
        if(!request.waiters.size){
          pending.delete(key);
          request.controller.abort();
        }
        reject(signal.reason);
      };
      request.waiters.add(receive);
      signal?.addEventListener('abort',cancel,{once:true});
      if(signal?.aborted)cancel();
    });
  };
}
export function createPodcastSources({fetchResource=fetchPublic,now=Date.now,downloadPolicy=podcastDownloadPolicyFromEnvironment()}={}) {
  const policy=validatePodcastDownloadPolicy(downloadPolicy);
  function limitRequests(message) {
    let active=0;
    return async action=>{
      if(active>=PODCAST_LIMITS.concurrent)throw new Error(message);
      active++;
      try{return await action();}finally{active--;}
    };
  }
  // Slow media transfers must not prevent checking for an author's transcript.
  const bounded=limitRequests('最多同时处理两个播客请求，请稍后重试');
  const mediaTransfer=limitRequests('最多同时下载两个播客媒体，请稍后重试');
  // RSS requests are independent. Only completed feed snapshots can be reused.
  // Transcript and media bodies always use real fetches.
  const snapshots=new Map();let generation=0;
  let readChapters=chapterReader(fetchResource,now);
  const copyFeed=value=>{
    const copy=structuredClone(value);
    if(value[FEED_IDENTITIES])Object.defineProperty(copy,FEED_IDENTITIES,{value:structuredClone(value[FEED_IDENTITIES])});
    return copy;
  };
  const checkSignal=signal=>{if(signal?.aborted)throw signal.reason||new DOMException('Cancelled','AbortError');};
  const overlaps=(left,right)=>[...left].some(key=>right.has(key));
  function invalidate(keys,ticket) {
    for(const [key,entry] of snapshots)if(overlaps(keys,entry.keys)&&(!ticket||entry.generation<ticket.generation)){
      snapshots.delete(key);
    }
  }
  function beginRefresh(url) {
    const ticket={keys:new Set([url]),generation:++generation};
    invalidate(ticket.keys,ticket);return ticket;
  }
  function remember(result,resource,ticket,signal) {
    checkSignal(signal);
    ticket.keys.add(publicUrl(resource.url).href);invalidate(ticket.keys,ticket);
    const checked=now();result.feed_checked_at=new Date(checked).toISOString();result.feed_reused=false;
    // Conservatively skip warming from any older concurrent refresh. This also
    // covers redirect aliases only learned after a newer failed refresh, without
    // retaining an unbounded per-URL generation/tombstone registry.
    if(ticket.generation!==generation||isXiaoyuzhou(resource.url)||isXiaoyuzhou([...ticket.keys][0]))return result;
    const bytes=resource.body.byteLength;
    if(bytes>PODCAST_LIMITS.metadataBytes)return result;
    for(const [key,entry] of snapshots)if(checked-entry.checked>=FEED_SNAPSHOT_LIMITS.ttlMs)snapshots.delete(key);
    while(snapshots.size>=FEED_SNAPSHOT_LIMITS.entries||[...snapshots.values()].reduce((total,entry)=>total+entry.bytes,0)+bytes>FEED_SNAPSHOT_LIMITS.sourceBytes)snapshots.delete(snapshots.keys().next().value);
    snapshots.set(result.feed_url,{keys:new Set(ticket.keys),generation:ticket.generation,checked,bytes,value:copyFeed(result)});
    return result;
  }
  function cached(url,signal) {
    checkSignal(signal);const time=now();
    for(const [key,entry] of snapshots){
      if(time-entry.checked>=FEED_SNAPSHOT_LIMITS.ttlMs||time<entry.checked){snapshots.delete(key);continue;}
      if(entry.keys.has(url)){const result=copyFeed(entry.value);result.feed_reused=true;return result;}
    }
    return null;
  }
  async function feed(url,signal,reuse=false,refreshTicket=null) {
    const input=publicUrl(url),xiaoyuzhou=isXiaoyuzhou(input.href);
    checkSignal(signal);
    if(reuse&&!xiaoyuzhou){const prior=cached(input.href,signal);if(prior)return prior;}
    const ticket=refreshTicket||beginRefresh(input.href);
    ticket.keys.add(input.href);invalidate(ticket.keys,ticket);
    const resource=await fetchResource(input.href,{signal,maxBytes:PODCAST_LIMITS.metadataBytes,types:xiaoyuzhou?PAGE_TYPES:FEED_TYPES});
    checkSignal(signal);
    if(xiaoyuzhou)return parseXiaoyuzhouPage(textBody(resource),resource.url);
    return remember(parsePodcastFeed(textBody(resource),resource.url),resource,ticket,signal);
  }
  async function discover({url}={}, {signal}={},ticket) {
    const input=publicUrl(url);
    checkSignal(signal);
    try {
    if(/(?:^|\.)spotify\.com$/.test(input.hostname))throw new Error('Spotify 链接不能用于提取音轨。请提供该节目的原发布者公开 RSS，或合法取得的音视频文件');
    if(['podcasts.apple.com','itunes.apple.com'].includes(input.hostname)) {
      const id=input.pathname.match(/\/id(\d+)(?:\/|$)/)?.[1];if(!id)throw new Error('请使用含节目 ID 的 Apple Podcasts 分享链接');
      const episodeIds=input.searchParams.getAll('i'),episodeId=episodeIds[0];
      if(episodeIds.length>1||(episodeIds.length&&!/^[1-9]\d{0,19}$/.test(episodeId)))throw new Error('Apple 单集 ID 无效，请重新复制官方单集分享链接');
      const country=input.pathname.match(/^\/([a-z]{2})\//)?.[1]||'us';
      const lookup=await fetchResource(`https://itunes.apple.com/lookup?id=${id}&entity=podcast&country=${country}`,{signal,maxBytes:1024*1024,types:JSON_TYPES});
      let data;try{data=JSON.parse(textBody(lookup));}catch{throw new Error('Apple 目录返回无效数据');}
      const show=Array.isArray(data.results)&&data.results.find(item=>appleId(item.collectionId)===id&&item.kind==='podcast'&&item.feedUrl);
      if(!show)throw new Error('Apple 目录未提供此节目的公开 RSS；请提供原发布者 RSS 或合法本地文件');
      const result=await feed(show.feedUrl,signal,false,ticket);
      if(!episodeId)return {...result,resolved_from:input.href,warnings:[...result.warnings,'已通过 Apple 公开目录找到发布者 RSS；仅使用 RSS 中发布的文件。']};
      let matched=null;
      try {
        const directory=await fetchResource(`https://itunes.apple.com/lookup?id=${id}&entity=podcastEpisode&country=${country}&limit=200`,{signal,maxBytes:PODCAST_LIMITS.metadataBytes,types:JSON_TYPES});
        matched=matchAppleEpisode(JSON.parse(textBody(directory)).results,id,episodeId,result.episodes,result[FEED_IDENTITIES]);
      } catch(error) {if(signal?.aborted)throw error;}
      const selection={status:matched?'matched':'choice_required',apple_episode_id:episodeId,...(matched?{episode_id:matched.episode.id,matched_by:matched.matched_by}:{})};
      return {...result,resolved_from:input.href,episode_selection:selection,...(matched?{episodes:[matched.episode],truncated:false}:{}),
        warnings:[...result.warnings,matched?'已用 Apple 单集 ID 与发布者 GUID / 媒体地址精确匹配，只显示此集；仍需点击后才保存或获取文字稿、音视频。':'此分享链接指向单集，但未能在有界公开目录与 RSS 中唯一匹配；请在列表中明确选择对应单集。不会按标题猜测或自动取最新一集，较早内容可打开原站查找。']};
    }
    const resource=await fetchResource(input.href,{signal,maxBytes:PODCAST_LIMITS.metadataBytes,types:PAGE_TYPES,inspectMedia:true,maxMediaBytes:PODCAST_LIMITS.mediaBytes});
    checkSignal(signal);
    if(isMediaType(resource.type))return {kind:'media',title:small(decodeURIComponent(new URL(resource.url).pathname.split('/').pop()||'公开媒体')),feed_url:'',episodes:[],feeds:[],media:mediaItem(resource.url,resource.type,resource.length,resource.url),warnings:['仅获取了媒体响应头，尚未下载；没有文字稿，不会自动识别。媒体时长将在播放时由浏览器确认。']};
    const text=textBody(resource);
    if(!['text/html','application/xhtml+xml'].includes(resource.type))return remember(parsePodcastFeed(text,resource.url),resource,ticket,signal);
    const feeds=publisherFeeds(text,resource.url);
    if(isXiaoyuzhou(input.href)&&!feeds.length)return parseXiaoyuzhouPage(text,resource.url);
    // No hidden platform API, arbitrary JSON-state media extraction or authentication fallback.
    if(!feeds.length)throw new Error(['xiaoyuzhoufm.com','www.xiaoyuzhoufm.com'].includes(input.hostname)?'小宇宙此公开页面未声明可用 RSS。请提供主播公开 RSS 或合法本地音视频；节目简介和时间轴不是完整文字稿':'此页面未声明公开 RSS / Atom，请提供发布者 RSS 或音视频文件直链');
    return {kind:'choices',title:'选择发布者公开源',feed_url:'',episodes:[],feeds,warnings:['页面入口不是单集导入；选择 RSS 后，还需明确选择一集。']};
    } finally {
      if(signal?.aborted)for(const [key,entry] of snapshots)if(entry.generation===ticket.generation)snapshots.delete(key);
    }
  }
  async function chosen(data,signal,reuse=false) {
    const chaptersFor=readChapters;
    if(!data||typeof data.episodeId!=='string'||!/^[a-f0-9]{64}$/.test(data.episodeId))throw new PublicSourceError('SOURCE_IDENTITY','请先明确选择一集播客');
    const input=publicUrl(data.feedUrl);
    let url=input.href;
    if(Object.hasOwn(data,'episodeUrl')) {
      // Older projects saved the sliding show list as feed_url. Their original
      // source_url can recover the episode only when its publisher ID hashes to
      // the already saved episode_id; it never authorizes another source.
      if(!isXiaoyuzhou(input.href))throw new PublicSourceError('SOURCE_IDENTITY','仅小宇宙来源支持永久单集链接');
      url=xiaoyuzhouEpisodeUrl(data.episodeUrl,data.episodeId);
    } else if(isXiaoyuzhou(input.href)&&input.pathname.startsWith('/episode/')) {
      // publicUrl already rejected credentials and signed/token query fields.
      // Ordinary share parameters do not belong to a durable episode identity.
      input.search='';
      url=xiaoyuzhouEpisodeUrl(input.href,data.episodeId);
    }
    let current=await feed(url,signal,reuse);
    if(isXiaoyuzhou(url)&&new URL(url).pathname.startsWith('/episode/'))xiaoyuzhouEpisodeUrl(current.feed_url,data.episodeId);
    let episode=current.episodes.find(item=>item.id===data.episodeId);
    if(!episode)throw new PublicSourceError('SOURCE_IDENTITY','所选单集不在当前公开源列表中，请刷新来源后重选');
    if(current.source_type==='xiaoyuzhou_public_page') {
      const permanent=xiaoyuzhouEpisodeUrl(episode.source_url,data.episodeId);
      // Media acquisition must check the permanent page itself even when an API
      // caller still supplies a show URL containing the selected episode.
      if(!reuse&&!new URL(current.feed_url).pathname.startsWith('/episode/')) {
        current=await feed(permanent,signal);
        xiaoyuzhouEpisodeUrl(current.feed_url,data.episodeId);
        episode=current.episodes.find(item=>item.id===data.episodeId);
        if(!episode)throw new PublicSourceError('SOURCE_IDENTITY','所选单集不在当前公开源列表中，请刷新来源后重选');
      }
      // Discovery keeps the show list; a selected project's durable source must
      // outlive that list's display window.
      current={...current,feed_url:permanent};
    }
    async function getContext(caller=signal) {
      checkSignal(caller);
      const context=episode.transcription_context;
      if(!episode.chapters_url)return context;
      const chapters=await chaptersFor(current.feed_url,episode,caller);
      checkSignal(caller);
      return chapters.length?Coconut.transcriptionContext({...context,source_url:episode.source_url,platform:context?.platform||'podcast_rss',chapters}):context;
    }
    return {current,episode,getContext};
  }
  async function importEpisode(data, {signal,authorOnly=false}={}) {
    const {current,episode,getContext}=await chosen(data,signal,true),available=episode.transcripts.filter(t=>t.supported);
    if(authorOnly&&!available.length)return episode.transcripts.length
      ? {status:'unavailable',message:'发布者声明的文字稿格式暂不支持'}
      : {status:'author_captions_absent'};
    if(!available.length){
      const context=await getContext();
      return {status:'needs_transcription',episode:context?{...episode,transcription_context:context}:episode,feed_url:current.feed_url,feed_checked_at:current.feed_checked_at,feed_reused:current.feed_reused,message:'此单集没有可导入的发布者时间戳文字稿；可选择合法字幕文件，不会自动识别或下载模型。'};
    }
    let transcript;
    if(data.transcriptUrl)transcript=available.find(item=>item.url===data.transcriptUrl);
    else {
      const selection=selectPublisherTranscript(episode);
      if(authorOnly&&selection.status!=='default')return {status:'language_required',message:'请选择发布者文字稿',
        tracks:available.filter(track=>!track.selection_conflict).map(track=>({value:track.url,label:(track.language||'未标明语言')+' · '+track.type}))};
      if(selection.status!=='default')throw new Error('发布者文字稿语言未知或与单集语言不一致，请明确选择要导入的文字稿语言');
      transcript=available.find(track=>track.url===selection.transcript_url);
    }
    if(!transcript)throw new Error('所选文字稿不在此单集当前公开源中');
    if(transcript.selection_conflict)throw new Error('发布者对同一文字稿地址提供了冲突标注，请选择其他文字稿或先听原声');
    // A feed and its file host can label the same SubRip format differently.
    const formats=SRT_TYPES.has(transcript.type)?SRT_TYPES:[transcript.type];
    const types=new Set([...formats,'text/plain','application/octet-stream']);
    const resource=await fetchResource(transcript.url,{signal,maxBytes:PODCAST_LIMITS.transcriptBytes,types});
    const segments=parsePublisherTranscript(textBody(resource),transcript.type);
    const context=await getContext();
    const medium=episode.media[0];
    const document={schema_version:1,title:episode.title,source_url:episode.source_url,language:transcript.language||null,segments,
      provenance:{kind:'publisher_transcript',caption_method:'publisher_provided',caption_track:transcript.url,subtitle_check:'found',language_basis:transcript.language?(transcript.language_source==='inherited'?'publisher_metadata_inherited':'publisher_metadata'):'unknown',review_status:'unreviewed',source_platform:'podcast_rss',...(medium?{source_medium:medium.kind}:{}),...(episode.duration&&episode.duration<=PODCAST_LIMITS.duration?{media_duration:episode.duration}:{})},
      podcast_source:{feed_url:current.feed_url,episode_id:episode.id,transcript_url:transcript.url,...(medium?{media_url:medium.url,media_kind:medium.kind}:{})},
      ...(context?{transcription_context:context}:{})};
    return {status:'ready',document,episode,feed_url:current.feed_url,feed_checked_at:current.feed_checked_at,feed_reused:current.feed_reused};
  }
  async function openEpisodeMedia(data,{signal}={}) {
    if(data&&Object.hasOwn(data,'transcriptUrl'))throw new Error('仅打开原始媒体时不能指定文字稿');
    // This explicit choice only resolves publisher metadata. Even an advertised
    // transcript is untouched, and acquiring media still needs downloadMedia's
    // separate fresh-feed validation and bounded fetch.
    const {current,episode,getContext}=await chosen(data,signal,true);
    checkSignal(signal);
    const medium=episode.media[0];
    if(!medium)throw new PublicSourceError('SOURCE_ACCESS','所选单集没有可用的公开音视频 enclosure，请刷新来源后重选');
    if(episode.duration>PODCAST_LIMITS.duration)throw new PublicSourceError('SOURCE_LIMIT','此单集时长超过6小时');
    if(medium.length>PODCAST_LIMITS.mediaBytes)throw new PublicSourceError('SOURCE_LIMIT','发布者声明的媒体超过下载大小上限（最多200 MiB）');
    const context=await getContext();
    return {status:'needs_transcription',episode:context?{...episode,transcription_context:context}:episode,feed_url:current.feed_url,feed_checked_at:current.feed_checked_at,feed_reused:current.feed_reused};
  }
  async function downloadMedia(data,{signal,consume,onProgress,resume}={}) {
    const maxBytes=data?.maxBytes??PODCAST_LIMITS.mediaBytes;
    if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>PODCAST_LIMITS.mediaBytes)throw new PublicSourceError('SOURCE_LIMIT','媒体下载大小上限无效');
    let media,getContext;
    if(data?.feedUrl) {
      const selected=await chosen(data,signal),{episode}=selected;
      if(episode.duration>PODCAST_LIMITS.duration)throw new PublicSourceError('SOURCE_LIMIT','此单集时长超过6小时');
      media=episode.media.find(item=>item.url===data.mediaUrl);
      if(!media)throw new PublicSourceError('SOURCE_IDENTITY','媒体链接不在所选单集当前的公开 enclosure 中');
      if(media.length>maxBytes)throw new PublicSourceError('SOURCE_LIMIT','发布者声明的媒体超过本次下载大小上限（最多200 MiB）');
      getContext=selected.getContext;
    } else {media={url:publicUrl(data?.url).href};}
    const types=new Set(['audio/mpeg','audio/mp3','audio/mp4','audio/x-m4a','audio/aac','audio/wav','audio/wave','audio/x-wav','audio/ogg','audio/flac','audio/x-flac','audio/webm','video/mp4','video/webm','video/ogg','video/quicktime']);
    const consumedMedia=(resource,context)=>{
      const kind=resource.type.startsWith('video/')?'video':'audio';
      if(media.kind&&media.kind!==kind)throw new PublicSourceError('SOURCE_TYPE','媒体类型与发布者 enclosure 声明不符');
      return {body:resource.body,type:resource.type,kind,filename:kind==='video'?'podcast-video':'podcast-audio',
        ...(resource.length!=null?{size:resource.length}:{}),...(resource.transfer?{transfer:resource.transfer}:{}),
        ...(context?{transcription_context:context}:{})};
    };
    // Start the media request immediately. Streaming consumers need the same
    // context as buffered callers before they commit the verified recording.
    const stop=new AbortController(),contextSignal=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
    // On cancellation let the media request finish its cleanup and report the
    // transport error, even if the optional chapter request settles first.
    const lookup=getContext?.(contextSignal).catch(error=>{if(!contextSignal.aborted)throw error;});
    let streamed;
    async function saveMedia(value){
      const interrupt=error=>stop.abort(error);
      value.body.once?.('error',interrupt);
      try{
        const context=await lookup;
        checkSignal(contextSignal);
        streamed=consumedMedia(value,context);
        await consume(streamed);
      }finally{value.body.off?.('error',interrupt);}
    }
    const fetchMedia=async()=>fetchResource(media.url,{signal,onProgress,maxBytes,timeoutMs:policy.timeoutMs,idleTimeoutMs:policy.idleTimeoutMs,types,
      ...(consume?{resume,consume:saveMedia}:{})});
    const [resource,context]=await Promise.all([fetchMedia(),lookup]).finally(()=>stop.abort());
    checkSignal(signal);
    if(streamed){const {body,transfer,...metadata}=streamed;return metadata;}
    const kind=resource.type.startsWith('video/')?'video':'audio';
    if(media.kind&&media.kind!==kind)throw new PublicSourceError('SOURCE_TYPE','媒体类型与发布者 enclosure 声明不符');
    if(!resource.body.length)throw new PublicSourceError('SOURCE_TRANSFER','媒体文件为空');
    if(consume){const value=consumedMedia(resource,context);await consume(value);const {body,transfer,...metadata}=value;return metadata;}
    return {body:resource.body,type:resource.type,kind,filename:kind==='video'?'podcast-video':'podcast-audio',...(context?{transcription_context:context}:{})};
  }
  return {get downloadPolicy(){return policy;},discover:async(data={},options={})=>{
    // Explicit refresh invalidates a valid source even if admission is busy or
    // the caller has already cancelled. It must never leave a stale fallback.
    const url=publicUrl(data.url).href;
    // A previous redirect may have changed or disappeared. Clear the tiny
    // completed cache on explicit discovery rather than retain historical alias
    // authority or an unbounded invalidation registry. Cold imports can still
    // keep two sources; sibling imports from the displayed feed share one.
    snapshots.clear();
    // A late response from before this discovery can only warm its old cache.
    readChapters=chapterReader(fetchResource,now);
    const ticket=beginRefresh(url);
    return bounded(()=>discover(data,options,ticket));
  },importEpisode:(...args)=>bounded(()=>importEpisode(...args)),openEpisodeMedia:(...args)=>bounded(()=>openEpisodeMedia(...args)),downloadMedia:(...args)=>mediaTransfer(()=>downloadMedia(...args))};
}
