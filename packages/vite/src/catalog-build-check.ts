import path from 'node:path';
import { CatalogError, CatalogLoadError } from '@0disoft/saylo-core';
import { compareViteConfigReport, loadProjectConfig } from '@0disoft/saylo-typegen/config';
import { TranslationReviewError } from '@0disoft/saylo-typegen/review-check';
import { catalogBuildSettingFields, describeCatalogBuildSettings, resolveCatalogBuildProfile } from './catalog-build-config.js';
import { CatalogRevisionProfileError, prepareCatalogRelease, prepareCatalogRevision } from './catalog-release-build.js';
import type { CatalogRevisionProfileInput } from './catalog-release-build.js';
import { readCatalogReleaseFormat } from './catalog-release.js';

export const buildCheckFlags = ['config', 'locales-dir', 'release-format'] as const;

type BuildCheckOptions = Partial<Record<(typeof buildCheckFlags)[number] |
  'contract' | 'profiles' | 'reviews' | 'message-registry' | 'vite-report', string>> & { 'explain-config'?: boolean };
type ReadJson = (file: string) => Promise<unknown>;
type BuildCheckDiagnostic = (CatalogError['diagnostics'][number] | TranslationReviewError['diagnostics'][number] |
  { code: string; message: string; field?: string }) & { profileIndex?: number };
type BuildCheckViteReport = { status: string; command?: 'serve' | 'build'; notes: readonly unknown[];
  settings?: Record<string, unknown>; sources?: Record<string, unknown> | null };
interface BuildCheckReport {
  readonly format: 'saylo-catalog-build-check/v1' | 'saylo-catalog-revision-build-check/v1';
  readonly outcome: 'ready' | 'blocked';
  readonly diagnostics: readonly BuildCheckDiagnostic[];
  readonly releaseId?: string;
  readonly manifestPath?: string;
  readonly contractIds?: readonly string[];
  readonly configuration?: NonNullable<ReturnType<typeof describeCatalogBuildSettings>>;
  readonly vite?: BuildCheckViteReport;
}

function catalogBuildDiagnostics(error: unknown) {
  return error instanceof CatalogError || error instanceof TranslationReviewError ? error.diagnostics : [{
    code: error instanceof CatalogLoadError ? error.code : 'CATALOG_BUILD_INPUT',
    message: error instanceof Error ? error.message : String(error),
  }];
}

/** Check build inputs independently of store operations and return the CLI report. */
export async function checkCatalogBuild(values: BuildCheckOptions, readJson: ReadJson): Promise<BuildCheckReport> {
  if (values.profiles !== undefined) {
    if (!values.profiles.trim() || Object.keys(values).some(key => key !== 'profiles'))
      throw new TypeError('check-build --profiles accepts only a revision build profiles file.');
    return checkRevisionBuild(values.profiles, readJson);
  }
  const allowed = new Set<string>(['contract', 'reviews', 'message-registry', ...buildCheckFlags, 'explain-config', 'vite-report']);
  if (!values.contract?.trim() || values['locales-dir']?.trim() === '' || Object.keys(values).some(key => !allowed.has(key)))
    throw new TypeError('check-build requires --contract and accepts --locales-dir, --config, --reviews, --message-registry and --release-format.');
  if (values['vite-report']?.trim() === '') throw new TypeError('--vite-report must name a JSON file.');
  return checkBuild(values.contract, values, readJson);
}

