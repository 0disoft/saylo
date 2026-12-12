import { untilAborted } from './scheduling.js';

export type AuditArtifactReader = (url: string, digest: string, signal: AbortSignal | undefined,
  download: () => Promise<ArrayBuffer>) => Promise<ArrayBuffer>;

// Scoped to one matrix. Parsed documents and schema validation stay local to each target.
export function createCatalogAuditCache(maxEntries = 256, maxBytes = 16 * 1024 * 1024) {
  const entries = new Map<string, ArrayBuffer>();
  const pending = new Map<string, Promise<ArrayBuffer>>();
  let size = 0;
  const stats = { networkRequests: 0, receivedBytes: 0, cacheHits: 0, reusedBytes: 0, peakCacheBytes: 0 };

  function reader(charge: (length: number) => void, target?: AbortSignal): AuditArtifactReader {
    return async (url, digest, lifetime, download) => {
      const signal = target && lifetime ? AbortSignal.any([target, lifetime]) : target ?? lifetime;
      signal?.throwIfAborted();
      const key = JSON.stringify([url, digest]);
      const flight = pending.get(key);
      if (flight) {
        // The owner has its own deadline and budget. A failed owner cannot decide another site's result.
        try { await (signal ? untilAborted(flight, signal) : flight); }
        catch { signal?.throwIfAborted(); }
      }
      signal?.throwIfAborted();
      const hit = entries.get(key);
      if (hit) {
        charge(hit.byteLength);
        entries.delete(key);
        entries.set(key, hit);
        stats.cacheHits++;
        stats.reusedBytes += hit.byteLength;
        return hit;
      }
      const task = download().then(bytes => {
        signal?.throwIfAborted();
        if (bytes.byteLength <= maxBytes && maxEntries > 0 && !entries.has(key)) {
          for (const [oldest, previous] of entries) {
            if (entries.size < maxEntries && size + bytes.byteLength <= maxBytes) break;
            entries.delete(oldest);
            size -= previous.byteLength;
          }
          entries.set(key, bytes);
          size += bytes.byteLength;
          stats.peakCacheBytes = Math.max(stats.peakCacheBytes, size);
        }
        return bytes;
      });
      pending.set(key, task);
      try { return await task; }
      finally { if (pending.get(key) === task) pending.delete(key); }
    };
  }
  return { stats, reader };
}

export type CatalogAuditCache = ReturnType<typeof createCatalogAuditCache>;
