import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const { values } = parseArgs({ options: {
  format: { type: 'string', default: 'v2' }, samples: { type: 'string' },
  concurrency: { type: 'string', default: '8' }, origin: { type: 'string' },
  prepare: { type: 'string' }, validators: { type: 'string' }, worker: { type: 'string' },
  'tarballs-dir': { type: 'string' }, browser: { type: 'string' },
} });
const { format, validators = 'strong' } = values;
assert.ok(['v1', 'v2', 'v3'].includes(format), 'Use --format v1, v2 or v3.');
assert.ok(['strong', 'absent', 'changed'].includes(validators), 'Use --validators strong, absent or changed.');
assert.ok(!values.prepare || !values.origin, 'Use --prepare or --origin separately.');
assert.ok(!values.origin || validators === 'strong', '--validators only configures the local origin.');
const concurrency = integer(values.concurrency, 'concurrency', 32);
const coordinated = format === 'v3';
const { createHttpCatalogPointer } = coordinated ? {} : await import('@0disoft/saylo-vite/http-server');
const { createActivationFixture } = coordinated ? {} : await import('./http-catalog-activation-fixture.mjs');
const samples = integer(values.samples ?? '12', 'samples', 100);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fixture = createActivationFixture?.(format);
const activationReadLimits = { maxArtifactBytes: 2 * 1024 ** 2, maxTotalBytes: 10 * 1024 ** 2 };
const releases = fixture && {
  before: fixture.release(),
  updated: fixture.release('Updated'),
  partial: fixture.release('Missing'),
};
const steps = [
  ['cold', 'before', 'activated', 'before'],
  ['unchanged', 'before', 'unchanged', 'before'],
  ['update', 'updated', 'activated', 'updated'],
  ['partialUpload', 'partial', 'retained', 'updated'],
  ['rollback', 'before', 'activated', 'before'],
];

function integer(input, name, max) {
  const value = Number(input);
  assert.ok(/^\d+$/.test(input) && value >= 1 && value <= max, name + ' must be an integer between 1 and ' + max + '.');
  return value;
}

function fixtures() {
  const result = new Map();
  for (const [name, release] of Object.entries(releases)) {
    const root = path.posix.dirname(release.manifestPath);
    const changed = JSON.parse(release.blobs.get('manifest.json')).assets.find(asset =>
      asset.key.locale === 'fr' && asset.key.namespace === 'section-0');
    const omitted = format === 'v2' ? 'blobs/' + changed.sha256 + '.json' : root + '/' + changed.sha256 + '.json';
    for (const [file, body] of release.blobs) {
      const key = root + '/' + file;
      if (name !== 'partial' || key !== omitted) result.set(key, Buffer.from(body));
    }
    for (const [key, body] of release.sharedBlobs) {
      if (name !== 'partial' || key !== omitted) result.set(key, Buffer.from(body));
    }
    result.set(name + '.json', Buffer.from(JSON.stringify({ manifest: release.manifestPath })));
  }
  return result;
}

