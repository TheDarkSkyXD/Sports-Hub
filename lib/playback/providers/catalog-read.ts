type Pending<T> = {kind: 'pending'; controller: AbortController; promise: Promise<T>; readers: number};
type Snapshot<T> = {kind: 'ready'; data: T; expiresAt: number};

export const CATALOG_SNAPSHOT_MS = 15_000;

// Each player validates its own selection. Only the catalog download belongs to all readers.
export function createCatalogReader<T>() {
  const entries = new Map<string, Pending<T> | Snapshot<T>>();
  return async (key: string, signal: AbortSignal, load: (signal: AbortSignal) => Promise<T>, cacheMs = 0): Promise<T> => {
    signal.throwIfAborted();
    let entry = entries.get(key);
    if (entry?.kind === 'ready') {
      if (entry.expiresAt > Date.now()) return entry.data;
      entries.delete(key);
      entry = undefined;
    }
    if (!entry) {
      const controller = new AbortController();
      const pending: Pending<T> = {kind: 'pending', controller, promise: load(controller.signal), readers: 0};
      entries.set(key, pending);
      pending.promise.then(data => {
        if (entries.get(key) !== pending) return;
        if (cacheMs > 0) entries.set(key, {kind: 'ready', data, expiresAt: Date.now() + cacheMs});
        else entries.delete(key);
      }, () => {
        if (entries.get(key) === pending) entries.delete(key);
      });
      entry = pending;
    }
    const current = entry;
    current.readers++;
    const result = Promise.withResolvers<T>();
    const abort = () => result.reject(signal.reason);
    signal.addEventListener('abort', abort, {once: true});
    try {
      signal.throwIfAborted();
      current.promise.then(result.resolve, result.reject);
      return await result.promise;
    } finally {
      signal.removeEventListener('abort', abort);
      if (--current.readers === 0 && entries.get(key) === current) {
        entries.delete(key);
        current.controller.abort();
      }
    }
  };
}
