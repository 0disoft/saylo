import { DEV_HANDSHAKE_MAX_ATTEMPTS } from './dev-policy.js';
import { isSnapshotRequest } from './types.js';
import type { EagerCatalogDelta, EagerCatalogEvent, EagerSnapshotRequest } from './types.js';
import { createRequestId, schedule, timeoutDuration } from './scheduling.js';
import type { DevRuntime, Schedule } from './scheduling.js';

export interface DevSyncState {
  readonly status: 'idle' | 'connecting' | 'retrying' | 'connected' | 'disconnected' | 'failed' | 'stopped';
  /** Current handshake attempt, or the last failed attempt; zero for idle/healthy states. */
  readonly attempt: number;
  readonly maxAttempts: typeof DEV_HANDSHAKE_MAX_ATTEMPTS;
}

type SyncEvent = EagerCatalogEvent | EagerCatalogDelta;

interface SyncOptions<Event extends SyncEvent> {
  readonly timeoutMs: number;
  readonly scope: () => Pick<EagerSnapshotRequest, 'locale' | 'namespaces' | 'eagerUpdates'>;
  readonly send: (request: EagerSnapshotRequest) => void;
  readonly commit: (event: Event) => boolean;
  readonly report: (error: unknown, operation?: 'handshake' | 'observer') => void;
  readonly onState?: (state: DevSyncState) => void;
  readonly runtime?: DevRuntime;
  readonly signal?: AbortSignal;
}

/** Eager handshake coordinator. Keeps the last good UI until a current reply arrives. */
export class EagerSync<Event extends SyncEvent = EagerCatalogEvent> {
  // getRandomValues also works on HTTP LAN dev hosts where randomUUID is unavailable.
  private readonly id: string;
  private readonly timeoutMs: number;
  private readonly schedule: Schedule;
  private readonly now: (() => number) | undefined;
  private readonly onAbort = () => this.stop();
  private generation = 0;
  private sessionId: string | undefined;
  private revision = -1;
  private readonly retired = new Set<string>();
  private pending: EagerSnapshotRequest | undefined;
  private deadline: number | undefined;
  private hint: { sessionId: string; revision: number } | undefined;
  private timer: (() => void) | undefined;
  private attempts = 0;
  private needsSnapshot = true;
  private disconnected = false;
  private stopped = false;
  private state: DevSyncState = Object.freeze({ status: 'idle', attempt: 0, maxAttempts: DEV_HANDSHAKE_MAX_ATTEMPTS });

  constructor(private readonly options: SyncOptions<Event>) {
    this.id = (options.runtime?.createId ?? createRequestId)();
    this.timeoutMs = timeoutDuration(options.timeoutMs);
    this.schedule = options.runtime?.schedule ?? schedule;
    this.now = options.runtime?.now ?? (this.schedule === schedule ? () => performance.now() : undefined);
  }

  start() {
    if (this.stopped) return;
    if (this.options.signal?.aborted) { this.stop(); return; }
    this.options.signal?.addEventListener('abort', this.onAbort, { once: true });
    try { this.request(); }
    catch (error) {
      this.clearPending();
      this.options.signal?.removeEventListener('abort', this.onAbort);
      if (!this.stopped) this.setState('failed', this.attempts);
      throw error;
    }
  }

  disconnect() {
    if (this.stopped) return;
    this.disconnected = true;
    this.clearPending();
    this.needsSnapshot = true;
    this.hint = undefined;
    this.attempts = 0;
    this.setState('disconnected');
  }

  reconnect() {
    // The first ws:connect is already covered by Vite's buffered initial request.
    if (this.stopped || (!this.disconnected && (!this.needsSnapshot || this.pending))) return;
    this.disconnected = false;
    this.recover();
  }

  stop() {
    this.stopped = true;
    this.options.signal?.removeEventListener('abort', this.onAbort);
    this.clearPending();
    this.setState('stopped');
  }

  private setState(status: DevSyncState['status'], attempt = 0) {
    if (this.state.status === status && this.state.attempt === attempt) return;
    this.state = Object.freeze({ status, attempt, maxAttempts: DEV_HANDSHAKE_MAX_ATTEMPTS });
    try { this.options.onState?.(this.state); }
    catch (error) {
      // Observers must not prevent a handshake, timer cleanup, or another attempt.
      try { this.options.report(error, 'observer'); } catch { /* diagnostic observers are passive too */ }
    }
  }

  acceptsRequest(request: EagerSnapshotRequest) {
    return !this.stopped && !this.disconnected && isSnapshotRequest(request) &&
      request.requestId === `${this.id}:${this.generation}` && request.generation === this.generation;
  }

