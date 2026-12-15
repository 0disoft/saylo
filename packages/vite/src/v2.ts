import type { Plugin } from 'vite';
import { sealRelease, messageAbi, digest, slotOf, addressOf, readRecord, verifyRelease, type MessageContract, type MessageRef,
  type Asset, type Segment, type Bundle, type MessageRegistryV2 } from '@0disoft/saylo-core/v2';
import { buildMessageProject } from '@0disoft/saylo-typegen/v2';
import { createBaseSchema, validateTranslation } from '@0disoft/saylo-core/runtime';

export function sayloMessages(config: string, registry: MessageRegistryV2): Plugin {
  const name = 'virtual:saylo/messages';
  return {
    name: 'saylo-v2',
    resolveId(id) { if (id === name) return '\0' + name; },
    async load(id) {
      if (id !== '\0' + name) return;
      const project = await buildMessageProject(config,registry.projectId,registry);
      if (this.environment.mode === 'build') {
        for (const [hash,data] of Object.entries(project.bundle.segments))
          this.emitFile({ type: 'asset', fileName: 'saylo/' + hash + '.json', source: JSON.stringify(data) });
        this.emitFile({ type: 'asset', fileName: 'saylo/release.json', source: JSON.stringify(project.bundle.release) });
      }
      return project.bindings.code;
    },
  };
}

export function verifyBundle(bundle: Bundle) {
  const verified = verifyRelease(bundle.release);
  const { release, index } = verified;
  const seen = new Set<string>();
  for (const row of release.assets) {
    const segment = bundle.segments[row.segment];
    if (!segment || segment.format !== 'saylo-message-segment/v1' || !seen.has(row.segment) && digest(segment) !== row.segment)
      throw new Error('Invalid segment.');
    seen.add(row.segment);
    const catalog = readRecord(row,segment.records[addressOf(row.slot,row.locale)]!);
    const base = index.get(addressOf(row.slot,release.baseLocale))!;
    const original = readRecord(base,bundle.segments[base.segment]!.records[addressOf(base.slot,base.locale)]!);
    if (messageAbi(original.messages[row.slot]!) !== row.slot.slice(65)) throw new Error('Mismatched ABI.');
    const schema = createBaseSchema(original);
    if (row.locale !== release.baseLocale) validateTranslation(schema,catalog);
  }
  return verified;
}

export function routeEvidence(contract: MessageContract, routes: Readonly<Record<string,readonly MessageRef[]>>) {
  const allowed = new Set(contract.slots);
  return { format: 'saylo-route-scope-evidence/v2' as const, contract: digest(contract),
    routes: Object.fromEntries(Object.keys(routes).sort().map(id => {
      const slots = [...new Set(routes[id]!.map(ref => slotOf(ref,contract.projectId)))].sort();
      if (!id.trim() || slots.some(slot => !allowed.has(slot))) throw new Error('Unbound route.');
      return [id,slots];
    })) };
}

export interface App {
  readonly id: string;
  readonly contract: MessageContract;
  readonly client: ReturnType<typeof routeEvidence>;
  readonly server: ReturnType<typeof routeEvidence>;
}
export function deploymentPlan(bundle: Bundle, apps: readonly App[], expected: string | null) {
  const { release, index } = verifyBundle(bundle);
  if (!apps.length || new Set(apps.map(a => a.id)).size !== apps.length) throw new Error('Invalid apps.');
  const bindings = apps.map(({id,contract,client,server}) => {
    if (!id.trim() || contract.format !== 'saylo-catalog-contract-v2' || contract.projectId !== release.projectId ||
      contract.baseLocale !== release.baseLocale || client.format !== 'saylo-route-scope-evidence/v2' ||
      client.contract !== digest(contract) || digest(client) !== digest(server) ||
      contract.slots.some(slot => !index.has(addressOf(slot,release.baseLocale))) ||
      Object.values(client.routes).some(slots => slots.some(slot => !contract.slots.includes(slot))))
      throw new Error('Incompatible app or route evidence: ' + id);
    return { id, contract: digest(contract), routes: digest(client) };
  });
  const plan = { format: 'saylo-deployment-plan/v3' as const, expected, root: release.root, bindings };
  return { ...plan, planId: digest(plan) };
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

function repack(bundle: Bundle, groups: readonly Asset[][]): Bundle {
  const segments: Record<string,Segment> = {};
  const rows: Asset[] = [];
  for (const group of groups) {
    const records = Object.fromEntries(group.map(row => {
      const key = addressOf(row.slot,row.locale);
      return [key,bundle.segments[row.segment]!.records[key]!];
    }));
    const data: Segment = { format:'saylo-message-segment/v1',records };
    const segment = digest(data);
    segments[segment] = data;
    for (const row of group) rows.push({ ...row, segment });
  }
  return { release:sealRelease(bundle.release.projectId,bundle.release.baseLocale,rows),segments };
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
