#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CatalogError, CatalogLoadError } from '@0disoft/saylo-core';
import { compareViteConfigReport, loadProjectConfig } from '@0disoft/saylo-typegen/config';
import { TranslationReviewError } from '@0disoft/saylo-typegen/review-check';
import { parseDeploymentRequestConcurrency, parseDeploymentRouteConcurrency } from './catalog-deployment-audit.js';
import { applyCatalogPromotion, applyCatalogRollout, applyCatalogTransition, collectFileCatalogStorageListing, createCatalogDeploymentTargets, createFileCatalogPromotionStore,
  planCatalogPromotion, planCatalogRetention, planCatalogRollback, planCatalogRollout, planCatalogRolloutRollback,
  planCatalogTransition, planCatalogTransitionRollback, readCatalogReleaseInventory, verifyCatalogDeployment } from './catalog-promotion.js';
import type { CatalogDeploymentApp, CatalogPromotionProfile, CatalogPromotionVerificationOptions, CatalogTransitionIntent,
  CatalogTransitionOptions } from './catalog-promotion.js';
import { CatalogRevisionProfileError, prepareCatalogRelease, prepareCatalogRevision } from './catalog-release-build.js';
import type { CatalogRevisionProfileInput } from './catalog-release-build.js';
import { catalogBuildSettingFields, describeCatalogBuildSettings, resolveCatalogBuildProfile } from './catalog-build-config.js';
import { readCatalogReleaseFormat } from './catalog-release.js';
import { readCatalogVerificationConcurrency } from './catalog-release-preflight.js';

