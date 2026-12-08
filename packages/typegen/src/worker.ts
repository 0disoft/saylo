import { parentPort } from 'node:worker_threads';
import { renderTypeNamespaces, renderTypes } from './render.js';
import type { TypeSchema } from './render.js';
import { serializeFailure } from './worker-errors.js';

parentPort!.on('message', (job: { generation: number; schemas: readonly TypeSchema[]; incremental?: true }) => {
  try {
    const rendered = job.incremental ? { fragments: renderTypeNamespaces(job.schemas) } : { source: renderTypes(job.schemas) };
    parentPort!.postMessage({ generation: job.generation, ...rendered });
  }
  catch (error) {
    const failure = serializeFailure(error);
    parentPort!.postMessage({ generation: job.generation, error: failure.message, failure });
  }
});
