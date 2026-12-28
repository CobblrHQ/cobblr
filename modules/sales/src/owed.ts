// What is owed, said once. Owed is what has been invoiced and not yet paid. A quote, and work not yet made,
// are not owed; work made and not yet invoiced is its own figure ("made, not invoiced"), never added to what
// is owed. The reports and a customer's standing read it from here. A credit limit is held against more than
// what is owed: everything the customer could end up not paying, which adds what is made and not invoiced
// and what is confirmed and on order. A quote counts for nothing.

import type { Kysely } from "kysely";
import type { SalesDB } from "./db.js";

/** Said on the screen wherever the figure is shown. */
export const OWED_MEANS = "Owed counts invoices not yet paid. Quotes and work not yet made are not counted; work made and not yet invoiced is shown apart.";

/** Made means it has left the shop's hands: fulfilled, shipped or closed. */
const isMade = (status: string) => status === "fulfilled" || status === "shipped" || status === "closed";

type OwedClass = "owed" | "made-not-invoiced" | "on-order" | "none";

/** An order's money counts as owed once invoiced, as made-not-invoiced once made, as on-order once confirmed, and as nothing while a quote. */
export function owedClass(status: string, invoiced: boolean, owedAmount: number): OwedClass {
  if (owedAmount <= 0 || status === "cancelled" || status === "draft") return "none";
  if (invoiced) return "owed";
  return isMade(status) ? "made-not-invoiced" : "on-order";
}

export async function invoicedOrderIds(db: Kysely<SalesDB>, orderIds: readonly string[]): Promise<Set<string>> {
  if (!orderIds.length) return new Set();
  if (orderIds.length > 1000) {
    const out = new Set<string>();
    for (let offset = 0; offset < orderIds.length; offset += 1000) {
      for (const id of await invoicedOrderIds(db, orderIds.slice(offset, offset + 1000))) out.add(id);
    }
    return out;
  }
  const rows = await db.selectFrom("sales_order_documents").select("order_id").distinct().where("kind", "=", "invoice").where("order_id", "in", [...orderIds]).execute();
  return new Set(rows.map((r) => r.order_id));
}

/** The first line's words, and how many more there are: what a person knows the job by. */
export function whatWasSold(lines: ReadonlyArray<{ description: string | null }>): string | null {
  const named = lines.map((l) => (l.description ?? "").trim()).filter(Boolean);
  if (!named.length) return null;
  const first = named[0]!.length > 60 ? `${named[0]!.slice(0, 57)}...` : named[0]!;
  return named.length > 1 ? `${first} and ${named.length - 1} more` : first;
}
