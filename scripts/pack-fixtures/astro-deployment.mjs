import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withAstroOutput } from '../astro-browser.mjs';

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

  await withAstroOutput(directory, async site => {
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
    const pointerUrl = site + '/catalog/current.json';
    const manifestUrl = new URL(a.manifestPath, site + '/catalog/').href;
    const release = await openHttpCatalogRelease(manifestUrl);
    const { boot } = await prepareRequestBoot({ catalogSource: release.catalogSource, revision: release.catalogRevision,
      locale: 'en', catalogNamespacesForRoute: () => ['common'] });
    await write('dist/catalog/boot.json', { manifestUrl, boot });
    const endpoints = { format: 'saylo-catalog-deployment-targets/v1', targets: [{
      id: 'catalog-fixture', pointerUrl, routes: [{ url: site + '/catalog/boot.json', locale: 'en', namespaces: ['common'] }],
    }] };
    await write(endpointsFile, endpoints);
    const args = ['scripts/verify-deployment.mjs', '--build', buildEvidence, '--receipt', receiptFile, '--endpoints', endpointsFile];
    const passed = JSON.parse((await run(args, site)).stdout);
    assert.equal(passed.passed, true);
    assert.equal(passed.site.report.auditedPages, evidence.routeIndex.pages.length);
    assert.equal(passed.site.report.build.sha256, hash(buildBytes));
    assert.equal(passed.catalog.receiptSha256, hash(receiptBytes));
    assert.equal(passed.catalog.report.expected.releaseId, a.releaseId);

    async function reject() {
      let report;
      await assert.rejects(run(args, site), error => {
        report = JSON.parse(error.stdout);
        return error.code === 1 && report.passed === false;
      });
      return report;
    }
    const home = path.join(directory, 'dist/index.html');
    const html = await readFile(home);
    await writeFile(home, Buffer.concat([html, Buffer.from('<!-- Stale build content -->')]));
    const wrongSite = await reject();
    assert.equal(wrongSite.catalog.passed, true);
    assert.deepEqual(wrongSite.site.report.issues.map(issue => issue.code), ['build-html-mismatch']);
    await writeFile(home, html);

    const changed = await promote(b);
    const wrongRelease = await reject();
    assert.equal(wrongRelease.site.passed, true);
    assert.equal(wrongRelease.catalog.report.targets[0].pointer.code, 'CATALOG_POINTER_RELEASE');
    await applyCatalogPromotion(promotion, await planCatalogRollback(promotion, changed));
    assert.equal(JSON.parse((await run(args, site)).stdout).passed, true);
  });
  console.log('[astro-starter] The combined gate verified both approved artifacts, rejected stale HTML and a different pointer independently, and passed after rollback.');
}
