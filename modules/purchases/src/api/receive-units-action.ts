// Counting a line's units in by hand: the route a scan calls and the
// assistant's action, one path.
import { arrivedEverywhere, platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { PurchasesDB } from "../db.js";
import { setReceivedCount } from "../receive.js";

export async function receiveUnits(db: Kysely<PurchasesDB>, orgId: string, userId: string | null, orderId: string, lineId: string, received: number | { operationId: string }) {
  const line = await db.selectFrom("purchases_order_items").select(["id", "description", "received_qty", "received_at", "qty"]).where("id", "=", lineId).where("order_id", "=", orderId).executeTakeFirst();
  if (!line) return null;
  const r = await setReceivedCount(db, orgId, line.id, received, arrivedEverywhere(new Date()));
  if (!r) return null;
  if (r.received !== r.was) {
    // capability-except activity:a-change-and-its-history-line-commit-together: setReceivedCount owns the receipt transaction and flushes stock to inventory before it answers, as the package-scan receipt does (#9035)
    await platform().activity.log({
      orgId, userId, action: "order_item_received",
      ref: { module: "purchases", entityType: "order", entityId: orderId },
      diff: { line: line.id, item: line.description, from: r.was, to: r.received, of: r.qty },
    });
  }
  return { ...r, description: line.description };
}

export function registerReceiveUnitsAction(): void {
  platform().actions.registerHandler("purchases.receive-units", async (ctx) => {
    const order = requireActionEntity(ctx);
    const args = (ctx.args ?? {}) as Record<string, unknown>;
    const count = Number(args.count);
    const operationId = typeof args.operation_id === "string" && /^[0-9a-f-]{36}$/i.test(args.operation_id) ? args.operation_id : null;
    if (typeof args.line_id !== "string" || !args.line_id || (!operationId && (!Number.isInteger(count) || count < 0))) return { ok: false, error: "say which line and how many of it are in hand" };
    if (!/^[0-9a-f-]{36}$/i.test(args.line_id)) return { ok: false, error: "that line is not on this order" };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<PurchasesDB>;
    const r = await receiveUnits(db, ctx.orgId, ctx.userId, order.id, args.line_id, operationId ? { operationId } : count);
    if (!r) return { ok: false, error: "that line is not on this order" };
    return {
      ok: true,
      summary: `${r.description ?? "Line"}: ${r.received} of ${r.qty} in hand.`,
      result: { order_id: order.id, line_id: args.line_id, was: r.was, completed: r.completed, scanned: !!operationId },
    };
  });
  // A count that received the line added stock, which putting the count back
  // would not take off: no undo is offered for that one.
  platform().actions.registerUndo("purchases.receive-units", (result) => {
    const r = result as { ok?: unknown; result?: { order_id?: unknown; line_id?: unknown; was?: unknown; completed?: unknown; scanned?: unknown } } | null;
    if (r?.ok !== true || r.result?.completed !== false || r.result.scanned === true || typeof r.result.line_id !== "string" || typeof r.result.was !== "number") return null;
    return { action_id: "purchases:receive-units", entity_kind: "purchases:order", entity_id: String(r.result.order_id), args: { line_id: r.result.line_id, count: r.result.was } };
  });
}
