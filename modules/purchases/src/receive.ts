import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { ReceiptPending } from "./receipt-pending.js";
import { stockAddedBy } from "./line-qty.js";
import { sql, type Kysely } from "kysely";
import { arrivedEverywhere, platform } from "@cobblr/platform-contract";
import type { PurchasesDB } from "./db.js";

import { ORDER_ITEM_RECEIVED_KEYS } from "./receive-keys.js";
import { amountOf, centsFromAmount, fieldCurrency } from "@cobblr/platform-contract/money";

type OrderItemReceived = { orgId: string } & Record<(typeof ORDER_ITEM_RECEIVED_KEYS)[number], unknown>;

/** Stamp each new receipt and its outbox entry together, then deliver the
 *  stock and spend events. A retry also drains previously claimed entries.
 *  Returns how many new lines were received.
 *
 *  `addToStock` defaults to the order's own add_to_stock. Off, the lines are
 *  still received and still told (the spend is real), with a stock change of
 *  0, so a past purchase being logged never moves the shelf. */
export async function receiveOrderLines(db: Kysely<PurchasesDB>, orgId: string, orderId: string, receivedOn: string, addToStock?: boolean): Promise<number> {
  const adds = addToStock ?? (await orderAddsStock(db, orderId));
  const currency = await platform().money.currency(orgId);
  const received = await db.transaction().execute(async trx => {
    const rows = await sql<ReceivedLine>`
      update purchases_order_items set received_at = ${receivedOn}
       where order_id = ${orderId} and received_at is null
       returning id, part_id, qty, unit_cost, line_amount, description, stock_withdrawn_at`.execute(trx);
    for (const it of rows.rows) {
      if (it.part_id) await queueReceived(trx, orgId, currency, orderId, it, adds);
    }
    return rows.rows.length;
  });
  await flushReceipts(db, orgId, { orderId });
  return received;
}

export async function receiveOrderLine(db: Kysely<PurchasesDB>, orgId: string, lineId: string, receivedOn: string, partId: string | null): Promise<boolean> {
  const currency = await platform().money.currency(orgId);
  const received = await db.transaction().execute(async trx => {
    const rows = await sql<ReceivedLine & { order_id: string }>`
      update purchases_order_items
         set received_at = ${receivedOn}, part_id = coalesce(part_id, ${partId}::uuid)
       where id = ${lineId} and received_at is null
       returning id, order_id, part_id, qty, unit_cost, line_amount, description, stock_withdrawn_at`.execute(trx);
    const it = rows.rows[0];
    if (!it) return false;
    if (it.part_id) await queueReceived(trx, orgId, currency, it.order_id, it, await orderAddsStock(trx, it.order_id));
    return true;
  });
  await flushReceipts(db, orgId, { lineId });
  return received;
}

async function orderAddsStock(db: Kysely<PurchasesDB>, orderId: string): Promise<boolean> {
  const o = await db.selectFrom("purchases_orders").select("add_to_stock").where("id", "=", orderId).executeTakeFirst();
  return o?.add_to_stock !== false;
}

/** A line added to an order that has already arrived arrived with it: receive
 *  it now (its stock, when it names a part; a receipt's unclaimed line is only
 *  dated). Every door that adds a line calls this after the line is claimed,
 *  so no line on an arrived order is ever left unreceived. */
export async function receiveIfArrived(db: Kysely<PurchasesDB>, orgId: string, orderId: string, addToStock?: boolean): Promise<number> {
  const order = await db.selectFrom("purchases_orders").select(["status", "arrived_at", "add_to_stock"]).where("id", "=", orderId).executeTakeFirst();
  if (order?.status !== "arrived") return 0;
  const at = order.arrived_at as Date | string | null;
  const on = at instanceof Date ? at.toISOString().slice(0, 10) : at ? String(at).slice(0, 10) : arrivedEverywhere(new Date());
  return receiveOrderLines(db, orgId, orderId, on, addToStock ?? order.add_to_stock !== false);
}

type ReceivedLine = { id: string; part_id: string; qty: string | null; unit_cost: string | null; line_amount: string | null; description: string | null; stock_withdrawn_at?: Date | string | null };

/** Whose order a line is on and what its cost is in, on every receive event. The
 *  workspace's own currency is read by the caller, before its transaction: read
 *  here it would take a second connection while the first is held. */
