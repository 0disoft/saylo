import { createHash } from 'node:crypto';
import { SaxesParser } from 'saxes';
import type { SaxesTagNS } from 'saxes';
import { crowdinSegmentState, crowdinTranslation } from './crowdin-xliff.js';
import { parseTranslationWorkfile } from './catalog-workfile.js';
import type { TranslationWorkEntry, TranslationWorkfile } from './catalog-workfile.js';

const XLIFF = 'urn:oasis:names:tc:xliff:document:2.0';
const METADATA = 'urn:oasis:names:tc:xliff:metadata:2.0';
const CHECKPOINT = 'saylo-checkpoint';
const invalid = (message: string) => new TypeError(`XLIFF 2.0: ${message}`);
const unitId = ({ locale, namespace, id, messageId }: TranslationWorkEntry) =>
  'u-' + createHash('sha256').update(JSON.stringify(messageId === undefined ? [locale, namespace, id] : [locale, messageId])).digest('hex');
const checkpointFormat = 'saylo-xliff-checkpoint/v1';
export type XliffProfile = 'crowdin';
interface XliffCheckpoint {
  readonly format: typeof checkpointFormat;
  readonly locale: string;
  readonly work: TranslationWorkfile;
}
const checkpointId = (checkpoint: XliffCheckpoint) =>
  'saylo-' + createHash('sha256').update(JSON.stringify(checkpoint)).digest('hex');
const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;' };

