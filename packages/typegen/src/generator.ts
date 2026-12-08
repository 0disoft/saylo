import { Worker } from 'node:worker_threads';
import type { CatalogSchema } from '@0disoft/saylo-core';
import type { WriteResult } from './write.js';
import { writeGenerated } from './write.js';
import { acquireOutputLock } from './output-lock.js';
import type { OutputLock } from './output-lock.js';
import { deadlineError, schedule, timeoutDuration, withinDeadline } from './deadline.js';
import type { Schedule } from './deadline.js';
import { restoreFailure } from './worker-errors.js';
import type { WorkerFailure } from './worker-errors.js';
import { assembleTypes, namespaceOrder } from './render.js';
import type { TypeNamespace } from './render.js';

interface Job { generation: number; key: string; schemas: readonly CatalogSchema[] }
interface Waiter { resolve: () => void; reject: (error: Error) => void }
interface WorkerResult { generation: number; source?: string; error?: string; failure?: WorkerFailure }
interface IncrementalWorkerResult extends WorkerResult { fragments?: readonly TypeNamespace[] }
interface CachedNamespace { readonly fingerprint: string; readonly rendered: TypeNamespace }
export interface TypegenWorker {
  on(event: 'message', listener: (result: WorkerResult) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  ref(): unknown;
  unref(): unknown;
  postMessage(value: unknown): void;
  terminate(): Promise<number>;
}
export interface TypeGeneratorOperations {
  readonly timeoutMs?: number;
  readonly schedule?: Schedule;
  /** Monotonic clock for render and write deadlines. Pair virtual schedulers with their own clock. */
  readonly now?: () => number;
  /** The signal ends this worker's lifetime, including on timeout and shutdown. */
  readonly createWorker?: (signal?: AbortSignal) => TypegenWorker;
  readonly write?: typeof writeGenerated;
  readonly acquireLock?: (outFile: string) => OutputLock;
}

/** One output owner until stop(), with one active worker job and one latest desired generation. */
export class TypeGenerator {
  private worker: ReturnType<NonNullable<TypeGeneratorOperations['createWorker']>> | undefined;
  private active: Job | undefined;
  private desired: Job | undefined;
  private generation = 0;
  private successKey: string | undefined;
  private successSource: string | undefined;
  private fragments = new Map<string, CachedNamespace>();
  private waiters = new Set<Waiter>();
  private stopped = false;
  private completion = Promise.resolve();
  private stopping: Promise<void> | undefined;
  private epoch = 0;
  private lock: OutputLock | undefined;
  private readonly timeoutMs: number;
  private workerDeadline: { cancel: () => void; expired: () => boolean } | undefined;
  private workerAbort: AbortController | undefined;
  private writerAbort: AbortController | undefined;
  private writeBlocked: Error | undefined;
  private retiring: { worker: TypegenWorker; exit: () => void } | undefined;
  private retirementFailure: Error | undefined;
  private terminations = new Set<Promise<void>>();
  private cleanupErrors: unknown[] = [];
  private failureCause: Error | undefined;

