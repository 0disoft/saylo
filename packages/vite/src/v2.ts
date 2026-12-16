import path from 'node:path';
import { loadProjectConfig } from '@0disoft/saylo-typegen/config';
import type { Plugin } from 'vite';
import { messageContract, chooseAsset, createMessageRuntime, bundleSource, type MessageBoot, type MessagePolicies, sealRelease, messageAbi, digest, slotOf, addressOf, readRecord, verifyRelease, type MessageContract, type MessageRef,
  type Asset, type Segment, type Bundle, type MessageRegistryV2 } from '@0disoft/saylo-core/v2';
import { buildMessageProject } from '@0disoft/saylo-typegen/v2';
import { createBaseSchema, validateTranslation } from '@0disoft/saylo-core/runtime';

import { verifyBundle, deploymentPlan, repack, type App } from './message-verification.js';
export * from './message-verification.js';

export function sayloMessages(config: string, registry: MessageRegistryV2): Plugin {
  const name = 'virtual:saylo/messages';
  const event='saylo:messages:'+registry.projectId;
  let serial=0;
  let active: ReturnType<typeof loadProjectConfig> | undefined;
  let identity:string|undefined;
  return {
    name: 'saylo-v2',
    resolveId(id) { if (id === name) return '\0' + name; },
    async hotUpdate({file}) {
      if (!active || this.environment.name!=='client') return;
      const relative=path.relative(active.localesDir,file);
      if (file!==path.resolve(config) && file!==active.reviews && file!==active.messageRegistry &&
        (relative.startsWith('..') || path.isAbsolute(relative) || !file.endsWith('.json'))) return;
      const ticket=++serial;
      try {
        const project=await buildMessageProject(config,registry.projectId,registry);
        if(ticket!==serial) return [];
        if(identity!==digest(project.refs)) throw new Error('Message names or ABI changed. Regenerate bindings before reloading.');
        this.environment.hot.send(event,{bundle:project.bundle});
      } catch(error) {
        if(ticket===serial) this.environment.hot.send(event,{error:String(error)});
      }
      return [];
    },
    async load(id) {
      if (id !== '\0' + name) return;
      const project = await buildMessageProject(config,registry.projectId,registry);
      if (this.environment.mode === 'build') {
        for (const [hash,data] of Object.entries(project.bundle.segments))
          this.emitFile({ type: 'asset', fileName: 'saylo/' + hash + '.json', source: JSON.stringify(data) });
        this.emitFile({ type: 'asset', fileName: 'saylo/release.json', source: JSON.stringify(project.bundle.release) });
      }
      if (this.environment.mode !== 'build') {
        active=loadProjectConfig(config);
        identity=digest(project.refs);
        for (const file of [path.resolve(config),active.localesDir,active.reviews,active.messageRegistry])
          if(file) this.addWatchFile(file);
        return project.bindings.code + '\\nexport const developmentBundle = JSON.parse(' +
          JSON.stringify(JSON.stringify(project.bundle)) + ');\\n' +
          'export function connectMessages(runtime,onError=console.error){' +
          'const event='+JSON.stringify(event)+';const listener=msg=>msg.error?onError(msg.error):runtime.update(msg.bundle).catch(onError);' +
          'import.meta.hot?.on(event,listener);return ()=>import.meta.hot?.off(event,listener)}';
      }
      return project.bindings.code;
    },
  };
}

export interface RootStore {
  compareAndSwap(expected: string | null, root: string): Promise<boolean>;
}
export async function promote(store: RootStore, bundle: Bundle, apps: readonly App[], approved: ReturnType<typeof deploymentPlan>) {
  const plan = deploymentPlan(bundle,apps,approved.expected);
  if (digest(plan) !== digest(approved)) throw new Error('Deployment plan changed.');
  if (!await store.compareAndSwap(plan.expected,plan.root)) throw new Error('Stale deployment pointer.');
  return { format: 'saylo-catalog-transition/v2' as const, plan };
}

export function retainGenerations(current: Bundle, previous: Bundle, pinned: readonly MessageContract[]): Bundle {
  const { release } = verifyBundle(current);
  const old = verifyBundle(previous);
  const { projectId, baseLocale } = release;
  if (previous.release.projectId !== projectId || previous.release.baseLocale !== baseLocale ||
    pinned.some(c => c.projectId !== projectId || c.baseLocale !== baseLocale)) throw new Error('Unrelated generation.');
  const wanted = new Set(pinned.flatMap(c => c.slots));
  for (const row of release.assets) wanted.delete(row.slot);
  for (const slot of wanted) if (!old.index.has(addressOf(slot,baseLocale))) throw new Error('Missing retained message.');
  const retained = previous.release.assets.filter(row => wanted.has(row.slot));
  const segments = { ...current.segments };
  for (const row of retained) segments[row.segment] = previous.segments[row.segment]!;
  return { release:sealRelease(projectId,baseLocale,[...release.assets,...retained]),segments };
}

