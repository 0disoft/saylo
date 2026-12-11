import { isDeepStrictEqual } from 'node:util';
import { CatalogLoadError, decodeBootSnapshot, decodeRevisionBootSnapshot, encodeCatalog } from '@0disoft/saylo-core/runtime';
import type { CatalogRevision, CatalogSource } from '@0disoft/saylo-core/runtime';
import { assertPointer, assertPromotionManifest } from './catalog-promotion-pointer.js';
import type { CatalogPromotionReceipt, CatalogRolloutReceipt } from './catalog-promotion.js';
import { readTransitionContractIds, validateCatalogTransitionReceipt } from './catalog-transition-plan.js';
import type { CatalogTransitionReceipt } from './catalog-transition-plan.js';
import { releaseManifestDigest, releaseManifestPath, SHA256 } from './catalog-release-layout.js';
import { readCatalogVerificationConcurrency } from './catalog-release-preflight.js';
import { resolveHttpCatalogPointerManifest } from './http-catalog-pointer-document.js';
import { createActivationReadBudget, readActivationLimits } from './http-catalog-read-budget.js';
import { openHttpCatalogAuditRelease } from './http-catalog-runtime.js';
import { timeoutDuration } from './scheduling.js';

export interface CatalogDeploymentTargets {
  readonly format: 'saylo-catalog-deployment-targets/v1';
  readonly targets: readonly CatalogDeploymentTarget[];
}

export interface CatalogDeploymentTarget {
  readonly id: string;
  readonly pointerUrl: string;
  readonly contractId?: string;
  readonly routes: readonly CatalogDeploymentRoute[];
}

export interface CatalogDeploymentRoute {
  readonly url: string;
  readonly locale: string;
  readonly namespaces: readonly string[];
}

export interface CatalogDeploymentVerificationOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly concurrency?: number;
  /** Maximum concurrent route checks within each target. Defaults to 1. */
  readonly routeConcurrency?: number;
  readonly timeoutMs?: number;
  readonly maxRequests?: number;
  readonly maxArtifactBytes?: number;
  readonly maxTotalBytes?: number;
}

interface ObservedPointer {
  readonly manifestUrl: string;
  readonly releaseId: string;
}

interface ObservedBoot {
  readonly manifestUrl: string | null;
  readonly releaseId: string | null;
  readonly bootReleaseId?: string;
  readonly contractId?: string;
  readonly sessionId: string;
  readonly locale: string;
  readonly namespaces: readonly string[];
}

type Observation<T> = { readonly observed?: T } & (
  | { readonly outcome: 'verified' }
  | { readonly outcome: 'mismatch' | 'unavailable'; readonly code: string; readonly httpStatus?: number }
);

interface TargetVerification {
  readonly id: string;
  readonly pointerUrl: string;
  readonly contractId?: string;
  readonly outcome: 'verified' | 'rejected';
  readonly pointer: Observation<ObservedPointer>;
  readonly routes: readonly (Observation<ObservedBoot> & {
    readonly url: string;
    readonly expected: Pick<CatalogDeploymentRoute, 'locale' | 'namespaces'>;
  })[];
  readonly requests: number;
  readonly receivedBytes: number;
  readonly durationMs: number;
}

