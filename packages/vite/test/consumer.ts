import saylo, { inspectRouteCatalogScopes, loadProjectConfig, prepareCatalogRevision } from '@0disoft/saylo-vite';
import type { PrepareCatalogRevisionOptions, RouteCatalogEntries } from '@0disoft/saylo-vite';
import { connectDev, createStaticCatalogSource, createSupportReport, createSupportRecorder } from '@0disoft/saylo-vite/client';
import type { DevSyncState } from '@0disoft/saylo-vite/client';
import { createHttpCatalogDeployment } from '@0disoft/saylo-vite/http';
import type { CatalogReleaseContract, HttpCatalogActivationReadLimits } from '@0disoft/saylo-vite/http';
import { createHttpCatalogPointer } from '@0disoft/saylo-vite/http-server';
import type { HttpCatalogActivationMetrics } from '@0disoft/saylo-vite/http-server';
import { collectFileCatalogStorageListing, collectS3CatalogStorageListing, createCatalogDeploymentTargets,
  planCatalogRollout, planCatalogRetention, verifyCatalogDeployment } from '@0disoft/saylo-vite/catalog-promotion';
import type { CatalogDeploymentApp, CatalogPromotionReceipt, CatalogPromotionReadLimits, CatalogPromotionStore, CatalogPromotionVerificationReport,
  CatalogRetentionPlan, CatalogStorageListing } from '@0disoft/saylo-vite/catalog-promotion';
import { createDeploymentBuildEvidence } from '@0disoft/saylo-vite/site-deployment';
import { createI18n, createStore } from '@0disoft/saylo-core';
import { catalogSource, initialCatalogs as lazyCatalogs, initialLocale as lazyLocale, initialNamespaces } from 'virtual:saylo/lazy';
import { initialCatalogs, baseLocale, initialLocale, timeZone } from 'virtual:saylo';

saylo({ localesDir: './locales', baseLocale: 'ko', astRuntime: true, requireCompleteTranslations: true, typegen: { outFile: 'generated.d.ts' } });
saylo({ localesDir: './locales', baseLocale: 'ko', maxCachedCatalogs: 32 });
declare const contract: CatalogReleaseContract;
declare const receipt: CatalogPromotionReceipt;
const deploymentApp: CatalogDeploymentApp = { id: 'demo', contract, releaseFormat: 'v3',
  origin: 'https://app.example', pointerUrl: 'https://catalog.example/current.json',
  routeCatalogScopes: { routes: { '/demo': ['demo'] } }, routes: [{ routeId: '/demo', path: '/ko/demo?__saylo_audit=1', locale: 'ko' }] };
void verifyCatalogDeployment(receipt, createCatalogDeploymentTargets([deploymentApp]), { requestConcurrency: 2 });
void createDeploymentBuildEvidence({ origin: deploymentApp.origin, outputDirectory: new URL('file:///build/'),
  routeIndex: { format: 'saylo-route-index/v1', origin: deploymentApp.origin,
    pages: [{ url: deploymentApp.origin + '/', kind: 'home', locale: 'ko', alternates: [] }] },
  publication: { format: 'saylo-publication-report/v1', blocked: false, uiApprovals: { passed: true }, articles: [] },
}).then(evidence => {
  const format: 'saylo-deployment-build/v1' = evidence.format;
  console.log(format, evidence.routeIndex.pages[0]?.htmlSha256, evidence.routeIndex.pages[0]?.kind);
});
const revisionInputs: PrepareCatalogRevisionOptions = { profiles: [
  { localesDir: 'locales', contract }, { localesDir: 'next-locales', contract: { ...contract, initialLocale: 'fr' } },
] };
void prepareCatalogRevision(revisionInputs).then(({ manifestPath, contractIds }) => console.log(manifestPath, contractIds[0]));
const activationReadLimits: HttpCatalogActivationReadLimits = { maxArtifactBytes: 1024, maxTotalBytes: 32_768 };
createHttpCatalogDeployment(contract, { verificationConcurrency: 4, activationReadLimits, onActivationMetrics: metrics => {
  console.log(metrics.decodedCatalogs);
} });
createHttpCatalogPointer(contract, 'https://catalog.example/current.json', {
  requiredReleaseFormat: 'v3', backgroundRefresh: true,
  activationMetrics: true, verificationConcurrency: 4, activationReadLimits, onRefresh(event) {
    const metrics: HttpCatalogActivationMetrics | undefined = event.activationMetrics;
    if (metrics) {
      console.log(metrics.receivedBytes, metrics.readLimitExceeded);
      // @ts-expect-error activation measurements are immutable observations
      metrics.requests++;
    }
  },
});
// @ts-expect-error the concurrency limit is a number
createHttpCatalogDeployment(contract, { verificationConcurrency: '4' });
const listing: CatalogStorageListing = { format: 'saylo-catalog-storage-list/v1', complete: false,
  asOf: '2026-01-01T00:00:00Z', objects: [] };
const readOnlyStore = {
  async readPointer() { return { manifest: null, revision: null }; },
  async readArtifact() { return undefined; },
};
declare const promotionStore: CatalogPromotionStore;
const verificationReadLimits: CatalogPromotionReadLimits = { maxTotalBytes: 32768 };
void planCatalogRollout({ store: promotionStore, profiles: [{ contract }, { contract }], verificationReadLimits,
  onVerification(report: CatalogPromotionVerificationReport) {
    console.log(report.root.receivedBytes, report.profiles[0]?.failure?.artifact);
    // @ts-expect-error observed read counts are immutable
    report.root.storeReads++;
  },
}, 'releases/example/manifest.json');
const retention: Promise<CatalogRetentionPlan> = planCatalogRetention(readOnlyStore, { minimumAgeMs: 86400000, listing });
void retention.then(plan => plan.objects.find(object => object.disposition === 'protected')?.manifests);
void collectFileCatalogStorageListing('catalog-output').then(listing =>
  planCatalogRetention(readOnlyStore, { listing, minimumAgeMs: 86400000 }));