async function orderSaid(db: Kysely<PurchasesDB>, workspaceCurrency: string, orderId: string, lineId: string) {
  const o = await db.selectFrom("purchases_orders").select(["vendor", "vendor_id", "order_number", "metadata"]).where("id", "=", orderId).executeTakeFirst();
  const l = await db.selectFrom("purchases_order_items").select(["metadata", "received_at"]).where("id", "=", lineId).executeTakeFirst();
  const currency = fieldCurrency(l?.metadata, "unit_cost", fieldCurrency(o?.metadata, "total_cost", workspaceCurrency));
  return { vendorId: o?.vendor_id ?? null, vendor: o?.vendor ?? null, orderNumber: o?.order_number ?? null, currency, receivedOn: l?.received_at ? new Date(l.received_at).toISOString().slice(0, 10) : null };
}

async function queueReceived(db: Kysely<PurchasesDB>, orgId: string, currency: string, orderId: string, it: ReceivedLine, addsStock = true, spendTold = false): Promise<void> {
  const operationId = crypto.randomUUID();
  const qty = Number(it.qty ?? 0);
  const unitCost = it.unit_cost == null ? null : Number(it.unit_cost);
  // The receipt's own line total wins over qty × unit price (0007).
  const lineCost = it.line_amount != null ? Number(it.line_amount) : unitCost == null ? null : amountOf(centsFromAmount(unitCost * qty));
  // Received once already and taken back (unreceiveOrderLines): its spend was
  // told the first time, so this receive moves the shelf and nothing else.
  // A refused receipt told its spend before the stock write said no (0019).
  const counted = !!it.stock_withdrawn_at || spendTold;
  const payload: OrderItemReceived = {
    orgId,
    operationId,
    orderId,
    orderItemId: it.id,
    partId: it.part_id,
    // The stock change this receipt makes, which the stock wire reads.
    delta: addsStock ? stockAddedBy(qty) : 0,
    qty,
    unitCost: counted ? null : unitCost,
    lineCost: counted ? null : lineCost,
    reason: `Order arrived (${it.description ?? "item"})`,
    description: it.description,
    // Stock that arrived: the shelf dates it as a lot of its own (#7511).
    restock: true,
    ...(await orderSaid(db, currency, orderId, it.id)),
  };
  // Due to the retry sweep a minute on: the request that queued it delivers
  // it first, and a sweep reaching it mid-request held its lock, so the
  // request answered "still pending" for a delivery that was going fine.
  const staged = await platform().events.stage?.(db, "purchases.order_item.received", payload, { id: operationId, completed: [], required: ["inventory:adjust-stock"], acknowledge: async () => {} });
  await db.insertInto("purchases_receive_outbox").values({
    id: operationId, order_id: orderId, line_id: it.id, payload: { ...payload, __chain_id: platform().activity.context().chainId, __rule: platform().activity.context().reason?.rule, _wire_receipt_id: staged?.receiptId },
    completed_at: null, last_error: null,
    next_attempt_at: sql`now() + interval '1 minute'`,
  }).execute();
}

/** A person settles one line whose stock may never have been added: "add"
 *  tells the stock wire now, "counted" only clears the question. The flag is
 *  cleared in the statement that reads the line, so a double press, or two
 *  people at once, adds it once. A line whose stock write was refused (0019)
 *  already told its spend, so its add moves the shelf only; refused again
 *  (the part is still gone), it waits again and `refused` says why. Answers
 *  whether this call settled it. */
export async function settleUnconfirmedLine(db: Kysely<PurchasesDB>, orgId: string, lineId: string, decision: "add" | "counted"): Promise<{ settled: boolean; refused: string | null }> {
  const currency = await platform().money.currency(orgId);
  const settled = await db.transaction().execute(async trx => {
    const rows = await sql<ReceivedLine & { order_id: string; was_refused: string | null }>`
      update purchases_order_items i set receipt_unconfirmed = false, receipt_refused = null
        from (select id, receipt_refused as was_refused from purchases_order_items where id = ${lineId}) before
       where i.id = before.id and i.receipt_unconfirmed
       returning i.id, i.order_id, i.part_id, i.qty, i.unit_cost, i.line_amount, i.description, before.was_refused`.execute(trx);
    const it = rows.rows[0];
    if (!it) return false;
    if (decision === "add" && it.part_id) await queueReceived(trx, orgId, currency, it.order_id, it, true, it.was_refused !== null);
    return true;
  });
  await flushReceipts(db, orgId, { lineId });
  if (!settled || decision !== "add") return { settled, refused: null };
  const after = await db.selectFrom("purchases_order_items").select(["receipt_unconfirmed", "receipt_refused"]).where("id", "=", lineId).executeTakeFirst();
  return after?.receipt_unconfirmed ? { settled: false, refused: after.receipt_refused ?? null } : { settled: true, refused: null };
}

