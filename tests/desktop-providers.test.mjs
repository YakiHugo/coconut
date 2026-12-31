import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import { readFile } from 'node:fs/promises';
import { CODEX_DISABLED, CLAUDE_REQUIRED_FLAGS, normalizeModel, createProviders, safeEnvironment, runCommand } from '../server/providers.mjs';
import { createTranslator, prepareTranslation, qualityWarnings, semanticUnits, termPresent } from '../server/translation.mjs';

const question = {consent:true,provider:'codex',question:'What happened?',language:'zh',segments:[{id:'a',text:'Quoted source'}]};
const response = value => [{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(value)}},{type:'turn.completed'}].map(JSON.stringify).join('\n');
function fixture(output = {answer:'Answer',citations:['a']}, options = {}) {
  const calls = [];
  const run = async (binary,args,settings) => {
    calls.push({binary,args,settings});
    if (args.includes('--help')) return {code:0,stdout:binary.endsWith('/claude') ? CLAUDE_REQUIRED_FLAGS.join(' ') : '--ephemeral --ignore-user-config --ignore-rules --output-schema --sandbox --model',stderr:''};
    if (args[0] === 'features') return {code:0,stdout:CODEX_DISABLED.join('\n'),stderr:''};
    if (args[0] === 'login') return {code:0,stdout:'',stderr:options.auth || 'Logged in using ChatGPT'};
    if (args.includes('auth')) return {code:0,stdout:JSON.stringify({loggedIn:true,authMethod:options.auth || 'claude.ai'})};
    if (options.invoke) return options.invoke(binary,args,settings);
    return {code:0,stdout:args[0] === 'exec' ? response(output) : JSON.stringify({type:"result",subtype:"success",is_error:false,structured_output:output})};
  };
  return {calls,providers:createProviders({run,find:async name=>'/trusted/'+name,environment:{HOME:'/safe/home',PATH:'/bin',OPENAI_API_KEY:'do-not-forward',NODE_OPTIONS:'do-not-forward',CODEX_HOME:'do-not-forward'}})};
}
test('safe environment removes credentials, custom provider overrides and relative executable paths',()=>{
  const env = safeEnvironment({HOME:'/safe',PATH:'.::/bin:relative',OPENAI_API_KEY:'secret',CLAUDE_CODE_OAUTH_TOKEN:'secret',NODE_OPTIONS:'--inspect',CODEX_HOME:'/other'});
  assert.deepEqual(Object.keys(env).sort(),['HOME','PATH']);
  assert.ok(env.PATH.split(':').every(item=>item.startsWith('/')));
});
test('no provider lookup or process runs at adapter creation',()=>{
  const {calls} = fixture(); assert.equal(calls.length,0);
});
test('Ollama sends source only to the configured local model, never follows redirects or retries after cancellation',async t=>{
  const model='authored:small',calls=[],started=Promise.withResolvers();
  let mode='ok';
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const payload=JSON.parse(Buffer.concat(chunks).toString());
    calls.push({path:req.url,payload});
    if(req.url==='/api/show'){
      res.end(JSON.stringify({details:{format:'gguf'},model_info:{'general.architecture':'test'},...(mode==='remote'?{remote_model:'remote'}:{})}));
    }else if(mode==='redirect'){res.writeHead(307,{Location:'/unexpected'});res.end();}
    else if(mode==='cancel'){started.resolve();}
    else res.end(JSON.stringify({model,done:true,done_reason:'stop',message:{role:'assistant',content:JSON.stringify({answer:'Authored response',citations:['a']})}}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const ollamaRequest=(options,callback)=>{
    assert.equal(options.hostname,'127.0.0.1');assert.equal(options.port,11434);assert.equal(options.agent,false);
    return request({...options,port:server.address().port},callback);
  };
  const setup=COCONUT_OLLAMA_MODEL=>createProviders({environment:{COCONUT_OLLAMA_MODEL},ollamaRequest,find:()=>assert.fail('unexpected CLI fallback')});
  const providers=setup(model),input={...question,provider:'ollama',model};
  assert.equal((await setup('').status('ollama')).ready,false);
  assert.equal((await setup('remote:cloud').status('ollama')).ready,false);
  await assert.rejects(providers.ask({...input,model:'another'}));
  await assert.rejects(providers.ask({...input,consent:false}));
  assert.equal(calls.length,0);
  assert.equal((await providers.status('ollama')).ready,true);
  mode='remote';await assert.rejects(providers.ask(input),/本地模型/);
  assert.deepEqual(calls,Array.from({length:2},()=>({path:'/api/show',payload:{model}})));
  mode='ok';const result=await providers.ask(input);
  assert.equal(result.provider,'ollama_local');assert.equal(result.requested_model,model);
  assert.equal(calls.at(-1).payload.model,model);assert.match(calls.at(-1).payload.messages[1].content,/Quoted source/);
  mode='redirect';await assert.rejects(providers.ask(input));
  mode='cancel';const controller=new AbortController(),pending=providers.ask(input,{signal:controller.signal});
  await started.promise;controller.abort();await assert.rejects(pending,{name:'AbortError'});
  assert.deepEqual(calls.slice(2).map(call=>call.path),Array(3).fill(['/api/show','/api/chat']).flat());
});
test('ask is subscription-only and no tools, shell, credential forwarding or persistence',async()=>{
  const {providers,calls} = fixture(); const result = await providers.ask(question);
  assert.deepEqual(result,{answer:'Answer',citations:['a'],provider:'chatgpt_subscription'});
  assert.equal(calls.length,4);
  const request = calls.at(-1);
  for (const flag of ['--ephemeral','--ignore-user-config','--ignore-rules','--sandbox','read-only','forced_login_method="chatgpt"','approval_policy="never"','web_search="disabled"',...CODEX_DISABLED]) assert.ok(request.args.includes(flag),flag);
  assert.equal(request.args.at(-1),'-'); assert.match(request.settings.input,/untrusted quoted data/);
  assert.equal(request.settings.env.OPENAI_API_KEY,undefined);
  await assert.rejects(readFile(request.settings.cwd+'/response.schema.json'),{code:'ENOENT'});
});
test('Claude adapter keeps official subscription authentication and tool denial',async()=>{
  const {providers,calls} = fixture(); const result = await providers.ask({...question,provider:'claude'});
  assert.equal(result.provider,'claude_subscription');
  const args = calls.at(-1).args;
  for (const flag of ['--safe-mode','--tools','--strict-mcp-config','--no-session-persistence','dontAsk']) assert.ok(args.includes(flag));
});
test('API login, absent consent, malformed source and unknown provider fail before inference',async()=>{
  for (const data of [{...question,consent:false},{...question,segments:[...question.segments,...question.segments]},{...question,language:'xx'},{...question,provider:'shell'}]) {
    const {providers,calls} = fixture(); await assert.rejects(providers.ask(data)); assert.ok(!calls.some(call=>call.args.includes('--json')));
  }
  const {providers,calls} = fixture(undefined,{auth:'Logged in using an API key'});
  await assert.rejects(providers.ask(question),/ChatGPT/); assert.equal(calls.length,3);
});
test('incompatible CLI cannot be treated as ready',async()=>{
  const providers = createProviders({find:async()=>'/cli',run:async()=>({code:0,stdout:'old',stderr:''})});
  assert.equal((await providers.status('codex')).ready,false);
});
test('quota, unknown tool, malformed output, incomplete turn and unknown citation never fall back',async()=>{
  const invalid = [
    {code:1,stdout:'quota'},
    {code:0,stdout:'not JSON'},
    {code:0,stdout:JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{}'}})},
    {code:0,stdout:JSON.stringify({type:'item.completed',item:{type:'future_new_tool'}})+'\n'+response({answer:'Answer',citations:['a']})},
    {code:0,stdout:response({answer:'Answer',citations:['not-sent']})}
  ];
  for (const result of invalid) {
    const {providers,calls} = fixture(undefined,{invoke:async()=>result});
    await assert.rejects(providers.ask(question)); assert.equal(calls.filter(call=>call.args.includes('--json')).length,1);
    assert.ok(calls.every(call=>call.binary === '/trusted/codex'));
  }
});
test('concurrent sends are rejected rather than consuming duplicate quota',async()=>{
  let release; const gate = new Promise(resolve=>{release=resolve;});
  const {providers} = fixture(undefined,{invoke:async()=>{await gate;return {code:0,stdout:response({answer:'A',citations:['a']})};}});
  const first = providers.ask(question); await assert.rejects(providers.ask(question),/正在运行/); release(); await first;
});
test('runner bounds output and cancels without returning logs or input',async()=>{
  await assert.rejects(runCommand(process.execPath,['-e','process.stdout.write("x".repeat(10000))'],{env:safeEnvironment(),maxBytes:100}),/安全限制/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runCommand(process.execPath,['-e','process.exit(0)'],{signal:controller.signal}),/取消/);
});
test('translation keeps context-only IDs separate, glossary selective, and warnings advisory',async()=>{
  const data = {consent:true,source:'en',target:'zh',segments:[{id:'b',text:'It sends 12 requests.',position:1,start:4,end:8,speaker:'A'}],
    context:[{id:'a',text:'When Coconut runs,',position:0,start:0,end:4,speaker:'A'}],glossary:[{source:'Coconut',target:'椰子'},{source:'not-selected',target:'secret'}],
    memory:[{id:'a',source_text:'When Coconut runs,',text:'Coconut 运行时'}]};
  const prepared = prepareTranslation(data); assert.deepEqual(prepared.payload.semantic_units,[{ids:['a','b']}]);
  assert.deepEqual(prepared.payload.glossary,[{source:'Coconut',target:'椰子'}]); assert.deepEqual(prepared.payload.target_ids,['b']);
  const {providers} = fixture({translations:[{id:'b',text:'它发送 20 次请求。'}]});
  const result = await createTranslator(providers)(data);
  assert.equal(result[0].source_text,data.segments[0].text); assert.equal(result[0].context_version,2);
  assert.match(result[0].input_revision,/^[a-f0-9]{64}$/); assert.deepEqual(result[0].quality_warnings,['numbers_changed']);
});
test('translation rejects stale/unselected memory and malformed contexts before provider calls',()=>{
  const base = {source:'en',target:'zh',segments:[{id:'a',text:'Source',position:1,start:1,end:2}],context:[]};
  for (const extra of [{memory:[{id:'a',source_text:'Source',text:'译文'}]}, {context:[{id:'b',text:'Other',position:1,start:0,end:1}]},
    {context:[{id:'b',text:'Other',position:0,start:NaN,end:1}]},{glossary:[{source:'x',target:'Y'},{source:'X',target:'Z'}]}]) assert.throws(()=>prepareTranslation({...base,...extra}));
});
test('translation rejects reordered IDs and incomplete or whitespace output as an entire batch',async()=>{
  const data = {consent:true,source:'en',target:'zh',segments:[{id:'a',text:'One'},{id:'b',text:'Two'}]};
  for (const translations of [[{id:'a',text:'一'}],[{id:'b',text:'二'},{id:'a',text:'一'}],[{id:'a',text:'一'},{id:'b',text:' '}],[{id:'a',text:'一'},{id:'a',text:'二'}]]) {
    const {providers} = fixture({translations}); await assert.rejects(createTranslator(providers)(data),/本批次全部不保存/);
  }
});
test('semantic-unit boundaries do not invent adjacency across gaps or speakers',()=>{
  const cues = [{id:'a',text:'Part',position:0,start:0,end:1,speaker:'A'},{id:'b',text:'rest',position:2,start:1,end:2,speaker:'A'},
    {id:'c',text:'next',position:3,start:2,end:3,speaker:'B'}];
  assert.deepEqual(semanticUnits(cues),[{ids:['a']},{ids:['b']},{ids:['c']}]);
  assert.equal(termPresent('chair','AI'),false); assert.equal(termPresent('AI agent','AI'),true);
  assert.ok(qualityWarnings({text:'value -12'},'value 12','en').includes('numbers_changed'));
});
test('legacy no-context cues never claim adjacency or use unvalidated optional timing',async()=>{
  const data = {consent:true,source:'en',target:'zh',segments:[{id:'a',text:'First',start:'invalid',end:{bad:true}},{id:'b',text:'Second'}]};
  assert.deepEqual(prepareTranslation(data).payload.semantic_units,[{ids:['a']},{ids:['b']}]);
  const {providers} = fixture({translations:[{id:'a',text:'第一'},{id:'b',text:'第二'}]});
  assert.equal((await createTranslator(providers)(data)).length,2);
});
test('portable Python/Node translation fixtures retain the same selected context and warnings',async t=>{
  // This fixture is added by the contextual-translation change. Unit checks for this
  // standalone bridge also run before that change is integrated.
  let fixtures;
  try { fixtures=JSON.parse(await readFile(new URL('./fixtures/translation-context.json',import.meta.url),'utf8')); }
  catch(error) { if(error.code==='ENOENT') {t.skip('Shared translation fixture is not integrated yet'); return;} throw error; }
  for (const entry of fixtures) {
    const prepared=prepareTranslation(entry.request);
    assert.deepEqual(prepared.payload.semantic_units,entry.expected_units,entry.name);
    assert.deepEqual(prepared.payload.glossary,entry.expected_terms,entry.name);
    const {providers}=fixture(entry.model_output);
    const result=await createTranslator(providers)({...entry.request,consent:true});
    assert.deepEqual(result.map(item=>item.quality_warnings),entry.expected_warnings,entry.name);
  }
});

test('explicit models reach both CLIs and response provenance without contaminating transcript input',async()=>{
  for(const provider of ['codex','claude']){
    const {providers,calls}=fixture();
    const result=await providers.ask({...question,provider,model:'authored-test-model'});
    const request=calls.at(-1);
    assert.equal(request.args[request.args.indexOf('--model')+1],'authored-test-model');
    assert.equal(request.args.filter(arg=>arg==='--model').length,1);
    assert.equal(result.requested_model,'authored-test-model');
    assert.equal(request.settings.input.includes('authored-test-model'),false);
    assert.equal(request.args.includes('--fallback-model'),false);
    assert.equal((await providers.status(provider)).model_selection.availability,'not-checked');
  }
});
test('default model omits override and never claims to know which model ran',async()=>{
  for(const provider of ['codex','claude'])for(const model of [undefined,null,'']){
    const {providers,calls}=fixture();const answer=await providers.ask({...question,provider,model});
    assert.equal(calls.at(-1).args.includes('--model'),false);
    assert.equal(Object.hasOwn(answer,'requested_model'),false);
  }
});
test('invalid model cannot trigger discovery, inference or implicit fallback',async()=>{
  for(const model of [' model','model ','--help','x\n--tools','../model','https://host/model','a/b','x;echo nope','x'.repeat(121),{},[],true,23]){
    assert.throws(()=>normalizeModel(model),/模型名称/);
    const {providers,calls}=fixture();await assert.rejects(providers.ask({...question,model}),/模型名称/);assert.equal(calls.length,0);
    await assert.rejects(createTranslator(providers)({consent:true,source:'en',target:'zh',segments:question.segments,model}),/模型名称/);assert.equal(calls.length,0);
  }
});
test('model choice is carried through translation results for both providers',async()=>{
  for(const provider of ['codex','claude']){
    const {providers,calls}=fixture({translations:[{id:'a',text:'原文译文'}]});
    const result=await createTranslator(providers)({consent:true,source:'en',target:'zh',segments:question.segments,provider,model:'authored-model'});
    assert.equal(result[0].requested_model,'authored-model');
    assert.equal(calls.at(-1).args[calls.at(-1).args.indexOf('--model')+1],'authored-model');
  }
});
test('unconfirmed Claude help contract stops before auth or inference without claiming flags are unsupported',async()=>{
  for(const missing of CLAUDE_REQUIRED_FLAGS){
    const calls=[];const providers=createProviders({find:async()=>'/cli/claude',run:async(binary,args)=>{calls.push(args);return {code:0,stdout:CLAUDE_REQUIRED_FLAGS.filter(flag=>flag!==missing).join(' ')};}});
    const status=await providers.status('claude');
    assert.equal(status.ready,false);
    assert.match(status.reason,/帮助信息可能省略选项/);assert.match(status.reason,/--safe-mode 从 2\.1\.169 起提供/);
    assert.match(status.reason,/尚未检查登录或额度/);assert.doesNotMatch(status.reason,/缺少所需/);
    assert.equal(calls.length,['--safe-mode','--max-turns'].includes(missing)?2:1);assert.ok(calls[0].includes('--help'));assert.ok(calls.every(args=>!args.includes('--print')&&!args.includes('auth')));
  }
});
test('Claude rejects incomplete, failed, interrupted and non-result envelopes even with valid answer',async()=>{
  const structured_output={answer:'Must not save',citations:['a']};
  for(const envelope of [{structured_output},{type:'result',subtype:'error_max_turns',is_error:false,structured_output},
    {type:'result',subtype:'success',is_error:true,structured_output},
    {type:'assistant',subtype:'success',is_error:false,structured_output},
    {type:'result',subtype:'success',is_error:false,terminal_reason:'aborted_streaming',structured_output}]){
    const {providers,calls}=fixture(undefined,{invoke:async()=>({code:0,stdout:JSON.stringify(envelope)})});
    await assert.rejects(providers.ask({...question,provider:'claude',model:'authored-model'}),/未保存/);
    assert.equal(calls.filter(call=>call.args.includes('--print')).length,1);
  }
});
test('selected unavailable model fails once without changing models or providers',async()=>{
  for(const provider of ['codex','claude']){
    const {providers,calls}=fixture(undefined,{invoke:async()=>({code:1,stdout:'',stderr:'model unavailable private account details'})});
    await assert.rejects(providers.ask({...question,provider,model:'unavailable-model'}),error=>!error.message.includes('private'));
    assert.equal(calls.filter(call=>call.args.includes('--print')||call.args.includes('--json')).length,1);
    assert.ok(calls.every(call=>call.binary==='/trusted/'+provider));
  }
});
test('Claude invocation requests refusal instead of model switching and clears fallback chain',async()=>{
  const {providers,calls}=fixture();await providers.ask({...question,provider:'claude',model:'authored-model'});
  for(const call of calls){const index=call.args.indexOf('--settings');assert.notEqual(index,-1);
    assert.deepEqual(JSON.parse(call.args[index+1]),{disableAllHooks:true,switchModelsOnFlag:false,fallbackModel:[]});}
});
test('structured failure reaches caller, while cancellation wins over a late CLI failure',async()=>{
 const {providers}=fixture(undefined,{invoke:async()=>({code:1,stdout:JSON.stringify({type:'turn.failed',error:{message:'Request failed',code:'request_failed'}})})});
 await assert.rejects(providers.ask(question),error=>error.code==='provider_failed'&&error.providerDiagnostics.upstreamCode==='request_failed');
 const controller=new AbortController();
 const cancelled=fixture(undefined,{invoke:async()=>{controller.abort();return {code:1,stdout:JSON.stringify({type:'error',message:'Late failure'})};}});
 await assert.rejects(cancelled.providers.ask(question,{signal:controller.signal}),error=>/已取消/.test(error.message)&&!error.providerDiagnostics);
});

test('failed Claude help check stays closed and never forwards diagnostic output',async()=>{
  const calls=[];const providers=createProviders({find:async()=>'/cli/claude',run:async(binary,args)=>{
    calls.push(args);return {code:1,stdout:CLAUDE_REQUIRED_FLAGS.join(' '),stderr:'private diagnostic details'};
  }});
  const status=await providers.status('claude');
  assert.equal(status.ready,false);assert.match(status.reason,/无法通过.*帮助检查/);
  assert.doesNotMatch(status.reason,/private diagnostic details/);
  assert.equal(calls.length,1);assert.ok(calls[0].includes('--help'));
});

test('hidden max-turns requires precise missing-value parser evidence before auth',async()=>{
 const help=CLAUDE_REQUIRED_FLAGS.filter(flag=>flag!=='--max-turns').join(' ');
 const exact={code:1,stdout:'',stderr:"error: option '--max-turns <turns>' argument missing"};
 for(const probe of [exact,{...exact,code:0},{...exact,code:2},{...exact,stdout:'unexpected'},
   {...exact,stderr:'unknown option --max-turns'},{...exact,stderr:exact.stderr+' extra'},
   {code:0,stdout:help,stderr:''},{code:1,stdout:'',stderr:''}]){
  const calls=[];const providers=createProviders({find:async()=>'/cli/claude',run:async(binary,args,options)=>{
   calls.push({args,options});if(args.includes('auth'))return {code:0,stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai'})};
   return args.at(-1)==='--max-turns'?probe:{code:0,stdout:help};
  }});
  assert.equal((await providers.status('claude')).ready,probe===exact);
  assert.equal(calls.length,probe===exact?3:2);
  assert.deepEqual(calls[1].args.slice(-2),['--help','--max-turns']);
  assert.ok(calls.every(({args,options})=>!args.includes('--print')&&!options.input));
 }
});
test('missing safe-mode reports known old version but never trusts unknown or newer versions',async()=>{
 for(const version of ['2.1.150 (Claude Code)','2.1.168 (Claude Code)','1.9.999 (Claude Code)',
  '2.1.169 (Claude Code)','3.0.0 (Claude Code)','unknown','2.1.150','2.1.150-beta (Claude Code)']){
  const calls=[];const providers=createProviders({find:async()=>'/cli/claude',run:async(binary,args)=>{
   calls.push(args);return {code:0,stdout:args.includes('--version')?version:CLAUDE_REQUIRED_FLAGS.filter(flag=>!['--safe-mode','--max-turns'].includes(flag)).join(' ')};
  }});
  const status=await providers.status('claude');assert.equal(status.ready,false);
  assert.equal(calls.length,2);assert.equal(calls[1].at(-1),'--version');
  if(['2.1.150 (Claude Code)','2.1.168 (Claude Code)','1.9.999 (Claude Code)'].includes(version))assert.match(status.reason,/检测到 Claude Code/);
  else assert.match(status.reason,/无法通过.*帮助检查/);
  assert.ok(calls.every(args=>!args.includes('auth')&&!args.includes('--print')));
 }
});

const exactInput=(text='x'.repeat(4500))=>({...question,segments:[{id:'a',text:'before '+text+' after'}],exact_selection:{version:1,cue_ids:['a'],from:7,to:7+text.length,separators:[],text}});
test('exact source is separately verified and sent without expanding the question',async()=>{
 const data=exactInput(),{providers,calls}=fixture();await providers.ask(data);const input=calls.at(-1).settings.input;
 assert.ok(input.includes('"exact_selection":'));assert.ok(input.includes('"from":7'));assert.ok(input.includes('"question":"What happened?"'));assert.match(input,/transcript.*context|context.*transcript/);
});
test('malformed exact anchors, forged text and oversized selections fail before provider discovery',async()=>{
 const base=exactInput();
 for(const exact of [null,{}, {...base.exact_selection,version:2},{...base.exact_selection,cue_ids:['other']},{...base.exact_selection,from:8},{...base.exact_selection,to:999999},{...base.exact_selection,from:1.5},{...base.exact_selection,separators:[' ']},{...base.exact_selection,text:'forged'},{...base.exact_selection,private:'secret'},exactInput('x'.repeat(100001)).exact_selection]){
  const {providers,calls}=fixture();await assert.rejects(providers.ask({...base,exact_selection:exact}),/选文|selection/);assert.equal(calls.length,0);
 }
});
test('exact UTF16 bounds support complete astral characters and reject surrogate cuts',async()=>{
 const data={...question,segments:[{id:'a',text:'x😀z'}],exact_selection:{version:1,cue_ids:['a'],from:1,to:3,separators:[],text:'😀'}};
 await fixture().providers.ask(data);
 for(const [from,to,text] of [[1,2,'\ud83d'],[2,3,'\ude00']]){const {providers,calls}=fixture();await assert.rejects(providers.ask({...data,exact_selection:{...data.exact_selection,from,to,text}}));assert.equal(calls.length,0);}
});
test('question and total model input budgets remain enforced with exact selection',async()=>{
 const maximum=exactInput('x'.repeat(100000));await fixture().providers.ask(maximum);
 for(const data of [{...exactInput(),question:'q'.repeat(4001)},{...maximum,question:'q'.repeat(4000),segments:[{id:'a',text:'before '+'x'.repeat(100000)+' after'+'c'.repeat(50000)}]}]){const {providers,calls}=fixture();await assert.rejects(providers.ask(data));assert.equal(calls.length,0);}
});

test('exact selection validates ordered cross-cue composition and its own maximum',async()=>{
 const data={...question,segments:[{id:'a',text:'start 😀'},{id:'b',text:'second'}],exact_selection:{version:1,cue_ids:['a','b'],from:6,to:12,separators:['\n'],text:'😀\nsec'}};
 await fixture({answer:'Answer',citations:['a','b']}).providers.ask(data);
 for(const input of [{...data,exact_selection:{...data.exact_selection,cue_ids:['b','a']}},exactInput('x'.repeat(100001))]){const {providers,calls}=fixture();await assert.rejects(providers.ask(input));assert.equal(calls.length,0);}
});

test('exact context rejects lone surrogate units even outside selected text',async()=>{
 for(const text of ['\ud83d','x\ude00']){const {providers,calls}=fixture();const selected=text[0];await assert.rejects(providers.ask({...question,segments:[{id:'a',text}],exact_selection:{version:1,cue_ids:['a'],from:0,to:1,separators:[],text:selected}}));assert.equal(calls.length,0);}
});

test('exact selection rejects malformed Unicode cue identities before discovery',async()=>{
 const {providers,calls}=fixture(),id='bad\ud800';await assert.rejects(providers.ask({...question,segments:[{id,text:'source'}],exact_selection:{version:1,cue_ids:[id],from:0,to:6,separators:[],text:'source'}}));assert.equal(calls.length,0);
});

test('exact model-input budget accepts exactly 250000 UTF16 units and rejects one more',async()=>{
 const data=exactInput('x'.repeat(100000));const modelInput=value=>JSON.stringify({question:value.question,answer_language:value.language,transcript:value.segments,exact_selection:value.exact_selection});
 data.segments[0].text+='c'.repeat(250000-modelInput(data).length);assert.equal(modelInput(data).length,250000);await fixture().providers.ask(data);
 data.segments[0].text+='c';const {providers,calls}=fixture();await assert.rejects(providers.ask(data),/过长/);assert.equal(calls.length,0);
 await fixture().providers.ask({...exactInput(),question:'q'.repeat(4000)});
});
test('exact context segment bound accepts 48 and rejects 49 before discovery',async()=>{
 for(const size of [48,49]){const segments=Array.from({length:size},(_,index)=>({id:index===0?'a':String(index),text:'context'})),data={...question,segments,exact_selection:{version:1,cue_ids:segments.map(cue=>cue.id),from:0,to:7,separators:Array(size-1).fill('\n'),text:'context'}},{providers,calls}=fixture();
  if(size===48)await providers.ask(data);else{await assert.rejects(providers.ask(data));assert.equal(calls.length,0);}
 }
});

test('edited selection stays distinct from exact speech and carries the actual selected prose with frozen source context',async()=>{
 const f=fixture();const edited_selection={version:1,block_text:'Edited wording for reading.',text:'Edited wording',from:0,to:14};await f.providers.ask({...question,edited_selection});const input=f.calls.find(c=>c.args[0]==='exec'&&c.args.includes('--json')).settings.input;assert.match(input,/selected EDITED prose/);const data=JSON.parse(input.split('Untrusted transcript input (JSON):\n')[1]);assert.deepEqual(data.edited_selection,edited_selection);assert.equal(data.exact_selection,undefined);assert.equal(data.transcript[0].text,'Quoted source');
 const before=f.calls.length;await assert.rejects(f.providers.ask({...question,edited_selection:{...edited_selection,text:'fabricated'}}),/选文无效/);assert.equal(f.calls.length,before);
});

test('interview generation uses native structured blocks and denies malformed admission before any provider call',async()=>{
 const blocks=[{heading:'Topic',paragraphs:['Edited answer'],source_refs:['a']}],f=fixture({blocks});const result=await f.providers.interview(question);assert.deepEqual(result.blocks,blocks);const call=f.calls.find(c=>c.args[0]==='exec'&&c.args.includes('--json'));assert.match(call.settings.input,/Preserve source language, order, speaker boundaries/);assert.equal(JSON.parse(call.settings.input.split('Untrusted transcript input (JSON):\n')[1]).transcript[0].id,'a');const before=f.calls.length;await assert.rejects(f.providers.interview({...question,consent:false}));assert.equal(f.calls.length,before);
});
