// Fewer pieces came out good than the invoice would bill: asked, never billed
// in silence. The count is whoever makes things' own (line-counts.ts); where
// nobody counts there is nothing to ask, and the invoice is issued as before.

import type { Kysely } from "kysely";
import { ActionRefusal } from "@cobblr/platform-contract";
import { goodOfLines } from "@cobblr/platform-contract/line-counts";
import { SHORT_COUNT, shortSentence, type ShortLine } from "@cobblr/platform-contract/short-count";
import { lineName } from "./invoice.js";
import type { SalesDB } from "./db.js";

export class ShortCountRefusal extends ActionRefusal {
  readonly code = SHORT_COUNT;
  readonly details: { lines: ShortLine[] };
  constructor(lines: ShortLine[]) { super(shortSentence(lines)); this.details = { lines }; }
}

/** The order's lines as they stood when they were counted, and the ones that came out short. */
export async function countLines(db: Kysely<SalesDB>, orgId: string, orderId: string): Promise<{ qty: Map<string, number>; short: ShortLine[] }> {
  const items = await db.selectFrom("sales_order_items").select(["id", "part_id", "qty", "description"]).where("order_id", "=", orderId).orderBy("created_at").orderBy("id").execute();
  const lines = items.map((it) => ({ id: it.id, part_id: it.part_id, qty: Number(it.qty) }));
  const good = await goodOfLines(orgId, { kind: "sales:order", id: orderId }, lines);
  return {
    qty: new Map(lines.map((l) => [l.id, l.qty])),
    short: items.flatMap((it) => {
      const made = good.get(it.id);
      return made !== undefined && made < Number(it.qty) ? [{ line_id: it.id, description: lineName(it), made, ordered: Number(it.qty) }] : [];
    }),
  };
}
