import { CatalogLoadQueue, type BackgroundCatalogLoad } from './loading-queue.js';
import { createBootSnapshot, decodeBootPayload, serializeBootSnapshot } from './boot.js';
import type { BootSnapshot } from './boot.js';
import { createI18n } from './i18n.js';
import { CatalogLoadError, I18nDisposedError } from './loading-errors.js';
import { keyId, manifestMembership, readManifest } from './loading-registry.js';
import { createServerI18n } from './server.js';
import type { ServerI18nOptions } from './server.js';
import type { CatalogManifest, CatalogMetadata, CatalogSource, I18nRequestOptions, PrefetchingI18n } from './loading-types.js';
import type { Schema, StoreSnapshot } from './types.js';

const bootFormat = 'saylo-revision-boot/v1';
const digest = /^[0-9a-f]{64}$/;

export interface CatalogRevision {
  readonly releaseId: string;
  readonly contractId: string;
  readonly namespaces: readonly string[];
  /** The result contains exactly the requested namespaces and is fixed to this release and contract. */
  openScope(namespaces: readonly string[], signal?: AbortSignal): Promise<CatalogSource>;
}

export interface RevisionBootSnapshot {
  readonly format: typeof bootFormat;
  readonly releaseId: string;
  readonly contractId: string;
  readonly snapshot: BootSnapshot;
  /** Only the namespace names are global; catalog metadata is scoped. */
  readonly namespaces: readonly string[];
}

export interface RevisionI18n<S extends Schema = Schema> extends PrefetchingI18n<S> {
  getRevisionBootSnapshot(): RevisionBootSnapshot;
}

type ScopeOptions = { readonly scopeConcurrency?: number };
type Options = ScopeOptions & Omit<ServerI18nOptions, 'catalogSource' | 'locale' | 'initialNamespaces'> & {
  readonly revision: CatalogRevision;
} & (
  | { readonly locale: string; readonly initialNamespaces: readonly string[]; readonly boot?: never }
  | { readonly boot: RevisionBootSnapshot; readonly locale?: never; readonly initialNamespaces?: never }
);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const badBoot = () => new CatalogLoadError('INVALID_REVISION_BOOT', 'Revision boot does not match the pinned release, app contract or scope.');

interface NamespaceDirectory {
  readonly names: readonly string[];
  readonly members: ReadonlySet<string>;
  wire?: string;
}

const directories = new WeakMap<readonly string[], NamespaceDirectory>();
const arrayIterator = Array.prototype[Symbol.iterator];

function cachedDirectory(namespaces: readonly string[]) {
  const cached = directories.get(namespaces);
  return cached && namespaces[Symbol.iterator] === arrayIterator ? cached : undefined;
}

function namespaceDirectory(namespaces: readonly string[]): NamespaceDirectory {
  const cached = cachedDirectory(namespaces);
  if (cached) return cached;
  const names = Object.freeze(requestedScope(namespaces, namespaces));
  const directory = { names, members: new Set(names) };
  directories.set(names, directory);
  // A frozen array may still expose changing getters or a custom iterator.
  if (Array.isArray(namespaces) && Object.isFrozen(namespaces) && namespaces[Symbol.iterator] === arrayIterator &&
      names.every((_, index) => Object.getOwnPropertyDescriptor(namespaces, index)?.writable === false))
    directories.set(namespaces, directory);
  return directory;
}

function revisionBoot(releaseId: string, contractId: string, snapshot: BootSnapshot, namespaces: readonly string[]): RevisionBootSnapshot {
  const { names, members } = namespaceDirectory(namespaces);
  if (!digest.test(releaseId) || !digest.test(contractId) || snapshot.manifest.sessionId !== releaseId + ':' + contractId ||
      !same(snapshot.loadedNamespaces, snapshot.manifest.availableNamespaces) ||
      snapshot.loadedNamespaces.some(name => !members.has(name))) throw badBoot();
  return Object.freeze({ format: bootFormat, releaseId, contractId, snapshot, namespaces: names });
}