/** Take back the receive of every line of an order that was received with
 *  it: the receipt filed the order as arrived (no tracking number, no
 *  promised day), and a shipping notice since proved it was still on its way.
 *  The stamp is cleared in the statement that reads it, so a second notice
 *  takes nothing back twice; a part's stock leaves the shelf once (delta < 0),
 *  and stock_withdrawn_at keeps its cost from being counted again when it
 *  really arrives. Answers how many lines were taken back. */
export async function unreceiveOrderLines(db: Kysely<PurchasesDB>, orgId: string, orderId: string, reason: string, backToTransit = false, onlyLineId?: string): Promise<number> {
  await flushReceipts(db, orgId, { orderId });
  const adds = await orderAddsStock(db, orderId);
  const currency = await platform().money.currency(orgId);
  // The way back is queued in the transaction that clears the receipt, beside
  // the order's own status change, so a crash leaves both or neither (ARCH-02).
  const taken = await db.transaction().execute(async trx => {
    // A line whose stock write was refused (0019) put nothing on the shelf, so
    // taking it back takes nothing off; its question goes with the receive.
    const rows = await sql<ReceivedLine & { part_id: string | null; was_refused: string | null; last_taken_back: Date | string | null }>`
      update purchases_order_items i
         set received_at = null, stock_withdrawn_at = now(),
             receipt_unconfirmed = case when before.was_refused is null then i.receipt_unconfirmed else false end,
             receipt_refused = null
        from (select id, receipt_refused as was_refused, stock_withdrawn_at as last_taken_back from purchases_order_items where order_id = ${orderId} and received_at is not null and (${onlyLineId ?? null}::uuid is null or id = ${onlyLineId ?? null}::uuid)) before
       where i.id = before.id and i.received_at is not null
      returning i.id, i.part_id, i.qty, i.unit_cost, i.line_amount, i.description, before.was_refused, before.last_taken_back`.execute(trx);
    for (const it of rows.rows) {
      if (!it.part_id) continue;
      const qty = Number(it.qty ?? 0);
      // What this line's own receipts put on the shelf since it was last taken
      // back (a take-back from before the outbox left no row, so the cycle
      // starts where it was stamped); a receipt the shelf refused put nothing
      // on it, and a line from before the outbox falls back to its order.
      const own = await sql<{ rows: string; net: string | null }>`
        select count(*)::text as rows,
               sum(case when completed_at is not null and last_error is not null then 0 else (payload->>'delta')::numeric end)::text as net
          from purchases_receive_outbox
         where line_id = ${it.id} and (${it.last_taken_back}::timestamptz is null or created_at > ${it.last_taken_back}::timestamptz)`.execute(trx);
      const net = own.rows[0] && Number(own.rows[0].rows) > 0 ? Number(own.rows[0].net ?? 0) : adds ? stockAddedBy(qty) : 0;
      const operationId = crypto.randomUUID();
      const payload: OrderItemReceived = {
        orgId,
        operationId,
        orderId,
        orderItemId: it.id,
        partId: it.part_id,
        // Zero when the shelf refused it: the books still hear the way back.
        delta: net > 0 ? -net : 0,
        qty,
        unitCost: null,
        lineCost: null,
        reason: `${reason} (${it.description ?? "item"})`,
        description: it.description,
        restock: false,
        ...(await orderSaid(trx, currency, orderId, it.id)),
      };
      const staged = await platform().events.stage?.(trx, "purchases.order_item.unreceived", payload, { id: operationId, completed: [], required: ["inventory:adjust-stock"], acknowledge: async () => {} });
      await trx.insertInto("purchases_receive_outbox").values({
        id: operationId, order_id: orderId, line_id: it.id, payload: { ...payload, __chain_id: platform().activity.context().chainId, __rule: platform().activity.context().reason?.rule, _wire_receipt_id: staged?.receiptId },
        event_name: "purchases.order_item.unreceived",
        completed_at: null, last_error: null,
        next_attempt_at: sql`now() + interval '1 minute'`,
      }).execute();
    }
    if (backToTransit && rows.rows.length) {
      await trx.updateTable("purchases_orders").set({ status: "in-transit", arrived_at: null, updated_at: new Date() }).where("id", "=", orderId).execute();
    }
    return rows.rows.length;
  });
  // Saved, so a delivery that cannot land now is the outbox's to retry; the
  // take-back itself is done.
  await flushReceipts(db, orgId, { orderId }).catch(error => { if (!(error instanceof ReceiptPending)) throw error; });
  return taken;
}

