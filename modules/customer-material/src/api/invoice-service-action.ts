import { InvoiceInput, invoiceService } from "../invoices.js";
import { onAction, readArgs, receiptOf } from "./action.js";

export function registerInvoiceServiceAction(): void {
  onAction("invoice-service", async (ctx, db, args) => ({ ...(await invoiceService(db, ctx.orgId, ctx.userId, receiptOf(ctx, args), readArgs(InvoiceInput, args))), summary: "Invoiced the work." }));
}