const help = `Usage: saylo-catalog-release <plan|apply|rollback> --store <directory> --contract <file.json> [options]
       saylo-catalog-release <plan|apply|rollback> --store <directory> --profiles <file.json> [options]
       saylo-catalog-release <transition-plan|transition-apply|transition-rollback> --store <directory> --profiles <file.json> --transition <file.json> [options]
       saylo-catalog-release create-deployment-targets --deployment-map <file.json>
       saylo-catalog-release verify-deployment --receipt <file.json> --endpoints <file.json> [options]
       saylo-catalog-release create-deployment-build --site <origin> --publication <file.json> --route-index <file.json> --output-dir <directory>
       saylo-catalog-release verify-site-deployment --site <origin> --build <file.json> --receipt <file.json> --endpoints <file.json> [options]
       saylo-catalog-release plan-site-deployments --matrix <file.json> [--concurrency <1-32>]
       saylo-catalog-release verify-site-deployments --matrix <file.json> [--concurrency <1-32>] [--request-concurrency <count>]
       saylo-catalog-release check-build --contract <file.json> [--locales-dir <directory>] [--config <file.json>] [options]
       saylo-catalog-release check-build --profiles <build-profiles.json>
       saylo-catalog-release inventory --store <directory> --manifest <path> [--against <path>]
       saylo-catalog-release storage-list --store <directory>
       saylo-catalog-release retention --store <directory> --listing <file.json> --minimum-age-ms <ms> [options]

  inventory --manifest <path> [--against <path>]    List immutable files and optional reuse candidates as JSON.
  storage-list                                     Collect local object paths and modification times as JSON.
  retention --listing <file.json>                   Report protected, deferred and unreferenced catalog objects.
  --minimum-age-ms <ms>                             Minimum retention age at the listing timestamp.
  --retain-manifest <path>                          Protect an additional rollback or browser manifest. Repeatable.
  --retain-rollout-receipt <file.json>               Protect both roots from a rollout in this store. Repeatable.
  --retain-transition-receipt <file.json>            Protect both transition roots through retainUntil. Repeatable.
  --fail-on-incomplete                             Print the retention report and exit 1 when evidence is incomplete.
  plan --manifest <releases/<sha256>/manifest.json>  Verify a candidate and print a promotion plan.
  apply --plan <file.json>                          Revalidate and apply a saved plan. Prints a receipt.
  rollback --receipt <file.json>                    Verify and print a plan to restore the prior manifest.
  --reviews <file.json>                             Approval ledger for an app that requires reviews.
  --message-registry <file.json>                    Persistent identities for a managed app contract.
  check-build                                      Check catalog release inputs and print JSON without writing artifacts.
  --locales-dir <directory>                         Catalog directory for check-build (default: locales or the config value).
  --config <file.json>                              Read check-build paths and rich-text policies from Saylo JSON config.
  --release-format <v1|v2|v3>                       Choose the check-build release format (default: v1, or v3 for managed contracts).
  --explain-config                                 Include effective check-build settings and their sources.
  --vite-report <file.json>                        Compare check-build settings with a Vite config report.
  --profiles <file.json>                            Revision build inputs with check-build, or policy inputs for rollout commands.
  --current-profiles <file.json>                    Optional policy inputs for the active root during a transition.
  --transition <file.json>                          Transition intent or fresh traffic confirmations.
  create-deployment-targets --deployment-map <file.json>
                                                    Print SSR audit targets from build contracts and explicit route mappings.
  verify-deployment --receipt <file.json> --endpoints <file.json>
                                                    Compare an applied receipt with live pointers and route boot data.
  create-deployment-build --help                    Fingerprint built HTML and print v1 deployment evidence.
  verify-site-deployment --help                     Plan or verify a live site and its SSR catalog from build evidence.
  plan-site-deployments --help                      Create offline deployment plans for several sites.
  verify-site-deployments --help                    Verify several sites from their approved plans and evidence.
  --verification-concurrency <1-32>                Concurrent catalog reads (default 8) or deployment targets (default 4).
  --verification-route-concurrency <1-32>          Concurrent routes per deployment target (default 1).
  --verification-request-concurrency <count>      Maximum in-flight SSR audit GETs across deployment targets.
  --verification-max-requests <count>              Cap GETs per deployment target (default 128).
  --verification-max-artifact-bytes <bytes>        Cap an individual artifact read.
  --verification-max-total-bytes <bytes>           Cap physical artifact reads in one verification.
  --verification-timeout-ms <ms>                   Set an optional verification deadline.
  --verification-report                            Write a JSON verification report to stderr.
  --help, -h                                        Show this help.

The local store uses current.json and immutable files under releases/ and, for v2 and v3, blobs/.
The inventory reads manifests and any namespace indexes. Promotion verifies object availability and integrity before apply changes the pointer.`;

const readJson = async (file: string) => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));

const verificationFlags = ['verification-concurrency', 'verification-max-artifact-bytes', 'verification-max-total-bytes',
  'verification-timeout-ms', 'verification-report'] as const;
const buildCheckFlags = ['config', 'locales-dir', 'release-format'] as const;

function catalogBuildDiagnostics(error: unknown) {
  return error instanceof CatalogError || error instanceof TranslationReviewError ? error.diagnostics : [{
    code: error instanceof CatalogLoadError ? error.code : 'CATALOG_BUILD_INPUT',
    message: error instanceof Error ? error.message : String(error),
  }];
}

async function checkBuild(contractFile: string, values: Partial<Record<(typeof buildCheckFlags)[number] |
  'reviews' | 'message-registry' | 'vite-report', string>> & { 'explain-config'?: boolean }) {
  const format = 'saylo-catalog-build-check/v1';
  let configuration: ReturnType<typeof describeCatalogBuildSettings>;
  let vite: { status: string; command?: 'serve' | 'build'; notes: readonly unknown[];
    settings?: Record<string, unknown>; sources?: Record<string, unknown> | null } | undefined;
  const extras = () => ({ ...(configuration ? { configuration } : {}), ...(vite ? { vite } : {}) });
  try {
    const root = process.cwd();
    const config = values.config === undefined ? undefined : loadProjectConfig(values.config);
    const contract = await readJson(contractFile);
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
        console.log(JSON.stringify({ format, outcome: 'blocked', diagnostics, ...extras() }));
        process.exitCode = 1;
        return;
      }
    }
    console.log(JSON.stringify({ format, outcome: 'ready', releaseId, manifestPath, diagnostics: [], ...extras() }));
  } catch (error) {
    console.log(JSON.stringify({ format, outcome: 'blocked', diagnostics: catalogBuildDiagnostics(error), ...extras() }));
    process.exitCode = 1;
  }
}

