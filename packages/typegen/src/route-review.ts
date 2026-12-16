import {compileMessages,digest,slotOf,type MessageContract,type MessageRegistryV2} from '@0disoft/saylo-core/v2';
import type {CatalogInspection} from './catalog-files.js';
import type {MessageRegistry} from './message-registry.js';

interface Evidence {format:string;contract:string;routes:Readonly<Record<string,readonly string[]>>}
type Compiled=ReturnType<typeof compileMessages>;
function validate(e:Evidence,contract:MessageContract){
  const allowed=new Set(contract.slots);
  if(e.format!=='saylo-route-scope-evidence/v2'||e.contract!==digest(contract)||
    !e.routes||Array.isArray(e.routes)||Object.values(e.routes).some(slots=>!Array.isArray(slots)||slots.some(s=>!allowed.has(s))))
    throw new Error('Unresolved or stale route evidence.');
}
function meanings(project:Compiled){
  const rows=new Map<string,string[]>();
  for(const row of project.bundle.release.assets){
    const values=rows.get(row.slot)??[];
    values.push(digest([row.locale,row.digest]));
    rows.set(row.slot,values);
  }
  return new Map([...rows].map(([slot,v])=>[slot,digest(v)]));
}
export function routeReviewChanges(project:Compiled,current:Evidence,previous:Compiled,prior:Evidence){
  validate(current,project.contract);
  validate(prior,previous.contract);
  if(previous.contract.projectId!==project.contract.projectId||previous.contract.baseLocale!==project.contract.baseLocale)
    throw new Error('Unrelated route history.');
  const before=meanings(previous),after=meanings(project);
  const routes=Object.fromEntries(Object.entries(current.routes).map(([id,slots])=>{
    const old=new Set(Object.hasOwn(prior.routes,id)?prior.routes[id]:[]);
    return [id,slots.filter(s=>!old.has(s)||before.get(s)!==after.get(s))];
  }));
  return {...current,routes};
}
export function routeReviewKeys(project:Compiled,evidence:Evidence,ids:readonly string[]){
  validate(evidence,project.contract);
  const keys=new Map(Object.entries(project.refs).map(([key,ref])=>[slotOf(ref,project.contract.projectId),key]));
  const selected=new Set<string>();
  for(const id of ids){
    if(!Object.hasOwn(evidence.routes,id))throw new Error('Unknown route: '+id);
    for(const slot of evidence.routes[id]!){
      const key=keys.get(slot);
      if(!key)throw new Error('Retired message or ABI mismatch.');
      selected.add(key);
    }
  }
  return selected;
}
export function managedRouteKeys(data:unknown,ids:readonly string[],base:string,inspection:CatalogInspection,registry?:MessageRegistry){
  if(!registry)throw new Error('Route evidence requires a managed message registry.');
  const doc:MessageRegistryV2={...registry.document,format:'saylo-message-registry/v2'};
  const project=compileMessages(doc,base,inspection.files.map(f=>f.catalog));
  return routeReviewKeys(project,parseEvidence(data),ids);
}
function parseEvidence(value:unknown):Evidence{
  if(!value||typeof value!=='object'||!('format' in value)||typeof value.format!=='string'||
    !('contract' in value)||typeof value.contract!=='string'||!('routes' in value)||!value.routes||
    typeof value.routes!=='object'||Array.isArray(value.routes))throw new Error('Invalid route evidence.');
  const routes=Object.fromEntries(Object.entries(value.routes).map(([id,slots])=>{
    if(!Array.isArray(slots)||slots.some(s=>typeof s!=='string'))throw new Error('Invalid route slots.');
    return [id,slots];
  }));
  return {format:value.format,contract:value.contract,routes};
}
