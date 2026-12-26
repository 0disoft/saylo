import { parseArgs } from 'node:util';
import { CatalogUsageError } from './catalog-cli-options.js';
import { createCliCancellation } from './cli-cancellation.js';
import { initFrameworks } from './init-presets.js';
import { initFrameworkError, isInitFramework, planInit } from './init.js';
import { applyInit } from './init-write.js';
import { InitApplyError } from './init-error.js';

const help = `Usage: saylo init [--v2 [--routes]] [--preview] [--framework ${initFrameworks.join('|')}] [--base-locale en] [--dry-run | --apply] [--json]

--v2 --routes adds a bilingual home/detail demo with route assets and a separate Vite demo build.
Preview by default. --apply creates catalogs, types, a per-owner store factory,
and connects a static ESM Vite config. Existing integration files are never replaced.
Requires package.json, src/, and one vite.config.ts/mts/js/mjs for Vite apps. Dynamic configs
and config spreads require manual integration. No dependencies are installed;
the result lists package-manager commands and the remaining UI wiring steps.
Each file is published atomically; failures report already written files.
The following framework-specific pages apply to the standard preset without --v2.
--framework sveltekit adds an isolated /saylo SSR route with context, hydration,
locale selection and persistence. Requires standard src/routes and a server adapter.
--framework react adds /saylo.html, typed bindings, locale persistence and a separate demo build config.
The React preset leaves the application's entry and router unchanged.
--framework vue adds /saylo.html, typed Vue bindings, language selection and a separate demo build config.
--framework astro connects astro.config.* and adds an isolated static demo and publication audit.
With --v2, supported framework presets add a selector adapter to the Vite demo.
Use --v2 --routes for route delivery. Astro requires the standard preset without --v2.`;

export async function runInit(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: {
    routes:{type:'boolean'},v2:{type:'boolean'},preview:{type:'boolean'},'base-locale': { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
    framework: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(help); return; }
  if (values.apply && (values.preview||values['dry-run'])) throw new CatalogUsageError('Choose --dry-run or --apply, not both.');
  if (values.framework !== undefined && !isInitFramework(values.framework))
    throw new CatalogUsageError(initFrameworkError);
  const plan = planInit(process.cwd(), values['base-locale'],
    {v2:!!values.v2,routes:!!values.routes,...(values.framework === undefined ? {} : { framework: values.framework })});
  const cancellation = values.apply ? createCliCancellation() : undefined;
  try {
    const writtenFiles = values.apply ? await applyInit(plan, cancellation!.signal) : [];
    cancellation?.throwIfCancelled(writtenFiles);
    const report = { format: 'saylo-init/v1', dryRun: !values.apply, ...(plan.blocked && { blocked: true }), changes: plan.changes, writtenFiles, nextSteps: plan.nextSteps };
    console.log(values.json ? JSON.stringify(report) : [
      `[saylo:init] ${report.dryRun ? 'dry-run' : 'applied'}; ${plan.changes.length} planned file(s); ${writtenFiles.length} written.`,
      ...plan.changes.map(change => `${change.before === null ? 'create' : 'update'} ${change.file}`),
      ...plan.nextSteps,
    ].join('\n'));
  } catch (error) {
    cancellation?.throwIfCancelled(error instanceof InitApplyError ? error.writtenFiles : []);
    throw error;
  } finally { cancellation?.dispose(); }
}