export function serveContracts(current: Bundle, history: readonly Bundle[], apps: readonly App[]) {
  if (!apps.length) throw new Error('No consumers.');
  const consumers = new Map<string,string[]>();
  for (const app of apps) for (const slot of app.contract.slots) {
    const ids = consumers.get(slot) ?? [];
    ids.push(app.id);
    consumers.set(slot,ids);
  }
  let bundle = current;
  const retirement = new Set<string>();
  for (const previous of history) {
    const available = new Set(previous.release.assets.map(row => row.slot));
    for (const slot of available) if (!consumers.has(slot)) retirement.add(slot);
    bundle = retainGenerations(bundle,previous,apps.map(({contract}) =>
      ({ ...contract, slots: contract.slots.filter(slot => available.has(slot)) })));
  }
  deploymentPlan(bundle,apps,null);
  for (const row of bundle.release.assets) retirement.delete(row.slot);
  return { bundle, consumers:Object.fromEntries(consumers), retirement:[...retirement].sort() };
}

export function optimizeSegments(bundle: Bundle, apps: readonly App[], maxBytes = 65536, requestCost = 1024) {
  deploymentPlan(bundle,apps,null);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(requestCost) || requestCost < 0)
    throw new RangeError('Invalid packing budget.');
  const membership = new Map<string,number[]>();
  const routes = apps.flatMap(app => Object.values(app.client.routes));
  routes.forEach((slots,i) => {
    for (const slot of new Set(slots)) {
      const list = membership.get(slot) ?? [];
      list.push(i);
      membership.set(slot,list);
    }
  });
  const bins = new Map<string,{ group:Asset[]; bytes:number }>();
  const groups: Asset[][] = [];
  for (const row of bundle.release.assets) {
    const signature = JSON.stringify([row.locale,membership.get(row.slot) ?? []]);
    const key = addressOf(row.slot,row.locale);
    const size = Buffer.byteLength(JSON.stringify({[key]:bundle.segments[row.segment]!.records[key]})) - 1;
    let bin = bins.get(signature);
    if (!bin || bin.bytes + size > maxBytes) {
      bin = { group:[], bytes:Buffer.byteLength(JSON.stringify({format:'saylo-message-segment/v1',records:{}})) - 1 };
      bins.set(signature,bin);
      groups.push(bin.group);
    }
    bin.group.push(row);
    bin.bytes += size;
  }
  const candidate = repack(bundle,groups);
  function estimate(input: Bundle) {
    const touches = new Map<string,Set<number>>();
    for (const row of input.release.assets) {
      const used = touches.get(row.segment) ?? new Set<number>();
      for (const route of membership.get(row.slot) ?? []) used.add(route);
      touches.set(row.segment,used);
    }
    let bytes = 0, requests = 0;
    for (const [id,used] of touches) {
      bytes += Buffer.byteLength(JSON.stringify(input.segments[id])) * used.size;
      requests += used.size;
    }
    return { bytes,requests,cost:bytes + requestCost * requests };
  }
  const before = estimate(bundle), after = estimate(candidate);
  const selected = after.cost < before.cost;
  return { before,after,selected,bundle:selected ? candidate : bundle };
}

export interface SegmentStore extends RootStore {
  putImmutable(path: string, bytes: string): Promise<void>;
  retain(root: string, until: number): Promise<void>;
}

export function planRepartition(before: Bundle, after: Bundle, apps: readonly App[], retainUntil: number) {
  const current = deploymentPlan(before,apps,null);
  const next = deploymentPlan(after,apps,current.root);
  const logical = (bundle: Bundle) => digest(bundle.release.assets.map(row =>
    [row.slot,row.locale,row.digest,row.approval ?? null]));
  if (logical(before) !== logical(after)) throw new Error('Repartition changed message data or approvals.');
  if (!Number.isSafeInteger(retainUntil) || retainUntil <= Date.now()) throw new Error('Require future retention.');
  const change = { plan:next, retainUntil, previous:current.root };
  return { ...change, approval:digest(change) };
}

async function stageBundle(store: SegmentStore, bundle: Bundle) {
  const ids = new Set(bundle.release.assets.map(a => a.segment));
  for (const id of ids) await store.putImmutable(id + '.json', JSON.stringify(bundle.segments[id]));
  await store.putImmutable(bundle.release.root + '.json', JSON.stringify(bundle.release));
}

