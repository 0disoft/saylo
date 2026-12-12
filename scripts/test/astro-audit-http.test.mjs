import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { auditSite as auditOutput } from '@0disoft/saylo-vite/site-deployment';
import { createAuditReader } from '../../examples/astro-starter/scripts/audit-http.mjs';
import { auditSite } from '../../examples/astro-starter/scripts/audit-site.mjs';
import { inspectAdsTxt } from '../../examples/astro-starter/scripts/check-ads.mjs';

const origin = 'https://example.test';
const budgets = { maxRequests: 20, maxDurationMs: 5000, maxResponseBytes: 32, maxTotalBytes: 128 };
const accepts = contentType => contentType?.startsWith('text/plain');

test('local site and ads audits only accept linked files inside the output directory', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'saylo-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outDir = path.join(root, 'dist');
  await mkdir(outDir);
  const sitemap = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>' + origin + '/</loc></url></urlset>';
  const ads = 'example.org, publisher, DIRECT';
  await writeFile(path.join(outDir, 'index.html'), `<html lang="en"><head><link rel="canonical" href="${origin}/"></head></html>`);
  const audit = () => auditOutput({ ads: true }, { outDir, readOrigin: () => origin });
  const file = pathToFileURL(path.join(outDir, 'ads.txt'));
  for (const directory of [root, outDir]) {
    for (const [name, content] of [['sitemap.xml', sitemap], ['ads.txt', ads]]) {
      const target = path.join(directory, 'source-' + name);
      await writeFile(target, content);
      const link = path.join(outDir, name);
      await rm(link, { force: true });
      await symlink(target, link, 'file');
    }
    const report = await audit();
    const standalone = await inspectAdsTxt({ file });
    if (directory === root) {
      assert.equal(report.passed, false);
      assert.ok(report.issues.some(issue => issue.code === 'output-unreadable' && issue.url === origin + '/sitemap.xml'));
      assert.deepEqual(report.ads.issues, [{ code: 'file-unreadable' }]);
      assert.deepEqual(standalone.issues, [{ code: 'file-unreadable' }]);
    } else {
      assert.equal(report.passed, true, JSON.stringify(report.issues));
      assert.equal(standalone.passed, true);
    }
  }
});

test('standalone ads.txt validation bounds the final decoded response after a redirect', async t => {
  const partnerUrl = 'https://partner.example/ads.txt';
  const chunk = new Uint8Array(1024 * 1024);
  const headers = { 'content-type': 'text/plain' };
  let reads = 0;
  let canceled = false;
  let partnerBody = new ReadableStream({
    pull(controller) {
      if (++reads === 12) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() { canceled = true; },
  });
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === origin + '/ads.txt') return Response.redirect(partnerUrl);
    assert.equal(url, partnerUrl);
    return new Response(partnerBody, { headers });
  });

  const limited = await inspectAdsTxt({ origin });
  assert.equal(limited.passed, false);
  assert.deepEqual(limited.issues, [{ code: 'request-failed', message: 'audit-total-byte-limit' }]);
  assert.equal(canceled, true);
  assert.ok(reads < 12);

  partnerBody = 'example.test, publisher, DIRECT';
  const valid = await inspectAdsTxt({ origin });
  assert.equal(valid.passed, true);
  assert.equal(valid.finalUrl, partnerUrl);
  assert.equal(valid.sellers, 1);
});

test('ads.txt reports only the origin and path of the final URL', async t => {
  const partnerUrl = 'https://partner.example/ads.txt?signature=fixture#fragment';
  const request = t.mock.method(globalThis, 'fetch', async url => {
    if (url === origin + '/ads.txt') return Response.redirect(partnerUrl);
    return new Response('example.test, publisher, DIRECT', {
      headers: { 'content-type': 'text/plain' },
    });
  });

  const report = await inspectAdsTxt({ origin });
  assert.equal(report.passed, true);
  assert.equal(report.finalUrl, 'https://partner.example/ads.txt');
  assert.deepEqual(request.mock.calls.map(call => call.arguments[0]), [origin + '/ads.txt', partnerUrl]);
});

