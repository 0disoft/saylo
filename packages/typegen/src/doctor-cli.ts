import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspectProject } from './catalog-audit.js';
import { CatalogUsageError } from './catalog-cli-options.js';
import { loadProjectConfig } from './config.js';
import type { SayloProjectConfig } from './config.js';
import { renderCatalogTypes } from './render.js';

const help = `Usage: saylo doctor [--config <file.json>] [--json]

Check Node.js and installed Saylo versions, the shared JSON config, catalog
contracts and completeness, and the configured declaration file. Defaults to
saylo.config.json in the current directory. Reads local files only.

Exit codes: 0 healthy, 1 findings, 2 invalid usage. --help shows this help.`;
const packageIds = ['core', 'react', 'svelte', 'typegen', 'vite', 'vue'] as const;
type PackageName = `@0disoft/saylo-${typeof packageIds[number]}`;
type InstalledPackage = { name: PackageName; status: 'installed'; version: string } |
  { name: PackageName; status: 'missing' | 'unreadable' };
type Diagnostics = { code: string; message: string; file?: string; id?: string }[];
type TypeStatus = 'not-configured' | 'skipped' | 'current' | 'missing' | 'stale' | 'unreadable';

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

export async function runDoctor(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: {
    config: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(help); return; }
  if (values.config !== undefined && !values.config.trim()) throw new CatalogUsageError('--config must name a JSON file.');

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

  const report = { format: 'saylo-doctor/v1', ok: diagnostics.length === 0,
    environment: { node, requiredNode, nodeSupported, saylo: cli.version }, packages,
    config: { status: configStatus, file: configFile }, catalogs,
    typegen: { status: types, ...(outFile === undefined ? {} : { file: fileLabel(root, outFile) }) }, diagnostics };
  console.log(values.json ? JSON.stringify(report) : [
    `[saylo:doctor] Node.js ${node} (requires ${requiredNode}), Saylo ${cli.version}`,
    ...packages.map(item => `  ${item.name} ${item.status === 'installed' ? item.version : item.status}`),
    `Config: ${configStatus} · Catalogs: ${catalogs.status} · Types: ${types}`,
    ...diagnostics.map(issue => `${issue.code}${issue.file ? ` ${issue.file}` : ''}${issue.id === undefined ? '' : ` [${issue.id}]`}: ${issue.message}`),
  ].join('\n'));
  process.exitCode = report.ok ? 0 : 1;
}
