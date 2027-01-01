// Minimal stand-in for idb-keyval's `createStore` over a plain object. Like IndexedDB, transactions run
// one at a time, commit when no request is left, and write nothing if aborted.
export function fakeCreateStore(
  data: Record<string, unknown>,
  opts: { failCommit?: () => boolean } = {},
) {
  let queue: Promise<unknown> = Promise.resolve();
  return () => (_mode: string, cb: (os: unknown) => unknown) => {
    const run = queue.then(async () => {
      const writes: (() => void)[] = [];
      let pending = 0;
      let aborted = false;
      const tx = {
        error: null as Error | null,
        oncomplete: () => {},
        onabort: () => {},
        onerror: () => {},
        abort: () => void (aborted = true),
      };
      const os = {
        transaction: tx,
        get(key: string) {
          const req = { result: undefined as unknown, onsuccess: () => {} };
          pending++;
          setTimeout(() => {
            req.result = data[key];
            pending--;
            req.onsuccess();
          });
          return req;
        },
        put: (value: unknown, key: string) =>
          void writes.push(() => void (data[key] = value)),
        delete: (key: string) => void writes.push(() => void delete data[key]),
      };
      const result = Promise.resolve(cb(os));
      result.catch(() => undefined);
      do {
        await new Promise((r) => setTimeout(r));
      } while (pending > 0);
      if (!aborted && opts.failCommit?.()) {
        aborted = true;
        tx.error = new Error('QuotaExceededError');
      }
      if (aborted) tx.onabort();
      else {
        writes.forEach((w) => w());
        tx.oncomplete();
      }
      return { result };
    });
    queue = run;
    return run.then((r) => r.result);
  };
}
