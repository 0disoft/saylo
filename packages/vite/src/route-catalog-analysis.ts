import { KeySourceCache } from './auto-key-cache.js';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { findRelativeModule, moduleId, namespaceId } from './auto-key-modules.js';
import { scanKeyUsage } from './key-usage.js';
import type { KeyUsage, KeyUsageDiagnostic, KeyUsageLocation, KeyUsageOptions } from './key-usage.js';
import { assertRouteCatalogScopes, readRouteCatalogScopes, resolveRouteScope, ROUTE_CATALOG_SCOPES_FORMAT } from './route-catalog-scopes.js';
import type { RouteCatalogScopesDocument, RouteCatalogScopesOptions } from './types.js';

export interface RouteCatalogEntries {
  readonly format: 'saylo-route-catalog-entries/v1';
  /** Runtime route IDs and their explicit source files, relative to the project root. */
  readonly routes: Readonly<Record<string, readonly string[]>>;
  /** Source files shared by every route, such as layouts and hooks. */
  readonly shared?: readonly string[];
  /** Exact bare imports that the caller has verified do not add application catalog usage. */
  readonly external?: readonly string[];
  readonly configuredScopes?: RouteCatalogScopesOptions;
}

export interface RouteCatalogAnalysisOptions extends KeyUsageOptions {
  readonly routeEntries: RouteCatalogEntries;
}

export type RouteCatalogDiagnostic = Omit<KeyUsageDiagnostic, 'code' | 'blocking'> & {
  readonly code: KeyUsageDiagnostic['code'] | 'ENTRY_NOT_SCANNED' | 'DYNAMIC_IMPORT';
  readonly specifier?: string;
};

export interface RouteCatalogRecommendation {
  readonly routeId: string;
  readonly status: 'ready' | 'needs-review';
  readonly files: readonly string[];
  readonly evidence: readonly { namespace: string; usages: readonly KeyUsage[] }[];
  readonly diagnostics: readonly RouteCatalogDiagnostic[];
  /** Effective manual scope, including shared namespaces, when supplied. */
  readonly configuredNamespaces?: readonly string[];
  /** Includes manual choices. Omitted when dependencies or key usage could not be determined. */
  readonly suggestedNamespaces?: readonly string[];
}

export interface RouteCatalogAnalysisReport {
  readonly format: 'saylo-route-catalog-recommendations/v1';
  readonly baseLocale: string;
  readonly blocked: boolean;
  readonly routes: readonly RouteCatalogRecommendation[];
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const virtualCatalogModules = new Set(['virtual:saylo/messages','virtual:saylo', 'virtual:saylo/lazy', 'virtual:saylo/server',
  'virtual:saylo/route-catalog-scopes', 'virtual:saylo/catalog-release-contract']);
const passiveAsset = /\.(?:css|json|svg|png|jpe?g|gif|webp|avif|ico|woff2?|webmanifest)$/i;

function strings(value: unknown, field: string, minimum = 0): string[] {
  if (!Array.isArray(value) || value.length < minimum || value.some(item => typeof item !== 'string' || !item.trim()))
    throw new TypeError(`${field} requires ${minimum ? 'at least one' : 'an array of'} nonempty path or import strings.`);
  return [...new Set<string>(value)];
}

export function readRouteCatalogEntries(value: unknown): RouteCatalogEntries {
  if (!record(value) || value.format !== 'saylo-route-catalog-entries/v1' || !record(value.routes) ||
    !Object.keys(value.routes).length || Object.keys(value).some(key => !['format', 'routes', 'shared', 'external', 'configuredScopes'].includes(key)))
    throw new TypeError('Expected saylo-route-catalog-entries/v1 with one or more route IDs and source file lists.');
  const routes = Object.fromEntries(Object.entries(value.routes).map(([id, files]) => {
    if (!id.trim()) throw new TypeError('Route IDs must be nonempty strings.');
    return [id, strings(files, `Routes[${JSON.stringify(id)}]`, 1)];
  }));
  const shared = value.shared === undefined ? undefined : strings(value.shared, 'Shared route entries');
  const external = value.external === undefined ? undefined : strings(value.external, 'External imports');
  if (external?.some(specifier => /^[./\\]|\s/.test(specifier) || path.isAbsolute(specifier)))
    throw new TypeError('External imports must be exact bare specifiers.');
  readRouteCatalogScopes(value.configuredScopes);
  return { format: value.format, routes, ...(shared ? { shared } : {}), ...(external ? { external } : {}),
    ...(value.configuredScopes === undefined ? {} : { configuredScopes: value.configuredScopes as RouteCatalogScopesOptions }) };
}

function projectEntry(root: string, file: string): string {
  const resolved = path.resolve(root, file);
  const relative = path.relative(root, resolved);
  if (path.isAbsolute(file) || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
    throw new RangeError('Route entry files must be relative to and inside the project root.');
  return resolved;
}

function visitEntries(root: string, entries: readonly string[], files: ReadonlyMap<string, string>,
  edges: ReadonlyMap<string, readonly string[]>, seen: Set<string>, issues: RouteCatalogDiagnostic[]) {
  const queue: string[] = [];
  for (const entry of entries) {
    const file = projectEntry(root, entry);
    const id = moduleId(file);
    if (files.has(id)) queue.push(id);
    else issues.push({ code: 'ENTRY_NOT_SCANNED', location: { file: path.relative(root, file).split(path.sep).join('/') },
      message: 'The route entry is outside the analyzed source set.' });
  }
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dependency of edges.get(id) ?? []) if (!seen.has(dependency)) queue.push(dependency);
  }
}

