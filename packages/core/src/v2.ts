export {immutableSnapshot as snapshotMessages} from './diagnostics.js';
export {
  type MessageRef, type MessageRegistryV2, type MessageContract, type Segment, type Asset,
  type Release, type Bundle, type MessageSource, type MessageBoot, digest,
  messageAbi, slotOf, addressOf, messageContract, registryKeys,
  verifyRelease, approvalDigest, sealRelease, readRecord, bundleSource,
  httpMessageSource, messageMeaning
} from './message-bundle.js';
export * from './message-runtime.js';
export { createMessageSession } from './message-session.js';
export type { SessionOptions, RouteTarget } from './message-session.js';

import { immutableSnapshot,isDeepFrozen } from './diagnostics.js';
import { encodeCatalog, type CompactCatalog } from './catalog-codec.js';
import { createBaseSchema, validateTranslation } from './schema.js';
import type { ParsedCatalog, ParsedMessage } from './types.js';
import {
  type MessageRef, type MessageRegistryV2, type Segment, type Asset, type Bundle,
  digest, check, messageAbi, slotOf, addressOf,
  messageContract, registryKeys, verifyRelease, approvalDigest, sealRelease
} from './message-bundle.js';

export interface CompilePolicy { readonly stablePositions?:boolean }
function withoutLocations(message:ParsedMessage):ParsedMessage {
  return { ...message,position:{offset:0,line:1,column:1},
    ast:JSON.parse(JSON.stringify(message.ast,(key,value) =>
      key === 'location' && value?.start?.offset !== undefined && value?.end?.offset !== undefined ? undefined : value)) };
}
export function compileMessages(registry: MessageRegistryV2, baseLocale: string, catalogs: readonly ParsedCatalog[],
  reviewed: ReadonlySet<string> = new Set(), options:CompilePolicy = {}) {
  const debugPositions:Record<string,{source:string; position:ParsedMessage['position']; hash:string}> = {};
  const keys = registryKeys(registry);
  const refs = new Map<string, MessageRef>();
  const bases = new Map<string, ParsedCatalog>();
  for (const base of catalogs.filter(c => c.locale === baseLocale)) {
    check(!bases.has(base.namespace), 'duplicate base');
    bases.set(base.namespace, base);
    createBaseSchema(base);
    for (const [id, message] of Object.entries(base.messages)) {
      const key = base.namespace + ':' + id, messageId = keys.get(key);
      check(messageId, 'unregistered ' + key);
      refs.set(key, { projectId: registry.projectId, messageId, abi: messageAbi(message) });
    }
  }
  check(refs.size && keys.size === refs.size, 'registry membership');
  const segments: Record<string, Segment> = {};
  const rows: Asset[] = [];
  const hashes = new Map<string,string>();
  const pairs = new Set<string>();
  for (const catalog of [...catalogs].sort((a,b) => Number(b.locale === baseLocale) - Number(a.locale === baseLocale))) {
    const base = bases.get(catalog.namespace);
    const pair = JSON.stringify([catalog.locale,catalog.namespace]);
    check(base && !pairs.has(pair), 'catalog pair');
    pairs.add(pair);
    if (base !== catalog) validateTranslation(createBaseSchema(base), catalog);
    const records: Record<string, CompactCatalog> = {};
    const entries = [];
    for (const id of Object.keys(catalog.messages).sort()) {
      const key = catalog.namespace + ':' + id;
      const slot = slotOf(refs.get(key)!, registry.projectId);
      const original = catalog.messages[id]!;
      if (options.stablePositions) debugPositions[addressOf(slot,catalog.locale)] = {
        source:catalog.sourceName, position:original.position,hash:digest([catalog.sourceName,original.position]) };
      const packed = encodeCatalog({ namespace: 'v2', sourceName: slot, locale: catalog.locale,
        messages: { [slot]: options.stablePositions ? withoutLocations(original) : original } });
      records[addressOf(slot, catalog.locale)] = packed;
      const row = { slot, locale: catalog.locale, digest: digest(packed) };
      if (base === catalog) hashes.set(slot,row.digest);
      const approved = reviewed.has(JSON.stringify([catalog.locale,catalog.namespace,id]));
      entries.push(approved ? { ...row, approval: approvalDigest(registry.projectId, hashes.get(slot)!, row) } : row);
    }
    const data: Segment = { format: 'saylo-message-segment/v1', records };
    const segment = digest(data);
    segments[segment] = data;
    for (const row of entries) rows.push({ ...row, segment });
  }
  return immutableSnapshot({ ...(options.stablePositions ? {debugPositions} : {}), refs: Object.fromEntries(refs),
    contract: messageContract(registry.projectId, baseLocale, [...refs.values()]),
    bundle: { release: sealRelease(registry.projectId, baseLocale, rows), segments } });
}