function xml(text: string) {
  if (/[^\u0009\u000a\u000d\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(text))
    throw invalid('XML 1.0 cannot represent a character in this text. Use JSON or PO for this workfile.');
  return text.replace(/[&<>"\r]/g, char => escapes[char]!);
}

function contextNotes(entry: TranslationWorkEntry) {
  const { context } = entry;
  if (!context) return [];
  const notes: [string, string][] = [];
  if (Object.keys(context.arguments).length) notes.push(['arguments', Object.entries(context.arguments)
    .map(([name, types]) => `${name}: ${types.join(' | ')}`).join('\n')]);
  if (context.richTextTags !== null) notes.push(['rich-tags', context.richTextTags.join(', ') || '(none)']);
  const metadata = context.metadata;
  if (metadata?.description) notes.push(['description', metadata.description]);
  if (metadata?.maxLength) notes.push(['max-length', String(metadata.maxLength)]);
  if (metadata?.screenshots?.length) notes.push(['screenshots', metadata.screenshots.join('\n')]);
  if (metadata?.glossary && Object.keys(metadata.glossary).length) notes.push(['glossary', Object.entries(metadata.glossary)
    .map(([term, guidance]) => `${term}: ${guidance}`).join('\n')]);
  return notes;
}

function localeWork(work: TranslationWorkfile, locale: string) {
  const entries = work.entries.filter(entry => entry.locale === locale);
  if (entries.length === 0) throw invalid(`There are no translation tasks for ${JSON.stringify(locale)}.`);
  return parseTranslationWorkfile(JSON.stringify({ ...work, entries }), work.baseLocale);
}

/** One bilingual document and one unsegmented ICU message per unit. */
export function serializeTranslationXliff(work: TranslationWorkfile, locale: string): string {
  return serializeDocument(localeWork(work, locale), locale);
}

/** Pair a plain bilingual file with an immutable local checkpoint. */
export function serializeTranslationXliffExchange(work: TranslationWorkfile, locale: string) {
  const selected = localeWork(work, locale);
  const checkpoint: XliffCheckpoint = { format: checkpointFormat, locale,
    work: { ...selected, entries: selected.entries.map(entry => ({ ...entry, translation: null })) } };
  return { source: serializeDocument(selected, locale, checkpointId(checkpoint)), checkpoint };
}

function serializeDocument(work: TranslationWorkfile, locale: string, externalId?: string): string {
  const metadataNamespace = externalId ? '' : ` xmlns:mda="${METADATA}"`;
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>',
    `<xliff xmlns="${XLIFF}"${metadataNamespace} version="2.0" srcLang="${xml(work.baseLocale)}" trgLang="${xml(locale)}">`,
    `  <file id="${externalId ?? 'saylo'}">`];
  for (const entry of work.entries) {
    const { source, translation, ...checkpoint } = entry;
    lines.push(`    <unit id="${unitId(entry)}" canResegment="no">`);
    if (!externalId) {
      const meta = xml(JSON.stringify({ format: work.format, baseLocale: work.baseLocale, projectId: work.projectId, entry: checkpoint }));
      lines.push(`      <mda:metadata><mda:metaGroup category="${CHECKPOINT}"><mda:meta type="workfile">${meta}</mda:meta></mda:metaGroup></mda:metadata>`);
    }
    lines.push(`      <notes><note category="key">${xml(`${entry.namespace}:${entry.id}`)}</note>`);
    for (const [category, text] of contextNotes(entry)) lines.push(`        <note category="${category}">${xml(text)}</note>`);
    lines.push('      </notes>', `      <segment state="${translation === null ? 'initial' : 'translated'}">`,
      `        <source xml:space="preserve">${xml(source)}</source>`);
    if (translation !== null) lines.push(`        <target xml:space="preserve">${xml(translation)}</target>`);
    lines.push('      </segment>', '    </unit>');
  }
  return [...lines, '  </file>', '</xliff>', ''].join('\n');
}

const children: Record<string, readonly string[]> = {
  xliff: ['file'], file: ['unit'], unit: ['metadata', 'notes', 'segment'],
  metadata: ['metaGroup'], metaGroup: ['meta'], notes: ['note'], segment: ['source', 'target'],
};
const textElements = new Set(['meta', 'note', 'source', 'target']);
const metadataElements = new Set(['metadata', 'metaGroup', 'meta']);
interface Element {
  readonly name: string;
  readonly tag: SaxesTagNS;
  readonly children: Element[];
  readonly text: string[];
}
const attr = (element: Element, name: string) => element.tag.attributes[name]?.value;

function one(element: Element, name: string): Element;
function one(element: Element, name: string, optional: true): Element | undefined;
function one(element: Element, name: string, optional = false) {
  const found = element.children.filter(child => child.name === name);
  if (found.length > 1 || (!found.length && !optional)) throw invalid(`Expected ${optional ? 'at most' : 'exactly'} one <${name}> in <${element.name}>.`);
  return found[0];
}

function parseDocument(source: string, profile?: XliffProfile) {
  const parser = new SaxesParser({ xmlns: true });
  let root: Element | undefined;
  const stack: Element[] = [];
  parser.on('error', error => { throw invalid(error.message); });
  parser.on('doctype', () => { throw invalid('Document type declarations are outside this profile.'); });
  parser.on('xmldecl', declaration => {
    if (declaration.version !== '1.0' || (declaration.encoding && !/^utf-8$/i.test(declaration.encoding)))
      throw invalid('Expected XML 1.0 and UTF-8.');
  });
  parser.on('opentag', tag => {
    const name = tag.local;
    const parent = stack.at(-1);
    const fileNotes = profile === 'crowdin' && parent?.name === 'file' && name === 'notes';
    if (tag.uri !== (metadataElements.has(name) ? METADATA : XLIFF) ||
        (parent ? !fileNotes && (!Object.hasOwn(children, parent.name) || !children[parent.name]!.includes(name)) : name !== 'xliff' || root))
      throw invalid(`Unsupported <${tag.name}> in ${parent ? `<${parent.name}>` : 'document'}. Use one plain-text segment per unit.`);
    const element: Element = { name, tag, children: [], text: [] };
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  parser.on('closetag', () => { stack.pop(); });
  const append = (text: string) => {
    const element = stack.at(-1);
    if (element && textElements.has(element.name)) element.text.push(text);
    else if (/[^ \t\r\n]/.test(text)) throw invalid('Unexpected text outside source, target or notes.');
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.write(source).close();
  if (!root) throw invalid('Missing document root.');
  return root;
}

function bilingualFile(source: string, baseLocale: string, profile?: XliffProfile, allowEmpty = false) {
  const root = parseDocument(source, profile);
  const locale = attr(root, 'trgLang');
  if (attr(root, 'version') !== '2.0' || attr(root, 'srcLang') !== baseLocale || !locale || locale === baseLocale)
    throw invalid('Expected version 2.0 and matching source and target language fields.');
  const file = one(root, 'file');
  if (profile === 'crowdin') one(file, 'notes', true);
  const units = profile === 'crowdin' ? file.children.filter(child => child.name === 'unit') : file.children;
  if (attr(file, 'translate') === 'no' || (!allowEmpty && !units.length))
    throw invalid('Expected the bilingual Saylo file and at least one unit.');
  return { file, locale, units };
}

function readSegment(unit: Element, baseLocale: string, locale: string, profile?: XliffProfile) {
  if (attr(unit, 'translate') === 'no') throw invalid('A work unit cannot be marked non-translatable.');
  one(unit, 'notes', true);
  const segment = one(unit, 'segment');
  const original = one(segment, 'source');
  const target = one(segment, 'target', true);
  const segmentState = attr(segment, 'state');
  const state = profile === 'crowdin' ? crowdinSegmentState(segmentState, target && attr(target, 'state')) : segmentState ?? 'initial';
  if (!['initial', 'translated', 'reviewed', 'final'].includes(state) || (state !== 'initial' && !target) ||
      (attr(original, 'xml:lang') ?? baseLocale) !== baseLocale || (target && (attr(target, 'xml:lang') ?? locale) !== locale) ||
      (target && (attr(target, 'order') ?? '1') !== '1')) throw invalid('Invalid segment state, language or target order.');
  return { source: original.text.join(''), state, target: target ? target.text.join('') : null };
}

export function parseTranslationXliff(source: string, baseLocale: string): TranslationWorkfile {
  const { file, locale, units } = bilingualFile(source, baseLocale);
  if (attr(file, 'id') !== 'saylo') throw invalid('Expected the bilingual Saylo file or its separate checkpoint.');
  let format: string | undefined, projectId: string | undefined;
  const entries = units.map(unit => {
    const group = one(one(unit, 'metadata'), 'metaGroup');
    const meta = one(group, 'meta');
    if (attr(group, 'category') !== CHECKPOINT || attr(meta, 'type') !== 'workfile') throw invalid('Missing Saylo unit checkpoint.');
    const checkpoint = JSON.parse(meta.text.join(''));
    const entry = checkpoint?.entry;
    if (checkpoint?.baseLocale !== baseLocale || typeof checkpoint?.format !== 'string' ||
        (format !== undefined && (format !== checkpoint.format || projectId !== checkpoint.projectId)) || !entry || entry.locale !== locale ||
        Object.hasOwn(entry, 'source') || Object.hasOwn(entry, 'translation') ||
        attr(unit, 'id') !== unitId(entry))
      throw invalid('Unit identity, language or workfile checkpoint differs.');
    format = checkpoint.format;
    projectId = checkpoint.projectId;
    const segment = readSegment(unit, baseLocale, locale);
    return { ...entry, source: segment.source, translation: segment.state === 'initial' ? null : segment.target };
  });
  return parseTranslationWorkfile(JSON.stringify({ format, baseLocale, projectId, entries }), baseLocale);
}

export function readExchangeCheckpoint(source: string, baseLocale?: string, targetLocale?: string): XliffCheckpoint {
  const raw = JSON.parse(source.replace(/^\uFEFF/, ''));
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || Object.keys(raw).length !== 3 ||
      raw.format !== checkpointFormat || typeof raw.locale !== 'string' ||
      (targetLocale !== undefined && raw.locale !== targetLocale) || !Object.hasOwn(raw, 'work'))
    throw invalid('Invalid external checkpoint format or target language.');
  const language = baseLocale ?? raw.work?.baseLocale;
  if (typeof language !== 'string' || !language) throw invalid('Invalid external checkpoint source language.');
  const work = parseTranslationWorkfile(JSON.stringify(raw.work), language);
  return { format: checkpointFormat, locale: raw.locale, work };
}

function validateExchangeFile(file: Element, checkpoint: XliffCheckpoint) {
  const { work, locale } = checkpoint;
  if (attr(file, 'id') !== checkpointId(checkpoint) ||
      !work.entries.length || work.entries.some(entry => entry.locale !== locale || entry.translation !== null))
    throw invalid('The XLIFF file does not match its external checkpoint.');
}

type ExternalUnitIssueCode = 'UNKNOWN_UNIT' | 'DUPLICATE_UNIT' | 'MISSING_UNIT' | 'INVALID_UNIT' | 'SOURCE_CHANGED';
type ExternalUnitMatch =
  | { unitId: string; entry?: TranslationWorkEntry; code: ExternalUnitIssueCode; error: unknown }
  | { unitId: string; entry: TranslationWorkEntry; segment: ReturnType<typeof readSegment>; translation: string | null };

function* matchExternalUnits(units: readonly Element[], expected: ReadonlyMap<string, TranslationWorkEntry>,
  baseLocale: string, locale: string, profile?: XliffProfile): Iterable<ExternalUnitMatch> {
  const seen = new Set<string>();
  for (const unit of units) {
    const id = attr(unit, 'id') ?? '';
    const entry = expected.get(id);
    if (!entry || seen.has(id)) {
      yield { unitId: id, ...(entry ? { entry } : {}), code: entry ? 'DUPLICATE_UNIT' : 'UNKNOWN_UNIT',
        error: invalid('Unknown or duplicate external work unit.') };
      continue;
    }
    seen.add(id);
    let segment: ReturnType<typeof readSegment>;
    try {
      if (one(unit, 'metadata', true)) throw invalid('External work units must use their separate checkpoint.');
      segment = readSegment(unit, baseLocale, locale, profile);
    } catch (error) {
      yield { unitId: id, entry, code: 'INVALID_UNIT', error };
      continue;
    }
    if (segment.source !== entry.source) {
      yield { unitId: id, entry, code: 'SOURCE_CHANGED', error: invalid(`Source differs for ${entry.namespace}:${entry.id}.`) };
      continue;
    }
    const translation = segment.state === 'initial' ? null : segment.target;
    yield { unitId: id, entry, segment, translation: profile === 'crowdin'
      ? crowdinTranslation(translation, segment.source, entry.originalTranslation) : translation };
  }
  for (const [id, entry] of expected) if (!seen.has(id))
    yield { unitId: id, entry, code: 'MISSING_UNIT', error: invalid('The XLIFF file is missing expected work units.') };
}

export function parseTranslationXliffExchange(source: string, checkpointSource: string, baseLocale: string,
  profile?: XliffProfile): TranslationWorkfile {
  const { file, locale, units } = bilingualFile(source, baseLocale, profile);
  const checkpoint = readExchangeCheckpoint(checkpointSource, baseLocale, locale);
  validateExchangeFile(file, checkpoint);
  const { work } = checkpoint;
  const expected = new Map(work.entries.map(entry => [unitId(entry), entry]));
  const translations = new Map<string, string | null>();
  for (const unit of matchExternalUnits(units, expected, baseLocale, locale, profile)) {
    if ('code' in unit) throw unit.error;
    translations.set(unit.unitId, unit.translation);
  }
  return { ...work, entries: [...expected].map(([id, entry]) => ({ ...entry, translation: translations.get(id)! })) };
}

type CrowdinUnitOutcome = 'missing' | 'invalid' | 'source-changed' | 'pending' | 'source-copy' | 'completed';
interface CrowdinReturnUnit {
  readonly unitId: string;
  readonly namespace: string;
  readonly id: string;
  readonly messageId?: string;
  readonly outcome: CrowdinUnitOutcome;
  readonly state?: string;
  readonly target?: 'absent' | 'empty' | 'text';
  readonly targetMatchesSource?: boolean;
}
interface CrowdinReturnDiagnostic {
  readonly code: ExternalUnitIssueCode | 'INVALID_CHECKPOINT' | 'INVALID_XLIFF' | 'CHECKPOINT_MISMATCH';
  readonly unitId?: string;
  readonly message: string;
}
interface CrowdinReturnReport {
  readonly format: 'saylo-crowdin-return/v1';
  readonly outcome: 'compatible' | 'blocked';
  readonly baseLocale?: string;
  readonly locale?: string;
  readonly units: readonly CrowdinReturnUnit[];
  readonly diagnostics: readonly CrowdinReturnDiagnostic[];
  readonly summary: { readonly expectedUnits: number; readonly returnedUnits: number;
    readonly outcomes: Readonly<Record<CrowdinUnitOutcome, number>>;
    readonly emptyTargets: number; readonly completedEmptyTargets: number } | null;
}

/** Inspect the pair with the same checks as import, while collecting independent unit issues. */
export function inspectCrowdinXliffReturn(source: string, checkpointSource: string): CrowdinReturnReport {
  const format = 'saylo-crowdin-return/v1';
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  const blocked = (code: CrowdinReturnDiagnostic['code'], error: unknown, languages?: { baseLocale: string; locale: string }):
    CrowdinReturnReport => ({ format, outcome: 'blocked', ...languages, units: [], summary: null, diagnostics: [{ code, message: message(error) }] });
  let checkpoint: XliffCheckpoint;
  try { checkpoint = readExchangeCheckpoint(checkpointSource); }
  catch (error) { return blocked('INVALID_CHECKPOINT', error); }
  const { work, locale } = checkpoint;
  const { baseLocale } = work;
  const languages = { baseLocale, locale };
  let returned: ReturnType<typeof bilingualFile>;
  try { returned = bilingualFile(source, baseLocale, 'crowdin', true); }
  catch (error) { return blocked('INVALID_XLIFF', error, languages); }
  try {
    if (returned.locale !== locale) throw invalid('Invalid external checkpoint format or target language.');
    validateExchangeFile(returned.file, checkpoint);
  } catch (error) { return blocked('CHECKPOINT_MISMATCH', error, languages); }

  const expected = new Map(work.entries.map(entry => [unitId(entry), entry]));
  const byId = new Map<string, CrowdinReturnUnit>();
  const diagnostics: CrowdinReturnDiagnostic[] = [];
  const outcomes: Record<CrowdinUnitOutcome, number> = { missing: 0, invalid: 0, 'source-changed': 0, pending: 0, 'source-copy': 0, completed: 0 };
  let emptyTargets = 0, completedEmptyTargets = 0;
  for (const match of matchExternalUnits(returned.units, expected, baseLocale, locale, 'crowdin')) {
    const { unitId, entry } = match;
    if ('code' in match) {
      diagnostics.push({ code: match.code, unitId, message: message(match.error) });
      if (!entry || match.code === 'DUPLICATE_UNIT') continue;
    }
    if (!entry) continue;
    const { namespace, id, messageId } = entry;
    const identity = { unitId, namespace, id, ...(messageId ? { messageId } : {}) };
    let unit: CrowdinReturnUnit;
    if ('code' in match) {
      const outcome = match.code === 'MISSING_UNIT' ? 'missing' : match.code === 'SOURCE_CHANGED' ? 'source-changed' : 'invalid';
      unit = { ...identity, outcome };
    } else {
      const { state, target } = match.segment;
      const outcome = state === 'initial' ? 'pending' : match.translation === null ? 'source-copy' : 'completed';
      if (target === '') {
        emptyTargets++;
        if (outcome === 'completed') completedEmptyTargets++;
      }
      unit = { ...identity, outcome, state, target: target === null ? 'absent' : target === '' ? 'empty' : 'text',
        targetMatchesSource: target === match.segment.source };
    }
    outcomes[unit.outcome]++;
    byId.set(unitId, unit);
  }
  return { format, outcome: diagnostics.length ? 'blocked' : 'compatible', ...languages,
    units: [...expected.keys()].map(id => byId.get(id)!), diagnostics,
    summary: { expectedUnits: expected.size, returnedUnits: returned.units.length, outcomes, emptyTargets, completedEmptyTargets } };
}
