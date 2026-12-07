import { readFile } from 'node:fs/promises';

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

export async function readTranslationSelectionEntries(file: string, baseLocale: string, targets?: readonly string[]):
  Promise<readonly TranslationWorkIdentity[]> {
  const value: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  const isObject = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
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
  targets?: readonly string[]): Promise<ReadonlySet<string>> {
  const entries = await readTranslationSelectionEntries(file, baseLocale, targets);
  return new Set(entries.map(workIdentity));
}
