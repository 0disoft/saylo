import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { inspectProject } from './catalog-audit.js';
import { CatalogUsageError } from './catalog-cli-options.js';
import { loadProjectConfig } from './config.js';
import type { SayloProjectConfig } from './config.js';
import { describeProjectSettings, isRedactedSetting, parseViteConfigReport, projectSettingFields } from './project-settings.js';
import type { ProjectSettingField } from './project-settings.js';
import { renderCatalogTypes } from './render.js';

const help = `Usage: saylo doctor [--config <file.json>] [--vite-report <file.json>] [--json]

Check Node.js and installed Saylo versions, the shared JSON config, catalog
contracts and completeness, and the configured declaration file. Defaults to
saylo.config.json in the current directory. --vite-report compares the config
with a report written by Saylo's Vite plugin. Reads local files only.

Exit codes: 0 healthy, 1 findings, 2 invalid usage. --help shows this help.`;
const packageIds = ['core', 'react', 'svelte', 'typegen', 'vite', 'vue'] as const;
type PackageName = `@0disoft/saylo-${typeof packageIds[number]}`;
type InstalledPackage = { name: PackageName; status: 'installed'; version: string } |
  { name: PackageName; status: 'missing' | 'unreadable' };
type Diagnostics = { code: string; message: string; file?: string; id?: string; field?: ProjectSettingField }[];
type TypeStatus = 'not-configured' | 'skipped' | 'current' | 'missing' | 'stale' | 'unreadable';
type ViteReportStatus = 'match' | 'different' | 'unverified' | 'missing' | 'invalid' | 'skipped';
type ViteReportNote = { field: ProjectSettingField; message: string };

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function fileLabel(root: string, file: string): string {
  return (path.relative(root, file) || '.').split(path.sep).join('/');
}

async function inspectPackage(name: PackageName, directories: readonly string[], declared: boolean): Promise<InstalledPackage | undefined> {
  // Read manifests directly because these packages do not export package.json.
  for (const directory of directories) {
    try {
      const manifest = JSON.parse(await readFile(path.join(directory, name, 'package.json'), 'utf8'));
      if (manifest?.name === name && typeof manifest.version === 'string' &&
          /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(manifest.version)) {
        return { name, status: 'installed', version: manifest.version };
      }
      return { name, status: 'unreadable' };
    } catch (error) {
      if (!isMissing(error)) return { name, status: 'unreadable' };
    }
  }
  return declared ? { name, status: 'missing' } : undefined;
}

async function checkPackages(root: string, cliVersion: string, diagnostics: Diagnostics) {
  const manifestPath = path.join(root, 'package.json');
  let declared: Record<string, unknown> = {};
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid manifest.');
    declared = { ...manifest.dependencies, ...manifest.devDependencies };
  } catch (error) {
    if (!isMissing(error)) diagnostics.push({ code: 'PACKAGE_MANIFEST_UNREADABLE', file: 'package.json',
      message: 'Read package.json as a JSON object so declared packages can be checked.' });
  }

  const localRequire = createRequire(manifestPath);
  const directories = localRequire.resolve.paths('@0disoft/saylo-core') ?? [];
  const results = await Promise.all(packageIds.map(id => {
    const name = `@0disoft/saylo-${id}` as const;
    return inspectPackage(name, directories, Object.hasOwn(declared, name));
  }));
  const installed = results.filter(result => result !== undefined);
  for (const item of installed) {
    if (item.status === 'missing') diagnostics.push({ code: 'PACKAGE_MISSING',
      message: `${item.name} is declared but not installed. Install the project dependencies.` });
    else if (item.status === 'unreadable') diagnostics.push({ code: 'PACKAGE_UNREADABLE',
      message: `${item.name} has an unreadable or invalid manifest. Reinstall the package.` });
    else if (item.status === 'installed' && item.version !== cliVersion) diagnostics.push({ code: 'PACKAGE_VERSION_MISMATCH',
      message: `${item.name} is ${item.version}; this saylo CLI is ${cliVersion}. Use the same version for all Saylo packages.` });
  }
  return installed;
}

async function compareOutput(file: string, expected: string): Promise<TypeStatus> {
  try {
    if (!(await stat(file)).isFile()) return 'unreadable';
    return await readFile(file, 'utf8') === expected ? 'current' : 'stale';
  } catch (error) { return isMissing(error) ? 'missing' : 'unreadable'; }
}

async function compareViteReport(root: string, filename: string, config: SayloProjectConfig | undefined, diagnostics: Diagnostics) {
  const file = fileLabel(root, filename);
  let status: ViteReportStatus = 'skipped';
  let command: 'build' | 'serve' | undefined;
  const notes: ViteReportNote[] = [];
  if (!config) return { file, status, notes };

  let observed: ReturnType<typeof parseViteConfigReport>;
  try { observed = parseViteConfigReport(JSON.parse(await readFile(filename, 'utf8'))); }
  catch (error) { status = isMissing(error) ? 'missing' : 'invalid'; }
  if (!observed) {
    status = status === 'missing' ? 'missing' : 'invalid';
    diagnostics.push({ code: `VITE_REPORT_${status.toUpperCase()}`, file,
      message: 'Run Vite with Saylo configReport enabled, then point --vite-report to the generated JSON.' });
    return { file, status, notes };
  }

  command = observed.command;
  const expected = describeProjectSettings(config, path.dirname(filename));
  status = 'match';
  for (const field of projectSettingFields) {
    const wanted = expected[field];
    const actual = observed.settings[field];
    if (isRedactedSetting(field, wanted, actual)) {
      if (status === 'match') status = 'unverified';
      notes.push({ field, message: 'An external path is redacted. Compare this setting locally.' });
    } else if ((field === 'requireCompleteTranslations' || field === 'requireReviewedTranslations') && wanted === false && actual === true) {
      notes.push({ field, message: 'Vite applies a stricter production translation policy.' });
    } else if (field === 'reviews' && wanted === undefined && actual !== undefined &&
      !expected.requireReviewedTranslations && observed.settings.requireReviewedTranslations === true) {
      notes.push({ field, message: 'Vite uses a reviews file for its stricter production policy.' });
    } else if (!isDeepStrictEqual(wanted, actual)) {
      status = 'different';
      diagnostics.push({ code: 'VITE_SETTING_MISMATCH', file, field, message: `Vite and the shared config differ for ${field}.` });
    }
  }
  return { file, status, command, notes };
}

