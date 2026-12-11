import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { withAstroOutput } from '../astro-browser.mjs';

async function withPackedSiteCli(starter, verify) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'saylo-site-cli-'));
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(npm_config_allow_scripts|node_path|saylo_)/i.test(name)));
  const exec = promisify(execFile);
  const npm = (args) => exec(process.execPath, [process.env.npm_execpath, ...args],
    { cwd, env, timeout: 240000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  try {
    const { packages } = JSON.parse(await readFile(path.join(starter, 'vendor/manifest.json'), 'utf8'));
    const tarballs = packages.map(pack => path.join(starter, pack.file));
    await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ private: true }));
    await npm(['install', '--workspaces=false', '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs]);
    const lock = JSON.parse(await readFile(path.join(cwd, 'package-lock.json'), 'utf8'));
    for (const pack of packages) assert.equal(lock.packages['node_modules/' + pack.name].integrity, pack.integrity);
    await assert.rejects(lstat(path.join(cwd, 'node_modules/astro')), { code: 'ENOENT' });
    await verify(args => npm(['exec', '--offline', '--', 'saylo-catalog-release', ...args]));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function stableVerification(report) {
  for (const target of report.catalog.report.targets) {
    assert.equal(typeof target.durationMs, 'number');
    delete target.durationMs;
  }
  return report;
}

export async function verifyAstroDeployment({ directory, build, run }) {
  const load = file => import(pathToFileURL(path.join(directory, 'node_modules/@0disoft', file)));
  const [
    { parseCatalog }, { prepareRequestBoot }, { CatalogRegistry }, { createReleaseContract, writeCatalogRelease },
    { openHttpCatalogRelease }, { applyCatalogPromotion, createFileCatalogPromotionStore, planCatalogPromotion, planCatalogRollback },
  ] = await Promise.all([
    load('saylo-core/dist/index.js'), load('saylo-core/dist/runtime.js'), load('saylo-vite/dist/catalog-registry.js'),
    load('saylo-vite/dist/catalog-release-build.js'),
    load('saylo-vite/dist/http-catalog-source.js'), load('saylo-vite/dist/catalog-promotion.js'),
  ]);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const buildEvidence = '.saylo/deployment-build.json';
  const receiptFile = '.saylo/deployment-receipt.json';
  const endpointsFile = '.saylo/deployment-endpoints.json';
  const outDir = path.join(directory, 'dist/catalog');
  const localesDir = path.join(directory, 'deployment-locales');
  const source = path.join(localesDir, 'en/common.json');
  const write = (file, value) => writeFile(path.join(directory, file), JSON.stringify(value));
  const key = { locale: 'en', namespace: 'common' };
  const catalog = parseCatalog(JSON.stringify({ title: 'Release A' }), key);
  const contract = createReleaseContract(new CatalogRegistry('fixture', 'en', [catalog]).manifest(), 'en', undefined, false, false);
  await mkdir(path.dirname(source), { recursive: true });

  await withAstroOutput(directory, (site, siteServer) => withAstroOutput(directory, async (ssr, ssrServer) => {
    const siteRequests = [], ssrRequests = [];
    siteServer.on('request', request => siteRequests.push(request.url));
    ssrServer.on('request', request => ssrRequests.push(request.url));
    await build(site);
    const buildBytes = await readFile(path.join(directory, buildEvidence));
    const evidence = JSON.parse(buildBytes);
    assert.equal(evidence.publication.blocked, false);
    await assert.rejects(lstat(path.join(directory, 'dist/__saylo-build-deployment-build.json')), { code: 'ENOENT' });

    async function publish(title) {
      await writeFile(source, JSON.stringify({ title }));
      return writeCatalogRelease({ root: directory, localesDir, outDir, contract, releaseFormat: 'v3' });
    }
    const a = await publish('Release A');
    const b = await publish('Release B');
    const store = await createFileCatalogPromotionStore(outDir);
    const promotion = { store, contract };
    const promote = async release => applyCatalogPromotion(promotion, await planCatalogPromotion(promotion, release.manifestPath));
    const receipt = await promote(a);
    await write(receiptFile, receipt);
    const receiptBytes = await readFile(path.join(directory, receiptFile));
    const pointerUrl = ssr + '/catalog/current.json';
    const manifestUrl = new URL(a.manifestPath, ssr + '/catalog/').href;
    const release = await openHttpCatalogRelease(manifestUrl);
    const { boot } = await prepareRequestBoot({ catalogSource: release.catalogSource, revision: release.catalogRevision,
      locale: 'en', catalogNamespacesForRoute: () => ['common'] });
    const bootFile = 'dist/catalog/boot.json';
    await write(bootFile, { manifestUrl, boot });
    await write('dist/catalog/about-boot.json', { manifestUrl, boot });
    const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: [{
      id: 'catalog-fixture', pointerUrl, contractId: release.catalogRevision.contractId,
      routes: [{ url: ssr + '/catalog/boot.json', locale: 'en', namespaces: ['common'] },
        { url: ssr + '/catalog/about-boot.json', locale: 'en', namespaces: ['common'] }],
    }] };
    await write(endpointsFile, endpoints);
    const args = ['scripts/verify-deployment.mjs', '--build', buildEvidence, '--receipt', receiptFile, '--endpoints', endpointsFile];
    const passed = JSON.parse((await run(args, site)).stdout);
    assert.equal(passed.passed, true);
    assert.equal(passed.site.report.auditedPages, evidence.routeIndex.pages.length);
    assert.equal(passed.site.report.build.sha256, hash(buildBytes));
    assert.equal(passed.catalog.receiptSha256, hash(receiptBytes));
    assert.equal(passed.catalog.report.expected.releaseId, a.releaseId);
    assert.ok(siteRequests.includes('/sitemap.xml'));
    assert.ok(ssrRequests.includes('/catalog/current.json'));
    assert.ok(ssrRequests.includes('/catalog/boot.json'));

    async function reject(...flags) {
      let report;
      await assert.rejects(run([...args, ...flags], site), error => {
        report = JSON.parse(error.stdout);
        return error.code === 1 && report.passed === false;
      });
      return report;
    }

    async function rejectPlan(...flags) {
      const siteStart = siteRequests.length, ssrStart = ssrRequests.length;
      const report = await reject(...flags);
      assert.equal(report.error.code, 'DEPLOYMENT_PLAN_REJECTED');
      assert.equal(report.site.skipped, true);
      assert.equal(report.catalog.skipped, true);
      assert.deepEqual(siteRequests.slice(siteStart), [], 'The rejected plan must not contact the static site');
      assert.deepEqual(ssrRequests.slice(ssrStart), [], 'The rejected plan must not contact the SSR server');
    }
    const home = path.join(directory, 'dist/index.html');
    const html = await readFile(home);

    const planFile = '.saylo/deployment-plan.json';
    const planned = ['--plan', planFile];
    const plan = JSON.parse((await run([...args, '--create-plan'], site)).stdout);
    assert.equal(plan.format, 'saylo-deployment-plan/v1');
    assert.equal(plan.site.origin, site);
    assert.equal(plan.catalog.targets[0].contractId, release.catalogRevision.contractId);
    assert.equal(new URL(plan.catalog.targets[0].pointerUrl).origin, ssr);
    await write(planFile, plan);
    const plannedReport = JSON.parse((await run([...args, ...planned], site)).stdout);
    assert.equal(plannedReport.format, passed.format);
    assert.equal(plannedReport.plan.planId, plan.planId);
    assert.equal(plannedReport.passed, true);

    await withPackedSiteCli(directory, async invoke => {
      const cli = flags => invoke(['verify-site-deployment', ...flags]);
      const file = relative => path.join(directory, relative);
      await write('.saylo/packed-build-publication.json', evidence.publication);
      const unsealed = structuredClone(evidence.routeIndex);
      for (const page of unsealed.pages) delete page.htmlSha256;
      await write('.saylo/packed-build-routes.json', unsealed);
      const generated = await invoke(['create-deployment-build', '--site', site, '--publication',
        file('.saylo/packed-build-publication.json'), '--route-index', file('.saylo/packed-build-routes.json'),
        '--output-dir', file('dist')]);
      assert.equal(generated.stdout, buildBytes.toString('utf8'), 'The standalone producer must emit the same evidence as Astro.');
      const input = ['--site', site, '--build', file(buildEvidence),
        '--receipt', file(receiptFile), '--endpoints', file(endpointsFile)];
      const requestsBeforePlanning = [siteRequests.length, ssrRequests.length];
      assert.deepEqual(JSON.parse((await cli([...input, '--create-plan'])).stdout), plan);
      assert.deepEqual([siteRequests.length, ssrRequests.length], requestsBeforePlanning);
      const report = JSON.parse((await cli([...input, '--plan', file(planFile), '--verification-route-concurrency', '2',
        '--verification-request-concurrency', '1'])).stdout);
      assert.deepEqual(stableVerification(report), stableVerification(plannedReport));
      assert.deepEqual(ssrRequests.slice(requestsBeforePlanning[1]).filter(url => url.endsWith('boot.json')).sort(),
        ['/catalog/about-boot.json', '/catalog/boot.json']);

      const matrixFile = '.saylo/packed-matrix.json';
      await write(matrixFile, { format: 'saylo-deployment-matrix/v1', sites: [{
        id: 'astro-site', origin: site, build: path.basename(buildEvidence), receipt: path.basename(receiptFile),
        endpoints: path.basename(endpointsFile), plan: path.basename(planFile), routeConcurrency: 2, requestConcurrency: 1,
      }] });
      const matrix = JSON.parse((await invoke(['verify-site-deployments', '--matrix', file(matrixFile)])).stdout);
      assert.equal(matrix.format, 'saylo-deployment-verification-matrix/v1');
      assert.equal(matrix.passed, true);
      assert.deepEqual(matrix.sites.map(row => [row.id, row.status]), [['astro-site', 'passed']]);
      assert.deepEqual(stableVerification(matrix.sites[0].verification), report);

      const requestsBeforeRejection = [siteRequests.length, ssrRequests.length];
      await assert.rejects(cli([...input, '--ads', '--plan', file(planFile)]), error => {
        assert.equal(error.code, 1);
        assert.deepEqual(JSON.parse(error.stdout), {
          format: 'saylo-deployment-verification/v1', passed: false,
          site: { passed: false, skipped: true }, catalog: { passed: false, skipped: true },
          error: { code: 'DEPLOYMENT_PLAN_REJECTED', message: 'Deployment inputs differ from the approved plan.' },
        });
        return true;
      });
      assert.deepEqual([siteRequests.length, ssrRequests.length], requestsBeforeRejection);

      const carryInput = [...input, '--carry-html-evidence'];
      const carryPlan = file('.saylo/html-carry-plan.json');
      const priorBuild = file('.saylo/html-carry-build.json');
      const priorReport = file('.saylo/html-carry-verification.json');
      const urls = evidence.routeIndex.pages.map(page => page.url);
      async function verifyCarry(scope, measuredUrls) {
        const args = [...carryInput, ...scope];
        const siteStart = siteRequests.length, ssrStart = ssrRequests.length;
        const planned = await cli([...args, '--create-plan']);
        assert.deepEqual([siteRequests.length, ssrRequests.length], [siteStart, ssrStart]);
        await writeFile(carryPlan, planned.stdout);
        const result = JSON.parse((await cli([...args, '--plan', carryPlan])).stdout);
        assert.equal(result.passed, true);
        assert.equal(result.htmlEvidence.format, 'saylo-html-verification-evidence/v1');
        assert.equal(result.htmlEvidence.origin, site);
        assert.equal(result.htmlEvidence.buildSha256, hash(await readFile(file(buildEvidence))));
        assert.deepEqual(result.htmlEvidence.pages.map(row => row.url).sort(), [...urls].sort());
        assert.equal(result.site.report.coverage.html.inherited, urls.length - measuredUrls.length);
        assert.equal(result.site.report.coverage.html.checked, measuredUrls.length);
        assert.deepEqual(siteRequests.slice(siteStart).sort(),
          ['/sitemap.xml', ...measuredUrls.map(url => new URL(url).pathname)].sort());
        assert.ok(ssrRequests.slice(ssrStart).includes('/catalog/current.json'));
        assert.ok(ssrRequests.slice(ssrStart).includes('/catalog/boot.json'));
        return result;
      }
      const first = await verifyCarry([], urls);
      const latest = structuredClone(evidence);
      const article = latest.routeIndex.pages.find(page => page.kind === 'article' && page.alternates.length > 1);
      const articlePath = file('dist' + decodeURIComponent(new URL(article.url).pathname) + 'index.html');
      const articleHtml = await readFile(articlePath);
      const homePage = latest.routeIndex.pages.find(page => page.kind === 'home');
      const checkpoint = async report => {
        await writeFile(priorBuild, await readFile(file(buildEvidence)));
        await writeFile(priorReport, JSON.stringify(report));
        return ['--previous-build', priorBuild, '--previous-verification', priorReport];
      };
      const edit = async (page, output, original) => {
        const updated = Buffer.concat([original, Buffer.from('<!-- Next deployment -->')]);
        page.htmlSha256 = hash(updated);
        await writeFile(output, updated);
        await write(buildEvidence, latest);
      };
      const record = (result, url) => result.htmlEvidence.pages.find(row => row.url === url);
      try {
        const expired = latest.routeIndex.pages.find(page => page.kind === 'locale');
        const aged = structuredClone(first);
        record(aged, expired.url).verifiedAt = 0;
        const secondScope = await checkpoint(aged);
        await edit(homePage, home, html);
        const second = await verifyCarry(secondScope, [homePage.url, expired.url]);
        assert.ok(record(second, homePage.url).verifiedAt > record(first, homePage.url).verifiedAt);
        assert.ok(record(second, expired.url).verifiedAt > record(aged, expired.url).verifiedAt);
        assert.deepEqual(record(second, article.url), record(first, article.url));

        const thirdScope = await checkpoint(second);
        await edit(article, articlePath, articleHtml);
        const third = await verifyCarry(thirdScope, article.alternates.map(row => row.url));
        assert.deepEqual(record(third, homePage.url), record(second, homePage.url));
        const unchanged = latest.routeIndex.pages.find(page => page.kind === 'locale' && page.url !== expired.url);
        assert.deepEqual(record(third, unchanged.url), record(first, unchanged.url));
      } finally {
        await writeFile(home, html);
        await writeFile(articlePath, articleHtml);
        await writeFile(file(buildEvidence), buildBytes);
      }
    });

    const anotherProfile = structuredClone(endpoints);
    anotherProfile.targets[0].contractId = 'b'.repeat(64);
    await write(endpointsFile, anotherProfile);
    await rejectPlan(...planned);
    await write(endpointsFile, endpoints);

    const wrongBoot = JSON.parse(boot);
    wrongBoot.contractId = anotherProfile.targets[0].contractId;
    const otherSession = a.releaseId + ':' + wrongBoot.contractId;
    wrongBoot.snapshot.manifest.sessionId = otherSession;
    for (const outcome of wrongBoot.snapshot.catalogOutcomes) outcome.sessionId = otherSession;
    await write(bootFile, { manifestUrl, boot: JSON.stringify(wrongBoot) });
    const wrongLiveProfile = await reject(...planned);
    assert.equal(wrongLiveProfile.catalog.report.targets[0].routes[0].code, 'CATALOG_CONTRACT');
    await write(bootFile, { manifestUrl, boot });

    const previousBuild = '.saylo/previous-build.json', previousVerification = '.saylo/previous-verification.json';
    await writeFile(path.join(directory, previousBuild), buildBytes);
    await write(previousVerification, passed);
    const updatedHtml = Buffer.concat([html, Buffer.from('<!-- Approved change -->')]);
    const updatedEvidence = structuredClone(evidence);
    updatedEvidence.routeIndex.pages.find(page => page.kind === 'home').htmlSha256 = hash(updatedHtml);
    await write(buildEvidence, updatedEvidence);
    await writeFile(home, updatedHtml);
    await rejectPlan(...planned);
    const scope = ['--previous-build', previousBuild, '--previous-verification', previousVerification];
    const scopedPlan = JSON.parse((await run([...args, ...scope, '--create-plan'], site)).stdout);
    await write(planFile, scopedPlan);
    const scoped = JSON.parse((await run([...args, ...scope, ...planned], site)).stdout);
    assert.equal(scoped.plan.planId, scopedPlan.planId);
    assert.equal(scoped.site.report.coverage.sitemapChecked, true);
    assert.deepEqual(scoped.site.report.coverage.html, { selected: 1, checked: 1, unverified: 0, skipped: evidence.routeIndex.pages.length - 1 });
    assert.equal(scoped.catalog.report.targets[0].routes[0].outcome, 'verified');
    await write(previousVerification, scoped);
    await assert.rejects(run([...args, ...scope, '--create-plan'], site), /passing full deployment verification/);
    await writeFile(path.join(directory, buildEvidence), buildBytes);
    await writeFile(home, html);

    await writeFile(home, Buffer.concat([html, Buffer.from('<!-- Stale build content -->')]));
    const wrongSite = await reject();
    assert.equal(wrongSite.catalog.passed, true);
    assert.deepEqual(wrongSite.site.report.issues.map(issue => issue.code), ['build-html-mismatch']);
    await writeFile(home, html);

    const changed = await promote(b);
    await write(receiptFile, changed);
    await write(planFile, plan);
    await rejectPlan(...planned);
    await writeFile(path.join(directory, receiptFile), receiptBytes);
    const wrongRelease = await reject();
    assert.equal(wrongRelease.site.passed, true);
    assert.equal(wrongRelease.catalog.report.targets[0].pointer.code, 'CATALOG_POINTER_RELEASE');
    await applyCatalogPromotion(promotion, await planCatalogRollback(promotion, changed));
    assert.equal(JSON.parse((await run(args, site)).stdout).passed, true);
  }));
  console.log('[astro-starter] Standalone packed CLI matched the starter and carried unchanged HTML across three deployments. Full and scoped audits preserved evidence checks and rollback.');
}
