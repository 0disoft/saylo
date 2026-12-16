import type { Plugin } from 'vite';
import { messageContract, chooseAsset, createMessageRuntime, bundleSource, type MessageBoot, type MessagePolicies, sealRelease, messageAbi, digest, slotOf, addressOf, readRecord, verifyRelease, type MessageContract, type MessageRef,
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

export interface RouteProjectionEvidence {
  readonly format:'saylo-route-projection/v1';
  readonly app:string;
  readonly parentRoot:string;
  readonly parentContract:string;
  readonly projectedRoot:string;
  readonly projectedContract:string;
  readonly route:string;
  readonly locale:string;
  readonly policyDigest:string;
}
export interface PageInput {
  readonly projection?: RouteProjectionEvidence;
  readonly app: App;
  readonly route: string;
  readonly url: string;
  readonly html: string;
  readonly boot: MessageBoot;
  readonly policies?: MessagePolicies;
  readonly unresolved?: boolean;
}

export function capturePage(bundle: Bundle, page: PageInput) {
  const { app, route, boot, url, policies = {} } = page;
  const { index, release } = verifyRelease(bundle.release);
  const view = page.projection && projectRoute(bundle,app,route,boot.locale,policies);
  if (view && digest(view.evidence) !== digest(page.projection)) throw new Error('Projection evidence mismatch.');
  const runtime = createMessageRuntime({ contract:view?.contract ?? app.contract, source:bundleSource(view?.bundle ?? bundle),
    locale:boot.locale,timeZone:boot.timeZone,boot,policies:view?.policies ?? policies });
  runtime.dispose();
  const allowed = app.client.routes[route];
  const complete = !page.unresolved && Object.hasOwn(app.client.routes,route) &&
    !!allowed && boot.coverage.every(slot => allowed.includes(slot));
  // Parser offsets can change when a preceding message is edited. Only the
  // source, rich contract and ABI affect this page's rendered message.
  function semantic(row: Asset) {
    const packed = boot.records[addressOf(row.slot,row.locale)]!;
    const message = readRecord(row,packed).messages[row.slot]!;
    return digest([row.slot, message.source, message.richTextTags ?? null]);
  }
  const dependencies = boot.coverage.map(slot => {
    const base = index.get(addressOf(slot,release.baseLocale))!;
    const selected = chooseAsset(index,slot,boot.locale,release.baseLocale,policies);
    return { slot, base:semantic(base), selected:selected.locale, content:semantic(selected),
      approval:selected.approval !== undefined, policy:policies[slot]?.[boot.locale] ?? null };
  });
  const proof = { app:app.id, route, url, project:release.projectId, locale:boot.locale,
    timeZone:boot.timeZone, html:digest(page.html), dependencies, complete };
  return { ...proof, fingerprint:digest(proof) };
}

type PageProof = ReturnType<typeof capturePage>;
export interface PageReceipt {
  readonly format: 'saylo-page-verification/v2';
  readonly passed: boolean;
  readonly root: string;
  readonly pages: readonly PageProof[];
}
export async function verifyPages(bundle: Bundle, pages: readonly PageInput[], previous: PageReceipt | undefined,
  checks: { live: () => Promise<boolean>; page: (page: PageInput) => Promise<boolean> }) {
  if (!pages.length) throw new Error('Empty page set.');
  const apps = new Map<string,App>();
  for (const {app} of pages) {
    if (apps.has(app.id) && digest(apps.get(app.id)) !== digest(app)) throw new Error('Conflicting app.');
    apps.set(app.id,app);
  }
  deploymentPlan(bundle,[...apps.values()],null);
  const proofs = pages.map(page => capturePage(bundle,page));
  const id = (p: PageProof) => JSON.stringify([p.app,p.url,p.locale]);
  if (new Set(proofs.map(id)).size !== proofs.length) throw new Error('Duplicate page.');
  const prior = previous?.format === 'saylo-page-verification/v2' && previous.passed ? previous.pages : [];
  const old = new Map(prior.map(row => [id(row),row]));
  const full = old.size !== prior.length || proofs.some(row => !row.complete) || prior.some(row => !row.complete);
  const checked: string[] = [], inherited: string[] = [];
  let passed = await checks.live() === true;
  for (const [i,row] of proofs.entries()) {
    const priorRow = old.get(id(row));
    if (!full && priorRow && digest(priorRow) === digest(row)) inherited.push(id(row));
    else {
      checked.push(id(row));
      if (!await checks.page(pages[i]!)) passed = false;
    }
    old.delete(id(row));
  }
  return { format:'saylo-page-verification/v2' as const, passed, root:bundle.release.root,
    pages:proofs, checked, inherited, removed:[...old.keys()] };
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

/** Prepare a self-contained route build. Precompute at build time and reuse on
 * the server and client. A new route or language requires its own projection. */
export function projectRoute(bundle: Bundle, app: App, route: string, locale: string, policies: MessagePolicies = {}) {
  deploymentPlan(bundle,[app],null);
  const { release, index } = verifyRelease(bundle.release);
  const { projectId, baseLocale } = release;
  if (!Object.hasOwn(app.client.routes,route) || Intl.getCanonicalLocales(locale)[0] !== locale)
    throw new Error('Unknown route or invalid locale.');
  const slots = [...new Set(app.client.routes[route]!)];
  const refs = slots.map(slot => ({ projectId, messageId:slot.slice(0,64), abi:slot.slice(65) }));
  const contract = messageContract(projectId,baseLocale,refs);
  const groups = new Map<string,Asset[]>();
  for (const slot of slots) {
    const selected = chooseAsset(index,slot,locale,baseLocale,policies);
    const base = index.get(addressOf(slot,baseLocale))!;
    for (const asset of new Set([base,selected])) {
      const rows = groups.get(asset.segment) ?? [];
      rows.push(asset);
      groups.set(asset.segment,rows);
    }
  }
  const scoped = repack(bundle,[...groups.values()]);
  const active = Object.fromEntries(slots.flatMap(slot => policies[slot]?.[locale]
    ? [[slot,{ [locale]:policies[slot]![locale]! }]] : []));
  const evidence: RouteProjectionEvidence = { format:'saylo-route-projection/v1', app:app.id,
    parentRoot:release.root, parentContract:digest(app.contract), projectedRoot:scoped.release.root,
    projectedContract:digest(contract), route, locale, policyDigest:digest(active) };
  return { parent:release.root, locale, refs, contract, bundle:scoped, policies:active, evidence };
}

export { createMessageFileStore } from './message-store.js';

export async function publishMessages(store: SegmentStore, bundle: Bundle, apps: readonly App[],
  approved: ReturnType<typeof deploymentPlan>) {
  const plan = deploymentPlan(bundle,apps,approved.expected);
  if (digest(plan) !== digest(approved)) throw new Error('Deployment plan changed.');
  await stageBundle(store,bundle);
  return promote(store,bundle,apps,approved);
}