export async function publishLayout(store: SegmentStore, before: Bundle, after: Bundle, apps: readonly App[],
  reviewed: ReturnType<typeof planRepartition>) {
  const candidate = planRepartition(before,after,apps,reviewed.retainUntil);
  if (digest(candidate) !== digest(reviewed)) throw new Error('Layout approval changed.');
  await stageBundle(store,after);
  await store.retain(candidate.previous,candidate.retainUntil);
  await store.retain(candidate.plan.root,candidate.retainUntil);
  if (candidate.retainUntil <= Date.now()) throw new Error('Retention expired during staging.');
  return promote(store,after,apps,candidate.plan);
}

export interface RecoveryInput {
  readonly app: App;
  readonly current: Bundle;
  readonly previous: Bundle;
  readonly receipt: Awaited<ReturnType<typeof promote>>;
  readonly selection: readonly { ref: MessageRef; locale: string }[];
  readonly retainUntil: number;
}
export function planRecovery(input: RecoveryInput) {
  const { app,current,previous,receipt,selection,retainUntil } = input;
  const { release,index } = verifyBundle(current);
  const old = verifyBundle(previous);
  const { projectId,baseLocale } = release;
  const { plan } = receipt;
  const { planId,...body } = plan;
  if (receipt.format !== 'saylo-catalog-transition/v2' || plan.format !== 'saylo-deployment-plan/v3' ||
      plan.root !== old.release.root || digest(body) !== planId || !plan.bindings.some(b => b.id === app.id) ||
      old.release.projectId !== projectId || old.release.baseLocale !== baseLocale)
    throw new Error('Unrelated recovery receipt.');
  if (!selection.length || !Number.isSafeInteger(retainUntil) || retainUntil <= Date.now())
    throw new Error('Recovery requires selection and future retention.');
  const selected = new Set<string>();
  const changedBases = new Set<string>();
  for (const { ref,locale } of selection) {
    const slot = slotOf(ref,projectId), address = addressOf(slot,locale);
    const target = old.index.get(address);
    if (!target || !index.has(address) || !app.contract.slots.includes(slot) || selected.has(address) ||
        !plan.bindings.some(b => b.id === app.id && b.contract === digest(app.contract)))
      throw new Error('Unbound or missing recovery target.');
    if (locale !== baseLocale && !target.approval) throw new Error('Unapproved historical translation.');
    if (locale === baseLocale && target.digest !== index.get(address)!.digest) changedBases.add(slot);
    selected.add(address);
  }
  const segments = { ...current.segments };
  const rows = release.assets.map(row => {
    const address = addressOf(row.slot,row.locale);
    if (!selected.has(address)) {
      if (changedBases.has(row.slot)) throw new Error('Restore dependent locales with the base message.');
      return row;
    }
    const target = old.index.get(address)!;
    segments[target.segment] = previous.segments[target.segment]!;
    return target;
  });
  const combined = { release:sealRelease(projectId,baseLocale,rows),segments };
  // Avoid publishing unrelated records from historical segments.
  const groups = new Map<string,Asset[]>();
  for (const row of rows) {
    const group = groups.get(row.segment) ?? [];
    group.push(row);
    groups.set(row.segment,group);
  }
  const bundle = repack(combined,[...groups.values()]);
  const deployment = deploymentPlan(bundle,[app],release.root);
  const change = { previousPlan:planId, app:app.id, selected:[...selected].sort(), retainUntil, deployment };
  return { ...change, bundle, approval:digest(change) };
}

export async function applyRecovery(storeFor: (id: string) => SegmentStore, input: RecoveryInput, approval: string) {
  const candidate = planRecovery(input);
  if (candidate.approval !== approval) throw new Error('Recovery plan changed.');
  const store = storeFor(candidate.app);
  await stageBundle(store,candidate.bundle);
  await store.retain(input.current.release.root,candidate.retainUntil);
  await store.retain(candidate.deployment.root,candidate.retainUntil);
  if (candidate.retainUntil <= Date.now()) throw new Error('Recovery retention expired.');
  return promote(store,candidate.bundle,[input.app],candidate.deployment);
}

export { createMessageFileStore } from './message-store.js';

export async function publishMessages(store: SegmentStore, bundle: Bundle, apps: readonly App[],
  approved: ReturnType<typeof deploymentPlan>) {
  const plan = deploymentPlan(bundle,apps,approved.expected);
  if (digest(plan) !== digest(approved)) throw new Error('Deployment plan changed.');
  await stageBundle(store,bundle);
  return promote(store,bundle,apps,approved);
}
export { inspectMessageRoutes, createMessageAnalysisSession } from './message-analysis.js';
