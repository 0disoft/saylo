import type { Plugin } from 'vite';
import { sealRelease, messageAbi, digest, slotOf, addressOf, readRecord, verifyRelease, type MessageContract, type MessageRef,
  type Bundle, type MessageRegistryV2 } from '@0disoft/saylo-core/v2';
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
