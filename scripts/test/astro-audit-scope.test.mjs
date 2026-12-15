import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareRequestBoot } from '@0disoft/saylo-core/runtime';
import { getCatalogRevisionContractId } from '@0disoft/saylo-vite/catalog-promotion';
import { openHttpCatalogRevision } from '@0disoft/saylo-vite/http';
import { explainDeploymentPlan, auditDeploymentOutput, createDeploymentBuildEvidence } from '@0disoft/saylo-vite/site-deployment';
import { createActivationFixture } from '../../benchmarks/http-catalog-activation-fixture.mjs';
import { changedAuditScope } from '../../examples/astro-starter/scripts/audit-scope.mjs';
import { auditSite } from '../../examples/astro-starter/scripts/audit-site.mjs';
import { prepareDeploymentPlan } from '../../examples/astro-starter/scripts/deployment-plan.mjs';
import { planRouteChanges, approveRouteRedirects, readRouteIndex } from '../../examples/astro-starter/scripts/route-plan.mjs';
import { readDeploymentBuild, readEvidence, scopeDeploymentBuild } from '../../packages/vite/dist/site-deployment/deployment-evidence.mjs';
import { htmlEvidencePolicy, selectHtmlObservations } from '../../packages/vite/dist/site-deployment/html-evidence.mjs';

const audit = fileURLToPath(new URL('../../examples/astro-starter/scripts/audit-site.mjs', import.meta.url));
const exec = promisify(execFile);
const oldPath = '/en/articles/old/';
const newPath = '/en/articles/new/';
const alternatePath = '/ko/articles/%EC%82%B0%EC%B1%85/';
const unrelatedPath = '/ja/articles/solo/';
const html = (page, links = page.alternates) => `<html lang="${page.locale}"><head><link rel="canonical" href="${page.url}">${links
  .map(link => `<link rel="alternate" hreflang="${link.locale}" href="${link.url}">`).join('')}</head><body></body></html>`;

function indexes(origin) {
  const publication = (english, digest) => {
    const url = (locale, path) => ({ locale, url: origin + path });
    const pair = [url('en', english), url('ko', alternatePath)];
    const standalone = url('ja', unrelatedPath);
    const localePages = ['en', 'ko', 'ja'].map(locale => url(locale, `/${locale}/`));
    return { format: 'saylo-route-index/v1', origin, pages: [
      { kind: 'home', ...url('en', '/'), alternates: [], htmlSha256: 'a'.repeat(64) },
      ...localePages.map(page => ({ kind: 'locale', ...page, alternates: localePages, htmlSha256: 'b'.repeat(64) })),
      ...pair.map((page, i) => ({ kind: 'article', articleId: 'pair', ...page, alternates: pair, contentSha256: 'c'.repeat(64),
        htmlSha256: (i ? 'd' : digest).repeat(64) })),
      { kind: 'article', articleId: 'solo', ...standalone, alternates: [standalone], contentSha256: 'e'.repeat(64), htmlSha256: 'f'.repeat(64) },
    ] };
  };
  return { before: publication(oldPath, '1'), after: publication(newPath, '2') };
}

test('standalone build evidence hashes emitted HTML and can be read by the existing verifier', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'saylo-build-evidence-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('saylo-build-evidence-'));
    await rm(directory, { recursive: true, force: true });
  });
  const outputDirectory = path.join(directory, 'out');
  const origin = 'https://journeys.example.test';
  const { after: routeIndex } = indexes(origin);
  const publication = { format: 'saylo-publication-report/v1', blocked: false, uiApprovals: { passed: true },
    articles: [{ draft: false, issues: [] }, { draft: true, issues: ['untranslated'] }] };
  const entries = routeIndex.pages.map(page => ({
    page, path: path.join(outputDirectory, decodeURIComponent(new URL(page.url).pathname), 'index.html'),
    bytes: Buffer.from(html(page).replace('<body>', '<body>다국어\r\n'), 'utf8'),
  }));
  const missing = entries.find(entry => entry.page.url === origin + alternatePath);
  assert.ok(missing);
  const writeEntry = async entry => {
    await mkdir(path.dirname(entry.path), { recursive: true });
    await writeFile(entry.path, entry.bytes);
  };
  await Promise.all(entries.filter(entry => entry !== missing).map(writeEntry));
  const options = { origin, routeIndex, publication, outputDirectory };
  const snapshot = structuredClone(options);
  await assert.rejects(createDeploymentBuildEvidence({ ...options, publication: { ...publication, blocked: true } }),
    /passing publication check/);
  await assert.rejects(createDeploymentBuildEvidence({ ...options, publication: { ...publication, uiApprovals: { passed: false } } }),
    /passing publication check/);
  await assert.rejects(createDeploymentBuildEvidence({ ...options,
    publication: { ...publication, articles: [{ draft: false, issues: ['untranslated'] }] } }), /passing publication check/);
  await assert.rejects(createDeploymentBuildEvidence({ ...options, origin: 'https://another.example.test' }),
    /route-index\/v1 for https:\/\/another\.example\.test/);
  const cli = fileURLToPath(new URL('../../packages/vite/dist/catalog-promotion-cli.js', import.meta.url));
  const invoke = () => exec(process.execPath, [cli, 'create-deployment-build', '--site', origin,
    '--publication', 'publication.json', '--route-index', 'route-index.json', '--output-dir', 'out'],
  { cwd: directory, windowsHide: true });
  const indexJson = JSON.stringify(routeIndex);
  await Promise.all([writeFile(path.join(directory, 'publication.json'), JSON.stringify(publication)),
    writeFile(path.join(directory, 'route-index.json'), indexJson)]);
  await assert.rejects(invoke(), error => error.code === 1 && error.stdout === '' && /ENOENT/.test(error.stderr));
  await writeEntry(missing);
  const evidence = await createDeploymentBuildEvidence(options);
  assert.deepEqual(options, snapshot);
  assert.deepEqual(evidence, { format: 'saylo-deployment-build/v1', publication,
    routeIndex: { ...routeIndex, pages: entries.map(({ page, bytes }) =>
      ({ ...page, htmlSha256: createHash('sha256').update(bytes).digest('hex') })) } });
  const { stdout } = await invoke();
  assert.equal(stdout, JSON.stringify(evidence));
  assert.equal(await readFile(path.join(directory, 'route-index.json'), 'utf8'), indexJson);
  const parsed = readDeploymentBuild({ data: JSON.parse(stdout), sha256: 'fixture-digest' }, origin);
  assert.equal(parsed.index.htmlByPath.size, entries.length);
  assert.equal(parsed.index.digest, readRouteIndex(routeIndex, origin).digest);
  const offline = await auditDeploymentOutput(evidence, outputDirectory);
  assert.equal(offline.expectedPages, entries.length);
  assert.equal(offline.passed, false); // missing sitemap
  await writeFile(missing.path, 'changed');
  await assert.rejects(auditDeploymentOutput(evidence, outputDirectory), /Built HTML differs/);
});