export function serializeRevisionBootSnapshot(boot: RevisionBootSnapshot): string {
  const { releaseId, contractId, snapshot, namespaces } = revisionBoot(boot.releaseId, boot.contractId, boot.snapshot, boot.namespaces);
  const directory = namespaceDirectory(namespaces);
  const wire = directory.wire ??= JSON.stringify(namespaces)
    .replace(/[<\u2028\u2029]/g, value => '\\u' + value.charCodeAt(0).toString(16).padStart(4, '0'));
  return '{"format":"' + bootFormat + '","releaseId":"' + releaseId + '","contractId":"' + contractId +
    '","namespaces":' + wire +
    ',"snapshot":' + serializeBootSnapshot(snapshot, { compact: true }) + '}';
}

export function decodeRevisionBootSnapshot(input: string): RevisionBootSnapshot {
  try {
    const value = JSON.parse(input) as RevisionBootSnapshot;
    if (value?.format !== bootFormat || !Array.isArray(value.namespaces)) throw badBoot();
    return revisionBoot(value.releaseId, value.contractId, decodeBootPayload(value.snapshot), value.namespaces);
  } catch (cause) {
    throw new CatalogLoadError('INVALID_REVISION_BOOT', 'Unable to decode the revision boot snapshot.', { cause });
  }
}

function withinDirectory(scope: readonly string[], available: readonly string[]) {
  // Preserve live membership checks for mutable directories and custom implementations.
  const cached = cachedDirectory(available);
  if (cached && available.includes === Array.prototype.includes)
    return scope.every(name => cached.members.has(name));
  return scope.every(name => available.includes(name));
}

function requestedScope(namespaces: readonly string[], available: readonly string[]) {
  const scope = [...namespaces].sort();
  if (scope.some(name => typeof name !== 'string' || !name || name === '.' || name === '..' || /[:/\\\x00-\x1f]/.test(name)))
    throw new RangeError('Invalid revision namespace.');
  if (new Set(scope).size !== scope.length || (namespaces !== available && !withinDirectory(scope, available)))
    throw new RangeError('Revision scope must contain unique namespaces from the pinned app contract.');
  return scope;
}

/** Hydrate trusted SSR data synchronously. Reopened scopes must match the pinned release. */
export function hydrateRevisionI18n<S extends Schema = Schema>(
  revision: CatalogRevision, boot: RevisionBootSnapshot, options: ScopeOptions & Omit<ServerI18nOptions, 'catalogSource' | 'locale' | 'initialNamespaces'> = {},
): RevisionI18n<S> {
  if (boot.format !== bootFormat || boot.releaseId !== revision.releaseId || boot.contractId !== revision.contractId) throw badBoot();
  const { snapshot } = revisionBoot(boot.releaseId, boot.contractId, boot.snapshot, boot.namespaces);
  const available = revision.namespaces;
  if (!same(cachedDirectory(available)?.names ?? [...available].sort(), boot.namespaces)) throw badBoot();
  const initial = requestedScope(snapshot.loadedNamespaces, revision.namespaces);
  if (!initial.length) throw badBoot();
  const scope = createScope(revision, snapshot.manifest, undefined, options.signal, new CatalogLoadQueue(options.scopeConcurrency));
  const i18n = createI18n<S>({ ...options, initialSnapshot: snapshot, catalogSource: scope });
  return connectRevision(i18n, revision, scope);
}

export async function createRevisionI18n<S extends Schema = Schema>(options: Options): Promise<RevisionI18n<S>> {
  const { revision, boot, locale, initialNamespaces, ...shared } = options;
  if (boot) return hydrateRevisionI18n(revision, boot, shared);
  const names = requestedScope(initialNamespaces, revision.namespaces);
  if (!names.length) throw new RangeError('An initial revision scope needs at least one namespace.');
  const queue = new CatalogLoadQueue(shared.scopeConcurrency);
  const initial = await revision.openScope(names, shared.signal);
  const manifest = readScope(revision, initial, names);
  const scope = createScope(revision, manifest, initial, shared.signal, queue);
  const i18n = await createServerI18n<S>({ ...shared, locale, initialNamespaces: names, catalogSource: scope });
  return connectRevision(i18n as PrefetchingI18n<S>, revision, scope);
}

