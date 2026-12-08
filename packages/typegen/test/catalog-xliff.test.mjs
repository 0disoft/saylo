import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseTranslationXliff, serializeTranslationXliff } from '../dist/catalog-xliff.js';

const icu = ' \t한글 😀 "\r\n<link>{count, plural, one {one} other {#}}</link> & help ';
const work = () => ({
  format: 'saylo-translation-work/v3', baseLocale: 'en',
  entries: [null, '', icu].map((translation, i) => ({
    locale: 'fr', namespace: 'common', id: 'message.' + i, reason: 'review', source: icu,
    sourceHash: 'a'.repeat(64), originalTranslation: '\r\noriginal', translation,
    context: { arguments: { count: ['number'] }, richTextTags: ['link'], metadata: { description: 'Line & context', maxLength: 100 } },
  })),
});

test('XLIFF roundtrip retains ICU, whitespace, context and the distinction between empty and pending', () => {
  const original = work();
  const xml = serializeTranslationXliff(original, 'fr');
  assert.match(xml, /&lt;link&gt;.*&lt;\/link&gt; &amp; help/);
  assert.match(xml, /<note category="key">common:message\.0<\/note>/);
  assert.match(xml, /<note category="description">Line &amp; context<\/note>/);
  assert.deepEqual(parseTranslationXliff(xml.replaceAll('mda:', 'ctx:').replace('xmlns:mda', 'xmlns:ctx'), 'en'), original);
  assert.equal(parseTranslationXliff(xml.replaceAll('state="translated"', 'state="initial"'), 'en').entries[2].translation, null);
  original.entries[0].source = 'New source';
  original.entries[0].translation = 'New target';
  const unitIds = input => [...input.matchAll(/<unit id="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(unitIds(serializeTranslationXliff(original, 'fr')), unitIds(xml));
});

test('XLIFF rejects incompatible structure, altered identity and XML outside the profile', () => {
  const original = work();
  const xml = serializeTranslationXliff(original, 'fr');
  for (const [input, error] of [
    [xml.replace('<xliff ', '<!DOCTYPE xliff><xliff '), /Document type/],
    [xml.replace('document:2.0', 'document:1.2'), /Unsupported/],
    [xml.replace('trgLang="fr"', 'trgLang="de"'), /identity/],
    [xml.replace(/<mda:metadata>.*?<\/mda:metadata>/, ''), /metadata/],
    [xml.replace('</source>', '<ph id="1"/></source>'), /Unsupported/],
    [xml.replace('</segment>', '</segment><segment><source>Extra</source></segment>'), /one <segment>/],
    [xml.replace('state="initial"', 'state="final"'), /Invalid segment state/],
    [xml.replace(/(<unit .+?<\/unit>)/s, '$1$1'), /Duplicate translation workfile entry/],
  ]) assert.throws(() => parseTranslationXliff(input, 'en'), error);
  assert.throws(() => serializeTranslationXliff(original, 'ko'), /no translation tasks/);
  original.entries[0].source = '\x00';
  assert.throws(() => serializeTranslationXliff(original, 'fr'), /XML 1.0 cannot represent/);
});

test('XLIFF CLI checks both checkpoints, previews ICU changes and keeps approval explicit', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'saylo-xliff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'locales', 'en'), { recursive: true });
  await mkdir(path.join(root, 'locales', 'fr'), { recursive: true });
  const write = (name, value) => writeFile(path.join(root, name), JSON.stringify(value));
  const cli = fileURLToPath(new URL('../dist/catalog-cli.js', import.meta.url));
  const run = (expected, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const source = 'Hello {name} & help';
  const current = 'Bonjour {name}';
  const translation = 'Salut {name} & aide';
  const base = 'locales/en/common.json', target = 'locales/fr/common.json';
  await write('saylo.config.json', { localesDir: 'locales', baseLocale: 'en', reviews: 'reviews.json' });
  await write(base, { title: source });
  await write(target, { title: current });
  assert.match(run(2, 'export', '--format', 'xliff', '--locales', 'fr,de').error.message, /one target locale/);
  const exported = run(0, 'export', '--format', 'xliff', '--locales', 'fr', '--out-file', 'work.xliff');
  assert.deepEqual(exported.writtenFiles, [path.join(root, 'work.xliff')]);
  const xml = await readFile(path.join(root, 'work.xliff'), 'utf8');
  assert.equal(parseTranslationXliff(xml, 'en').entries[0].originalTranslation, current);
  const edited = xml.replace(current + '</target>', 'Salut {name} &amp; aide</target>').replace('state="translated"', 'state="final"');
  await writeFile(path.join(root, 'work.xlf'), edited);
  const preview = run(0, 'import', '--file', 'work.xlf', '--dry-run', '--diff');
  assert.deepEqual(preview.writtenFiles, []);
  assert.match(preview.diff, /Salut \{name\} & aide/);
  await write(base, { title: 'Changed {name}' });
  assert.equal(run(1, 'import', '--file', 'work.xlf', '--apply').diagnostics[0].code, 'SOURCE_CONFLICT');
  assert.equal(JSON.parse(await readFile(path.join(root, target), 'utf8')).title, current);
  await write(base, { title: source });
  await write(target, { title: 'Newer {name}' });
  assert.equal(run(1, 'import', '--file', 'work.xlf', '--apply').diagnostics[0].code, 'TRANSLATION_CONFLICT');
  await write(target, { title: current });
  assert.equal(run(0, 'import', '--file', 'work.xlf', '--apply').changes[0].translation, translation);
  await assert.rejects(readFile(path.join(root, 'reviews.json')), { code: 'ENOENT' });
  assert.equal(run(0, 'approve', '--file', 'work.xlf', '--apply').changes.length, 1);
  assert.equal(run(0, 'check').diagnostics.length, 0);
  await writeFile(path.join(root, 'broken.xlf'), Uint8Array.of(0xC0, 0xAF));
  assert.match(run(2, 'import', '--file', 'broken.xlf', '--dry-run').error.message, /UTF-8|utf-8/);
});
