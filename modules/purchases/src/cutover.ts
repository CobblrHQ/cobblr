// Vendors brought over from another system.

import { platform } from "@cobblr/platform-contract";
import { cutoverChanges, registerCutoverLoader, type CutoverValues } from "@cobblr/platform-contract/cutover";
import type { Kysely } from "kysely";
import type { PurchasesDB } from "./db.js";

const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<PurchasesDB>;

const text = (v: CutoverValues[string]) => (v === null || v === undefined || v === "" ? null : String(v));
/** The vendor columns among these values; a name is never blanked. */
function vendorColumns(v: CutoverValues): { name?: string; website?: string | null; account_number?: string | null; contact?: string | null; notes?: string | null; lead_time_days?: number | null } {
  return {
    ...(text(v.name ?? null) ? { name: text(v.name!)! } : {}),
    ...Object.fromEntries((["website", "account_number", "contact", "notes"] as const).filter((k) => k in v).map((k) => [k, text(v[k]!)])),
    ...("lead_time_days" in v ? { lead_time_days: v.lead_time_days === null ? null : Math.round(Number(v.lead_time_days)) } : {}),
  };
}

export function registerPurchasesCutover(): void {
  registerCutoverLoader("vendors", {
    kind: "purchases:vendor",
    async load({ orgId, userId }, r) {
      const db = await dbOf(orgId);
      const columns = vendorColumns(r.values);
      const made = await platform().activity.transaction(orgId, db, async (trx, log) => {
        const had = await trx.selectFrom("purchases_vendors").selectAll().where("id", "=", r.record_id).forUpdate().executeTakeFirst();
        if (!had) {
          await trx.insertInto("purchases_vendors").values({ id: r.record_id, name: columns.name ?? r.external_id, website: columns.website ?? null, account_number: columns.account_number ?? null, contact: columns.contact ?? null, lead_time_days: columns.lead_time_days ?? null, notes: columns.notes ?? null, instance: "purchases", metadata: {} }).execute();
          await log({ orgId, userId, action: "vendor_created", ref: { module: "purchases", entityType: "vendor", entityId: r.record_id }, diff: { name: columns.name } });
          return true;
        }
        const changed = vendorColumns(cutoverChanges(r.values, r.before));
        if (Object.keys(changed).length) {
          await trx.updateTable("purchases_vendors").set({ ...changed, updated_at: new Date() }).where("id", "=", r.record_id).execute();
          await log({ orgId, userId, action: "vendor_updated", ref: { module: "purchases", entityType: "vendor", entityId: r.record_id }, diff: changed, before: had as unknown as Record<string, unknown> });
        }
        return false;
      });
      // event-loss-ok: Orders, shipments and return receipts have their own saved state and stock delivery; this is an optional record-change notice.
      if (made) await platform().events.emit("purchases.vendor.created", { orgId, vendorId: r.record_id });
      return { record_id: r.record_id };
    },
    async present(orgId, ids) {
      const rows = ids.length ? await (await dbOf(orgId)).selectFrom("purchases_vendors").select("id").where("id", "in", [...ids]).execute() : [];
      return new Set(rows.map((x) => x.id));
    },
    totals: async () => ({}),
  });
}