test('scope includes reciprocal pages and HTML-only edits, with full fallback for v1.22 indexes', () => {
  const origin = 'https://journeys.example.test';
  const { before, after } = indexes(origin);
  const scope = changedAuditScope(before, after, origin);
  assert.equal(scope.mode, 'changed');
  assert.deepEqual(scope.urls, [newPath, alternatePath].map(url => origin + url));
  after.pages.at(-1).htmlSha256 = '8'.repeat(64);
  assert.ok(changedAuditScope(before, after, origin).urls.includes(origin + unrelatedPath));
  for (const page of after.pages) page.htmlSha256 = '9'.repeat(64);
  assert.equal(changedAuditScope(before, after, origin).mode, 'full');
  for (const page of before.pages) delete page.htmlSha256;
  assert.equal(changedAuditScope(before, after, origin).reason, 'missing-html-fingerprints');
  assert.equal(changedAuditScope(before, after, origin).urls.length, after.pages.length);
});

test('scope accepts only redirects tied to the reviewed plan and preserves v1.22 plan IDs', t => {
  const origin = 'https://journeys.example.test';
  const { before, after } = indexes(origin);
  const plan = planRouteChanges(before, after, { status: 308 });
  const approved = approveRouteRedirects(plan, plan.planId);
  const clean = structuredClone({ before, after });
  for (const index of Object.values(clean)) for (const page of index.pages) delete page.htmlSha256;
  assert.equal(planRouteChanges(clean.before, clean.after, { status: 308 }).planId, plan.planId);
  assert.deepEqual(changedAuditScope(before, after, origin, approved).redirects, [{ from: origin + oldPath, to: origin + newPath, status: 308 }]);
  const empty = planRouteChanges(after, after, { status: 308 });
  const canonical = t.mock.method(Intl, 'getCanonicalLocales');
  readRouteIndex(after, origin);
  const oneIndex = canonical.mock.callCount();
  canonical.mock.resetCalls();
  assert.deepEqual(changedAuditScope(after, after, origin, approveRouteRedirects(empty, empty.planId)).urls, []);
  assert.equal(canonical.mock.callCount(), 2 * oneIndex, 'checking the empty 308 plan must reuse both parsed indexes');
  canonical.mock.restore();
  assert.throws(() => changedAuditScope(before, after, origin, { ...approved, planId: 'stale' }), /differs from the reviewed plan/);
  assert.throws(() => changedAuditScope(before, after, origin, { ...approved, redirects: [] }), /differ from the reviewed route plan/);
});

