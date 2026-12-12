export const ROUTE_CATALOG_SCOPES_FORMAT = 'saylo-route-catalog-scopes/v1';

export interface RouteCatalogScopes<T = readonly string[]> {
  readonly shared: readonly string[];
  readonly routes: ReadonlyMap<string, T>;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const ordered = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function namespaces(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array of catalog namespace names.`);
  const names = [...value];
  if (names.some(name => typeof name !== 'string' || !name || name === '.' || name === '..' || /[:/\\\x00-\x1f]/.test(name)))
    throw new TypeError(`${field} must be an array of catalog namespace names.`);
  if (new Set(names).size !== names.length) throw new TypeError(`${field} contains duplicate namespaces.`);
  return names.sort(ordered);
}

export function readRouteCatalogScopes(value: unknown): RouteCatalogScopes | undefined {
  if (value === undefined) return;
  if (!record(value) || !record(value.routes) || Object.keys(value).some(key => key !== 'shared' && key !== 'routes'))
    throw new TypeError('routeCatalogScopes requires a routes object and accepts an optional shared namespace array.');
  const shared = value.shared === undefined ? [] : namespaces(value.shared, 'routeCatalogScopes.shared');
  const routes = Object.entries(value.routes).sort(([a], [b]) => ordered(a, b)).map(([id, declared]) => {
    if (!id.trim()) throw new TypeError('routeCatalogScopes route IDs must be nonempty strings.');
    const local = namespaces(declared, `routeCatalogScopes.routes[${JSON.stringify(id)}]`);
    return [id, [...new Set([...shared, ...local])].sort(ordered)] as const;
  });
  return { shared, routes: new Map(routes) };
}

// A recommendation awaiting review has a map entry but no usable namespace list.
export function resolveRouteScope(scopes: RouteCatalogScopes<readonly string[] | undefined> | undefined, routeId: string) {
  if (!scopes) return { source: 'unconfigured', namespaces: undefined } as const;
  if (!scopes.routes.has(routeId)) return { source: 'shared', namespaces: scopes.shared } as const;
  const names = scopes.routes.get(routeId);
  if (names === undefined) return { source: 'needs-review', namespaces: undefined } as const;
  return { source: 'explicit', namespaces: names } as const;
}

export function readRouteCatalogScopesDocument(value: unknown, baseLocale: string): RouteCatalogScopes {
  if (!record(value) || value.format !== ROUTE_CATALOG_SCOPES_FORMAT)
    throw new TypeError('Expected a saylo-route-catalog-scopes/v1 document.');
  const { format, baseLocale: documentLocale, ...scopes } = value;
  if (documentLocale !== baseLocale)
    throw new RangeError('Route catalog scopes document baseLocale must match the project baseLocale.');
  return readRouteCatalogScopes(scopes)!;
}

export function assertRouteCatalogScopes(scopes: RouteCatalogScopes, available: ReadonlyMap<string, unknown>) {
  const names = new Set(scopes.shared);
  for (const route of scopes.routes.values()) for (const name of route) names.add(name);
  const missing = [...names].filter(name => !available.has(name)).sort(ordered);
  if (missing.length) throw new RangeError(`routeCatalogScopes references namespaces absent from the base catalogs: ${missing.map(name => JSON.stringify(name)).join(', ')}.`);
}

export function renderRouteCatalogScopes(scopes: RouteCatalogScopes | undefined): string {
  if (!scopes) throw new Error('virtual:saylo/route-catalog-scopes requires the routeCatalogScopes or routeCatalogScopesFile plugin option.');
  const encode = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
  return `const shared = Object.freeze(${encode(scopes.shared)});
const routes = new Map(${encode([...scopes.routes])}.map(([id, scope]) => [id, Object.freeze(scope)]));
const directories = new WeakMap();
export function catalogNamespacesForRoute(routeId, availableNamespaces) {
  const declared = routes.get(routeId) ?? shared;
  if (availableNamespaces === undefined || !declared.length) return declared;
  let index = directories.get(availableNamespaces);
  if (!index && Object.isFrozen(availableNamespaces)) {
    index = new Set(availableNamespaces);
    directories.set(availableNamespaces, index);
  }
  const available = declared.filter(namespace => index ? index.has(namespace) : availableNamespaces.includes(namespace));
  return available.length === declared.length ? declared : Object.freeze(available);
}`;
}
