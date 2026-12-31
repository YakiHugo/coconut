#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {createReadStream} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {localClient,readJSON} from './client.mjs';

const help=`Coconut · 本机书架与文字稿

coconut list [--source podcast|youtube|bilibili|x|local|media|text|collection] [--without-summary]
coconut show <key>
coconut search <关键词> [--in <key>]
coconut transcript <key> [--from 10m --to 20m | --cue <id>] [--library <epoch>]
coconut export <key> --format markdown
coconut summary get <key>
coconut notes list <key>
coconut summary save <key> --file <文件或 ->
coconut notes add <key> --file <文件或 ->
coconut notes add <key> --cue <id> --text <笔记> --version <epoch:revision>
coconut add <公开单集、视频或媒体链接>
coconut import <本机音视频文件>
coconut transcribe <key>
coconut status <key>
coconut wait <key> [--timeout <秒>]
coconut skill

通用选项  --json  --port <端口>  -h, --help
默认连接 127.0.0.1 的 COCONUT_PORT 或 8080，桌面版请用 --port 47831。
写入从文件或标准输入读取 JSON，key 和 token 原样取自 transcript --json。
摘要用 {key, token, answer, citations}，笔记用 {key, token, cue, text}。`;

const commands=new Map([
  ['list',['source','without-summary']],['show',[]],['search',['in']],
  ['transcript',['from','to','cue','library']],['export',['format']],
  ['summary get',[]],['summary save',['file']],['notes list',[]],['notes add',['file','cue','text','version']],
  ['add',[]],['import',[]],['transcribe',[]],['status',[]],['wait',['timeout']],['skill',[]]
]);

function parse(args){
  const strings=['port','source','in','from','to','cue','format','file','text','version','timeout','library'];
  const {positionals,values,tokens}=parseArgs({args,allowPositionals:true,tokens:true,options:{
    ...Object.fromEntries(strings.map(key=>[key,{type:'string'}])),
    'without-summary':{type:'boolean'},json:{type:'boolean'},help:{type:'boolean',short:'h'}
  }});
  if(values.help||!args.length)return {command:'help',values};
  const [command,...rest]=positionals;
  const action=['summary','notes'].includes(command)?`${command} ${rest.shift()}`:command;
  const allowed=commands.get(action);
  if(!allowed||rest.length!==(['list','skill'].includes(command)?0:1)||rest[0]===''){
    throw Error('命令或参数不正确。运行 coconut --help 查看用法。');
  }
  const seen=new Set();
  for(const token of tokens){
    if(token.kind!=='option')continue;
    const key=token.name;
    if(seen.has(key)||!['port','json',...allowed].includes(key)||token.value==='')throw Error(`请检查 --${key} 选项。`);
    seen.add(key);
  }
  return {command,action,arg:rest[0],values};
}

async function save(action,key,options,request){
  const summary=action==='summary save';
  let input;
  if(options.file){
    if(options.cue||options.version||options.text)throw Error('--file 不能和笔记参数混用。');
    if(options.file==='-'&&process.stdin.isTTY)throw Error('请从管道传入 JSON 或指定文件。');
    input=await readJSON(options.file==='-'?process.stdin:createReadStream(options.file));
  }else if(!summary&&options.cue&&options.version&&options.text){
    const [epoch,revision,extra]=options.version.split(':');
    if(extra!==undefined||!/^[1-9]\d*$/.test(revision))throw Error('请使用读取时的 epoch:revision。');
    input={key,token:{epoch,revision:Number(revision)},cue:options.cue,text:options.text};
  }else throw Error('请用 --file 指定带有 key 和 token 的结果 JSON。');
  const fields=summary?['answer','citations']:['cue','text'];
  if(input?.key!==key||!input.token||Object.keys(input).some(k=>!['key','token',...fields].includes(k))){
    throw Error('请核对结果文件的篇目、版本和字段。');
  }
  const {token,...result}=input;
  const receipt=await request(`/api/v1/library/${summary?'summary':'note'}`,{json:{protocolVersion:1,expected:token,...result}});
  if(receipt?.key!==key||receipt.token?.epoch!==token.epoch||!(receipt.token.revision>token.revision)){
    throw Error('未能核验写入回执，请重新读取篇目后再操作。');
  }
  return {key,token:receipt.token};
}

function format(result,command){
  if(typeof result==='string')return result;
  if(Array.isArray(result))return result.map(item=>format(item,command)).join('\n');
  if(result.markdown!==undefined)return result.markdown;
  const {key,title,token}=result;
  const lines=[[key,title,token&&`${token.epoch}:${token.revision}`].filter(Boolean).join('\t')];
  if(result.status)lines.push([result.status,result.jobId,result.message].filter(Boolean).join('\t'));
  if(command==='show')lines.push(`${result.source} · ${result.totalSegments} 段 · ${result.duration} 秒 · ${result.hasSummary?'有摘要':'无摘要'}`);
  for(const cue of result.segments||[]){
    lines.push(`[${cue.id}] ${cue.start}–${cue.end}s ${cue.speaker?cue.speaker+' · ':''}${cue.text}`);
  }
  if(result.summary!==undefined){
    const s=result.summary;
    if(s)lines.push(`${s.freshness} · ${s.provider}`,s.answer,`引用 ${s.citations.join('、')}`);
    else lines.push('暂无摘要');
  }
  for(const note of result.notes||[])lines.push(`[${note.type} ${note.id}] ${note.note}`);
  return lines.join('\n');
}

async function run({command,action,arg,values}){
  if(command==='help')return help;
  if(command==='skill')return readFile(new URL('../skills/coconut/SKILL.md',import.meta.url),'utf8');
  const request=localClient(values.port??process.env.COCONUT_PORT??'8080');
  if(action==='summary save'||action==='notes add')return save(action,arg,values,request);
  if(['add','import','transcribe','status','wait'].includes(command)){
    const {runJob}=await import('./jobs.mjs');
    return runJob(command,arg,values,request);
  }
  const {readLibrary}=await import('./read.mjs');
  return readLibrary(command,arg,values,request);
}

// Untrusted titles and transcripts are data, including in an interactive terminal.
const terminal=text=>text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,'');
const args=process.argv.slice(2);
try{
  const parsed=parse(args);
  const result=await run(parsed);
  const text=parsed.values.json?JSON.stringify(result):terminal(format(result,parsed.command));
  if(text)process.stdout.write(text.endsWith('\n')?text:text+'\n');
}catch(error){
  const {code='command_failed',message,status}=error;
  process.stderr.write((args.includes('--json')?JSON.stringify({code,error:message,status}):terminal(message))+'\n');
  process.exitCode=1;
}
