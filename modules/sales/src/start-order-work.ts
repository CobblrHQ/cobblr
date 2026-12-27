import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { SalesDB } from "./db.js";

export interface OrderWorkResult {
  ok: boolean;
  receipt?: string;
  order_id?: string;
  items?: Array<{ line_id: string; planned_id?: string; reused?: boolean; reason?: string }>;
  summary?: string;
  error?: string;
}

export function orderWorkContext(orgId: string, userId: string | null) {
  return { orgId, userId, scope: "workspace" as const, event: { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" as const }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" as const } };
}

export async function startOrderWork(db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string, instance?: string): Promise<OrderWorkResult> {
  let q = db.selectFrom("sales_orders").select(["id", "status", "due_date"]).where("id", "=", orderId);
  if (instance) q = q.where("instance", "=", instance);
  const order = await q.executeTakeFirst();
  if (!order) return { ok: false, error: "That order is not here." };
  if (order.status !== "confirmed") return { ok: false, error: "Accept the order before starting its work. Only a confirmed order can start work." };
  const lines = await db.selectFrom("sales_order_items").select(["id", "part_id", "description", "qty", "qty_fulfilled"]).where("order_id", "=", orderId).orderBy("id").execute();
  if (!lines.length) return { ok: false, error: "This order has no lines to start." };
  try {
    const result = await platform().actions.invoke("builds:launch-order-work", { ...orderWorkContext(orgId, userId), args: { source_kind: "sales:order", source_id: orderId, due_date: order.due_date, lines: JSON.stringify(lines.map(line => ({ ...line, qty: Math.max(0, Number(line.qty) - Number(line.qty_fulfilled)) }))) } }) as OrderWorkResult;
    const current = await db.selectFrom("sales_orders").select("status").where("id", "=", orderId).executeTakeFirst();
    if ((!current || current.status === "cancelled") && result.ok && result.receipt) {
      const undo = await undoStartedOrderWork(orgId, userId, orderId, result.receipt);
      return { ...result, ok: false, order_id: orderId, error: undo.ok
        ? "The order was cancelled while work was starting. Its new jobs were taken back."
        : "The order was cancelled while work was starting. Recorded or changed jobs could not be taken back; review them individually." };
    }
    return { ...result, order_id: orderId };
  } catch { return { ok: false, error: "The jobs could not be planned. Check that Builds is available, then try again; lines already planned will be reused." }; }
}

export async function undoStartedOrderWork(orgId: string, userId: string | null, orderId: string, receipt: string): Promise<OrderWorkResult> {
  return await platform().actions.invoke("builds:undo-order-work", { ...orderWorkContext(orgId, userId), args: { source_kind: "sales:order", source_id: orderId, receipt } }) as OrderWorkResult;
}