export async function runDoctor(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: {
    config: { type: 'string' }, 'vite-report': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(help); return; }
  if (values.config !== undefined && !values.config.trim()) throw new CatalogUsageError('--config must name a JSON file.');
  const viteReportFile = values['vite-report'];
  if (viteReportFile !== undefined && !viteReportFile.trim()) throw new CatalogUsageError('--vite-report must name a JSON file.');

  const root = process.cwd();
  const diagnostics: Diagnostics = [];
  const cli = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const node = process.versions.node;
  const requiredNode: string = cli.engines.node;
  const nodeSupported = requiredNode === `${node.split('.')[0]}.x`;
  if (!nodeSupported) diagnostics.push({ code: 'NODE_VERSION_UNSUPPORTED',
    message: `Node.js ${node} is running. This Saylo CLI requires Node.js ${requiredNode}.` });
  const packages = await checkPackages(root, cli.version, diagnostics);

  const filename = path.resolve(root, values.config ?? 'saylo.config.json');
  const configFile = fileLabel(root, filename);
  let configStatus: 'valid' | 'missing' | 'invalid' = 'valid';
  let config: SayloProjectConfig | undefined;
  try { config = loadProjectConfig(filename); }
  catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    const missing = isMissing(cause);
    configStatus = missing ? 'missing' : 'invalid';
    diagnostics.push({ code: missing ? 'CONFIG_MISSING' : 'CONFIG_INVALID', file: configFile,
      message: missing ? 'Choose a config with --config or create saylo.config.json.' :
        error instanceof TypeError ? error.message : 'Check that this file is readable JSON and uses a valid Saylo project config.' });
  }

  let catalogs: { status: 'skipped' | 'unreadable' | 'valid' | 'invalid'; locales?: readonly string[] } = { status: 'skipped' };
  const outFile = config?.typegen?.outFile;
  let types: TypeStatus = !config || outFile ? 'skipped' : 'not-configured';
  if (config) {
    const { baseLocale } = config;
    const localesDir = fileLabel(root, config.localesDir);
    const inspected = await inspectProject(config).catch(() => {
      catalogs = { status: 'unreadable' };
      diagnostics.push({ code: 'CATALOGS_UNREADABLE', file: localesDir,
        message: 'Check catalog directory access, locale directory names, and symlinks.' });
      return undefined;
    });
    if (inspected) {
      const { inspection, report } = inspected;
      catalogs = { status: report.diagnostics.length ? 'invalid' : 'valid', locales: report.locales };
      for (const issue of report.diagnostics) {
        diagnostics.push({ code: issue.code, file: path.posix.join(localesDir, issue.sourceName), message: issue.message,
          ...(issue.id === undefined ? {} : { id: issue.id }) });
      }
      const invalidBase = inspection.invalidCatalogs.some(file => file.locale === baseLocale) ||
        report.diagnostics.some(issue => issue.code === 'MISSING_BASE_CATALOG' || issue.code === 'UNKNOWN_RICH_POLICY');
      if (outFile && !invalidBase) {
        const expected = renderCatalogTypes(inspection.files.map(file => file.catalog), baseLocale);
        types = await compareOutput(outFile, expected);
        if (types !== 'current') diagnostics.push({ code: `TYPES_${types.toUpperCase()}`, file: fileLabel(root, outFile),
          message: types === 'unreadable' ? 'Check that the configured declaration is a readable file.' :
            'Run saylo-typegen with the same --config to regenerate declarations.' });
      }
    }
  }

  const vite = viteReportFile === undefined ? undefined : await compareViteReport(root, path.resolve(root, viteReportFile), config, diagnostics);
  const report = { format: 'saylo-doctor/v1', ok: diagnostics.length === 0,
    environment: { node, requiredNode, nodeSupported, saylo: cli.version }, packages,
    config: { status: configStatus, file: configFile }, catalogs,
    typegen: { status: types, ...(outFile === undefined ? {} : { file: fileLabel(root, outFile) }) },
    ...(vite === undefined ? {} : { vite }), diagnostics };
  console.log(values.json ? JSON.stringify(report) : [
    `[saylo:doctor] Node.js ${node} (requires ${requiredNode}), Saylo ${cli.version}`,
    ...packages.map(item => `  ${item.name} ${item.status === 'installed' ? item.version : item.status}`),
    `Config: ${configStatus} · Catalogs: ${catalogs.status} · Types: ${types}`,
    ...(vite === undefined ? [] : [`Vite settings: ${vite.status}${vite.command === undefined ? '' : ` (${vite.command})`}`,
      ...vite.notes.map(note => `  ${note.field}: ${note.message}`)]),
    ...diagnostics.map(issue => `${issue.code}${issue.file ? ` ${issue.file}` : ''}${issue.id === undefined ? '' : ` [${issue.id}]`}: ${issue.message}`),
  ].join('\n'));
  process.exitCode = report.ok ? 0 : 1;
}
