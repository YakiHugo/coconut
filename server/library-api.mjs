import {randomUUID} from 'node:crypto';
import Core from '../reader/core.js';
import Summary from '../reader/summary.js';
import {LIBRARY_BODY_BYTES,libraryError} from './library-store.mjs';

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fields=(value,names)=>object(value)&&Object.keys(value).length===names.length&&names.every(name=>Object.hasOwn(value,name));
const content=value=>Core.hasNoteContent(value)&&value.isWellFormed();

function appendResult(store,data,summary){
  const resultFields=summary?['answer','citations']:['cue','text'];
  if(!fields(data,['protocolVersion','key','expected',...resultFields])||data.protocolVersion!==1||
    !fields(data.expected,['epoch','revision'])||typeof data.expected.epoch!=='string'||
    !Number.isSafeInteger(data.expected.revision)||data.expected.revision<1){
    throw libraryError('invalid_request','请提供文档标识、读取时的书架版本及当前操作所需的字段。');
  }
  const {key,expected}=data,record=store.get(key);
  if(!record||record.deleted)throw libraryError('not_found','书架中找不到这篇文稿。',404);
  if(expected.epoch!==record.token.epoch)throw libraryError('epoch_conflict','书架已变化，请重新读取。',409);
  if(expected.revision!==record.token.revision)throw libraryError('revision_conflict','文稿已变化，请重新读取并核对。',409);

  // Validate for the reader, but commit the original payload so opaque fields survive.
  const doc=record.document;
  if(Core.isReadingCollection(doc)||Core.isAudioProject(doc))throw libraryError('no_transcript','请先取得文字稿。');
  let validated;
  try{validated=Core.validate(doc);}catch(error){
    if(error.constructor!==Error)throw error;
    throw libraryError('invalid_document','当前文字稿未通过阅读校验，无法追加结果。');
  }
  let document;
  if(summary){
    const {answer,citations}=data;
    if(!content(answer)||answer.length>Summary.LIMITS.answerCharacters||!Array.isArray(citations)||
      !citations.length||citations.length>Summary.LIMITS.chunks||new Set(citations).size!==citations.length){
      throw libraryError('invalid_summary',`请提供不超过 ${Summary.LIMITS.answerCharacters} 字符的摘要和 1–${Summary.LIMITS.chunks} 个不重复的引用。`);
    }
    const {ready,plan}=Core.summaryReadiness(validated);
    if(!ready)throw libraryError('invalid_document','当前原文无法完整保存为摘要依据。');
    const ids=new Set(plan.source.map(cue=>cue.id));
    if(citations.some(id=>!content(id)||!ids.has(id)))throw libraryError('invalid_citation','引用必须来自当前文字稿。');
    if(doc.ai_answers!==undefined&&!Array.isArray(doc.ai_answers))throw libraryError('invalid_document','无法保留原有阅读记录。');
    const entry={purpose:'summary',provider:'external_agent',question:'外部助手提交的整篇摘要',answer,citations,
      input_snapshot:{version:1,segments:plan.source}};
    document={...doc,ai_answers:[...(doc.ai_answers||[]),entry]};
  }else{
    const {cue,text}=data;
    if(!content(cue)||!content(text)||!validated.segments.some(segment=>segment.id===cue)){
      throw libraryError('invalid_note','请提供当前文字稿的片段标识和非空笔记。');
    }
    const {notes={}}=doc;
    if(!object(notes)||Object.hasOwn(notes,cue)&&typeof notes[cue]!=='string'){
      throw libraryError('invalid_document','无法保留原有片段笔记。');
    }
    const prior=Object.hasOwn(notes,cue)?notes[cue]:'';
    document={...doc,notes:{...notes,[cue]:prior?`${prior}\n\n${text}`:text}};
  }
  const {token}=store.commit({protocolVersion:1,epoch:expected.epoch,action:'put',receiptKey:randomUUID(),key,expected,document});
  return {protocolVersion:1,key,token};
}

/** Called only after the bridge's host, origin and Fetch Metadata checks. */
export async function handleLibraryRequest({req,pathname,origin,json,store,unavailable}){
  if(!pathname.startsWith('/api/v1/library'))return false;
  const fail=(status,code,message)=>{json(status,{protocolVersion:1,code,error:message});return true;};
  try{
    if(pathname==='/api/v1/library/migration'&&req.method!=='GET')return fail(410,'migration_retired','Browser migration has been retired; preserve and export browser recovery data.');
    if(req.method==='GET'&&pathname==='/api/v1/library'){
      json(200,store?.describe()||{protocolVersion:1,enabled:false,browserMigration:'not_started',...(unavailable?{unavailable}:{})});return true;
    }
    const result=pathname==='/api/v1/library/summary'||pathname==='/api/v1/library/note';
    const write=result||pathname==='/api/v1/library/commit'||pathname==='/api/v1/library/batch';
    if(!write&&!['/api/v1/library/catalog','/api/v1/library/document','/api/v1/library/migration'].includes(pathname))return fail(404,'not_found','Unknown library endpoint');
    if(!store)return fail(503,unavailable?.code||'library_disabled','Canonical library is unavailable; browser data remains unchanged');
    if(req.method==='GET'&&!write){
      const params=new URL(req.url,origin).searchParams;
      // Reads are explicitly versioned too, so future clients cannot silently downgrade.
      if(params.get('protocolVersion')!=='1')return fail(400,'invalid_request','Library protocolVersion=1 required');
      if(pathname.endsWith('/migration')){if(params.has('index')){json(200,store.migration.readChunk(params.get('migrationId'),Number(params.get('index'))));return true;}const status=store.migration.status(params.get('migrationId'));json(status?200:404,status||{protocolVersion:1,epoch:store.describe().epoch,state:'absent'});return true;}
      if(pathname.endsWith('/document')){const record=store.get(params.get('key'));json(record?200:404,{protocolVersion:1,record});return true;}
      if(params.get('after')&&(!params.has('sequence')||!params.has('epoch')))return fail(400,'invalid_request','Continuation requires epoch and sequence');
      const page=store.list({limit:params.has('limit')?Number(params.get('limit')):50,after:params.get('after')||'',expectedSequence:params.has('sequence')?Number(params.get('sequence')):undefined});
      if(params.has('epoch')&&params.get('epoch')!==page.epoch)throw libraryError('epoch_conflict','Library identity changed',409);
      json(200,{protocolVersion:1,...page});return true;
    }
    if(req.method!=='POST'||!write)return fail(405,'method_not_allowed','Method not allowed');
    if(req.headers.origin!==origin)return fail(403,'origin_required','Same-origin request required');
    if(req.headers['content-type']?.split(';')[0]!=='application/json')return fail(400,'invalid_request','Use application/json');
    const declared=req.headers['content-length'];
    if(declared&&(!/^\d+$/.test(declared)||Number(declared)>LIBRARY_BODY_BYTES)){req.resume();return fail(413,'request_too_large','Request exceeds library byte budget');}
    const chunks=[];let bytes=0;
    for await(const chunk of req){bytes+=chunk.length;if(bytes>LIBRARY_BODY_BYTES)return fail(413,'request_too_large','Request exceeds library byte budget');chunks.push(chunk);}
    let data;try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{return fail(400,'invalid_request','Invalid JSON');}
    if(result)json(200,appendResult(store,data,pathname.endsWith('/summary')));
    else json(200,pathname.endsWith('/batch')?store.commitBatch(data):store.commit(data));
    return true;
  }catch(error){return fail(error.status||503,error.libraryCode||'library_unavailable',error.libraryCode?error.message:'Library operation failed; no save receipt was issued');}
}
