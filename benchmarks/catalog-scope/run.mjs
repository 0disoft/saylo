import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createI18n } from '@0disoft/saylo-core/runtime';
import { build, version as viteVersion } from 'vite';
import saylo, { inspectKeyUsage } from '@0disoft/saylo-vite';

const directory = fileURLToPath(new URL('.', import.meta.url));
const root = await mkdtemp(path.join(directory, '.catalog-scope-'));
const sizes = source => ({ bytes: Buffer.byteLength(source), gzipBytes: gzipSync(source).length });
const sum = chunks => chunks.map(chunk => sizes(chunk.code)).reduce((result, chunk) => ({
  bytes: result.bytes + chunk.bytes, gzipBytes: result.gzipBytes + chunk.gzipBytes,
}), { bytes: 0, gzipBytes: 0 });
const outputChunks = output => [output].flat().flatMap(bundle => bundle.output.filter(chunk => chunk.type === 'chunk'));
const locales = ['ko', 'en', 'ja'];
const namespaces = ['details', 'home'];
const options = { localesDir: 'locales', baseLocale: 'ko', initialLocale: 'en', timeZone: 'UTC' };
const includeKeys = { from: ['client.mjs'] };
const simulatedReadMs = 12;
const routeSamples = 20;

async function measureRoutePrefetch({ catalogSource, initialCatalogs, initialLocale, initialNamespaces, routeScope }) {
  const route = '/details';
  const cold = [], warm = [];
  const createRouteClient = beforeRead => createI18n({ initialCatalogs, locale: initialLocale, initialNamespaces,
    catalogSource: {
      readManifest: () => catalogSource.readManifest(),
      async loadCatalog(locale, namespace, signal) {
        await beforeRead();
        signal?.throwIfAborted();
        return catalogSource.loadCatalog(locale, namespace, signal);
      },
    },
  });
  for (let sample = 0; sample < routeSamples; sample++) {
    for (const prefetch of sample % 2 ? [true, false] : [false, true]) {
      let requests = 0;
      const instance = createRouteClient(async () => {
        requests++;
        await new Promise(resolve => setTimeout(resolve, simulatedReadMs));
      });
      try {
        const initial = instance.getSnapshot();
        const namespaces = routeScope(route);
        assert.equal(requests, 0, 'Opening the first route starts no speculative reads');
        if (prefetch) await instance.prefetchNamespaces(namespaces);
        assert.equal(instance.getSnapshot(), initial);
        const readsBeforeNavigation = requests;
        const start = performance.now();
        await instance.setNamespaces(namespaces);
        assert.equal(instance.t('details:heading'), 'ko details');
        const firstTranslationMs = performance.now() - start;
        const readsDuringNavigation = requests - readsBeforeNavigation;
        assert.equal(readsBeforeNavigation, prefetch ? 2 : 0);
        assert.equal(readsDuringNavigation, prefetch ? 0 : 2);
        (prefetch ? warm : cold).push(firstTranslationMs);
      } finally { instance.dispose(); }
    }
  }

  const instance = createRouteClient(() => new Promise(resolve => setTimeout(resolve, simulatedReadMs)));
  try {
    const initial = instance.getSnapshot();
    const controller = new AbortController();
    const rejected = assert.rejects(instance.prefetchNamespaces(routeScope(route), { signal: controller.signal }), { code: 'ABORTED' });
    await Promise.resolve();
    controller.abort();
    await rejected;
    assert.equal(instance.getSnapshot(), initial);
  } finally { instance.dispose(); }

  const p95 = values => Number(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(2));
  return { samplesPerScenario: routeSamples, simulatedReadMs, idleReads: 0, cancellationPreservedSnapshot: true,
    cold: { readsBeforeNavigation: 0, readsDuringNavigation: 2, firstTranslationP95Ms: p95(cold) },
    warm: { readsBeforeNavigation: 2, readsDuringNavigation: 0, firstTranslationP95Ms: p95(warm) } };
}

