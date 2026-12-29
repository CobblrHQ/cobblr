import { keepEvent } from "@cobblr/platform-contract/event-outbox";
// Sending a customer's parts back, with a packing list that says what is in
// the box, what was done, and what was scrapped or went missing.

import { platform, type ActivityLogParams } from "@cobblr/platform-contract";
import { z } from "zod";
import type { Db } from "./db.js";
import { countsOf, q4 } from "./counts.js";
import type { PackingList, PackingListLine } from "./packing-list.js";
import { nextNumber, refOf, withReceipt, type Trx } from "./receipts.js";
import { Refused } from "./refused.js";

export const ReturnInput = z.object({
  /** What is in the box; left out, every processed piece still here. */
  lines: z.array(z.object({ line_id: z.string().uuid(), qty: z.coerce.number().finite().positive() })).max(200).optional(),
  carrier: z.string().trim().max(100).nullable().optional(),
  tracking_number: z.string().trim().max(200).nullable().optional(),
  returned_on: z.string().date().optional(),
  notes: z.string().trim().max(4000).nullable().optional(),
});

async function carrierOf(orgId: string, userId: string | null, number: string | null | undefined): Promise<string | null> {
  if (!number) return null;
  const r = (await platform().actions.invoke("core-shipments:identify", {
    orgId, userId, scope: "workspace",
    event: { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
    args: { number },
  }).catch(() => null)) as { carrier?: { name?: string } | null } | null;
  return r?.carrier?.name ?? null;
}

export async function returnParts(db: Db, orgId: string, userId: string | null, receiptId: string, input: z.output<typeof ReturnInput>): Promise<{ id: string; return_number: string; packing_list: PackingList }> {
  const [shop, day, carrier] = await Promise.all([
    platform().orgs.get(orgId).then((o) => o?.name ?? ""),
    input.returned_on ?? platform().accounts.dayFor(userId),
    input.carrier || carrierOf(orgId, userId, input.tracking_number),
  ]);
  const made = await withReceipt(db, orgId, userId, receiptId, () =>
    platform().activity.transaction(orgId, db, async (trx: Trx, log: (p: ActivityLogParams) => Promise<void>) => {
      const receipt = await trx.selectFrom("customer_material_receipts").selectAll().where("id", "=", receiptId).forUpdate().executeTakeFirst();
      if (!receipt) throw new Refused("not_found", "That receipt is not here any more.", 404);
      const lines = await trx.selectFrom("customer_material_lines").selectAll().where("receipt_id", "=", receiptId).orderBy("position").forUpdate().execute();
      const asked = new Map<string, number>();
      for (const l of input.lines ?? lines.map((x) => ({ line_id: x.id, qty: countsOf(x).ready })).filter((x) => x.qty > 0)) {
        asked.set(l.line_id, q4((asked.get(l.line_id) ?? 0) + l.qty));
      }
      if (!asked.size) throw new Refused("nothing_to_return", "Nothing processed is waiting to go back. Name the lines to send parts back as they are.");
      if ([...asked.keys()].some((id) => !lines.some((l) => l.id === id))) throw new Refused("not_found", "One of those lines is not on this receipt.", 404);
      const reasons = await trx.selectFrom("customer_material_moves").select(["line_id", "kind", "qty", "reason"])
        .where("line_id", "in", lines.map((l) => l.id)).where("kind", "in", ["scrapped", "short", "consumed"]).where("undone_at", "is", null).orderBy("at").execute();

      const listed: PackingListLine[] = [];
      for (const l of lines) {
        const c = countsOf(l);
        const qty = asked.get(l.id) ?? 0;
        const what = l.part_number ?? l.description;
        if (qty > c.here) throw new Refused("not_here", `Only ${c.here} of ${what} are still here.`);
        // A line not in the box is listed only when it has something to account for.
        if (!qty && !c.scrapped && !c.short && !c.consumed) continue;
        listed.push({
          part_number: l.part_number, description: l.description, unit: l.unit, service: l.service,
          received: c.received, returned: qty, processed: Math.min(qty, c.ready), returned_before: c.returned,
          scrapped: c.scrapped, short: c.short, consumed: c.consumed, damaged_on_arrival: Number(l.qty_damaged), damage_note: l.damage_note,
          reasons: reasons.filter((r) => r.line_id === l.id).map((r) => `${Number(r.qty)} ${r.kind === "short" ? "missing" : r.kind === "consumed" ? "consumed on job" : "scrapped"}: ${r.reason ?? "no reason recorded"}`),
          still_here: q4(c.here - qty),
        });
      }
      const number = await nextNumber(trx, "PL-");
      const list: PackingList = {
        shop, number, receipt_number: receipt.receipt_number, customer: receipt.customer_name, customer_po: receipt.customer_po, their_packing_slip: receipt.packing_slip,
        returned_on: day, carrier: carrier || null, tracking_number: input.tracking_number || null, notes: input.notes || null, lines: listed,
      };
      const row = await trx.insertInto("customer_material_returns").values({
        receipt_id: receiptId, return_number: number, carrier: list.carrier, tracking_number: list.tracking_number, returned_on: day, notes: list.notes,
        packing_list: JSON.stringify(list), created_by: userId,
      }).returning(["id", "return_number"]).executeTakeFirstOrThrow();
      for (const [lineId, qty] of asked) {
        const l = lines.find((x) => x.id === lineId)!;
        // check-then-insert: the receipt and its lines are locked above, and this row has no key of its own to clash on.
        await trx.insertInto("customer_material_moves").values({ line_id: lineId, kind: "returned", qty, qty_unprocessed: q4(qty - Math.min(qty, countsOf(l).ready)), reason: null, operation: null, return_id: row.id, report_key: null, stock_done: false, undone_at: null, by_user: userId }).execute();
        await trx.updateTable("customer_material_lines").set({ qty_returned: q4(Number(l.qty_returned) + qty), qty_returned_unprocessed: q4(Number(l.qty_returned_unprocessed ?? 0) + qty - Math.min(qty, countsOf(l).ready)), updated_at: new Date() }).where("id", "=", lineId).execute();
      }
      const pieces = [...asked.values()].reduce((s, n) => s + n, 0);
      await log({ orgId, userId, action: "receipt_returned", ref: refOf(receiptId), diff: { name: number, pieces, carrier: list.carrier, tracking_number: list.tracking_number } });
      await keepEvent(trx, `customer-material:${receiptId}`, "customer-material.parts.returned", { orgId, receiptId, returnId: row.id, number: row.return_number, customer: receipt.customer_name, pieces, carrier: list.carrier, trackingNumber: list.tracking_number });
      return { ...row, packing_list: list, pieces, customer: receipt.customer_name };
    }));
  return { id: made.id, return_number: made.return_number, packing_list: made.packing_list };
}
