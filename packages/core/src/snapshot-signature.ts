import { isDeepFrozen } from './diagnostics.js';
import type { CatalogManifest } from './loading-types.js';
import type { ParsedCatalog } from './types.js';
import type { PseudoLocaleMode } from './pseudo-locale.js';

const signatures = new WeakMap<ParsedCatalog, string>();

/** Shared eager/lazy fragment cache; caller-owned mutable catalogs are always rescanned. */
export function catalogSignature(catalog: ParsedCatalog): string {
  const cacheable = isDeepFrozen(catalog);
  const cached = cacheable ? signatures.get(catalog) : undefined;
  if (cached !== undefined) return cached;
  const signature = JSON.stringify([catalog.locale, catalog.namespace,
    Object.keys(catalog.messages).sort().map(id => [id, catalog.messages[id]!.source,
      ...(catalog.messages[id]!.richTextTags === undefined ? [] : [catalog.messages[id]!.richTextTags])])]);
  if (cacheable) signatures.set(catalog, signature);
  return signature;
}

export interface LoadedSignature {
  readonly scope: string;
  readonly catalogs: readonly string[];
}

/** Keep exact catalog fragments separate to avoid copying the active scope on each refresh. */
export function createLoadedSignature(manifest: CatalogManifest, locale: string,
  namespaces: readonly string[], catalogs: readonly ParsedCatalog[], pseudoLocale?: PseudoLocaleMode): LoadedSignature {
  const scope = JSON.stringify([locale, manifest.availableLocales, manifest.availableNamespaces, namespaces,
    ...(pseudoLocale ? [pseudoLocale] : [])]);
  return { scope, catalogs: catalogs.map(catalogSignature) };
}

export function sameLoadedSignature(left: LoadedSignature, right: LoadedSignature): boolean {
  return left.scope === right.scope && left.catalogs.length === right.catalogs.length &&
    left.catalogs.every((catalog, index) => catalog === right.catalogs[index]);
}
