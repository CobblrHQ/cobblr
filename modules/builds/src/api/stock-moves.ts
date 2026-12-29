// A stock move this module makes, and what became of it. Inventory answers a
// refused move with { ok: false } and a failed one by throwing, so the answer
// has to be read: three call sites caught the throw, logged it, and went on to
// say the build had added its output and the reversal had given its parts back.

import { isActionRefusal, platform } from "@cobblr/platform-contract";
import { stockWrite, type StockWriteKey } from "@cobblr/platform-contract/stock-write";

export const OUTPUT_PART_GONE = "The part this build makes is no longer here, so what it makes would have nowhere to go. Choose what it makes, then build. Nothing moved.";

/** A refusal says no and nothing moved; `transient` says inventory could not
 *  be asked or did not answer, so the move may or may not have happened and
 *  must be asked again under the same operation id. */
export type StockMove = { ok: true } | { ok: false; error: string; transient?: boolean; final?: boolean };

export async function moveStock(m: {
  orgId: string;
  userId: string | null;
  partId: string;
  delta: number;
  reason: string;
  event: string;
  at?: string;
  /** What asking again does: every move says (a stock write without a key is not allowed). */
  key: StockWriteKey;
}): Promise<StockMove> {
  try {
    const answer = (await stockWrite({
      orgId: m.orgId,
      userId: m.userId,
      entity: { kind: "inventory:part", id: m.partId },
      event: { name: m.event, at: m.at },
      args: { partId: m.partId, delta: m.delta, reason: m.reason },
      key: m.key,
    })) as { ok?: boolean; deliverySatisfied?: boolean; error?: string; final?: boolean; ref?: string } | null;
    // A keyed move that already went in is done: the second of two askers is told so, never that it failed.
    if (answer?.deliverySatisfied) return { ok: true };
    if (answer?.ok === false) return { ok: false, error: answer.error || "Inventory refused the change.", ...(answer.ref ? { transient: true } : {}), ...(answer.final ? { final: true } : {}) };
    return { ok: true };
  } catch (e) {
    // Said no (the stock is on hold): nothing moved, and asking again by itself
    // would move it the day the hold is lifted.
    if (isActionRefusal(e)) return { ok: false, error: e.message };
    console.error(`[builds] ${m.reason} failed:`, (e as Error).message);
    return { ok: false, error: "Inventory could not be reached.", transient: true };
  }
}

export async function outputPartIsHere(orgId: string, partId: string): Promise<boolean> {
  return !!(await platform().entities.lookup(orgId, "inventory:part", partId));
}
