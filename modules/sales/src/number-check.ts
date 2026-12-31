import { readStockReceipts, type StockReceiptQuestion } from "@cobblr/platform-contract/stock-write";
import { openRecordPath } from "@cobblr/platform-contract/instance-detail";
import { countOf } from "@cobblr/platform-contract/plural";
import { sql } from "kysely";
import { registerNumberCheck, numberRecordPages, numberDifferences, notCompared, amountsAgree, STILL_FINISHING } from "@cobblr/platform-contract/number-checks";

type Draw = { id: string; order_id: string; part_id: string; qty: string; qty_before: string; moved_qty: string | null; line_id: string | null; completed: boolean; recent: boolean; kind: string; first: boolean | null };
const putsBack = (d: Draw): boolean => d.kind === "cancel" || d.kind === "return";
const question = (d: Draw): StockReceiptQuestion => putsBack(d) ? { operationId: d.id, partId: d.part_id } : { operationKey: d.id, partId: d.part_id };

registerNumberCheck({
  id: "sales.stock", module: "sales",
  requires: ["inventory"],
  dependencyNote: "Inventory is switched off, so sales have no stock to compare with.",
  name: "Shipped sales and stock",
  compares: "What each sale shipped or took back, against the stock it moved.",
  limits: "Shipping part of a line is normal. Items you deleted and items another system counts are left out.",
  async run(context) {
    const differences = numberDifferences();
    const unproven = new Set<string>();
    const drawRows = sql<Draw>`select d.id::text, d.order_id::text, d.part_id::text, d.qty, d.qty_before, d.moved_qty, d.line_id::text, d.completed, d.kind,
      d.created_at > now() - ${STILL_FINISHING} as recent,
      d.created_at = min(d.created_at) filter (where d.kind in ('draw', 'reinstate', 'cancel')) over (partition by d.line_id) as first
      from sales_stock_draws d`;
    for await (const page of numberRecordPages(context, drawRows)) {
      const answers = await readStockReceipts(context.db, page.map(question));
      page.forEach((d, i) => {
        const a = answers[i]!;
        if (d.completed) {
          if (!a.comparable) return;
          const moved = putsBack(d) ? a.receipt : a.delta !== null && Number(a.delta) !== 0;
          if (d.moved_qty === null) {
            // From before a draw saved what it moved: nothing moved may be a refusal. The line's own total tells a lost draw apart.
            if (!moved) { if (d.kind === "return" || d.kind === "unreturn") unproven.add(d.line_id ?? d.id); return; }
            if (putsBack(d) || (Number(a.delta) < 0 && -Number(a.delta) <= Number(d.qty) + 0.001)) return;
          } else if (putsBack(d) ? moved === (Number(d.moved_qty) > 0) : amountsAgree(-Number(a.delta ?? 0), d.moved_qty)) return;
        } else if (d.recent) return;
        differences.add({ id: d.id, label: "Sale stock movement", href: openRecordPath("sales:order", d.order_id) });
      });
    }
    for await (const lines of numberRecordPages(context, sql<{ id: string; order_id: string; qty_fulfilled: string }>`
      select i.id::text, i.order_id::text, i.qty_fulfilled from sales_order_items i where i.part_id is not null
      and exists (select 1 from sales_stock_draws d where d.line_id=i.id and d.completed and d.kind in ('draw', 'reinstate', 'cancel'))`)) {
      const totals = new Map(lines.map(l => [l.id, { taken: 0, before: [] as number[], tiedCancel: false, comparable: true }]));
      for await (const draws of numberRecordPages(context, sql<Draw>`select * from (${drawRows}) d where line_id in (${sql.join(lines.map(l => l.id))}) and kind in ('draw', 'reinstate', 'cancel')`)) {
        const answers = await readStockReceipts(context.db, draws.map(question));
        draws.forEach((d, i) => {
          const a = answers[i]!, total = totals.get(d.line_id!)!;
          if (d.first) {
            total.before.push(Number(d.qty_before));
            total.tiedCancel ||= d.kind === "cancel";
          }
          if (!d.completed) return;
          if (d.moved_qty === null && !a.comparable) total.comparable = false;
          const moved = d.moved_qty !== null ? Number(d.moved_qty) : d.kind === "cancel" ? (a.receipt ? Number(d.qty) : 0) : Math.abs(Number(a.delta ?? 0));
          total.taken += d.kind === "cancel" ? -moved : moved;
        });
      }
      for (const line of lines) {
        const { taken, before, tiedCancel, comparable } = totals.get(line.id)!;
        // What the line had shipped before its first receipt. Older draws share one saved time, so the smallest is the first unless a cancel is among them.
        const start = before.length ? Math.min(...before) : 0;
        if (!comparable || amountsAgree(start + taken, line.qty_fulfilled)) continue;
        if (tiedCancel && before.length > 1) unproven.add(line.id);
        else differences.add({ id: `line-${line.id}`, label: "Shipped line and stock differ", href: openRecordPath("sales:order", line.order_id) });
      }
    }
    for await (const lines of numberRecordPages(context, sql<{ id: string }>`select i.id::text from sales_order_items i where i.part_id is not null and i.qty_fulfilled > 0
      and not exists (select 1 from sales_stock_draws d where d.line_id=i.id and d.kind in ('draw', 'reinstate', 'cancel'))`)) for (const line of lines) unproven.add(line.id);
    return { ...differences.result, ...notCompared(unproven.size, one =>
      `${countOf(unproven.size, "older sale line")} did not save what stock ${one ? "it" : "they"} moved, so there is nothing to compare.`) };
  },
});
