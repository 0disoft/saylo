import {resolveMessageAssets,snapshotMessages} from '@0disoft/saylo-core/v2';
import { messageContract, chooseAsset, messageMeaning, type MessageBoot, type MessagePolicies, sealRelease, messageAbi, digest, slotOf, addressOf, readRecord, verifyRelease, type MessageContract, type MessageRef,
  type Asset, type Segment, type Bundle, type MessageRegistryV2 } from '@0disoft/saylo-core/v2';
import { createBaseSchema, validateTranslation } from '@0disoft/saylo-core/runtime';
import { mapConcurrently } from './scheduling.js';
export function verifyBundle(bundle: Bundle) {
  const verified = verifyRelease(bundle.release);
  const { release, index } = verified;
  const seen = new Set<string>();
  // sealRelease groups locales by slot. Keep only the current slot's schema.
  let current: { slot: string; schema: ReturnType<typeof createBaseSchema> } | undefined;
  for (const row of release.assets) {
    const segment = bundle.segments[row.segment];
    if (!segment || segment.format !== 'saylo-message-segment/v1' || !seen.has(row.segment) && digest(segment) !== row.segment)
      throw new Error('Invalid segment.');
    seen.add(row.segment);
    const catalog = readRecord(row,segment.records[addressOf(row.slot,row.locale)]!);
    if (current?.slot !== row.slot) {
      const base = index.get(addressOf(row.slot,release.baseLocale))!;
      const original = row.locale === release.baseLocale ? catalog :
        readRecord(base,bundle.segments[base.segment]!.records[addressOf(base.slot,base.locale)]!);
      if (messageAbi(original.messages[row.slot]!) !== row.slot.slice(65)) throw new Error('Mismatched ABI.');
      current = { slot: row.slot, schema: createBaseSchema(original) };
    }
    if (row.locale !== release.baseLocale) validateTranslation(current.schema,catalog);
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
  return planVerified(verifyBundle(bundle), apps, expected);
}
function planVerified({ release,index }: ReturnType<typeof verifyBundle>, apps: readonly App[], expected:string|null) {
  if (!apps.length || new Set(apps.map(a => a.id)).size !== apps.length) throw new Error('Invalid apps.');
  const bindings = apps.map(({id,contract,client,server}) => {
    const allowed = new Set(contract.slots);
    if (!id.trim() || contract.format !== 'saylo-catalog-contract-v2' || contract.projectId !== release.projectId ||
      contract.baseLocale !== release.baseLocale || client.format !== 'saylo-route-scope-evidence/v2' ||
      client.contract !== digest(contract) || digest(client) !== digest(server) ||
      contract.slots.some(slot => !index.has(addressOf(slot,release.baseLocale))) ||
      Object.values(client.routes).some(slots => slots.some(slot => !allowed.has(slot))))
      throw new Error('Incompatible app or route evidence: ' + id);
    return { id, contract: digest(contract), routes: digest(client) };
  });
  const plan = { format: 'saylo-deployment-plan/v3' as const, expected, root: release.root, bindings };
  return { ...plan, planId: digest(plan) };
}


export function repack(bundle: Bundle, groups: readonly Asset[][]): Bundle {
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
  return createVerificationSession(bundle,[page.app]).capture(page);
}

export function createVerificationSession(input:Bundle, bindings:readonly App[]) {
  const bundle = structuredClone(input);
  const apps = structuredClone(bindings);
  const verified = verifyBundle(bundle);
  planVerified(verified,apps,null);
  const byId = new Map<string,{app:App;hash?:string}>(apps.map(app=>[app.id,{app}]));
  const hashes = new Map<string,string>();
  const projections = new Map<string,ReturnType<typeof projectVerified>>();
  function capture(page:PageInput) {
  const { route, boot, url, policies = {} } = page;
  const binding = byId.get(page.app.id);
  if (!binding || digest(page.app)!==(binding.hash ??= digest(binding.app))) throw new Error('Conflicting app.');
  const app = binding.app;
  const { index,release } = verified;
  if (typeof boot.locale !== 'string' || Intl.getCanonicalLocales(boot.locale)[0] !== boot.locale ||
      typeof boot.timeZone !== 'string') throw new Error('Invalid boot locale or time zone.');
  // Match the time zone accepted by the translator during hydration.
  new Intl.DateTimeFormat('en', { timeZone:boot.timeZone });
  const key = page.projection && digest([app.id,route,boot.locale,policies]);
  let view = key ? projections.get(key) : undefined;
  if (key && !view) {
    view = projectVerified(bundle,app,route,boot.locale,policies,verified);
    projections.set(key,view);
  }
  if (view && digest(view.evidence)!==digest(page.projection)) throw new Error('Projection evidence mismatch.');
  const active = view?.policies ?? policies;
  const contract = view?.contract ?? app.contract;
  const contractId = Object.keys(active).length ? digest([contract,active]) :
    view?.evidence.projectedContract ?? app.client.contract;
  if (boot.format !== 'saylo-boot-v3' || boot.root !== (view?.bundle.release.root ?? release.root) ||
      boot.contract !== contractId || !Array.isArray(boot.coverage) || new Set(boot.coverage).size !== boot.coverage.length ||
      !boot.coverage.every(slot=>contract.slots.includes(slot)))
    throw new Error('Invalid boot identity or coverage.');
  const records = new Set<string>();
  const allowed = app.client.routes[route];
  const complete = !page.unresolved && Object.hasOwn(app.client.routes,route) &&
    !!allowed && boot.coverage.every(slot => allowed.includes(slot));
  // Parser offsets can change when a preceding message is edited. Only the
  // source, rich contract and ABI affect this page's rendered message.
  function semantic(row: Asset) {
    const packed = boot.records[addressOf(row.slot,row.locale)]!;
    records.add(addressOf(row.slot,row.locale));
    if (!packed || digest(packed) !== row.digest) throw new Error('Invalid page record.');
    const hit = hashes.get(row.digest);
    if (hit) return hit;
    const message = readRecord(row,packed).messages[row.slot]!;
    const hash = messageMeaning(row.slot,row.locale,message);
    hashes.set(row.digest,hash);
    return hash;
  }
  const dependencies = boot.coverage.map(slot => {
    const base = index.get(addressOf(slot,release.baseLocale))!;
    const selected = chooseAsset(index,slot,boot.locale,release.baseLocale,policies);
    return { slot, base:semantic(base), selected:selected.locale, content:semantic(selected),
      approval:selected.approval !== undefined, policy:policies[slot]?.[boot.locale] ?? null };
  });
  if (records.size !== Object.keys(boot.records).length) throw new Error('Unexpected boot records.');
  const proof = { app:app.id, route, url, project:release.projectId, locale:boot.locale,
    timeZone:boot.timeZone, html:digest(page.html), dependencies, complete };
  return { ...proof, fingerprint:digest(proof) };
}

  return { capture, verifyPages: (pages:readonly PageInput[], previous:PageReceipt|undefined, checks:PageChecks) =>
    runChecks(verified.release.root,capture,pages,previous,checks) };
}

export interface PageChecks {
  live: () => Promise<boolean>;
  page: (page:PageInput,signal?:AbortSignal) => Promise<boolean>;
  concurrency?:number;
  signal?:AbortSignal;
}
type PageProof = ReturnType<typeof capturePage>;
export interface PageReceipt {
  readonly format: 'saylo-page-verification/v2';
  readonly passed: boolean;
  readonly root: string;
  readonly pages: readonly PageProof[];
}
export async function verifyPages(bundle: Bundle, pages: readonly PageInput[], previous: PageReceipt | undefined,
  checks: PageChecks) {
  if (!pages.length) throw new Error('Empty page set.');
  const apps = new Map<string,App>();
  for (const {app} of pages) {
    if (apps.has(app.id) && digest(apps.get(app.id)) !== digest(app)) throw new Error('Conflicting app.');
    apps.set(app.id,app);
  }
  return createVerificationSession(bundle,[...apps.values()]).verifyPages(pages,previous,checks);
}
async function runChecks(root:string,capture:(page:PageInput)=>PageProof,pages:readonly PageInput[],previous:PageReceipt|undefined,checks:PageChecks) {
  const start=performance.now(), limit=checks.concurrency ?? 1;
  if (!pages.length || !Number.isSafeInteger(limit) || limit<1 || limit>64) throw new RangeError('Invalid page count or concurrency.');
  checks.signal?.throwIfAborted();
  const proofs = pages.map(capture);
  const pending:PageInput[]=[];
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
      pending.push(pages[i]!);
    }
    old.delete(id(row));
  }
  await mapConcurrently(pending,limit,async page=>{
    checks.signal?.throwIfAborted();
    if (!await checks.page(page,checks.signal)) passed=false;
  });
  checks.signal?.throwIfAborted();
  return { format:'saylo-page-verification/v2' as const, passed, root,
    metrics:{ checked:checked.length,inherited:inherited.length,durationMs:performance.now()-start },
    pages:proofs, checked, inherited, removed:[...old.keys()] };
}


