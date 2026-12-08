import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { parseCatalog } from '@0disoft/saylo-core';
import { createHttpCatalogPointer } from '@0disoft/saylo-vite/http-server';
import { CatalogRegistry } from '../packages/vite/dist/catalog-registry.js';
import { buildReleaseAssets, createReleaseContract } from '../packages/vite/dist/catalog-release-build.js';

const { values } = parseArgs({ options: {
  format: { type: 'string', default: 'v2' }, samples: { type: 'string', default: '20' },
  'delay-ms': { type: 'string', default: '8' }, concurrency: { type: 'string' },
  'conditional-blobs': { type: 'boolean' },
} });
function integer(input, name, min, max) {
  const value = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(`${name} must be an integer between ${min} and ${max}.`);
  return value;
}
const format = values.format;
assert.ok(format === 'v1' || format === 'v2', 'Use --format v1 or v2.');
const samples = integer(values.samples, 'samples', 1, 100);
const delayMs = integer(values['delay-ms'], 'delay-ms', 0, 100);
const verificationConcurrency = values.concurrency === undefined ? undefined : integer(values.concurrency, 'concurrency', 1, 32);
const locales = ['en', 'fr', 'ja', 'ko'], namespaces = 16, messages = 32;
const origin = 'https://catalog.test/';
const pointer = new URL('current.json', origin).href;

const catalog = (locale, namespace, changed = false) => parseCatalog(JSON.stringify(Object.fromEntries(
  Array.from({ length: messages }, (_, i) => [`key${i}`,
    `${locale} ${namespace} ${i} • ${changed && i === 0 ? 'Updated' : 'Original'} for {name}`]))),
{ locale, namespace });
const original = locales.flatMap(locale => Array.from({ length: namespaces }, (_, i) => catalog(locale, `section-${i}`)));
const changed = original.map(entry => entry.locale === 'fr' && entry.namespace === 'section-0'
  ? catalog(entry.locale, entry.namespace, true) : entry);
const contract = createReleaseContract(new CatalogRegistry('bench', 'en', original).manifest(), 'fr', undefined, true, false);
const bodies = new Map();
const validators = new Map();
function stage(catalogs) {
  const release = buildReleaseAssets(catalogs, contract, format);
  const manifest = new URL(release.manifestPath, origin);
  for (const [file, body] of release.blobs) bodies.set(new URL(file, manifest).href, Buffer.from(body));
  for (const [file, body] of release.sharedBlobs) {
    const url = new URL(file, origin);
    bodies.set(url.href, Buffer.from(body));
    validators.set(url.href, '"' + file.slice('blobs/'.length, -'.json'.length) + '"');
  }
  return { manifest: manifest.href, etag: '"' + release.releaseId + '"' };
}
const before = stage(original), after = stage(changed);
const oldPair = JSON.parse(bodies.get(before.manifest)).assets.find(asset => asset.key.locale === 'fr' && asset.key.namespace === 'section-0');
const oldArtifact = (format === 'v2' ? new URL('blobs/' + oldPair.sha256 + '.json', origin)
  : new URL(oldPair.sha256 + '.json', before.manifest)).href;

async function sample() {
  let selected = before, broken = false, event, flight;
  const manager = createHttpCatalogPointer(contract, pointer, {
    conditionalRequests: true, activationMetrics: true, onRefresh: result => { event = result; },
    ...(values['conditional-blobs'] ? { conditionalBlobCache: {} } : {}),
    ...(verificationConcurrency === undefined ? {} : { verificationConcurrency }),
    async fetch(url, init) {
      if (url.href === pointer) {
        if (new Headers(init.headers).get('if-none-match') === selected.etag) return new Response(null, { status: 304 });
        return Response.json({ manifest: selected.manifest }, { headers: { etag: selected.etag } });
      }
      const etag = validators.get(url.href);
      const corrupt = broken && url.href === oldArtifact;
      const notModified = !corrupt && etag && new Headers(init.headers).get('if-none-match') === etag;
      const bytes = corrupt ? Buffer.from('{}') : notModified ? Buffer.alloc(0) : bodies.get(url.href);
      assert.ok(bytes, `Unexpected artifact ${url.href}`);
      const request = flight;
      const body = Uint8Array.from(bytes);
      request.peakBytes = Math.max(request.peakBytes, request.bytes += body.byteLength);
      request.peakRequests = Math.max(request.peakRequests, ++request.requests);
      try {
        if (delayMs) await delay(delayMs, undefined, { signal: init.signal });
        if (notModified) return new Response(null, { status: 304, headers: { etag } });
        return new Response(body, etag ? { headers: { etag } } : undefined);
      } finally {
        request.bytes -= body.byteLength;
        request.requests--;
      }
    },
  });
  async function refresh(outcome, expected) {
    event = undefined;
    flight = { bytes: 0, requests: 0, peakBytes: 0, peakRequests: 0 };
    assert.equal((await manager.refresh()).manifestUrl, expected.manifest);
    assert.equal(event.outcome, outcome);
    if (outcome === 'activated') assert.equal(event.activationMetrics.requests, original.length + 1);
    return { durationMs: event.durationMs, work: event.activationMetrics, peakBytes: flight.peakBytes, peakRequests: flight.peakRequests };
  }
  const cold = await refresh('activated', before);
  const unchanged = await refresh('unchanged', before);
  assert.equal(unchanged.work, undefined);
  selected = after;
  const updated = await refresh('activated', after);
  if (values['conditional-blobs'] && format === 'v2') assert.equal(updated.work.notModifiedResponses, original.length - 1);
  selected = before;
  broken = true;
  const retained = await refresh('retained', after);
  assert.equal(event.errorCode, 'CATALOG_INTEGRITY');
  broken = false;
  const rollback = await refresh('activated', before);
  return { cold, unchanged, updated, retained, rollback };
}

const percentile = (values, fraction) => [...values].sort((left, right) => left - right)[Math.ceil(values.length * fraction) - 1];
await sample();
const observations = [];
for (let i = 0; i < samples; i++) observations.push(await sample());
const stages = {};
for (const name of Object.keys(observations[0])) {
  const group = observations.map(row => row[name]);
  const elapsed = group.map(row => row.durationMs);
  const metrics = group.flatMap(row => row.work ? [row.work] : []);
  stages[name] = { p50Ms: percentile(elapsed, .5), p95Ms: percentile(elapsed, .95),
    peakBufferedFixtureBytes: Math.max(...group.map(row => row.peakBytes)), peakInFlightRequests: Math.max(...group.map(row => row.peakRequests)),
    ...(metrics.length ? { medianWork: Object.fromEntries(Object.keys(metrics[0]).map(key =>
      [key, percentile(metrics.map(row => row[key]), .5)])) } : {}) };
}
console.log(JSON.stringify({ format, samples, delayMs, conditionalBlobs: values['conditional-blobs'] ?? false,
  concurrency: verificationConcurrency ?? 'default',
  node: process.version, platform: process.platform, catalogs: original.length, messagesPerCatalog: messages,
  processPeakRssKiB: process.resourceUsage().maxRSS, stages }, null, 2));