async function checkRevisionBuild(filename: string) {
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
        const contract = await readJson(path.resolve(root, entry.contract));
        profiles.push(resolveCatalogBuildProfile(contract, { localesDir: resolve('localesDir'), reviews: resolve('reviews'),
          messageRegistry: resolve('messageRegistry') }, config));
      } catch (error) { throw new CatalogRevisionProfileError(index, error); }
    }
    const revision = await prepareCatalogRevision({ root, profiles });
    console.log(JSON.stringify({ format, outcome: 'ready', ...revision, diagnostics: [] }));
  } catch (error) {
    const diagnostics = error instanceof CatalogRevisionProfileError
      ? catalogBuildDiagnostics(error.cause).map(issue => ({ ...issue, profileIndex: error.profileIndex }))
      : catalogBuildDiagnostics(error);
    console.log(JSON.stringify({ format, outcome: 'blocked', diagnostics }));
    process.exitCode = 1;
  }
}

function readInteger(value: string | undefined, name: string, minimum: number) {
  if (value === undefined) return;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum)
    throw new TypeError(`--${name} must be a safe integer of at least ${minimum}.`);
  return number;
}

function verificationSettings(values: Partial<Record<Exclude<(typeof verificationFlags)[number], 'verification-report'>, string>>) {
  const limit = values['verification-concurrency'];
  if (limit !== undefined && !/^\d+$/.test(limit))
    throw new TypeError('--verification-concurrency must be an integer between 1 and 32.');
  return {
    concurrency: limit === undefined ? undefined : readCatalogVerificationConcurrency(Number(limit)),
    maxArtifactBytes: readInteger(values['verification-max-artifact-bytes'], 'verification-max-artifact-bytes', 0),
    maxTotalBytes: readInteger(values['verification-max-total-bytes'], 'verification-max-total-bytes', 0),
    timeoutMs: readInteger(values['verification-timeout-ms'], 'verification-timeout-ms', 1),
  };
}

async function readProfiles(file: string, minimum = 2): Promise<CatalogPromotionProfile[]> {
  const data = await readJson(file) as { format?: unknown; profiles?: unknown } | null;
  if (data?.format !== 'saylo-catalog-rollout-profiles/v1' || !Array.isArray(data.profiles) || data.profiles.length < minimum)
    throw new TypeError('Expected saylo-catalog-rollout-profiles/v1 containing at least ' + minimum + ' app contracts.');
  const directory = path.dirname(path.resolve(file));
  return Promise.all(data.profiles.map(async (item: unknown) => {
    const entry = item as Record<string, unknown> | null;
    if (!entry || !Object.hasOwn(entry, 'contract') ||
        Object.keys(entry).some(key => !['contract', 'reviews', 'messageRegistry'].includes(key)) ||
        Object.values(entry).some(value => typeof value !== 'string' || !value.trim()))
      throw new TypeError('Each rollout profile needs a contract path and optional reviews and messageRegistry paths.');
    const resolve = (value: unknown) => path.resolve(directory, value as string);
    return { contract: await readJson(resolve(entry.contract)),
      ...(entry.reviews === undefined ? {} : { reviews: resolve(entry.reviews) }),
      ...(entry.messageRegistry === undefined ? {} : { messageRegistry: resolve(entry.messageRegistry) }) };
  }));
}