/** Before a line is dropped, its stock goes back off the shelf through the
 *  queue (TRUTH-09). Answers "waiting" while any delivery to the line is still
 *  unfinished, however many presses it takes: each press asks again at once,
 *  ignoring the retry wait, and the sweep asks on its own meanwhile. */
export async function takeLineStockBack(db: Kysely<PurchasesDB>, orgId: string, lineId: string): Promise<"clear" | "waiting"> {
  const line = await db.selectFrom("purchases_order_items").select(["order_id", "received_at"]).where("id", "=", lineId).executeTakeFirst();
  if (!line) return "clear";
  try {
    if (line.received_at) await unreceiveOrderLines(db, orgId, line.order_id, "line removed", false, lineId);
    else await flushReceipts(db, orgId, { lineId });
  } catch (error) {
    if (error instanceof ReceiptPending) return "waiting";
    throw error;
  }
  const waiting = await db.selectFrom("purchases_receive_outbox").select("id").where("line_id", "=", lineId).where("completed_at", "is", null).executeTakeFirst();
  return waiting ? "waiting" : "clear";
}

/** How many of a line's units are in hand, counted one by one (#5734): a
 *  scan of each spool of ten. The tenth receives the line, through the one
 *  receive above, so it is received exactly once. A count that drops below
 *  full again takes the receive back only when the count made it and it
 *  added no stock (no thing claimed the line yet); otherwise the receive
 *  stands and the count says what is in hand. */
export async function setReceivedCount(db: Kysely<PurchasesDB>, orgId: string, lineId: string, received: number | { operationId: string }, receivedOn: string): Promise<{ received: number; qty: number; receivedAt: string | null; was: number; completed: boolean } | null> {
  const currency = await platform().money.currency(orgId);
  const result = await db.transaction().execute(async trx => {
    const line = await trx.selectFrom("purchases_order_items").selectAll().where("id", "=", lineId).forUpdate().executeTakeFirst();
    if (!line) return null;
    const qty = Math.max(0, Number(line.qty ?? 0));
    const metadata = { ...(line.metadata ?? {}) } as Record<string, unknown>;
    const operations = Array.isArray(metadata.receive_operations) ? metadata.receive_operations as string[] : [];
    const current = line.received_at ? qty : Number(line.received_qty ?? 0);
    const count = Math.max(0, Math.min(typeof received === "number" ? Math.round(received) : current + (operations.includes(received.operationId) ? 0 : 1), qty));
    if (typeof received !== "number" && !operations.includes(received.operationId)) metadata.receive_operations = [...operations, received.operationId];
    let receivedAt = line.received_at;
    if (count >= qty && qty > 0 && !receivedAt) {
      receivedAt = new Date(receivedOn);
      metadata.received_by_count = true;
    } else if (count < qty && receivedAt && metadata.received_by_count === true && !line.part_id) {
      receivedAt = null;
      delete metadata.received_by_count;
    }
    await trx.updateTable("purchases_order_items").set({ received_qty: count, received_at: receivedAt, metadata, updated_at: new Date() } as never).where("id", "=", lineId).execute();
    if (!line.received_at && receivedAt && line.part_id) await queueReceived(trx, orgId, currency, line.order_id, { ...line, part_id: line.part_id }, await orderAddsStock(trx, line.order_id));
    return { received: count, qty, was: current, completed: !line.received_at && !!receivedAt, receivedAt: receivedAt ? new Date(receivedAt as unknown as string).toISOString() : null };
  });
  await flushReceipts(db, orgId, { lineId });
  return result;
}