/** One successful generation per namespace. Invalidations include approvals and the base ABI. */
export function createIncrementalCompiler(){
  const fingerprints=new WeakMap<ParsedCatalog,string>();
  function fingerprint(file:ParsedCatalog){
    if(!isDeepFrozen(file))return digest(file);
    const cached=fingerprints.get(file);
    if(cached)return cached;
    const hash=digest(file);
    fingerprints.set(file,hash);
    return hash;
  }
  let previous=new Map<string,{key:string;output:ReturnType<typeof compileMessages>}>();
  function group<T>(items:readonly T[],key:(item:T)=>string){
    const map=new Map<string,T[]>();
    for(const item of items){
      const id=key(item),rows=map.get(id)??[];
      rows.push(item);
      map.set(id,rows);
    }
    return map;
  }
  let reused=0;
  function compile(...args:Parameters<typeof compileMessages>):ReturnType<typeof compileMessages>{
    const [registry,base,catalogs,reviewed=new Set<string>(),policy={}]=args;
    const keys=registryKeys(registry);
    const groups=group(catalogs,c=>c.namespace);
    const entries=group([...keys],([key])=>key.split(':')[0]!);
    reused=0;
    if(policy.stablePositions||!entries.size||groups.size!==entries.size||
      [...entries.keys()].some(n=>!groups.has(n)))return compileMessages(...args);
    const next=new Map<string,{key:string;output:ReturnType<typeof compileMessages>}>();
    const refs:Record<string,MessageRef>={},rows:Asset[]=[],segments:Record<string,Segment>={};
    for(const [name,files] of groups){
      const subset={...registry,entries:entries.get(name)!.map(([key,messageId])=>({key,messageId}))};
      const approvals=!reviewed.size?[]:files.flatMap(f=>Object.keys(f.messages).map(id=>JSON.stringify([f.locale,name,id])).filter(id=>reviewed.has(id)));
      const key=digest([subset,base,files.map(fingerprint),approvals]);
      const old=previous.get(name);
      const output=old?.key===key?old.output:compileMessages(subset,base,files,reviewed);
      if(output===old?.output)reused++;
      next.set(name,{key,output});
      Object.assign(refs,output.refs);
      Object.assign(segments,output.bundle.segments);
      rows.push(...output.bundle.release.assets);
    }
    const release=sealRelease(registry.projectId,base,rows);
    previous=next;
    return immutableSnapshot({refs,contract:messageContract(registry.projectId,base,Object.values(refs)),bundle:{release,segments}});
  }
  return {compile,reused:()=>reused};
}

export function messageDelta(previous:Bundle,next:Bundle){
  const segments=Object.fromEntries(Object.entries(next.segments).filter(([id])=>!previous.segments[id]));
  return {parent:previous.release.root,release:next.release,segments};
}
export function applyMessageDelta(previous:Bundle,delta:ReturnType<typeof messageDelta>):Bundle{
  const {release}=verifyRelease(delta.release);
  check(previous.release.root===delta.parent && previous.release.projectId===release.projectId,'delta parent');
  const segments:Record<string,Segment>={};
  for(const id of new Set(release.assets.map(a=>a.segment))){
    const data=delta.segments[id]??previous.segments[id];
    check(data && digest(data)===id,'delta segment');
    segments[id]=data;
  }
  return immutableSnapshot({release,segments});
}

export interface MessageReleasePatch {
  format:'saylo-message-patch/v2';
  parentRoot:string;
  nextRoot:string;
  changedAssets:Asset[];
  removedAddresses:string[];
  segments:Bundle['segments'];
}
export function messagePatch(previous:Bundle,next:Bundle):MessageReleasePatch{
  check(previous.release.projectId===next.release.projectId && previous.release.baseLocale===next.release.baseLocale,'patch contract');
  const remaining=new Map(previous.release.assets.map(a=>[addressOf(a.slot,a.locale),a]));
  const changedAssets=next.release.assets.filter(row=>{
    const address=addressOf(row.slot,row.locale),old=remaining.get(address);
    remaining.delete(address);
    return !old||row.digest!==old.digest||row.segment!==old.segment||row.approval!==old.approval;
  });
  return {format:'saylo-message-patch/v2',parentRoot:previous.release.root,nextRoot:next.release.root,
    changedAssets,removedAddresses:[...remaining.keys()],segments:messageDelta(previous,next).segments};
}
export function applyMessagePatch(previous:Bundle,patch:MessageReleasePatch){
  check(patch.format==='saylo-message-patch/v2'&&patch.parentRoot===previous.release.root,'patch parent');
  const {projectId,baseLocale,assets}=previous.release;
  const rows=new Map(assets.map(a=>[addressOf(a.slot,a.locale),a]));
  for(const address of patch.removedAddresses)check(rows.delete(address),'unknown removal');
  for(const row of patch.changedAssets)rows.set(addressOf(row.slot,row.locale),row);
  const release=sealRelease(projectId,baseLocale,[...rows.values()]);
  check(release.root===patch.nextRoot,'patch root');
  return applyMessageDelta(previous,{parent:patch.parentRoot,release,segments:patch.segments});
}

export * from './route-assets.js';

import {parseCatalog as parseDraft} from './catalog.js';
import {createTranslator as draftTranslator} from './translator.js';
export function createMessagePreview(element:HTMLElement,locale:string,args:()=>Record<string,unknown>,timeZone='UTC'){
  return (draft:string)=>{
    if(element.childElementCount||element.isContentEditable||element.matches('input,textarea,select,script,style'))
      throw new TypeError('Expected a text-only preview target.');
    const catalog=parseDraft(JSON.stringify({draft}),{namespace:'preview',locale});
    const text=draftTranslator({locale,timeZone,baseCatalogs:[catalog],translations:[]}).t('preview:draft',args());
    const before=Array.from(element.childNodes),node=element.ownerDocument.createTextNode(text);
    element.replaceChildren(node);
    return ()=>{if(element.childNodes.length===1&&element.firstChild===node&&node.data===text)element.replaceChildren(...before);};
  };
}
