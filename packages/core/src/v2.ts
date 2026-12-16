export {immutableSnapshot as snapshotMessages} from './diagnostics.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { immutableSnapshot } from './diagnostics.js';
import { encodeCatalog, decodeCatalog, type CompactCatalog } from './catalog-codec.js';
import { createBaseSchema, validateTranslation } from './schema.js';
import { createTranslator } from './translator.js';
import type { ParsedCatalog, ParsedMessage, RichTextPart } from './types.js';
import { CatalogLoadQueue } from './loading-queue.js';

export interface MessageRef<A extends Record<string,unknown> = Record<string,unknown>> {
  readonly projectId: string;
  readonly messageId: string;
  readonly abi: string;
  readonly __args?: A;
}
export interface MessageRegistryV2 {
  readonly format: 'saylo-message-registry/v2';
  readonly projectId: string;
  readonly entries: readonly { readonly messageId: string; readonly key: string | null }[];
}
export interface MessageContract {
  readonly format: 'saylo-catalog-contract-v2';
  readonly projectId: string;
  readonly baseLocale: string;
  readonly slots: readonly string[];
}
export interface Segment {
  readonly format: 'saylo-message-segment/v1';
  readonly records: Readonly<Record<string, CompactCatalog>>;
}
export interface Asset {
  readonly slot: string;
  readonly locale: string;
  readonly digest: string;
  readonly segment: string;
  readonly approval?: string;
}
export interface Release {
  readonly format: 'saylo-catalog-release-v4';
  readonly projectId: string;
  readonly baseLocale: string;
  readonly assets: readonly Asset[];
  readonly layout: string;
  readonly root: string;
}
export interface Bundle {
  readonly release: Release;
  readonly segments: Readonly<Record<string, Segment>>;
}
export interface MessageSource {
  readonly release: Release;
  load(segment: string, signal: AbortSignal): Promise<Segment>;
}
export interface MessageBoot {
  readonly format: 'saylo-boot-v3';
  readonly root: string;
  readonly contract: string;
  readonly timeZone: string;
  readonly locale: string;
  readonly coverage: readonly string[];
  readonly records: Segment['records'];
}
export const digest = (value: unknown) => bytesToHex(sha256(utf8ToBytes(JSON.stringify(value))));
const hex = /^[a-f0-9]{64}$/;
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new TypeError('Invalid Saylo v2 ' + label);
}
function canonical(locale: string) {
  return typeof locale === 'string' && Intl.getCanonicalLocales(locale)[0] === locale;
}
export function messageAbi(message: ParsedMessage) {
  const args = Object.keys(message.arguments).sort().map(k => [k, [...message.arguments[k]!.acceptedTypes].sort()]);
  return digest(['saylo-message-abi/v1', args, message.richTextTags ? [...message.richTextTags].sort() : null]);
}
export function slotOf(ref: MessageRef, projectId: string) {
  check(ref?.projectId === projectId && hex.test(projectId) && hex.test(ref.messageId) && hex.test(ref.abi), 'reference');
  return ref.messageId + '.' + ref.abi;
}
export const addressOf = (slot: string, locale: string) => slot + '/' + locale;
export function messageContract(projectId: string, baseLocale: string, refs: readonly MessageRef[]): MessageContract {
  check(hex.test(projectId) && canonical(baseLocale), 'contract');
  return immutableSnapshot({ format: 'saylo-catalog-contract-v2', projectId, baseLocale,
    slots: [...new Set(refs.map(ref => slotOf(ref, projectId)))].sort() });
}
export function registryKeys(registry: MessageRegistryV2) {
  check(registry.format === 'saylo-message-registry/v2' && hex.test(registry.projectId) && Array.isArray(registry.entries), 'registry');
  const keys = new Map<string, string>(), ids = new Set<string>();
  for (const { messageId, key } of registry.entries) {
    check(hex.test(messageId) && !ids.has(messageId), 'duplicate identity');
    ids.add(messageId);
    if (key === null) continue;
    check(typeof key === 'string' && /^[^:/\\\x00-\x1f]+:[^:\x00-\x1f]+$/.test(key) && !keys.has(key), 'key');
    keys.set(key, messageId);
  }
  return keys;
}
export function verifyRelease(input: Release) {
  const release = immutableSnapshot(input);
  const { root, ...payload } = release;
  check(release.format === 'saylo-catalog-release-v4' && hex.test(release.projectId) &&
    canonical(release.baseLocale) && digest(payload) === root && Array.isArray(release.assets), 'release');
  const index = new Map<string, Asset>();
  for (const row of release.assets) {
    const address = addressOf(row.slot, row.locale);
    check(/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(row.slot) && canonical(row.locale) && hex.test(row.segment) &&
      hex.test(row.digest) && !index.has(address), 'asset');
    index.set(address, row);
  }
  check(release.layout === digest(release.assets.map(a => [a.slot, a.locale, a.segment])), 'layout');
  for (const row of release.assets) {
    const base = index.get(addressOf(row.slot, release.baseLocale));
    check(base && (row.approval === undefined || row.approval === approvalDigest(release.projectId, base.digest, row)), 'approval or base');
  }
  return { release, index };
}
export function approvalDigest(projectId: string, base: string, row: Pick<Asset,'slot'|'locale'|'digest'>) {
  return digest(['saylo-message-approval/v1', projectId, row.slot, row.locale, base, row.digest]);
}
export function sealRelease(projectId: string, baseLocale: string, rows: readonly Asset[]): Release {
  const assets = [...rows].sort((a,b) => {
    const x = addressOf(a.slot,a.locale), y = addressOf(b.slot,b.locale);
    return x === y ? 0 : x < y ? -1 : 1;
  });
  const payload = { format: 'saylo-catalog-release-v4' as const, projectId, baseLocale, assets,
    layout: digest(assets.map(a => [a.slot, a.locale, a.segment])) };
  return verifyRelease({ ...payload, root: digest(payload) }).release;
}
export function readRecord(asset: Asset, packed: CompactCatalog) {
  check(packed && digest(packed) === asset.digest && packed.locale === asset.locale &&
    packed.namespace === 'v2' && packed.messages.length === 1 && packed.messages[0]?.[0] === asset.slot, 'record');
  return decodeCatalog(packed);
}
export function bundleSource(bundle: Bundle): MessageSource {
  return { release: bundle.release, async load(id) {
    const segment = bundle.segments[id];
    check(segment, 'missing segment');
    return segment;
  } };
}
export function httpMessageSource(release: Release, directory: URL, request: typeof fetch = fetch): MessageSource {
  check(directory.pathname.endsWith('/'), 'segment directory');
  return { release, async load(id, signal) {
    check(hex.test(id), 'segment id');
    const response = await request(new URL(id + '.json', directory), { signal });
    if (!response.ok) throw new Error('Segment HTTP ' + response.status);
    return response.json();
  } };
}

