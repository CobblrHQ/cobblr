import { readStockReceipts } from "@cobblr/platform-contract/stock-write";
import { openRecordPath } from "@cobblr/platform-contract/instance-detail";
import { countOf } from "@cobblr/platform-contract/plural";
import { sql } from "kysely";
import { registerNumberCheck, numberRecordPages, numberDifferences, notCompared, amountsAgree, STILL_FINISHING } from "@cobblr/platform-contract/number-checks";

const RECEIVED = "purchases.order_item.received";
/** A receive taken back starts the line again: what was asked before it does
 *  not count towards what is received now (unreceiveOrderLines). */
const sinceTakenBack = sql`(i.stock_withdrawn_at is null or r.created_at > i.stock_withdrawn_at)`;

registerNumberCheck({
  id: "purchases.stock", module: "purchases",
  requires: ["inventory"],
  dependencyNote: "Inventory is switched off, so purchases have no stock to compare with.",
  name: "Received purchases and stock",
  compares: "What each order received or sent back, against the stock it moved.",
  limits: "Orders kept out of stock are left out. So are items you deleted and items another system counts.",
  async run(context) {
    const differences = numberDifferences();
    let unproven = 0;
    type Asked = { id: string; order_id: string; part_id: string; completed: boolean; recent: boolean; received: boolean; last_error: string | null; asked_stock: boolean };
    for await (const page of numberRecordPages(context, sql<Asked>`
      select id::text, order_id::text, payload->>'partId' as part_id, last_error,
        completed_at is not null as completed, created_at > now() - ${STILL_FINISHING} as recent, event_name = ${RECEIVED} as received,
        exists (select 1 from jsonb_array_elements_text(completed_recipients) k where k like 'wire:inventory:adjust-stock %') as asked_stock
      from purchases_receive_outbox where payload->>'partId' is not null and (payload->>'delta')::numeric <> 0`)) {
      const receipts = await readStockReceipts(context.db, page.map(r => ({ operationId: r.id, partId: r.part_id })));
      page.forEach((r, i) => {
        const { receipt, comparable } = receipts[i]!;
        if (r.completed) {
          if (receipt || !comparable) return;
          // A refused receipt is a question on its line, reported there until a person settles it.
          if (r.last_error !== null && r.received) return;
          if (r.last_error === null && !r.asked_stock) { unproven++; return; }
        } else if (r.recent) return;
        differences.add({ id: r.id, label: "Purchase receipt", href: openRecordPath("purchases:order", r.order_id) });
      });
    }
    type Line = { id: string; order_id: string; unconfirmed: boolean; qty: string; added: string | null };
    for await (const lines of numberRecordPages(context, sql<Line>`
      select i.id::text, i.order_id::text, i.receipt_unconfirmed as unconfirmed, i.qty,
        sum((r.payload->>'delta')::numeric)::text as added
      from purchases_order_items i join purchases_orders o on o.id = i.order_id
      left join purchases_receive_outbox r on r.line_id = i.id and ${sinceTakenBack}
        and r.event_name = ${RECEIVED} and (r.payload->>'delta')::numeric <> 0 and r.completed_at is not null and r.last_error is null
      where i.receipt_unconfirmed or (i.part_id is not null and i.received_at is not null and o.add_to_stock)
      group by i.id, i.order_id, i.receipt_unconfirmed, i.qty`)) {
      for (const line of lines) {
        const href = openRecordPath("purchases:order", line.order_id);
        if (line.unconfirmed) differences.add({ id: `line-${line.id}`, label: "Received line needs confirmation", href });
        // The whole line was received, whatever count of it is in hand now, unless it was received without stock.
        else if (line.added !== null && !amountsAgree(line.added, line.qty)) differences.add({ id: `line-${line.id}`, label: "Received line and stock differ", href });
      }
    }
    type Returned = { id: string; order_id: string; part_id: string; qty: string; returned: boolean };
    for await (const page of numberRecordPages(context, sql<Returned>`
      select t.id::text, t.order_id::text, i.part_id::text, t.qty, t.stock_returned_at is not null as returned
      from purchases_returns t join purchases_order_items i on i.id = t.line_id
      where i.part_id is not null and not t.moved_in and t.updated_at < now() - ${STILL_FINISHING}`)) {
      const moves = await readStockReceipts(context.db, page.map(r => ({ partId: r.part_id, sourceKind: "purchases:return", sourceId: r.id })));
      page.forEach((r, i) => {
        const { delta, comparable } = moves[i]!;
        const gone = -Number(delta ?? 0), asked = r.returned ? Number(r.qty) : 0;
        if (!comparable || amountsAgree(gone, asked)) return;
        // A return used to take what the shelf had, or nothing, and still be saved.
        if (gone >= 0 && gone < asked) unproven++;
        else differences.add({ id: `return-${r.id}`, label: "Vendor return and stock differ", href: openRecordPath("purchases:order", r.order_id) });
      });
    }
    const older = await sql<{ n: number }>`select count(*)::int as n from purchases_order_items i join purchases_orders o on o.id = i.order_id
      where i.part_id is not null and o.add_to_stock and i.received_at is not null and not i.receipt_unconfirmed
      and not exists (select 1 from purchases_receive_outbox r where r.line_id = i.id and ${sinceTakenBack})`.execute(context.db);
    return { ...differences.result, ...notCompared(unproven + older.rows[0]!.n, one =>
      `${countOf(unproven + older.rows[0]!.n, "purchase record")} ${one ? "does" : "do"} not say what stock moved, so there is nothing to compare.`) };
  },
});
