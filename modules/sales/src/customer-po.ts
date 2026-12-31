// The customer's PO on an order and on its issued invoice. The invoice keeps the
// one it was issued with; an order corrected later is said beside it.

import { customerPoOf } from "@cobblr/platform-contract/order-po";
import type { SalesDocument } from "./invoice.js";

/** The customer's PO on an order. One brought over from another system before it was kept apart says it in its notes. */
export function orderPo(order: { metadata: unknown; notes: string | null; source_name?: string | null }): string | null {
  const known = customerPoOf(order.metadata);
  if (known || (order.metadata as { customer_po?: unknown } | null)?.customer_po === "" || !order.source_name?.startsWith("cutover:")) return known;
  return /^Customer PO (.+)$/m.exec(order.notes ?? "")?.[1]?.trim() || null;
}

/** An issued invoice whose PO is not the order's any more, both said. One issued before the PO was kept on it says nothing. */
export function poDiffers(snapshot: SalesDocument, order: Parameters<typeof orderPo>[0]): { invoice: string | null; order: string | null } | null {
  if (snapshot.kind !== "invoice" || snapshot.customer_po === undefined) return null;
  const now = orderPo(order);
  return now === snapshot.customer_po ? null : { invoice: snapshot.customer_po, order: now };
}
