import {digest,messageContract,slotOf,type MessagePolicies} from '@0disoft/saylo-core/v2';
import type {buildMessageProject} from '@0disoft/saylo-typegen/v2';
import {inspectMessageRoutes} from './message-analysis.js';
import {createRouteProjector,type App} from './message-verification.js';
import {gzipSync,brotliCompressSync} from 'node:zlib';
import {candidates,optimizeDelivery,type DeliveryBudget} from './message-optimizer.js';
import type {RouteCatalogAnalysisOptions} from './route-catalog-analysis.js';

export function scopedBindings(project:Pick<Awaited<ReturnType<typeof buildMessageProject>>,'refs'|'contract'>,keys:readonly string[]) {
  const {projectId,baseLocale}=project.contract;
  const groups=new Map<string,Array<[string,typeof project.refs[string]]>>();
  const allowed=new Set(project.contract.slots);
  const refs=[...new Set(keys)].map(key=>{
    const ref=project.refs[key];
    if(!ref||!allowed.has(slotOf(ref,projectId)))throw new Error('Unknown message '+key);
    const i=key.indexOf(':'),name=key.slice(0,i),rows=groups.get(name)??[];
    rows.push([key.slice(i+1),ref]);
    groups.set(name,rows);
    return ref;
  });
  const messages=Object.fromEntries([...groups].map(([k,v])=>[k,Object.fromEntries(v)]));
  const contract=messageContract(projectId,baseLocale,refs);
  return {messages,contract,code:'export const messages=JSON.parse('+JSON.stringify(JSON.stringify(messages))+');\nexport const contract='+JSON.stringify(contract)+';'};
}

export interface RouteBuild {
  id:string;
  locales:readonly string[];
  client:RouteCatalogAnalysisOptions|App['client'];
  server:RouteCatalogAnalysisOptions|App['server'];
  policies?:MessagePolicies;
  budget?:DeliveryBudget;
  previous?:import('@0disoft/saylo-core/v2').Bundle;
  delivery?:{scope:'segments'|'resolver'|'with-module';previousFiles?:ReadonlyMap<string,string>};
  unresolved?:'full'|'error';
}

export async function buildRouteAssets(project:Pick<Awaited<ReturnType<typeof buildMessageProject>>,'bundle'|'contract'|'refs'>,options:RouteBuild){
  if(!options.locales.length||new Set(options.locales).size!==options.locales.length)throw new Error('Invalid route locales.');
  async function resolve(input:RouteBuild['client']){
    if('format' in input)return input;
    const scan=await inspectMessageRoutes(input,project);
    if(scan.evidence)return scan.evidence;
    if(options.unresolved!=='full')throw new Error('Unresolved message routes: '+JSON.stringify(scan.issues));
    return null;
  }
  const client=await resolve(options.client),server=await resolve(options.server);
  if(!client||!server)return {fallback:true as const,bundle:project.bundle};
  const app={id:options.id,contract:project.contract,client,server};
  const policies=options.policies??options.budget?.policies??{};
  const locales=Object.fromEntries(options.locales.map(tag=>[tag,options.budget?.locales?.[tag]??1]));
  const budget={...options.budget,locales,policies};
  const cost=optimizeDelivery(project.bundle,[app],budget,options.previous);
  if(!options.delivery){
    if(!cost.passed)throw new Error('Route delivery exceeds budget.');
    return {...emit(cost.bundle),optimized:cost.selected,report:undefined};
  }
  const {scope,previousFiles}=options.delivery;
  const beforeOutput=emit(project.bundle);
  const afterOutput=emit(candidates(project.bundle,[app],budget.segmentBytes).candidate);
  const previous=new Set(Array.from(previousFiles??[],([file,data])=>digest([file,data])));
  const sizes=new Map<string,number>();
  function measure(output:ReturnType<typeof emit>){
    let cold=0,warm=0,passed=true;
    const all=new Set<string>(),changed=new Set<string>();
    const rows=[];
    for(const row of output.index.routes)for(const variant of row.variants){
      const descriptor=JSON.parse(output.files.get(variant.file)!);
      const files=new Set<string>();
      if(scope!=='segments'){files.add('routes.json');files.add(variant.file);}
      if(scope==='with-module')files.add(row.module);
      for(const asset of descriptor.release.assets)files.add(asset.segment+'.json');
      let bytes=0,warmBytes=0,warmRequests=0;
      for(const file of files){
        const data=output.files.get(file)!,hash=digest([file,data]);
        let size=sizes.get(hash);
        if(size===undefined){
          size=cost.compression==='raw'?Buffer.byteLength(data):
            (cost.compression==='gzip'?gzipSync(data):brotliCompressSync(data)).length;
          sizes.set(hash,size);
        }
        all.add(hash);bytes+=size;
        if(!previous.has(hash)){changed.add(hash);warmBytes+=size;warmRequests++;}
      }
      const {locale}=variant,route=row.route,requests=files.size;
      const weight=locales[locale]!*(budget.routes&&Object.hasOwn(budget.routes,route)?budget.routes[route]!:1);
      cold+=weight*(bytes+requests*(budget.requestCost??1024));
      warm+=weight*(warmBytes+warmRequests*(budget.requestCost??1024));
      if(bytes>(budget.maxBytes??Infinity)||requests>(budget.maxRequests??Infinity))passed=false;
      rows.push({route,locale,bytes,requests,warmBytes,warmRequests,weight});
    }
    const uniqueBytes=[...all].reduce((sum,k)=>sum+sizes.get(k)!,0);
    return {rows,uniqueBytes,changed:changed.size,passed,cost:cold+(previousFiles?warm:0)+changed.size*(budget.changeCost??0)};
  }
  const before=measure(beforeOutput),after=measure(afterOutput);
  const optimized=after.passed&&(!before.passed||before.cost-after.cost>(budget.minSavings??0));
  if(!optimized&&!before.passed)throw new Error('Route delivery exceeds budget.');
  return {...(optimized?afterOutput:beforeOutput),optimized,report:{scope,compression:cost.compression,before,after,optimized}};
  function emit(bundle:typeof project.bundle){
  const projector=createRouteProjector(bundle,app,0);
  const keys=new Map(Object.entries(project.refs).map(([key,ref])=>[slotOf(ref,project.contract.projectId),key]));
  const files=new Map<string,string>();
  const routes=Object.entries(app.client.routes).map(([route,slots])=>{
    const bindings=slots.map(slot=>keys.get(slot)!);
    const variants=options.locales.map(locale=>{
      const {bundle:scoped,contract,policies:active,evidence}=projector.project(route,locale,policies);
      for(const [hash,data] of Object.entries(scoped.segments))
        if(!files.has(hash+'.json'))files.set(hash+'.json',JSON.stringify(data));
      const descriptor={route,locale,release:scoped.release,contract,policies:active,evidence};
      const file='routes/'+digest(descriptor)+'.json';
      files.set(file,JSON.stringify(descriptor));
      return {locale,file};
    });
    const module='routes/'+digest(route)+'.mjs';
    files.set(module,scopedBindings(project,bindings).code);
    return {route,bindings,module,variants};
  });
  const index={format:'saylo-route-assets/v1' as const,app:app.id,parent:bundle.release.root,routes};
  files.set('routes.json',JSON.stringify(index));
  return {fallback:false as const,bundle,files,index,app};
  }
}
