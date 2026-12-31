import {request} from 'node:http';
import {pipeline} from 'node:stream/promises';
import {LIBRARY_BODY_BYTES} from '../server/library-store.mjs';

// The service already bounds write requests and individual documents. Use its
// request budget for JSON responses too, in case the port hosts another app.
export async function readJSON(stream) {
  const chunks=[];
  let size=0;
  for await(const chunk of stream){
    size+=chunk.length;
    if(size>LIBRARY_BODY_BYTES)throw Error('JSON 超出书架请求大小限制。');
    chunks.push(chunk);
  }
  try{return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)));}
  catch(error){
    if(error instanceof SyntaxError||error.code==='ERR_ENCODING_INVALID_ENCODED_DATA')throw Error('无法解析 UTF-8 JSON。');
    throw error;
  }
}

export function localClient(port){
  if(!/^[1-9]\d{0,4}$/.test(port)||Number(port)>65535)throw Error('请指定有效的本机端口。');
  const origin=`http://127.0.0.1:${port}`;
  // Always speak directly to the chosen local instance. No redirects, proxy,
  // inherited browser credentials or fallback to a different library.
  return async function send(path,{method,json,body,headers={},timeout=30000}={}){
    if(!path.startsWith('/api/'))throw Error('无效的 Coconut 接口路径。');
    const signal=AbortSignal.timeout(timeout);
    const payload=json===undefined?body:JSON.stringify(json);
    const req=request({hostname:'127.0.0.1',port,path,signal,agent:false,
      method:method??(payload==null?'GET':'POST'),
      headers:{...headers,Origin:origin,...(json===undefined?{}:{'Content-Type':'application/json'})}});
    try{
      const response=new Promise((resolve,reject)=>{
        req.once('error',reject);
        req.once('response',resolve);
      });
      const upload=body?.pipe?pipeline(body,req,{signal}):req.end(payload);
      const [res]=await Promise.all([response,upload]);
      if(!res.headers['content-type']?.startsWith('application/json')){
        res.destroy();
        throw Error(`端口 ${port} 未返回 Coconut JSON（HTTP ${res.statusCode}）。`);
      }
      const data=await readJSON(res);
      if(res.statusCode<200||res.statusCode>=300){
        const message=typeof data?.error==='string'?data.error:`请求失败（HTTP ${res.statusCode}）。`;
        throw Object.assign(Error(message),{code:data?.code||'request_failed',status:res.statusCode});
      }
      return data;
    }catch(error){
      if(signal.aborted)throw Error('等待服务响应超时。写入或处理可能已完成，请先查询状态。');
      if(error.code==='ECONNREFUSED')throw Error(`无法连接 ${origin}。请启动 Coconut，或用 --port 指定本机服务端口。`);
      throw error;
    }
  };
}