test('offline deployment plans bind the fully verified baseline and reviewed redirect rules', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'saylo-deployment-plan-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('saylo-deployment-plan-'));
    await rm(directory, { recursive: true, force: true });
  });
  const origin = 'https://journeys.example.test';
  const { before, after } = indexes(origin);
  const build = routeIndex => ({ format: 'saylo-deployment-build/v1', routeIndex,
    publication: { format: 'saylo-publication-report/v1', blocked: false, uiApprovals: { passed: true }, articles: [] } });
  const baseline = JSON.stringify(build(before));
  const baselineHash = createHash('sha256').update(baseline).digest('hex');
  const verification = { format: 'saylo-deployment-verification/v1', passed: true, site: { passed: true, report: {
    format: 'saylo-site-audit/v1', origin, input: 'http', passed: true, auditedPages: before.pages.length,
    build: { sha256: baselineHash, expectedPages: before.pages.length, publicationApproved: true },
  } } };
  const manifest = 'releases/' + 'c'.repeat(64) + '/manifest.json';
  const routePlan = planRouteChanges(before, after, { status: 308 });
  const approved = approveRouteRedirects(routePlan, routePlan.planId);
  const values = Object.fromEntries(['build', 'receipt', 'endpoints', 'previous-build', 'previous-verification', 'redirects']
    .map(name => [name, path.join(directory, name + '.json')]));
  const write = (name, data) => writeFile(values[name], JSON.stringify(data));
  await Promise.all([
    write('build', build(after)), writeFile(values['previous-build'], baseline), write('previous-verification', verification),
    write('redirects', approved),
    write('receipt', { format: 'saylo-catalog-promotion-receipt/v1',
      plan: { format: 'saylo-catalog-promotion/v1', store: 'fixture', expected: { manifest: null, revision: null },
        manifest, contract: 'a'.repeat(64) }, current: { manifest, revision: 'applied' } }),
    write('endpoints', { format: 'saylo-catalog-deployment-targets/v1', targets: [{
      id: 'catalog', pointerUrl: 'https://ssr.example.test/current.json', contractId: 'a'.repeat(64),
      routes: [{ url: 'https://ssr.example.test/boot.json', locale: 'en', namespaces: ['common'] }],
    }] }),
  ]);
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Planning must stay offline.'); });
  const prepare = (options = values) => prepareDeploymentPlan(options, { SAYLO_SITE_URL: origin });
  const canonical = t.mock.method(Intl, 'getCanonicalLocales');
  readRouteIndex(before, origin);
  readRouteIndex(after, origin);
  const bothIndexes = canonical.mock.callCount();
  canonical.mock.resetCalls();
  const { plan, siteAudit } = await prepare();
  // This scoped plan was generated from the same evidence by the 1.36.0 starter.
  assert.equal(plan.planId, 'd3089d4a3986f263e85c28b6ed5e968f2d22fc37dce5f7bae9e84e2622aa8012');
  assert.equal(canonical.mock.callCount(), bothIndexes + 1, 'the plan must only validate each build index and the target locale once');
  canonical.mock.restore();
  assert.deepEqual((await prepare()).plan, plan);
  const approvedFile = path.join(directory, 'approved.json');
  await writeFile(approvedFile, JSON.stringify(plan));
  const diffOptions = { ...values, plan: approvedFile, 'approved-build': values.build };
  assert.equal((await explainDeploymentPlan(diffOptions, origin)).approvalRequired, false);
  const changedPlan = await explainDeploymentPlan({ ...diffOptions, ads: true }, origin);
  assert.equal(changedPlan.approvalRequired, true);
  assert.deepEqual(changedPlan.pages, []);
  assert.ok(changedPlan.changes.some(row => row.path.join('.') === 'site.ads'));
  await assert.rejects(explainDeploymentPlan({ ...diffOptions, 'approved-build': values['previous-build'] }, origin), /digest/);
  assert.equal(plan.artifacts.previousBuildSha256, baselineHash);
  assert.equal(plan.artifacts.redirectsSha256, createHash('sha256').update(JSON.stringify(approved)).digest('hex'));
  assert.deepEqual(siteAudit.scope.redirects, [{ from: origin + oldPath, to: origin + newPath, status: 308 }]);
  await assert.rejects(prepare({ ...values, redirects: undefined }), /require --redirects/);
  await write('redirects', { ...approved, redirects: [] });
  await assert.rejects(prepare(), /differ from the reviewed route plan/);
  await write('redirects', approved);
  const withCarry = { ...values, 'carry-html-evidence': true };
  const { siteAudit: unseeded } = await prepare(withCarry);
  assert.equal(unseeded.previousHtml.size, 0, 'A legacy baseline has no individual observation times.');
  const now = Date.UTC(2026, 11, 11);
  const observations = before.pages.map(({ url, htmlSha256 }) => ({ url, htmlSha256, verifiedAt: now - 1 }));
  observations.find(row => row.url === origin + '/').verifiedAt = now - htmlEvidencePolicy.maxAgeMs;
  observations.find(row => row.url === origin + '/en/').verifiedAt = now + 1;
  observations.find(row => row.url === origin + '/ja/').htmlSha256 = '0'.repeat(64);
  observations.push({ ...observations.find(row => row.url === origin + '/ko/') });
  const prior = {
    ...structuredClone(verification),
    catalog: { passed: true, report: { outcome: 'verified' } },
    htmlEvidence: { format: htmlEvidencePolicy.format, origin, buildSha256: baselineHash, pages: observations },
  };
  prior.site.report.coverage = { mode: 'changed', sitemapChecked: true, html: { unverified: 0 } };
  prior.site.report.auditedPages = 1;
  await write('previous-verification', prior);
  const { plan: carryPlan, siteAudit: carried } = await prepare(withCarry);
  assert.deepEqual(carryPlan.site.htmlEvidence, htmlEvidencePolicy);
  assert.notEqual(carryPlan.planId, plan.planId);
  assert.deepEqual(carried.scope.redirects, siteAudit.scope.redirects);
  const select = ({ build, scope, previousHtml }) => selectHtmlObservations(
    build.index.seo, build.index.htmlByPath, new Set(scope.urls), previousHtml, now);
  const selected = select(carried);
  assert.deepEqual([...selected.inherited.values()], [observations.find(row => row.url === origin + unrelatedPath)]);
  assert.deepEqual(selected.urls.sort(), after.pages.map(page => page.url).filter(url => url !== origin + unrelatedPath).sort());
  assert.ok(!selected.urls.includes(origin + oldPath), 'The old URL must be checked as a redirect.');
  await assert.rejects(prepare(), /passing full deployment verification/);

  for (const change of [{ origin: 'https://another.example.test' }, { buildSha256: '0'.repeat(64) }]) {
    await write('previous-verification', { ...prior, htmlEvidence: { ...prior.htmlEvidence, ...change } });
    assert.equal(select((await prepare(withCarry)).siteAudit).urls.length, after.pages.length);
  }
  prior.site.report.origin = 'https://another.example.test';
  await write('previous-verification', prior);
  await assert.rejects(prepare(withCarry), /exact build bytes and site origin/);
  await write('previous-verification', verification);
  await writeFile(values['previous-build'], baseline + '\n');
  await assert.rejects(prepare(), /passing full deployment verification/);
  assert.equal(fetch.mock.callCount(), 0);
});

