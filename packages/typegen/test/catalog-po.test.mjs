import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTranslationPo, serializeTranslationPo } from '../dist/catalog-po.js';

const work = () => ({ format: 'saylo-translation-work/v3', baseLocale: 'en', entries: ['pending', 'empty', 'translated'].map((id, i) => ({
  locale: 'ko', namespace: 'common', id, reason: 'add', source: 'Line\n"\\u0000 한글 😀 {count, plural, one {one} other {#}}',
  sourceHash: 'a'.repeat(64), originalTranslation: null, translation: [null, '', '<link>{count}</link>'][i],
  context: { arguments: { count: ['number'] }, richTextTags: ['link'], metadata: { description: 'Context\nsecond line', maxLength: 100, glossary: { one: '단일' } } },
})) });

test('PO roundtrip preserves ICU, literal escapes, metadata, pending tasks and explicit empty translations', () => {
  const original = work();
  const text = serializeTranslationPo(original);
  assert.match(text, /Content-Type: text\/plain/);
  assert.match(text, /charset=UTF-8\\nX-Saylo-Format:/);
  assert.deepEqual(parseTranslationPo(text, 'en'), original);
  assert.equal(original.entries[0].translation, null);
  const control = work(); control.entries[0].source = '\x00\b\t\r\n';
  assert.deepEqual(parseTranslationPo(serializeTranslationPo(control), 'en'), control);
});

test('PO fields preserve Unicode line and paragraph separators inside quoted text', () => {
  const original = work();
  original.entries[0].source = 'First\u2028Second\u2029Third';
  original.entries[1].translation = '첫째\u2028둘째\u2029셋째';
  original.entries[2].context.metadata.description = 'Line\u2028Paragraph\u2029End';

  assert.deepEqual(parseTranslationPo(serializeTranslationPo(original), 'en'), original);
});

test('gettext multiline fields and fuzzy drafts retain checkpoints without becoming approvals', () => {
  const original = work(); original.entries = [original.entries[2]];
  let text = serializeTranslationPo(original).replace('msgstr "<link>{count}</link>"', 'msgstr ""\n"<link>"\n"{count}</link>"');
  assert.deepEqual(parseTranslationPo(text, 'en'), original);
  text = text.replace('msgctxt ', '#, fuzzy\n\nmsgctxt ');
  assert.equal(parseTranslationPo(text, 'en').entries[0].translation, null);
});

test('PO distinguishes an empty continuation from a truncated opening quote', () => {
  const original = work();
  const text = serializeTranslationPo(original);
  const field = 'msgstr "<link>{count}</link>"';
  assert.deepEqual(parseTranslationPo(text.replace(field, field + '\n""'), 'en'), original);
  assert.throws(() => parseTranslationPo(text.replace(field, field + '\n"'), 'en'), /Invalid PO quoted string/);
});

test('PO decodes UTF-8 octal bytes across continuation lines and refuses invalid encodings', () => {
  const original = work(); original.entries = [original.entries[2]];
  original.entries[0].translation = '\uFEFF안녕 😀 {count}';
  const text = serializeTranslationPo(original);
  const field = text.split('\n').find(line => line.startsWith('msgstr ') && line.includes('안녕'));
  const bytes = Buffer.from(original.entries[0].translation);
  const fragments = [...bytes].map(byte => '"\\' + byte.toString(8).padStart(3, '0') + '"').join('\n');
  assert.deepEqual(parseTranslationPo(text.replace(field, 'msgstr ""\n' + fragments), 'en'), original);
  assert.throws(() => parseTranslationPo(text.replace(field, 'msgstr "\\377"'), 'en'));
  assert.throws(() => parseTranslationPo(text.replace('charset=UTF-8', 'charset=ISO-8859-1'), 'en'), /UTF-8/);
});

test('PO refuses missing checkpoints, duplicate tasks, native plurals, malformed fields and wrong locales', () => {
  const original = work(); const text = serializeTranslationPo(original);
  for (const invalid of [text.replace(/^msgctxt .*\n/m, ''), text.replace('msgstr "<link>{count}</link>"', 'msgid_plural "plural"\nmsgstr[0] "x"'),
    text.replace('msgid "Line', 'msgid "bad"\nmsgid "Line'), text.replace('X-Saylo-Format:', 'X-Other-Format:'), text + '\n#~ msgid "old"'])
    assert.throws(() => parseTranslationPo(invalid, 'en'));
  assert.throws(() => parseTranslationPo(text, 'fr'));
  original.entries.push(original.entries[0]);
  assert.throws(() => serializeTranslationPo(original));
});
