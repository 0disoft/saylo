import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventListeners } from 'node:events';
import { I18nDisposedError, UnknownMessageError, createBaseSchema, createBootSnapshot, createI18n, createRevisionI18n, createServerI18n,
  decodeBootSnapshot, parseCatalog, serializeBootSnapshot, validateCatalogManifest } from '@0disoft/saylo-core';
import { decodeRevisionBootSnapshot, prepareRequestBoot, prepareRequestI18n, serializeRevisionBootSnapshot } from '@0disoft/saylo-core/runtime';
import { validateBootSnapshot } from '../dist/boot.js';
import { freeze } from '../dist/diagnostics.js';
import { scheduler } from '../../../scripts/test/helpers/scheduler.mjs';

function retrySource(t, alwaysStale) {
  const clock = scheduler(), retryStarted = Promise.withResolvers();
  const namespaces = Array.from({ length: 8 }, (_, i) => `n${i}`);
  const catalogs = new Map(namespaces.map(namespace => [namespace,
    parseCatalog('{"title":"ready"}', { locale: 'ko', namespace })]));
  let revision = 0, attemptVersion = 0, active = 0, peak = 0, starts = 0;
  const held = [];
  const outcome = (namespace, version) => ({ sessionId: 'retry-source', status: 'present',
    key: { locale: 'ko', namespace }, catalogVersion: version + 1,
    namespaceSchemaFingerprint: createBaseSchema(catalogs.get(namespace)).fingerprint, catalog: catalogs.get(namespace) });
  const source = {
    readManifest() {
      attemptVersion = revision;
      return { sessionId: 'retry-source', registryRevision: revision, baseLocale: 'ko',
        availableLocales: ['ko'], availableNamespaces: namespaces,
        catalogs: namespaces.map(namespace => {
          const { catalog, sessionId, ...metadata } = outcome(namespace, revision);
          return metadata;
        }) };
    },
    loadCatalog(_locale, namespace, signal) {
      active++; starts++; peak = Math.max(peak, active);
      let work;
      if (namespace === 'n0' && (alwaysStale || revision === 0)) {
        revision++;
        work = Promise.resolve(outcome(namespace, revision));
      } else if (alwaysStale || attemptVersion === 0) {
        const deferred = Promise.withResolvers();
        held.push({ ...deferred, signal, outcome: outcome(namespace, attemptVersion) });
        work = deferred.promise; // Models an I/O operation that ignores abort.
      } else {
        if (namespace === 'n0') retryStarted.resolve();
        work = Promise.resolve(outcome(namespace, revision));
      }
      return work.finally(() => { active--; });
    },
  };
  const release = async () => {
    for (const call of held) call.resolve(call.outcome);
    await new Promise(resolve => setImmediate(resolve));
  };
  t.after(release);
  return { source, namespaces, clock, held, retryStarted, release,
    peak: () => peak, active: () => active, starts: () => starts };
}

test('SSR stale retries share one physical I/O limit even when sources ignore abort', async t => {
  const f = retrySource(t, true);
  const preparing = createServerI18n({ catalogSource: f.source, locale: 'ko', initialNamespaces: f.namespaces,
    schedule: f.clock.schedule, requestTimeoutMs: 100 }).then(() => assert.fail('SSR must reject'), error => error);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.peak(), 8, 'retrying must not create a new physical I/O budget');
  assert.equal(f.starts(), 10);
  f.clock.tick(100); // Exhausted physical slots must time out rather than admit more I/O.
  assert.equal((await preparing).code, 'TIMEOUT');
  assert.equal(f.clock.size, 0);
  assert.ok(f.held.every(call => call.signal.aborted));
  await f.release();
  assert.equal(f.active(), 0);
});

