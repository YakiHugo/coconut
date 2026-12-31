import {request} from 'node:http';
import Summary from '../reader/summary.js';

class OllamaError extends Error {}

// The endpoint is a local trust boundary. Never accept a URL, inherit a proxy,
// follow redirects, pull models or forward credentials.
async function post(send,path,body,signal) {
  // Match the existing CLI execution budget, but keep connection checks short.
  // Bound a misbehaving daemon's response before decoding or parsing its JSON.
  const timeout=AbortSignal.timeout(path==='/api/show'?5000:240000);
  const options={hostname:'127.0.0.1',port:11434,method:'POST',path,agent:false,
    signal:signal?AbortSignal.any([signal,timeout]):timeout,headers:{'Content-Type':'application/json'}};
  try {
    const response=await new Promise((resolve,reject)=>{
      const req=send(options,resolve);
      req.on('error',reject);
      req.end(JSON.stringify(body));
    });
    if(response.statusCode!==200){
      response.destroy();
      throw new OllamaError(`Ollama 请求失败（HTTP ${response.statusCode}），请检查本机服务与模型。`);
    }
    const chunks=[];
    let size=0;
    for await(const chunk of response){
      size+=chunk.length;
      if(size>1024*1024)throw new OllamaError('Ollama 响应过大，未保存。');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch(error) {
    signal?.throwIfAborted();
    if(timeout.aborted)throw new OllamaError('Ollama 响应超时，请检查本机模型。');
    if(error instanceof SyntaxError||error.code)throw new OllamaError('Ollama 未返回有效结果，请检查本机服务与模型。');
    throw error;
  }
}

export function createOllamaProvider(configured,send=request) {
  const metadata={protocol:'ollama-chat-json',auth:'local',automatic_api_fallback:false};
  async function status({signal}={}) {
    signal?.throwIfAborted();
    if(!configured)return {...metadata,ready:false,reason:'在服务端设置 COCONUT_OLLAMA_MODEL 为已安装的本机模型，重启后重新检查。'};
    let model;
    try{model=Summary.model(configured,'ollama');}
    catch(error){return {...metadata,ready:false,reason:error.message};}
    try {
      const info=await post(send,'/api/show',{model},signal);
      // A local tag can point to a cloud model. Require local weights and
      // inspect the backing model on every send, before any transcript leaves.
      if(info?.error||info?.remote_host||info?.remote_model||!info?.details?.format||!info?.model_info?.['general.architecture']){
        return {...metadata,ready:false,reason:'未检测到本地模型权重。请使用已安装的非云端模型。'};
      }
      return {...metadata,ready:true,model_selection:{supported:true,default:model},reason:'已检测到本机 Ollama 模型。'};
    } catch(error) {
      signal?.throwIfAborted();
      if(!(error instanceof OllamaError))throw error;
      return {...metadata,ready:false,reason:error.message};
    }
  }
  async function structured(input,schema,instruction,{model,signal}) {
    if(!model||model!==configured)throw Error('请求与本机配置的 Ollama 模型不一致，请重新检查连接。');
    const connection=await status({signal});
    if(!connection.ready)throw Error(connection.reason);
    signal?.throwIfAborted();
    const result=await post(send,'/api/chat',{model,stream:false,format:schema,
      messages:[{role:'system',content:instruction+'\nReturn JSON matching this schema:\n'+JSON.stringify(schema)},
        {role:'user',content:input}]},signal);
    signal?.throwIfAborted();
    if(result?.model!==model||result.done!==true||result.done_reason!=='stop'||result.error||
       result.message?.role!=='assistant'||result.message.tool_calls?.length||typeof result.message.content!=='string'){
      throw Error('Ollama 未返回所选模型的完整纯文本结果，未保存。');
    }
    let parsed;
    try{parsed=JSON.parse(result.message.content);}catch{throw Error('Ollama 未返回结构化 JSON，请检查模型支持。');}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Ollama 返回格式无效。');
    return parsed;
  }
  return {status,structured};
}