  receive(event: Event) {
    if (this.stopped || this.disconnected) return;
    if (!event || typeof event.sessionId !== 'string' || !event.sessionId ||
        !Number.isSafeInteger(event.revision) || event.revision < 0 ||
        (event.kind !== 'delta' && ((event.kind !== 'snapshot' && event.kind !== 'update') || !Array.isArray(event.catalogs)))) {
      this.options.report(new Error('Invalid eager snapshot envelope.'));
      return;
    }
    if (event.kind === 'snapshot') {
      const request = this.pending;
      if (!request || !this.acceptsRequest(event.request)) return;
      // Socket delivery can run after the deadline but before the timeout callback.
      if (this.now && this.deadline !== undefined && this.now() >= this.deadline) return;
      if (event.request.locale !== request.locale ||
          JSON.stringify(event.request.namespaces) !== JSON.stringify(request.namespaces)) {
        this.options.report(new Error('Eager snapshot request scope differs.'));
        return;
      }
      const floor = this.hint ?? (this.sessionId ? { sessionId: this.sessionId, revision: this.revision } : undefined);
      if (this.retired.has(event.sessionId) || (floor &&
          (event.sessionId === floor.sessionId ? event.revision < floor.revision : this.hint !== undefined))) {
        this.retry();
        return;
      }
      if (!this.options.commit(event)) return;
      if (this.stopped || this.disconnected || this.pending !== request) return;
      this.adopt(event);
      this.clearPending();
      this.hint = undefined;
      this.needsSnapshot = false;
      this.attempts = 0;
      this.setState('connected');
      return;
    }
    if (!Number.isSafeInteger(event.baseRevision) || event.baseRevision < 0 || event.revision !== event.baseRevision + 1) {
      this.options.report(new Error('Invalid eager update revision.'));
      return;
    }
    if (this.retired.has(event.sessionId) || (event.sessionId === this.sessionId && event.revision <= this.revision)) return;
    if (this.needsSnapshot || this.pending || event.sessionId !== this.sessionId || event.baseRevision !== this.revision) {
      if (!this.hint || event.sessionId !== this.hint.sessionId || event.revision > this.hint.revision)
        this.hint = { sessionId: event.sessionId, revision: event.revision };
      if (!this.pending) this.recover();
      return;
    }
    if (this.options.commit(event)) { this.adopt(event); if (!this.stopped && !this.disconnected) this.setState('connected'); }
    else {
      if (event.kind === 'delta') this.hint = { sessionId: event.sessionId, revision: event.revision };
      this.recover();
    }
  }

  private adopt(event: SyncEvent) {
    if (this.sessionId && this.sessionId !== event.sessionId) this.retired.add(this.sessionId);
    this.sessionId = event.sessionId;
    this.revision = event.revision;
  }

  private clearPending() {
    const cancel = this.timer;
    this.timer = undefined;
    this.pending = undefined;
    this.deadline = undefined;
    cancel?.();
  }

  private request() {
    if (this.stopped || this.disconnected) return;
    this.needsSnapshot = true;
    this.attempts++;
    const generation = ++this.generation;
    const request: EagerSnapshotRequest = { ...this.options.scope(), scope: 'eager',
      requestId: `${this.id}:${generation}`, generation };
    const startedAt = this.now?.();
    if (this.stopped || this.disconnected) return;
    this.pending = request;
    this.deadline = startedAt === undefined ? undefined : startedAt + this.timeoutMs;
    const cancel = this.schedule(this.timeoutMs, () => {
      if (this.pending === request) this.retry();
    });
    if (this.pending !== request) { cancel(); return; }
    this.timer = cancel;
    this.setState(this.attempts === 1 ? 'connecting' : 'retrying', this.attempts);
    if (this.stopped || this.disconnected || this.pending !== request) return;
    this.options.send(request);
  }

  private recover() {
    if (this.stopped || this.disconnected) return;
    this.attempts = 0;
    try { this.request(); }
    catch (error) { this.clearPending(); this.setState('failed', this.attempts); this.options.report(error); }
  }

  private retry() {
    this.clearPending();
    if (this.stopped || this.disconnected) return;
    if (this.attempts >= DEV_HANDSHAKE_MAX_ATTEMPTS) {
      this.setState('failed', this.attempts);
      this.options.report(new Error('Eager snapshot resync failed after 3 attempts; retaining the last good state.'));
      return;
    }
    try { this.request(); }
    catch (error) { this.clearPending(); this.setState('failed', this.attempts); this.options.report(error); }
  }
}
