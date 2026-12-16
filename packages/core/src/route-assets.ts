import {immutableSnapshot} from './diagnostics.js';
import {check,digest,httpMessageSource,messageContract,verifyRelease,type MessageBoot,type MessageContract,type Release} from './message-bundle.js';
import type {MessagePolicies} from './message-runtime.js';
import type {RouteTarget} from './message-session.js';

interface AssetIndex {
  format:string; app:string; parent:string;
  routes:{route:string;variants:{locale:string;file:string}[]}[];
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
}

/** A resolver pins one index for the lifetime of a navigation session. */
export function createRouteAssetResolver(options:RouteAssetOptions){
  const indexUrl=new URL(options.index,globalThis.location?.href);
  const directory=new URL('.',indexUrl);
  const request=options.fetch??fetch;
  let index:AssetIndex|undefined;
  const descriptors=new Map<string,Descriptor>();
  async function read(url:URL,signal:AbortSignal){
    const response=await request(url,{signal});
    if(!response.ok)throw new Error('Route asset HTTP '+response.status);
    const data=await response.json();
    signal.throwIfAborted();
    return immutableSnapshot(data);
  }
  async function resolve(route:string,locale:string,signal:AbortSignal):Promise<RouteTarget>{
    signal.throwIfAborted();
    if(!index){
      const next:AssetIndex=await read(indexUrl,signal);
      check(next?.format==='saylo-route-assets/v1'&&typeof next.app==='string'&&
        /^[a-f0-9]{64}$/.test(next.parent)&&Array.isArray(next.routes)&&
        (!options.app||next.app===options.app)&&(!options.parentRoot||next.parent===options.parentRoot),'route index');
      index??=next;
    }
    const rows=index.routes.filter(row=>row.route===route);
    const variants=rows.length===1?rows[0]!.variants.filter(item=>item.locale===locale):[];
    const file=variants[0]?.file;
    check(variants.length===1&&typeof file==='string'&&/^routes\/[a-f0-9]{64}\.json$/.test(file),'route variant');
    const data:Descriptor=descriptors.get(file)??await read(new URL(file,directory),signal);
    const {contract,release,policies,evidence:e}=data;
    check(file==='routes/'+digest(data)+'.json'&&data.route===route&&data.locale===locale&&
      e.format==='saylo-route-projection/v1'&&e.route===route&&e.locale===locale&&e.app===index.app&&
      e.parentRoot===index.parent&&e.projectedRoot===release.root&&e.projectedContract===digest(contract)&&
      e.policyDigest===digest(policies)&&(!options.projectId||options.projectId===contract.projectId),'route identity');
    verifyRelease(release);
    const refs=contract.slots.map(slot=>({projectId:release.projectId,messageId:slot.slice(0,64),abi:slot.slice(65)}));
    check(digest(messageContract(release.projectId,release.baseLocale,refs))===digest(contract),'route contract');
    descriptors.set(file,data);
    const boot=options.boot;
    return {contract,refs,policies,source:httpMessageSource(release,directory,request),
      timeZone:options.timeZone??boot?.timeZone??'UTC',
      ...(boot&&boot.root===release.root&&boot.locale===locale&&boot.contract===digest(Object.keys(policies).length?[contract,policies]:contract)?{boot}:{})};
  }
  return {resolve};
}