export async function flushReceipts(db: Kysely<PurchasesDB>, orgId: string, scope: { orderId?: string; lineId?: string } = {}): Promise<void> {
  let query = db.selectFrom("purchases_receive_outbox").select("id").where("completed_at", "is", null).orderBy("created_at").orderBy("id");
  if (scope.orderId) query = query.where("order_id", "=", scope.orderId);
  if (scope.lineId) query = query.where("line_id", "=", scope.lineId);
  if (!scope.orderId && !scope.lineId) query = query.where("next_attempt_at", "<=", new Date()).limit(50);
  let failed = false;
  for (const { id } of await query.execute()) {
    let deliveryFailed = false;
    const run = await platform().exclusive.run(`purchases:receipt:${orgId}:${id}`, async () => {
      const row = await db.selectFrom("purchases_receive_outbox").selectAll().where("id", "=", id).where("completed_at", "is", null).executeTakeFirst();
      if (!row) return;
      // A take-back never goes ahead of a delivery to the same line that is still
      // waiting: asked first it would find nothing to take, and the late receipt
      // would then put the stock back on the shelf for good.
      if (row.event_name === "purchases.order_item.unreceived") {
        const ahead = await db.selectFrom("purchases_receive_outbox").select("id").where("line_id", "=", row.line_id).where("completed_at", "is", null).where("id", "<>", id).where("created_at", "<", row.created_at).executeTakeFirst();
        if (ahead) { deliveryFailed = true; return; }
      }
      if (row.event_name === "purchases.order_item.received" && !row.payload.receivedOn) {
        const line = await db.selectFrom("purchases_order_items").select("received_at").where("id", "=", row.line_id).executeTakeFirst();
        if (line?.received_at) {
          row.payload = { ...row.payload, receivedOn: new Date(line.received_at).toISOString().slice(0, 10) };
          await db.updateTable("purchases_receive_outbox").set({ payload: row.payload }).where("id", "=", id).execute();
        }
      }
      const { _wire_receipt_id: receiptId, __chain_id: chain, __rule: rule, ...payload } = row.payload;
      const completed = [...row.completed_recipients];
      const refusals: string[] = [];
      try {
        await platform().activity.chain(() => platform().activity.decision(typeof rule === "string" ? rule : "The saved delivery or take-back is being completed once, with its original stock key.", () => platform().events.emit(row.event_name, { ...payload, orgId }, {
          receiptId: receiptId === null || typeof receiptId === "string" ? receiptId : undefined,
          id, completed, occurredAt: new Date(row.created_at).toISOString(),
          required: ["inventory:adjust-stock"],
          acknowledge: async key => {
            completed.push(key);
            await db.updateTable("purchases_receive_outbox").set({ completed_recipients: sql`${JSON.stringify(completed)}::jsonb` }).where("id", "=", id).execute();
          },
          // The stock write said no for good (the part is gone or deleted):
          // retrying cannot change that, so the line waits for a person.
          refused: async (_key, message) => { refusals.push(refusalSentence(message)); },
        }), orgId), typeof chain === "string" ? chain : undefined);
        await db.transaction().execute(async trx => {
          if (refusals.length && row.event_name === "purchases.order_item.received") {
            await trx.updateTable("purchases_order_items").set({ receipt_unconfirmed: true, receipt_refused: refusals.join(" ").slice(0, 500) }).where("id", "=", row.line_id).execute();
          }
          await trx.updateTable("purchases_receive_outbox").set({ completed_at: new Date(), last_error: refusals.length ? refusals.join(" ").slice(0, 1000) : null }).where("id", "=", id).execute();
        });
      // pass-catch: save the failure on the receipt, then throw ReceiptPending after the remaining deliveries.
      } catch (err) {
        await db.updateTable("purchases_receive_outbox").set({
          last_error: (err as Error).message.slice(0, 1000),
          attempts: sql`attempts + 1`,
          next_attempt_at: sql`now() + least(interval '1 minute' * power(2, attempts), interval '6 hours')`,
        }).where("id", "=", id).execute();
        deliveryFailed = true;
      }
    });
    failed ||= !run.ran || deliveryFailed;
  }
  if (failed) throw new ReceiptPending();
}

/** The stock write's refusal as the person reads it: a deleted part answers
 *  with a code, a part marked gone with its own sentence. */
function refusalSentence(message: string): string {
  return message === "part_not_found" || message === "missing_part" ? "That part was deleted, so there is nothing to add its stock to." : message;
}

export function registerReceiptRetries(): void {
  // SAYS-WHY: Receipt outbox replay restores its saved chain and rule; inventory stock-write.ts owns the once-only stock movement.
  platform().sweeps.register(narrowSweep({
    name: "purchases.receipt-retries", module: "purchases", everyMs: 60_000,
    visit: async ({ orgId, db }) => { await flushReceipts(db as Kysely<PurchasesDB>, orgId); },
  }, hasReceiptWork));
}

export async function hasReceiptWork({ db }: { db: unknown }): Promise<boolean> {
  return !!await (db as Kysely<PurchasesDB>).selectFrom("purchases_receive_outbox").select("id")
    .where("completed_at", "is", null).limit(1).executeTakeFirst();
}
