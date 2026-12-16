import {parse,type DefaultTreeAdapterMap} from 'parse5';
import {digest,type Bundle,type MessageBoot,type Segment} from '@0disoft/saylo-core/v2';
import {createVerificationSession, type App,type PageInput} from './message-verification.js';
import {releaseManifestPath} from './catalog-release-layout.js';
import {createAuditReader} from './site-deployment/audit-http.mjs';
import {auditSite} from './site-deployment/audit-site.mjs';

export interface LiveCheck {
  directory:string;
  site?:string;
  pages?:readonly (Omit<PageInput,'html'|'boot'|'app'>&{app:string;locale:string})[];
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
export async function verifyLiveMessages(bundle:Bundle,apps:readonly App[],options:LiveCheck){
  if(!/^[a-f0-9]{64}$/.test(bundle.release.root))throw new Error('Invalid root.');
  const base=http(options.directory);
  if(!base.pathname.endsWith('/'))throw new Error('Expected directory URL.');
  const origin=http(options.site??base.origin).origin;
  const reader=createAuditReader({maxRequests:10000,maxDurationMs:120000,maxResponseBytes:16777216,maxTotalBytes:268435456});
  async function read(url:URL,html=false){
    const response=await reader.read(url.href,(type:string|null)=>html?/^text\/html\b/i.test(type??''):/^application\/json\b/i.test(type??''));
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
  for(const id of new Set(bundle.release.assets.map(a=>a.segment))){
    if(!/^[a-f0-9]{64}$/.test(id))throw new Error('Invalid segment id.');
    segments[id]=await json(id+'.json');
  }
  const session=createVerificationSession({release,segments},apps);
  const pages=[];
  for(const row of options.pages??[]){
    const url=http(new URL(row.url,origin).href);
    const app=apps.find(a=>a.id===row.app);
    if(!app||url.origin!==origin)throw new Error('Unknown app or foreign page.');
    const html=await read(url,true),boot=extractBoot(html);
    if(boot.locale!==row.locale)throw new Error('Unexpected page locale.');
    const proof=session.capture({...row,app,url:url.href,html,boot});
    if(!proof.complete)throw new Error('Incomplete page proof.');
    pages.push(proof);
  }
  const seo=options.seo?await auditSite({live:true,strict:true},{readOrigin:()=>origin},undefined):undefined;
  await checkPointer();
  return {passed:seo?.passed??true,root:bundle.release.root,segments:Object.keys(segments).length,pages,seo};
}
