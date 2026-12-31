// Quote this estimate (estimates:quote-estimate): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { getEstimate, quoteEstimate } from "../estimates.js";
import { Refusal } from "../refusal.js";
import { QuoteBody } from "../schema.js";
import { answered, parsed } from "./answered.js";

const number = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));

export function registerQuoteEstimateAction(): void {
  platform().actions.registerHandler("estimates.quote-estimate", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id, args }) => {
    const row = await getEstimate(db, id);
    const quantity = number(args.quantity) ?? (row.quantities.length === 1 ? row.quantities[0] : undefined);
    if (quantity === undefined) throw new Refusal("which_quantity", `Say which quantity to quote: ${row.quantities.join(", ") || "it has none yet"}.`, 400);
    const q = await quoteEstimate(db, who, id, parsed(QuoteBody.safeParse({ quantity, tax_rate: number(args.tax_rate) ?? 0, ...(args.customer_id ? { customer_id: args.customer_id } : {}), ...(args.new_customer === undefined || args.new_customer === null || args.new_customer === "" ? {} : { new_customer: args.new_customer === true || args.new_customer === "true" }) })));
    return { summary: `${row.number} is quoted at ${quantity}${q.quote_number ? ` as ${q.quote_number}` : ""}, on sales order ${q.order_number ?? q.order_id}.${Number(row.markup_pct) === 0 ? ` Its ${row.markup_mode} is 0%, so no profit is added to the cost.` : ""}${q.warning ? ` ${q.warning}` : ""}`, data: { order_id: q.order_id, quote_number: q.quote_number } };
  }));
}
