import { CatalogLoadError } from '@0disoft/saylo-core/runtime';
import type { ActivationMeasurement } from './http-catalog-metrics.js';

export interface HttpCatalogActivationReadLimits {
  /** Maximum body bytes delivered by fetch for one artifact, including the release manifest. */
  readonly maxArtifactBytes?: number;
  /** Maximum body bytes delivered by fetch across this activation, including fallback GETs. */
  readonly maxTotalBytes?: number;
}

export function readActivationLimits(limits: HttpCatalogActivationReadLimits | undefined) {
  if (limits === undefined) return;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits))
    throw new TypeError('activationReadLimits must be an object.');
  const { maxArtifactBytes, maxTotalBytes } = limits;
  for (const [name, value] of Object.entries({ maxArtifactBytes, maxTotalBytes })) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new RangeError(`activationReadLimits.${name} must be a nonnegative safe integer.`);
  }
  if (maxArtifactBytes !== undefined || maxTotalBytes !== undefined) return { maxArtifactBytes, maxTotalBytes };
}

type ResolvedLimits = NonNullable<ReturnType<typeof readActivationLimits>>;

export function cancelHttpResponse(response: Response): Promise<void> | undefined {
  return response.body?.cancel().catch(() => {});
}

export function createActivationReadBudget(limits: ResolvedLimits,
  metrics?: Pick<ActivationMeasurement, 'receivedBytes' | 'readLimitExceeded'>) {
  let total = 0;
  let exceeded: CatalogLoadError | undefined;
  function charge(bytes: number, length = bytes) {
    if (exceeded) throw exceeded;
    total += bytes;
    if (limits.maxArtifactBytes !== undefined && length > limits.maxArtifactBytes) {
      if (metrics) metrics.readLimitExceeded = 'artifact';
      exceeded = new CatalogLoadError('CATALOG_ARTIFACT_LIMIT', 'Catalog release artifact exceeded activationReadLimits.maxArtifactBytes.');
      throw exceeded;
    }
    if (limits.maxTotalBytes !== undefined && total > limits.maxTotalBytes) {
      if (metrics) metrics.readLimitExceeded = 'activation';
      exceeded = new CatalogLoadError('CATALOG_ACTIVATION_LIMIT', 'Catalog release activation exceeded activationReadLimits.maxTotalBytes.');
      throw exceeded;
    }
  }
  return {
    charge,
    async read(response: Response, signal?: AbortSignal, onCancel?: (task: Promise<void>) => void): Promise<ArrayBuffer> {
      if (!response.body) {
        signal?.throwIfAborted();
        return new ArrayBuffer(0);
      }
      const reader = response.body.getReader();
      let cancellation: Promise<void> | undefined;
      const cancel = (reason: unknown) => {
        if (cancellation) return;
        cancellation = reader.cancel(reason).catch(() => {});
        onCancel?.(cancellation);
      };
      const abort = () => cancel(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        signal?.throwIfAborted();
        while (true) {
          if (exceeded) throw exceeded;
          const { done, value } = await reader.read();
          signal?.throwIfAborted();
          if (done) break;
          if (metrics) metrics.receivedBytes += value.byteLength;
          if (exceeded) throw exceeded;
          length += value.byteLength;
          charge(value.byteLength, length);
          if (value.byteLength) chunks.push(value);
        }
      } catch (error) {
        cancel(error);
        throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes.buffer;
    },
  };
}
