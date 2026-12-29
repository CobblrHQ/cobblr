// The customer's parts in Inventory, through its actions only. Inventory holds
// the count, the place and the label; this module holds whose they are and
// what became of them. Without Inventory the receipt still counts everything.

import { platform } from "@cobblr/platform-contract";
import { heldInside } from "@cobblr/platform-contract/held-inside";
import { countsOf, q4 } from "./counts.js";
import type { Db } from "./db.js";

const PART = "inventory:part";
export const MOVE_KIND = "customer-material:move";

function invoke(orgId: string, userId: string | null, actionId: string, args: Record<string, unknown>, entity?: { kind: string; id: string }) {
  return platform().actions.invoke(actionId, {
    orgId, userId, ...(entity ? { entity } : { scope: "workspace" as const }),
    event: { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "event" },
    args,
  }) as Promise<{ ok?: boolean; item_id?: string; error?: string } | null>;
}

export async function moduleIsOn(orgId: string, kind: string): Promise<boolean> {
  return (await platform().entities.listKindsForOrg(orgId)).some((k) => k.id === kind);
}

/** Give each line its count in Inventory, owned by the customer. The line's id
 *  is the owner ref, so asking again answers the record it already made. */
export async function stockLines(db: Db, orgId: string, userId: string | null, receiptId: string): Promise<void> {
  const lines = await db.selectFrom("customer_material_lines as l").innerJoin("customer_material_receipts as r", "r.id", "l.receipt_id")
    .select(["l.id", "l.description", "l.part_number", "l.unit", "l.qty_received", "l.qty_returned", "l.qty_scrapped", "l.qty_short", "l.qty_consumed", "l.location_id", "r.customer_kind", "r.customer_id", "r.customer_name"])
    .where("l.receipt_id", "=", receiptId).where("l.stock_part_id", "is", null).orderBy("l.position").execute();
  if (!lines.length || !(await moduleIsOn(orgId, PART))) return;
  for (const l of lines) {
    // Inventory turned on later takes in what is still here. A move not yet
    // settled is taken off by settleStock, so it is counted in until then.
    const pending = await db.selectFrom("customer_material_moves").select("qty").where("line_id", "=", l.id).where("stock_done", "=", false).where("undone_at", "is", null).execute();
    const made = await invoke(orgId, userId, "inventory:create-item", {
      name: l.part_number ? `${l.part_number} ${l.description}` : l.description,
      qty: q4(countsOf({ ...l, qty_processed: 0, qty_invoiced: 0 }).here + pending.reduce((s, m) => s + Number(m.qty), 0)), unit: l.unit,
      ...(l.location_id ? { location_id: l.location_id } : {}),
      owner: { kind: l.customer_kind, id: l.customer_id, name: l.customer_name, ref: `customer-material:line:${l.id}` },
    });
    if (!made?.ok || !made.item_id) throw new Error(made?.error ?? "Inventory did not take the parts in.");
    await db.updateTable("customer_material_lines").set({ stock_part_id: made.item_id }).where("id", "=", l.id).execute();
  }
}

/** Take off the shelf what the committed moves say left it. Each move is its
 *  own receipt key, so a move whose answer was lost is asked again, never
 *  taken twice. */
export async function settleStock(db: Db, orgId: string, userId: string | null, receiptId: string): Promise<void> {
  const pending = await db.selectFrom("customer_material_moves as m").innerJoin("customer_material_lines as l", "l.id", "m.line_id")
    .select(["m.id", "m.kind", "m.qty", "m.reason", "m.undone_at", "m.stock_source_id", "l.stock_part_id"])
    .where("l.receipt_id", "=", receiptId).where("m.stock_done", "=", false).orderBy("m.at").execute();
  for (const m of pending) {
    if (m.stock_part_id) {
      const back = m.undone_at !== null;
      const args = back
        ? m.kind === "consumed" ? { delta: Number(m.qty), operationId: m.id } : { delta: Number(m.qty), restoreSource: true }
        : { delta: -Number(m.qty), operationKey: m.id };
      const r = await invoke(orgId, userId, "inventory:adjust-stock", {
        partId: m.stock_part_id, ...args, reason: `customer material ${m.kind}${m.reason ? `: ${m.reason}` : ""}`, sourceKind: m.kind === "consumed" ? "allocation" : MOVE_KIND, sourceId: m.stock_source_id ?? m.id,
      }, { kind: PART, id: m.stock_part_id }).catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      // The record was deleted in Inventory, or refused the count: custody here
      // stays right, and the next change to the receipt asks again.
      if (!r?.ok) { console.warn(`[customer-material] stock for move ${m.id} did not follow: ${r?.error ?? "no answer"}`); continue; }
    }
    await db.updateTable("customer_material_moves").set({ stock_done: true }).where("id", "=", m.id).execute();
  }
}

export async function finishDeletions(db: Db, orgId: string): Promise<void> {
  const pending = await db.selectFrom("customer_material_stock_deletions").selectAll().execute();
  if (!pending.length) return;
  const writer = await platform().entities.getWriter(orgId, PART);
  if (!writer?.delete) throw new Error("Inventory must be available to finish removing this stock.");
  for (const task of pending) {
    // Something was put in it since: it stays, still asked for, until it is emptied.
    if ((await heldInside(orgId, PART, task.stock_part_id)).length) continue;
    await writer.delete(orgId, task.stock_part_id);
    await db.deleteFrom("customer_material_stock_deletions").where("stock_part_id", "=", task.stock_part_id).execute();
  }
}
