import { createHash } from 'node:crypto';
import path from 'node:path';
import type { SayloProjectConfig } from './config.js';

/** @internal The report is relative to the directory containing this file. */
export const viteConfigReportFile = '.saylo-vite-config.json';
/** @internal Shared by the Vite writer and the CLI reader. */
export const viteConfigReportFormat = 'saylo-vite-config/v1';

const pathFields = ['localesDir', 'typegenOutFile', 'reviews', 'messageRegistry'] as const;
const policyFields = ['requireCompleteTranslations', 'requireReviewedTranslations'] as const;
const listFields = ['initialNamespaces', 'checkLocales'] as const;
const requiredStrings = ['baseLocale', 'initialLocale', 'timeZone', 'richTextSha256'] as const;
export const projectSettingFields = [...pathFields, ...requiredStrings, ...listFields, ...policyFields] as const;
export type ProjectSettingField = typeof projectSettingFields[number];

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

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseViteConfigReport(value: unknown): { command: 'build' | 'serve'; settings: Record<string, unknown> } | undefined {
  if (!record(value) || value.format !== viteConfigReportFormat ||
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
  return { command, settings };
}

export function isRedactedSetting(field: ProjectSettingField, expected: unknown, observed: unknown): boolean {
  return pathFields.some(pathField => pathField === field) && expected !== undefined && observed !== undefined &&
    (expected === null || observed === null);
}
