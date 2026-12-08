import type { CatalogManifest, ParsedCatalog } from '@0disoft/saylo-core';
import type { CatalogRegistry } from './catalog-registry.js';
import { catalogId, catalogMetadata } from './catalog-outcome.js';
import { applyCatalogPatch } from './catalog-patch.js';
import { decodeCatalogResult, encodeCatalogResult } from './catalog-wire.js';
import { freezeCatalogs } from './freeze.js';
import type { EagerCatalogDelta } from './types.js';

export function createEagerDelta(registry: CatalogRegistry, previous: CatalogManifest): EagerCatalogDelta {
  const manifest = registry.manifest();
  const { baseLocale, sessionId, registryRevision: revision } = manifest;
  const baseRevision = previous.registryRevision;
  const before = catalogMetadata(previous);
  const outcomes = manifest.catalogs.flatMap(meta => {
    const prior = before.get(catalogId(meta.key));
    if (prior?.catalogVersion === meta.catalogVersion) return [];
    const result = registry.loadDelta(meta.key.locale, meta.key.namespace, prior?.status === 'present'
      ? { sessionId, catalogVersion: prior.catalogVersion } : undefined);
    // A whole-registry snapshot has no per-catalog stamps. The contiguous eager
    // revision proves the baseline for every pair, including unchanged catalogs.
    return [encodeCatalogResult(result.status === 'patch'
      ? { ...result, catalogVersion: revision, base: { sessionId, catalogVersion: baseRevision } }
      : { ...result, catalogVersion: revision })];
  });
  return { kind: 'delta', baseRevision, revision, baseLocale, sessionId, outcomes };
}

export function applyEagerDelta(catalogs: readonly ParsedCatalog[], event: EagerCatalogDelta): readonly ParsedCatalog[] {
  if (!Array.isArray(event.outcomes)) throw new Error('Invalid eager delta outcomes.');
  const next = new Map(catalogs.map(catalog => [catalogId(catalog), catalog]));
  const changed = new Set<string>();
  for (const wire of event.outcomes) {
    const result = decodeCatalogResult(wire);
    if (!result || result.status === 'failed' || result.sessionId !== event.sessionId || result.catalogVersion !== event.revision ||
        typeof result.key?.locale !== 'string' || !result.key.locale || typeof result.key.namespace !== 'string' || !result.key.namespace)
      throw new Error('Invalid eager delta outcome.');
    const key = catalogId(result.key);
    if (changed.has(key)) throw new Error('Duplicate eager delta outcome.');
    changed.add(key);
    if (result.status === 'missing') {
      if (!next.delete(key)) throw new Error('Eager delta removes an unknown catalog.');
    } else if (result.status === 'patch') {
      const catalog = next.get(key);
      const baseline = catalog && { status: 'present' as const, key: result.key, sessionId: event.sessionId,
        catalogVersion: event.baseRevision, namespaceSchemaFingerprint: result.namespaceSchemaFingerprint, catalog };
      next.set(key, applyCatalogPatch(baseline, result).catalog);
    } else if (result.status === 'present' && result.catalog.locale === result.key.locale && result.catalog.namespace === result.key.namespace) {
      next.set(key, result.catalog);
    } else throw new Error('Invalid eager delta catalog.');
  }
  return freezeCatalogs([...next.values()]);
}
