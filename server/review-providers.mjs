/** Transcript review has its own concurrency policy and no Ollama support. */
import {createProviders} from './providers.mjs';

export function createReviewProviders({codex=createProviders(),run,environment,findKimi}={}){
  const kimi=createProviders({run,environment,find:findKimi});
  function adapter(provider){
    if(provider==='kimi')return kimi;
    if(provider==='codex'||provider==='claude')return codex;
    throw Error('校对支持 Codex CLI、Kimi CLI 或 Claude Code');
  }
  async function status(provider,options){
    return adapter(provider).status(provider,options);
  }
  async function structured(provider,input,schema,instruction,options){
    const selected=adapter(provider);
    const invoke=()=>selected.structured(provider,input,schema,instruction,options);
    return provider==='kimi'?invoke():selected.exclusive(invoke);
  }
  return {status,structured};
}