  constructor(readonly outFile: string, private operations: TypeGeneratorOperations = {}) {
    if (!outFile.endsWith('.d.ts')) throw new Error('typegen outFile must end in .d.ts.');
    this.timeoutMs = timeoutDuration(operations.timeoutMs);
  }
  /** Await at startup/build; live publication schedules without awaiting this promise. */
  update(schemas: readonly CatalogSchema[]): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('Type generator is stopped.'));
    if (this.writeBlocked) return Promise.reject(this.writeBlocked);
    if (this.retirementFailure) return Promise.reject(this.retirementFailure);
    const key = JSON.stringify([...schemas].map(s => [s.namespace, s.fingerprint]).sort((a, b) => a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
    if (key !== this.desired?.key) this.desired = { generation: ++this.generation, key, schemas };
    const promise = new Promise<void>((resolve, reject) => this.waiters.add({ resolve, reject }));
    try { this.start(); } catch (error) { this.fail(error); }
    return promise;
  }
  private start() {
    if (this.active || this.retiring || !this.desired || this.stopped) return;
    this.lock ??= (this.operations.acquireLock ?? acquireOutputLock)(this.outFile);
    this.active = this.desired;
    if (this.active.key === this.successKey && this.successSource !== undefined) {
      // Recheck the output through the same serialized writer without rerendering in the worker.
      this.queueResult({ generation: this.active.generation, source: this.successSource });
      return;
    }
    if (!this.worker) {
      const controller = new AbortController();
      let worker: TypegenWorker;
      try {
        worker = this.operations.createWorker ? this.operations.createWorker(controller.signal) : new Worker(new URL('./worker.js', import.meta.url));
      } catch (error) { controller.abort(error); throw error; }
      this.worker = worker;
      this.workerAbort = controller;
      worker.on('message', (result: IncrementalWorkerResult) => {
        const deadline = this.workerDeadline;
        if (this.worker !== worker || !deadline || result.generation !== this.active?.generation) return;
        // A queued worker message can run before an expired timer callback.
        if (deadline.expired()) { this.fail(deadlineError('Typegen worker', this.timeoutMs)); return; }
        this.clearWorkerTimer();
        this.queueResult(result);
      });
      worker.on('error', error => { if (this.worker === worker) this.fail(error); });
      worker.on('exit', code => {
        if (this.retiring?.worker === worker) { this.retiring.exit(); return; }
        if (this.worker === worker && !this.stopped) {
          const error = new Error(`Typegen worker exited (${code}).`);
          this.worker = undefined;
          this.workerAbort = undefined;
          this.fail(error);
          controller.abort(error);
        }
      });
    }
    this.worker.ref();
    const later = this.operations.schedule ?? schedule;
    const now = this.operations.now ?? (later === schedule ? () => performance.now() : undefined);
    const startedAt = now?.() ?? 0;
    this.workerDeadline = {
      cancel: later(this.timeoutMs, () => this.fail(deadlineError('Typegen worker', this.timeoutMs))),
      expired: () => now !== undefined && now() - startedAt >= this.timeoutMs,
    };
    // Custom worker factories still receive a full job and return its declaration as before.
    const incremental = this.operations.createWorker === undefined;
    const schemas = incremental
      ? this.active.schemas.filter(({ namespace, fingerprint }) => {
        const cached = this.fragments.get(namespace);
        return !cached || cached.fingerprint !== fingerprint;
      })
      : this.active.schemas;
    this.worker.postMessage({ generation: this.active.generation, ...(incremental ? { incremental: true } : {}), schemas: schemas.map(s => ({
      namespace: s.namespace, keys: s.keys,
      ...(s.richTextTags === undefined ? {} : { richTextTags: s.richTextTags }),
    })) });
  }
  private queueResult(result: IncrementalWorkerResult) {
    const epoch = this.epoch;
    this.completion = this.completion.then(() => {
      if (epoch === this.epoch) return this.complete(result, epoch);
    }).catch(error => { if (epoch === this.epoch) this.fail(error); });
  }
  private completeNamespaces(job: Job, rendered: readonly TypeNamespace[]): string {
    const fresh = new Map(rendered.map(fragment => [fragment.namespace, fragment]));
    const next = new Map<string, CachedNamespace>();
    if (fresh.size !== rendered.length) throw new Error('Invalid typegen worker result.');
    for (const { namespace, fingerprint } of [...job.schemas].sort(namespaceOrder)) {
      if (next.has(namespace)) throw new Error(`Duplicate namespace: ${namespace}`);
      const cached = this.fragments.get(namespace);
      if (cached && cached.fingerprint === fingerprint) {
        next.set(namespace, cached);
        continue;
      }
      const fragment = fresh.get(namespace);
      if (!fragment) throw new Error('Invalid typegen worker result.');
      fresh.delete(namespace);
      next.set(namespace, { fingerprint, rendered: fragment });
    }
    if (fresh.size) throw new Error('Invalid typegen worker result.');
    const source = assembleTypes([...next.values()].map(entry => entry.rendered));
    this.fragments = next;
    return source;
  }
  private async complete(result: IncrementalWorkerResult, epoch: number) {
    const job = this.active;
    if (!job || this.stopped || result.generation !== job.generation) return;
    if (job.generation === this.desired?.generation) {
      if (result.failure) throw restoreFailure(result.failure);
      if (result.error) throw new Error(result.error);
      let source = result.source;
      if (typeof source !== 'string' && result.fragments !== undefined)
        source = this.completeNamespaces(job, result.fragments);
      if (typeof source !== 'string') throw new Error(result.error ?? 'Invalid typegen worker result.');
      const later = this.operations.schedule ?? schedule;
      const now = this.operations.now ?? (later === schedule ? () => performance.now() : undefined);
      const startedAt = now?.() ?? 0;
      const label = 'Typegen write';
      const controller = new AbortController();
      this.writerAbort = controller;
      let expiration: Error | undefined;
      const expireIfDue = () => {
        if (expiration) return expiration;
        if (controller.signal.aborted || !now || now() - startedAt < this.timeoutMs) return;
        expiration = deadlineError(label, this.timeoutMs);
        controller.abort(expiration);
        return expiration;
      };
      // The writer checks this again before replacement and before each retry.
      const current = () => !this.stopped && epoch === this.epoch && job.generation === this.desired?.generation &&
        !controller.signal.aborted && !expireIfDue();
      const writing = Promise.resolve().then<WriteResult>(() => current()
        ? (this.operations.write ?? writeGenerated)(this.outFile, source, current,
          { lock: this.lock!, signal: controller.signal })
        : 'cancelled');
      let status: WriteResult;
      try {
        const reporting = writing.finally(() => {
          const error = expireIfDue();
          if (error) throw error;
        });
        status = await withinDeadline(reporting, this.timeoutMs, later, label, controller);
      } catch (error) {
        const expired = (error as { code?: string } | null)?.code === 'TIMEOUT';
        if (expired) this.writeBlocked = error as Error;
        if (expired || epoch === this.epoch) this.fail(error);
        // Keep serialization and output ownership until the physical write settles.
        // A reporting deadline cannot cancel an OS filesystem operation.
        await writing.then(() => {}, lateError => {
          if (expired && lateError !== error) this.cleanupErrors.push(new AggregateError([error, lateError],
            'Timed out typegen write also failed while settling.', { cause: error }));
        });
        return;
      } finally {
        if (this.writerAbort === controller) this.writerAbort = undefined;
        this.writeBlocked = undefined;
      }
      if (epoch !== this.epoch) return;
      // A completed replacement describes the disk even if a newer request arrived during it.
      if (status !== 'cancelled') { this.successKey = job.key; this.successSource = source; }
    }
    if (this.stopped) return;
    this.active = undefined;
    if (job.generation !== this.desired?.generation || this.successKey !== this.desired?.key) { this.start(); return; }
    this.worker?.unref();
    for (const waiter of this.waiters) waiter.resolve();
    this.waiters.clear();
  }
  private fail(error: unknown) {
    if (this.stopped) return;
    let failure: Error;
    try { failure = error instanceof Error ? error : new Error(String(error)); }
    catch { failure = new Error('Typegen failed with an unreadable error.'); }
    this.failureCause ??= failure;
    this.epoch++;
    this.clearWorkerTimer();
    this.writerAbort?.abort(failure);
    const worker = this.worker;
    this.worker = undefined;
    this.active = undefined;
    if (worker) this.terminate(worker, failure);
    for (const waiter of this.waiters) waiter.reject(failure);
    this.waiters.clear();
  }
  private clearWorkerTimer() {
    const deadline = this.workerDeadline;
    this.workerDeadline = undefined;
    deadline?.cancel();
  }

  private terminate(worker: TypegenWorker, cause?: Error) {
    const controller = this.workerAbort;
    this.workerAbort = undefined;
    let exit!: () => void;
    const exited = new Promise<void>(resolve => { exit = resolve; });
    const retirement = { worker, exit };
    this.retiring = retirement;
    void exited.then(() => {
      if (this.retiring !== retirement) return;
      this.retiring = undefined;
      this.retirementFailure = undefined;
      if (this.waiters.size) { try { this.start(); } catch (error) { this.fail(error); } }
    });
    // A reporting deadline does not prove that a worker has stopped executing.
    const physical = Promise.resolve().then(() => worker.terminate()).then(exit);
    const pending = withinDeadline(Promise.race([physical, exited]), this.timeoutMs,
      this.operations.schedule ?? schedule, 'Typegen worker termination').then(() => {}, error => {
      const failure = cause ? new AggregateError([cause, error], 'Typegen failed and worker termination also failed.', { cause }) : error;
      this.cleanupErrors.push(failure);
      if (this.retiring === retirement) {
        this.retirementFailure = failure instanceof Error ? failure : new Error(String(failure));
        this.fail(this.retirementFailure);
      }
    });
    this.terminations.add(pending);
    void pending.then(() => { this.terminations.delete(pending); });
    controller?.abort(cause ?? new Error('Type generator is stopped.'));
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.fragments.clear();
    this.epoch++;
    this.clearWorkerTimer();
    this.writerAbort?.abort(new Error('Type generator is stopped.'));
    for (const waiter of this.waiters) waiter.reject(new Error('Type generator is stopped.'));
    this.waiters.clear();
    const worker = this.worker;
    this.worker = undefined;
    if (worker) this.terminate(worker);
    this.stopping = (async () => {
      const results = await Promise.allSettled([...this.terminations, this.completion]);
      const errors: unknown[] = [...this.cleanupErrors, ...results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])];
      try { await this.lock?.release(); } catch (error) { errors.push(error); }
      this.lock = undefined;
      if (errors.length && this.failureCause && !errors.some(error => error instanceof AggregateError && error.cause === this.failureCause))
        errors.unshift(this.failureCause);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Typegen shutdown failed after releasing owned resources.', { cause: this.failureCause ?? errors[0] });
    })();
    return this.stopping;
  }
}
