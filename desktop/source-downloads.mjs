/** Private, bounded download prefixes. A checkpoint never authorizes a source
 * or produces a playable file. Public HTTP must revalidate the representation. */
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isStrongETag,isMediaType} from './public-http.mjs';

const hours24=24*3600*1000;
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const missing=error=>{if(error.code!=='ENOENT')throw error;};
const changed=()=>Object.assign(Error('原声下载断点已变化，请重新下载'),{status:409});

export async function createDownloadPrefixes({directory,privatePath,atomic,limit}){
 const part=id=>path.join(directory,id+'.part'),meta=id=>path.join(directory,id+'.resume');
 const active=new Set();
 // Serialize maintenance with acquiring a binding, never with the network.
 let queue=Promise.resolve();
 function serialize(operation){
  const next=queue.then(operation);
  queue=next.catch(()=>{});
  return next;
 }
 const clear=async id=>{
  if(!hex(id))throw changed();
  for(const file of [meta(id),part(id)])if(await privatePath(file).catch(missing))await fs.unlink(file).catch(missing);
 };
 const signature=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
 function valid(t){
  return t&&hex(t.urlHash)&&isStrongETag(t.etag)&&typeof t.type==='string'&&isMediaType(t.type)&&
   Number.isSafeInteger(t.totalBytes)&&t.totalBytes>0&&t.totalBytes<=limit&&
   Number.isSafeInteger(t.offset)&&t.offset>=0&&t.offset<t.totalBytes;
 }
 async function prune(){
  const entries=[];
  const ids=new Set((await fs.readdir(directory)).filter(name=>/^[a-f0-9]{64}\.(part|resume)$/.test(name)).map(name=>name.slice(0,64)));
  for(const id of ids){
   if(active.has(id))continue;
   const info=await privatePath(meta(id)).catch(missing);
   if(!info||Date.now()-info.mtimeMs>hours24){if(!active.has(id))await clear(id);}
   else entries.push({id,time:info.mtimeMs});
  }
  // Finished downloads are not part of this budget. Only disposable partials
  // may be evicted; an explicit retry can always start again from byte zero.
  for(const {id} of entries.sort((a,b)=>b.time-a.time).slice(4))if(!active.has(id))await clear(id);
 }
 await prune();
 async function verifyBytes(id,length,expected,allowTail=false){
  const bytes=await privatePath(part(id)).catch(missing);
  if(!bytes||bytes.size<length||bytes.size>limit||(!allowTail&&bytes.size!==length))return null;
  const handle=await fs.open(part(id),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
   const stamp=signature(await handle.stat({bigint:true})),digest=createHash('sha256');
   for await(const block of handle.createReadStream({autoClose:false,start:0,end:length-1}))digest.update(block);
   if(signature(await fs.lstat(part(id),{bigint:true}))!==stamp||digest.copy().digest('hex')!==expected)return null;
   return {stamp,digest};
  }finally{await handle.close();}
 }
 async function recover(id){
  const info=await privatePath(meta(id)).catch(missing);
  if(!info||info.size>4096||Date.now()-info.mtimeMs>hours24)return null;
  let value;
  try{value=JSON.parse(await fs.readFile(meta(id),'utf8'));}catch(err){if(err instanceof SyntaxError)return null;throw err;}
  if(!valid(value)||value.binding!==id||!hex(value.sha256)||!value.offset)return null;
  const {offset,totalBytes,etag,urlHash,type}=value;
  const verified=await verifyBytes(id,offset,value.sha256,true);
  return verified&&{resume:{offset,totalBytes,etag,urlHash,type},...verified};
 }
 async function acquire(id){
  if(!hex(id)||active.has(id))throw changed();
  active.add(id);
  let prior;
  try{prior=await recover(id);}catch(error){active.delete(id);throw error;}
  return {
   resume:prior?.resume,
   async open(transfer){
    if(!valid(transfer))throw changed();
    const {offset,totalBytes,etag,urlHash,type}=transfer;
    let handle;
    if(offset){
     if(!prior||!Object.entries(prior.resume).every(([key,value])=>transfer[key]===value))throw changed();
     await privatePath(part(id));
     handle=await fs.open(part(id),fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW);
     try{
      if(signature(await handle.stat({bigint:true}))!==prior.stamp)throw changed();
      // Discard an uncheckpointed tail left by a hard process stop.
      await handle.truncate(offset);
     }catch(error){await handle.close();throw error;}
    }else{
     await clear(id);
     handle=await fs.open(part(id),'wx',0o600);
    }
    const digest=offset?prior.digest:createHash('sha256');
    let last=offset;
    return {file:part(id),handle,digest,offset,
     async verify(expected){
      if(!await verifyBytes(id,totalBytes,expected))throw changed();
     },
     async checkpoint(size,final=false){
      if(size<=last||size>=totalBytes||!final&&size-last<4*1024*1024)return;
      await handle.sync();
      await atomic(meta(id),JSON.stringify({binding:id,offset:size,totalBytes,etag,urlHash,type,sha256:digest.copy().digest('hex')}));
      last=size;
     }};
   },
   release(discard){
    return serialize(async()=>{
     try{if(discard)await clear(id);}
     finally{active.delete(id);}
     await prune();
    });
   }
  };
 }
 return {
  acquire:id=>serialize(()=>acquire(id)),
  discard:id=>serialize(()=>{if(!active.has(id))return clear(id);})
 };
}
