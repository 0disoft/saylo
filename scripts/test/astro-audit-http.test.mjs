import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuditReader } from '../../examples/astro-starter/scripts/audit-http.mjs';

const origin = 'https://example.test';
const budgets = { maxRequests: 20, maxDurationMs: 5000, maxResponseBytes: 32, maxTotalBytes: 128 };
const accepts = contentType => contentType?.startsWith('text/plain');

test('audit counts each redirect hop and keeps normal pages on their original origin', async () => {
  const requests = [];
  const request = async (url, { redirect }) => {
    requests.push(url);
    assert.equal(redirect, 'manual');
    return url.startsWith(origin) ? Response.redirect('https://partner.example/ads.txt') : new Response('seller');
  };
  const reader = createAuditReader({ ...budgets, maxRequests: 2 }, request);
  const report = await reader.read(origin + '/ads.txt', accepts, { followRedirects: true });
  assert.equal(report.body, 'seller');
  assert.deepEqual(requests, [origin + '/ads.txt', 'https://partner.example/ads.txt']);
  await assert.rejects(reader.read(origin + '/', accepts), { code: 'audit-request-limit' });
  assert.equal(reader.stopped, true);
  const page = await createAuditReader(budgets, request).read(origin + '/', accepts);
  assert.equal(page.status, 302);
  assert.equal(requests.at(-1), origin + '/');
});

test('audit limits streamed bytes without preventing the next page after a per-response failure', async () => {
  let canceled = false;
  const request = async url => {
    if (url.endsWith('/small')) return new Response('한글');
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(16)); },
      cancel() { canceled = true; },
    });
    return new Response(body, { headers: { 'content-type': 'text/plain' } });
  };
  const reader = createAuditReader({ ...budgets, maxResponseBytes: 8 }, request);
  await assert.rejects(reader.read(origin + '/large', accepts), { code: 'audit-response-byte-limit' });
  assert.equal(canceled, true);
  assert.equal(reader.stopped, false);
  assert.equal((await reader.read(origin + '/small', accepts)).body, '한글');
});

test('audit aggregates streamed bytes across responses and stops subsequent requests', async () => {
  let requests = 0;
  const reader = createAuditReader({ ...budgets, maxTotalBytes: 7 }, async () => {
    requests++;
    return new Response('four');
  });
  await reader.read(origin + '/', accepts);
  await assert.rejects(reader.read(origin + '/other', accepts), { code: 'audit-total-byte-limit' });
  assert.equal(reader.stopped, true);
  await assert.rejects(reader.read(origin + '/unstarted', accepts), { code: 'audit-total-byte-limit' });
  assert.equal(requests, 2);
});

test('one audit deadline cancels a pending request and stops subsequent requests', async () => {
  let requests = 0;
  const reader = createAuditReader({ ...budgets, maxDurationMs: 30 }, async (url, { signal }) => {
    requests++;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 500);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    });
    return new Response(url);
  });
  await assert.rejects(reader.read(origin + '/', accepts), { code: 'audit-time-limit' });
  assert.equal(reader.stopped, true);
  await assert.rejects(reader.read(origin + '/unstarted', accepts), { code: 'audit-time-limit' });
  assert.equal(requests, 1);
});