export interface CatalogDeploymentVerificationReport {
  readonly format: 'saylo-catalog-deployment-verification/v1';
  readonly outcome: 'verified' | 'rejected';
  readonly expected: { readonly manifest: string; readonly releaseId: string; readonly pointerRevision: string;
    readonly contractIds?: readonly string[] };
  readonly targets: readonly TargetVerification[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const error = (code: string, message: string) => new CatalogLoadError(code, message);

class DeploymentHttpStatusError extends CatalogLoadError {
  constructor(readonly httpStatus: number) {
    super('CATALOG_HTTP_STATUS', 'Deployment endpoint returned HTTP ' + httpStatus + '.');
  }
}

function httpUrl(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new TypeError('Expected an absolute HTTP(S) URL without credentials or a fragment.');
  return url;
}

function immutableAddress(url: URL) {
  const releaseId = releaseManifestDigest(url.pathname);
  if (!releaseId || !['http:', 'https:'].includes(url.protocol) || url.search || url.hash || url.username || url.password ||
      !url.pathname.endsWith('/' + releaseManifestPath(releaseId)))
    throw error('CATALOG_RELEASE_URL', 'Expected an immutable catalog release URL.');
  return { manifestUrl: url.href, releaseId };
}

type Receipt = CatalogPromotionReceipt | CatalogRolloutReceipt | CatalogTransitionReceipt;

function receiptExpected(receipt: Receipt) {
  let manifest: string;
  let contractIds: readonly string[] | undefined;
  if (receipt?.format === 'saylo-catalog-transition-receipt/v1') {
    const verified = validateCatalogTransitionReceipt(receipt, receipt.plan?.store);
    manifest = verified.plan.manifest;
    contractIds = verified.plan.targetContractIds;
  } else {
    const { plan, current, format } = receipt ?? {};
    if (format === 'saylo-catalog-promotion-receipt/v1' && plan?.format === 'saylo-catalog-promotion/v1') {
      if (typeof plan.contract !== 'string' || !SHA256.test(plan.contract)) throw new TypeError('Invalid promotion receipt contract.');
    } else if (format === 'saylo-catalog-rollout-receipt/v1' && plan?.format === 'saylo-catalog-rollout/v1') {
      contractIds = readTransitionContractIds(plan.contractIds, 'Receipt contractIds');
    } else throw new TypeError('Expected an applied catalog promotion, rollout or transition receipt.');
    if (!text(plan.store)) throw new TypeError('Invalid receipt store.');
    assertPointer(plan.expected);
    assertPointer(current);
    assertPromotionManifest(plan.manifest);
    if (current.manifest !== plan.manifest) throw new TypeError('Catalog receipt does not match its applied root.');
    manifest = plan.manifest;
  }
  return { manifest, releaseId: releaseManifestDigest(manifest)!, pointerRevision: receipt.current.revision!,
    ...(contractIds ? { contractIds } : {}) };
}

function readTargets(input: CatalogDeploymentTargets, contractIds: readonly string[] | undefined) {
  if (!isRecord(input) || !hasOnly(input, ['format', 'targets']) || input.format !== 'saylo-catalog-deployment-targets/v1' ||
      !Array.isArray(input.targets) || input.targets.length === 0)
    throw new TypeError('Expected saylo-catalog-deployment-targets/v1 with at least one target.');
  const ids = new Set<string>();
  return Array.from(input.targets, (target: unknown) => {
    if (!isRecord(target) || !hasOnly(target, ['id', 'pointerUrl', 'contractId', 'routes']) || !text(target.id) ||
        ids.has(target.id) || !Array.isArray(target.routes) || target.routes.length === 0)
      throw new TypeError('Each target needs a unique id, a pointer and at least one route.');
    ids.add(target.id);
    const { contractId } = target;
    if ((contractId !== undefined && (typeof contractId !== 'string' || !SHA256.test(contractId))) ||
        (contractIds && (contractId === undefined || !contractIds.includes(contractId))))
      throw new TypeError('Target contractId must identify an app in the receipt for a coordinated deployment.');
    const urls = new Set<string>();
    const routes = Array.from(target.routes, (route: unknown) => {
      if (!isRecord(route) || !hasOnly(route, ['url', 'locale', 'namespaces']) || !text(route.locale) ||
          Intl.getCanonicalLocales(route.locale)[0] !== route.locale || !Array.isArray(route.namespaces) || !route.namespaces.length)
        throw new TypeError('Each route needs a URL, a canonical locale and at least one namespace.');
      const { namespaces } = route;
      if (!Array.from(namespaces).every(name => text(name) && name !== '.' && name !== '..' && !/[:/\\\x00-\x1f]/.test(name)) ||
          new Set(namespaces).size !== namespaces.length)
        throw new TypeError('Route namespaces must be valid and distinct.');
      const url = httpUrl(route.url);
      if (urls.has(url.href)) throw new TypeError('Target route URLs must be distinct.');
      urls.add(url.href);
      return { url, locale: route.locale, namespaces: [...namespaces].sort() as string[] };
    });
    return { id: target.id, pointerUrl: httpUrl(target.pointerUrl), contractId, routes };
  });
}

function networkFor(options: CatalogDeploymentVerificationOptions) {
  const maxRequests = options.maxRequests ?? 128;
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new RangeError('maxRequests must be a positive safe integer.');
  const limits = readActivationLimits({ maxArtifactBytes: options.maxArtifactBytes ?? 4 * 1024 * 1024,
    maxTotalBytes: options.maxTotalBytes ?? 16 * 1024 * 1024 })!;
  const timeoutMs = timeoutDuration(options.timeoutMs ?? 15_000);
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  return () => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const stop = new AbortController();
    const signal = AbortSignal.any([deadline, stop.signal, ...(options.signal ? [options.signal] : [])]);
    const stats = { requests: 0, receivedBytes: 0 };
    const budget = createActivationReadBudget(limits, stats);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const lifetime = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
      lifetime.throwIfAborted();
      if (stats.requests >= maxRequests) {
        stop.abort(error('CATALOG_REQUEST_LIMIT', 'Deployment verification exceeded its request budget.'));
        throw stop.signal.reason;
      }
      stats.requests++;
      const response = await request(input, { method: 'GET', credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: lifetime });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new DeploymentHttpStatusError(response.status);
      }
      try {
        const body = response.body ? await budget.read(response, lifetime) : null;
        lifetime.throwIfAborted();
        return new Response(body, { status: response.status });
      } catch (cause) {
        if (cause instanceof CatalogLoadError) stop.abort(cause);
        throw cause;
      }
    };
    const json = async (url: URL) => {
      const response = await fetch(url);
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await response.arrayBuffer())) as unknown; }
      catch { throw error('CATALOG_DEPLOYMENT_JSON', 'Deployment endpoint needs UTF-8 JSON.'); }
    };
    const failure = (cause: unknown) => {
      const code = stop.signal.aborted ? (stop.signal.reason as CatalogLoadError).code
        : deadline.aborted ? 'TIMEOUT' : options.signal?.aborted ? 'ABORTED'
        : cause instanceof CatalogLoadError ? cause.code : 'CATALOG_HTTP';
      return { outcome: 'unavailable' as const, code,
        ...(code === 'CATALOG_HTTP_STATUS' && cause instanceof DeploymentHttpStatusError ? { httpStatus: cause.httpStatus } : {}) };
    };
    return { fetch, signal, timeoutMs, json, stats, failure };
  };
}

