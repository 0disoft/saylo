import { serializeBootSnapshot } from './boot.js';
import { resolveRequestLocale } from './locale.js';
import { CatalogLoadError } from './loading-errors.js';
import { readManifest } from './loading-registry.js';
import { aborted } from './loading-runtime.js';
import { createRevisionI18n, serializeRevisionBootSnapshot } from './revision.js';
import { createServerI18n } from './server.js';
import type { RequestLocaleOptions } from './locale.js';
import type { I18n } from './loading-types.js';
import type { CatalogRevision } from './revision.js';
import type { ServerI18nOptions } from './server.js';
import type { Schema } from './types.js';

export type RequestI18nOptions<S extends Schema = Schema> = Omit<ServerI18nOptions, 'locale' | 'initialNamespaces'> & {
  readonly locale?: string | RequestLocaleOptions;
  readonly routeId?: string | null;
  readonly catalogNamespacesForRoute: (routeId: string | null | undefined, available: readonly string[]) => readonly string[];
} & (
  | { readonly revision?: never; readonly createServer?: (options: ServerI18nOptions) => Promise<I18n<S>> }
  | { readonly revision: CatalogRevision; readonly createServer?: never }
);

export interface RequestBoot {
  readonly locale: string;
  readonly format: 'snapshot' | 'revision';
  readonly boot: string;
}

export interface PreparedRequestI18n<S extends Schema = Schema> extends RequestBoot {
  readonly instance: I18n<S>;
  readonly dispose: () => void;
}

/** Prepare one request's route scope and HTML-safe boot. The caller owns the instance until disposal. */
export async function prepareRequestI18n<S extends Schema = Schema>(
  options: RequestI18nOptions<S>,
): Promise<PreparedRequestI18n<S>> {
  const { catalogSource, locale: selection, routeId, catalogNamespacesForRoute, revision, createServer, ...shared } = options;
  const { signal } = shared;
  if (signal?.aborted) throw aborted(signal);
  const manifest = readManifest(catalogSource.readManifest());
  if (revision && manifest.sessionId !== revision.releaseId + ':' + revision.contractId)
    throw new CatalogLoadError('CATALOG_REVISION_SCOPE', 'Request source and revision must refer to the same release and contract.');
  const locale = typeof selection === 'string' ? selection : resolveRequestLocale(manifest, selection);
  const initialNamespaces = catalogNamespacesForRoute(routeId, revision?.namespaces ?? manifest.availableNamespaces);
  const scope = { ...shared, locale, initialNamespaces };
  const pinned = revision ? await createRevisionI18n<S>({ ...scope, revision }) : undefined;
  const instance = pinned ?? await (createServer ?? createServerI18n<S>)({ ...scope, catalogSource });
  const dispose = () => instance.dispose();
  try {
    if (signal?.aborted) throw aborted(signal);
    if (pinned) {
      const boot = pinned.getRevisionBootSnapshot();
      return Object.freeze({ locale: boot.snapshot.locale, format: 'revision', boot: serializeRevisionBootSnapshot(boot), instance, dispose });
    }
    const boot = instance.getBootSnapshot();
    return Object.freeze({ locale: boot.locale, format: 'snapshot', boot: serializeBootSnapshot(boot), instance, dispose });
  } catch (error) {
    try { dispose(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Request boot and disposal failed.'); }
    throw error;
  }
}

/** Return only boot data and dispose the temporary preparation instance before returning. */
export async function prepareRequestBoot<S extends Schema = Schema>(options: RequestI18nOptions<S>): Promise<RequestBoot> {
  const { locale, format, boot, dispose } = await prepareRequestI18n(options);
  dispose();
  return Object.freeze({ locale, format, boot });
}
