import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { SalesDB } from "../db.js";
import { chooseReturnInvoiceLine } from "../return-invoice.js";

export function registerChooseReturnInvoiceAction(): void {
  platform().actions.registerHandler("sales.choose-return-invoice", async (ctx) => {
    const order = requireActionEntity(ctx);
    const args = (ctx.args ?? {}) as Record<string, unknown>;
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<SalesDB>;
    await chooseReturnInvoiceLine(db, ctx.orgId, ctx.userId, order.id, String(args.return_id ?? ""), Number(args.invoice_line_index));
    return { ok: true };
  });
}
