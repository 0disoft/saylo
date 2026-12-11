import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { SayloProjectConfig } from './config.js';

/** @internal The report is relative to the directory containing this file. */
export const viteConfigReportFile = '.saylo-vite-config.json';
/** @internal Shared by the Vite writer and the CLI reader. */
export const viteConfigReportFormat = 'saylo-vite-config/v1';
export const detailedViteConfigReportFormat = 'saylo-vite-config/v2';

const pathFields = ['localesDir', 'typegenOutFile', 'reviews', 'messageRegistry'] as const;
const policyFields = ['requireCompleteTranslations', 'requireReviewedTranslations'] as const;
const listFields = ['initialNamespaces', 'checkLocales'] as const;
const requiredStrings = ['baseLocale', 'initialLocale', 'timeZone', 'richTextSha256'] as const;
export const projectSettingFields = [...pathFields, ...requiredStrings, ...listFields, ...policyFields] as const;
export type ProjectSettingField = typeof projectSettingFields[number];
const viteSources = ['vite-option', 'default', 'base-locale', 'review-policy'] as const;
type ViteSettingSource = typeof viteSources[number];

function relativeLabel(root: string, filename: string) {
  const label = (path.relative(root, path.resolve(root, filename)) || '.').split(path.sep).join('/');
  return isRelativeLabel(label) ? label : null;
}

function isRelativeLabel(value: unknown): value is string {
  return typeof value === 'string' && (value === '.' ||
    !/[\\:\x00-\x1f]/.test(value) && value.split('/').every(part => part !== '' && part !== '.' && part !== '..'));
}

/** @internal Compare only shared options. Catalog text, environment and private paths stay out of the report. */
export function describeProjectSettings(config: SayloProjectConfig, root: string) {
  const optionalPath = (file: string | undefined) => file === undefined ? undefined : relativeLabel(root, file);
  const policies = config.richText ?? {};
  const richText = Object.keys(policies).sort().map(namespace => {
    const policy = policies[namespace]!;
    return [namespace, Object.keys(policy).sort().map(id => [id, [...policy[id]!].sort()])];
  });
  return {
    localesDir: relativeLabel(root, config.localesDir),
    typegenOutFile: optionalPath(config.typegen?.outFile),
    reviews: optionalPath(config.reviews),
    messageRegistry: optionalPath(config.messageRegistry),
    baseLocale: config.baseLocale,
    initialLocale: config.initialLocale ?? config.baseLocale,
    timeZone: config.timeZone ?? 'UTC',
    richTextSha256: createHash('sha256').update(JSON.stringify(richText)).digest('hex'),
    initialNamespaces: config.initialNamespaces,
    checkLocales: config.checkLocales === undefined ? undefined : [...config.checkLocales].sort(),
    requireCompleteTranslations: config.requireCompleteTranslations === true || config.requireReviewedTranslations === true,
    requireReviewedTranslations: config.requireReviewedTranslations === true,
  };
}

export function describeProjectSettingSources<Source extends 'project-config' | 'vite-option'>(config: SayloProjectConfig, declared: Source) {
  const source = (value: unknown) => value === undefined ? 'default' as const : declared;
  return {
    localesDir: declared, typegenOutFile: source(config.typegen?.outFile),
    reviews: source(config.reviews), messageRegistry: source(config.messageRegistry),
    baseLocale: declared, initialLocale: config.initialLocale === undefined ? 'base-locale' : declared,
    timeZone: source(config.timeZone), richTextSha256: source(config.richText),
    initialNamespaces: source(config.initialNamespaces), checkLocales: source(config.checkLocales),
    requireCompleteTranslations: config.requireCompleteTranslations !== true && config.requireReviewedTranslations === true
      ? 'review-policy' : source(config.requireCompleteTranslations),
    requireReviewedTranslations: source(config.requireReviewedTranslations),
  } satisfies Record<ProjectSettingField, Source | 'default' | 'base-locale' | 'review-policy'>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isViteSources(value: unknown): value is Record<ProjectSettingField, ViteSettingSource> {
  return record(value) && Object.keys(value).length === projectSettingFields.length &&
    projectSettingFields.every(field => viteSources.some(source => value[field] === source));
}

export function parseViteConfigReport(value: unknown): { command: 'build' | 'serve'; settings: Record<string, unknown>;
  sources?: Record<ProjectSettingField, ViteSettingSource> } | undefined {
  if (!record(value) || (value.format !== viteConfigReportFormat && value.format !== detailedViteConfigReportFormat) ||
      value.command !== 'build' && value.command !== 'serve' || !record(value.settings)) return;
  const { settings, command } = value;
  if (Object.keys(settings).some(field => !projectSettingFields.some(known => known === field)) ||
      !Object.hasOwn(settings, 'localesDir') ||
      !pathFields.every(field => !Object.hasOwn(settings, field) || settings[field] === null || isRelativeLabel(settings[field])) ||
      !requiredStrings.every(field => typeof settings[field] === 'string' && settings[field] !== '') ||
      !/^[a-f0-9]{64}$/.test(settings.richTextSha256 as string) ||
      !listFields.every(field => !Object.hasOwn(settings, field) ||
        (Array.isArray(settings[field]) && settings[field].every(item => typeof item === 'string'))) ||
      !policyFields.every(field => typeof settings[field] === 'boolean') ||
      settings.requireReviewedTranslations === true && settings.requireCompleteTranslations !== true) return;
  if (value.format === detailedViteConfigReportFormat) {
    if (!isViteSources(value.sources)) return;
    return { command, settings, sources: value.sources };
  }
  return { command, settings };
}

function isRedactedSetting(field: ProjectSettingField, expected: unknown, observed: unknown): boolean {
  return pathFields.some(pathField => pathField === field) && expected !== undefined && observed !== undefined &&
    (expected === null || observed === null);
}

/** @internal Compare the same redacted values across the apps that consume a Vite report. */
export async function compareViteConfigReport(filename: string, expected: Partial<Record<ProjectSettingField, unknown>>, {
  fields = projectSettingFields, allowStricterProductionPolicy = false,
}: { fields?: readonly ProjectSettingField[]; allowStricterProductionPolicy?: boolean } = {}) {
  let missing = false;
  let observed: ReturnType<typeof parseViteConfigReport>;
  try { observed = parseViteConfigReport(JSON.parse(await readFile(filename, 'utf8'))); }
  catch (error) { missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'; }
  const notes: { field: ProjectSettingField; message: string }[] = [];
  const differences: ProjectSettingField[] = [];
  if (!observed) return { status: missing ? 'missing' as const : 'invalid' as const, observed, notes, differences };
  let unverified = false;
  for (const field of fields) {
    const wanted = expected[field];
    const actual = observed.settings[field];
    if (isRedactedSetting(field, wanted, actual)) {
      unverified = true;
      notes.push({ field, message: 'An external path is redacted. Compare this setting locally.' });
    } else if (allowStricterProductionPolicy && (field === 'requireCompleteTranslations' || field === 'requireReviewedTranslations') &&
      wanted === false && actual === true) {
      notes.push({ field, message: 'Vite applies a stricter production translation policy.' });
    } else if (allowStricterProductionPolicy && field === 'reviews' && wanted === undefined && actual !== undefined &&
      !expected.requireReviewedTranslations && observed.settings.requireReviewedTranslations === true) {
      notes.push({ field, message: 'Vite uses a reviews file for its stricter production policy.' });
    } else if (!isDeepStrictEqual(wanted, actual)) differences.push(field);
  }
  return { status: differences.length ? 'different' as const : unverified ? 'unverified' as const : 'match' as const,
    observed, notes, differences };
}