test('ads.txt rejects redirect URL credentials before making another request', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.redirect('https://fixture:fixture@partner.example/ads.txt'));

  const report = await inspectAdsTxt({ origin });
  assert.equal(report.passed, false);
  assert.deepEqual(report.issues, [{
    code: 'request-failed',
    message: 'ads.txt redirect URL cannot contain credentials.',
  }]);
  assert.equal(request.mock.callCount(), 1);
});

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

test('live site audit preserves URL diagnostics without reporting credentials, queries or fragments', async t => {
  const homepage = origin + '/';
  const sitemapUrl = origin + '/sitemap.xml';
  const request = t.mock.method(globalThis, 'fetch', async url => {
    if (url === sitemapUrl) return new Response(
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
        <url><loc>${homepage}</loc>
          <xhtml:link rel="alternate" hreflang="fr" href="${origin}/fr/?signature=fixture-alternate"/>
        </url>
        <url><loc>${origin}/draft/?signature=fixture-sitemap#fixture-sitemap-fragment</loc></url>
      </urlset>`, { headers: { 'content-type': 'application/xml' } });
    assert.equal(url, homepage);
    return new Response(
      `<html lang="en"><head>
        <link rel="canonical" href="https://fixture-user:fixture-password@example.test/?signature=fixture-canonical">
        <link rel="alternate" hreflang="ko" href="/ko/#fixture-html-fragment">
        <link rel="alternate" hreflang="ja" href="mailto:fixture-address@example.test">
      </head></html>`, { headers: { 'content-type': 'text/html' } });
  });

  const report = await auditSite({ live: true }, { SAYLO_SITE_URL: origin });
  assert.equal(report.passed, false);
  assert.deepEqual(report.issues, [
    { code: 'invalid-alternate', url: homepage, source: 'sitemap', locale: 'fr', target: origin + '/fr/' },
    { code: 'invalid-sitemap-url', locations: [origin + '/draft/'] },
    { code: 'invalid-canonical', url: homepage, found: [homepage] },
    { code: 'invalid-alternate', url: homepage, source: 'html', locale: 'ko', target: origin + '/ko/' },
    { code: 'invalid-alternate', url: homepage, source: 'html', locale: 'ja', target: '[invalid HTTP URL]' },
  ]);
  assert.deepEqual(request.mock.calls.map(call => call.arguments[0]), [sitemapUrl, homepage]);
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

test('audit deadlines reject late headers, stalled bodies and pending cancellation without freeing the slot early', async t => {
  const { createAuditReaderWithLimit } = await import('../../packages/vite/dist/site-deployment/audit-http.mjs');
  for (const phase of ['headers', 'body', 'cleanup']) {
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const headers = Promise.withResolvers();
    const started = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    const released = Promise.withResolvers();
    let slots = 0;
    const response = new Response(new ReadableStream({
      pull() { if (phase === 'body') started.resolve(); },
      cancel() { cancelled.resolve(); return cleanup.promise; },
    }, { highWaterMark: 0 }), { status: phase === 'cleanup' ? 404 : 200 });
    const reader = createAuditReaderWithLimit(budgets, async () => {
      if (phase === 'headers') { started.resolve(); await headers.promise; }
      return response;
    }, async () => {
      slots++;
      return () => { slots--; released.resolve(); };
    });
    try {
      const result = reader.read(origin, () => true);
      await (phase === 'cleanup' ? cancelled.promise : started.promise);
      deadline.abort();
      await assert.rejects(result, { code: 'audit-time-limit' });
      assert.equal(reader.stopped, true);
      assert.equal(slots, 1);
      headers.resolve();
      await cancelled.promise;
      assert.equal(slots, 1);
      cleanup.resolve();
      await released.promise;
      assert.equal(slots, 0);
      assert.equal(reader.bytes, 0);
      assert.equal(response.body.locked, false);
    } finally {
      headers.resolve();
      cleanup.resolve();
      timeout.mock.restore();
    }
  }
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
