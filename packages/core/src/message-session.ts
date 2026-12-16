import { createMessageRuntime, digest, type MessageOptions, type MessageRef, type MessageRuntime, type Segment } from './v2.js';
import { CatalogLoadQueue } from './loading-queue.js';
import { immutableSnapshot } from './diagnostics.js';

export interface RouteTarget extends Omit<MessageOptions,'locale'> { readonly refs:readonly MessageRef[] }
export interface SessionOptions {
  route:string;
  locale:string;
  resolve(route:string, locale:string, signal:AbortSignal):Promise<RouteTarget>;
  maxEntries?:number;
  maxBytes?:number;
  concurrency?:number;
}

export async function createMessageSession(options:SessionOptions) {
  const {maxEntries=128,maxBytes=8*1024*1024}=options;
  if (![maxEntries,maxBytes].every(n=>Number.isSafeInteger(n)&&n>=0)) throw new RangeError('Invalid cache budget.');
  const queue=new CatalogLoadQueue(options.concurrency);
  const cache=new Map<string,{data:Segment;size:number}>();
  const life=new AbortController();
  const listeners=new Set<()=>void>();
  let bytes=0,hits=0;
  let active:MessageRuntime|undefined;
  let pending:AbortController|undefined;
  let { route,locale }=options;

  async function open(path:string, language:string, signal:AbortSignal, background:boolean) {
    signal.throwIfAborted();
    const target=await options.resolve(path,language,signal);
    signal.throwIfAborted();
    const instance=createMessageRuntime({...target,locale:language,source:{
      release:target.source.release,
      load(id,inner){
        const request=AbortSignal.any([signal,inner]);
        return queue.run(async()=>{
          const found=cache.get(id);
          if(found){hits++;cache.delete(id);cache.set(id,found);return found.data;}
          const data=immutableSnapshot(await target.source.load(id,request));
          request.throwIfAborted();
          if(data.format!=='saylo-message-segment/v1'||digest(data)!==id) throw new Error('Invalid cached segment.');
          const size=new TextEncoder().encode(JSON.stringify(data)).length;
          if(maxEntries && size<=maxBytes && !cache.has(id)){
            cache.set(id,{data,size});bytes+=size;
            while(cache.size>maxEntries || bytes>maxBytes){
              const oldest=cache.keys().next().value!;
              bytes-=cache.get(oldest)!.size;
              cache.delete(oldest);
            }
          }
          return data;
        },request,background?{}:undefined);
      }
    }});
    try {
      await instance.prepare(target.refs,language);
      signal.throwIfAborted();
      return instance;
    } catch(error){instance.dispose();throw error;}
  }
  function notify(){for(const fn of [...listeners]) fn();}
  async function navigate(path:string,language=locale,external?:AbortSignal){
    external?.throwIfAborted();
    pending?.abort();
    const controller=pending=new AbortController();
    const signal=AbortSignal.any([life.signal,controller.signal,...(external?[external]:[])]);
    const next=await open(path,language,signal,false);
    if(signal.aborted){next.dispose();signal.throwIfAborted();}
    pending=undefined;
    active?.dispose();
    route=path;locale=language;active=next;
    active.subscribe(notify);
    notify();
    return active.getSnapshot();
  }
  await navigate(route,locale);
  const initial=active!.getServerSnapshot();
  return {
    navigate,
    setLocale:(next:string,signal?:AbortSignal)=>navigate(route,next,signal),
    async prefetch(path:string,language=locale,signal?:AbortSignal){
      (await open(path,language,signal?AbortSignal.any([life.signal,signal]):life.signal,true)).dispose();
    },
    stats:()=>({route,locale,bytes,hits,entries:cache.size}),
    getSnapshot:()=>active!.getSnapshot(),
    getServerSnapshot:()=>initial,
    subscribe(fn:()=>void){life.signal.throwIfAborted();listeners.add(fn);return ()=>{listeners.delete(fn);};},
    dispose(){life.abort();active?.dispose();listeners.clear();cache.clear();bytes=0;},
  };
}
