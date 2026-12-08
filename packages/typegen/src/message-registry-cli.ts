import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspectProject } from './catalog-audit.js';
import { readReviewApprovals, reviewApprovalStatus } from './catalog-approvals.js';
import { assertCurrent } from './catalog-io.js';
import { writeCatalogOutput } from './catalog-output.js';
import { encodeManagedBaseline, readReviewBaseline } from './catalog-review.js';
import { createCatalogWorkIndex, catalogPairKey } from './catalog-work-index.js';
import { encodeManagedSelection, readTranslationSelectionEntries } from './catalog-work-selection.js';
import { readTranslationWorkfile } from './catalog-workfile.js';
import { loadProjectConfig } from './config.js';
import { encodeManagedApprovals } from './managed-approvals.js';
import { catalogMessageKeys, managedWorkfile, planMessageRegistry, readMessageRegistry, sha256 } from './message-registry.js';

export async function runMessageRegistry(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: {
    config: { type: 'string', default: 'saylo.config.json' }, project: { type: 'string' }, from: { type: 'string' },
    'out-file': { type: 'string' }, move: { type: 'string', multiple: true }, retire: { type: 'string', multiple: true },
    convert: { type: 'string' }, file: { type: 'string' }, 'xliff-checkpoint': { type: 'string' },
    'confirm-current-keys': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('saylo registry --project <project-name> [--out-file ids.json]\n'
      + 'saylo registry --from ids.json [--move <old=new>] [--retire <key>] [--out-file new.json]\n'
      + 'saylo registry --convert <approvals|baseline|selection|work> --file old --confirm-current-keys [--out-file new.json]');
    return;
  }
  const config = loadProjectConfig(values.config);
  const { inspection } = await inspectProject(config);
  if (inspection.diagnostics.length > 0) throw new TypeError('Catalog scan must be valid before migrating identities.');
  const keys = catalogMessageKeys(inspection, config.baseLocale);
  if (!keys.length) throw new TypeError('Cannot create a registry without base messages.');
  const previous = values.from === undefined ? undefined : await readMessageRegistry(values.from);
  const registry = config.messageRegistry === undefined || values.convert === undefined ? undefined
    : await readMessageRegistry(config.messageRegistry, keys);
  const inputs = await Promise.all([values.file, values['xliff-checkpoint']].flatMap(file => {
    if (file === undefined) return [];
    const absolute = path.resolve(file);
    return [readFile(absolute, 'utf8').then(source => ({ file: absolute, source }))];
  }));
  const skipped: string[] = [];
  let result: unknown;
  if (values.convert === undefined) {
    if ((!previous && !values.project?.trim()) || (previous && values.project !== undefined) ||
        values.file !== undefined || values['confirm-current-keys'])
      throw new TypeError('Provide a project name to initialize, or --from to update an existing registry.');
    const moves = new Map<string, string>();
    for (const move of values.move ?? []) {
      const point = move.indexOf('=');
      if (point < 1 || point !== move.lastIndexOf('=') || moves.has(move.slice(0, point)))
        throw new TypeError('Expected a unique --move namespace:key=namespace:key.');
      moves.set(move.slice(0, point), move.slice(point + 1));
    }
    result = planMessageRegistry(previous?.document.projectId ?? sha256('saylo-project:' + values.project!.trim()), keys,
      previous?.document, moves, new Set(values.retire ?? []));
  } else {
    if (!values['confirm-current-keys'] || !values.file || !registry || values.from || values.project || values.move || values.retire)
      throw new TypeError('Conversion requires a configured messageRegistry, --file and --confirm-current-keys.');
    const index = createCatalogWorkIndex(inspection.files, config.baseLocale);
    const hashes = index.sourceHashes();
    const locale = config.baseLocale;
    switch (values.convert) {
      case 'approvals': {
        const { approvals } = await readReviewApprovals(values.file, locale);
        const entries = approvals.entries.filter(entry => {
          const key = entry.namespace + ':' + entry.id;
          const message = index.pairs.get(catalogPairKey(entry.locale, entry.namespace))?.messages[entry.id];
          if (registry.byKey.has(key) && message && reviewApprovalStatus(entry, hashes[key]!, message) === 'approved') return true;
          skipped.push(entry.locale + ' ' + key);
          return false;
        });
        result = encodeManagedApprovals({ ...approvals, entries }, { registry, retired: [] });
        break;
      }
      case 'baseline': {
        const baseline = await readReviewBaseline(values.file, locale);
        skipped.push(...Object.keys(baseline.messages).filter(key => !registry.byKey.has(key)));
        result = encodeManagedBaseline(baseline, registry);
        break;
      }
      case 'selection': {
        const entries = await readTranslationSelectionEntries(values.file, locale);
        result = encodeManagedSelection(locale, entries.filter(({ locale, namespace, id }) => {
          const key = namespace + ':' + id;
          if (registry.byKey.has(key)) return true;
          skipped.push(locale + ' ' + key);
          return false;
        }), registry);
        break;
      }
      case 'work': {
        const work = await readTranslationWorkfile(values.file, locale, values['xliff-checkpoint']);
        if (work.format === 'saylo-translation-work/v4') throw new TypeError('Workfile is already in the managed format.');
        const entries = work.entries.filter(entry => {
          const key = entry.namespace + ':' + entry.id;
          const base = index.bases.get(entry.namespace)?.messages[entry.id];
          const target = index.pairs.get(catalogPairKey(entry.locale, entry.namespace))?.messages[entry.id];
          if (registry.byKey.has(key) && hashes[key] === entry.sourceHash && base?.source === entry.source &&
              entry.originalTranslation === (target?.source ?? null)) return true;
          skipped.push(entry.locale + ' ' + key);
          return false;
        });
        result = managedWorkfile({ ...work, entries }, registry);
        break;
      }
      default: throw new TypeError('Select approvals, baseline, selection or work for conversion.');
    }
  }
  if (!values['out-file']) {
    console.log(JSON.stringify(values.convert ? { output: result, requiresReview: skipped } : result));
    return;
  }
  const protectedFiles = [values.config, values.file, values.from, values['xliff-checkpoint'], config.messageRegistry]
    .filter((file): file is string => file !== undefined);
  const writtenFiles = await writeCatalogOutput(values['out-file'], result, { protectedFiles, localesDir: config.localesDir,
    beforePublish: async () => {
      for (const guard of inputs) assertCurrent(path.dirname(guard.file), [guard]);
      previous?.assertCurrent();
      registry?.assertCurrent();
      assertCurrent(inspection.root, inspection.files.map(file => ({ file: file.file, source: file.source })));
    } });
  console.log(JSON.stringify({ writtenFiles, requiresReview: skipped }));
}
