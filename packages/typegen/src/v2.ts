import { createIncrementalCompiler,digest,registryKeys, compileMessages, type MessageRegistryV2 } from '@0disoft/saylo-core/v2';
import type { ParsedCatalog } from '@0disoft/saylo-core';
import { catalogMessageKeys, planMessageRegistry, readMessageRegistry } from './message-registry.js';
import { approvalIdentity, readReviewApprovals, reviewApprovalStatus, type ReviewApproval } from './catalog-approvals.js';
import { catalogPairKey,catalogSourceHashes,createCatalogWorkIndex } from './catalog-work-index.js';
import {createHash} from 'node:crypto';
import { stat,realpath } from 'node:fs/promises';
import {readCatalogFile,type CatalogInspection} from './catalog-files.js';
import { analyzeCatalogs,inspectProject } from './catalog-audit.js';
import { loadProjectConfig } from './config.js';

export function generateBindings(compiled: ReturnType<typeof compileMessages>, catalogs: readonly ParsedCatalog[]) {
  const entries=new Map<string, [string,typeof compiled.refs[string]][]>();
  for(const [key,ref] of Object.entries(compiled.refs)){
    const i=key.indexOf(':'),name=key.slice(0,i);
    const rows=entries.get(name)??[];
    rows.push([key.slice(i+1),ref]);
    entries.set(name,rows);
  }
  const groups = new Map<string, string[]>();
  for (const catalog of catalogs) {
    if (catalog.locale !== compiled.contract.baseLocale) continue;
    for (const [id, message] of Object.entries(catalog.messages)) {
      const key = catalog.namespace + ':' + id;
      const args = Object.entries(message.arguments).map(([name, schema]) =>
        JSON.stringify(name) + ': ' + schema.acceptedTypes.map(t => t === 'date' ? 'Date' : t).join(' | '));
      const items = groups.get(catalog.namespace) ?? [];
      items.push('readonly ' + JSON.stringify(id) + ': MessageRef<{' + args.join('; ') + '}>');
      groups.set(catalog.namespace, items);
      if (!compiled.refs[key]) throw new Error('Missing generated ref ' + key);
    }
  }
  const names = [...groups].map(([name, items]) => 'readonly ' + JSON.stringify(name) + ': {' + items.join('; ') + '}');
  const types = "import type { MessageRef, MessageContract } from '@0disoft/saylo-core/v2';\n" +
    'export declare const messages: {' + names.join('; ') + '};\nexport declare const contract: MessageContract;\n';
  const nested = Object.fromEntries([...groups.keys()].map(name => [name, Object.fromEntries(entries.get(name)??[])]));
  const code = 'export const messages = JSON.parse(' + JSON.stringify(JSON.stringify(nested)) + ');\n' +
    'export const contract = ' + JSON.stringify(compiled.contract) + ';\n';
  return { types, code };
}

function approvalGroups(entries: readonly ReviewApproval[]) {
  const groups = new Map<string, ReviewApproval[]>();
  for (const entry of entries) {
    const pair = catalogPairKey(entry.locale, entry.namespace);
    const group = groups.get(pair) ?? [];
    group.push(entry);
    groups.set(pair, group);
  }
  return groups;
}

