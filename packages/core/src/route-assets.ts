import {immutableSnapshot} from './diagnostics.js';
import {check,digest,httpMessageSource,messageContract,verifyRelease,type MessageBoot,type MessageContract,type Release} from './message-bundle.js';
import type {MessagePolicies} from './message-runtime.js';
import type {RouteTarget} from './message-session.js';

interface AssetIndex {
  format:string; app:string; parent:string;
  routes:{route:string;variants:{locale:string;file:string}[]}[];
}
function validateRoutes(routes:AssetIndex['routes']){
  const names=new Set<string>();
  for(const row of routes){
    check(typeof row?.route==='string'&&!names.has(row.route)&&Array.isArray(row.variants),'route index entry');
    names.add(row.route);
    const locales=new Set<string>();
    for(const variant of row.variants){
      check(typeof variant?.locale==='string'&&!locales.has(variant.locale)&&typeof variant.file==='string'&&
        /^routes\/[a-f0-9]{64}\.json$/.test(variant.file),'route index variant');
      locales.add(variant.locale);
    }
  }
}
interface Descriptor {
  route:string;locale:string;release:Release;contract:MessageContract;policies:MessagePolicies;
  evidence:{format:string;app:string;parentRoot:string;route:string;locale:string;projectedRoot:string;projectedContract:string;policyDigest:string};
}
export interface RouteAssetOptions {
  index:string|URL;
  fetch?:typeof fetch;
  app?:string;
  parentRoot?:string;
  projectId?:string;
  timeZone?:string;
  boot?:MessageBoot;
  /** Verified descriptors retained per resolver. Omit for unlimited, zero for in-flight sharing only. */
  maxDescriptors?:number;
}

interface PendingRead {
  controller: AbortController;
  consumers: Set<(result: {data: unknown} | {error: unknown}) => void>;
}

/** A resolver pins one index for the lifetime of a navigation session. */
export function createRouteAssetResolver(options:RouteAssetOptions){
  const {maxDescriptors}=options;
  if(maxDescriptors!==undefined && (!Number.isSafeInteger(maxDescriptors)||maxDescriptors<0))
    throw new RangeError('Invalid maxDescriptors.');
  const indexUrl=new URL(options.index,globalThis.location?.href);
  const directory=new URL('.',indexUrl);
  const request=options.fetch??fetch;
  let index:AssetIndex|undefined;
  const descriptors=new Map<string,Descriptor>();
  const pending=new Map<string,PendingRead>();
  async function read(url:URL,signal:AbortSignal){
    const response=await request(url,{signal});
    signal.throwIfAborted();
    if(!response.ok)throw new Error('Route asset HTTP '+response.status);
    const data=await response.json();
    signal.throwIfAborted();
    return immutableSnapshot(data);
  }
  function sharedRead(key:string,url:URL,signal:AbortSignal):Promise<unknown>{
    signal.throwIfAborted();
    const active=pending.get(key);
    const flight:PendingRead=active??{controller:new AbortController(),consumers:new Set()};
    pending.set(key,flight);
    const result=new Promise<unknown>((resolve,reject)=>{
      const finish=(value:{data:unknown}|{error:unknown})=>{
        signal.removeEventListener('abort',abort);
        if('error' in value)reject(value.error);
        else resolve(value.data);
      };
      const abort=()=>{
        flight.consumers.delete(finish);
        reject(signal.reason);
        if(!flight.consumers.size){
          pending.delete(key);
          flight.controller.abort();
        }
      };
      flight.consumers.add(finish);
      signal.addEventListener('abort',abort,{once:true});
    });
    if(!active){
      const settle=(value:{data:unknown}|{error:unknown})=>{
        // A transport may complete after cancellation and a new request for the same key.
        if(pending.get(key)!==flight)return;
        pending.delete(key);
        for(const finish of flight.consumers)finish(value);
        flight.consumers.clear();
      };
      void read(url,flight.controller.signal).then(data=>settle({data}),error=>settle({error}));
    }
    return result;
  }
  async function resolve(route:string,locale:string,signal:AbortSignal):Promise<RouteTarget>{
    signal.throwIfAborted();
    if(!index){
      const next=await sharedRead('index',indexUrl,signal) as AssetIndex;
      signal.throwIfAborted();
      check(next?.format==='saylo-route-assets/v1'&&typeof next.app==='string'&&
        /^[a-f0-9]{64}$/.test(next.parent)&&Array.isArray(next.routes)&&
        (!options.app||next.app===options.app)&&(!options.parentRoot||next.parent===options.parentRoot),'route index');
      if(!index){
        validateRoutes(next.routes);
        index=next;
      }
    }
    const rows=index.routes.filter(row=>row.route===route);
    const variants=rows.length===1?rows[0]!.variants.filter(item=>item.locale===locale):[];
    const file=variants[0]?.file;
    check(variants.length===1&&typeof file==='string','route variant');
    const data=descriptors.get(file)??await sharedRead(file,new URL(file,directory),signal) as Descriptor;
    signal.throwIfAborted();
    const {contract,release,policies,evidence:e}=data;
    check(file==='routes/'+digest(data)+'.json'&&data.route===route&&data.locale===locale&&
      e.format==='saylo-route-projection/v1'&&e.route===route&&e.locale===locale&&e.app===index.app&&
      e.parentRoot===index.parent&&e.projectedRoot===release.root&&e.projectedContract===digest(contract)&&
      e.policyDigest===digest(policies)&&(!options.projectId||options.projectId===contract.projectId),'route identity');
    verifyRelease(release);
    const refs=contract.slots.map(slot=>({projectId:release.projectId,messageId:slot.slice(0,64),abi:slot.slice(65)}));
    check(digest(messageContract(release.projectId,release.baseLocale,refs))===digest(contract),'route contract');
    if(maxDescriptors!==0){
      descriptors.delete(file);
      descriptors.set(file,data);
      if(maxDescriptors!==undefined && descriptors.size>maxDescriptors)
        descriptors.delete(descriptors.keys().next().value!);
    }
    const boot=options.boot;
    return {contract,refs,policies,source:httpMessageSource(release,directory,request),
      timeZone:options.timeZone??boot?.timeZone??'UTC',
      ...(boot&&boot.root===release.root&&boot.locale===locale&&boot.contract===digest(Object.keys(policies).length?[contract,policies]:contract)?{boot}:{})};
  }
  return {resolve};
}
