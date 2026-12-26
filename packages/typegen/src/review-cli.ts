import { parseArgs } from 'node:util';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { loadProjectConfig } from './config.js';
import { createCliCancellation } from './cli-cancellation.js';
import { startReviewServer } from './review-server.js';

export async function runReview(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: { impact:{type:'string'},page:{type:'string'},config: { type: 'string' }, port: { type: 'string' },
    metadata: { type: 'string' }, baseline: { type: 'string' }, file: { type: 'string' }, 'key-usage': { type: 'string' },
    resolutions: { type: 'string' }, 'batch-file': { type: 'string', multiple: true }, 'batch-manifest': { type: 'string' },
    'batch-checkpoint': { type: 'string' },
    selection: { type: 'string' },
    help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('Usage: saylo review [--impact impact.json] [--page http://127.0.0.1:5173/] [--config saylo.config.json] [--metadata notes.json] [--port 0]\n'
      + '  --baseline <file.json>  Compare source changes with a saved snapshot.\n'
      + '  --impact <file.json>    Reload versioned reports on Refresh catalogs. Legacy reports stay static.\n'
      + '  --file <workfile>      Compare JSON, PO or XLIFF drafts with current catalogs.\n'
      + '  --batch-file <workfile>  Preview and apply a batch from disk. Repeat for each workfile.\n'
      + '  --batch-manifest <file.json>  Preview, apply and approve an explicit batch with optional XLIFF checkpoints.\n'
      + '  --batch-checkpoint <file.json>  Resume an interrupted manifest batch or approve it after restarting review.\n'
      + '  --selection <file.json>  Limit the batch to an assigned selection.\n'
      + '  --key-usage <file.json>  Show locations from Vite key usage analysis.\n'
      + '  --resolutions <file.json>  Resume conflict decisions for the given --file across review runs.\n'
      + 'Local translation editor on 127.0.0.1. Preview, save and approval are separate actions. Ctrl+C stops it.');
    return;
  }
  const port = Number(values.port ?? 0);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535 || (values.port !== undefined && !/^\d+$/.test(values.port)))
    throw new TypeError('Review port must be an integer from 0 to 65535.');
  if (values.resolutions !== undefined && (!values.resolutions.trim() || !values.file?.trim()))
    throw new TypeError('--resolutions requires a JSON file path and --file <workfile>.');
  if (values['batch-file']?.some(file => !file.trim())) throw new TypeError('Each --batch-file must name a translation workfile.');
  const batchManifest = values['batch-manifest'];
  if (batchManifest !== undefined && (!batchManifest.trim() || values['batch-file']?.length))
    throw new TypeError('--batch-manifest requires a file path and cannot be combined with --batch-file.');
  if (values['batch-checkpoint'] !== undefined && (!values['batch-checkpoint'].trim() || batchManifest === undefined))
    throw new TypeError('--batch-checkpoint requires a JSON file path and --batch-manifest.');
  if (values.selection !== undefined && (!values.selection.trim() || (!values['batch-file']?.length && batchManifest === undefined)))
    throw new TypeError('Review --selection requires a JSON selection and --batch-file or --batch-manifest.');
  const project = loadProjectConfig(values.config ?? 'saylo.config.json');
  const config = values.baseline === undefined ? project : { ...project, baseline: path.resolve(values.baseline) };
  const cancellation = createCliCancellation();
  let server: Awaited<ReturnType<typeof startReviewServer>> | undefined;
  try {
    server = await startReviewServer(config, { port, signal: cancellation.signal,
      ...(values.impact?await reviewImpactSource(values.impact):{}),
      ...(values.page?{page:values.page}:{}),
      ...(values.metadata === undefined ? {} : { metadataFile: values.metadata }),
      ...(values.file === undefined ? {} : { workFile: values.file }),
      ...(values['batch-file'] === undefined ? {} : { batchFiles: values['batch-file'] }),
      ...(batchManifest === undefined ? {} : { batchManifest }),
      ...(values['batch-checkpoint'] === undefined ? {} : { batchCheckpointFile: values['batch-checkpoint'] }),
      ...(values.selection === undefined ? {} : { batchSelectionFile: values.selection }),
      ...(values.resolutions === undefined ? {} : { resolutionsFile: values.resolutions }),
      ...(values['key-usage'] === undefined ? {} : { keyUsageFile: values['key-usage'] }) });
    console.log(`[saylo:review] Open ${server.launchUrl} in your browser. Ctrl+C to stop.`);
    await new Promise<void>(resolve => {
      if (cancellation.signal.aborted) { resolve(); return; }
      cancellation.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    cancellation.throwIfCancelled();
  } finally { await server?.close(); cancellation.dispose(); }
}

export async function reviewImpactSource(file:string) {
  const target=path.resolve(file);
  const loadImpact=async (signal?:AbortSignal):Promise<unknown>=>
    JSON.parse(await readFile(target,{encoding:'utf8',signal}));
  let impact:unknown;
  try{impact=await loadImpact();}
  catch(cause){throw new Error(`Cannot open --impact ${target}. Supply a readable JSON report from routeReviewImpact.`,{cause});}
  return impact&&typeof impact==='object'&&'provenance' in impact?{loadImpact}:{impact};
}
