import { CATALOG_LOAD_CONCURRENCY } from './loading-policy.js';

export interface BackgroundCatalogLoad {
  promote?: () => void;
}

const BACKGROUND_LOAD_CONCURRENCY = 2;

/** Physical I/O budget shared across scope changes, manifest generations and SSR retries. */
export class CatalogLoadQueue {
  constructor(private readonly limit = CATALOG_LOAD_CONCURRENCY) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid catalog concurrency.");
  }
  private active = 0;
  private activeBackground = 0;
  private readonly pending = new Set<() => void>();
  private readonly background = new Set<() => void>();

  run<T>(operation: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal, priority?: BackgroundCatalogLoad): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      let background = priority !== undefined;
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const abort = () => {
        this.pending.delete(start);
        this.background.delete(start);
        cleanup();
        reject(signal?.reason);
      };
      const start = () => {
        this.active++;
        if (background) this.activeBackground++;
        void Promise.resolve().then(() => {
          signal?.throwIfAborted();
          return operation(signal);
        }).then(resolve, reject).finally(() => {
          // An ignored abort must not admit more I/O before the source settles.
          cleanup();
          this.active--;
          if (background) this.activeBackground--;
          this.drain();
        });
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (priority) {
        this.background.add(start);
        priority.promote = () => {
          if (!this.background.delete(start)) return;
          background = false;
          this.pending.add(start);
          this.drain();
        };
      } else this.pending.add(start);
      this.drain();
    });
  }

  private drain() {
    while (this.active < this.limit) {
      const ready = this.pending.size ? this.pending : this.activeBackground < BACKGROUND_LOAD_CONCURRENCY ? this.background : undefined;
      if (!ready) return;
      const start = ready.values().next().value;
      if (!start) return;
      ready.delete(start);
      start();
    }
  }
}
