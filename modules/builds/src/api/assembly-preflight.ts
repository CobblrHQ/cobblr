import type { Kysely, Transaction } from "kysely";
import type { BuildsDB } from "../db.js";
import { ActionRefusal } from "@cobblr/platform-contract";
import type { assemblyOrder } from "./assembly-orders.js";
import { revision } from "./board-revisions.js";

type Order = Awaited<ReturnType<typeof assemblyOrder>>;
type Revision = Awaited<ReturnType<typeof revision>>;

/** An order an oven log or a second bench keeps writing is asked again, not chased for ever. */
const TRIES = 20;

/** Reads that need their own connection run before the work order is locked.
 * A changed order or revision discards the answer, including any refusal. */
export async function assemblyPreflight<P, R>(
 db: Kysely<BuildsDB>, id: string,
 prepare: (row: Order, board: Revision) => Promise<P>,
 commit: (trx: Transaction<BuildsDB>, row: Order, board: Revision, prepared: P) => Promise<R>,
 missingMessage: string,
): Promise<R> {
 for (let tries = 0; tries < TRIES; tries++) {
  const found = await db.selectFrom("builds_planned").selectAll().where("id", "=", id).executeTakeFirst();
  if (!found?.assembly) throw new ActionRefusal(missingMessage);
  if (found.assembly.kit_intent === "cancel") throw new ActionRefusal("This order is releasing its reservations for cancellation. Retry Cancel first.");
  const row = found as Order, board = await revision(db, row.build_id);
  let prepared!: P;
  let failure: { error: unknown } | undefined;
  try { prepared = await prepare(row, board); } catch (error) { failure = { error }; }
  const result = await db.transaction().execute(async trx => {
   const locked = await trx.selectFrom("builds_planned").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
   if (JSON.stringify(locked) !== JSON.stringify(row)) return { retry: true as const };
   const lockedBuild = await trx.selectFrom("builds_builds").selectAll().where("id", "=", row.build_id).forUpdate().executeTakeFirst();
   if (JSON.stringify(lockedBuild) !== JSON.stringify(board.build)) return { retry: true as const };
   if (failure) throw failure.error;
   return { retry: false as const, value: await commit(trx, row, board, prepared) };
  });
  if (!result.retry) return result.value;
 }
 throw new ActionRefusal("This work order kept changing while it was being checked. Try again.");
}
