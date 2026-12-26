// How long a workspace pool keeps its idle connections, by who it served.
//
// Every api-side pool closed its idle connections after 10 s (IDLE_RELEASE_MS),
// so a person who paused for 11 s paid a fresh Postgres backend on the next
// click: a fork, authentication and a cold catalog cache over roughly 400
// tables (PERF-01). A pool that served a person in the last minute now keeps
// its connections for a minute; a pool only a background sweep opened keeps
// the 10 s, and a sweep leaves a person's pool to its own idle timer instead of
// ending it. The connection limit (tenant-connection-limit.ts) still ends the
// least recently used idle pool when the api is at its share of the server, so
// this never holds more than the budget allows. No import of the database or
// the environment, so it is unit-testable alone.

/** How long a pool that served a person in the last minute keeps its idle connections. */
export const PERSON_IDLE_RELEASE_MS = 60_000;

/** The one option pg-pool reads at each release; set on the live pool. */
export interface IdleTimedPool {
  options: { idleTimeoutMillis?: number | null };
}

/** A person's request used this pool: its idle connections stay a minute. */
export function markPersonServed(pool: IdleTimedPool): void {
  pool.options.idleTimeoutMillis = PERSON_IDLE_RELEASE_MS;
}

/** Whether a person was served by this pool within its idle window: a sweep
 *  must not end it, or the next click is cold. */
export function personServedRecently(servedAt: number | undefined, now: number = Date.now()): boolean {
  return servedAt !== undefined && now - servedAt < PERSON_IDLE_RELEASE_MS;
}