async function createDeploymentTargets(args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: {
    'deployment-map': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: saylo-catalog-release create-deployment-targets --deployment-map <file.json>\n' +
      'Reads saylo-catalog-deployment-map/v1 and prints targets for verify-deployment. File references are relative to the map.');
    return;
  }
  const filename = values['deployment-map'];
  if (!filename?.trim()) throw new TypeError('create-deployment-targets requires --deployment-map.');
  const data = await readJson(filename) as { format?: unknown; apps?: unknown } | null;
  if (data?.format !== 'saylo-catalog-deployment-map/v1' || Object.keys(data).length !== 2 || !Array.isArray(data.apps) || !data.apps.length)
    throw new TypeError('Expected saylo-catalog-deployment-map/v1 with at least one app.');
  const root = path.dirname(path.resolve(filename));
  const apps = await Promise.all(data.apps.map(async (item: unknown) => {
    const entry = item as Record<string, unknown> | null;
    if (!entry || typeof entry.contract !== 'string' || !entry.contract.trim())
      throw new TypeError('Each deployment app needs a contract file.');
    const { routeCatalogScopesFile, routeRecommendations: recommendationsFile, ...app } = entry;
    for (const file of [routeCatalogScopesFile, recommendationsFile]) {
      if (file !== undefined && (typeof file !== 'string' || !file.trim()))
        throw new TypeError('Scope and recommendation file references must be nonempty paths.');
    }
    if ('routeCatalogScopesDocument' in app) throw new TypeError('Use routeCatalogScopesFile to reference a scopes document.');
    const [contract, routeRecommendations, routeCatalogScopesDocument] = await Promise.all([
      readJson(path.resolve(root, entry.contract)),
      typeof recommendationsFile === 'string' ? readJson(path.resolve(root, recommendationsFile)) : undefined,
      typeof routeCatalogScopesFile === 'string' ? readJson(path.resolve(root, routeCatalogScopesFile)) : undefined,
    ]);
    return { ...app, contract, ...(recommendationsFile === undefined ? {} : { routeRecommendations }),
      ...(routeCatalogScopesFile === undefined ? {} : { routeCatalogScopesDocument }) } as CatalogDeploymentApp;
  }));
  console.log(JSON.stringify(createCatalogDeploymentTargets(apps)));
}

