import { CatalogLoadError } from '@0disoft/saylo-core/runtime';

export function resolveHttpCatalogPointerManifest(document: unknown, pointer: URL): URL {
  const manifestUrl = (document as { readonly manifest?: unknown } | null)?.manifest;
  if (typeof manifestUrl !== 'string')
    throw new CatalogLoadError('CATALOG_POINTER_FORMAT', 'Catalog release pointer needs a manifest URL.');
  const manifest = new URL(manifestUrl, pointer);
  if (manifest.origin !== pointer.origin)
    throw new CatalogLoadError('CATALOG_POINTER_ORIGIN', 'Catalog release manifest must share the pointer origin.');
  return manifest;
}