export function createRouteCatalogScopesDocument(report: RouteCatalogAnalysisReport,
  configuredScopes: RouteCatalogScopesOptions | undefined): RouteCatalogScopesDocument {
  const configured = readRouteCatalogScopes(configuredScopes);
  const shared = configured?.shared ?? [];
  const sharedNames = new Set(shared);
  const routes = new Map(configured?.routes);
  for (const route of report.routes) {
    if (route.status === 'ready' && route.suggestedNamespaces) routes.set(route.routeId, route.suggestedNamespaces);
  }
  return { format: ROUTE_CATALOG_SCOPES_FORMAT, baseLocale: report.baseLocale, shared,
    routes: Object.fromEntries([...routes].sort(([a], [b]) => compare(a, b))
      .map(([id, names]) => [id, names.filter(name => !sharedNames.has(name))])) };
}

/** Analyze route scopes without executing source or changing the runtime route configuration. */
export async function inspectRouteCatalogScopes(options: RouteCatalogAnalysisOptions): Promise<RouteCatalogAnalysisReport> {
  const entries = readRouteCatalogEntries(options.routeEntries);
  return analyzeEntries(options, entries, readRouteCatalogScopes(entries.configuredScopes));
}

export async function explainRouteCatalogScope(options: KeyUsageOptions, entries: RouteCatalogEntries, routeId: string) {
  if (!Object.hasOwn(entries.routes, routeId))
    throw new RangeError(`Unknown route ID ${JSON.stringify(routeId)} in --route-entries.`);
  const configured = readRouteCatalogScopes(entries.configuredScopes);
  const selected = { ...entries, routes: { [routeId]: entries.routes[routeId]! } };
  const report = await analyzeEntries(options, selected, configured);
  const route = report.routes[0]!;
  const { source: scopeSource } = resolveRouteScope(configured, routeId);
  const declared = scopeSource === 'explicit' ? entries.configuredScopes!.routes[routeId]! : [];
  return {
    format: 'saylo-route-catalog-explanation/v1', baseLocale: report.baseLocale, ...route,
    scopeSource, sharedNamespaces: configured?.shared ?? [], declaredNamespaces: [...declared].sort(),
    observedNamespaces: route.evidence.map(item => item.namespace),
  };
}

/** Only module-mode facts are retained. Always resolve imports and scopes again. */
export function createRouteAnalysisSession() {
  const cache = new KeySourceCache();
  let busy = false;
  return {
    async inspect(options: RouteCatalogAnalysisOptions) {
      if (busy) throw new Error('Route analysis session is busy.');
      busy = true;
      const start = performance.now();
      const { hits, parsed } = cache;
      try {
        const entries = readRouteCatalogEntries(options.routeEntries);
        const report = await analyzeEntries(options, entries, readRouteCatalogScopes(entries.configuredScopes), cache);
        return { report, metrics: { hits: cache.hits - hits, parsed: cache.parsed - parsed,
          durationMs: performance.now() - start } };
      } finally { busy = false; }
    },
  };
}

