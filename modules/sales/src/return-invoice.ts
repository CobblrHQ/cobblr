import { ActionRefusal } from "@cobblr/platform-contract/action-refusal";
import { platform, type ActivityLogParams } from "@cobblr/platform-contract";
import type { Kysely, Transaction } from "kysely";
import type { SalesDB } from "./db.js";
import { returnInvoiceChoices, tellOrderMoney } from "./order-money.js";

export async function chooseReturnInvoiceLine(db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string, returnId: string, index: number): Promise<void> {
  await platform().activity.transaction(orgId, db, async (trx: Transaction<SalesDB>, log: (p: ActivityLogParams) => Promise<void>) => {
    const row = await trx.selectFrom("sales_returns").selectAll().where("id", "=", returnId).where("order_id", "=", orderId).forUpdate().executeTakeFirst();
    if (!row) throw new ActionRefusal("That return is no longer on this order.");
    if (row.invoice_line_index === index) return;
    if (row.invoice_line_index != null) throw new ActionRefusal("The original invoice line is already chosen. Undo the return to correct it.");
    const choice = (await returnInvoiceChoices(trx, orderId)).find((c) => c.return_id === returnId);
    if (!Number.isInteger(index) || !choice?.candidates.some((c) => c.index === index && c.price != null)) throw new ActionRefusal("Choose one of this return's original priced invoice lines.");
    await trx.updateTable("sales_returns").set({ invoice_line_index: index }).where("id", "=", returnId).execute();
    await log({ orgId, userId, action: "return_invoice_line_chosen", ref: { module: "sales", entityType: "order", entityId: orderId }, diff: { return_id: returnId, invoice_line_index: index } });
  });
  await tellOrderMoney(db, orgId, orderId);
}
