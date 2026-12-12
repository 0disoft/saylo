import { readIncludedKeys } from './build-keys.js';
import { getCatalogRevisionContractId } from './catalog-contract-id.js';
import { SHA256 } from './catalog-release-layout.js';
import { CONTRACT_FORMAT, readCatalogReleaseFormat } from './catalog-release.js';
import type { CatalogReleaseContract, CatalogReleaseFormat } from './catalog-release.js';
import type { RouteCatalogAnalysisReport } from './route-catalog-analysis.js';
import { assertRouteCatalogScopes, readRouteCatalogScopes, readRouteCatalogScopesDocument, resolveRouteScope } from './route-catalog-scopes.js';
import type { RouteCatalogScopesDocument, RouteCatalogScopesOptions } from './types.js';

const format = 'saylo-catalog-deployment-targets/v1';

export interface CatalogDeploymentTargets {
  readonly format: typeof format;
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

export interface CatalogDeploymentRouteMapping {
  readonly routeId: string;
  /** An explicit origin-relative request path and optional query. */
  readonly path: string;
  /** Defaults to the build contract's initial locale. */
  readonly locale?: string;
}

export type CatalogDeploymentApp = {
  readonly id: string;
  readonly contract: CatalogReleaseContract;
  readonly releaseFormat: CatalogReleaseFormat;
  readonly origin: string;
  readonly pointerUrl: string;
  readonly routes: readonly CatalogDeploymentRouteMapping[];
} & (
  | { readonly routeCatalogScopes: RouteCatalogScopesOptions; readonly routeRecommendations?: never; readonly routeCatalogScopesDocument?: never }
  | { readonly routeRecommendations: RouteCatalogAnalysisReport; readonly routeCatalogScopes?: never; readonly routeCatalogScopesDocument?: never }
  | { readonly routeCatalogScopesDocument: RouteCatalogScopesDocument; readonly routeCatalogScopes?: never; readonly routeRecommendations?: never }
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const namespace = (name: unknown) => text(name) && name !== '.' && name !== '..' && !/[:/\\\x00-\x1f]/.test(name);
const canonical = (locale: unknown) => text(locale) && Intl.getCanonicalLocales(locale)[0] === locale;
const unique = (values: readonly unknown[]) => new Set(values).size === values.length;

export function readDeploymentHttpUrl(value: unknown): URL {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new TypeError('Expected an absolute HTTP(S) URL without credentials or a fragment.');
  return url;
}

export function readDeploymentTargets(input: CatalogDeploymentTargets, contractIds?: readonly string[]) {
  if (!isRecord(input) || !hasOnly(input, ['format', 'targets']) || input.format !== format ||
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
          Intl.getCanonicalLocales(route.locale)[0] !== route.locale || !Array.isArray(route.namespaces))
        throw new TypeError('Each route needs a URL, a canonical locale and a namespace array.');
      const { namespaces } = route;
      if (contractId !== undefined && !namespaces.length)
        throw new TypeError('Each revision route needs at least one namespace.');
      if (!Array.from(namespaces).every(namespace) || !unique(namespaces))
        throw new TypeError('Route namespaces must be valid and distinct.');
      const url = readDeploymentHttpUrl(route.url);
      if (urls.has(url.href)) throw new TypeError('Target route URLs must be distinct.');
      urls.add(url.href);
      return { url, locale: route.locale, namespaces: [...namespaces].sort() as string[] };
    });
    return { id: target.id, pointerUrl: readDeploymentHttpUrl(target.pointerUrl), contractId, routes };
  });
}

export function deploymentTargetsDocument(targets: ReturnType<typeof readDeploymentTargets>): CatalogDeploymentTargets {
  return { format, targets: targets.map(({ id, pointerUrl, contractId, routes }) => ({
    id, pointerUrl: pointerUrl.href, ...(contractId === undefined ? {} : { contractId }),
    routes: routes.map(({ url, locale, namespaces }) => ({ url: url.href, locale, namespaces })),
  })) };
}

function validateContract(contract: CatalogReleaseContract) {
  if (!isRecord(contract) || contract.format !== CONTRACT_FORMAT ||
      typeof contract.requireCompleteTranslations !== 'boolean' || typeof contract.requireReviewedTranslations !== 'boolean' ||
      !Array.isArray(contract.locales) || !Array.from(contract.locales).every(canonical) || !unique(contract.locales) ||
      !contract.locales.includes(contract.baseLocale) || !contract.locales.includes(contract.initialLocale) ||
      !Array.isArray(contract.schemas) || !contract.schemas.length ||
      !Array.from(contract.schemas).every(schema => isRecord(schema) && namespace(schema.namespace) && text(schema.fingerprint)) ||
      !unique(contract.schemas.map(schema => schema.namespace)) ||
      (contract.checkLocales !== undefined && (!Array.isArray(contract.checkLocales) || !Array.from(contract.checkLocales).every(canonical))) ||
      (contract.selectedKeys !== null && !Array.isArray(contract.selectedKeys)))
    throw new TypeError('Expected a build-emitted app catalog contract with valid locales, namespace schemas and key selection.');
  if (contract.selectedKeys !== null) readIncludedKeys(contract.selectedKeys);
  const project = contract.messageProject;
  if (project !== undefined && (!isRecord(project) || !text(project.projectId) || !SHA256.test(project.projectId) ||
      !Array.isArray(project.keys) || !Array.from(project.keys).every(pair => Array.isArray(pair) && pair.length === 2 &&
        text(pair[0]) && /^[^:]+:[^:]+$/.test(pair[0]) && text(pair[1]) && SHA256.test(pair[1]))))
    throw new TypeError('Invalid persistent message IDs in the app catalog contract.');
}

