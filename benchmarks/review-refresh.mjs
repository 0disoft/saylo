import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Build typegen first. Optionally pass a comparison build in the same workspace.
// node benchmarks/review-refresh.mjs [typegen/review-server.js] [refresh samples=20]
const entry = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2]))
  : new URL('../packages/typegen/dist/review-server.js', import.meta.url);
const samples = Number(process.argv[3] ?? 20);
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const { startReviewServer } = await import(entry.href);
const locales = ['en', 'de', 'es', 'fr', 'ja', 'ko'], namespaces = 12, keys = 500;
const expectedRows = (locales.length - 1) * namespaces * keys;
const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-review-benchmark-'));
const localesDir = path.join(root, 'locales');
const catalog = (locale, namespace) => Object.fromEntries(Array.from({ length: keys }, (_, i) =>
  [`msg${String(i).padStart(3, '0')}`, `${locale} section ${namespace} message ${i} {name}`]));
let server;
try {
  for (const locale of locales) {
    const directory = path.join(localesDir, locale);
    await mkdir(directory, { recursive: true });
    await Promise.all(Array.from({ length: namespaces }, (_, i) =>
      writeFile(path.join(directory, `section${i}.json`), JSON.stringify(catalog(locale, i)))));
  }
  server = await startReviewServer({ localesDir, baseLocale: 'en' });
  const token = /const token="([a-f0-9]+)"/.exec(await (await fetch(server.url)).text())[1];
  const headers = { Authorization: 'Bearer ' + token };
  async function state(parameters = {}) {
    const response = await fetch(server.url + '/api/state?' + new URLSearchParams(parameters), { headers });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result;
  }
  function summary(values) {
    values.sort((a, b) => a - b);
    return { medianMs: values[Math.ceil(values.length * .5) - 1], p95Ms: values[Math.ceil(values.length * .95) - 1] };
  }
  const initial = await state();
  assert.equal(initial.total, expectedRows);
  const pageTimes = [], refreshTimes = [];
  for (let i = 0; i < 120; i++) {
    const start = performance.now();
    const page = await state({ snapshot: initial.revision, filter: 'approval', page: '2' });
    const elapsed = performance.now() - start;
    assert.equal(page.total, expectedRows);
    assert.equal(page.page, 2);
    if (i >= 20) pageTimes.push(elapsed);
  }
  const file = path.join(localesDir, 'de/section0.json');
  const messages = catalog('de', 0);
  for (let i = 0; i < 5 + samples; i++) {
    messages.msg000 = `Edited message ${i} {name}`;
    await writeFile(file, JSON.stringify(messages));
    const start = performance.now();
    const fresh = await state();
    const elapsed = performance.now() - start;
    assert.equal(fresh.total, expectedRows);
    assert.equal(fresh.rows[0].originalTranslation, messages.msg000);
    if (i >= 5) refreshTimes.push(elapsed);
  }
  console.log(JSON.stringify({ node: process.version, locales: locales.length, namespaces, keys, rows: expectedRows,
    cachedApprovalPage: summary(pageTimes), singleCatalogRefresh: summary(refreshTimes) }, null, 2));
} finally {
  await server?.close();
  assert.equal(path.dirname(root), os.tmpdir());
  assert.ok(path.basename(root).startsWith('saylo-review-benchmark-'));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
