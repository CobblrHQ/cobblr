import { startOrderWork, type OrderWorkResult } from "../start-order-work.js";
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { SalesDB } from "../db.js";

export function registerStartOrderWorkAction(): void {
  platform().actions.registerHandler("sales.start-order-work", async ctx => {
    const orderId = ctx.entity?.kind === "sales:order" ? ctx.entity.id : String(ctx.args?.order_id ?? "");
    if (!orderId) return { ok: false, error: "Choose an accepted order." };
    return startOrderWork(await platform().tenants.getDb(ctx.orgId) as Kysely<SalesDB>, ctx.orgId, ctx.userId, orderId);
  });
  platform().actions.registerUndo("sales.start-order-work", (result, ctx) => {
    const r = result as OrderWorkResult;
    if (!r.ok || !r.receipt || !r.items?.some(i => i.planned_id && !i.reused)) return null;
    return { action_id: "sales:undo-start-order-work", args: { order_id: r.order_id, receipt: r.receipt }, ...(ctx.entity ? { entity_kind: ctx.entity.kind, entity_id: ctx.entity.id } : {}) };
  });
}