function buildCache(){
  const hashes=new WeakMap<ParsedCatalog,ReturnType<typeof catalogSourceHashes>>();
  return {
    validated:new WeakMap<ParsedCatalog,ParsedCatalog>(),
    approvalStats:{groups:0,checks:0},
    approvals:new WeakMap<ParsedCatalog,{base:ParsedCatalog;ledger:string;ids:string[]}>(),
    hash(catalog:ParsedCatalog){
      const value=hashes.get(catalog)??catalogSourceHashes(catalog);
      hashes.set(catalog,value);
      return value;
    },
    bindings:new Map<string,ReturnType<typeof generateBindings>>()
  };
}
type FileCache=NonNullable<import('./catalog-files.js').CatalogScanOptions['collected']>;
export function createMessageBuildSession(configFile:string,projectId?:string,prior?:MessageRegistryV2){
  let files:FileCache=new Map(),configKey='',cache=buildCache(),compiler=createIncrementalCompiler();
  let tail=Promise.resolve(),parsed=0;
  let last:CatalogInspection|undefined;
  async function scan(changed?:string,batch?:Set<string>){
    const previous=last;
    last=undefined;
    const config=loadProjectConfig(configFile);
    const key=digest(config);
    if(key!==configKey){
      files.clear();cache=buildCache();compiler=createIncrementalCompiler();configKey=key;
    }
    if(changed)files.delete(changed);
    const collected:FileCache=new Map();
    let indexed:CatalogInspection|undefined;
    if(previous&&batch?.size&&[...batch].every(file=>files.has(file))&&
       await realpath(config.localesDir)===previous.root){
      const next=new Map(files);
      let valid=true;
      for(const file of batch){
        const old=files.get(file)!.data.catalog;
        const info=await stat(file,{bigint:true}).catch((e:NodeJS.ErrnoException)=>{
          if(e.code!=='ENOENT')throw e;
        });
        if(!info?.isFile()){valid=false;break;}
        const richText=config.richText&&Object.hasOwn(config.richText,old.namespace)?config.richText[old.namespace]:undefined;
        const data=await readCatalogFile(previous.root,file,old.locale,old.namespace,undefined,old,{richText});
        const after=await stat(file,{bigint:true});
        const stamp=[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
        if(stamp!==[after.dev,after.ino,after.size,after.mtimeNs,after.ctimeNs].join(':'))
          throw new Error('Catalog changed during scan: '+file);
        next.set(file,{stamp,data});
      }
      if(valid){
        for(const [file,row] of next)collected.set(file,row);
        indexed={...previous,files:previous.files.map(row=>next.get(row.file)!.data)};
      }
    }
    const result=await buildMessageProject(configFile,projectId,prior,{},compiler.compile,
      {cache,files,collected,config,indexed,capture:value=>{last=value;}}).catch(error=>{last=undefined;throw error;});
    parsed=[...collected].filter(([file,value])=>files.get(file)!==value).length;
    files=collected;
    return result;
  }
  let pending:{files:Set<string>;task:Promise<Awaited<ReturnType<typeof buildMessageProject>>>}|undefined;
  return {enqueue(file:string){
    if(pending){pending.files.add(file);return pending.task;}
    const files=new Set([file]);
    const task=tail.then(()=>{
      if(pending?.files===files)pending=undefined;
      return scan(undefined,files);
    });
    pending={files,task};
    tail=task.then(()=>{},()=>{});
    return task;
  },build(changed?:string){
    pending=undefined;
    const task=tail.then(()=>scan(changed));
    tail=task.then(()=>{},()=>{});
    return task;
  },approvalStats:()=>({...cache.approvalStats}),
    stats:()=>({parsed,files:files.size,reusedNamespaces:compiler.reused()})};
}

export async function buildMessageProject(configFile: string, projectId?: string, prior?: MessageRegistryV2, options:import('@0disoft/saylo-core/v2').CompilePolicy = {}, compile:typeof compileMessages=compileMessages, session?:{indexed?:CatalogInspection|undefined;capture?:(value:CatalogInspection)=>void;cache:ReturnType<typeof buildCache>;files:FileCache;collected:FileCache;config:ReturnType<typeof loadProjectConfig>}) {
  const config = session?.config??loadProjectConfig(configFile);
  const { inspection, report } = session?.indexed?{inspection:session.indexed,report:analyzeCatalogs(config,session.indexed,session.cache.validated)}:await inspectProject(config,session?{cachedFiles:session.files,collected:session.collected,validated:session.cache.validated}:{});
  if (report.summary.errors || inspection.invalidCatalogs.length) throw new Error('Fix catalog errors before building messages. Run saylo check with the same config.');
  session?.capture?.(inspection);
  const { baseLocale } = config;
  const keys = catalogMessageKeys(inspection, baseLocale);
  const existing = config.messageRegistry ? await readMessageRegistry(config.messageRegistry, keys) : undefined;
  const identity = existing?.document.projectId ?? prior?.projectId ?? projectId;
  if (!identity) throw new Error('Configure messageRegistry in saylo.config.json or supply a stable project ID when migrating.');
  if (projectId && projectId !== identity || prior && prior.projectId !== identity)
    throw new Error('Conflicting project identities.');
  if (prior && prior.format !== 'saylo-message-registry/v2') throw new TypeError('Expected a v2 registry.');
  const registry: MessageRegistryV2 = prior ?? { ...(existing?.document ?? planMessageRegistry(identity,keys)),
    format: 'saylo-message-registry/v2' };
  if (existing && (registry.entries.length !== existing.byId.size || registry.entries.some(e => existing.byId.get(e.messageId) !== e.key)))
    throw new Error('Conflicting project identities.');
  const approvals = config.reviews ? (await readReviewApprovals(config.reviews, baseLocale, false, existing)).approvals.entries : [];
  const groups = approvalGroups(approvals);
  const stats = {groups:0,checks:0};
  const hashes = !approvals.length?{}:createCatalogWorkIndex(inspection.files,baseLocale,session?.cache.hash).sourceHashes();
  const catalogs = inspection.files.map(f => f.catalog);
  const reviewed = new Set<string>();
  const bases=new Map(catalogs.filter(c=>c.locale===baseLocale).map(c=>[c.namespace,c]));
  if(config.reviews&&(!prior||existing||!prior.entries.some(e=>e.key===null)))for(const catalog of catalogs){
    const {locale,namespace}=catalog,base=bases.get(namespace)!;
    const group=groups.get(catalogPairKey(locale,namespace));
    if(!group){
      session?.cache.approvals.delete(catalog);
      continue;
    }
    // Attribution is copied from the current ledger below and does not affect approval status.
    const ledgerId = session ? digest([identity, group.map(({id, sourceHash, translationHash}) =>
      [id, sourceHash, translationHash] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]) : '';
    const hit=session?.cache.approvals.get(catalog);
    if(hit && hit.base===base && hit.ledger===ledgerId){
      for(const key of hit.ids)reviewed.add(key);
      continue;
    }
    const ids:string[]=[];
    stats.groups++;
    for(const entry of group){
      const {id}=entry;
      if(!Object.hasOwn(catalog.messages,id))continue;
      stats.checks++;
      if(reviewApprovalStatus(entry,hashes[namespace+':'+id]!,catalog.messages[id]!)==='approved'){
        const key=approvalIdentity(entry);
        reviewed.add(key);ids.push(key);
      }
    }
    session?.cache.approvals.set(catalog,{base,ledger:ledgerId,ids});
  }
  const compiled = compile(registry,baseLocale,catalogs,reviewed,options);
  if (config.requireReviewedTranslations || config.requireCompleteTranslations) {
    const assets = new Map(compiled.bundle.release.assets.map(row => [row.slot + '/' + row.locale,row]));
    for (const locale of config.checkLocales ?? report.locales) if (locale !== baseLocale)
      for (const slot of compiled.contract.slots) {
        const row = assets.get(slot + '/' + locale);
        if (!row || config.requireReviewedTranslations && !row.approval) throw new Error('Incomplete or unapproved ' + slot);
      }
  }
  const managed = { format:'saylo-review-approvals/v2', projectId:identity, baseLocale, entries:approvals.flatMap(entry => {
    if (!reviewed.has(approvalIdentity(entry))) return [];
    const { namespace, id, ...approval } = entry;
    return [{ ...approval, messageId:compiled.refs[namespace + ':' + id]!.messageId }];
  }) };
  const signature=createHash('sha256').update(JSON.stringify(compiled.refs)).digest('hex');
  const bindings=session?.cache.bindings.get(signature)??generateBindings(compiled,catalogs);
  session?.cache.bindings.clear();
  session?.cache.bindings.set(signature,Object.freeze(bindings));
  if(session)session.cache.approvalStats=stats;
  return { ...compiled, registry, managed, bindings, reviewed: reviewed.size };
}

export function moveMessages(registry: MessageRegistryV2, moves: ReadonlyMap<string,string>): MessageRegistryV2 {
  const entries = registry.entries.map(entry => entry.key === null ? entry : { ...entry, key: moves.get(entry.key) ?? entry.key });
  const active = new Set(registry.entries.map(e => e.key));
  for (const [from,to] of moves) if (!active.has(from) || active.has(to)) throw new Error('Unknown or occupied message key.');
  const result = { ...registry, entries };
  registryKeys(result);
  return result;
}

export function replaceGeneration(registry: MessageRegistryV2, key: string): MessageRegistryV2 {
  const old = registryKeys(registry).get(key);
  if (!old) throw new Error('Unknown key.');
  const prior = { format: 'saylo-message-registry/v1' as const, projectId:registry.projectId, entries:registry.entries };
  const keys = [...registryKeys(registry).keys()];
  const retired = planMessageRegistry(registry.projectId,keys.filter(k => k !== key),prior,new Map(),new Set([key]));
  return { ...planMessageRegistry(registry.projectId,keys,retired), format:registry.format };
}
export * from './auto-key-ast.js';
export * from './auto-key-sources.js';
export * from './auto-key-astro.js';
export * from './auto-key-svelte.js';
export * from './message-facts.js';
export {convert as migrateMessageSource,checkTemplate} from './message-migration.js';
export {routeReviewImpact,routeReviewChanges,routeReviewKeys} from './route-review.js';
