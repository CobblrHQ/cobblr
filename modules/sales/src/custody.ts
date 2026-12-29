import type { Transaction } from "kysely";
import { registerStockTargetCustomer } from "@cobblr/platform-contract/stock-custody";
import type { SalesDB } from "./db.js";

export function registerSalesStockCustomer(): void {
  registerStockTargetCustomer("sales:order", async (transaction, id) => {
    const trx = transaction as Transaction<SalesDB>;
    const order = await trx.selectFrom("sales_orders").select("customer_id").where("id", "=", id).forUpdate().executeTakeFirst();
    return order?.customer_id ? { kind: "sales:customer", id: order.customer_id } : null;
  });
}