async function serve(bodies) {
  const artifacts = new Map([...bodies].map(([file, body]) => [file, { body, etag: '"' + sha(body) + '"' }]));
  const server = createServer((request, response) => {
    const file = request.url.slice(1);
    const artifact = artifacts.get(file);
    if (!artifact) { response.writeHead(404).end(); return; }
    const pointer = !file.includes('/');
    const accepts = pointer || validators !== 'absent';
    const notModified = accepts && request.headers['if-none-match'] === artifact.etag;
    const etag = notModified && !pointer && validators === 'changed' ? '"different"' : artifact.etag;
    response.writeHead(notModified ? 304 : 200, {
      'content-type': 'application/json', 'cache-control': pointer ? 'no-cache' : 'public, max-age=60',
      ...(accepts ? { etag } : {}),
    }).end(notModified ? undefined : artifact.body);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { origin: 'http://127.0.0.1:' + server.address().port + '/',
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

function parseOrigin(value) {
  const url = new URL(value);
  assert.ok(['http:', 'https:'].includes(url.protocol) && url.pathname.endsWith('/') &&
    !url.username && !url.password && !url.search && !url.hash, 'Use an HTTP(S) fixture URL ending in /.');
  return url;
}

async function sample(origin, conditional, cdnStatuses) {
  const pointer = new URL('current.json', origin);
  let selected, event, traffic;
  const manager = createHttpCatalogPointer(fixture.contract, pointer, {
    conditionalRequests: true, activationMetrics: true, onRefresh: value => { event = value; },
    conditionalBlobCache: conditional ? {} : false, verificationConcurrency: concurrency, activationReadLimits,
    timeoutMs: 20000, activationTimeoutMs: 60000,
    async fetch(url, options) {
      const request = traffic;
      request.requests++;
      // Select an immutable pointer representation per step. All requests still travel through the configured origin.
      const target = url.href === pointer.href ? new URL(selected + '.json', origin) : url;
      if (url.href === pointer.href) request.pointerRequests++;
      const response = await fetch(target, options);
      if (response.status === 304) request.responses304++;
      const status = response.headers.get('cf-cache-status') ?? response.headers.get('x-cache');
      if (status) cdnStatuses.set(status, (cdnStatuses.get(status) ?? 0) + 1);
      return response;
    },
  });
  const observed = {};
  for (const [stage, next, outcome, active] of steps) {
    selected = next;
    event = undefined;
    traffic = { requests: 0, pointerRequests: 0, responses304: 0 };
    const release = await manager.refresh();
    assert.equal(event.outcome, outcome, stage + ' selected ' + release?.manifestUrl + ' (' + event.errorCode + ')');
    assert.equal(release?.manifestUrl, new URL(releases[active].manifestPath, origin).href);
    if (stage === 'partialUpload') assert.ok(['CATALOG_HTTP_STATUS', 'CATALOG_INTEGRITY'].includes(event.errorCode), event.errorCode);
    observed[stage] = { ...traffic, durationMs: event.durationMs,
      artifactBodyBytes: event.activationMetrics?.receivedBytes ?? 0,
      artifactResponses304: event.activationMetrics?.notModifiedResponses ?? 0,
      ...(event.errorCode ? { errorCode: event.errorCode } : {}), retained: event.outcome === 'retained' };
  }
  return observed;
}

function percentile(numbers, fraction) {
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function runWorker() {
  assert.ok(values.worker === 'baseline' || values.worker === 'conditional');
  const origin = parseOrigin(values.origin);
  const conditional = values.worker === 'conditional';
  await sample(origin, conditional, new Map());
  const observations = [], statuses = new Map();
  for (let i = 0; i < samples; i++) observations.push(await sample(origin, conditional, statuses));
  const metrics = {};
  for (const [stage] of steps) {
    const rows = observations.map(observation => observation[stage]);
    const duration = rows.map(row => row.durationMs);
    metrics[stage] = { p50Ms: percentile(duration, .5), p95Ms: percentile(duration, .95),
      ...Object.fromEntries(['requests', 'pointerRequests', 'responses304', 'artifactBodyBytes', 'artifactResponses304']
        .map(key => [key + 'Median', percentile(rows.map(row => row[key]), .5)])),
      retainedCount: rows.filter(row => row.retained).length,
      errorCodes: [...new Set(rows.flatMap(row => row.errorCode ? [row.errorCode] : []))] };
  }
  console.log(JSON.stringify({ pid: process.pid, peakRssKiB: process.resourceUsage().maxRSS, metrics,
    reportedCacheStatuses: Object.fromEntries(statuses) }));
}

async function compare() {
  const local = values.origin ? undefined : await serve(fixtures());
  const origin = parseOrigin(values.origin ?? local.origin);
  const exec = promisify(execFile);
  const script = fileURLToPath(import.meta.url);
  try {
    const profiles = {};
    for (const profile of ['baseline', 'conditional']) {
      const run = async () => JSON.parse((await exec(process.execPath,
        [script, '--worker', profile, '--format', format, '--samples', String(samples),
          '--concurrency', String(concurrency), '--origin', origin.href], { windowsHide: true })).stdout);
      profiles[profile] = await Promise.all([run(), run()]);
      assert.equal(new Set(profiles[profile].map(worker => worker.pid)).size, 2);
    }
    console.log(JSON.stringify({ format, origin: local ? 'loopback' : origin.href,
      ...(local ? { validators } : {}), samplesPerProcess: samples, instancesPerProfile: 2,
      releasePaths: Object.fromEntries(Object.entries(releases).map(([key, value]) => [key, value.manifestPath])),
      catalogs: fixture.catalogs, messagesPerCatalog: fixture.messagesPerCatalog, concurrency, activationReadLimits,
      node: process.version, platform: process.platform, profiles }, null, 2));
  } finally { await local?.close(); }
}

if (coordinated) {
  assert.ok(!values.worker && !values.samples && !values.validators, 'The v3 scenario has fixed cold and warm steps.');
  assert.ok(values['tarballs-dir'], 'v3 requires --tarballs-dir with the verified candidate artifacts.');
  const { runCoordinatedStaging } = await import('./http-catalog-staging-v3.mjs');
  console.log(JSON.stringify(await runCoordinatedStaging({ ...values, concurrency }), null, 2));
} else if (values['tarballs-dir'] || values.browser) {
  assert.fail('--tarballs-dir and --browser require --format v3.');
} else if (values.prepare) {
  const directory = path.resolve(values.prepare);
  await mkdir(directory);
  for (const [file, body] of fixtures()) {
    const target = path.join(directory, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body, { flag: 'wx' });
  }
  console.log(JSON.stringify({ directory, format, pointers: Object.keys(releases).map(key => key + '.json') }));
} else if (values.worker) {
  await runWorker();
} else {
  await compare();
}
