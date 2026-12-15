import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createBaseSchema } from '@0disoft/saylo-core';
import { isGeneratedFile, TypeGenerator } from '@0disoft/saylo-typegen';
import { assertRichTextKeys, describeProjectSettingSources, readTranslationRequirements } from '@0disoft/saylo-typegen/config';
import { baseCatalogsByNamespace } from '@0disoft/saylo-typegen/catalog-validation';
import type { MessageRegistry } from '@0disoft/saylo-typegen/review-check';
import { catalogMessageKeys, readMessageRegistry, requireReviewedTranslations } from '@0disoft/saylo-typegen/review-check';
import type { Plugin, ViteDevServer, WebSocketClient } from 'vite';
import { CatalogRegistry } from './catalog-registry.js';
import { createEagerDelta } from './eager-catalog-delta.js';
import { encodeCatalogResult } from './catalog-wire.js';
import { readCatalogFile, scanCatalogsStrict } from './catalog-files.js';
import type { CatalogFile } from './catalog-files.js';
import { LiveRegistry } from './live-registry.js';
import { diagnosticMessage } from './diagnostic-observers.js';
import { VIRTUAL, RESOLVED, LAZY, RESOLVED_LAZY, SERVER, RESOLVED_SERVER, CHUNK,
  renderCatalogChunk, renderVirtualModule } from './virtual-modules.js';
import { createAstFormatter } from './ast-formatter.js';
import { readCheckLocales } from './complete-translations.js';
import { validateBuildCatalogs } from './build-validation.js';
import { writeViteConfigReport } from './config-report.js';
import { createRouteScopeEvidence } from './route-scope-evidence.js';
import { assertRouteCatalogScopes, readRouteCatalogScopes, readRouteCatalogScopesDocument, renderRouteCatalogScopes } from './route-catalog-scopes.js';
import { buildReleaseAssets, createReleaseContract } from './catalog-release-build.js';
import { selectMessageProject } from './catalog-contract-policy.js';
import { readCatalogReleaseFormat } from './catalog-release.js';
import { releaseDirectoryPath } from './catalog-release-layout.js';
import type { CatalogReleaseContract } from './catalog-release.js';
import { readIncludedKeys, selectBuildCatalogs } from './build-keys.js';
import { findIncludedKeys, readAutoKeys } from './auto-keys.js';
import { KeySourceCache } from './auto-key-cache.js';
import { catalogCacheLimit } from './cache-policy.js';
import type { ImportResolver } from './auto-key-modules.js';
import { CatalogPushSubscriptions } from './catalog-push.js';
import type { CatalogOutcome, ParsedCatalog } from '@0disoft/saylo-core';
import { registerServerSource } from './server-source.js';
import { CATALOG_EVENT, CATALOG_PUSH_EVENT, CATALOG_SCOPE_EVENT, CATALOG_REQUEST_EVENT, DIAGNOSTIC_EVENT, MANIFEST_EVENT, MANIFEST_REQUEST_EVENT,
  EAGER_DELTA_EVENT, REQUEST_EVENT, SNAPSHOT_EVENT, isCatalogRequest, isSnapshotRequest } from './types.js';
import type { EagerCatalogDelta, EagerCatalogUpdate, LiveDiagnostic, SayloViteOptions } from './types.js';

const RELEASE_CONTRACT = 'virtual:saylo/catalog-release-contract';
const RESOLVED_RELEASE_CONTRACT = `\0${RELEASE_CONTRACT}`;
const ROUTE_SCOPES = 'virtual:saylo/route-catalog-scopes';
const RESOLVED_ROUTE_SCOPES = `\0${ROUTE_SCOPES}`;

