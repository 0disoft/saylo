import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'vite';
import { fixtureFetch, origin } from './fetch-fixture.mjs';

const output = await build({ configFile: false, logLevel: 'silent',
  build: { ssr: 'consumer.ts', rolldownOptions: { preserveEntrySignatures: 'strict' } } });
const entry = output.output.find(chunk => chunk.type === 'chunk' && chunk.isEntry);
const { restoreBoot, translate } = await import(new URL(`./dist/${entry.fileName}`, import.meta.url));
const frozen = new URL('./frozen/', import.meta.url);
const cases = JSON.parse(await readFile(new URL('boot.json', frozen)));

for (const [release, bootFormat] of [['v1', 'saylo-boot-v1'], ['v2', 'saylo-boot-v2'], ['v3', 'saylo-revision-boot/v1']]) {
  const { manifestPath, boot } = cases[release];
  assert.equal(boot.format, bootFormat);
  const paths = [];
  const instance = await restoreBoot(new URL(manifestPath, origin), JSON.stringify(boot), fixtureFetch(frozen, paths), release === 'v3');
  try {
    assert.deepEqual(translate(instance), { greeting: 'Bonjour Saylo', items: 'Un article' });
    assert.deepEqual(paths, release === 'v3' ? [] : [manifestPath], 'Hydration uses the boot catalogs.');
    await instance.setNamespaces(['help']);
    assert.equal(instance.t('help:label'), 'Help from the base catalog');
    assert.ok(paths.length > 1, 'Lazy loading fetched the frozen release and catalog artifacts.');
    assert.ok(paths.includes(manifestPath));
    assert.ok(paths.some(file => file !== manifestPath));
  } finally { instance.dispose(); }
}
console.log('[pack] 1.9.0 consumer: generated types, v1/v2/v3 catalogs, three frozen boot encodings and lazy fallback passed.');
