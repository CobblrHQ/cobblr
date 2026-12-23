import { mapLimit } from "@cobblr/platform-contract/map-limit";
import { getTenantPool } from "./tenant.js";
import { currentBudget, PoolBudget, withinBudget } from "./pool-budget.js";

/** Connections of a workspace's pool a fan-out leaves for its other requests. */
export const FAN_OUT_HEADROOM = 2;
/** How long a branch's checkout waits, with no permit given back, before it goes ahead anyway. */
export const FAN_OUT_PATIENCE_MS = 2_000;

/** Each item through fn, results in input order, with the whole fan-out
 *  holding at most the workspace pool's size less FAN_OUT_HEADROOM of its
 *  connections (at least one), however many queries each branch starts: a
 *  workspace search held all five of a server's and the workspace's next
 *  request waited behind it (#8966). `atOnce` runs more branches than that
 *  when each mostly waits on something else (a printer over the network):
 *  their connections still come out of the same share. */
export async function fanOut<T, R>(orgId: string, items: readonly T[], fn: (item: T, i: number) => Promise<R>, opts: { atOnce?: number } = {}): Promise<R[]> {
  return inShare(orgId, async (budget) => mapLimit(items, Math.max(budget.size, opts.atOnce ?? budget.size), fn));
}

/** Run fn with every checkout it makes from the workspace's pool, however
 *  many it starts at once, drawn from one share of that pool: its size less
 *  FAN_OUT_HEADROOM, at least one. A request that reads several things
 *  together (a Promise.all of queries) before or beside its fan-out held all
 *  of a pool of three while a second request waited (the farm floor, whose
 *  camera reads ran six at once ahead of its fan-out). Inside a share that is
 *  already running for the same pool, fn joins it: a fan-out within a share
 *  adds none, so a request holds one share however its work nests. */
export async function inShare<R>(orgId: string, fn: (budget: PoolBudget) => Promise<R>): Promise<R> {
  const pool = await getTenantPool(orgId);
  const current = currentBudget();
  if (current && current.pool === pool) return fn(current);
  const budget = new PoolBudget(pool, Math.max(1, (pool.options.max ?? 1) - FAN_OUT_HEADROOM), FAN_OUT_PATIENCE_MS);
  return withinBudget(budget, () => fn(budget));
}