function readScope(revision: CatalogRevision, source: CatalogSource, names: readonly string[]) {
  const manifest = readManifest(source.readManifest());
  // readManifest validates present rows, but missing rows can refer to retired namespaces.
  const members = manifestMembership(manifest).namespaces;
  if (manifest.sessionId !== revision.releaseId + ':' + revision.contractId || !same(manifest.availableNamespaces, names) ||
      manifest.catalogs.some(row => row.status === 'missing' && !members.has(row.key.namespace))) {
    throw new CatalogLoadError('CATALOG_REVISION_SCOPE', 'Catalog source returned a different revision or namespace scope.');
  }
  return manifest;
}

function createScope(revision: CatalogRevision, initial: CatalogManifest, initialSource: CatalogSource | undefined, signal: AbortSignal | undefined, queue: CatalogLoadQueue) {
  const sources = new Map<string, CatalogSource>();
  if (initialSource) for (const name of initial.availableNamespaces) sources.set(name, initialSource);
  const entries = new Map(initial.catalogs.map(row => [keyId(row.key), row]));
  const namespaces = new Set(initial.availableNamespaces);
  type Opening = { task: Promise<void>; priority: BackgroundCatalogLoad | undefined;
    cancel: AbortController; users: number; started: boolean };
  const loading = new Map<string, Opening>();
  const lifetime = new AbortController();
  const owned = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  let manifest = initial;
  let registryRevision = initial.registryRevision;

  function adopt(name: string, source: CatalogSource) {
    owned.throwIfAborted();
    const reopened = readScope(revision, source, [name]);
    if (reopened.baseLocale !== initial.baseLocale || !same(reopened.availableLocales, initial.availableLocales)) throw badBoot();
    if (namespaces.has(name)) {
      const known = initial.catalogs.filter(entry => entry.key.namespace === name);
      if (!same(known, reopened.catalogs)) throw badBoot();
    } else {
      const next = registryRevision + 1;
      if (!Number.isSafeInteger(next)) throw new CatalogLoadError('INVALID_MANIFEST', 'Invalid catalog manifest.');
      for (const row of reopened.catalogs) entries.set(keyId(row.key), row);
      namespaces.add(name);
      registryRevision = next;
    }
    sources.set(name, source);
  }

  function load(name: string, background = false) {
    if (sources.has(name)) return Promise.resolve();
    const existing = loading.get(name);
    if (existing) {
      existing.users++;
      if (!background) existing.priority?.promote?.();
      return existing.task;
    }
    const priority: BackgroundCatalogLoad | undefined = background ? {} : undefined;
    const cancel = new AbortController();
    const admission = AbortSignal.any([owned, cancel.signal]);
    const task = queue.run(() => {
      opening.started = true;
      return revision.openScope([name], owned);
    }, admission, priority).then(source => adopt(name, source)).finally(() => {
      if (loading.get(name) === opening) loading.delete(name);
    });
    const opening: Opening = { task, priority, cancel, users: 1, started: false };
    loading.set(name, opening);
    return task;
  }

  return {
    readManifest() {
      // Route preparation can adopt many scopes before the next manifest read.
      if (manifest.registryRevision !== registryRevision) {
        manifest = readManifest({ ...manifest, registryRevision,
          availableNamespaces: [...namespaces], catalogs: [...entries.values()] });
      }
      return manifest;
    },
    async loadCatalog(locale: string, namespace: string, request?: AbortSignal) {
      await waitFor(load(namespace), request);
      return sources.get(namespace)!.loadCatalog(locale, namespace, request);
    },
    prepare(names: readonly string[], request?: AbortSignal, background = false) {
      request?.throwIfAborted();
      const tasks = names.map(name => load(name, background));
      const pending = Promise.all(tasks).then(() => {});
      if (!request) return pending;
      // Cancel only queued work with no other consumers. Active opens belong to the revision.
      return waitFor(pending, request, () => {
        names.forEach((name, i) => {
          const opening = loading.get(name);
          if (opening && opening.task === tasks[i] && !opening.started && --opening.users === 0) {
            loading.delete(name);
            opening.cancel.abort(request.reason);
          }
        });
      });
    },
    dispose() { lifetime.abort(new I18nDisposedError()); },
  };
}

