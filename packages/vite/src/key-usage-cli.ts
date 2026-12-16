#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadProjectConfig, resolveProjectConfig } from '@0disoft/saylo-typegen/config';
import { discoverAstroRoutes, discoverSvelteKitRoutes } from './sveltekit-route-entries.js';
import { moduleCandidates } from './auto-key-modules.js';
import type { ImportResolver } from './auto-key-modules.js';
import { inspectKeyUsage } from './key-usage.js';
import type { KeyUsageOptions } from './key-usage.js';
import { draftKeyRegistration, readRegistrationInput, registerKeys } from './key-registration.js';
import { compareRouteScopes, createRouteCatalogScopesDocument, explainRouteCatalogScope, inspectRouteCatalogScopes, readRouteCatalogEntries } from './route-catalog-analysis.js';

const help = `Usage: saylo-key-usage --from <path> [options]

  --from <path>              Source file or directory relative to the root. Repeat to scan more paths.
  --root <directory>         Project root. Defaults to the current directory.
  --config <file.json>       Saylo JSON settings. Defaults to saylo.config.json in the root when present.
  --locales-dir <directory>  Override the catalog directory relative to the root.
  --base-locale <locale>     Override the base BCP 47 locale.
  --dynamic-key <key>        Retain a dynamic namespace:messageId key. Repeat for multiple keys.
  --astro                    Include Astro 7 components in scanned directories.
  --alias <name=path>        Map an import alias to a file or directory within the root. Repeat as needed.
  --discover-routes sveltekit|astro  Discover pages under src/routes or src/pages with --from src. Compare with --route-entries.
  --emit-route-entries      Print a clean discovery draft for review. Requires --discover-routes.
  --emit-message-routes     Analyze v2 refs with --route-entries and optional --message-registry <file>.
  --route-entries <file>     Recommend catalog scopes from explicit route entry files and their imports.
  --explain-route <id>       Explain one exact route ID from --route-entries, including usage locations.
  --check-scopes             Compare configured scopes with observed imports. Add --text for human output.
  --fail-missing             Fail scope checks for missing namespaces.
  --emit-route-scopes        Print a scope document for review. Requires --route-entries.
  --draft-registration      Generate a registration JSON array from JS/TS export const sayloMessages declarations.
  --register <file.json>     Preview add-only base catalog edits from explicit { key, source } entries.
  --apply                   Apply a registration preview. Requires --register and --expect-plan.
  --expect-plan <sha256>     The plan ID printed by a registration preview.
  --help, -h                Show this help.

Stdout contains a saylo-key-usage/v1 report by default or saylo-key-registration/v1 with --register.
Discovery prints saylo-route-discovery/v1. Drift, no pages or review items exit 1.
With --emit-route-entries, stdout contains saylo-route-catalog-entries/v1 or a blocked report goes to stderr.
With --route-entries, stdout contains a saylo-route-catalog-recommendations/v1 report.
With --explain-route, stdout contains saylo-route-catalog-explanation/v1. Only the selected route determines exit code 1.
With --emit-route-scopes, stdout contains saylo-route-catalog-scopes/v1 and any blocking report goes to stderr.
With --draft-registration, stdout contains the additions array and stderr contains any diagnostics.
Exit codes: 0 complete report, 1 partial report with blocking diagnostics, 2 command or input error.`;

