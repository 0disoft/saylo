import {subscriptions,releaseSubscriptions} from './message-subscriptions.js';
import { immutableSnapshot } from './diagnostics.js';
import { createTranslator } from './translator.js';
import type { ParsedMessage, RichTextPart } from './types.js';
import { CatalogLoadQueue } from './loading-queue.js';
import {
  type MessageRef, type MessageContract, type Segment, type Asset, type Bundle,
  type MessageSource, type MessageBoot, digest, check, canonical,
  messageAbi, slotOf, addressOf, verifyRelease, readRecord,
  bundleSource, messageMeaning
} from './message-bundle.js';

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
    const versions=new Map<string,string>();
    const unpack = (row: Asset) => {
      const address = addressOf(row.slot,row.locale);
      used.add(address);
      return readRecord(row, records[address]!);
    };
    for (const slot of slots) {
      const { base, selected } = needed(slot,locale);
      versions.set(slot,JSON.stringify([locale,timeZone,base.digest,selected.digest,selected.locale,!!selected.approval,!!policies[slot]?.[locale]]));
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
    slotVersions.set(value,versions);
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
  const runtime=Object.freeze({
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
    dispose():void { lifetime.abort(); releaseSubscriptions(runtime); listeners.clear(); cache.clear(); },
  });
  return runtime;
}
export type MessageRuntime = ReturnType<typeof createMessageRuntime>;

export async function renderMessageRequest<T>(options: MessageOptions, scope: readonly MessageRef[],
  render: (snapshot: MessageSnapshot) => T | Promise<T>, eager: readonly MessageRef[] = []) {
  const instance = createMessageRuntime(options);
  const used = new Map<string,MessageRef>();
  try {
    const initial = await instance.prepare([...scope,...eager]);
    const mark = (ref: MessageRef) => {
      if (initial.has(ref)) used.set(slotOf(ref,options.contract.projectId),ref);
    };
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
  const live={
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
    dispose():void{disposed=true;generation++;releaseSubscriptions(live);stop();current.dispose();listeners.clear();},
  };
  return live;
}

export type MessageReader=Pick<MessageRuntime,'subscribe'|'getSnapshot'|'getServerSnapshot'>;
const fingerprints=new WeakMap<MessageSnapshot,(ref:MessageRef)=>string>();
const slotVersions=new WeakMap<MessageSnapshot,ReadonlyMap<string,string>>();
type Listener=()=>void;
function indexFor(runtime:MessageReader,initial:ReadonlyMap<string,string>){
  const found=subscriptions.get(runtime);
  if(found)return found;
  const slots=new Map<string,Set<Listener>>();
  let previous:ReadonlyMap<string,string>|undefined=initial;
  const stop=runtime.subscribe(()=>{
    const next=slotVersions.get(runtime.getSnapshot());
    const pending=new Set<Listener>();
    for(const [slot,entries] of slots){
      if(previous&&next&&previous.get(slot)===next.get(slot))continue;
      for(const entry of entries)pending.add(entry);
    }
    previous=next;
    for(const notify of pending)notify();
  });
  const index={slots,stop};
  subscriptions.set(runtime,index);
  return index;
}
export function subscribeMessages(runtime:MessageReader,refs:readonly MessageRef[],listener:()=>void){
  const scope=[...refs];
  function signatures(){
    const snapshot=runtime.getSnapshot(),fingerprint=fingerprints.get(snapshot);
    return fingerprint?scope.map(fingerprint):[snapshot];
  }
  let previous=signatures();
  const notify=()=>{
    const next=signatures();
    if(next.length===previous.length&&next.every((item,i)=>item===previous[i]))return;
    previous=next;
    listener();
  };
  const versions=slotVersions.get(runtime.getSnapshot());
  if(!versions||!scope.length)return runtime.subscribe(notify);
  const keys=new Set(scope.map(ref=>slotOf(ref,ref.projectId)));
  const index=indexFor(runtime,versions);
  for(const key of keys){
    const group=index.slots.get(key)??new Set<Listener>();
    group.add(notify);
    index.slots.set(key,group);
  }
  let active=true;
  return ()=>{
    if(!active)return;
    active=false;
    if(subscriptions.get(runtime)!==index)return;
    for(const key of keys){
      const group=index.slots.get(key)!;
      group.delete(notify);
      if(!group.size)index.slots.delete(key);
    }
    if(!index.slots.size){subscriptions.delete(runtime);index.stop();}
  };
}
export function messageSelection<A extends Record<string,unknown>>(runtime:MessageReader,ref:MessageRef<A>,...args:Call<A>){
  return {
    subscribe:(listener:()=>void)=>subscribeMessages(runtime,[ref],listener),
    getSnapshot:()=>runtime.getSnapshot().t(ref,...args),
    getServerSnapshot:()=>runtime.getServerSnapshot().t(ref,...args)
  };
}
