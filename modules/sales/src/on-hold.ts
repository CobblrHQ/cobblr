// What stops an order going out: platform().blocks asked about the order, the
// parts on its lines and the builds making for it. One answer for Fulfil, Ship
// and Record a parcel, so no door sends what another refuses.

import type { Kysely } from "kysely";
import { blockedCount, platform, wholeBlock, type BlockRef } from "@cobblr/platform-contract";
import type { SalesDB, SalesOrderStatus } from "./db.js";
import { readWorkOrders } from "./work-orders.js";

/** Why this order may not ship, or null. A count or a lot of a part on hold is
 *  stock still on the shelf: Fulfil answers for that, not this. `only` leaves
 *  the parts of the lines out, before Fulfil picks them; the order and the
 *  builds making for it are asked every time, by Fulfil as much as by Ship. */
export async function shipRefusal(db: Kysely<SalesDB>, orgId: string, orderId: string, only?: "sales:order"): Promise<string | null> {
  const lines = only ? [] : await db.selectFrom("sales_order_items").select("part_id").where("order_id", "=", orderId).execute();
  const builds = await readWorkOrders(orgId, orderId);
  const refs: BlockRef[] = [
    { kind: "sales:order", id: orderId },
    ...[...new Set(lines.flatMap((l) => (l.part_id ? [l.part_id] : [])))].map((id) => ({ kind: "inventory:part", id })),
    ...[...new Set(builds.filter((b) => b.status !== "cancelled").map((b) => b.build_id))].map((id) => ({ kind: "builds:build", id })),
  ];
  const stop = wholeBlock(await platform().blocks.on(orgId, { act: "ship", refs, db }));
  if (!stop) return null;
  if (stop.on.kind === "sales:order") return `This order can't ship. ${stop.sentence}`;
  const on = await platform().entities.lookup(orgId, stop.on.kind, stop.on.id).catch(() => null);
  return `This order can't ship: ${on?.title ?? "something on it"}. ${stop.sentence}`;
}

/** The same answer for a status written straight onto the order (the status list,
 *  an assistant's update, a bulk change): the way out to "shipped" or "closed" asks
 *  what Ship asks, and "fulfilled" what Fulfil asks. Every writer of those three
 *  statuses calls this or shipRefusal (an-order-never-leaves-by-a-door-that-skips-the-hold). */
export async function statusRefusal(db: Kysely<SalesDB>, orgId: string, orderId: string, to: SalesOrderStatus): Promise<string | null> {
  if (to === "shipped" || to === "closed") return shipRefusal(db, orgId, orderId);
  if (to === "fulfilled") return shipRefusal(db, orgId, orderId, "sales:order");
  return null;
}

export interface HeldPart {
  qty: number;
  sentence: string;
}

/** How many of each part are on hold, of what is on the shelf. A lot with no
 *  count is inventory's to weigh: it refuses the draw itself. */
export async function heldParts(db: Kysely<SalesDB>, orgId: string, onHand: ReadonlyMap<string, number>): Promise<Map<string, HeldPart>> {
  const out = new Map<string, HeldPart>();
  const blocks = await platform().blocks.on(orgId, { act: "issue", refs: [...onHand.keys()].map((id) => ({ kind: "inventory:part", id })), db });
  for (const [id, n] of onHand) {
    const mine = blocks.filter((b) => b.on.id === id);
    const qty = mine.length ? blockedCount(mine, { name: "", counted: n }) : 0;
    if (qty > 0) out.set(id, { qty, sentence: (wholeBlock(mine) ?? mine[0]!).sentence });
  }
  return out;
}
