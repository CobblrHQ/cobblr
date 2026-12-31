import { registerStockReceiptReader, type StockReceiptAnswer } from "@cobblr/platform-contract/stock-write";
import { openRecordPath } from "@cobblr/platform-contract/instance-detail";
import { sql } from "kysely";
import { countOf } from "@cobblr/platform-contract/plural";
import { registerNumberCheck, readNumberPages, notCompared, type NumberDifference } from "@cobblr/platform-contract/number-checks";

registerNumberCheck({
  id: "inventory.stock", module: "inventory", name: "Stock on hand and movements",
  compares: "What went in and out of each item, against its count.",
  limits: "Counting an item again starts it fresh, so that is never a difference. Changes from before Cobblr began keeping this are not seen.",
  async run(context) {
    const result = await readNumberPages(context, sql<NumberDifference>`select p.id::text, p.name as label,
      (${openRecordPath("inventory:part", "")} || p.id) as href from inventory_parts p join inventory_number_openings o on o.part_id = p.id
      where o.unit = p.unit
      and abs(p.qty - o.qty -
      (select coalesce(sum(c.delta),0) from inventory_consumption c where c.part_id=p.id)) > 0.001`);
    const apart = await sql<{ n: number; changed: number }>`select count(*)::int as n, count(o.part_id)::int as changed
      from inventory_parts p left join inventory_number_openings o on o.part_id = p.id
      where o.part_id is null or o.unit is distinct from p.unit`.execute(context.db);
    const { n, changed } = apart.rows[0]!;
    return { ...result, ...notCompared(n, one =>
      `${countOf(n, "item")} ${one ? "has" : "have"} not moved since Cobblr began keeping this${changed ? " or since a change of unit" : ""}, so there is nothing to compare yet.`) };
  },
});

registerStockReceiptReader(async (db, questions) => {
  // Read only when asked: no index leads with the source, so this walks the ledger once.
  const bySource = questions.some(q => "sourceKind" in q);
  const result = await sql<StockReceiptAnswer>`
    select (o.operation_id is not null) as receipt, ${bySource ? sql`coalesce(c.delta, s.net)` : sql`c.delta`} as delta,
      (p.id is not null and coalesce(p.metadata->>'tracked_by', '') = '') as comparable
    from jsonb_array_elements(${JSON.stringify(questions)}::jsonb) with ordinality q(value, position)
    left join inventory_parts p on p.id::text = q.value->>'partId'
    left join inventory_stock_operations o on o.operation_id::text = q.value->>'operationId'
      and o.part_id::text = q.value->>'partId'
    left join inventory_consumption c on c.operation_key = q.value->>'operationKey'
      and c.part_id::text = q.value->>'partId'
    ${bySource ? sql`left join (select source_kind, source_id, sum(delta) as net from inventory_consumption
      where source_kind is not null and source_id is not null group by source_kind, source_id) s
      on s.source_kind = q.value->>'sourceKind' and s.source_id = q.value->>'sourceId'` : sql``}
    order by q.position`.execute(db);
  return result.rows.map(row => ({ receipt: row.receipt, delta: row.delta, comparable: row.comparable }));
});
