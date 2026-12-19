import { fieldDay } from "@cobblr/platform-contract/field-day";

/** How long ago an order arrived before it is history: older than this, its
 *  things were on the shelf and in the count long before anyone filed the paper,
 *  so filing it must not add them again. A quarter: what arrived in the last
 *  three months may well be unshelved, and what is older was counted. */
export const HISTORICAL_AFTER_DAYS = 90;

const DAY = 86_400_000;

/** The first day an order still counts as recent, from a given today. */
export function stockSinceDefault(today: string, days = HISTORICAL_AFTER_DAYS): string {
  return new Date(Date.parse(`${today}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
}

/** Whether filing this order adds its lines' stock. The person's word wins;
 *  without it, an order that arrived before `stockSince` is a record only, and a
 *  recent one, or one with no date to judge by, adds as an arrival always has. */
export function addsStockOnFiling(
  order: { status?: string | null; arrived_at?: string | null; ordered_at?: string | null },
  opts: { addToStock?: boolean | null; stockSince: string },
): boolean {
  if (typeof opts.addToStock === "boolean") return opts.addToStock;
  if (order.status !== "arrived") return true;
  const day = fieldDay(order.arrived_at) ?? fieldDay(order.ordered_at);
  if (!day) return true;
  return day >= opts.stockSince;
}
