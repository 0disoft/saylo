import { CatalogLoadError } from '@0disoft/saylo-core/runtime';
import { createActivationReadBudget } from './http-catalog-read-budget.js';

export function pointerBodyLimit(value = 64 * 1024): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError('maxPointerBytes must be a positive safe integer.');
  return value;
}

/** Bound decoded bytes even when the origin omits the length or compresses the response. */
export async function readHttpCatalogPointer(response: Response, limit: number, signal: AbortSignal): Promise<unknown> {
  let bytes: ArrayBuffer;
  try { bytes = await createActivationReadBudget({ maxArtifactBytes: limit, maxTotalBytes: undefined }).read(response, signal); }
  catch (error) {
    if (error instanceof CatalogLoadError && error.code === 'CATALOG_ARTIFACT_LIMIT')
      throw new CatalogLoadError('CATALOG_POINTER_LIMIT', 'Catalog pointer exceeded maxPointerBytes.');
    throw error;
  }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new CatalogLoadError('CATALOG_POINTER_FORMAT', 'Catalog release pointer needs a valid JSON document.'); }
}

export function resolveHttpCatalogPointerManifest(document: unknown, pointer: URL): URL {
  const manifestUrl = (document as { readonly manifest?: unknown } | null)?.manifest;
  if (typeof manifestUrl !== 'string')
    throw new CatalogLoadError('CATALOG_POINTER_FORMAT', 'Catalog release pointer needs a manifest URL.');
  const manifest = new URL(manifestUrl, pointer);
  if (manifest.origin !== pointer.origin)
    throw new CatalogLoadError('CATALOG_POINTER_ORIGIN', 'Catalog release manifest must share the pointer origin.');
  return manifest;
}
