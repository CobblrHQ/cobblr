// A named point where a test can make the code fail, in one workspace, a set
// number of times: the way a test proves what a crash or a database refusal
// at that point leaves behind (#4115). Armed only through the test-support
// router, which is mounted only on a test instance (COBBLR_TEST_ORG_POOL), so
// on every other instance testFaultHere finds nothing armed and does nothing.

const armed = new Map<string, number>();
const key = (name: string, orgId: string) => `${name}\u0000${orgId}`;

/** Make the next `times` passes through `name` in this workspace fail. */
export function armTestFault(name: string, orgId: string, times: number): void {
  if (times > 0) armed.set(key(name, orgId), times);
  else armed.delete(key(name, orgId));
}

/** Throw here when a test armed this point for this workspace. */
export function testFaultHere(name: string, orgId: string): void {
  if (!armed.size) return;
  const k = key(name, orgId);
  const left = armed.get(k);
  if (!left) return;
  if (left <= 1) armed.delete(k);
  else armed.set(k, left - 1);
  throw new Error(`test fault: ${name}`);
}

const pauses = new Map<string, { reached: () => void; release: Promise<void>; free: () => void; reachedOnce: Promise<void> }>();

/** Make the next pass through `name` in this workspace wait there until a test
 *  releases it (or 30 s go by): the way a test puts a write between a check
 *  and the delete that trusted it. */
export function armTestPause(name: string, orgId: string): void {
  let free!: () => void;
  let reached!: () => void;
  const release = new Promise<void>((r) => { free = r; });
  const reachedOnce = new Promise<void>((r) => { reached = r; });
  pauses.set(key(name, orgId), { reached, release, free, reachedOnce });
}

/** Resolves once the paused code has arrived at its point. */
export function testPauseReached(name: string, orgId: string): Promise<void> {
  return pauses.get(key(name, orgId))?.reachedOnce ?? Promise.resolve();
}

/** Let the paused code go on. */
export function releaseTestPause(name: string, orgId: string): void {
  const p = pauses.get(key(name, orgId));
  pauses.delete(key(name, orgId));
  p?.free();
}

/** Wait here when a test armed a pause at this point for this workspace. */
export async function testPauseHere(name: string, orgId: string): Promise<void> {
  if (!pauses.size) return;
  const p = pauses.get(key(name, orgId));
  if (!p) return;
  p.reached();
  await Promise.race([p.release, new Promise<void>((r) => setTimeout(r, 30_000))]);
}
