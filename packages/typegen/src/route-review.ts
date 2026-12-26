import {messageMeaning,addressOf,readRecord,compileMessages,digest,slotOf,type MessageContract,type MessageRegistryV2} from '@0disoft/saylo-core/v2';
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
  const rows=new Map<string,Map<string,{value:string;approved:boolean}>>();
  for(const row of project.bundle.release.assets){
    const {slot,locale}=row;
    const packed=project.bundle.segments[row.segment]!.records[addressOf(slot,locale)]!;
    const message=readRecord(row,packed).messages[slot]!;
    const values=rows.get(slot)??new Map();
    values.set(locale,{value:messageMeaning(slot,locale,message),approved:!!row.approval});
    rows.set(slot,values);
  }
  return rows;
}
function fingerprints(project:Compiled, rows:ReturnType<typeof meanings>, evidence:Evidence) {
  const messages:string[]=[], approvals:string[]=[];
  for(const [slot,locales] of rows)for(const [locale,row] of locales){
    messages.push(row.value);
    if(row.approved)approvals.push(JSON.stringify([slot,locale]));
  }
  return {catalog:digest([project.contract.projectId,project.contract.baseLocale,messages.sort()]),
    approvals:digest(approvals.sort()),routes:digest(evidence)};
}

export function routeReviewImpact(project:Compiled,current:Evidence,previous:Compiled,prior:Evidence,targets:readonly string[]=[]){
  validate(current,project.contract);
  validate(prior,previous.contract);
  const base=project.contract.baseLocale;
  if(previous.contract.projectId!==project.contract.projectId||previous.contract.baseLocale!==base)
    throw new Error('Unrelated route history.');
  const before=meanings(previous),after=meanings(project);
  const locales=new Set([...targets,...project.bundle.release.assets.map(r=>r.locale),...previous.bundle.release.assets.map(r=>r.locale)]);
  const keys=new Map(Object.entries(project.refs).map(([key,ref])=>[slotOf(ref,project.contract.projectId),key]));
  const changes:{route:string;key:string;slot:string;locale:string;reason:string}[]=[];
  const routes=Object.fromEntries(Object.entries(current.routes).map(([route,slots])=>{
    const old=new Set(Object.hasOwn(prior.routes,route)?prior.routes[route]:[]);
    return [route,slots.filter(slot=>{
      const a=before.get(slot),b=after.get(slot);
      const sourceChanged=a?.get(base)?.value!==b?.get(base)?.value;
      let changed=!old.has(slot)||sourceChanged;
      for(const locale of locales){
        const from=a?.get(locale),to=b?.get(locale);
        const reason=!to?'missing':!old.has(slot)?'new-use':from?.value!==to.value?
          (locale===base?'source':'translation'):sourceChanged?'review':from.approved!==to.approved?'approval':undefined;
        if(reason)changes.push({route,key:keys.get(slot)!,slot,locale,reason});
        if(from?.value!==to?.value)changed=true;
      }
      return changed;
    })];
  }));
  const evidence={...current,routes};
  const inputs={format:'saylo-impact-inputs/v1',current:fingerprints(project,after,current),
    previous:fingerprints(previous,before,prior)};
  return {changes,evidence,provenance:{...inputs,report:digest([inputs,changes,evidence])}};
}
export function routeReviewChanges(...args:Parameters<typeof routeReviewImpact>){
  return routeReviewImpact(...args).evidence;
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
export function reviewImpactIndex(data:unknown,base:string,inspection:CatalogInspection,registry?:MessageRegistry,
  reviewed?:ReadonlySet<string>){
  if(!registry||!data||typeof data!=='object'||!('changes' in data)||!Array.isArray(data.changes)||!('evidence' in data))
    throw new Error('Expected managed route review impact.');
  const project=compileMessages({...registry.document,format:'saylo-message-registry/v2'},base,inspection.files.map(f=>f.catalog),reviewed);
  const evidence=parseEvidence(data.evidence);
  validate(evidence,project.contract);
  if(reviewed){
    const p='provenance' in data?data.provenance:undefined;
    if(!p||typeof p!=='object'||!('format' in p)||p.format!=='saylo-impact-inputs/v1'||
      !('current' in p)||!('previous' in p)||!('report' in p))throw new Error('Missing impact provenance.');
    const {format,current,previous,report}=p;
    if(!validInputs(current)||!validInputs(previous)||report!==digest([{format,current,previous},data.changes,data.evidence]))
      throw new Error('Invalid impact provenance.');
    const actual=fingerprints(project,meanings(project),evidence);
    if(actual.catalog!==current.catalog||actual.approvals!==current.approvals||inspection.invalidCatalogs.length)
      throw new Error('Catalog or approval mismatch.');
  }
  const index=new Map<string,{route:string;reason:string}[]>();
  for(const row of data.changes){
    const ref=row&&Object.hasOwn(project.refs,row.key)?project.refs[row.key]:undefined;
    if(!ref||row.slot!==slotOf(ref,project.contract.projectId)||typeof row.locale!=='string'||
      typeof row.route!=='string'||!Object.hasOwn(evidence.routes,row.route)||
      !['source','review','approval','new-use','missing','translation'].includes(row.reason))
      throw new Error('Invalid route impact row.');
    const key=JSON.stringify([row.locale,row.key]);
    const group=index.get(key)??[];
    group.push({route:row.route,reason:row.reason});
    index.set(key,group);
  }
  return index;
}
function validInputs(value:unknown):value is ReturnType<typeof fingerprints>{
  return !!value&&typeof value==='object'&&'catalog' in value&&'approvals' in value&&'routes' in value&&
    [value.catalog,value.approvals,value.routes].every(hash=>typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash));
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
