/** Finish notifying the current snapshot before publishing reentrant updates. */
export function createSnapshotPublisher<T>(initial: T, onCommit: (snapshot: T) => void, failureMessage: string) {
  let current = initial;
  let notifying = false;
  const pending: T[] = [];
  const listeners = new Set<{ callback: (snapshot: T) => void }>();

  return {
    getSnapshot: () => current,
    subscribe(callback: (snapshot: T) => void) {
      const listener = { callback };
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(snapshot: T): AggregateError | undefined {
      pending.push(snapshot);
      if (notifying) return;
      notifying = true;
      const errors: unknown[] = [];
      try {
        while (pending.length) {
          const candidate = pending.shift()!;
          if (candidate === current) continue;
          current = candidate;
          onCommit(current);
          for (const listener of [...listeners]) {
            if (!listeners.has(listener)) continue;
            try { listener.callback(current); } catch (error) { errors.push(error); }
          }
        }
      } finally { notifying = false; }
      return errors.length ? new AggregateError(errors, failureMessage) : undefined;
    },
    clear() {
      listeners.clear();
      pending.length = 0;
    },
  };
}
