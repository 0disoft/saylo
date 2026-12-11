import { DEFAULT_DEV_REQUEST_TIMEOUT_MS, MAX_TIMER_DURATION_MS } from './dev-policy.js';

/** Timers are deferred; cancellation remains valid after a callback has fired. */
export type Schedule = (milliseconds: number, callback: () => void) => () => void;

export interface DevRuntime {
  readonly schedule?: Schedule;
  /** Monotonic milliseconds for lazy catalog deadlines. Pair virtual schedulers with their clock. */
  readonly now?: () => number;
  /** Return a unique connection identity; shared sockets require distinct IDs. */
  readonly createId?: () => string;
}

export const schedule: Schedule = (milliseconds, callback) => {
  const timer = setTimeout(callback, milliseconds);
  return () => clearTimeout(timer);
};

export const createRequestId = () => crypto.getRandomValues(new Uint32Array(4)).join('-');

export async function mapConcurrently<Input, Result>(items: readonly Input[], concurrency: number,
  run: (item: Input) => Promise<Result>): Promise<Result[]> {
  const results: Result[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  }));
  return results;
}

export type AcquireRequestSlot = (signal: AbortSignal) => Promise<() => void>;

export function createRequestLimit(capacity: number): AcquireRequestSlot {
  let active = 0;
  const queued = new Set<() => void>();
  const release = () => {
    const next = queued.values().next().value;
    if (next) next();
    else active--;
  };

  return async (signal: AbortSignal): Promise<() => void> => {
    signal.throwIfAborted();
    if (active < capacity) {
      active++;
      return release;
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        queued.delete(resume);
        signal.removeEventListener('abort', abort);
      };
      const resume = () => {
        cleanup();
        resolve(release);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      queued.add(resume);
      signal.addEventListener('abort', abort, { once: true });
    });
  };
}

export function untilAborted<T>(task: Promise<T>, signal: AbortSignal, discard?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void task.then(value => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discard?.(value);
      else resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

export function timeoutDuration(value = DEFAULT_DEV_REQUEST_TIMEOUT_MS): number {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DURATION_MS)
    throw new RangeError('requestTimeoutMs must be a positive timer duration.');
  return Math.ceil(value);
}