async function matrixFixture(t, controls = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'saylo-deployment-matrix-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('saylo-deployment-matrix-'));
    await rm(directory, { recursive: true, force: true });
  });
  const fixture = createActivationFixture('v3', { namespaces: 1, messagesPerCatalog: 1 });
  const { manifestPath, blobs, sharedBlobs } = fixture.release();
  const contractId = getCatalogRevisionContractId(fixture.contract);
  const receipt = { format: 'saylo-catalog-promotion-receipt/v1',
    plan: { format: 'saylo-catalog-promotion/v1', contract: contractId, store: 'fixture', manifest: manifestPath,
      expected: { manifest: null, revision: null } },
    current: { manifest: manifestPath, revision: 'applied' } };
  const publication = { format: 'saylo-publication-report/v1', blocked: false, uiApprovals: { passed: true }, articles: [] };
  const trace = [];
  const matrixFile = path.join(directory, 'sites.json');
  const cli = fileURLToPath(new URL('../../packages/vite/dist/catalog-promotion-cli.js', import.meta.url));
  const run = (...args) => exec(process.execPath, [cli, ...args],
    { cwd: path.dirname(directory), windowsHide: true, timeout: 12_000 });
  const write = (file, value) => writeFile(path.join(directory, file), JSON.stringify(value));
  const matrix = { format: 'saylo-deployment-matrix/v1', sites: [] };
  const runMatrix = (...args) => run('verify-site-deployments', '--matrix', matrixFile, ...args);
  const createPlan = async (entry) => {
    const file = name => path.join(directory, name);
    const planned = await run('verify-site-deployment', '--create-plan', '--site', entry.origin,
      '--build', file(entry.build), '--receipt', file(entry.receipt), '--endpoints', file(entry.endpoints),
      ...(entry.carryHtmlEvidence ? ['--carry-html-evidence'] : []),
      ...(entry.previousBuild ? ['--previous-build', file(entry.previousBuild), '--previous-verification', file(entry.previousVerification)] : []),
      ...(entry.redirects ? ['--redirects', file(entry.redirects)] : []));
    await writeFile(file(entry.plan), planned.stdout);
    return JSON.parse(planned.stdout).planId;
  };
  async function createSite(id) {
    const site = { moved: false, failSitemap: false, bootLocale: 'fr' };
    let origin, current, boots;
    const server = createServer(async (request, response) => {
      trace.push({ id, url: request.url });
      const { overlap, network: sample } = controls;
      if (sample) {
        sample.active++;
        sample.peak = Math.max(sample.peak, sample.active);
        response.once('finish', () => { sample.active--; });
      }
      const end = async body => {
        if (sample) {
          response.flushHeaders();
          await delay(30);
        }
        response.end(body);
      };
      const pathname = request.url.slice(1);
      if (pathname === 'pointer.json') return end(JSON.stringify({ manifest: manifestPath }));
      if (pathname === 'boot.json') return end(JSON.stringify(boots[site.bootLocale]));
      const asset = pathname === manifestPath ? blobs.get('manifest.json') : sharedBlobs.get(pathname);
      if (asset) return end(asset);
      if (pathname === 'sitemap.xml') {
        if (overlap) {
          overlap.entered.add(id);
          if (overlap.entered.size === 2) overlap.gate.resolve();
          await overlap.gate.promise;
        }
        if (site.failSitemap) { response.writeHead(503); return end(); }
        const rows = current.pages.map(page => `<url><loc>${page.url}</loc>${page.alternates.map(link =>
          `<xhtml:link rel="alternate" hreflang="${link.locale}" href="${link.url}"/>`).join('')}</url>`);
        response.writeHead(200, { 'content-type': 'application/xml' });
        return end(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${rows.join('')}</urlset>`);
      }
      if (site.moved && request.url === oldPath) { response.writeHead(308, { location: newPath }); return end(); }
      const page = current.pages.find(row => row.url === origin + request.url);
      if (!page) { response.writeHead(404); return end(); }
      response.writeHead(200, { 'content-type': 'text/html' });
      return end(html(page));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    origin = `http://127.0.0.1:${server.address().port}`;
    const routeIndexes = indexes(origin);
    for (const index of Object.values(routeIndexes)) for (const page of index.pages)
      page.htmlSha256 = createHash('sha256').update(html(page)).digest('hex');
    current = routeIndexes.before;
    const manifestUrl = origin + '/' + manifestPath;
    const revision = await openHttpCatalogRevision(manifestUrl, { contractId });
    const namespaces = ['section-0'];
    const catalogSource = await revision.openScope(namespaces);
    boots = Object.fromEntries(await Promise.all(['fr', 'en'].map(async locale => [locale, {
      manifestUrl, boot: (await prepareRequestBoot({ revision, catalogSource, locale,
        catalogNamespacesForRoute: () => namespaces })).boot,
    }])));
    await mkdir(path.join(directory, id));
    const entry = { id, origin, build: id + '/build.json', receipt: id + '/receipt.json', endpoints: id + '/targets.json',
      plan: id + '/plan.json', carryHtmlEvidence: true, routeConcurrency: 2, requestConcurrency: 1 };
    const writeBuild = (file, routeIndex) => write(file, { format: 'saylo-deployment-build/v1', publication, routeIndex });
    await Promise.all([
      writeBuild(entry.build, current), write(entry.receipt, receipt),
      write(entry.endpoints, { format: 'saylo-catalog-deployment-targets/v1', targets: [{ id, contractId,
        pointerUrl: origin + '/pointer.json', routes: [{ url: origin + '/boot.json', locale: 'fr', namespaces }] }] }),
    ]);
    await createPlan(entry);
    return { site, entry, routeIndexes, async move() {
      current = routeIndexes.after;
      site.moved = true;
      await writeBuild(entry.build, current);
    } };
  }
  const [alpha, beta] = await Promise.all([createSite('alpha'), createSite('beta')]);
  const more = await Promise.all(Array.from({ length: controls.additionalSites ?? 0 }, (_, i) => createSite('extra' + i)));
  matrix.sites = [alpha.entry, beta.entry, ...more.map(item => item.entry)];
  await write('sites.json', matrix);
  const siteKeys = value => value.sites.map(({ id, status }) => [id, status]);
  trace.length = 0;
  const draftFile = path.join(directory, 'drafts.json');
  const planMatrix = (...args) => run('plan-site-deployments', '--matrix', draftFile, ...args);
  return { directory, alpha, beta, matrix, manifestPath, receipt, trace, write, siteKeys, createPlan,
    draftFile, planMatrix, runMatrix, run };
}

test('deployment matrix preflights every plan before live requests', { timeout: 30_000 }, async t => {
  const { directory, matrix, beta, alpha, receipt, trace, write, siteKeys, draftFile, planMatrix, runMatrix, run } =
    await matrixFixture(t);
  const draft = { ...matrix, sites: matrix.sites.map(({ plan, ...site }) => site) };
  await write('drafts.json', draft);
  const planned = JSON.parse((await planMatrix('--concurrency', '2')).stdout);
  assert.equal(planned.format, 'saylo-deployment-plan-matrix/v1');
  assert.equal(planned.matrixSha256, createHash('sha256').update(JSON.stringify(draft)).digest('hex'));
  assert.equal(planned.passed, true);
  assert.deepEqual(siteKeys(planned), [['alpha', 'planned'], ['beta', 'planned']]);
  for (const [index, row] of planned.sites.entries()) {
    const filename = path.join(directory, matrix.sites[index].plan);
    assert.deepEqual(row.plan, JSON.parse(await readFile(filename, 'utf8')));
    await writeFile(filename, JSON.stringify(row.plan));
  }
  await assert.rejects(run('verify-site-deployments', '--matrix', draftFile), /needs a plan file/);
  await write('drafts.json', { ...draft, sites: [draft.sites[0], { ...draft.sites[1], receipt: 'missing-receipt.json' }] });
  await assert.rejects(planMatrix('--concurrency', '2'), error => {
    const report = JSON.parse(error.stdout);
    assert.equal(report.passed, false);
    assert.deepEqual(siteKeys(report), [['alpha', 'planned'], ['beta', 'plan-rejected']]);
    assert.deepEqual(report.sites[0].plan, planned.sites[0].plan);
    return error.code === 1 && report.sites[1].error.code === 'DEPLOYMENT_PLAN_REJECTED';
  });
  assert.deepEqual(trace, []);

  const betaReceipt = path.join(directory, beta.entry.receipt);
  await writeFile(betaReceipt, JSON.stringify(receipt) + '\n');
  await assert.rejects(runMatrix('--concurrency', '2', '--request-concurrency', '1'), error => {
    const report = JSON.parse(error.stdout);
    assert.equal(report.format, 'saylo-deployment-verification-matrix/v1');
    assert.equal(report.matrixSha256, createHash('sha256').update(JSON.stringify(matrix)).digest('hex'));
    assert.equal(report.passed, false);
    assert.deepEqual(siteKeys(report), [['alpha', 'skipped'], ['beta', 'plan-rejected']]);
    assert.equal(report.sites[0].verification, undefined);
    return error.code === 1 && report.sites[1].verification.error.code === 'DEPLOYMENT_PLAN_REJECTED';
  });
  assert.deepEqual(trace, []);
  await write(beta.entry.receipt, receipt);
  await assert.rejects(runMatrix('--concurrency', '33'), /--concurrency.*1 and 32/);
  await assert.rejects(runMatrix('--request-concurrency', '0'), /--request-concurrency.*positive safe integer/);
  await write('sites.json', { ...matrix, sites: [alpha.entry, { ...beta.entry, id: 'alpha' }] });
  await assert.rejects(runMatrix(), /unique id/);
  await write('sites.json', { ...matrix, sites: [alpha.entry, { ...beta.entry, requestConcurrency: '2' }] });
  await assert.rejects(runMatrix(), /Matrix site "beta" requestConcurrency must be a positive safe integer/);
  assert.deepEqual(trace, []);
});

test('deployment matrix shares only verified artifacts across independent SSR checks', { timeout: 30_000 }, async t => {
  const { directory, alpha, beta, matrix, manifestPath, trace, write, siteKeys, createPlan, runMatrix } = await matrixFixture(t);
  const baseline = JSON.parse((await runMatrix()).stdout);
  assert.equal(baseline.passed, true);
  assert.equal(baseline.catalogMetrics, undefined);
  const shared = { ...beta.entry, endpoints: alpha.entry.endpoints, plan: 'shared-plan.json' };
  await createPlan(shared);
  await write('sites.json', { ...matrix, sites: [alpha.entry, shared] });
  const first = baseline.sites[0].verification.catalog.report.targets[0];
  for (const concurrency of ['1', '2']) {
    trace.length = 0;
    const cached = JSON.parse((await runMatrix('--share-catalog-artifacts', '--concurrency', concurrency)).stdout);
    assert.equal(cached.passed, true);
    assert.deepEqual(siteKeys(cached), siteKeys(baseline));
    const { networkRequests, receivedBytes, cacheHits, reusedBytes, peakCacheBytes, durationMs } = cached.catalogMetrics;
    for (const url of ['/pointer.json', '/boot.json']) assert.equal(trace.filter(row => row.url === url).length, 2);
    assert.equal(trace.filter(row => row.url === '/' + manifestPath).length, 1);
    assert.ok(cacheHits > 0);
    assert.equal(cacheHits, first.requests - 2);
    assert.equal(networkRequests, first.requests + 2);
    assert.equal(receivedBytes + reusedBytes, first.receivedBytes * 2);
    assert.ok(reusedBytes > 0 && reusedBytes === peakCacheBytes);
    assert.ok(durationMs > 0);
  }
  await write('sites.json', matrix);
  const separate = JSON.parse((await runMatrix('--share-catalog-artifacts')).stdout);
  assert.equal(separate.passed, true);
  assert.equal(separate.catalogMetrics.cacheHits, 0, 'different origins never share identical bytes');

  // Same live boot and release, but the second site's approved route requires another locale.
  const targets = JSON.parse(await readFile(path.join(directory, alpha.entry.endpoints), 'utf8'));
  targets.targets[0].routes[0].locale = 'en';
  const english = { ...shared, endpoints: 'english-targets.json', plan: 'english-plan.json' };
  await write(english.endpoints, targets);
  const englishId = await createPlan(english);
  await write('sites.json', { ...matrix, sites: [alpha.entry, english] });
  trace.length = 0;
  await assert.rejects(runMatrix('--share-catalog-artifacts'), error => {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.equal(report.passed, false);
    assert.deepEqual(siteKeys(report), [['alpha', 'passed'], ['beta', 'failed']]);
    const [healthy, rejected] = report.sites.map(row => row.verification);
    assert.equal(healthy.htmlEvidence.origin, alpha.entry.origin);
    assert.equal(healthy.catalog.report.targets[0].routes[0].outcome, 'verified');
    assert.equal(rejected.plan.planId, englishId);
    assert.equal(rejected.site.passed, true);
    assert.equal(rejected.catalog.passed, false);
    assert.equal(Object.hasOwn(rejected, 'htmlEvidence'), false);
    const target = rejected.catalog.report.targets[0];
    assert.equal(target.pointer.outcome, 'verified');
    assert.equal(target.routes[0].expected.locale, 'en');
    assert.equal(target.routes[0].observed.locale, 'fr');
    assert.equal(target.routes[0].code, 'CATALOG_BOOT_SCOPE');
    assert.ok(report.catalogMetrics.cacheHits > 0);
    assert.equal(trace.filter(row => row.url === '/' + manifestPath).length, 1);
    for (const url of ['/pointer.json', '/boot.json']) assert.equal(trace.filter(row => row.url === url).length, 2);
    return true;
  });
});

test('deployment matrix isolates live results and HTML evidence', { timeout: 30_000 }, async t => {
  const controls = {};
  const { directory, alpha, beta, matrix, trace, write, siteKeys, createPlan, planMatrix, runMatrix } = await matrixFixture(t, controls);
  let baseline;
  const overlap = controls.overlap = { entered: new Set(), gate: Promise.withResolvers() };
  try {
    baseline = JSON.parse((await runMatrix('--concurrency', '2')).stdout);
    assert.deepEqual([...overlap.entered].sort(), ['alpha', 'beta']);
  } finally {
    overlap.gate.resolve();
    controls.overlap = undefined;
  }
  assert.equal(baseline.passed, true);
  assert.deepEqual(siteKeys(baseline), [['alpha', 'passed'], ['beta', 'passed']]);
  assert.deepEqual(baseline.sites.map(row => row.verification.htmlEvidence.origin), [alpha.entry.origin, beta.entry.origin]);

  trace.length = 0;
  const network = controls.network = { active: 0, peak: 0 };
  try {
    const limited = JSON.parse((await runMatrix('--concurrency', '2', '--request-concurrency', '1')).stdout);
    assert.equal(limited.passed, true);
    assert.equal(limited.format, baseline.format);
    assert.equal(limited.matrixSha256, baseline.matrixSha256);
    assert.deepEqual(siteKeys(limited), siteKeys(baseline));
    assert.equal(network.peak, 1, 'Response headers must not free the shared slot.');
    assert.equal(network.active, 0);
    for (const { id } of matrix.sites) {
      for (const url of ['/sitemap.xml', '/', '/pointer.json', '/boot.json'])
        assert.ok(trace.some(row => row.id === id && row.url === url), `${id} received ${url}`);
    }
    assert.deepEqual(limited.sites.map(row => row.verification.catalog.report.targets[0].requests),
      baseline.sites.map(row => row.verification.catalog.report.targets[0].requests));
  } finally { controls.network = undefined; }

  const approvedIds = [];
  for (const [index, { entry, routeIndexes }] of [alpha, beta].entries()) {
    entry.previousBuild = entry.id + '/prior-build.json';
    entry.previousVerification = entry.id + '/prior-report.json';
    await writeFile(path.join(directory, entry.previousBuild), await readFile(path.join(directory, entry.build)));
    const previous = baseline.sites[index].verification;
    if (index === 0) {
      const plan = planRouteChanges(routeIndexes.before, routeIndexes.after, { status: 308 });
      entry.redirects = entry.id + '/redirects.json';
      await write(entry.redirects, approveRouteRedirects(plan, plan.planId));
      await alpha.move();
    } else previous.htmlEvidence.pages.find(row => row.url === entry.origin + '/').verifiedAt = 0;
    await write(entry.previousVerification, previous);
    approvedIds.push(await createPlan(entry));
  }
  await write('sites.json', matrix);
  trace.length = 0;
  await write('drafts.json', matrix);
  const scopedPlans = JSON.parse((await planMatrix()).stdout);
  assert.equal(scopedPlans.passed, true);
  assert.deepEqual(scopedPlans.sites.map(row => row.plan.planId), approvedIds);
  assert.deepEqual(scopedPlans.sites.map(row => row.plan.site.mode), ['changed', 'changed']);
  assert.deepEqual(trace, []);
  const scoped = JSON.parse((await runMatrix()).stdout);
  assert.equal(scoped.passed, true);
  assert.deepEqual(scoped.sites.map(row => row.verification.plan.planId), approvedIds);
  const [a, b] = scoped.sites.map(row => row.verification.site.report.coverage);
  assert.equal(a.redirects.checked, 1);
  assert.equal(a.html.checked, 2);
  assert.equal(b.redirects.checked, 0);
  assert.equal(b.html.checked, 1);
  assert.equal(b.html.inherited, beta.routeIndexes.before.pages.length - 1);
  assert.deepEqual(trace.filter(row => row.url === oldPath).map(row => row.id), ['alpha']);
  const firstBeta = trace.findIndex(row => row.id === 'beta');
  assert.ok(firstBeta > 0);
  assert.ok(trace.slice(firstBeta).every(row => row.id === 'beta'), 'Default concurrency verifies one site at a time.');

  alpha.site.failSitemap = true;
  await assert.rejects(runMatrix(), error => {
    const report = JSON.parse(error.stdout);
    assert.deepEqual(siteKeys(report), [['alpha', 'failed'], ['beta', 'passed']]);
    assert.equal(report.sites[0].verification.site.passed, false);
    assert.equal(report.sites[0].verification.catalog.passed, true);
    assert.equal(Object.hasOwn(report.sites[0].verification, 'htmlEvidence'), false);
    return error.code === 1 && report.passed === false;
  });

  alpha.site.failSitemap = false;
  alpha.site.bootLocale = 'en';
  const failedReport = 'alpha/ssr-failed-report.json';
  let rejectedVerification;
  await assert.rejects(runMatrix(), error => {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.equal(report.passed, false);
    assert.deepEqual(siteKeys(report), [['alpha', 'failed'], ['beta', 'passed']]);
    const [failed, healthy] = report.sites.map(row => row.verification);
    assert.equal(failed.site.passed, true);
    assert.equal(failed.catalog.passed, false);
    assert.equal(failed.catalog.report.targets[0].pointer.outcome, 'verified');
    assert.equal(failed.catalog.report.targets[0].routes[0].code, 'CATALOG_BOOT_SCOPE');
    assert.equal(Object.hasOwn(failed, 'htmlEvidence'), false);
    assert.equal(healthy.htmlEvidence.origin, beta.entry.origin);
    rejectedVerification = failed;
    return true;
  });
  await write(failedReport, rejectedVerification);
  await assert.rejects(createPlan({ ...alpha.entry, previousBuild: alpha.entry.build,
    previousVerification: failedReport, redirects: undefined }), /Previous build evidence needs a passing full deployment verification/);
});

test('live audit checks all sitemap entries, only selected HTML, redirects without following, and shared budgets', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'saylo-audit-scope-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('saylo-audit-scope-'));
    await rm(directory, { recursive: true, force: true });
  });
  const seen = [];
  let site, after, dropped, wrongSitemapAlternate, wrongRedirect, wrongHtmlAlternate, staleHtml;
  const server = createServer((request, response) => {
    seen.push(request.url);
    if (request.url === oldPath) {
      response.writeHead(wrongRedirect ? 301 : 308, { location: wrongRedirect ? '/next-hop/' : newPath }).end();
    } else if (request.url === '/ads.txt') {
      response.writeHead(200, { 'Content-Type': 'text/plain' }).end('example.test, seller, DIRECT');
    } else if (request.url === '/sitemap.xml') {
      const rows = after.pages.filter(page => !dropped || page.url !== site + unrelatedPath).map(page =>
        `<url><loc>${page.url}</loc>${page.alternates.map(link => `<xhtml:link rel="alternate" hreflang="${link.locale}" href="${
          wrongSitemapAlternate && page.url === site + unrelatedPath ? site + '/' : link.url}"/>`).join('')}</url>`);
      response.writeHead(200, { 'Content-Type': 'application/xml' }).end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${rows.join('')}</urlset>`);
    } else {
      const page = after.pages.find(page => page.url === site + request.url);
      if (!page) return response.writeHead(404).end();
      const links = page.alternates.filter(link => !wrongHtmlAlternate || request.url !== alternatePath || link.locale !== 'en');
      response.writeHead(200, { 'Content-Type': 'text/html' }).end(html(page, links) + (staleHtml === request.url ? '<!-- stale -->' : ''));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  site = `http://127.0.0.1:${server.address().port}`;
  const fixture = indexes(site);
  after = fixture.after;
  const beforeFile = path.join(directory, 'before.json');
  const afterFile = path.join(directory, 'after.json');
  const approvedFile = path.join(directory, 'redirects.json');
  const indexFile = path.join(directory, 'site-index.json');
  const plan = planRouteChanges(fixture.before, after, { status: 308 });
  await Promise.all([
    writeFile(beforeFile, JSON.stringify(fixture.before)), writeFile(afterFile, JSON.stringify(after)),
    writeFile(approvedFile, JSON.stringify(approveRouteRedirects(plan, plan.planId))),
    writeFile(indexFile, JSON.stringify({ format: 'saylo-site-index/v1', origin: site, pages: after.pages })),
  ]);
  const run = async (...args) => {
    seen.length = 0;
    const result = await exec(process.execPath, [audit, '--live', '--strict', ...args], {
      env: { ...process.env, SAYLO_SITE_URL: site, SAYLO_AD_PROVIDER: 'off' }, windowsHide: true,
    }).catch(error => { if (error.code !== 1 || !error.stdout) throw error; return error; });
    return JSON.parse(result.stdout);
  };
  const scope = ['--changed-from', beforeFile, '--route-index', afterFile, '--redirects', approvedFile];
  const full = await run('--site-index', indexFile);
  assert.equal(full.auditedPages, 7);
  assert.equal(Object.hasOwn(full, 'coverage'), false);
  const scoped = await run(...scope, '--ads');
  assert.equal(scoped.passed, true);
  assert.equal(scoped.sitemapPages, 7);
  assert.equal(scoped.coverage.mode, 'changed');
  assert.deepEqual(scoped.coverage.html, { selected: 2, checked: 2, unverified: 0, skipped: 5 });
  assert.deepEqual(scoped.coverage.redirects, { selected: 1, checked: 1, unverified: 0 });
  assert.deepEqual(seen.toSorted(), ['/sitemap.xml', newPath, alternatePath, oldPath, '/ads.txt'].toSorted());
  assert.equal(scoped.coverage.requests, seen.length);

  dropped = wrongRedirect = true;
  const broken = await run(...scope);
  assert.equal(broken.passed, false);
  assert.ok(broken.issues.some(issue => issue.code === 'expected-page-missing-from-sitemap' && issue.url === site + unrelatedPath));
  assert.ok(broken.issues.some(issue => issue.code === 'unexpected-route-redirect' && issue.expectedStatus === 308));
  assert.equal(seen.includes('/next-hop/'), false);
  assert.equal(seen.includes(unrelatedPath), false);

  dropped = wrongRedirect = false;
  wrongSitemapAlternate = wrongHtmlAlternate = true;
  const links = await run(...scope);
  assert.ok(links.issues.some(issue => issue.code === 'index-hreflang-mismatch' && issue.source === 'sitemap' && issue.url === site + unrelatedPath));
  assert.ok(links.issues.some(issue => issue.code === 'missing-reciprocal-hreflang'));
  wrongSitemapAlternate = wrongHtmlAlternate = false;

  const limited = await run(...scope, '--concurrency', '1', '--max-requests', '2');
  assert.equal(limited.passed, false);
  assert.equal(limited.coverage.html.unverified, 1);
  assert.equal(limited.coverage.redirects.unverified, 1);
  assert.equal(limited.coverage.requests, 2);
  assert.ok(limited.issues.some(issue => issue.code === 'audit-request-limit'));
  const noChanges = await run('--changed-from', afterFile, '--route-index', afterFile);
  assert.equal(noChanges.passed, true);
  assert.equal(noChanges.coverage.sitemapChecked, true);
  assert.deepEqual(noChanges.coverage.html, { selected: 0, checked: 0, unverified: 0, skipped: 7 });
  assert.deepEqual(seen, ['/sitemap.xml']);

  const buildFile = path.join(directory, 'build.json');
  const routeIndex = structuredClone(after);
  for (const page of routeIndex.pages) page.htmlSha256 = createHash('sha256').update(html(page)).digest('hex');
  const before = structuredClone(fixture.before);
  for (const page of before.pages) page.htmlSha256 = createHash('sha256').update(html(page)).digest('hex');
  await Promise.all([
    writeFile(buildFile, JSON.stringify({ format: 'saylo-deployment-build/v1', routeIndex,
      publication: { format: 'saylo-publication-report/v1', blocked: false, uiApprovals: { passed: true }, articles: [] } })),
    writeFile(beforeFile, JSON.stringify(before)),
  ]);
  const exact = ['--build-evidence', buildFile, '--changed-from', beforeFile, '--redirects', approvedFile];
  staleHtml = unrelatedPath;
  const exactScoped = await run(...exact);
  assert.equal(exactScoped.passed, true);
  assert.equal(exactScoped.build.publicationApproved, true);
  assert.deepEqual(exactScoped.coverage.html, { selected: 2, checked: 2, unverified: 0, skipped: 5 });
  assert.deepEqual(exactScoped.coverage.redirects, { selected: 1, checked: 1, unverified: 0 });
  assert.equal(seen.includes(unrelatedPath), false);

  const prepared = scopeDeploymentBuild(readDeploymentBuild(await readEvidence(buildFile), site), site,
    { routeIndex: before }, (await readEvidence(approvedFile)).data);
  const verifiedAt = Date.now() - 1000;
  const previousHtml = new Map(before.pages.map(({ url, htmlSha256 }) => [url, { url, htmlSha256, verifiedAt }]));
  const carry = async () => {
    seen.length = 0;
    return auditSite({ live: true }, { SAYLO_SITE_URL: site }, { ...prepared, previousHtml });
  };
  const moved = await carry();
  assert.equal(moved.passed, true);
  assert.equal(moved.coverage.html.inherited, 5);
  assert.deepEqual(seen.toSorted(), ['/sitemap.xml', newPath, alternatePath, oldPath].toSorted());
  assert.equal(moved.htmlEvidence.pages.find(page => page.url === site + unrelatedPath).verifiedAt, verifiedAt);
  assert.ok(!moved.htmlEvidence.pages.some(page => page.url === site + oldPath));
  wrongRedirect = true;
  const failedMove = await carry();
  assert.equal(failedMove.passed, false);
  assert.equal(failedMove.htmlEvidence, undefined);
  assert.ok(failedMove.issues.some(issue => issue.code === 'unexpected-route-redirect'));

  wrongRedirect = false;
  staleHtml = alternatePath;
  const exactStale = await run(...exact);
  assert.equal(exactStale.passed, false);
  assert.deepEqual(exactStale.issues.map(issue => [issue.code, issue.url]), [['build-html-mismatch', site + alternatePath]]);
});

test('matrix resume rechecks failed sites and retains fresh approved HTML only', { timeout: 90000 }, async t => {
  const { directory, alpha, beta, trace, write, runMatrix } = await matrixFixture(t, { additionalSites: 8 });
  alpha.site.failSitemap = true;
  let previous;
  await assert.rejects(runMatrix('--concurrency','3'), error => {
    previous = JSON.parse(error.stdout);
    return error.code === 1 && previous.sites[0].status === 'failed';
  });
  alpha.site.failSitemap = false;
  await write('retry.json', previous);
  trace.length = 0;
  const retry = async () => JSON.parse((await runMatrix('--concurrency','3','--resume',path.join(directory,'retry.json'))).stdout);
  const resumed = await retry();
  const count = alpha.routeIndexes.before.pages.length;
  assert.equal(resumed.passed,true);
  assert.equal(resumed.sites.length,10);
  assert.equal(resumed.sites[0].htmlReused,0);
  assert.equal(resumed.sites.reduce((n,row) => n + row.htmlReused,0),9 * count);
  assert.equal(trace.filter(row => row.url === '/').length,1);
  for (const url of ['/sitemap.xml','/pointer.json','/boot.json'])
    assert.equal(new Set(trace.filter(row => row.url === url).map(row => row.id)).size,10);
  previous.sites[1].verification.htmlEvidence.pages[0].verifiedAt = 0;
  previous.sites[2].verification.plan.planId = '0'.repeat(64);
  await write('retry.json',previous);
  const changed = await retry();
  assert.equal(changed.sites[1].htmlReused,beta.routeIndexes.before.pages.length - 1);
  assert.equal(changed.sites[2].htmlReused,0);
  const missing = JSON.parse((await runMatrix('--resume',path.join(directory,'missing.json'))).stdout);
  assert.ok(missing.sites.every(row => row.htmlReused === 0 && row.verification.site.report.auditedPages === count));
});