async function checkBuild(contractFile: string, values: BuildCheckOptions, readJson: ReadJson): Promise<BuildCheckReport> {
  const format = 'saylo-catalog-build-check/v1';
  let configuration: ReturnType<typeof describeCatalogBuildSettings>;
  let vite: BuildCheckViteReport | undefined;
  const extras = () => ({ ...(configuration ? { configuration } : {}), ...(vite ? { vite } : {}) });
  try {
    const root = process.cwd();
    const config = values.config === undefined ? undefined : loadProjectConfig(values.config);
    const contract = await readJson(contractFile) as CatalogRevisionProfileInput['contract'];
    const releaseFormat = values['release-format'] === undefined ? undefined : readCatalogReleaseFormat(values['release-format']);
    const inputs = {
      ...resolveCatalogBuildProfile(contract, { localesDir: values['locales-dir'], reviews: values.reviews,
        messageRegistry: values['message-registry'] }, config),
      ...(releaseFormat === undefined ? {} : { releaseFormat }),
    };
    if (values['explain-config']) {
      // Preserve the release writer's diagnostics if the contract cannot be described.
      try { configuration = describeCatalogBuildSettings(inputs, root, values, config !== undefined); } catch { /* checked below */ }
    }
    const { releaseId, manifestPath } = await prepareCatalogRelease(root, inputs);
    if (values['vite-report'] !== undefined) {
      const filename = path.resolve(root, values['vite-report']);
      const expected = describeCatalogBuildSettings(inputs, path.dirname(filename), values, config !== undefined);
      if (!expected) throw new TypeError('A valid app catalog contract is required to compare Vite settings.');
      const { status, observed, notes, differences } = await compareViteConfigReport(filename, expected.settings, { fields: catalogBuildSettingFields });
      vite = { status, notes, ...(observed ? { command: observed.command,
        ...(values['explain-config'] ? { settings: observed.settings, sources: observed.sources ?? null } : {}) } : {}) };
      if (status !== 'match' && status !== 'unverified') {
        const diagnostics = differences.length ? differences.map(field => ({ code: 'VITE_SETTING_MISMATCH', field,
          message: `Vite and check-build differ for ${field}.` }))
          : [{ code: `VITE_REPORT_${status.toUpperCase()}`, message: 'Supply a valid Vite config report with --vite-report.' }];
        return { format, outcome: 'blocked', diagnostics, ...extras() };
      }
    }
    return { format, outcome: 'ready', releaseId, manifestPath, diagnostics: [], ...extras() };
  } catch (error) {
    return { format, outcome: 'blocked', diagnostics: catalogBuildDiagnostics(error), ...extras() };
  }
}

async function checkRevisionBuild(filename: string, readJson: ReadJson): Promise<BuildCheckReport> {
  const format = 'saylo-catalog-revision-build-check/v1';
  try {
    const data = await readJson(filename) as { format?: unknown; profiles?: unknown } | null;
    if (data?.format !== 'saylo-catalog-revision-build-profiles/v1' || !Array.isArray(data.profiles) || data.profiles.length < 2)
      throw new TypeError('Expected saylo-catalog-revision-build-profiles/v1 containing at least two app build profiles.');
    const root = path.dirname(path.resolve(filename));
    const profiles: CatalogRevisionProfileInput[] = [];
    for (const [index, value] of data.profiles.entries()) {
      try {
        const entry = value as Record<string, unknown> | null;
        if (!entry || typeof entry.contract !== 'string' ||
            Object.keys(entry).some(key => !['contract', 'config', 'localesDir', 'reviews', 'messageRegistry'].includes(key)) ||
            Object.values(entry).some(field => typeof field !== 'string' || !field.trim()))
          throw new TypeError('Each revision build profile needs a contract path and optional config, localesDir, reviews and messageRegistry paths.');
        const resolve = (key: string) => typeof entry[key] === 'string' ? path.resolve(root, entry[key]) : undefined;
        const configFile = resolve('config');
        const config = configFile === undefined ? undefined : loadProjectConfig(configFile);
        const contract = await readJson(path.resolve(root, entry.contract)) as CatalogRevisionProfileInput['contract'];
        profiles.push(resolveCatalogBuildProfile(contract, { localesDir: resolve('localesDir'), reviews: resolve('reviews'),
          messageRegistry: resolve('messageRegistry') }, config));
      } catch (error) { throw new CatalogRevisionProfileError(index, error); }
    }
    const revision = await prepareCatalogRevision({ root, profiles });
    return { format, outcome: 'ready', ...revision, diagnostics: [] };
  } catch (error) {
    const diagnostics = error instanceof CatalogRevisionProfileError
      ? catalogBuildDiagnostics(error.cause).map(issue => ({ ...issue, profileIndex: error.profileIndex }))
      : catalogBuildDiagnostics(error);
    return { format, outcome: 'blocked', diagnostics };
  }
}