async function createDeploymentBuild(args: readonly string[]) {
  const { values: { site, publication, 'route-index': routeIndex, 'output-dir': outputDirectory, help } } = parseArgs({
    args: [...args], options: { site: { type: 'string' }, publication: { type: 'string' },
      'route-index': { type: 'string' }, 'output-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (help) {
    console.log('Usage: saylo-catalog-release create-deployment-build --site <origin> --publication <file.json> ' +
      '--route-index <file.json> --output-dir <directory>');
    return;
  }
  if (!site?.trim() || !publication?.trim() || !routeIndex?.trim() || !outputDirectory?.trim())
    throw new TypeError('create-deployment-build requires --site, --publication, --route-index and --output-dir.');
  const [{ createDeploymentBuildEvidence }, report, index] = await Promise.all([
    import('./site-deployment/build-evidence.js'), readJson(publication), readJson(routeIndex),
  ]);
  const evidence = await createDeploymentBuildEvidence({ origin: site, publication: report, routeIndex: index, outputDirectory });
  process.stdout.write(JSON.stringify(evidence));
}

async function main(args: readonly string[]) {
  if (args[0] === 'create-deployment-targets') { await createDeploymentTargets(args.slice(1)); return; }
  if (args[0] === 'create-deployment-build') { await createDeploymentBuild(args.slice(1)); return; }
  if (args[0] === 'plan-site-deployments' || args[0] === 'verify-site-deployments') {
    const { runSiteDeploymentMatrixCli } = await import('./site-deployment/deployment-matrix.mjs');
    process.exitCode = await runSiteDeploymentMatrixCli(args.slice(1), args[0]);
    return;
  }
  if (args[0] === 'verify-site-deployment') {
    const { runSiteDeploymentCli } = await import('./site-deployment/deployment-cli.mjs');
    process.exitCode = await runSiteDeploymentCli(args.slice(1));
    return;
  }
  const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: {
    store: { type: 'string' }, contract: { type: 'string' }, profiles: { type: 'string' }, reviews: { type: 'string' },
    'message-registry': { type: 'string' }, manifest: { type: 'string' },
    config: { type: 'string' }, 'locales-dir': { type: 'string' }, 'release-format': { type: 'string' },
    'explain-config': { type: 'boolean' }, 'vite-report': { type: 'string' },
    against: { type: 'string' }, 'verification-concurrency': { type: 'string' },
    'verification-max-artifact-bytes': { type: 'string' }, 'verification-max-total-bytes': { type: 'string' },
    'verification-timeout-ms': { type: 'string' }, 'verification-report': { type: 'boolean' },
    endpoints: { type: 'string' }, 'verification-max-requests': { type: 'string' }, 'verification-route-concurrency': { type: 'string' },
    'verification-request-concurrency': { type: 'string' },
    listing: { type: 'string' }, 'minimum-age-ms': { type: 'string' }, 'retain-manifest': { type: 'string', multiple: true },
    'retain-rollout-receipt': { type: 'string', multiple: true },
    'retain-transition-receipt': { type: 'string', multiple: true },
    transition: { type: 'string' }, 'current-profiles': { type: 'string' },
    'fail-on-incomplete': { type: 'boolean' },
    plan: { type: 'string' }, receipt: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(help); return; }
  const [command] = positionals;
  if (positionals.length === 1 && command === 'check-build') {
    if (values.profiles !== undefined) {
      if (!values.profiles.trim() || Object.keys(values).some(key => key !== 'profiles'))
        throw new TypeError('check-build --profiles accepts only a revision build profiles file.');
      await checkRevisionBuild(values.profiles);
      return;
    }
    const allowed = new Set<string>(['contract', 'reviews', 'message-registry', ...buildCheckFlags, 'explain-config', 'vite-report']);
    if (!values.contract?.trim() || values['locales-dir']?.trim() === '' || Object.keys(values).some(key => !allowed.has(key)))
      throw new TypeError('check-build requires --contract and accepts --locales-dir, --config, --reviews, --message-registry and --release-format.');
    if (values['vite-report']?.trim() === '') throw new TypeError('--vite-report must name a JSON file.');
    await checkBuild(values.contract, values);
    return;
  }
  if (buildCheckFlags.some(flag => values[flag] !== undefined))
    throw new TypeError('--config, --locales-dir and --release-format are only supported by check-build.');
  if (values['explain-config'] !== undefined || values['vite-report'] !== undefined)
    throw new TypeError('--explain-config and --vite-report are only supported by check-build.');
  if (positionals.length === 1 && command === 'verify-deployment') {
    if (!values.receipt || !values.endpoints || Object.keys(values).some(key =>
      key !== 'receipt' && key !== 'endpoints' && key !== 'verification-max-requests' && key !== 'verification-route-concurrency' &&
      key !== 'verification-request-concurrency' &&
      !(key !== 'verification-report' && verificationFlags.some(flag => flag === key))))
      throw new TypeError('verify-deployment requires --receipt and --endpoints with optional verification limits.');
    const { concurrency, maxArtifactBytes, maxTotalBytes, timeoutMs } = verificationSettings(values);
    const routeConcurrency = parseDeploymentRouteConcurrency(values['verification-route-concurrency']);
    const requestConcurrency = parseDeploymentRequestConcurrency(values['verification-request-concurrency']);
    const maxRequests = readInteger(values['verification-max-requests'], 'verification-max-requests', 1);
    const [receipt, targets] = await Promise.all([readJson(values.receipt), readJson(values.endpoints)]);
    const report = await verifyCatalogDeployment(receipt, targets, {
      routeConcurrency, ...(concurrency === undefined ? {} : { concurrency }), ...(maxRequests === undefined ? {} : { maxRequests }),
      ...(requestConcurrency === undefined ? {} : { requestConcurrency }),
      ...(maxArtifactBytes === undefined ? {} : { maxArtifactBytes }), ...(maxTotalBytes === undefined ? {} : { maxTotalBytes }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    console.log(JSON.stringify(report));
    if (report.outcome === 'rejected') process.exitCode = 1;
    return;
  }
  if (values.endpoints !== undefined || values['verification-max-requests'] !== undefined)
    throw new TypeError('--endpoints and --verification-max-requests require verify-deployment.');
  if (values['verification-route-concurrency'] !== undefined)
    throw new TypeError('--verification-route-concurrency requires verify-deployment or verify-site-deployment.');
  if (values['verification-request-concurrency'] !== undefined)
    throw new TypeError('--verification-request-concurrency requires verify-deployment or verify-site-deployment.');
  const transition = command === 'transition-plan' || command === 'transition-apply' || command === 'transition-rollback';
  if (command !== 'plan' && command !== 'apply' && command !== 'rollback' && !transition && verificationFlags.some(flag => values[flag] !== undefined))
    throw new TypeError('Verification options are only supported by plan, apply and rollback.');
  if (!transition && (values.transition !== undefined || values['current-profiles'] !== undefined))
    throw new TypeError('--transition and --current-profiles require a transition command.');
  const age = values['minimum-age-ms'];
  if (positionals.length === 1 && command === 'storage-list') {
    if (!values.store || Object.keys(values).some(name => name !== 'store'))
      throw new TypeError('storage-list requires --store.');
    console.log(JSON.stringify(await collectFileCatalogStorageListing(values.store)));
    return;
  }
  if (positionals.length === 1 && command === 'retention') {
    if (!values.store || !values.listing || age === undefined ||
        (['contract', 'reviews', 'message-registry', 'plan', 'receipt', 'manifest', 'against'] as const)
          .some(name => values[name] !== undefined))
      throw new TypeError('retention requires --store, --listing and --minimum-age-ms; see --help for pin options.');
    if (!/^\d+$/.test(age)) throw new TypeError('--minimum-age-ms must be a nonnegative safe integer.');
    const store = await createFileCatalogPromotionStore(values.store);
    const report = await planCatalogRetention(store, {
      listing: await readJson(values.listing), minimumAgeMs: Number(age), retainedManifests: values['retain-manifest'] ?? [],
      retainedRolloutReceipts: await Promise.all((values['retain-rollout-receipt'] ?? []).map(readJson)),
      retainedTransitionReceipts: await Promise.all((values['retain-transition-receipt'] ?? []).map(readJson)),
    });
    console.log(JSON.stringify(report));
    if (values['fail-on-incomplete'] && (report.issues.length > 0 ||
        report.objects.some(object => object.disposition === 'deferred' && object.reason !== 'within-minimum-age')))
      process.exitCode = 1;
    return;
  }
  if (values.listing !== undefined || age !== undefined ||
      values['retain-manifest'] !== undefined || values['retain-rollout-receipt'] !== undefined ||
      values['retain-transition-receipt'] !== undefined || values['fail-on-incomplete'] !== undefined)
    throw new TypeError('Listing, retention age, pin, and incomplete-evidence options are only supported by retention.');
  if (positionals.length === 1 && command === 'inventory') {
    if (!values.store || !values.manifest ||
        (['contract', 'reviews', 'message-registry', 'plan', 'receipt'] as const).some(name => values[name] !== undefined))
      throw new TypeError('inventory requires --store and --manifest, with optional --against.');
    const store = await createFileCatalogPromotionStore(values.store);
    console.log(JSON.stringify(await readCatalogReleaseInventory(store, values.manifest,
      values.against === undefined ? {} : { against: values.against })));
    return;
  }
  if (positionals.length !== 1 || (command !== 'plan' && command !== 'apply' && command !== 'rollback' && !transition))
    throw new TypeError('Unknown catalog release command. Run saylo-catalog-release --help for options.');
  if (values.against !== undefined) throw new TypeError('--against is only supported by inventory.');
  const input = command === 'plan' ? 'manifest' : command === 'apply' || command === 'transition-apply' ? 'plan'
    : command === 'transition-plan' ? undefined : 'receipt';
  if (!values.store || (input !== undefined && !values[input]) || (!values.contract && !values.profiles) ||
      (['manifest', 'plan', 'receipt'] as const).some(name => name !== input && values[name] !== undefined))
    throw new TypeError(transition
      ? `${command} requires --store, --profiles and --transition${input ? ', and --' + input : ''}.`
      : `${command} requires --store, --contract or --profiles, and --${input}.`);
  if (values.profiles && [values.contract, values.reviews, values['message-registry']].some(value => value !== undefined))
    throw new TypeError('--profiles supplies all app contracts and policy files for a coordinated rollout.');
  const { concurrency: verificationConcurrency, maxArtifactBytes, maxTotalBytes, timeoutMs: verificationTimeoutMs } = verificationSettings(values);
  const verification: CatalogPromotionVerificationOptions = {
    ...(maxArtifactBytes === undefined && maxTotalBytes === undefined ? {} : { verificationReadLimits: {
      ...(maxArtifactBytes === undefined ? {} : { maxArtifactBytes }), ...(maxTotalBytes === undefined ? {} : { maxTotalBytes }),
    } }),
    ...(verificationTimeoutMs === undefined ? {} : { verificationTimeoutMs }),
    ...(values['verification-report'] ? { onVerification: report => console.error(JSON.stringify(report)) } : {}),
  };
  const common = { store: await createFileCatalogPromotionStore(values.store),
    ...verification,
    ...(verificationConcurrency === undefined ? {} : { verificationConcurrency }) };
  if (transition) {
    if (!values.profiles || !values.transition || values.contract || values.reviews || values['message-registry'])
      throw new TypeError('Transitions require --profiles and --transition, with optional --current-profiles.');
    const request = await readJson(values.transition) as (CatalogTransitionIntent &
      Pick<CatalogTransitionOptions, 'liveContractIds' | 'confirmedDrainedContractIds'> & { format: string }) | null;
    if (request?.format !== 'saylo-catalog-transition-input/v1') throw new TypeError('Expected a catalog transition input.');
    const options = { ...common, profiles: await readProfiles(values.profiles, 1), liveContractIds: request.liveContractIds,
      ...(request.confirmedDrainedContractIds === undefined ? {} : { confirmedDrainedContractIds: request.confirmedDrainedContractIds }),
      ...(values['current-profiles'] === undefined ? {} : { currentProfiles: await readProfiles(values['current-profiles'], 1) }) };
    const result = command === 'transition-plan' ? await planCatalogTransition(options, request)
      : command === 'transition-apply' ? await applyCatalogTransition(options, await readJson(values.plan!))
      : await planCatalogTransitionRollback(options, await readJson(values.receipt!), request.retainUntil);
    console.log(JSON.stringify(result));
    return;
  }
  if (values.profiles) {
    const options = { ...common, profiles: await readProfiles(values.profiles) };
    const result = command === 'plan' ? await planCatalogRollout(options, values.manifest!)
      : command === 'apply' ? await applyCatalogRollout(options, await readJson(values.plan!))
      : await planCatalogRolloutRollback(options, await readJson(values.receipt!));
    console.log(JSON.stringify(result));
    return;
  }
  const options = { ...common, contract: await readJson(values.contract!),
    ...(values.reviews === undefined ? {} : { reviews: values.reviews }),
    ...(values['message-registry'] === undefined ? {} : { messageRegistry: values['message-registry'] }) };
  const result = command === 'plan' ? await planCatalogPromotion(options, values.manifest!)
    : command === 'apply' ? await applyCatalogPromotion(options, await readJson(values.plan!))
    : await planCatalogRollback(options, await readJson(values.receipt!));
  console.log(JSON.stringify(result));
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(`[saylo:catalog-release] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