export function readReviewedDeploymentScopes(app: CatalogDeploymentApp, purpose: 'targets' | 'evidence') {
  const sources = [app.routeCatalogScopes, app.routeRecommendations, app.routeCatalogScopesDocument];
  if (sources.filter(source => source !== undefined).length !== 1)
    throw new TypeError('Supply exactly one of routeCatalogScopes, routeRecommendations and routeCatalogScopesDocument.');
  const { contract, routeCatalogScopesDocument: document } = app;
  const scopes = document === undefined
    ? readRouteCatalogScopes(app.routeCatalogScopes)
    : readRouteCatalogScopesDocument(document, contract.baseLocale);
  // Inline targets historically check only mapped routes. Documents and evidence cover the entire app.
  if (scopes && (document !== undefined || purpose === 'evidence'))
    assertRouteCatalogScopes(scopes, new Map(contract.schemas.map(schema => [schema.namespace, schema])));
  return scopes;
}

function readRecommendedScopes(app: CatalogDeploymentApp) {
  const report = app.routeRecommendations;
  if (!isRecord(report) || report.format !== 'saylo-route-catalog-recommendations/v1' ||
      report.baseLocale !== app.contract.baseLocale || !Array.isArray(report.routes))
    throw new TypeError('Expected a route recommendation report with the app contract\'s base locale.');
  const scopes = new Map<string, readonly string[] | undefined>();
  for (const route of report.routes) {
    if (!isRecord(route) || !text(route.routeId) || scopes.has(route.routeId) ||
        (route.status !== 'ready' && route.status !== 'needs-review'))
      throw new TypeError('Invalid or duplicate route recommendation.');
    if (route.status === 'needs-review') { scopes.set(route.routeId, undefined); continue; }
    const { suggestedNamespaces, diagnostics } = route;
    if (!Array.isArray(suggestedNamespaces) || !Array.isArray(diagnostics) || diagnostics.length)
      throw new TypeError('Invalid ready route recommendation.');
    scopes.set(route.routeId, suggestedNamespaces);
  }
  return { shared: [], routes: scopes };
}

/** Compose the existing verifier's input without contacting either origin. */
export function createCatalogDeploymentTargets(apps: readonly CatalogDeploymentApp[]): CatalogDeploymentTargets {
  if (!Array.isArray(apps) || !apps.length) throw new TypeError('At least one app is required to create deployment targets.');
  const targets = Array.from(apps, (app: CatalogDeploymentApp) => {
    if (!isRecord(app) || !hasOnly(app, ['id', 'contract', 'releaseFormat', 'origin', 'pointerUrl', 'routes',
      'routeCatalogScopes', 'routeRecommendations', 'routeCatalogScopesDocument']) || !text(app.id) || !Array.isArray(app.routes) || !app.routes.length ||
      app.releaseFormat === undefined)
      throw new TypeError('Each app needs an id, contract, explicit releaseFormat, origins and mapped routes.');
    const { id, contract, pointerUrl } = app;
    const releaseFormat = readCatalogReleaseFormat(app.releaseFormat);
    validateContract(contract);
    if (contract.messageProject && releaseFormat !== 'v3') throw new TypeError('A managed catalog contract requires v3 releases.');
    const origin = readDeploymentHttpUrl(app.origin);
    if (origin.pathname !== '/' || origin.search) throw new TypeError('App origin must contain only scheme, host and optional port.');
    const scopes = readReviewedDeploymentScopes(app, 'targets') ?? readRecommendedScopes(app);
    const available = new Set(contract.schemas.map(schema => schema.namespace));
    const routes = Array.from(app.routes, (route: CatalogDeploymentRouteMapping) => {
      if (!isRecord(route) || !hasOnly(route, ['routeId', 'path', 'locale']) || !text(route.routeId) || !text(route.path) ||
          !route.path.startsWith('/') || route.path.startsWith('//') || /[\\#\x00-\x20]/.test(route.path))
        throw new TypeError('Each route mapping requires a routeId and origin-relative path without a fragment.');
      const { routeId } = route;
      const url = new URL(route.path, origin);
      if (url.origin !== origin.origin) throw new TypeError('Route URL must stay on the app origin.');
      const locale = route.locale === undefined ? contract.initialLocale : route.locale;
      if (!contract.locales.includes(locale)) throw new RangeError(`Route ${routeId} has a locale absent from the app contract.`);
      const { source, namespaces } = resolveRouteScope(scopes, routeId);
      if (source === 'shared' || source === 'unconfigured') throw new RangeError(`Route ${routeId} has no explicit catalog scope.`);
      if (!namespaces) throw new RangeError(`Route ${routeId} needs review before it can be used as a deployment target.`);
      if (!Array.from(namespaces).every(name => available.has(name)))
        throw new RangeError(`Route ${routeId} references namespaces absent from the app contract.`);
      return { url: url.href, locale, namespaces };
    });
    return { id, pointerUrl, routes, ...(releaseFormat === 'v3' ? { contractId: getCatalogRevisionContractId(contract) } : {}) };
  });
  return deploymentTargetsDocument(readDeploymentTargets({ format, targets }));
}