export function messageMeaning(slot:string, locale:string, message:ParsedMessage) {
  return digest([slot,locale,message.source,message.richTextTags ?? null]);
}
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

export type Call<A extends Record<string,unknown>> = keyof A extends never ? [] : [args: NoInfer<A>];
export interface MessageSnapshot {
  readonly locale: string;
  readonly coverage: readonly string[];
  resolution(ref: MessageRef): { locale: string; reason: 'requested' | 'policy' | 'base'; approved: boolean };
  has(ref: MessageRef): boolean;
  t<A extends Record<string,unknown>>(ref: MessageRef<A>, ...args: Call<A>): string;
  tParts<A extends Record<string,unknown>>(ref: MessageRef<A>, ...args: Call<A>): readonly RichTextPart[];
  boot(): MessageBoot;
}
export interface LocaleRule {
  readonly locales: readonly string[];
  readonly approvedOnly?: boolean;
}
export type MessagePolicies = Readonly<Record<string,Readonly<Record<string,LocaleRule>>>>;
export function chooseAsset(index: ReadonlyMap<string,Asset>, slot: string, locale: string,
  baseLocale: string, policies: MessagePolicies) {
  const rule = policies[slot]?.[locale];
  const candidates = rule ? rule.locales : [locale,baseLocale];
  check(Array.isArray(candidates) && candidates.every(canonical) &&
    (rule?.approvedOnly === undefined || typeof rule.approvedOnly === 'boolean'), 'locale rule');
  for (const tag of candidates) {
    const row = index.get(addressOf(slot,tag));
    if (row && (!rule?.approvedOnly || row.approval)) return row;
  }
  throw new Error('No eligible translation for ' + slot + '/' + locale);
}
export function resolveMessageAssets(index:ReadonlyMap<string,Asset>,slot:string,locale:string,baseLocale:string,policies:MessagePolicies={}) {
  const base=index.get(addressOf(slot,baseLocale));
  check(base,'missing base');
  const selected=chooseAsset(index,slot,locale,baseLocale,policies);
  return {base,selected,reason:selected.locale===locale?'exact':selected===base?'base':'fallback'};
}
export interface MessageOptions {
  policies?: MessagePolicies;
  source: MessageSource;
  contract: MessageContract;
  locale: string;
  timeZone?: string;
  boot?: MessageBoot;
  concurrency?: number;
}

