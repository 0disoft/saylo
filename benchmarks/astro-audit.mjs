import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const audit = fileURLToPath(new URL('../examples/astro-starter/scripts/audit-site.mjs', import.meta.url));
const exec = promisify(execFile);
const runs = 10;

function fixture(origin, count) {
  const row = (kind, path) => ({ kind, locale: 'en', url: origin + path, alternates: [], htmlSha256: 'a'.repeat(64) });
  const pages = [row('home', '/'), row('locale', '/en/')];
  for (let index = 0; index < count - 2; index++) {
    pages.push({ ...row('article', `/en/articles/entry-${index}/`), articleId: `entry-${index}`, contentSha256: 'b'.repeat(64) });
  }
  for (const page of pages.slice(1)) page.alternates.push({ locale: page.locale, url: page.url });
  return { format: 'saylo-route-index/v1', origin, pages };
}

async function measure(count, directory) {
  const files = Object.fromEntries(['before', 'after', 'site'].map(name => [name, path.join(directory, `${name}.json`)]));
  let sitemap, requests;
  const html = new Map();
  const server = createServer((request, response) => {
    requests++;
    const body = request.url === '/sitemap.xml' ? sitemap : html.get(request.url);
    const contentType = request.url === '/sitemap.xml' ? 'application/xml' : 'text/html';
    response.writeHead(body === undefined ? 404 : 200, { 'Content-Type': contentType }).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const before = fixture(origin, count);
    const after = structuredClone(before);
    after.pages[2].htmlSha256 = 'c'.repeat(64);
    const site = { format: 'saylo-site-index/v1', origin, pages: after.pages };
    await Promise.all(Object.entries({ before, after, site }).map(([name, value]) => writeFile(files[name], JSON.stringify(value))));
    sitemap = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">' +
      site.pages.map(page => `<url><loc>${page.url}</loc>${page.alternates.map(link =>
        `<xhtml:link rel="alternate" hreflang="${link.locale}" href="${link.url}"/>`).join('')}</url>`).join('') + '</urlset>';
    for (const page of site.pages) html.set(new URL(page.url).pathname, `<html lang="en"><head><link rel="canonical" href="${page.url}">${
      page.alternates.map(link => `<link rel="alternate" hreflang="${link.locale}" href="${link.url}">`).join('')}</head><body></body></html>`);
    const variants = { full: ['--site-index', files.site], changed: ['--changed-from', files.before, '--route-index', files.after] };
    const samples = { full: [], changed: [] };
    for (let run = 0; run <= runs; run++) {
      for (const [mode, args] of Object.entries(variants)) {
        requests = 0;
        const start = performance.now();
        const result = await exec(process.execPath, [audit, '--live', '--strict', '--max-requests', String(count + 1), ...args], {
          env: { ...process.env, SAYLO_SITE_URL: origin }, windowsHide: true,
        });
        const elapsed = performance.now() - start;
        const report = JSON.parse(result.stdout);
        assert.equal(report.sitemapPages, count);
        assert.equal(report.auditedPages, mode === 'full' ? count : 1);
        assert.equal(requests, report.auditedPages + 1);
        if (run > 0) samples[mode].push({ ms: Number(elapsed.toFixed(1)), requests });
      }
    }
    return Object.fromEntries(Object.entries(samples).map(([mode, data]) => [mode, {
      requests: data[0].requests, p95Ms: data.map(sample => sample.ms).sort((a, b) => a - b)[Math.ceil(runs * 0.95) - 1], samples: data,
    }]));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const directory = await mkdtemp(path.join(tmpdir(), 'saylo-audit-bench-'));
try {
  for (const pages of [1000, 10_000]) {
    console.log(JSON.stringify({ node: process.version, pages, runs, ...(await measure(pages, directory)) }));
  }
} finally {
  assert.equal(path.dirname(directory), path.resolve(tmpdir()));
  assert.ok(path.basename(directory).startsWith('saylo-audit-bench-'));
  await rm(directory, { recursive: true, force: true });
}