const verified = { outcome: 'verified' } as const;
const mismatch = (code: string) => ({ outcome: 'mismatch' as const, code });
const bootMismatch = () => mismatch('CATALOG_BOOT_RELEASE');

const defaultRouteConcurrency = 1;

export function parseDeploymentRouteConcurrency(value: string | undefined): number {
  if (value === undefined) return defaultRouteConcurrency;
  return readCatalogVerificationConcurrency(/^\d+$/.test(value) ? Number(value) : NaN, '--verification-route-concurrency');
}

async function verifyConcurrently<Input, Result>(items: readonly Input[], concurrency: number,
  verify: (item: Input) => Promise<Result>): Promise<Result[]> {
  const results: Result[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await verify(items[index]!);
    }
  }));
  return results;
}

function decodeRouteBoot(boot: string) {
  let format: unknown;
  try { format = JSON.parse(boot)?.format; }
  catch { throw error('INVALID_BOOT', 'Unable to decode Saylo route boot.'); }
  const revision = format === 'saylo-revision-boot/v1' ? decodeRevisionBootSnapshot(boot) : undefined;
  return { revision, snapshot: revision?.snapshot ?? decodeBootSnapshot(boot) };
}

async function matchBoot(source: CatalogSource, snapshot: ReturnType<typeof decodeBootSnapshot>, signal: AbortSignal) {
  if (!isDeepStrictEqual(source.readManifest(), snapshot.manifest)) return false;
  for (const { key, ...outcome } of snapshot.catalogOutcomes) {
    const actual = await source.loadCatalog(key.locale, key.namespace, signal);
    if (outcome.status !== actual.status || outcome.catalogVersion !== actual.catalogVersion) return false;
    if (outcome.status === 'present' && actual.status === 'present' &&
        !isDeepStrictEqual(encodeCatalog(outcome.catalog), encodeCatalog(actual.catalog))) return false;
  }
  signal.throwIfAborted();
  return true;
}