export function createMessageRuntime(options: MessageOptions) {
  const { source, timeZone = 'UTC' } = options;
  const { release, index } = verifyRelease(source.release);
  const contract = immutableSnapshot(options.contract);
  const { baseLocale, projectId, root } = release;
  const allowed = new Set(contract.slots);
  check(contract.format === 'saylo-catalog-contract-v2' && contract.projectId === projectId &&
    contract.baseLocale === baseLocale && Array.isArray(contract.slots) && allowed.size === contract.slots.length &&
    contract.slots.every(slot => index.has(addressOf(slot,baseLocale))), 'app contract');
  const policies = immutableSnapshot(options.policies ?? {});
  for (const [slot,rules] of Object.entries(policies)) {
    check(allowed.has(slot) && rules && Object.keys(rules).every(canonical), 'policy target');
  }
  const contractId = digest(Object.keys(policies).length ? [contract,policies] : contract);
  const lifetime = new AbortController();
  const queue = new CatalogLoadQueue(options.concurrency);
  const hydrated = immutableSnapshot(options.boot?.records ?? {});
  const cache = new Map<string,Promise<Segment>>();
  function load(id: string) {
    const existing = cache.get(id);
    if (existing) return existing;
    const pending = queue.run(async () => {
      const data = immutableSnapshot(await source.load(id,lifetime.signal));
      check(data.format === 'saylo-message-segment/v1' && digest(data) === id, 'segment hash');
      return data;
    }, lifetime.signal).catch(error => { cache.delete(id); throw error; });
    cache.set(id,pending);
    return pending;
  }
  function needed(slot: string, locale: string) {
    check(allowed.has(slot), 'unbound slot');
    const {base,selected}=resolveMessageAssets(index,slot,locale,baseLocale,policies);
    return {base,selected};
  }
  function snapshot(locale: string, slots: readonly string[], input: Segment['records']): MessageSnapshot {
    check(canonical(locale) && new Set(slots).size === slots.length, 'coverage');
    const records = immutableSnapshot(input);
    const renderers = new Map<string, ReturnType<typeof createTranslator>>();
    const groups = new Map<string,{ bases:Record<string,ParsedMessage>; translations:Record<string,ParsedMessage> }>();
    const used = new Set<string>();
    const unpack = (row: Asset) => {
      const address = addressOf(row.slot,row.locale);
      used.add(address);
      return readRecord(row, records[address]!);
    };
    for (const slot of slots) {
      const { base, selected } = needed(slot,locale);
      const catalog = unpack(base);
      check(messageAbi(catalog.messages[slot]!) === slot.slice(65), 'message ABI');
      const group = groups.get(selected.locale) ?? { bases:Object.create(null), translations:Object.create(null) };
      group.bases[slot] = catalog.messages[slot]!;
      if (selected !== base) group.translations[slot] = unpack(selected).messages[slot]!;
      groups.set(selected.locale,group);
    }
    for (const [language, group] of groups) {
      const source = { namespace:'v2', sourceName:root };
      const renderer = createTranslator({ locale:language, timeZone,
        baseCatalogs:[{ ...source, locale:baseLocale, messages:group.bases }],
        translations:language === baseLocale ? [] : [{ ...source, locale:language, messages:group.translations }] });
      for (const slot of Object.keys(group.bases)) renderers.set(slot,renderer);
    }
    check(used.size === Object.keys(records).length, 'unexpected boot records');
    const coverage = Object.freeze([...slots].sort());
    function lookup(ref: MessageRef) {
      const slot = slotOf(ref,projectId);
      const renderer = renderers.get(slot);
      check(renderer, 'unprepared message ' + slot);
      return { renderer, key: 'v2:' + slot };
    }
    const value: MessageSnapshot = {
      locale, coverage,
      resolution(ref) {
        lookup(ref);
        const slot = slotOf(ref,projectId);
        const { selected } = needed(slot,locale);
        return { locale:selected.locale, approved:!!selected.approval,
          reason:selected.locale === locale ? 'requested' : policies[slot]?.[locale] ? 'policy' : 'base' };
      },
      has: ref => renderers.has(slotOf(ref,projectId)),
      t(ref,...args) {
        const { renderer, key } = lookup(ref);
        return renderer.t(key, args[0]);
      },
      tParts(ref,...args) {
        const { renderer, key } = lookup(ref);
        return renderer.tParts(key, args[0]);
      },
      boot: () => ({ format: 'saylo-boot-v3', root, contract: contractId, timeZone, locale, coverage, records }),
    };
    const meanings=new Map<string,string>();
    fingerprints.set(value,ref=>{
      const slot=slotOf(ref,projectId);
      if(!renderers.has(slot))return 'absent';
      const hit=meanings.get(slot);
      if(hit)return hit;
      const {base,selected}=needed(slot,locale);
      const meaning=(row:Asset)=>messageMeaning(slot,row.locale,unpack(row).messages[slot]!);
      const result=digest([locale,timeZone,value.resolution(ref),meaning(base),selected===base?null:meaning(selected)]);
      meanings.set(slot,result);
      return result;
    });
    return Object.freeze(value);
  }
  const boot = options.boot;
  if (boot) check(boot.format === 'saylo-boot-v3' && boot.root === root && boot.contract === contractId &&
    boot.locale === options.locale && boot.timeZone === timeZone && Array.isArray(boot.coverage), 'boot identity');
  const initial = snapshot(options.locale, boot?.coverage ?? [], boot?.records ?? {});
  let current = initial, ticket = 0;
  const listeners = new Set<() => void>();
  return Object.freeze({
    getSnapshot: () => current,
    getServerSnapshot: () => boot ? initial : current,
    subscribe(listener: () => void) {
      lifetime.signal.throwIfAborted();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async extend(extra: readonly MessageRef[]) {
      const refs = current.coverage.map(slot => ({projectId,messageId:slot.slice(0,64),abi:slot.slice(65)}));
      return this.prepare([...refs,...extra]);
    },
    async prepare(refs: readonly MessageRef[], locale = current.locale) {
      lifetime.signal.throwIfAborted();
      check(canonical(locale), 'locale');
      const slots = [...new Set(refs.map(ref => slotOf(ref,projectId)))];
      const wanted = new Map<string,Asset>();
      for (const slot of slots) for (const row of Object.values(needed(slot,locale)))
        wanted.set(addressOf(slot,row.locale),row);
      const intent = ++ticket;
      const records = Object.fromEntries(await Promise.all([...wanted].map(async ([key,row]) =>
        [key,hydrated[key] ?? (await load(row.segment)).records[key]!] as const)));
      lifetime.signal.throwIfAborted();
      if (intent !== ticket) throw new Error('Message selection superseded.');
      current = snapshot(locale, slots, records);
      for (const listener of [...listeners]) listener();
      return current;
    },
    dispose() { lifetime.abort(); listeners.clear(); cache.clear(); },
  });
}
export type MessageRuntime = ReturnType<typeof createMessageRuntime>;

export async function renderMessageRequest<T>(options: MessageOptions, scope: readonly MessageRef[],
  render: (snapshot: MessageSnapshot) => T | Promise<T>, eager: readonly MessageRef[] = []) {
  const instance = createMessageRuntime(options);
  const used = new Map<string,MessageRef>();
  const mark = (ref: MessageRef) => used.set(slotOf(ref,options.contract.projectId),ref);
  try {
    const initial = await instance.prepare([...scope,...eager]);
    eager.forEach(mark);
    const value = await render({ ...initial,
      t(ref,...args) { mark(ref); return initial.t(ref,...args); },
      tParts(ref,...args) { mark(ref); return initial.tParts(ref,...args); },
    });
    const boot = (await instance.prepare([...used.values()])).boot();
    return { value, boot, revision: { format:'saylo-revision-boot/v2' as const, root:boot.root, boot } };
  } finally { instance.dispose(); }
}

/** Development updates retain the subscribed runtime and replace the prepared snapshot atomically. */
export function createLiveMessages(options:MessageOptions) {
  let current=createMessageRuntime(options);
  const listeners=new Set<()=>void>();
  const stop=current.subscribe(notify);
  const initial=current.getServerSnapshot();
  let disposed=false, generation=0;
  function notify(){for(const fn of [...listeners]) fn();}
  return {
    getSnapshot:()=>current.getSnapshot(),
    getServerSnapshot:()=>options.boot ? initial : current.getSnapshot(),
    subscribe(fn:()=>void){
      if(disposed) throw new Error('Live runtime disposed.');
      listeners.add(fn);
      return ()=>{listeners.delete(fn);};
    },
    prepare(refs:readonly MessageRef[],locale?:string){generation++;return current.prepare(refs,locale);},
    extend(refs:readonly MessageRef[]){generation++;return current.extend(refs);},
    async update(bundle:Bundle){
      if(disposed) throw new Error('Live runtime disposed.');
      const ticket=++generation;
      const prior=current.getSnapshot();
      const {boot, ...shared}=options;
      const candidate=createMessageRuntime({...shared,locale:prior.locale,source:bundleSource(bundle)});
      try {
        await candidate.prepare(prior.coverage.map(slot=>({projectId:options.contract.projectId,
          messageId:slot.slice(0,64),abi:slot.slice(65)})));
        if(ticket!==generation || current.getSnapshot()!==prior) throw new Error('Superseded live update.');
      } catch(error){candidate.dispose();throw error;}
      current.dispose();
      current=candidate;
      current.subscribe(notify);
      notify();
    },
    dispose(){disposed=true;generation++;stop();current.dispose();listeners.clear();},
  };
}
export { createMessageSession } from './message-session.js';
export type { SessionOptions, RouteTarget } from './message-session.js';

/** One successful generation per namespace. Invalidations include approvals and the base ABI. */
export function createIncrementalCompiler(){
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
    if(policy.stablePositions||!entries.size||groups.size!==entries.size||
      [...entries.keys()].some(n=>!groups.has(n)))return compileMessages(...args);
    const next=new Map<string,{key:string;output:ReturnType<typeof compileMessages>}>();
    const refs:Record<string,MessageRef>={},rows:Asset[]=[],segments:Record<string,Segment>={};
    reused=0;
    for(const [name,files] of groups){
      const subset={...registry,entries:entries.get(name)!.map(([key,messageId])=>({key,messageId}))};
      const approvals=files.flatMap(f=>Object.keys(f.messages).map(id=>JSON.stringify([f.locale,name,id])).filter(id=>reviewed.has(id)));
      const key=digest([subset,base,files,approvals]);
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

export type MessageReader=Pick<MessageRuntime,'subscribe'|'getSnapshot'|'getServerSnapshot'>;
const fingerprints=new WeakMap<MessageSnapshot,(ref:MessageRef)=>string>();
export function subscribeMessages(runtime:MessageReader,refs:readonly MessageRef[],listener:()=>void){
  const scope=[...refs];
  function signatures(){
    const snapshot=runtime.getSnapshot(),fingerprint=fingerprints.get(snapshot);
    return fingerprint?scope.map(fingerprint):[snapshot];
  }
  let previous=signatures();
  return runtime.subscribe(()=>{
    const next=signatures();
    if(next.length===previous.length&&next.every((item,i)=>item===previous[i]))return;
    previous=next;
    listener();
  });
}
export function messageSelection<A extends Record<string,unknown>>(runtime:MessageReader,ref:MessageRef<A>,...args:Call<A>){
  return {
    subscribe:(listener:()=>void)=>subscribeMessages(runtime,[ref],listener),
    getSnapshot:()=>runtime.getSnapshot().t(ref,...args),
    getServerSnapshot:()=>runtime.getServerSnapshot().t(ref,...args)
  };
}