function waitFor<T>(task: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
  if (!signal) return task;
  return new Promise<T>((resolve, reject) => {
    const abort = () => { onAbort?.(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void task.then(resolve, reject).then(() => signal.removeEventListener('abort', abort));
  });
}

function connectRevision<S extends Schema>(i18n: PrefetchingI18n<S>, revision: CatalogRevision,
  scope: ReturnType<typeof createScope>): RevisionI18n<S> {
  const { names: available } = namespaceDirectory(revision.namespaces);
  const snapshots = new WeakMap<StoreSnapshot<S>, StoreSnapshot<S>>();
  function withDirectory(snapshot: StoreSnapshot<S>) {
    const old = snapshots.get(snapshot);
    if (old) return old;
    const next = Object.freeze({ ...snapshot, availableNamespaces: available });
    snapshots.set(snapshot, next);
    return next;
  }
  i18n.onDispose(scope.dispose);
  let selection = 0;
  const synchronize = async () => {
    // The core consumes a new scoped manifest on its next operation.
    await i18n.refresh();
  };
  return Object.freeze({
    ...i18n,
    getNamespaces: () => available,
    getSnapshot: () => withDirectory(i18n.getSnapshot()),
    getServerSnapshot: () => withDirectory(i18n.getServerSnapshot()),
    subscribe: (listener: (snapshot: StoreSnapshot<S>) => void) => i18n.subscribe(snapshot => listener(withDirectory(snapshot))),
    async setNamespaces(names: readonly string[], options?: I18nRequestOptions) {
      const requested = requestedScope(names, available);
      if (!requested.length) throw new RangeError('A revision scope needs at least one namespace.');
      options?.signal?.throwIfAborted();
      const intent = ++selection;
      await scope.prepare(requested, options?.signal);
      if (intent !== selection) throw new CatalogLoadError('SCOPE_SUPERSEDED', 'Namespace scope was replaced by a newer selection.');
      await i18n.setNamespaces(requested, options);
    },
    async loadNamespace(name: string, options?: I18nRequestOptions) {
      const intent = selection;
      await scope.prepare(requestedScope([name], available), options?.signal);
      if (intent !== selection) throw new CatalogLoadError('SCOPE_SUPERSEDED', 'Namespace scope was replaced by a newer selection.');
      await i18n.loadNamespace(name, options);
    },
    async prefetchNamespaces(names: readonly string[], options?: Parameters<PrefetchingI18n<S>['prefetchNamespaces']>[1]) {
      const requested = requestedScope(names, available);
      await scope.prepare(requested, options?.signal, true);
      await synchronize();
      await i18n.prefetchNamespaces(requested, options);
    },
    getRevisionBootSnapshot() {
      const snapshot = i18n.getBootSnapshot();
      const names = new Set(snapshot.loadedNamespaces);
      const { manifest } = snapshot;
      if (names.size === manifest.availableNamespaces.length && manifest.catalogs.every(row => names.has(row.key.namespace)))
        return revisionBoot(revision.releaseId, revision.contractId, snapshot, available);
      const catalogs: readonly CatalogMetadata[] = manifest.catalogs.filter(row => names.has(row.key.namespace));
      return revisionBoot(revision.releaseId, revision.contractId, createBootSnapshot({ ...snapshot,
        manifest: { ...manifest, availableNamespaces: snapshot.loadedNamespaces, catalogs } }), available);
    },
  });
}
