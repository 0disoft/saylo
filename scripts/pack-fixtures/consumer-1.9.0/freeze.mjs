import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRevisionI18n, createServerI18n, serializeBootSnapshot, serializeRevisionBootSnapshot } from '@0disoft/saylo-core/runtime';
import saylo, { writeCatalogRelease } from '@0disoft/saylo-vite';
import { openHttpCatalogRelease, openHttpCatalogRevision } from '@0disoft/saylo-vite/http';
import { build } from 'vite';
import { fixtureFetch, origin } from './fetch-fixture.mjs';

for (const name of ['core', 'vite']) {
  assert.equal(JSON.parse(await readFile(new URL(`../node_modules/@0disoft/saylo-${name}/package.json`, import.meta.url))).version, '1.9.0');
}
const root = fileURLToPath(new URL('./', import.meta.url));
const outDir = 'frozen';
const entry = path.join(root, 'fetch-fixture.mjs');
const output = await build({ root, configFile: false, logLevel: 'silent',
  plugins: [saylo({ localesDir: 'locales', baseLocale: 'en', initialLocale: 'fr', emitCatalogRelease: true })],
  build: { write: false, lib: { entry, formats: ['es'] } } });
const contract = JSON.parse(output[0].output.find(asset => asset.fileName === 'saylo-catalogs/contract.json').source);
const frozen = new URL('./frozen/', import.meta.url);
const fetch = fixtureFetch(frozen);
const evidence = {};
for (const releaseFormat of ['v1', 'v2', 'v3']) {
  const { manifestPath } = await writeCatalogRelease({ root, localesDir: 'locales', outDir, contract, releaseFormat });
  const url = new URL(manifestPath, origin);
  const scope = { locale: 'fr', initialNamespaces: ['common'], timeZone: 'UTC' };
  const instance = releaseFormat === 'v3'
    ? await createRevisionI18n({ ...scope, revision: await openHttpCatalogRevision(url, { contract, fetch }) })
    : await createServerI18n({ ...scope, catalogSource: (await openHttpCatalogRelease(url, { contract, fetch })).catalogSource });
  try {
    const boot = releaseFormat === 'v3' ? serializeRevisionBootSnapshot(instance.getRevisionBootSnapshot())
      : serializeBootSnapshot(instance.getBootSnapshot(), { compact: releaseFormat === 'v2' });
    evidence[releaseFormat] = { manifestPath, boot: JSON.parse(boot) };
  } finally { instance.dispose(); }
}
await writeFile(new URL('boot.json', frozen), JSON.stringify(evidence) + '\n');
