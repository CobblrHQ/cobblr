import { onTheFloor } from "../receipts.js";
import { onAction } from "./action.js";

export function registerWhatsHereAction(): void {
  onAction("whats-here", async (ctx, db, args) => {
    const customer = typeof args.customer === "string" && args.customer.trim() ? args.customer.trim() : undefined;
    const customers = await onTheFloor(db, ctx.orgId, customer);
    return { customers, summary: whatsHereSummary(customers.length, customer) };
  });
}

/** Found nothing is an answer too: said, never an empty list alone. */
export function whatsHereSummary(found: number, customer?: string): string {
  if (customer) return found ? `Read what is here from ${customer}.` : `Nothing from ${customer} is here.`;
  if (!found) return "No customer's parts are here.";
  return found === 1 ? "Read what is here from one customer." : `Read what is here from ${found} customers.`;
}
