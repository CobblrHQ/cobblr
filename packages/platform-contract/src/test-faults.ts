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