test('SSR abort removes queued retries without starting more physical I/O', async t => {
  const f = retrySource(t, true), controller = new AbortController();
  const preparing = assert.rejects(createServerI18n({ catalogSource: f.source, locale: 'ko', initialNamespaces: f.namespaces,
    signal: controller.signal, schedule: f.clock.schedule, requestTimeoutMs: 100 }), { code: 'ABORTED', cause: 'http closed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.peak(), 8);
  const starts = f.starts();
  controller.abort('http closed');
  await preparing;
  assert.equal(f.clock.size, 0);
  assert.ok(f.held.every(call => call.signal.aborted));
  await f.release();
  assert.equal(f.starts(), starts);
  assert.equal(f.active(), 0);
});

test('SSR retries recover after obsolete I/O settles and publish only the new version', async t => {
  const f = retrySource(t, false);
  const preparing = createServerI18n({ catalogSource: f.source, locale: 'ko', initialNamespaces: f.namespaces,
    maxCachedCatalogs: 0, schedule: f.clock.schedule, requestTimeoutMs: 100 });
  await f.retryStarted.promise;
  assert.equal(f.peak(), 8);
  assert.ok(f.held.every(call => call.signal.aborted));
  await f.release();
  const instance = await preparing;
  t.after(() => instance.dispose());
  assert.equal(f.active(), 0);
  assert.equal(f.peak(), 8);
  assert.equal(f.starts(), 16);
  assert.equal(f.clock.size, 0);
  const boot = instance.getBootSnapshot();
  assert.equal(boot.manifest.registryRevision, 1);
  assert.ok(boot.catalogOutcomes.every(outcome => outcome.catalogVersion === 2));
  assert.equal(instance.t('n7:title'), 'ready');
});

function fixture() {
  const parse = (locale, namespace, messages) => parseCatalog(JSON.stringify(messages), { locale, namespace, sourceName: `${locale}/${namespace}.json` });
  const records = [parse('ko', 'demo', { title: '</script><script>bad</script>\u2028\u2029', parent: '기준 부모', when: '{at, date, short}', '__proto__.title': 'literal' }),
    parse('en', 'demo', { title: 'English', parent: 'English parent' }), parse('en-GB', 'demo', { title: 'British' }),
    parse('ko', 'help', { title: '도움말' })];
  let revision = 0;
  const manifest = () => ({ sessionId: 'server', registryRevision: revision, baseLocale: 'ko',
    availableLocales: ['en', 'en-GB', 'ko'], availableNamespaces: ['demo', 'help'], catalogs: records.map(c => ({
      key: { locale: c.locale, namespace: c.namespace }, status: 'present', catalogVersion: c.namespace === 'demo' ? revision + 1 : 1,
      namespaceSchemaFingerprint: createBaseSchema(records.find(b => b.locale === 'ko' && b.namespace === c.namespace)).fingerprint,
    })) });
  const outcome = (locale, namespace) => {
    const meta = manifest().catalogs.find(m => m.key.locale === locale && m.key.namespace === namespace);
    return meta ? { ...meta, sessionId: 'server', catalog: records.find(c => c.locale === locale && c.namespace === namespace) }
      : { status: 'missing', sessionId: 'server', key: { locale, namespace }, catalogVersion: 0 };
  };
  const source = { readManifest: manifest, loadCatalog: async (locale, namespace) => outcome(locale, namespace) };
  const create = (locale = 'en') => createI18n({ catalogSource: source, locale, initialNamespaces: ['demo', 'help'], timeZone: 'Asia/Seoul',
    initialCatalogs: ['demo', 'help'].flatMap(n => [...new Set(['ko', locale])].map(l => outcome(l, n))) });
  return { source, create, outcome, change() { records[0] = parse('ko', 'demo', { title: '최신 문구', when: '{at, date, short}', '__proto__.title': 'literal' }); revision++; } };
}

function heldPreparation() {
  const f = fixture(), gate = Promise.withResolvers(), started = Promise.withResolvers();
  const source = { readManifest: f.source.readManifest, loadCatalog: async (locale, namespace) => {
    started.resolve();
    await gate.promise;
    return f.outcome(locale, namespace);
  } };
  return { source, gate, started };
}

test('request preparation isolates locale, route and lifetime for concurrent callers', async t => {
  const { source } = fixture();
  const calls = [];
  const options = { catalogSource: source, catalogNamespacesForRoute(route, available) {
    assert.deepEqual(available, ['demo', 'help']);
    return route === '/help' ? ['demo', 'help'] : ['demo'];
  }, async createServer(scope) {
    const instance = await createServerI18n({ ...scope, timeZone: 'Asia/Seoul' });
    t.after(() => instance.dispose());
    instance.onDispose(() => calls.push(scope.locale));
    return instance;
  } };
  const [home, help] = await Promise.all([
    prepareRequestI18n({ ...options, routeId: '/', locale: { candidates: ['en-GB'], acceptLanguage: 'ko' } }),
    prepareRequestBoot({ ...options, routeId: '/help', locale: { candidates: ['unknown_locale'], acceptLanguage: 'ko' } }),
  ]);
  assert.equal(home.format, 'snapshot');
  assert.equal(home.locale, 'en-GB');
  assert.deepEqual(decodeBootSnapshot(home.boot).loadedNamespaces, ['demo']);
  assert.equal(home.instance.t('demo:title'), 'British');
  assert.deepEqual(Object.keys(help).sort(), ['boot', 'format', 'locale']);
  assert.equal(help.locale, 'ko');
  assert.equal(help.format, 'snapshot');
  const boot = decodeBootSnapshot(help.boot);
  assert.equal(boot.timeZone, 'Asia/Seoul');
  assert.deepEqual(boot.loadedNamespaces, ['demo', 'help']);
  assert.ok(!help.boot.includes('<'));
  assert.deepEqual(calls, ['ko']);
  home.dispose();
  home.dispose();
  assert.deepEqual(calls, ['ko', 'en-GB']);
  await assert.rejects(home.instance.refresh(), I18nDisposedError);
});

test('request boot keeps revisions pinned and the opened namespace scope exact', async t => {
  const { source } = fixture();
  const releaseId = 'a'.repeat(64), contractId = 'b'.repeat(64), sessionId = releaseId + ':' + contractId;
  const scopedSource = names => ({
    readManifest() {
      const manifest = source.readManifest();
      return { ...manifest, sessionId, availableNamespaces: names, catalogs: manifest.catalogs.filter(row => names.includes(row.key.namespace)) };
    },
    async loadCatalog(locale, namespace, signal) { return { ...await source.loadCatalog(locale, namespace, signal), sessionId }; },
  });
  const scopes = [];
  const revision = { releaseId, contractId, namespaces: ['demo', 'help'], async openScope(names) {
    scopes.push(names);
    return scopedSource(names);
  } };
  const options = { revision, locale: { candidates: ['en'] }, catalogNamespacesForRoute: () => ['demo'] };
  await assert.rejects(prepareRequestBoot({ ...options, catalogSource: source }), { code: 'CATALOG_REVISION_SCOPE' });
  assert.deepEqual(scopes, []);
  const prepared = await prepareRequestBoot({ ...options, catalogSource: scopedSource(revision.namespaces) });
  assert.equal(prepared.format, 'revision');
  assert.equal(prepared.locale, 'en');
  assert.deepEqual(scopes, [['demo']]);
  const parse = t.mock.method(JSON, 'parse');
  const boot = decodeRevisionBootSnapshot(prepared.boot);
  assert.deepEqual(parse.mock.calls.map(call => call.arguments[0]), [prepared.boot]);
  parse.mock.restore();
  assert.equal(boot.releaseId, releaseId);
  assert.equal(boot.contractId, contractId);
  assert.deepEqual(boot.namespaces, ['demo', 'help']);
  assert.deepEqual(boot.snapshot.loadedNamespaces, ['demo']);
  const serialized = JSON.parse(prepared.boot);
  const legacySnapshot = serializeBootSnapshot(boot.snapshot);
  const legacy = decodeRevisionBootSnapshot(JSON.stringify({ ...serialized, snapshot: JSON.parse(legacySnapshot) }));
  assert.deepEqual(legacy.snapshot, decodeBootSnapshot(legacySnapshot));
  assert.equal(serializeRevisionBootSnapshot(legacy), prepared.boot);
  for (const namespaces of [['demo', 'demo'], ['demo', '../help'], ['help']])
    assert.throws(() => decodeRevisionBootSnapshot(JSON.stringify({ ...serialized, namespaces })), { code: 'INVALID_REVISION_BOOT' });

  const fixedRevision = { ...revision, namespaces: Object.freeze(['help', 'demo']) };
  const first = await createRevisionI18n({ revision: fixedRevision, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => first.dispose());
  const second = await createRevisionI18n({ revision: fixedRevision, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => second.dispose());
  assert.equal(second.getNamespaces(), first.getNamespaces());
  assert.equal(second.getRevisionBootSnapshot().namespaces, first.getNamespaces());
  assert.equal(serializeRevisionBootSnapshot(second.getRevisionBootSnapshot()), prepared.boot);

  const mutable = ['demo', 'help'];
  assert.equal(serializeRevisionBootSnapshot({ ...boot, namespaces: mutable }), prepared.boot);
  mutable[1] = 'demo';
  assert.throws(() => serializeRevisionBootSnapshot({ ...boot, namespaces: mutable }), /unique namespaces/);

  let extra = 'help';
  const accessor = ['demo', 'help'];
  Object.defineProperty(accessor, 1, { get: () => extra });
  Object.freeze(accessor);
  assert.equal(serializeRevisionBootSnapshot({ ...boot, namespaces: accessor }), prepared.boot);
  extra = '<extension>';
  const changed = serializeRevisionBootSnapshot({ ...boot, namespaces: accessor });
  assert.ok(changed.includes('\\u003cextension>'));
  assert.deepEqual(JSON.parse(changed).namespaces, ['<extension>', 'demo']);
});

test('warm SSR reuses the frozen directory index and still rejects invalid scopes and retired rows', async t => {
  const { source } = fixture();
  const releaseId = 'a'.repeat(64), contractId = 'b'.repeat(64), sessionId = releaseId + ':' + contractId;
  let reads = 0;
  const namespaces = new Proxy(Object.freeze(['help', 'demo']), {
    get(target, key, receiver) {
      if (key === '0' || key === '1') reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const manifest = source.readManifest();
  const catalogs = manifest.catalogs.filter(row => row.key.namespace === 'demo');
  const revision = { releaseId, contractId, namespaces, async openScope(names) {
    return {
      readManifest: () => ({ ...manifest, sessionId, availableNamespaces: names, catalogs }),
      async loadCatalog(...args) { return { ...await source.loadCatalog(...args), sessionId }; },
    };
  } };
  const create = (directory, initialNamespaces = ['demo']) =>
    createRevisionI18n({ revision: { ...revision, namespaces: directory }, locale: 'en', initialNamespaces });
  const warm = await create(namespaces);
  t.after(() => warm.dispose());
  reads = 0;
  const next = await create(namespaces);
  t.after(() => next.dispose());
  assert.equal(reads, 0, 'A second request should not scan the frozen directory');
  assert.equal(serializeRevisionBootSnapshot(next.getRevisionBootSnapshot()),
    serializeRevisionBootSnapshot(warm.getRevisionBootSnapshot()));
  for (const invalid of [['unknown'], ['demo', 'demo'], ['../demo']]) {
    await assert.rejects(create(namespaces, invalid), RangeError);
    await assert.rejects(next.setNamespaces(invalid), RangeError);
    await assert.rejects(next.prefetchNamespaces(invalid), RangeError);
  }
  await assert.rejects(next.loadNamespace('unknown'), RangeError);

  const mutable = ['demo', 'help'];
  (await create(mutable)).dispose();
  mutable[0] = 'other';
  await assert.rejects(create(mutable), RangeError);
  let last = 'help';
  const custom = Object.freeze(Object.assign(['demo', 'help'], {
    *[Symbol.iterator]() { yield 'demo'; yield last; },
  }));
  (await create(custom)).dispose();
  last = 'other';
  const changed = await create(custom);
  t.after(() => changed.dispose());
  assert.deepEqual(changed.getNamespaces(), ['demo', 'other']);

  catalogs.push({ key: { locale: 'en', namespace: 'retired' }, status: 'missing', catalogVersion: 1 });
  await assert.rejects(create(namespaces), { code: 'CATALOG_REVISION_SCOPE' });
});

test('a pre-aborted revision scope replacement leaves the pending selection intact', async t => {
  const { source } = fixture();
  const releaseId = 'a'.repeat(64), contractId = 'b'.repeat(64), sessionId = releaseId + ':' + contractId;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const revision = { releaseId, contractId, namespaces: ['demo', 'help'], async openScope(names) {
    if (names.includes('help')) {
      started.resolve();
      await release.promise;
    }
    return {
      readManifest() {
        const manifest = source.readManifest();
        return { ...manifest, sessionId, availableNamespaces: names,
          catalogs: manifest.catalogs.filter(row => names.includes(row.key.namespace)) };
      },
      async loadCatalog(locale, namespace, signal) { return { ...await source.loadCatalog(locale, namespace, signal), sessionId }; },
    };
  } };
  const instance = await createRevisionI18n({ revision, locale: 'en', initialNamespaces: ['demo'] });
  t.after(() => instance.dispose());
  const pending = instance.setNamespaces(['help']);
  try {
    await started.promise;
    const reason = new Error('Already cancelled');
    await assert.rejects(instance.setNamespaces(['demo'], { signal: AbortSignal.abort(reason) }), error => error === reason);
  } finally {
    release.resolve();
    await pending;
  }
  assert.deepEqual(instance.getSnapshot().loadedNamespaces, ['help']);
  assert.equal(instance.t('help:title'), '도움말');
});

test('opening a large revision scope validates the combined manifest without rebuilding after every namespace', async t => {
  const releaseId = 'a'.repeat(64), contractId = 'b'.repeat(64), sessionId = releaseId + ':' + contractId;
  const namespaces = Array.from({ length: 64 }, (_, index) => 'section' + String(index).padStart(2, '0'));
  let active = 0, peak = 0;
  const sources = new Map(namespaces.map(namespace => {
    const key = { locale: 'en', namespace };
    const catalog = parseCatalog(JSON.stringify({ title: namespace }), key);
    const metadata = { key, status: 'present', catalogVersion: 1, namespaceSchemaFingerprint: createBaseSchema(catalog).fingerprint };
    const manifest = validateCatalogManifest({ sessionId, registryRevision: 0, baseLocale: 'en',
      availableLocales: ['en'], availableNamespaces: [namespace], catalogs: [metadata] });
    return [namespace, { readManifest: () => manifest, async loadCatalog() { return { ...metadata, sessionId, catalog }; } }];
  }));
  const opened = [];
  const revision = { releaseId, contractId, namespaces, async openScope([namespace]) {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    opened.push(namespace);
    return sources.get(namespace);
  } };
  const instance = await createRevisionI18n({ revision, locale: 'en', initialNamespaces: namespaces.slice(0, 1) });
  t.after(() => instance.dispose());
  const canonicalize = t.mock.method(Intl, 'getCanonicalLocales');
  await instance.setNamespaces([...namespaces].reverse());
  assert.ok(canonicalize.mock.callCount() <= namespaces.length * 6, 'Manifest validation work must scale with the final scope.');
  assert.equal(peak, 8);
  assert.deepEqual(opened, namespaces);
  const boot = instance.getRevisionBootSnapshot().snapshot;
  assert.deepEqual(boot.loadedNamespaces, namespaces);
  assert.equal(boot.manifest.registryRevision, namespaces.length - 1);
  assert.equal(boot.manifest.catalogs.length, namespaces.length);
  assert.equal(instance.t(namespaces.at(-1) + ':title'), namespaces.at(-1));
  await instance.setNamespaces(namespaces.slice(0, 1));
  await instance.setNamespaces(namespaces);
  assert.deepEqual(opened, namespaces);
  assert.equal(instance.getRevisionBootSnapshot().snapshot.manifest.registryRevision, boot.manifest.registryRevision);

  const limited = await createRevisionI18n({ revision, locale: 'en', scopeConcurrency: 1, initialNamespaces: [namespaces[0]] });
  t.after(() => limited.dispose());
  opened.length = 0;
  const controller = new AbortController();
  const cancelled = assert.rejects(limited.prefetchNamespaces(namespaces.slice(1), { signal: controller.signal }), { name: 'AbortError' });
  const selected = limited.setNamespaces([namespaces[4]]);
  controller.abort();
  await Promise.all([cancelled, selected]);
  await limited.setNamespaces([namespaces[2]]);
  assert.deepEqual(opened, [namespaces[4], namespaces[2]]);
  assert.equal(limited.t(namespaces[2] + ':title'), namespaces[2]);
});

test('request preparation cancels before loading and owns cleanup after a factory succeeds', async t => {
  const { source } = fixture();
  const controller = new AbortController();
  const options = { catalogSource: source, catalogNamespacesForRoute: () => ['demo'] };
  const disposed = t.mock.fn();
  const createServer = t.mock.fn(async scope => {
    const instance = await createServerI18n(scope);
    return { ...instance, getBootSnapshot() { throw new Error('boot unavailable'); }, dispose() { disposed(); instance.dispose(); } };
  });
  controller.abort('client left');
  await assert.rejects(prepareRequestI18n({ ...options, createServer, signal: controller.signal }), { code: 'ABORTED', cause: 'client left' });
  assert.equal(createServer.mock.callCount(), 0);
  await assert.rejects(prepareRequestI18n({ ...options, createServer }), /boot unavailable/);
  assert.equal(disposed.mock.callCount(), 1);
});

test('SSR pins the requested namespaces before awaiting caller-owned I/O', async t => {
  const f = heldPreparation(), namespaces = ['demo'];
  t.after(() => f.gate.resolve());
  const preparing = createServerI18n({ catalogSource: f.source, locale: 'en', initialNamespaces: namespaces });
  await f.started.promise;
  namespaces.splice(0, 1, 'help');
  f.gate.resolve();
  const instance = await preparing;
  t.after(() => instance.dispose());
  assert.deepEqual(instance.getSnapshot().loadedNamespaces, ['demo']);
  assert.deepEqual(instance.getBootSnapshot().loadedNamespaces, ['demo']);
  assert.equal(instance.t('demo:title'), 'English');
  assert.deepEqual(namespaces, ['help'], 'The caller still owns its array');
});

test('SSR cleans up the original abort signal when the caller reuses its options object', async t => {
  const f = heldPreparation(), original = new AbortController(), replacement = new AbortController();
  t.after(() => { f.gate.resolve(); original.abort(); replacement.abort(); });
  const options = { catalogSource: f.source, locale: 'en', initialNamespaces: ['demo'], signal: original.signal };
  const preparing = createServerI18n(options);
  await f.started.promise;
  options.signal = replacement.signal;
  f.gate.resolve();
  const instance = await preparing;
  t.after(() => instance.dispose());
  const unrelatedListeners = getEventListeners(replacement.signal, 'abort').length;
  instance.dispose();
  assert.equal(getEventListeners(original.signal, 'abort').length, 0, 'No SSR listener may remain after disposal');
  assert.equal(unrelatedListeners, 0, 'The instance must not adopt another request signal');
});

test('SSR cancellation keeps the original request reason after options reuse', async t => {
  const f = heldPreparation(), original = new AbortController(), replacement = new AbortController(), clock = scheduler();
  t.after(() => { f.gate.resolve(); original.abort(); replacement.abort(); });
  const options = { catalogSource: f.source, locale: 'en', initialNamespaces: ['demo'], signal: original.signal, schedule: clock.schedule };
  const preparing = assert.rejects(createServerI18n(options), { code: 'ABORTED', cause: 'original request closed' });
  await f.started.promise;
  options.signal = replacement.signal;
  replacement.abort('another request closed');
  original.abort('original request closed');
  await preparing;
  assert.equal(getEventListeners(original.signal, 'abort').length, 0);
  assert.equal(getEventListeners(replacement.signal, 'abort').length, 0);
  assert.equal(clock.size, 0);
});

test('SSR retains its original catalog source and scheduler after preparation', async t => {
  for (const field of ['catalogSource', 'schedule']) await t.test(field, async t => {
    const f = heldPreparation(), clock = scheduler();
    t.after(() => f.gate.resolve());
    const options = { catalogSource: f.source, locale: 'en', initialNamespaces: ['demo'], schedule: clock.schedule };
    const preparing = createServerI18n(options);
    await f.started.promise;
    const unexpected = () => { throw new Error(`Reused options substituted ${field}`); };
    if (field === 'catalogSource') options.catalogSource = { readManifest: unexpected, loadCatalog: unexpected };
    else options.schedule = unexpected;
    f.gate.resolve();
    const instance = await preparing;
    t.after(() => instance.dispose());
    await instance.loadNamespace('help');
    assert.equal(instance.t('help:title'), '도움말');
    assert.equal(clock.size, 0);
  });
});

test('compact boot v2 restores the canonical v1 snapshot and rejects forged metadata', t => {
  const f = fixture(), server = f.create();
  t.after(() => server.dispose());
  const original = server.getBootSnapshot(), expanded = serializeBootSnapshot(original);
  const compact = serializeBootSnapshot(original, { compact: true });
  const wire = JSON.parse(compact);
  assert.equal(wire.format, 'saylo-boot-v2');
  assert.equal(Object.hasOwn(wire, 'baseSchemas'), false);
  assert.ok(!compact.includes('<') && !compact.includes('\u2028') && !compact.includes('\u2029'));
  const decoded = decodeBootSnapshot(compact);
  assert.equal(decoded.format, 'saylo-boot-v1');
  assert.equal(serializeBootSnapshot(decoded), expanded);
  const hydrated = createI18n({ catalogSource: f.source, initialSnapshot: decoded });
  t.after(() => hydrated.dispose());
  assert.equal(hydrated.t('demo:title'), 'English');
  assert.equal(hydrated.t('help:title'), '도움말');
  for (const edit of [
    value => { value.baseSchemas = []; }, value => { value.catalogOutcomes.pop(); },
    value => { value.catalogOutcomes[0].namespaceSchemaFingerprint = 'forged'; },
    value => { value.catalogOutcomes[0].catalog.messages[0][6] = 1000; },
  ]) { const forged = JSON.parse(compact); edit(forged); assert.throws(() => decodeBootSnapshot(JSON.stringify(forged)), { code: 'INVALID_BOOT' }); }
});

test('HTML-safe boot JSON restores immutable schemas, pair stamps, fallback and fixed date formatting', t => {
  const f = fixture();
  const server = f.create();
  t.after(() => server.dispose());
  const wire = serializeBootSnapshot(server.getBootSnapshot());
  assert.ok(!wire.includes('<') && !wire.includes('\u2028') && !wire.includes('\u2029'));
  assert.ok(wire.includes('\\u003c/script>'));
  const decoded = decodeBootSnapshot(wire);
  assert.ok(Object.isFrozen(decoded.catalogOutcomes[0].catalog.messages.title.ast));
  assert.equal(decoded.baseSchemas.length, 2);
  assert.equal(decoded.catalogOutcomes.find(o => o.key.locale === 'en' && o.key.namespace === 'help').status, 'missing');
  const client = createI18n({ catalogSource: f.source, initialSnapshot: decoded });
  t.after(() => client.dispose());
  assert.equal(client.getServerSnapshot(), client.getServerSnapshot());
  assert.equal(client.getServerSnapshot(), client.getSnapshot());
  assert.equal(client.t('demo:title'), 'English');
  assert.equal(client.t('help:title'), '도움말');
  assert.equal(client.t('demo:__proto__.title'), 'literal');
  assert.equal(client.t('demo:when', { at: new Date('2026-01-01T16:00:00Z') }), server.t('demo:when', { at: new Date('2026-01-01T16:00:00Z') }));
  assert.equal(decoded.catalogOutcomes[0].catalog.sourceName, 'ko/demo.json');
});

test('boot pair and schema order do not change canonical hydration data', t => {
  const server = fixture().create();
  t.after(() => server.dispose());
  const original = serializeBootSnapshot(server.getBootSnapshot());
  const reordered = JSON.parse(original);
  reordered.catalogOutcomes.reverse();
  reordered.baseSchemas.reverse();
  reordered.loadedNamespaces.reverse();
  const decoded = decodeBootSnapshot(JSON.stringify(reordered));
  assert.equal(serializeBootSnapshot(decoded), original);
  assert.equal(decoded.catalogOutcomes.find(outcome => outcome.key.locale === 'en' && outcome.key.namespace === 'help').status, 'missing');
});

test('boot snapshot validation resolves the timezone once without constructing a translator', t => {
  const server = fixture().create();
  t.after(() => server.dispose());
  const format = t.mock.method(Intl, 'DateTimeFormat');
  let boot;
  try { boot = server.getBootSnapshot(); }
  finally { format.mock.restore(); }
  assert.equal(boot.timeZone, 'Asia/Seoul');
  assert.equal(format.mock.callCount(), 1);
});

test('SSR boot reuses its validated seed until the catalog metadata is refreshed', async t => {
  const { source } = fixture();
  let registryRevision = 0;
  const catalogSource = { ...source, readManifest: () => ({ ...source.readManifest(), registryRevision }) };
  const format = t.mock.method(Intl, 'DateTimeFormat');
  const server = await createServerI18n({ catalogSource, locale: 'en', initialNamespaces: ['demo'], timeZone: 'Asia/Seoul' });
  t.after(() => server.dispose());
  const callsAfterPreparation = format.mock.callCount();
  const initial = server.getBootSnapshot();
  assert.equal(initial.timeZone, 'Asia/Seoul');
  assert.equal(initial.manifest.registryRevision, 0);
  assert.equal(callsAfterPreparation, 2);
  assert.equal(format.mock.callCount(), callsAfterPreparation);
  format.mock.restore();

  const render = server.getSnapshot();
  registryRevision = 1;
  await server.refresh();
  assert.equal(server.getSnapshot(), render);
  assert.equal(server.getBootSnapshot().manifest.registryRevision, 1);
  assert.equal(initial.manifest.registryRevision, 0);
});

test('boot snapshot rejects incompatible catalogs from a configured fallback locale', () => {
  const f = fixture();
  const base = f.outcome('ko', 'demo');
  const selected = f.outcome('en-GB', 'demo');
  const fallback = { ...f.outcome('en', 'demo'), catalog: parseCatalog('{"title":"{unexpected}"}',
    { locale: 'en', namespace: 'demo' }) };
  assert.throws(() => createBootSnapshot({ manifest: f.source.readManifest(), locale: 'en-GB', timeZone: 'UTC',
    loadedNamespaces: ['demo'], fallbackLocales: ['en'], stateRevision: 0,
    catalogOutcomes: [fallback, selected, base] }),
  error => error.diagnostics?.some(diagnostic => diagnostic.code === 'UNKNOWN_ARGUMENT' && diagnostic.locale === 'en'));
});

test('canonical boot snapshots reuse validated identity without trusting external frozen copies', t => {
  const server = fixture().create();
  t.after(() => server.dispose());
  const boot = server.getBootSnapshot();
  assert.equal(validateBootSnapshot(boot), boot);
  const wire = serializeBootSnapshot(boot);
  const decoded = decodeBootSnapshot(wire);
  assert.notEqual(decoded, boot);
  assert.equal(validateBootSnapshot(decoded), decoded);
  assert.equal(serializeBootSnapshot(decoded), wire);
  for (const seal of [Object.freeze, freeze]) {
    const forged = JSON.parse(wire);
    forged.baseSchemas[0].keys.when = {};
    assert.throws(() => serializeBootSnapshot(seal(forged)), { code: 'INVALID_BOOT' });
  }
});

test('validating mutable boot input never caches the caller-owned identity', t => {
  const server = fixture().create();
  t.after(() => server.dispose());
  const input = JSON.parse(serializeBootSnapshot(server.getBootSnapshot()));
  const accepted = validateBootSnapshot(input);
  const expected = serializeBootSnapshot(accepted);
  assert.notEqual(accepted, input);
  assert.ok(Object.isFrozen(accepted.baseSchemas[0].keys));
  input.baseSchemas[0].fingerprint = 'forged-after-validation';
  assert.throws(() => validateBootSnapshot(input), { code: 'INVALID_BOOT' });
  assert.equal(serializeBootSnapshot(accepted), expected);
});

test('boot decode rejects omissions, duplicates, wrong stamps, schema content and version', t => {
  const server = fixture().create();
  t.after(() => server.dispose());
  const original = serializeBootSnapshot(server.getBootSnapshot());
  const corrupt = modify => { const value = JSON.parse(original); modify(value); assert.throws(() => decodeBootSnapshot(JSON.stringify(value)), { code: 'INVALID_BOOT' }); };
  corrupt(b => b.catalogOutcomes.pop());
  corrupt(b => b.catalogOutcomes.push(b.catalogOutcomes[0]));
  corrupt(b => b.catalogOutcomes[1] = b.catalogOutcomes[0]);
  corrupt(b => b.catalogOutcomes[0].sessionId = 'wrong');
  corrupt(b => b.catalogOutcomes[0].catalogVersion++);
  corrupt(b => b.baseSchemas[0].keys.when = {});
  corrupt(b => b.baseSchemas.push(b.baseSchemas[0]));
  corrupt(b => b.baseSchemas[1] = b.baseSchemas[0]);
  corrupt(b => b.baseSchemas[0] = null);
  corrupt(b => b.format = 'saylo-boot-v2');
  corrupt(b => b.timeZone = 'invalid-zone');
  corrupt(b => b.stateRevision = -1);
  corrupt(b => b.loadedNamespaces.push('demo'));
  assert.throws(() => decodeBootSnapshot('{'), { code: 'INVALID_BOOT' });
  const boot = decodeBootSnapshot(original);
  assert.throws(() => createI18n({ catalogSource: fixture().source, initialSnapshot: boot, timeZone: 'UTC' }), { code: 'INVALID_BOOT' });
});

test('request instances stay isolated and serialized scopes track committed state rather than pending intent', async t => {
  const f = fixture();
  const en = f.create();
  const ko = f.create('ko');
  t.after(() => { en.dispose(); ko.dispose(); });
  const pinned = ko.getServerSnapshot();
  const oldBoot = ko.getBootSnapshot();
  const transition = en.setLocale('ko');
  assert.equal(en.getBootSnapshot().locale, 'en');
  await transition;
  assert.equal(en.getBootSnapshot().locale, 'ko');
  assert.equal(ko.getSnapshot(), pinned);
  f.change();
  await ko.refresh();
  assert.equal(ko.getSnapshot().t('demo:title'), '최신 문구');
  assert.equal(ko.getServerSnapshot(), pinned);
  assert.equal(ko.getBootSnapshot().manifest.registryRevision, 1);
  assert.equal(oldBoot.manifest.registryRevision, 0);
  const hydrate = createI18n({ catalogSource: f.source, initialSnapshot: oldBoot });
  t.after(() => hydrate.dispose());
  assert.equal(hydrate.t('demo:title'), pinned.t('demo:title'));
  await hydrate.refresh();
  assert.equal(hydrate.t('demo:title'), '최신 문구');
  assert.equal(hydrate.getServerSnapshot().t('demo:title'), pinned.t('demo:title'));
  assert.equal(serializeBootSnapshot(hydrate.getBootSnapshot()), serializeBootSnapshot(createBootSnapshot(hydrate.getBootSnapshot())));
});

test('revision exhaustion rejects before changing committed state and preserves boot serialization', async t => {
  const f = fixture(), seed = f.create('ko'); t.after(() => seed.dispose());
  const boot = seed.getBootSnapshot();
  const instance = createI18n({ catalogSource: f.source,
    initialSnapshot: { ...boot, stateRevision: Number.MAX_SAFE_INTEGER - 1 } });
  t.after(() => instance.dispose());
  await instance.setLocale('en');
  assert.equal(instance.getSnapshot().stateRevision, Number.MAX_SAFE_INTEGER);
  await instance.refresh(); // Unchanged state does not consume a revision.
  const committed = instance.getSnapshot(), wire = serializeBootSnapshot(instance.getBootSnapshot());
  await assert.rejects(instance.setLocale('ko'), { code: 'REVISION_OVERFLOW' });
  assert.equal(instance.getSnapshot(), committed);
  assert.equal(serializeBootSnapshot(instance.getBootSnapshot()), wire);
});

test('SSR preparation aborts owned loads without disposing the shared source', async t => {
  const f = fixture(), controller = new AbortController();
  const removed = t.mock.method(controller.signal, 'removeEventListener');
  const started = Promise.withResolvers(); let captured;
  const source = { ...f.source, loadCatalog(_locale, _namespace, signal) { captured = signal; started.resolve(); return new Promise(() => {}); } };
  const pending = assert.rejects(createServerI18n({ catalogSource: source, locale: 'ko', initialNamespaces: ['demo'], signal: controller.signal }),
    { code: 'ABORTED', cause: 'http closed' });
  await started.promise; controller.abort('http closed'); await pending;
  assert.equal(captured.aborted, true); assert.equal(removed.mock.callCount(), 1);
  await assert.rejects(createServerI18n({ catalogSource: source, locale: 'ko', initialNamespaces: ['demo'], signal: controller.signal }), { code: 'ABORTED' });
  const next = await createServerI18n({ catalogSource: f.source, locale: 'ko', initialNamespaces: ['demo'] }); next.dispose();
});

test('SSR cancellation during timer registration prevents every catalog dispatch', async t => {
  for (const phase of ['before', 'during', 'after']) await t.test(phase, async () => {
    const f = fixture(), clock = scheduler(), controller = new AbortController();
    const cause = new Error('request closed');
    let scheduled = 0, dispatched = 0;
    const source = { ...f.source, async loadCatalog(locale, namespace) {
      dispatched++;
      return f.outcome(locale, namespace);
    } };
    if (phase === 'before') controller.abort(cause);
    const preparing = createServerI18n({
      catalogSource: source, locale: 'ko', initialNamespaces: ['demo', 'help'],
      requestTimeoutMs: 100, signal: controller.signal, now: clock.now,
      schedule(delay, callback) {
        scheduled++;
        const cancel = clock.schedule(delay, callback);
        if (phase === 'during') controller.abort(cause);
        return cancel;
      },
    });
    if (phase === 'after') controller.abort(cause);
    await assert.rejects(preparing, error => error.code === 'ABORTED' && error.cause === cause);
    assert.equal(dispatched, 0);
    assert.equal(scheduled, { before: 0, during: 1, after: 2 }[phase]);
    assert.equal(clock.size, 0);
  });
});

test('SSR uses the supplied deadline clock for both preparation and later loads', async t => {
  const f = fixture(), clock = scheduler(), signals = [];
  let now = 0;
  const source = { ...f.source, async loadCatalog(locale, namespace, signal) {
    signals.push(signal);
    now += 100; // Advance elapsed time while leaving the timeout callback pending.
    return f.outcome(locale, namespace);
  } };
  const options = { catalogSource: source, locale: 'ko', schedule: clock.schedule, now: () => now, requestTimeoutMs: 100 };
  await assert.rejects(createServerI18n({ ...options, initialNamespaces: ['demo'] }), { code: 'TIMEOUT' });

  const server = await createServerI18n({ ...options, initialNamespaces: [] });
  t.after(() => server.dispose());
  await assert.rejects(server.loadNamespace('demo'), { code: 'TIMEOUT' });
  assert.deepEqual(server.getSnapshot().loadedNamespaces, []);
  assert.deepEqual(signals.map(signal => signal.reason?.code), ['TIMEOUT', 'TIMEOUT']);
  assert.equal(clock.size, 0);
});

test('SSR request preparation pins the ready scope, retries changed pair stamps, and bounds waiting', async t => {
  const f = fixture();
  let changed = false;
  const source = { ...f.source, async loadCatalog(locale, namespace) {
    if (!changed) { f.change(); changed = true; }
    return f.outcome(locale, namespace);
  } };
  const server = await createServerI18n({ catalogSource: source, locale: 'ko', initialNamespaces: ['demo'], timeZone: 'Asia/Seoul' });
  t.after(() => server.dispose());
  assert.equal(server.getServerSnapshot().t('demo:title'), '최신 문구');
  assert.equal(server.getBootSnapshot().manifest.registryRevision, 1);
  const hanging = { ...source, loadCatalog: () => new Promise(() => {}) };
  await assert.rejects(createServerI18n({ catalogSource: hanging, locale: 'ko', initialNamespaces: ['demo'], requestTimeoutMs: 10 }), { code: 'TIMEOUT' });
  await assert.rejects(createServerI18n({ catalogSource: source, locale: 'ja', initialNamespaces: ['demo'] }), RangeError);
});

test('SSR request instances forward render policy without serializing callbacks', async t => {
  const f = fixture();
  const seen = [];
  const server = await createServerI18n({ catalogSource: f.source, locale: 'en', initialNamespaces: ['demo'],
    onMissingKey: context => {
      seen.push(context);
      return `${context.key}:${context.locale}:${context.baseLocale}`;
    } });
  t.after(() => server.dispose());
  assert.equal(server.t('demo:missing'), 'demo:missing:en:ko');
  const parts = server.tParts('demo:missing');
  assert.deepEqual(parts, [{ type: 'text', value: 'demo:missing:en:ko' }]);
  assert.equal(Object.isFrozen(parts), true);
  assert.equal(seen[0].error.name, 'UnknownMessageError');
  const wire = serializeBootSnapshot(server.getBootSnapshot());
  assert.equal(wire.includes('onMissingKey'), false);
  assert.equal(wire.includes('onFormatError'), false);
  const hydrated = createI18n({ catalogSource: f.source, initialSnapshot: decodeBootSnapshot(wire) });
  t.after(() => hydrated.dispose());
  assert.throws(() => hydrated.t('demo:missing'), { name: 'UnknownMessageError' });
});

test('SSR boot carries explicit fallback metadata and legacy v1/v2 scope still decodes', async t => {
  const f = fixture();
  const server = await createServerI18n({ catalogSource: f.source, locale: 'en-GB', initialNamespaces: ['demo'],
    fallbackLocales: ['en'], maxCachedCatalogs: 0 });
  t.after(() => server.dispose());
  assert.equal(server.t('demo:title'), 'British');
  assert.equal(server.t('demo:parent'), 'English parent');
  const boot = server.getBootSnapshot();
  assert.deepEqual(boot.fallbackLocales, ['en']);
  assert.deepEqual(boot.catalogOutcomes.map(outcome => outcome.key.locale).sort(), ['en', 'en-GB', 'ko']);

  for (const compact of [false, true]) {
    const decoded = decodeBootSnapshot(serializeBootSnapshot(boot, { compact }));
    assert.deepEqual(decoded.fallbackLocales, ['en']);
    const hydrated = createI18n({ catalogSource: f.source, initialSnapshot: decoded });
    t.after(() => hydrated.dispose());
    assert.equal(hydrated.t('demo:parent'), 'English parent');
  }

  const strict = f.create('en-GB');
  t.after(() => strict.dispose());
  for (const compact of [false, true]) {
    const legacyWire = JSON.parse(serializeBootSnapshot(strict.getBootSnapshot(), { compact }));
    delete legacyWire.fallbackLocales;
    const legacy = decodeBootSnapshot(JSON.stringify(legacyWire));
    assert.deepEqual(legacy.fallbackLocales, []);
    const legacyClient = createI18n({ catalogSource: f.source, initialSnapshot: legacy });
    t.after(() => legacyClient.dispose());
    assert.equal(legacyClient.t('demo:title'), 'British');
    assert.equal(legacyClient.t('demo:parent'), '기준 부모');
  }
});
