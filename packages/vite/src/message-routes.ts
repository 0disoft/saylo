import {digest,slotOf,type MessagePolicies} from '@0disoft/saylo-core/v2';
import type {buildMessageProject} from '@0disoft/saylo-typegen/v2';
import {inspectMessageRoutes} from './message-analysis.js';
import {createRouteProjector,type App} from './message-verification.js';
import {optimizeDelivery,type DeliveryBudget} from './message-optimizer.js';
import type {RouteCatalogAnalysisOptions} from './route-catalog-analysis.js';

export interface RouteBuild {
  id:string;
  locales:readonly string[];
  client:RouteCatalogAnalysisOptions|App['client'];
  server:RouteCatalogAnalysisOptions|App['server'];
  policies?:MessagePolicies;
  budget?:DeliveryBudget;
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
  const cost=optimizeDelivery(project.bundle,[app],{...options.budget,locales,policies});
  if(!cost.passed)throw new Error('Route delivery exceeds budget.');
  const bundle=cost.bundle;
  const projector=createRouteProjector(bundle,app,0);
  const keys=new Map(Object.entries(project.refs).map(([key,ref])=>[slotOf(ref,project.contract.projectId),key]));
  const files=new Map<string,string>();
  const routes=Object.entries(client.routes).map(([route,slots])=>{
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
    return {route,bindings,module:'routes/'+digest(route)+'.mjs',variants};
  });
  const index={format:'saylo-route-assets/v1' as const,app:app.id,parent:bundle.release.root,routes};
  files.set('routes.json',JSON.stringify(index));
  return {fallback:false as const,bundle,files,index,app,optimized:cost.selected};
}
