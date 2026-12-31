import { deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// An order's history: what happened to it, when, and who did it.
//
// orderHappened is the one door every change to an order goes through, from
// whichever place made it (a route, an action, Fulfill, Ship, Make this). It
// writes the order's own timeline, the workspace activity log and, for a
// status move, the sales.order.status_changed event. Before it, each place
// wrote what it remembered: Fulfill and Ship moved the status with no event,
// line changes left no trace at all, and a wire on status_changed missed
// every order that shipped.

import { sql, type Kysely } from "kysely";
import { platform, type ActivityLogParams } from "@cobblr/platform-contract";
import type { SalesDB, SalesHistoryKind } from "./db.js";

export interface HistoryEntry {
  kind: SalesHistoryKind;
  from_status?: string | null;
  to_status?: string | null;
  detail?: Record<string, unknown>;
  by_user?: string | null;
}

/** The workspace log's word for an entry. An order's first status is its
 *  creation, which the creating door logs with the order's name. */
function actionFor(e: HistoryEntry): string | null {
  switch (e.kind) {
    case "status":
      return e.from_status ? "order_status_changed" : null;
    case "stock":
      return "order_stock_taken";
    case "shipped":
      return "order_shipped";
    case "email":
      return "order_emailed";
    case "work_order":
      return "order_make_started";
    case "line":
      return `order_line_${String(e.detail?.change ?? "changed")}`;
    // The document itself is logged where it is prepared.
    case "invoice":
      return null;
    case "delivered":
      return "order_delivered";
    case "hold":
      return e.detail?.released === true ? "order_hold_released" : "order_held";
    case "payment":
      return e.detail?.undone === true ? "sale_payment_undone" : "sale_payment_recorded";
    case "return":
      return e.detail?.undone === true ? "sale_return_undone" : "sale_return_recorded";
  }
}

export type HistoryLog = (p: ActivityLogParams) => Promise<void>;

export async function orderHappened(db: Kysely<SalesDB>, orgId: string, orderId: string, e: HistoryEntry, afterCommit?: Array<() => Promise<void>>, log?: HistoryLog, committedDb?: Kysely<SalesDB>): Promise<void> {
  await db.insertInto("sales_order_history").values({
    order_id: orderId,
    kind: e.kind,
    from_status: e.from_status ?? null,
    to_status: e.to_status ?? null,
    detail: sql`${JSON.stringify(e.detail ?? {})}::jsonb` as never,
    by_user: e.by_user ?? null,
  }).execute();
  const record = async (keep: HistoryLog) => {
    const action = actionFor(e);
    if (action) await keep({
      orgId,
      userId: e.by_user ?? null,
      action,
      ref: { module: "sales", entityType: "order", entityId: orderId },
      diff: { ...(e.kind === "status" ? { status: { from: e.from_status ?? null, to: e.to_status ?? null } } : {}), ...(e.detail ?? {}) },
    });
  };
  if (log) await record(log);
  const publish = async () => {
    // capability-except activity:a-change-and-its-history-line-commit-together: orderHappened also summarizes shipping, holds and stock writes performed through other helpers and module actions; those callers must pass their write transaction log before the fallback can move (#9035)
    if (!log) await record(async p => { await platform().activity.log(p); });
    if (e.kind === "status" && e.from_status && e.to_status && e.from_status !== e.to_status) {
      const connection = committedDb ?? db;
      if (!connection.isTransaction) await deliverKeptEvents(orgId, connection, [`sales:${orderId}`]);
    }
  };
  if (afterCommit) afterCommit.push(publish);
  else await publish();
}

export async function readHistory(db: Kysely<SalesDB>, orderId: string) {
  return db
    .selectFrom("sales_order_history")
    .selectAll()
    .where("order_id", "=", orderId)
    .orderBy("created_at", "asc")
    .execute();
}
