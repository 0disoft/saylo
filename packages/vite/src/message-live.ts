import {parse,type DefaultTreeAdapterMap} from 'parse5';
import {digest,type Bundle,type MessageBoot,type Segment} from '@0disoft/saylo-core/v2';
import {createVerificationSession, type App,type PageInput} from './message-verification.js';
import {releaseManifestPath} from './catalog-release-layout.js';
import {createHash} from 'node:crypto';
import {createRequestLimit,mapConcurrently} from './scheduling.js';
import {createRouteProjector} from './message-verification.js';
import {createAuditReaderWithLimit} from './site-deployment/audit-http.mjs';
import {auditSite} from './site-deployment/audit-site.mjs';

type Proof=ReturnType<ReturnType<typeof createVerificationSession>['capture']>;
export interface Observation {key:string;time:number;proof:Proof;hash:string}
export interface LiveCheck {
  concurrency?:number;
  reuse?:{maxAgeMs:number;previous:{passed:boolean;observations:readonly Observation[]}};
  directory:string;
  site?:string;
  pages?:readonly (Omit<PageInput,'html'|'boot'|'app'>&{app:string;locale:string;htmlSha256?:string})[];
  seo?:boolean;
}
function extractBoot(html:string){
  const values:MessageBoot[]=[];
  function visit(node:DefaultTreeAdapterMap['node']){
    if('tagName' in node && node.tagName==='script' && node.attrs.some(a=>a.name==='id'&&a.value==='saylo-boot')
      &&node.attrs.some(a=>a.name==='type'&&a.value==='application/json')){
      const text=node.childNodes[0];
      if(text && 'value' in text)values.push(JSON.parse(text.value));
    }
    if('childNodes' in node)node.childNodes.forEach(visit);
  }
  visit(parse(html));
  if(values.length!==1)throw new Error('Expected one saylo-boot script.');
  return values[0]!;
}
function http(value:string){
  const url=new URL(value);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)
    throw new Error('Expected HTTP URL without credentials, query or fragment.');
  return url;
}
export async function verifyLiveMessages(bundle:Bundle,apps:readonly App[],options:LiveCheck,signal?:AbortSignal){
  const limit=options.concurrency??4;
  if(!Number.isSafeInteger(limit)||limit<1||limit>64)throw new RangeError('Invalid live concurrency.');
  const cancel=new AbortController();
  const lifetime=signal?AbortSignal.any([signal,cancel.signal]):cancel.signal;
  lifetime.throwIfAborted();
  try{
  if(!/^[a-f0-9]{64}$/.test(bundle.release.root))throw new Error('Invalid root.');
  const base=http(options.directory);
  if(!base.pathname.endsWith('/'))throw new Error('Expected directory URL.');
  const origin=http(options.site??base.origin).origin;
  const reader=createAuditReaderWithLimit({maxRequests:10000,maxDurationMs:120000,maxResponseBytes:16777216,maxTotalBytes:268435456},
    (url,init)=>fetch(url,{...init,signal:AbortSignal.any(init?.signal?[lifetime,init.signal]:[lifetime])}),createRequestLimit(limit));
  const cache=new Map<string,ReturnType<typeof reader.read>>();
  const sharedReader={
    get requests(){return reader.requests;}, get bytes(){return reader.bytes;},get stopped(){return reader.stopped;},
    read(...args:Parameters<typeof reader.read>){
      const prior=cache.get(args[0]);
      if(!prior||args[2]?.followRedirects)return reader.read(...args);
      return prior.then(response=>args[1](response.contentType)?response:reader.read(...args));
    }
  };
  async function read(url:URL,html=false){
    lifetime.throwIfAborted();
    const task=(html?cache.get(url.href):undefined)??reader.read(url.href,(type:string|null)=>html?/^text\/html\b/i.test(type??''):/^application\/json\b/i.test(type??''),{fingerprint:html});
    if(html)cache.set(url.href,task);
    const response=await task;
    if(response.status!==200||response.body===undefined)throw new Error('Unexpected HTTP response '+url.pathname);
    return response.body;
  }
  async function json(name:string){return JSON.parse(await read(new URL(name,base)));}
  const manifest=releaseManifestPath(bundle.release.root);
  async function checkPointer(){
    if((await json('current.json')).manifest!==manifest)throw new Error('Stale live pointer.');
  }
  await checkPointer();
  const release=await json(manifest);
  if(digest(release)!==digest(bundle.release))throw new Error('Live manifest mismatch.');
  const segments:Record<string,Segment>={};
  await mapConcurrently([...new Set(bundle.release.assets.map(a=>a.segment))],limit,async id=>{
    if(!/^[a-f0-9]{64}$/.test(id))throw new Error('Invalid segment id.');
    segments[id]=await json(id+'.json');
  });
  const session=createVerificationSession({release,segments},apps);
  const previous=options.reuse?.previous;
  const history=new Map((previous?.passed&&Array.isArray(previous.observations)?previous.observations:[]).map((item:Observation)=>[item.key,item]));
  const inherited:string[]=[];
  const identities=new Map(apps.map(app=>[app.id,digest(app)]));
  const projectors=new Map<string,ReturnType<typeof createRouteProjector>>();
  const observations=await mapConcurrently(options.pages??[],limit,async row=>{
    const url=http(new URL(row.url,origin).href);
    const app=apps.find(a=>a.id===row.app);
    if(!app||url.origin!==origin)throw new Error('Unknown app or foreign page.');
    let effective=release.root;
    if(row.projection){
      const projector=projectors.get(app.id)??createRouteProjector({release,segments},app);
      projectors.set(app.id,projector);
      const view=projector.project(row.route,row.locale,row.policies);
      if(digest(view.evidence)!==digest(row.projection))throw new Error('Projection evidence mismatch.');
      effective=view.evidence.projectedRoot;
    }
    const key=digest(['boot-locale-timezone/v1',base.href,url.href,identities.get(app.id),row.route,row.locale,row.policies??{},effective,row.htmlSha256]);
    const old=history.get(key),max=options.reuse?.maxAgeMs??0;
    if(!options.seo && !row.unresolved && row.htmlSha256 && old?.proof?.complete && Number.isSafeInteger(max) &&
        old.time<=Date.now() && Date.now()-old.time<max && digest([key,old.time,old.proof])===old.hash){
      inherited.push(url.href);
      return old;
    }
    const html=await read(url,true),boot=extractBoot(html);
    if(row.htmlSha256!==undefined&&createHash('sha256').update(html).digest('hex')!==row.htmlSha256)
      throw new Error('Page build hash mismatch.');
    if(boot.locale!==row.locale)throw new Error('Unexpected page locale.');
    const proof=session.capture({...row,app,url:url.href,html,boot});
    if(!proof.complete)throw new Error('Incomplete page proof.');
    const time=Date.now();
    return {key,time,proof,hash:digest([key,time,proof])};
  });
  const pages=observations.map(o=>o.proof);
  const seo=options.seo?await auditSite({live:true,strict:true},{readOrigin:()=>origin,sharedReader},undefined):undefined;
  await checkPointer();
  return {passed:seo?.passed??true,root:bundle.release.root,segments:Object.keys(segments).length,pages,seo,requests:reader.requests,observations,inherited};
  }finally{cancel.abort();}
}