async function analyzeEntries(options: KeyUsageOptions, entries: RouteCatalogEntries,
  configured: ReturnType<typeof readRouteCatalogScopes>, moduleCache?: KeySourceCache): Promise<RouteCatalogAnalysisReport> {
  const { root, report, input, dependencies } = await scanKeyUsage(options, { collectModules: true, ...(moduleCache ? { moduleCache } : {}) });
  if (!dependencies) throw new Error('Route module facts were not collected.');
  const files = new Map(report.files.map(file => [moduleId(path.resolve(root, file)), file]));
  const external = new Set(entries.external);
  const edges = new Map<string, string[]>();
  const issues = new Map<string, Map<string, RouteCatalogDiagnostic>>();
  const global: RouteCatalogDiagnostic[] = [];
  const addIssue = (issue: RouteCatalogDiagnostic) => {
    if (!issue.location) { global.push(issue); return; }
    const id = moduleId(path.resolve(root, issue.location.file));
    let found = issues.get(id);
    if (!found) { found = new Map(); issues.set(id, found); }
    const key = JSON.stringify([issue.code, issue.location.line, issue.location.column, issue.key]);
    const previous = found.get(key);
    found.set(key, previous && issue.specifier !== undefined ? { ...previous, specifier: issue.specifier } : issue);
  };
  for (const { blocking, ...issue } of report.diagnostics) addIssue(issue);
  for (const { file, imports } of dependencies.modules) {
    const linked: string[] = [];
    edges.set(moduleId(file), linked);
    for (const { specifier, location } of imports) {
      if (specifier === undefined) {
        addIssue({ code: 'DYNAMIC_IMPORT', location, message: 'A module loader cannot be resolved to one literal source.' });
        continue;
      }
      const resolved = dependencies.resolved.get(namespaceId(file, specifier));
      const relative = resolved ? undefined : findRelativeModule(file, specifier, files);
      if (resolved) linked.push(resolved);
      else if (relative !== undefined) linked.push(moduleId(path.resolve(root, relative)));
      else if (!(external.has(specifier) || isBuiltin(specifier) || virtualCatalogModules.has(specifier) ||
        /^@0disoft\/saylo-(?:core|vite|react|svelte|vue)(?:\/[a-z0-9-]+)*$/.test(specifier) ||
        specifier.startsWith('.') && passiveAsset.test(specifier)))
        addIssue({ code: 'UNRESOLVED_IMPORT', location, specifier, message: 'The import does not resolve to an analyzed source or a known external dependency.' });
    }
  }

  if (configured) assertRouteCatalogScopes(configured, new Map(input.files.flatMap(({ catalog }) =>
    catalog.locale === report.baseLocale ? [[catalog.namespace, true] as const] : [])));
  const shared = new Set<string>();
  const sharedIssues = [...global];
  visitEntries(root, entries.shared ?? [], files, edges, shared, sharedIssues);
  const byFile = new Map<string, KeyUsage[]>();
  for (const usage of report.usages) {
    const id = moduleId(path.resolve(root, usage.file));
    const uses = byFile.get(id) ?? [];
    uses.push(usage); byFile.set(id, uses);
  }
  const compareLocation = (a: KeyUsageLocation | undefined, b: KeyUsageLocation | undefined) =>
    compare(a?.file ?? '', b?.file ?? '') || (a?.line ?? 0) - (b?.line ?? 0) || (a?.column ?? 0) - (b?.column ?? 0);
  const routes: RouteCatalogRecommendation[] = Object.entries(entries.routes).sort(([a], [b]) => compare(a, b)).map(([routeId, seeds]) => {
    const seen = new Set(shared);
    const diagnostics = [...sharedIssues];
    visitEntries(root, seeds, files, edges, seen, diagnostics);
    const namespaces = new Map<string, KeyUsage[]>();
    for (const id of seen) {
      diagnostics.push(...(issues.get(id)?.values() ?? []));
      for (const usage of byFile.get(id) ?? []) {
        const namespace = usage.key.slice(0, usage.key.indexOf(':'));
        const uses = namespaces.get(namespace) ?? [];
        uses.push(usage); namespaces.set(namespace, uses);
      }
    }
    const evidence = [...namespaces].sort(([a], [b]) => compare(a, b)).map(([namespace, uses]) => ({ namespace,
      usages: uses.sort((a, b) => compareLocation(a, b) || compare(a.key, b.key) || compare(a.kind, b.kind)) }));
    diagnostics.sort((a, b) => compareLocation(a.location, b.location) || compare(a.code, b.code) || compare(a.message, b.message));
    const configuredNamespaces = resolveRouteScope(configured, routeId).namespaces;
    return { routeId, status: diagnostics.length ? 'needs-review' : 'ready',
      files: [...seen].map(id => files.get(id)!).sort(), evidence, diagnostics,
      ...(configuredNamespaces === undefined ? {} : { configuredNamespaces }),
      ...(diagnostics.length ? {} : { suggestedNamespaces: [...new Set([...namespaces.keys(), ...(configuredNamespaces ?? [])])].sort() }),
    };
  });
  return { format: 'saylo-route-catalog-recommendations/v1', baseLocale: report.baseLocale,
    blocked: routes.some(route => route.status === 'needs-review'), routes };
}

export function compareRouteScopes(report: RouteCatalogAnalysisReport, entries: RouteCatalogEntries) {
  const configured = readRouteCatalogScopes(entries.configuredScopes);
  if (!configured) throw new TypeError('Scope checks require configuredScopes in the route entries.');
  const routes = report.routes.map(route => {
    const observed = new Set(route.evidence.map(e => e.namespace));
    const declared = new Set(resolveRouteScope(configured, route.routeId).namespaces);
    return { routeId: route.routeId, missing: [...observed].filter(name => !declared.has(name)),
      extra: [...declared].filter(name => !observed.has(name)), unresolved: route.diagnostics };
  });
  const stale = [...configured.routes.keys()].filter(id => !Object.hasOwn(entries.routes, id));
  return { format: 'saylo-route-scope-check/v1', routes, stale, blocked: report.blocked,
    hasMissing: routes.some(route => route.missing.length > 0) };
}
