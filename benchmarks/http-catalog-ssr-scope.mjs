import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Agent, createServer, get } from 'node:http';
import { setImmediate as tick } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { prepareRequestI18n } from '@0disoft/saylo-core/runtime';
import { openHttpCatalogRelease } from '@0disoft/saylo-vite/http';
import { createActivationFixture } from './http-catalog-activation-fixture.mjs';

assert.ok(global.gc, 'Run this benchmark with node --expose-gc.');
const { values } = parseArgs({ options: {
  'scope-size': { type: 'string' },
  namespaces: { type: 'string', default: '1024' }, samples: { type: 'string', default: '400' },
} });
function integer(value, min, max) {
  assert.match(value, /^\d+$/);
  const number = Number(value);
  assert.ok(Number.isSafeInteger(number) && number >= min && number <= max, `Expected an integer from ${min} to ${max}.`);
  return number;
}
const namespaces = integer(values.namespaces, 16, 4096);
const samples = integer(values.samples, 100, 10000);
const width = integer(values['scope-size'] ?? '2', 1, namespaces);
const fixture = createActivationFixture('v3', { namespaces, messagesPerCatalog: 4 }).release();
// Keep the original two-name fixture by default. Explicit widths sample across the directory.
const scopes = Array.from({ length: 8 }, (_, route) => Array.from({ length: width }, (_, i) => {
  const offset = values['scope-size'] === undefined ? i * 8 : Math.floor(i * namespaces / width);
  return 'section-' + ((route + offset) % namespaces);
}).sort());
const origin = 'https://catalog.test/';
const manifestUrl = new URL(fixture.manifestPath, origin);
let artifactReads = 0;
const fetchArtifact = async (url, init) => {
  init.signal.throwIfAborted();
  artifactReads++;
  const body = url.href === manifestUrl.href ? fixture.blobs.get('manifest.json') : fixture.sharedBlobs.get(url.pathname.slice(1));
  assert.ok(body, `Unexpected artifact ${url.href}`);
  return new Response(body);
};
async function retainedHeap() {
  await tick();
  global.gc();
  await tick();
  global.gc();
  return process.memoryUsage().heapUsed;
}
const initialHeap = await retainedHeap();
const start = performance.now();
const { catalogSource, catalogRevision: revision } = await openHttpCatalogRelease(manifestUrl, { fetch: fetchArtifact });
const releaseOpenMs = performance.now() - start;
const openedHeap = await retainedHeap();

const validationTimes = [];
const measuredRevision = { ...revision, openScope(names, signal) {
  validationTimes.push(performance.now() - validationStart);
  return revision.openScope(names, signal);
} };
let validationStart;
const server = createServer(async (request, response) => {
  const route = Number(request.url.slice(1));
  const scope = scopes[route];
  try {
    const prepared = await prepareRequestI18n({ catalogSource, revision: measuredRevision, locale: 'fr',
      catalogNamespacesForRoute() {
        validationStart = performance.now();
        return scope;
      } });
    try {
      response.end(JSON.stringify({ text: prepared.instance.t(scope[0] + ':key0', { name: 'Benchmark' }), boot: prepared.boot }));
    } finally { prepared.dispose(); }
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
});
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
const request = (base, route) => new Promise((resolve, reject) => {
  get(new URL(String(route), base), { agent }, response => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { body += chunk; });
    response.on('error', reject);
    response.on('end', () => resolve({ status: response.statusCode, body }));
  }).on('error', reject);
});
function summary(values) {
  const sorted = values.sort((a, b) => a - b);
  return { p50Ms: sorted[Math.ceil(sorted.length * .5) - 1], p95Ms: sorted[Math.ceil(sorted.length * .95) - 1] };
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = new URL(`http://127.0.0.1:${server.address().port}/`);
  const expected = new Map();
  for (let i = 0; i < 64; i++) {
    const route = i % scopes.length;
    await revision.openScope(scopes[route]);
    const reply = await request(base, route);
    assert.equal(reply.status, 200, reply.body);
    const { text, boot } = JSON.parse(reply.body);
    assert.equal(text, `fr ${scopes[route][0]} 0 • Original for Benchmark`);
    assert.deepEqual(JSON.parse(boot).snapshot.manifest.availableNamespaces, scopes[route]);
    expected.set(route, reply.body);
  }
  validationTimes.length = 0;
  const warmHeap = await retainedHeap();
  const warmReads = artifactReads;
  const scopeTimes = [], responseTimes = [];
  for (let i = 0; i < samples; i++) {
    const route = i % scopes.length;
    const scopeStart = performance.now();
    const scope = await revision.openScope(scopes[route]);
    assert.equal(scope.readManifest().catalogs.length, width * 4);
    scopeTimes.push(performance.now() - scopeStart);
    const requestStart = performance.now();
    const reply = await request(base, route);
    responseTimes.push(performance.now() - requestStart);
    assert.equal(reply.status, 200, reply.body);
    assert.equal(reply.body, expected.get(route));
  }
  assert.equal(validationTimes.length, samples);
  assert.equal(artifactReads, warmReads, 'Warm requests must reuse the available artifacts.');
  const finalHeap = await retainedHeap();
  console.log(JSON.stringify({ node: process.version, platform: process.platform, namespaces, catalogs: namespaces * 4,
    routes: scopes.length, namespacesPerRoute: scopes[0].length, samples, releaseOpenMs, scope: summary(scopeTimes),
    validation: summary(validationTimes),
    responseSha256: createHash('sha256').update(JSON.stringify([...expected.values()])).digest('hex'),
    response: summary(responseTimes), heapKiB: { releaseOpen: (openedHeap - initialHeap) / 1024,
      warmBeforeSampling: (warmHeap - initialHeap) / 1024, retainedAfterSampling: (finalHeap - initialHeap) / 1024 },
    artifactReadsDuringSampling: artifactReads - warmReads,
  }));
} finally {
  agent.destroy();
  if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
