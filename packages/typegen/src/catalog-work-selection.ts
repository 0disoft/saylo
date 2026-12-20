import { readFile } from 'node:fs/promises';
import type { MessageRegistry } from './message-registry.js';

export interface TranslationWorkIdentity {
  readonly locale: string;
  readonly namespace: string;
  readonly id: string;
}

const format = 'saylo-translation-selection/v1';

export function workIdentity({ locale, namespace, id }: TranslationWorkIdentity): string {
  return JSON.stringify([locale, namespace, id]);
}

export function isWorkIdentity(entry: Record<string, unknown>, baseLocale: string):
  entry is Record<string, unknown> & TranslationWorkIdentity {
  const { locale, namespace, id } = entry;
  if (typeof locale !== 'string' || locale === baseLocale || typeof namespace !== 'string' || !namespace ||
      namespace.startsWith('.') || /[:/\\\x00-\x1f]/.test(namespace) || typeof id !== 'string' || !id || id.includes(':')) return false;
  try { return Intl.getCanonicalLocales(locale)[0] === locale; }
  catch { return false; }
}

export function createTranslationSelection(baseLocale: string, entries: readonly TranslationWorkIdentity[]) {
  return { format, baseLocale, entries };
}

export function encodeManagedSelection(baseLocale: string, entries: readonly TranslationWorkIdentity[], registry: MessageRegistry) {
  return { format: 'saylo-translation-selection/v2', baseLocale, projectId: registry.document.projectId,
    entries: entries.map(({ locale, namespace, id }) => {
      const messageId = registry.byKey.get(namespace + ':' + id);
      if (messageId === undefined) throw new TypeError('Selection has an unknown current message key.');
      return { locale, messageId };
    }) };
}

export async function readTranslationSelectionEntries(file: string, baseLocale: string, targets?: readonly string[], registry?: MessageRegistry):
  Promise<readonly TranslationWorkIdentity[]> {
  return parseTranslationSelectionEntries(await readFile(file), baseLocale, targets, registry);
}

export function parseTranslationSelectionEntries(input: string | Uint8Array, baseLocale: string, targets?: readonly string[], registry?: MessageRegistry):
  readonly TranslationWorkIdentity[] {
  const source = typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
  let value: unknown = JSON.parse(source.replace(/^\uFEFF/, ''));
  const isObject = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
  if (registry) {
    if (!isObject(value) || Object.keys(value).length !== 4 || value.format !== 'saylo-translation-selection/v2' ||
        value.baseLocale !== baseLocale || value.projectId !== registry.document.projectId || !Array.isArray(value.entries))
      throw new TypeError('Expected a managed selection for this project.');
    value = createTranslationSelection(baseLocale, value.entries.map(entry => {
      if (!isObject(entry) || Object.keys(entry).length !== 2 || typeof entry.locale !== 'string' || typeof entry.messageId !== 'string')
        throw new TypeError('Invalid managed selection entry.');
      const key = registry.byId.get(entry.messageId);
      if (!key) throw new TypeError('Selection refers to an unknown or retired message.');
      const split = key.indexOf(':');
      return { locale: entry.locale, namespace: key.slice(0, split), id: key.slice(split + 1) };
    }));
  }
  if (!isObject(value) || Object.keys(value).length !== 3 || value.format !== format ||
      value.baseLocale !== baseLocale || !Array.isArray(value.entries))
    throw new TypeError('Expected a saylo-translation-selection/v1 file with the project base locale.');
  const keys = new Set<string>();
  const locales = targets && new Set(targets);
  const entries: TranslationWorkIdentity[] = [];
  for (const entry of value.entries) {
    if (!isObject(entry) || Object.keys(entry).length !== 3 || !isWorkIdentity(entry, baseLocale))
      throw new TypeError('Invalid translation selection entry. Specify locale, namespace and id.');
    const key = workIdentity(entry);
    if (keys.has(key)) throw new TypeError(`Duplicate translation selection entry: ${key}`);
    if (locales && !locales.has(entry.locale)) throw new RangeError(`Translation selection locale is outside the export targets: ${entry.locale}`);
    keys.add(key);
    entries.push(entry);
  }
  return entries;
}

export async function readTranslationSelection(file: string, baseLocale: string,
  targets?: readonly string[], registry?: MessageRegistry): Promise<ReadonlySet<string>> {
  const entries = await readTranslationSelectionEntries(file, baseLocale, targets, registry);
  return new Set(entries.map(workIdentity));
}