try {
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  for (const locale of locales) {
    await mkdir(path.join(root, 'locales', locale), { recursive: true });
    for (const namespace of namespaces) {
      const catalog = { heading: `${locale} ${namespace}` };
      for (let index = 0; index < 100; index++) {
        catalog[`spare${index}`] = createHash('sha256').update(`${locale}:${namespace}:${index}`).digest('hex');
      }
      if (locale === 'en' && namespace === 'details') delete catalog.heading;
      await writeFile(path.join(root, 'locales', locale, `${namespace}.json`), JSON.stringify(catalog));
    }
  }
  const clientSource = `
import { createI18n } from '@0disoft/saylo-core/runtime';
import { catalogSource, initialCatalogs, initialLocale, initialNamespaces } from 'virtual:saylo/lazy';
export const instance = createI18n({ catalogSource, initialCatalogs, locale: initialLocale, initialNamespaces });
export const home = () => instance.t('home:heading');
export const details = () => instance.t('details:heading');
`;
  await writeFile(path.join(root, 'client.mjs'), clientSource);
  const serverSource = `
import { serializeBootSnapshot } from '@0disoft/saylo-core/runtime';
import { catalogSource, createRequestI18n } from 'virtual:saylo/server';
export async function boot(route) {
  const instance = await createRequestI18n(scope(route));
  try { return serializeBootSnapshot(instance.getBootSnapshot()); }
  finally { instance.dispose(); }
}
`;

  const selection = await inspectKeyUsage({ ...options, root, includeKeys });
  assert.equal(selection.blocked, false);
  assert.deepEqual(selection.selectedKeys, ['details:heading', 'home:heading']);
  const variants = [
    { name: 'all-keys-all-namespaces', config: {} },
    { name: 'selected-keys-all-namespaces', config: { includeKeys } },
    { name: 'selected-keys-home-namespace', config: { includeKeys, initialNamespaces: ['home'] } },
    { name: 'selected-keys-shared-route-scope', config: { includeKeys, initialNamespaces: ['home'],
      routeCatalogScopes: { shared: ['home'], routes: { '/details': ['details'] } } } },
  ];
  const observations = [];
  let routePrefetch;
  for (const { name, config } of variants) {
    const routed = config.routeCatalogScopes !== undefined;
    const routeImport = "import { catalogNamespacesForRoute } from 'virtual:saylo/route-catalog-scopes';\n";
    await writeFile(path.join(root, 'client.mjs'), clientSource + (routed ? routeImport + `
export const routeScope = (id) => catalogNamespacesForRoute(id, instance.getSnapshot().availableNamespaces);
export { catalogSource, initialCatalogs, initialLocale, initialNamespaces };
` : ''));
    await writeFile(path.join(root, 'server.mjs'), serverSource + (routed ? routeImport +
      'const scope = (id) => ({ initialNamespaces: catalogNamespacesForRoute(id, catalogSource.readManifest().availableNamespaces) });\n'
      : 'const scope = () => undefined;\n'));
    let inlineSource;
    const capture = { name: 'catalog-scope-benchmark', transform(code, id) {
      if (id === '\0virtual:saylo/lazy') inlineSource = code.match(/^export const initialCatalogs = (.+);$/m)?.[1];
    } };
    const bundle = (entry, plugins = []) => build({ root, configFile: false, logLevel: 'silent',
      plugins: [saylo({ ...options, ...config }), ...plugins], build: { target: 'esnext',
        outDir: path.join(root, name, entry), ...(entry === 'server' ? { ssr: path.join(root, 'server.mjs') }
          : { lib: { entry: path.join(root, 'client.mjs'), formats: ['es'] } }) } });
    const client = await bundle('client', [capture]);
    const server = await bundle('server');
    assert.ok(inlineSource, 'Missing generated inline catalog expression');
    const chunks = outputChunks(client);
    const entry = chunks.find(chunk => chunk.isEntry);
    const files = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
    const initial = new Set();
    function collectStatic(chunk) {
      if (!chunk || initial.has(chunk)) return;
      initial.add(chunk);
      for (const imported of chunk.imports) collectStatic(files.get(imported));
    }
    collectStatic(entry);
    const lazy = chunks.filter(chunk => !initial.has(chunk) &&
      chunk.moduleIds.some(id => id.includes('virtual:saylo/catalog/')));
    assert.ok(lazy.length > 0, 'Expected separate lazy catalog chunks');
    const loadEntry = (kind, file) => import(pathToFileURL(path.join(root, name, kind, file)));
    const clientEntry = await loadEntry('client', entry.fileName);
    const { instance, home, details, routeScope } = clientEntry;
    const expected = config.initialNamespaces ?? namespaces;
    try {
      assert.deepEqual(instance.getSnapshot().loadedNamespaces, expected);
      assert.equal(home(), 'en home');
      if (expected.length === 1) assert.throws(() => details(), { name: 'NamespaceNotLoadedError' });
      if (routed) {
        assert.deepEqual(routeScope('/'), expected);
        const transitions = ['/details', '/', '/details'].map(route => instance.setNamespaces(routeScope(route)));
        assert.equal((await Promise.allSettled(transitions)).at(-1).status, 'fulfilled');
      } else await instance.setNamespaces(namespaces);
      assert.equal(details(), 'ko details');
      await instance.setLocale('ja');
      assert.equal(details(), 'ja details');
    } finally { instance.dispose(); }
    if (routed) routePrefetch = await measureRoutePrefetch(clientEntry);
    const { boot } = await loadEntry('server', outputChunks(server).find(chunk => chunk.isEntry).fileName);
    const serialized = await boot('/');
    assert.deepEqual(JSON.parse(serialized).loadedNamespaces, expected);
    const routeBoot = routed ? await boot('/details') : undefined;
    if (routed) assert.deepEqual(JSON.parse(routeBoot).loadedNamespaces, namespaces);
    observations.push({ name, initialNamespaces: expected, generatedInlineCatalogExpression: sizes(inlineSource),
      emittedInitialJs: { chunks: initial.size, ...sum([...initial]) },
      emittedLazyCatalogJs: { chunks: lazy.length, ...sum(lazy) }, serializedSsrBoot: sizes(serialized),
      ...(routeBoot === undefined ? {} : { serializedDetailsSsrBoot: sizes(routeBoot) }) });
  }
  const [full, selected, scoped, routed] = observations;
  for (const metric of ['generatedInlineCatalogExpression', 'emittedInitialJs', 'serializedSsrBoot']) {
    assert.ok(full[metric].bytes > selected[metric].bytes);
    assert.ok(selected[metric].bytes > scoped[metric].bytes);
  }
  assert.ok(scoped.emittedLazyCatalogJs.chunks > selected.emittedLazyCatalogJs.chunks);
  assert.ok(routed.generatedInlineCatalogExpression.bytes < selected.generatedInlineCatalogExpression.bytes);
  assert.ok(routed.serializedSsrBoot.bytes < routed.serializedDetailsSsrBoot.bytes);
  console.log(JSON.stringify({ schema: 'saylo-catalog-scope-benchmark-v1', node: process.version, vite: viteVersion,
    fixture: { locales, namespaces, unusedKeysPerNamespace: 100, selectedKeys: selection.selectedKeys },
    measurement: 'Inline is the generated catalog expression before bundling. Initial JS is the complete emitted static-entry graph. Lazy JS totals emitted dynamic catalog chunks, including chunks not reached on the first screen. Gzip is computed separately for each expression, asset or SSR boot string. SSR boot excludes enclosing HTML and framework data.',
    observations, routePrefetch }, null, 2));
} finally {
  assert.equal(path.dirname(path.resolve(root)), path.resolve(directory));
  assert.ok(path.basename(root).startsWith('.catalog-scope-'));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