async function auditTarget(target: ReturnType<typeof readTargets>[number], expected: ReturnType<typeof receiptExpected>,
  probe: ReturnType<ReturnType<typeof networkFor>>, routeConcurrency: number): Promise<TargetVerification> {
  const { id, pointerUrl, contractId } = target;
  const started = performance.now();
  let pointerAddress: ObservedPointer | undefined;
  let source: CatalogSource | undefined;
  let revision: CatalogRevision | undefined;
  const pointer = await (async () => {
    try {
      const manifest = resolveHttpCatalogPointerManifest(await probe.json(pointerUrl), pointerUrl);
      pointerAddress = immutableAddress(manifest);
      if (pointerAddress.releaseId !== expected.releaseId) return mismatch('CATALOG_POINTER_RELEASE');
      const release = await openHttpCatalogAuditRelease(manifest, { ...probe, ...(contractId === undefined ? {} : { contractId }),
        ...(routeConcurrency > 1 ? { auditReadSignal: probe.signal } : {}) });
      source = release.catalogSource;
      revision = release.catalogRevision;
      return verified;
    } catch (cause) { return probe.failure(cause); }
  })();
  const routes = await verifyConcurrently(target.routes, routeConcurrency, async ({ url, locale, namespaces }) => {
    const route = { url: url.href, expected: { locale, namespaces } };
    let observed: ObservedBoot | undefined;
    try {
      const payload = await probe.json(url);
      if (!isRecord(payload) || (payload.manifestUrl !== null && typeof payload.manifestUrl !== 'string') ||
          typeof payload.boot !== 'string')
        throw error('CATALOG_BOOT_RESPONSE', 'Expected a manifestUrl and serialized Saylo boot.');
      const address = payload.manifestUrl === null ? null : immutableAddress(httpUrl(payload.manifestUrl));
      const { snapshot, revision: revisionBoot } = decodeRouteBoot(payload.boot);
      observed = { manifestUrl: address?.manifestUrl ?? null, releaseId: address?.releaseId ?? null,
        ...(revisionBoot ? { bootReleaseId: revisionBoot.releaseId, contractId: revisionBoot.contractId } : {}),
        sessionId: snapshot.manifest.sessionId, locale: snapshot.locale, namespaces: snapshot.loadedNamespaces };
      let result;
      if (address?.releaseId !== expected.releaseId ||
          (revisionBoot && revisionBoot.releaseId !== expected.releaseId) ||
          (pointer.outcome === 'verified' && address.manifestUrl !== pointerAddress!.manifestUrl))
        result = bootMismatch();
      else if (contractId && revisionBoot?.contractId !== contractId)
        result = mismatch('CATALOG_CONTRACT');
      else if (snapshot.locale !== locale || !isDeepStrictEqual(snapshot.loadedNamespaces, namespaces))
        result = mismatch('CATALOG_BOOT_SCOPE');
      else if (pointer.outcome !== 'verified')
        result = { outcome: 'unavailable' as const, code: 'CATALOG_BOOT_POINTER' };
      else if (revision && (!revisionBoot || revisionBoot.contractId !== revision.contractId ||
          !isDeepStrictEqual(revisionBoot.namespaces, [...revision.namespaces].sort())))
        result = mismatch('CATALOG_CONTRACT');
      else if (!revision && revisionBoot)
        result = bootMismatch();
      else {
        const scope = revision ? await revision.openScope(namespaces, probe.signal) : source;
        result = await matchBoot(scope!, snapshot, probe.signal) ? verified : mismatch('CATALOG_BOOT_CONTENT');
      }
      return { ...route, observed, ...result };
    } catch (cause) {
      return { ...route, ...(observed ? { observed } : {}), ...probe.failure(cause) };
    }
  });
  const { requests, receivedBytes } = probe.stats;
  return { id, pointerUrl: pointerUrl.href, ...(contractId ? { contractId } : {}),
    outcome: pointer.outcome === 'verified' && routes.every(route => route.outcome === 'verified') ? 'verified' : 'rejected',
    pointer: { ...pointer, ...(pointerAddress ? { observed: pointerAddress } : {}) }, routes, requests, receivedBytes,
    durationMs: performance.now() - started };
}

function deploymentEvidence(receipt: Receipt, input: CatalogDeploymentTargets) {
  const expected = receiptExpected(receipt);
  return { expected, targets: readTargets(input, expected.contractIds) };
}

/** Validate receipt and targets and describe the expected deployment without contacting its endpoints. */
export function describeCatalogDeployment(receipt: Receipt, input: CatalogDeploymentTargets):
  { readonly expected: CatalogDeploymentVerificationReport['expected']; readonly targets: readonly CatalogDeploymentTarget[] } {
  const { expected, targets } = deploymentEvidence(receipt, input);
  return { expected, targets: targets.map(({ id, pointerUrl, contractId, routes }) => ({
    id, pointerUrl: pointerUrl.href, ...(contractId === undefined ? {} : { contractId }),
    routes: routes.map(({ url, locale, namespaces }) => ({ url: url.href, locale, namespaces })),
  })) };
}

/** Compare applied receipt evidence with live, read-only deployment observations. */
export async function verifyCatalogDeployment(receipt: Receipt, input: CatalogDeploymentTargets,
  options: CatalogDeploymentVerificationOptions = {}): Promise<CatalogDeploymentVerificationReport> {
  const { expected, targets } = deploymentEvidence(receipt, input);
  const openProbe = networkFor(options);
  const concurrency = readCatalogVerificationConcurrency(options.concurrency ?? 4);
  const routeConcurrency = readCatalogVerificationConcurrency(options.routeConcurrency ?? defaultRouteConcurrency, 'routeConcurrency');
  const results = await verifyConcurrently(targets, concurrency, target => auditTarget(target, expected, openProbe(), routeConcurrency));
  return { format: 'saylo-catalog-deployment-verification/v1',
    outcome: results.every(target => target.outcome === 'verified') ? 'verified' : 'rejected',
    expected, targets: results };
}