export default function saylo(options: SayloViteOptions): Plugin {
  const { configReport, configReportSources } = options;
  if (configReport !== undefined && typeof configReport !== 'boolean') throw new TypeError('configReport must be a boolean.');
  if (configReportSources !== undefined && typeof configReportSources !== 'boolean') throw new TypeError('configReportSources must be a boolean.');
  const configSources = configReportSources ? describeProjectSettingSources(options, 'vite-option') : undefined;
  const checkLocales = readCheckLocales(options.checkLocales);
  const { routeCatalogScopesFile } = options;
  if (routeCatalogScopesFile !== undefined && (typeof routeCatalogScopesFile !== 'string' || !routeCatalogScopesFile.trim()))
    throw new TypeError('routeCatalogScopesFile must name a JSON file.');
  if (routeCatalogScopesFile !== undefined && options.routeCatalogScopes !== undefined)
    throw new TypeError('Use either routeCatalogScopes or routeCatalogScopesFile.');
  const inlineScopes = readRouteCatalogScopes(options.routeCatalogScopes);
  let routeCatalogScopes = inlineScopes;
  if (options.emitRouteScopeEvidence !== undefined && typeof options.emitRouteScopeEvidence !== 'boolean')
    throw new TypeError('emitRouteScopeEvidence must be a boolean.');
  if (options.emitRouteScopeEvidence && (!options.emitCatalogRelease || (!inlineScopes && !routeCatalogScopesFile)))
    throw new TypeError('emitRouteScopeEvidence requires emitCatalogRelease and configured route catalog scopes.');
  let scopeFile: string | undefined;
  const maxCachedCatalogs = catalogCacheLimit(options.maxCachedCatalogs);
  if (options.compactCatalogs !== undefined && typeof options.compactCatalogs !== 'boolean') throw new TypeError('compactCatalogs must be a boolean.');
  if (options.emitCatalogRelease !== undefined && typeof options.emitCatalogRelease !== 'boolean') throw new TypeError('emitCatalogRelease must be a boolean.');
  const catalogReleaseFormat = readCatalogReleaseFormat(options.catalogReleaseFormat ?? undefined, options.messageRegistry !== undefined);
  const autoKeys = readAutoKeys(options.includeKeys);
  const keySourceCache = autoKeys ? new KeySourceCache() : undefined;
  const includeKeys = autoKeys ? undefined : readIncludedKeys(options.includeKeys);
  const richText = options.richText === undefined ? undefined : structuredClone(options.richText);
  const { requireReviewedTranslations: requireReviews } = readTranslationRequirements(options);
  if (options.messageRegistry !== undefined && (typeof options.messageRegistry !== 'string' || !options.messageRegistry.trim()))
    throw new TypeError('messageRegistry must be a nonempty string.');
  if (options.reviews !== undefined && (typeof options.reviews !== 'string' || !options.reviews.trim()))
    throw new TypeError('reviews must be a nonempty string.');
  const reviewedBuild = requireReviews === true;
  const baseLocale = Intl.getCanonicalLocales(options.baseLocale)[0] ?? '';
  if (!baseLocale) throw new RangeError('baseLocale must not be empty.');
  const initialLocale = Intl.getCanonicalLocales(options.initialLocale ?? baseLocale)[0]!;
  if (!initialLocale) throw new RangeError('initialLocale must not be empty.');
  const timeZone = options.timeZone ?? 'UTC';
  const sessionId = randomUUID();
  const astFormatter = createAstFormatter();
  let root = '';
  let files = new Map<string, CatalogFile>();
  let localeDirectories: ReadonlyMap<string, string>;
  let registry: CatalogRegistry;
  let production = false;
  let reviewsFile: string | undefined;
  let messageRegistryFile: string | undefined;
  let projectRegistry: MessageRegistry | undefined;
  let buildCatalogs: readonly ParsedCatalog[] | undefined;
  let releaseContract: CatalogReleaseContract | undefined;
  const keySources = new Set<string>();
  let builds = 0;
  const chunks = new Map<string, CatalogOutcome>();
  let revision = 0;
  let server: ViteDevServer | undefined;
  let live: LiveRegistry | undefined;
  let typegen: TypeGenerator | undefined;
  let typegenPending = false;
  let typegenRequest = 0;
  let generatedOut: string | undefined;
  let removeServerSource: (() => void) | undefined;
  const isTypegenFile = (file: string) => generatedOut !== undefined && isGeneratedFile(generatedOut, file);
  let diagnostic: LiveDiagnostic = { message: '', diagnostics: [] };
  let eagerClients = new WeakMap<WebSocketClient, 'full' | 'delta-v1'>();
  const pushes = new CatalogPushSubscriptions();
  const deliverUpdate = (send: () => void) => {
    try { send(); }
    catch (error) {
      try { server?.config.logger.warn(`[saylo:transport] ${diagnosticMessage(error)}`); } catch { /* Logging cannot interrupt another client or typegen. */ }
    }
  };
  const subscribeCatalogs: Parameters<ViteDevServer['ws']['on']>[1] = (data, client) => {
    try { pushes.subscribe(client, data); }
    catch { client.send({ type: 'custom', event: DIAGNOSTIC_EVENT, data: { message: 'Invalid catalog push subscription.', diagnostics: [] } }); }
  };
  const snapshot = () => ({ sessionId, revision, baseLocale, catalogs: [...files.values()].map(f => f.catalog) });
  const request: Parameters<ViteDevServer['ws']['on']>[1] = (data, client) => {
    if (!isSnapshotRequest(data)) {
      client.send({ type: 'custom', event: DIAGNOSTIC_EVENT, data: { message: 'Invalid eager snapshot request.', diagnostics: [] } });
      return;
    }
    // Multiple bindings can share a Vite socket. A legacy binding must keep
    // receiving full updates for the remaining lifetime of that socket.
    if (eagerClients.get(client) !== 'full') eagerClients.set(client, data.eagerUpdates === 'delta-v1' ? 'delta-v1' : 'full');
    client.send({ type: 'custom', event: SNAPSHOT_EVENT, data: { ...snapshot(), kind: 'snapshot', request: data } });
    client.send({ type: 'custom', event: DIAGNOSTIC_EVENT, data: { ...diagnostic, request: data } });
  };
  const requestManifest: Parameters<ViteDevServer['ws']['on']>[1] = (data, client) => {
    if (!isSnapshotRequest(data)) return;
    client.send({ type: 'custom', event: MANIFEST_EVENT, data: { kind: 'snapshot', request: data, manifest: registry.manifest() } });
    client.send({ type: 'custom', event: DIAGNOSTIC_EVENT, data: { ...diagnostic, request: data } });
  };
  const requestCatalog: Parameters<ViteDevServer['ws']['on']>[1] = (data, client) => {
    if (!isCatalogRequest(data)) {
      client.send({ type: 'custom', event: CATALOG_EVENT, data: { request: data,
        result: { status: 'failed', code: 'INVALID_REQUEST', message: 'Invalid catalog request.' } } });
      return;
    }
    client.send({ type: 'custom', event: CATALOG_EVENT, data: { request: data,
      result: encodeCatalogResult(registry.loadDelta(data.locale, data.namespace, data.known)) } });
  };
  const onFile = (file: string) => { void live?.enqueue(file); };
  const onAdd = (file: string) => { void live?.enqueueAdded(file); };
  function detachLive() {
    removeServerSource?.(); removeServerSource = undefined;
    live?.stop();
    server?.watcher.off('add', onAdd);
    server?.watcher.off('unlink', onFile);
    server?.ws.off(REQUEST_EVENT, request);
    server?.ws.off(MANIFEST_REQUEST_EVENT, requestManifest);
    server?.ws.off(CATALOG_REQUEST_EVENT, requestCatalog);
    server?.ws.off(CATALOG_SCOPE_EVENT, subscribeCatalogs);
    pushes.clear();
    eagerClients = new WeakMap();
    server?.httpServer?.off('close', cleanup);
  }
  async function cleanup() {
    detachLive();
    const generator = typegen;
    typegen = undefined;
    typegenPending = false;
    typegenRequest++;
    await generator?.stop();
  }
  async function prepareBuild(resolveImport?: ImportResolver) {
    keySources.clear();
    assertRichTextKeys(snapshot().catalogs, baseLocale, richText);
    if (production && routeCatalogScopes)
      assertRouteCatalogScopes(routeCatalogScopes, baseCatalogsByNamespace(snapshot().catalogs, baseLocale));
    const selectedKeys = production && autoKeys ? await findIncludedKeys(buildRoot,
      snapshot().catalogs, baseLocale, autoKeys, file => keySources.add(file), resolveImport, undefined, keySourceCache) : includeKeys;
    buildCatalogs = production ? selectBuildCatalogs(snapshot().catalogs, baseLocale, selectedKeys) : undefined;
    registry = new CatalogRegistry(sessionId, baseLocale, buildCatalogs ?? snapshot().catalogs);
    releaseContract = production && options.emitCatalogRelease ? createReleaseContract(registry.manifest(), initialLocale,
      selectedKeys, options.requireCompleteTranslations === true, reviewedBuild, checkLocales,
      selectMessageProject(buildCatalogs!, baseLocale, projectRegistry)) : undefined;
    if (releaseContract && options.emitRouteScopeEvidence && routeCatalogScopes)
      assertRouteCatalogScopes(routeCatalogScopes, new Map(releaseContract.schemas.map(schema => [schema.namespace, schema])));
    chunks.clear();
    if (production) for (const meta of registry.manifest().catalogs) {
      if (meta.status === 'present') chunks.set(`${CHUNK}${encodeURIComponent(meta.key.locale)}/${encodeURIComponent(meta.key.namespace)}`,
        registry.load(meta.key.locale, meta.key.namespace));
    }
  }
  async function validateCatalogs() {
    const all = [...files.values()];
    projectRegistry = messageRegistryFile === undefined ? undefined : await readMessageRegistry(messageRegistryFile, catalogMessageKeys({ files: all }, baseLocale));
    await validateBuildCatalogs(all, localeDirectories, { baseLocale, initialLocale, timeZone, checkLocales,
      requireComplete: production && (options.requireCompleteTranslations === true || reviewedBuild),
      ...(production && reviewedBuild ? { reviews: reviewsFile! } : {}), ...(projectRegistry ? { messageRegistry: projectRegistry } : {}) });
  }
  async function loadRouteCatalogScopes() {
    if (!scopeFile) { routeCatalogScopes = inlineScopes; return; }
    try {
      const source = await readFile(scopeFile, 'utf8');
      routeCatalogScopes = readRouteCatalogScopesDocument(JSON.parse(source.replace(/^\uFEFF/, '')), baseLocale);
    } catch (error) {
      throw new Error(`Cannot load route catalog scopes file ${scopeFile}: ${diagnosticMessage(error)}`, { cause: error });
    }
  }
  let buildRoot = '';
  let isAliased = (_specifier: string) => false;
  return {
    name: 'saylo',
    enforce: 'pre',
    config(config, env) {
      generatedOut = options.typegen ? path.resolve(config.root ?? process.cwd(), options.typegen.outFile) : undefined;
      return { optimizeDeps: { exclude: ['@0disoft/saylo-vite/client'] }, ssr: {
        external: ['@0disoft/saylo-vite/server'],
        // Vite matches noExternal against the package name, not its /client subpath.
        ...(env?.command === 'build' ? { noExternal: ['@0disoft/saylo-vite'] } : {}),
      },
        ...(generatedOut ? { server: { watch: { ignored: [(file: string) => isTypegenFile(file)] } } } : {}) };
    },
    async configResolved(config) {
      buildRoot = config.root;
      scopeFile = routeCatalogScopesFile === undefined ? undefined : path.resolve(buildRoot, routeCatalogScopesFile);
      await loadRouteCatalogScopes();
      const aliases = config.resolve?.alias ?? [];
      isAliased = specifier => aliases.some(({ find }) => typeof find === 'string'
        ? specifier === find || specifier.startsWith(`${find}/`)
        : new RegExp(find.source, find.flags).test(specifier));
      const localesDir = path.resolve(buildRoot, options.localesDir);
      const scanned = await scanCatalogsStrict(localesDir, richText);
      root = scanned.root;
      files = new Map(scanned.files.map(f => [f.file, f]));
      localeDirectories = scanned.localeDirectories;
      production = config.command === 'build';
      messageRegistryFile = options.messageRegistry === undefined ? undefined : path.resolve(buildRoot, options.messageRegistry);
      reviewsFile = options.reviews === undefined ? undefined : path.resolve(buildRoot, options.reviews);
      await validateCatalogs();
      // Automatic analysis needs Vite's plugin resolver, available during buildStart.
      if (!production || !autoKeys) await prepareBuild();
      if (options.typegen) {
        generatedOut = path.resolve(config.root, options.typegen.outFile);
        // Config-only consumers (svelte-kit sync, svelte-check) never run closeBundle.
        // Validate the target here, but acquire resources only for a server/build lifetime.
        typegen = new TypeGenerator(generatedOut);
      }
      if (configReport || configSources) await writeViteConfigReport(buildRoot, config.command, {
        ...options, localesDir, baseLocale, initialLocale, timeZone, requireReviewedTranslations: reviewedBuild,
        ...(checkLocales === undefined ? {} : { checkLocales }), ...(richText === undefined ? {} : { richText }),
        ...(reviewsFile === undefined ? {} : { reviews: reviewsFile }),
        ...(messageRegistryFile === undefined ? {} : { messageRegistry: messageRegistryFile }),
        ...(generatedOut === undefined ? {} : { typegen: { outFile: generatedOut } }),
      }, configSources);
    },
    async buildStart() {
      if (!production) return;
      if (scopeFile) this.addWatchFile?.(scopeFile);
      this.addWatchFile?.(root);
      if (reviewedBuild) this.addWatchFile?.(reviewsFile!);
      if (messageRegistryFile) this.addWatchFile?.(messageRegistryFile);
      for (const file of files.keys()) {
        this.addWatchFile?.(path.dirname(file));
        this.addWatchFile?.(file);
      }
      if (builds++ > 0) {
        await loadRouteCatalogScopes();
        const scanned = await scanCatalogsStrict(root, richText);
        files = new Map(scanned.files.map(file => [file.file, file]));
        localeDirectories = scanned.localeDirectories;
      }
      // Re-read approvals on every build, including ledger-only watch rebuilds and failed-build recovery.
      if (builds > 1) await validateCatalogs();
      else if (reviewedBuild) await requireReviewedTranslations([...files.values()], baseLocale, reviewsFile!, projectRegistry);
      if (builds > 1 || autoKeys) await prepareBuild(async (specifier, importer) => {
        // Framework/runtime imports are translator seeds, not app-owned alias modules.
        if (/^@0disoft\/saylo-(?:core|react|svelte|vue|vite)(?:\/|$)/.test(specifier) ||
            /^virtual:saylo(?:\/|$)/.test(specifier) || !isAliased(specifier)) return;
        const resolved = await this.resolve(specifier, importer, { skipSelf: true });
        if (!resolved || resolved.external) throw new Error(`[saylo:auto-keys] Cannot resolve aliased import ${JSON.stringify(specifier)} in ${importer}. Use an explicit includeKeys list or correct the Vite alias.`);
        return resolved.id;
      });
      if (options.typegen) {
        const generator = typegen ??= new TypeGenerator(generatedOut!);
        const errors: unknown[] = [];
        try { await generator.update(snapshot().catalogs.filter(catalog => catalog.locale === baseLocale).map(createBaseSchema)); }
        catch (error) { errors.push(error); }
        // SvelteKit can start a client build inside SSR writeBundle, before closeBundle.
        // A production generation owns the output only until its physical write settles.
        try { await generator.stop(); } catch (error) { errors.push(error); }
        if (typegen === generator) typegen = undefined;
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'Build type generation and cleanup failed', { cause: errors[0] });
      }
    },
    resolveId(id, importer) {
      if (id === VIRTUAL) return RESOLVED;
      if (id === LAZY) return RESOLVED_LAZY;
      if (id === SERVER) return RESOLVED_SERVER;
      if (id === RELEASE_CONTRACT) return RESOLVED_RELEASE_CONTRACT;
      if (id === ROUTE_SCOPES) return RESOLVED_ROUTE_SCOPES;
      if (chunks.has(id)) return `\0${id}`;
      if (production && options.astRuntime !== false) return astFormatter.resolve(id, importer, this);
    },
    load(id) {
      if (id === RESOLVED_ROUTE_SCOPES) {
        if (production && scopeFile) this.addWatchFile?.(scopeFile);
        return renderRouteCatalogScopes(routeCatalogScopes);
      }
      if (production && ([RESOLVED, RESOLVED_LAZY, RESOLVED_SERVER, RESOLVED_RELEASE_CONTRACT].includes(id) || chunks.has(id.startsWith('\0') ? id.slice(1) : id))) {
        for (const source of keySources) this.addWatchFile?.(source);
        this.addWatchFile?.(root);
        for (const file of files.keys()) {
          this.addWatchFile?.(path.dirname(file));
          this.addWatchFile?.(file);
        }
      }
      if (production && options.astRuntime !== false) {
        const ast = astFormatter.load(id);
        if (ast) return ast;
      }
      const chunk = chunks.get(id.startsWith('\0') ? id.slice(1) : id);
      if (chunk) return renderCatalogChunk(chunk, production && options.compactCatalogs !== false);
      if (id === RESOLVED_RELEASE_CONTRACT) {
        if (this.environment?.name === 'client') throw new Error('virtual:saylo/catalog-release-contract is a server-only entry.');
        return `export default ${JSON.stringify(releaseContract ?? null).replace(/</g, '\\u003c')};`;
      }
      if (id === RESOLVED_SERVER && this.environment?.name === 'client') throw new Error('virtual:saylo/server is a server-only entry.');
      if (![RESOLVED, RESOLVED_LAZY, RESOLVED_SERVER].includes(id)) return;
      return renderVirtualModule(id, { production, sessionId, baseLocale, initialLocale, timeZone,
        compactCatalogs: options.compactCatalogs !== false,
        ...(maxCachedCatalogs === undefined ? {} : { maxCachedCatalogs }),
        initialNamespaces: options.initialNamespaces, registry, chunks, catalogs: snapshot().catalogs, buildCatalogs });
    },
    generateBundle() {
      if (!releaseContract) return;
      const server = this.environment?.config.consumer === 'server';
      if (options.emitRouteScopeEvidence && routeCatalogScopes) {
        const evidence = createRouteScopeEvidence(releaseContract, routeCatalogScopes, server ? 'server' : 'client');
        this.emitFile({ type: 'asset', fileName: server ? 'saylo-catalogs/route-scope-evidence.ssr.json'
          : 'saylo-catalogs/route-scope-evidence.json', source: JSON.stringify(evidence) });
      }
      if (server) return;
      const release = buildReleaseAssets(buildCatalogs!, releaseContract, catalogReleaseFormat);
      this.emitFile({ type: 'asset', fileName: 'saylo-catalogs/contract.json', source: JSON.stringify(releaseContract) });
      for (const [file, source] of release.blobs) this.emitFile({ type: 'asset',
        fileName: `saylo-catalogs/${releaseDirectoryPath(release.releaseId)}${file}`, source });
      for (const [file, source] of release.sharedBlobs) this.emitFile({ type: 'asset', fileName: `saylo-catalogs/${file}`, source });
    },
    async configureServer(devServer) {
      if (options.typegen) {
        typegen ??= new TypeGenerator(generatedOut!);
        try { await typegen.update(snapshot().catalogs.filter(c => c.locale === baseLocale).map(createBaseSchema)); }
        catch (error) { await cleanup(); throw error; }
      }
      detachLive();
      server = devServer;
      removeServerSource = registerServerSource(sessionId, {
        readManifest: () => registry.manifest(),
        loadCatalog: async (locale, namespace) => registry.load(locale, namespace),
      });
      live = new LiveRegistry(root, [...files.values()], baseLocale, (next, changed, nextDiagnostic) => {
        if (changed) {
          files = new Map(next.map(f => [f.file, f]));
          revision++;
          const previous = registry.manifest();
          const current = snapshot();
          registry.replace(current.catalogs);
          const update: EagerCatalogUpdate = { ...current, kind: 'update', baseRevision: revision - 1 };
          let delta: EagerCatalogDelta | undefined;
          for (const client of server?.ws.clients ?? []) {
            const capability = eagerClients.get(client);
            if (capability === 'delta-v1') deliverUpdate(() => {
              delta ??= createEagerDelta(registry, previous);
              client.send({ type: 'custom', event: EAGER_DELTA_EVENT, data: delta });
            });
            else if (capability === 'full') deliverUpdate(() => client.send({ type: 'custom', event: SNAPSHOT_EVENT, data: update }));
          }
          for (const client of server?.ws.clients ?? []) for (const push of pushes.updates(client, registry, revision - 1)) {
            deliverUpdate(() => client.send({ type: 'custom', event: CATALOG_PUSH_EVENT, data: push }));
          }
          deliverUpdate(() => server?.ws.send({ type: 'custom', event: MANIFEST_EVENT, data: { kind: 'update', baseRevision: revision - 1, manifest: registry.manifest() } }));
        }
        const generator = typegen;
        // A valid identical save can repair deleted output without publishing a catalog revision.
        if (generator && (changed || typegenPending || nextDiagnostic.message === '')) {
          typegenPending = true;
          const request = ++typegenRequest;
          void generator.update(live!.getAcceptedSchemas()).then(() => {
            if (typegen === generator && request === typegenRequest) typegenPending = false;
          }, error => {
            if (typegen === generator && request === typegenRequest)
              server?.config.logger.warn(`[saylo:typegen] ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        if (JSON.stringify(diagnostic) !== JSON.stringify(nextDiagnostic)) {
          diagnostic = nextDiagnostic;
          deliverUpdate(() => server?.ws.send({ type: 'custom', event: DIAGNOSTIC_EVENT, data: diagnostic }));
          if (diagnostic.message) server?.config.logger.warn(`[saylo] ${diagnostic.message}`);
        }
      }, { readCatalog: (directory, file, locale, namespace, read, previous) =>
        readCatalogFile(directory, file, locale, namespace, read, previous,
          { richText: richText && Object.hasOwn(richText, namespace) ? richText[namespace] : undefined }) });
      server.watcher.add(root);
      server.watcher.on('add', onAdd);
      server.watcher.on('unlink', onFile);
      server.ws.on(REQUEST_EVENT, request);
      server.ws.on(MANIFEST_REQUEST_EVENT, requestManifest);
      server.ws.on(CATALOG_REQUEST_EVENT, requestCatalog);
      server.ws.on(CATALOG_SCOPE_EVENT, subscribeCatalogs);
      server.httpServer?.once('close', cleanup);
    },
    async hotUpdate(context) {
      const file = path.resolve(context.file);
      if (isTypegenFile(file)) return [];
      if (!live?.owns(file)) return;
      if (this.environment && this.environment.name !== 'client') return [];
      // Watch-only nodes (for example CSS content scans) have no resolved import ID.
      const directlyImported = context.modules.some(module => module.id !== null && module.file !== null && path.resolve(module.file) === file);
      if (directlyImported) context.server.config.logger.warn(`[saylo] Managed catalog is directly imported: ${file}. Use virtual:saylo.`);
      if (context.type === 'create') await live.enqueueAdded(file);
      else await live.enqueue(file, context.type === 'update' ? context.read : undefined);
      return [];
    },
    closeBundle: cleanup,
  };
}

export type { SayloViteOptions, RouteCatalogScopesDocument, RouteCatalogScopesOptions, LiveDiagnostic, EagerCatalogSnapshot, EagerCatalogUpdate, EagerCatalogEvent, EagerSnapshotRequest } from './types.js';
export type { AutoIncludeKeys } from './auto-keys.js';
export { inspectKeyUsage } from './key-usage.js';
export type { KeyUsage, KeyUsageDiagnostic, KeyUsageLocation, KeyUsageOptions, KeyUsageReport } from './key-usage.js';
export { createRouteAnalysisSession, inspectRouteCatalogScopes } from './route-catalog-analysis.js';
export type { RouteCatalogAnalysisOptions, RouteCatalogAnalysisReport, RouteCatalogDiagnostic, RouteCatalogEntries,
  RouteCatalogRecommendation } from './route-catalog-analysis.js';
export { loadProjectConfig } from '@0disoft/saylo-typegen/config';
export { CatalogRevisionProfileError, prepareCatalogRevision, writeCatalogRelease, writeCatalogRevision } from './catalog-release-build.js';
export type { CatalogRevisionProfileInput, PrepareCatalogRevisionOptions, WriteCatalogRevisionOptions } from './catalog-release-build.js';
export type { WriteCatalogReleaseOptions } from './catalog-release-build.js';
export type { CatalogReleaseContract, CatalogReleaseFormat } from './catalog-release.js';
