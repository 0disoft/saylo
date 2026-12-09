import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Build core first. Pass another build's index.js to measure it with the same fixture.
// node --expose-gc benchmarks/lazy-refresh.mjs [core/index.js] [samples=100]
const entry = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2]))
  : new URL('../packages/core/dist/index.js', import.meta.url);
const samples = Number(process.argv[3] ?? 100), warmup = 20;
assert.ok(Number.isSafeInteger(samples) && samples > 0, 'Expected a positive sample count.');
const { createBaseSchema, createI18n, parseCatalog, validateCatalogManifest } = await import(entry.href);
const locales = ['en', 'fr', 'ko'], namespaces = Array.from({ length: 16 }, (_, index) => `section${index}`).sort();
const messagesPerCatalog = 1000;
const key = 'section0:msg0';
const sourceText = locale => JSON.stringify(Object.fromEntries(Array.from({ length: messagesPerCatalog }, (_, index) =>
  [`msg${index}`, `${locale} message ${index} for a multilingual content page`])));
const texts = new Map(locales.map(locale => [locale, sourceText(locale)]));

async function measure(edit) {
  const initial = namespaces.flatMap(namespace => {
    const base = parseCatalog(texts.get('ko'), { locale: 'ko', namespace });
    const namespaceSchemaFingerprint = createBaseSchema(base).fingerprint;
    return locales.map(locale => ({ key: { locale, namespace }, status: 'present',
      catalogVersion: 1, namespaceSchemaFingerprint, sessionId: 'benchmark',
      catalog: locale === 'ko' ? base : parseCatalog(texts.get(locale), { locale, namespace }) }));
  });
  let outcomes = initial;
  const edited = initial.findIndex(item => item.key.namespace === 'section0' && item.key.locale === 'fr');
  const manifestFor = registryRevision => validateCatalogManifest({ sessionId: 'benchmark', registryRevision, baseLocale: 'ko',
    availableLocales: locales, availableNamespaces: namespaces,
    catalogs: outcomes.map(({ catalog, sessionId, ...metadata }) => metadata) });
  let manifest = manifestFor(1), loads = 0, notifications = 0;
  const source = { readManifest: () => manifest, async loadCatalog(locale, namespace) {
    loads++;
    return outcomes.find(item => item.key.locale === locale && item.key.namespace === namespace);
  } };
  const i18n = createI18n({ catalogSource: source, locale: 'fr', fallbackLocales: ['en'],
    initialNamespaces: namespaces, initialCatalogs: initial });
  const before = i18n.getSnapshot();
  const original = before.t(key);
  i18n.subscribe(() => { notifications++; });
  try {
    const durations = [];
    for (let index = 0; index < warmup + samples; index++) {
      let expected = original;
      if (edit) {
        expected = `fr revised message ${String(index).padStart(8, '0')}`;
        const previous = outcomes[edited];
        const catalog = parseCatalog(texts.get('fr').replace(original, expected), previous.key, previous.catalog);
        const catalogVersion = index + 2;
        outcomes = [...outcomes];
        outcomes[edited] = { ...previous, catalog, catalogVersion };
        manifest = manifestFor(catalogVersion);
      }
      const start = performance.now();
      await i18n.refresh();
      const elapsed = performance.now() - start;
      assert.equal(i18n.t(key), expected);
      if (index >= warmup) durations.push(elapsed);
    }
    assert.equal(before.t(key), original);
    assert.equal(notifications, edit ? warmup + samples : 0);
    assert.equal(loads, notifications);
    if (!edit) assert.equal(i18n.getSnapshot(), before);
    durations.sort((a, b) => a - b);
    globalThis.gc?.();
    return { medianMs: durations[Math.ceil(samples * .5) - 1], p95Ms: durations[Math.ceil(samples * .95) - 1],
      ...(globalThis.gc ? { processHeapUsedAfterGcBytes: process.memoryUsage().heapUsed } : {}) };
  } finally { i18n.dispose(); }
}

console.log(JSON.stringify({ node: process.version, namespaces: namespaces.length, locales: locales.length,
  messagesPerCatalog, samples, warmup, unchanged: await measure(false), edit: await measure(true) }, null, 2));
