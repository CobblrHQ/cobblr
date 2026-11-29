// The one door a place is written through (#7921).
//
// Every door that makes a place checks that its parent has no place of that
// name, then writes. Two at once both pass the check: a layout applied twice
// (#9807), a floor plan drafted twice (#9815), a create racing either. So a
// place is inserted only through insertPlace, which takes the PlaceTx that only
// withPlaceLock hands out: the tree lock is held, the check and the write share
// one transaction, and a door that skips the lock cannot be written.
// scripts/capabilities.ts refuses a raw insert into the places table anywhere
// else (places:written-under-the-tree-lock).
//
// ONE KEY FOR THE WORKSPACE, not one per room: a bulk door writes under many
// parents, and a namesake check is about whichever parent it writes under, so
// a lock per room misses a single create on a shelf inside it. Tenant
// databases are one per workspace and an advisory lock is per database, so
// this serializes the place writes of one workspace. The key is the one moves,
// deletes and the import already held (lockTree, before it went), so an api of
// either age in a roll takes the same lock.
//
// SO THE LOCK IS HELD FOR DATABASE WORK ONLY. Every other place write in the
// workspace waits on it, so an AI call, a fetch or a file read inside it would
// freeze them all. Plan outside the lock; inside it, re-read, check and write.
// A hold past PLACE_LOCK_SLOW_MS is logged with the door's name.
import { sql, type Kysely, type Transaction } from "kysely";

declare const held: unique symbol;
/** A transaction that holds the tree lock. Only withPlaceLock makes one. */
export type PlaceTx<DB> = Transaction<DB> & { readonly [held]: true };

/** A hold longer than this is logged: some door is doing slow work under the workspace's one lock. */
export const PLACE_LOCK_SLOW_MS = 2000;

/** Take the tree lock for the rest of `trx` (a transaction; outside one it is let go at once). */
export async function lockPlaces<DB>(trx: Kysely<DB>): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext('core_locations_locations.parent_id'))`.execute(trx);
}

/** The log line for a hold of `ms` by `door`, or null when it was short. */
export function slowPlaceLockHold(door: string, ms: number): string | null {
  if (ms <= PLACE_LOCK_SLOW_MS) return null;
  return `[place-lock] ${door} held the workspace's place lock for ${Math.round(ms)} ms, so every other place write there waited. Plan outside withPlaceLock; inside it only re-read, check and write.`;
}

/** Run `work` in one transaction that holds the tree lock: in `db`'s own
 *  transaction when it is one, else in a new one. `door` names the caller in
 *  the slow-hold log. Read what you check inside `work`: a read from before the
 *  lock is a read another write can beat. Do nothing slow inside it (an AI
 *  call, a fetch, a file read): plan first, then lock. In `db`'s own
 *  transaction the lock lasts until that commits, so keep `work` its last step. */
export async function withPlaceLock<DB, T>(db: Kysely<DB>, door: string, work: (tx: PlaceTx<DB>) => Promise<T>): Promise<T> {
  const timed = async (trx: Kysely<DB>) => {
    await lockPlaces(trx);
    const from = performance.now();
    try {
      return await work(trx as PlaceTx<DB>);
    } finally {
      const line = slowPlaceLockHold(door, performance.now() - from);
      if (line) console.warn(line);
    }
  };
  if (db.isTransaction) return timed(db);
  return db.transaction().execute((trx) => timed(trx));
}

/** Insert places, under the tree lock. */
export function insertPlace<DB extends { core_locations_locations: unknown }>(tx: PlaceTx<DB>) {
  return tx.insertInto("core_locations_locations");
}
