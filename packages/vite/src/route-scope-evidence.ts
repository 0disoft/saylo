import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CatalogReleaseContract } from './catalog-release.js';
import { readRouteCatalogScopes, type RouteCatalogScopes } from './route-catalog-scopes.js';

type Consumer = 'client' | 'server';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createRouteScopeEvidence(contract: CatalogReleaseContract, scopes: RouteCatalogScopes, consumer: Consumer) {
  const scope = { baseLocale: contract.baseLocale, shared: scopes.shared, routes: Object.fromEntries(scopes.routes) };
  return { format: 'saylo-route-scope-evidence/v1', consumer, contractSha256: digest(contract),
    scopeSha256: digest(scope), ...scope };
}

export function verifyRouteScopeEvidence(value: unknown, contract: CatalogReleaseContract, scopes: RouteCatalogScopes,
  consumer: Consumer, app: string) {
  const expected = createRouteScopeEvidence(contract, scopes, consumer);
  const input = value as Record<string, unknown> | null;
  const label = `App ${app} ${consumer} route scope evidence`;
  if (input?.format !== expected.format || input.consumer !== consumer)
    throw new TypeError(`${label} requires ${expected.format} for that consumer.`);
  if (input.contractSha256 !== expected.contractSha256 || input.baseLocale !== expected.baseLocale)
    throw new Error(`${label} differs from the build contract.`);
  // The expected document already contains normalized scopes and both recomputed digests.
  if (isDeepStrictEqual(input, expected)) return;
  const built = readRouteCatalogScopes({ shared: input.shared, routes: input.routes })!;
  const changes: string[] = [];
  function compare(id: string, wanted: readonly string[] = [], actual: readonly string[] = []) {
    if (wanted.length === actual.length && wanted.every((name, index) => name === actual[index])) return;
    const actualNames = new Set(actual);
    const wantedNames = new Set(wanted);
    const missing = wanted.filter(name => !actualNames.has(name));
    const added = actual.filter(name => !wantedNames.has(name));
    if (missing.length || added.length)
      changes.push(`${id} missing ${JSON.stringify(missing)}, added ${JSON.stringify(added)}`);
  }
  compare('shared', scopes.shared, built.shared);
  for (const id of new Set([...scopes.routes.keys(), ...built.routes.keys()])) {
    if (!built.routes.has(id)) changes.push(`missing route ${id}`);
    if (!scopes.routes.has(id)) changes.push(`added route ${id}`);
    compare(id, scopes.routes.get(id), built.routes.get(id));
  }
  if (changes.length) throw new Error(`${label} differs from the map: ${changes.join('; ')}.`);
  throw new Error(`${label} has an invalid digest or noncanonical fields.`);
}
