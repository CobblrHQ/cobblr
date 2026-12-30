// A burst of scans shares its menu reads (#9251). Every scan's match rebuilt the
// workspace's menu over the api's own routes, with no sharing between scans, so
// eight scans at once held 38 of the api's meta clients for a menu they all read
// alike. A time-based cache would answer that too, and would route a scan away
// from a table made a moment before it, so nothing here outlives its read.
//
// A call never gets a read that started before it did. One made while a read
// runs joins the single read that starts when that one ends, so what changed
// before the call is in its answer. Each caller gets its own copy, because a
// menu is filtered and extended by whoever holds it.
//
// A caller working for a request may say when that request arrived (`since`): a
// read started after it holds everything the person did before asking, so the
// caller joins it. One scan asks for the menu twice, for its answer and for its
// match, and the second waited out the first's read to make it again (#10263).

/** The clock `since` is read from. */
export const sharedReadClock = (): number => performance.now();

export function sharedRead<A, T>(keyOf: (args: A) => string, read: (args: A) => Promise<T>): (args: A, since?: number) => Promise<T> {
  const running = new Map<string, { startedAt: number; answer: Promise<T> }>();
  const queued = new Map<string, Promise<T>>();
  const start = (key: string, args: A): Promise<T> => {
    const startedAt = sharedReadClock();
    const p = (async () => {
      try {
        return await read(args);
      } finally {
        running.delete(key);
      }
    })();
    running.set(key, { startedAt, answer: p });
    return p;
  };
  const joined = (key: string, args: A, since: number | undefined): Promise<T> => {
    const inFlight = running.get(key);
    if (!inFlight) return start(key, args);
    if (since !== undefined && inFlight.startedAt >= since) return inFlight.answer;
    const waiting = queued.get(key);
    if (waiting) return waiting;
    const next = inFlight.answer.catch(() => undefined).then(() => {
      queued.delete(key);
      return start(key, args);
    });
    queued.set(key, next);
    return next;
  };
  return async (args: A, since?: number) => structuredClone(await joined(keyOf(args), args, since));
}