void collectS3CatalogStorageListing({
  prefix: 'catalogs/',
  async listPage(request) {
    const continuation: string | undefined = request.ContinuationToken;
    return { IsTruncated: false, Contents: [{ Key: request.Prefix + (continuation ?? 'current.json'), LastModified: new Date() }] };
  },
});
// @ts-expect-error cache budgets are numbers
saylo({ localesDir: './locales', baseLocale: 'ko', maxCachedCatalogs: '32' });
saylo({ localesDir: './locales', baseLocale: 'ko', includeKeys: ['demo:hello'] as const });
saylo({ localesDir: './locales', baseLocale: 'ko', includeKeys: [] });
saylo({ localesDir: './locales', baseLocale: 'ko', requireReviewedTranslations: true, reviews: 'reviews.json' });
// @ts-expect-error review enforcement is a boolean option
saylo({ localesDir: './locales', baseLocale: 'ko', requireReviewedTranslations: 'true' });
// @ts-expect-error approval paths must be strings
saylo({ localesDir: './locales', baseLocale: 'ko', reviews: true });
saylo(loadProjectConfig('saylo.config.json'));
saylo({ localesDir: './locales', baseLocale: 'ko', includeKeys: { from: ['src'], dynamicKeys: ['demo:hello'] } });
const routeEntries: RouteCatalogEntries = { format: 'saylo-route-catalog-entries/v1',
  routes: { '/demo': ['src/demo.ts'] }, configuredScopes: { routes: { '/demo': ['demo'] } } };
void inspectRouteCatalogScopes({ localesDir: 'locales', baseLocale: 'ko',
  includeKeys: { from: ['src'] }, routeEntries }).then(({ routes }) => console.log(routes[0]?.suggestedNamespaces?.[0]));
// @ts-expect-error automatic analysis requires source paths
saylo({ localesDir: './locales', baseLocale: 'ko', includeKeys: { dynamicKeys: ['demo:hello'] } });
// @ts-expect-error includeKeys is a list of strings
saylo({ localesDir: './locales', baseLocale: 'ko', includeKeys: 'demo:hello' });
// @ts-expect-error message keys must be strings
saylo({ localesDir: './locales', baseLocale: 'ko', includeKeys: [1] });
// @ts-expect-error completeness is a boolean option
saylo({ localesDir: './locales', baseLocale: 'ko', requireCompleteTranslations: 'true' });
const store = createStore({ catalogs: initialCatalogs, baseLocale, locale: initialLocale, timeZone });
const onSyncState = (state: DevSyncState) => {
  const attempts: number = state.attempt;
  const limit: 3 = state.maxAttempts;
  console.log(state.status, attempts, limit);
  // @ts-expect-error synchronization states are immutable observations
  state.attempt = 7;
};
const stop: () => void = connectDev(store, { onDiagnostic: diagnostic => console.log(diagnostic.message), onSyncState });
connectDev(store, { runtime: { createId: () => 'consumer', schedule: (milliseconds, callback) => {
  const timer = setTimeout(callback, milliseconds); return () => clearTimeout(timer);
} } });
stop();
const recorder = createSupportRecorder({ runtime: 'browser', sayloVite: '0.1.0-alpha.4' });
connectDev(store, { onDiagnostic: recorder.onDiagnostic, onSyncState: recorder.onSyncState });
const report = createSupportReport({ environment: { runtime: 'node' } });
// @ts-expect-error support report is immutable
report.events.push({});
// @ts-expect-error arbitrary runtime metadata is not accepted
createSupportReport({ environment: { token: 'hidden' } });
JSON.stringify(recorder.getReport());

const lazy = createI18n({ catalogSource, locale: lazyLocale, initialNamespaces, initialCatalogs: lazyCatalogs });
const disconnect: () => void = connectDev(lazy, { catalogSource, onSyncState });
catalogSource.subscribeSyncState?.(onSyncState);
catalogSource.getSyncState?.();
disconnect();
// @ts-expect-error lazy instances require their source handle
connectDev(lazy);

const staticSource = createStaticCatalogSource(catalogSource.readManifest(), lazyCatalogs, [
  { key: { locale: 'en', namespace: 'demo' }, load: async () => lazyCatalogs[0]! },
], { maxCachedCatalogs: 1 });
// @ts-expect-error static cache budgets are numbers
createStaticCatalogSource(catalogSource.readManifest(), lazyCatalogs, [], { maxCachedCatalogs: '1' });
staticSource.loadCatalog('en', 'demo');
// @ts-expect-error static loaders must resolve a versioned catalog outcome
createStaticCatalogSource(catalogSource.readManifest(), lazyCatalogs, [{ key: { locale: 'en', namespace: 'demo' }, load: async () => ({}) }]);

import { createRequestI18n } from 'virtual:saylo/server';
const request = createRequestI18n<{ 'demo:hello': { name: string } }>({ locale: 'en' });
request.then(instance => { instance.getServerSnapshot().t('demo:hello', { name: 'SSR' }); instance.dispose(); });
createRequestI18n({ locale: 'en-GB', fallbackLocales: ['en'] as const });
// @ts-expect-error request locale must be a string
createRequestI18n({ locale: 3 });
// @ts-expect-error request fallback locales must be strings
createRequestI18n({ locale: 'en-GB', fallbackLocales: [3] });
