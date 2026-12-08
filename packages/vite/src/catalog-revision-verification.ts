import { catalogId } from './catalog-outcome.js';
import type { CatalogKey } from '@0disoft/saylo-core/runtime';
import type { ActivationMeasurement } from './http-catalog-metrics.js';

interface RetainedArtifact {
  readonly bytes: ArrayBuffer;
  readonly payload: unknown;
}

/** A receipt is useful only while the release can still serve the exact verified artifact. */
export function stageRevisionVerification(previous: RevisionVerificationReceipt | undefined, maxEntries: number,
  maxBytes: number, metrics?: ActivationMeasurement) {
  const artifacts = new Map<string, RetainedArtifact>();
  const pairs = new Map<string, { readonly asset: string; readonly base: string }>();
  let encodedBytes = 0;

  function keep(url: string, artifact: RetainedArtifact): boolean {
    if (artifacts.has(url)) return true;
    if (artifacts.size >= maxEntries || artifact.bytes.byteLength > maxBytes - encodedBytes) return false;
    artifacts.set(url, artifact);
    encodedBytes += artifact.bytes.byteLength;
    return true;
  }

  function hasPairBytes(pair: { asset: string; base: string }, available: ReadonlyMap<string, RetainedArtifact>) {
    return available.has(pair.asset) && available.has(pair.base);
  }

  return {
    artifacts,
    keep,
    read(url: string) {
      const artifact = artifacts.get(url) ?? previous?.artifacts.get(url);
      if (!artifact || !keep(url, artifact)) return;
      if (metrics) metrics.reusedRevisionArtifacts = (metrics.reusedRevisionArtifacts ?? 0) + 1;
      return artifact;
    },
    record(key: CatalogKey, asset: string, base: string) {
      pairs.set(catalogId(key), { asset, base });
    },
    skip(key: CatalogKey) {
      if (!previous) return false;
      const id = catalogId(key);
      const pair = pairs.get(id), last = previous.pairs.get(id);
      const available = previous.artifacts;
      if (!pair || !last || pair.asset !== last.asset || pair.base !== last.base ||
          !hasPairBytes(last, available)) return false;
      // Reserve the retained representation before relying on it. A full cache
      // falls back to the ordinary verified read for any pair it cannot serve.
      const { asset, base } = pair;
      if (!keep(base, available.get(base)!) || !keep(asset, available.get(asset)!)) return false;
      if (metrics) metrics.reusedRevisionPairs = (metrics.reusedRevisionPairs ?? 0) + 1;
      return true;
    },
    finish(): RevisionVerificationReceipt {
      if (metrics) metrics.cachedRevisionBytes = encodedBytes;
      return { artifacts, pairs: new Map([...pairs].filter(([, pair]) => hasPairBytes(pair, artifacts))) };
    },
  };
}

export interface RevisionVerificationReceipt {
  readonly artifacts: ReadonlyMap<string, RetainedArtifact>;
  readonly pairs: ReadonlyMap<string, { readonly asset: string; readonly base: string }>;
}
