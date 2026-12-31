// The assistant's doors to copies of one customer: the list, the merge and its Undo, each the same call as its route.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import { customersOfOneName, mergeCustomers, undoMerge } from "../customer-merge.js";
import { CustomerRefused } from "../customer-relationship.js";
import { countOf } from "@cobblr/platform-contract/plural";
import type { SalesDB } from "../db.js";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const refused = (e: unknown) => {
  if (e instanceof CustomerRefused) return { ok: false, error: e.message, code: e.code };
  throw e;
};
const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : []).map(String).filter(Boolean);

export function registerCustomerMergeActions(): void {
  platform().actions.registerHandler("sales.same-name-customers", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    const { groups, total } = await customersOfOneName(db, "sales");
    return {
      ok: true, names: groups, total,
      note: total === 0 ? "No two customers have the same name." : total > groups.length ? `The ${countOf(groups.length, "name")} with the most copies, of ${total}.` : null,
    };
  });
  platform().actions.registerHandler("sales.merge-customers", async (ctx) => {
    const kept = requireActionEntity(ctx);
    const ids = idsOf((ctx.args as Record<string, unknown> | null)?.customer_ids);
    if (ids.some((id) => !UUID.test(id))) return { ok: false, error: "Send the ids of the customers to merge, from the list of customers with one name.", code: "which_customers" };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    try { return { ok: true, ...(await mergeCustomers(db, ctx.orgId, ctx.userId, kept.id, ids)) }; } catch (e) { return refused(e); }
  });
  platform().actions.registerHandler("sales.undo-merge-customers", async (ctx) => {
    const kept = requireActionEntity(ctx);
    const merge = String((ctx.args as Record<string, unknown> | null)?.merge_id ?? "");
    if (!UUID.test(merge)) return { ok: false, error: "Use the Undo from the merge." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    try { return { ok: true, ...(await undoMerge(db, ctx.orgId, ctx.userId, kept.id, merge)) }; } catch (e) { return refused(e); }
  });
  platform().actions.registerUndo("sales.merge-customers", (result, ctx) => {
    const r = result as { ok?: unknown; merge_id?: unknown } | null;
    if (r?.ok !== true || typeof r.merge_id !== "string" || !ctx.entity) return null;
    return { action_id: "sales:undo-merge-customers", args: { merge_id: r.merge_id }, entity_kind: ctx.entity.kind, entity_id: ctx.entity.id };
  });
}