function inside(root: string, filename: string): boolean {
  const relative = path.relative(root, filename);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function aliasResolver(root: string, aliases: readonly string[]): ImportResolver {
  const rules = new Map<string, string>();
  for (const rule of aliases) {
    const separator = rule.indexOf('=');
    const name = rule.slice(0, separator);
    const target = rule.slice(separator + 1);
    if (separator <= 0 || !/^[^./\\\s][^\\\s]*$/.test(name) || name.endsWith('/') || !target.trim())
      throw new TypeError('--alias must be an import name and a path, such as @app=src.');
    const directory = path.resolve(root, target);
    if (!inside(root, directory)) throw new RangeError('--alias target must be inside the project root.');
    if (rules.has(name)) throw new TypeError(`Duplicate import alias ${JSON.stringify(name)}.`);
    rules.set(name, directory);
  }
  return async specifier => {
    for (const [name, target] of rules) {
      if (specifier !== name && !specifier.startsWith(name + '/')) continue;
      const filename = path.resolve(target + specifier.slice(name.length));
      if (!inside(root, filename)) throw new RangeError(`Alias ${JSON.stringify(specifier)} escapes the project root.`);
      for (const candidate of moduleCandidates(filename)) {
        if (!inside(root, candidate)) continue;
        try {
          if ((await lstat(candidate)).isFile()) return candidate;
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
      throw new Error(`Cannot resolve aliased import ${JSON.stringify(specifier)} inside the project root.`);
    }
  };
}

async function loadEntries(root: string, filename: string) {
  const source = await readFile(path.resolve(root, filename), 'utf8');
  return readRouteCatalogEntries(JSON.parse(source.replace(/^\uFEFF/, '')));
}

async function run() {
  const { values } = parseArgs({ options: {
    from: { type: 'string', multiple: true }, root: { type: 'string' },
    config: { type: 'string' }, 'locales-dir': { type: 'string' }, 'base-locale': { type: 'string' },
    'dynamic-key': { type: 'string', multiple: true }, alias: { type: 'string', multiple: true },
    'check-scopes': { type: 'boolean' }, 'fail-missing': { type: 'boolean' }, text: { type: 'boolean' },
    astro: { type: 'boolean' }, 'message-registry': { type: 'string' }, 'emit-message-routes': { type:'boolean' },
    'discover-routes': { type: 'string' }, 'emit-route-entries': { type: 'boolean' },
    'route-entries': { type: 'string' }, 'emit-route-scopes': { type: 'boolean' }, 'explain-route': { type: 'string' },
    'draft-registration': { type: 'boolean' }, register: { type: 'string' }, apply: { type: 'boolean' }, 'expect-plan': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log(help);
    return;
  }
  if (!values.from?.length) throw new TypeError('Supply at least one --from <path>.');
  if (values['draft-registration'] && (values.register !== undefined || values.apply || values['expect-plan'] !== undefined))
    throw new TypeError('--draft-registration is separate from --register, --apply and --expect-plan.');
  if (values.register !== undefined && !values.register.trim()) throw new TypeError('--register must name a source file.');
  if (values.apply && (!values.register || !/^[a-f0-9]{64}$/.test(values['expect-plan'] ?? '')))
    throw new TypeError('--apply requires --register and a valid --expect-plan from the preview.');
  if (values['expect-plan'] !== undefined && !values.apply) throw new TypeError('--expect-plan requires --apply.');
  const routeEntries = values['route-entries'];
  const emitRouteScopes = values['emit-route-scopes'];
  const explainRoute = values['explain-route'];
  if ((values.text || values['fail-missing']) && !values['check-scopes']) throw new TypeError('Use --check-scopes.');
  if (values['check-scopes'] && (!routeEntries || explainRoute !== undefined || emitRouteScopes))
    throw new TypeError('--check-scopes requires --route-entries without emit or explain.');
  if (explainRoute !== undefined) {
    if (!explainRoute.trim()) throw new TypeError('--explain-route requires a nonempty route ID.');
    if (routeEntries === undefined) throw new TypeError('--explain-route requires --route-entries.');
    if (emitRouteScopes) throw new TypeError('Choose either --explain-route or --emit-route-scopes.');
  }
  if (emitRouteScopes && routeEntries === undefined) throw new TypeError('--emit-route-scopes requires --route-entries.');
  if (routeEntries !== undefined && (!routeEntries.trim() || values['draft-registration'] || values.register !== undefined))
    throw new TypeError('--route-entries requires a JSON file and is separate from registration commands.');
  for (const value of [values.root, values.config]) {
    if (value !== undefined && !value.trim()) throw new TypeError('--root and --config must name a path.');
  }
  const root = await realpath(path.resolve(values.root ?? process.cwd()));
  const discovery = values['discover-routes'];
  const emitEntries = values['emit-route-entries'];
  if (emitEntries && !discovery) throw new TypeError('--emit-route-entries requires --discover-routes.');
  if (discovery !== undefined) {
    if (discovery !== 'sveltekit' && discovery !== 'astro') throw new TypeError('Use --discover-routes sveltekit or astro.');
    if (values.from.length !== 1 || path.resolve(root, values.from[0]!) !== path.join(root, 'src'))
      throw new TypeError('Route discovery requires --from src.');
    const supported = new Set(['discover-routes', 'emit-route-entries', 'route-entries', 'root', 'from']);
    for (const option of Object.keys(values)) {
      if (!supported.has(option)) throw new TypeError(`--discover-routes cannot be combined with --${option}.`);
    }
    if (emitEntries && routeEntries !== undefined)
      throw new TypeError('Choose either --emit-route-entries or comparison with --route-entries.');
    const baseline = routeEntries === undefined ? undefined : await loadEntries(root, routeEntries);
    const report = await (discovery === 'astro' ? discoverAstroRoutes : discoverSvelteKitRoutes)(root, baseline);
    if (emitEntries && report.blocked) console.error(JSON.stringify(report));
    else console.log(JSON.stringify(emitEntries ? report.entries : report, null, 2));
    process.exitCode = report.blocked ? 1 : 0;
    return;
  }
  const configPath = path.resolve(root, values.config ?? 'saylo.config.json');
  const configGuard = values.register ? readRegistrationInput(configPath) : null;
  const loaded = values.config !== undefined || existsSync(configPath) ? loadProjectConfig(configPath) : {};
  const project = resolveProjectConfig({ ...loaded,
    ...(values['locales-dir'] === undefined ? {} : { localesDir: values['locales-dir'] }),
    ...(values['base-locale'] === undefined ? {} : { baseLocale: values['base-locale'] }),
  }, root);
  const { localesDir, baseLocale, richText } = project;
  const options: KeyUsageOptions = { root, localesDir, baseLocale, ...(richText ? { richText } : {}),
    includeKeys: { from: values.from, ...(values.astro ? { astro: true } : {}),
      ...(values['dynamic-key'] ? { dynamicKeys: values['dynamic-key'] } : {}) },
    ...(values.alias ? { resolveImport: aliasResolver(root, values.alias) } : {}),
  };
  if(values['emit-message-routes'] || values['message-registry']) {
    if(!routeEntries || !values['emit-message-routes'] || emitRouteScopes || explainRoute || values['check-scopes'] || values.register)
      throw new TypeError('Use --emit-message-routes with --route-entries.');
    const {buildMessageProject}=await import('@0disoft/saylo-typegen/v2');
    const {inspectMessageRoutes}=await import('./message-analysis.js');
    const registry=values['message-registry'] ? JSON.parse(await readFile(path.resolve(root,values['message-registry']),'utf8')) : undefined;
    const result=await inspectMessageRoutes({...options,routeEntries:await loadEntries(root,routeEntries)},await buildMessageProject(configPath,undefined,registry));
    console.log(JSON.stringify(result.evidence ?? result));
    process.exitCode=result.blocked ? 1 : 0;
    return;
  }
  if (values['draft-registration']) {
    const { entries, diagnostics, blocked } = await draftKeyRegistration(options);
    if (diagnostics.length) console.error(JSON.stringify({ format: 'saylo-key-registration-draft/v1', blocked, diagnostics }));
    if (!blocked) console.log(JSON.stringify(entries, null, 2));
    process.exitCode = blocked ? 1 : 0;
    return;
  }
  if (routeEntries !== undefined) {
    const entries = await loadEntries(root, routeEntries);
    if (explainRoute !== undefined) {
      const explanation = await explainRouteCatalogScope(options, entries, explainRoute);
      console.log(JSON.stringify(explanation, null, 2));
      process.exitCode = explanation.status === 'needs-review' ? 1 : 0;
      return;
    }
    const report = await inspectRouteCatalogScopes({ ...options, routeEntries: entries });
    if (values['check-scopes']) {
      const diff = compareRouteScopes(report, entries);
      if (values.text) {
        for (const row of diff.routes) console.log(row.routeId, 'missing', row.missing.join(','),
          'extra', row.extra.join(','), 'unresolved', row.unresolved.map(d => d.code).join(','));
        console.log('stale', diff.stale.join(','));
      } else console.log(JSON.stringify(diff));
      process.exitCode = diff.blocked || values['fail-missing'] && diff.hasMissing ? 1 : 0;
      return;
    }
    if (emitRouteScopes) {
      console.log(JSON.stringify(createRouteCatalogScopesDocument(report, entries.configuredScopes), null, 2));
      if (report.blocked) console.error(JSON.stringify(report));
    } else console.log(JSON.stringify(report));
    process.exitCode = report.blocked ? 1 : 0;
    return;
  }
  const report = values.register
    ? await registerKeys(options, path.resolve(root, values.register), [configPath, configGuard], values['expect-plan'])
    : await inspectKeyUsage(options);
  console.log(JSON.stringify(report));
  process.exitCode = report.blocked ? 1 : 0;
}

try { await run(); }
catch (error) {
  console.error(`[saylo-key-usage] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
