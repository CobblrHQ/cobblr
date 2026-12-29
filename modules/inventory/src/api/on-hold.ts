import { outsideDisposition } from "@cobblr/platform-contract/quality-disposition";
// Stock that may not leave its record: what platform().blocks says about it
// (a quality hold), read by every door that issues stock.
//
// The check sits beside assertStorageReady, the moisture gate, because both
// answer the same question at the same moment: the record's row is locked and
// a count is about to leave it. A recount or a typed correction is not an
// issue (it says what is there), so it is never refused here.

import { ActionRefusal, platform, stockRefusal, wholeBlock, type RecordBlock } from "@cobblr/platform-contract";
import { HOLDING_OF } from "@cobblr/platform-contract/holdings";
import { sql } from "kysely";
import { batchesFrom, reconcileToQty, sortBatches, takeLots, type Batch } from "../batches.js";
import type { LedgerExec } from "./stock-ledger.js";

export interface HeldStock {
  id: string;
  name: string;
  qty: unknown;
  metadata: unknown;
}

/** What stops this record's stock. A row of a card kept in several places is
 *  stopped by a hold on the card too. */
export async function stockBlocks(db: LedgerExec, orgId: string, partId: string): Promise<RecordBlock[]> {
  const cards = await platform().pairings?.findBySources?.({ orgId, sourceKind: "inventory:part", sourceIds: [partId], targetKind: "inventory:part", relationshipKind: HOLDING_OF });
  const refs = [partId, ...(cards ?? []).map((c) => c.targetId)].map((id) => ({ kind: "inventory:part", id }));
  const blocks = await platform().blocks.on(orgId, { act: "issue", refs, db });
  // A count or a lot held on the card is about the card's own row; only a hold
  // on all of it reaches the other places.
  return outsideDisposition(orgId, partId, blocks).filter((b) => b.on.id === partId || (b.qty === null && b.lot === null));
}

/** How many of a lot a record holds; null when it knows no such lot. A record
 *  that IS one lot carries it as its lot code. */
export function lotCount(part: HeldStock): (lot: string) => number | null {
  const md = (part.metadata ?? {}) as Record<string, unknown>;
  const onHand = Number(part.qty) || 0;
  const lots = batchesFrom(md, onHand, null);
  return (lot) => {
    const same = lots.filter((b) => b.lot === lot);
    if (same.length) return same.reduce((n, b) => n + b.qty, 0);
    return md.lot_code === lot ? onHand : null;
  };
}

const counted = (part: HeldStock) => ({ name: part.name, counted: Number(part.qty) || 0, lotQty: lotCount(part) });

/** Why `take` may not leave this record, or null. */
export async function holdRefusal(db: LedgerExec, orgId: string, part: HeldStock, take: number): Promise<string | null> {
  return stockRefusal(await stockBlocks(db, orgId, part.id), counted(part), take);
}

/** The holds a permitted issue has to work around; refused when what is free
 *  does not cover `take`. Pair it with keepHeldLots, or use takeFreeStock. */
export async function assertNotHeld(db: LedgerExec, orgId: string, part: HeldStock, take: number): Promise<RecordBlock[]> {
  const blocks = await stockBlocks(db, orgId, part.id);
  const why = stockRefusal(blocks, counted(part), take);
  if (why) throw new ActionRefusal(why);
  return blocks;
}

/** The lots once `take` has left, held ones last to go; null when no recorded
 *  lot is on hold, so the usual oldest-first reading is already right. `part`
 *  is the record as it stood before. */
export function lotsAfterIssue(part: HeldStock, blocks: readonly RecordBlock[], take: number): { batches: Batch[]; moved: Batch[] } | null {
  const onHand = Number(part.qty) || 0;
  const { free, held } = setAsideHeldLots(reconcileToQty(batchesFrom((part.metadata ?? {}) as Record<string, unknown>, onHand, null), onHand), blocks);
  if (!held.length || !(take > 0)) return null;
  const freeQty = free.reduce((n, b) => n + b.qty, 0);
  const used = takeLots(free, Math.min(take, freeQty));
  // Only what is already gone (a machine used it) reaches past the free ones.
  const over = takeLots(held, Math.max(0, take - freeQty));
  if ("refused" in used || "refused" in over) return null;
  return { batches: sortBatches([...used.batches, ...over.batches]), moved: [...used.moved, ...over.moved] };
}

/** Write which lots an issue left. A door that changes only the count would
 *  otherwise have its lots read back oldest first, and the held lot is often
 *  the oldest: the hold would stand over fewer units than it was placed on. */
export async function keepHeldLots(db: LedgerExec, part: HeldStock, blocks: readonly RecordBlock[], take: number): Promise<Batch[] | null> {
  const after = lotsAfterIssue(part, blocks, take);
  if (!after) return null;
  await db.updateTable("inventory_parts").set({ metadata: sql<never>`coalesce(metadata, '{}'::jsonb) || ${JSON.stringify({ batches: after.batches })}::jsonb` }).where("id", "=", part.id).execute();
  return after.moved;
}

/** The holds on stock that has already been used up (a machine reported it).
 *  The use is recorded even when nobody can say what is on hold. */
export async function blocksOnUsedStock(db: LedgerExec, orgId: string, partId: string): Promise<RecordBlock[]> {
  return stockBlocks(db, orgId, partId).catch((e: unknown) => {
    console.warn(`[inventory] the holds on ${partId} could not be read; its use is recorded and its lots go oldest first:`, e);
    return [];
  });
}

/** Refuse held stock, and take `take` from the lots that are free. For a door
 *  that writes the count itself, on the same transaction. The lots that left,
 *  or null when no lot is on hold. */
export async function takeFreeStock(db: LedgerExec, orgId: string, part: HeldStock, take: number): Promise<Batch[] | null> {
  return keepHeldLots(db, part, await assertNotHeld(db, orgId, part, take), take);
}

/** The lots split into those that may be used and those on hold, so using the
 *  oldest one takes the oldest FREE one. */
export function setAsideHeldLots(lots: Batch[], blocks: readonly RecordBlock[]): { free: Batch[]; held: Batch[] } {
  const names = new Set(blocks.flatMap((b) => (b.lot === null ? [] : [b.lot])));
  if (!names.size || wholeBlock(blocks)) return { free: lots, held: [] };
  return { free: lots.filter((b) => !b.lot || !names.has(b.lot)), held: lots.filter((b) => !!b.lot && names.has(b.lot)) };
}