/** Prepare a self-contained route build. Precompute at build time and reuse on
 * the server and client. A new route or language requires its own projection. */
export function createRouteProjector(input:Bundle, target:App, capacity=32) {
  if(!Number.isSafeInteger(capacity)||capacity<0)throw new RangeError('Invalid projection capacity.');
  const bundle=snapshotMessages(input),app=structuredClone(target);
  const verified=verifyBundle(bundle);
  planVerified(verified,[app],null);
  const cache=new Map<string,ReturnType<typeof projectVerified>>();
  function project(route:string,locale:string,policies:MessagePolicies={}) {
    const key=digest([route,locale,policies]);
    const value=cache.get(key)??projectVerified(bundle,app,route,locale,structuredClone(policies),verified);
    cache.delete(key);
    if(capacity)cache.set(key,value);
    if(cache.size>capacity)cache.delete(cache.keys().next().value!);
    return snapshotMessages(value);
  }
  return {project,clear:()=>cache.clear(),size:()=>cache.size,
    batch:(requests:readonly {route:string;locale:string;policies?:MessagePolicies}[])=>
      requests.map(r=>project(r.route,r.locale,r.policies))};
}

export function projectRoute(bundle: Bundle, app: App, route: string, locale: string, policies: MessagePolicies = {}) {
  const verified = verifyBundle(bundle);
  planVerified(verified,[app],null);
  return projectVerified(bundle,app,route,locale,policies,verified);
}
function projectVerified(bundle:Bundle, app:App, route:string, locale:string, policies:MessagePolicies,
  { release,index }:ReturnType<typeof verifyBundle>) {
  const { projectId, baseLocale } = release;
  if (!Object.hasOwn(app.client.routes,route) || Intl.getCanonicalLocales(locale)[0] !== locale)
    throw new Error('Unknown route or invalid locale.');
  const slots = [...new Set(app.client.routes[route]!)];
  const refs = slots.map(slot => ({ projectId, messageId:slot.slice(0,64), abi:slot.slice(65) }));
  const contract = messageContract(projectId,baseLocale,refs);
  const groups = new Map<string,Asset[]>();
  for (const slot of slots) {
    const {base,selected}=resolveMessageAssets(index,slot,locale,baseLocale,policies);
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
    parentRoot:release.root, parentContract:app.client.contract, projectedRoot:scoped.release.root,
    projectedContract:digest(contract), route, locale, policyDigest:digest(active) };
  return { parent:release.root, locale, refs, contract, bundle:scoped, policies:active, evidence };
}
