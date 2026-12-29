// What the stock on the shelf cost, for the books to compare with.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { registerBooksFigure } from "@cobblr/platform-contract/books-figures";
import { fieldCurrency } from "@cobblr/platform-contract/money";
import type { InventoryDB } from "./db.js";

export function registerStockFigure(): void {
  registerBooksFigure({
    key: "stock", label: "Stock on hand, at cost", module: "inventory", account: "inventory_asset",
    read: async (orgId) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      const rows = await db.selectFrom("inventory_parts").select(["id", "name", "cost", "qty", "metadata"]).where("archived", "=", false).where("cost", "is not", null).execute();
      return rows.filter((r) => Number(r.qty) > 0 && Number(r.cost) > 0).map((r) => ({ id: r.id, name: r.name, amount: Number(r.cost) * Number(r.qty), currency: fieldCurrency(r.metadata, "cost", "") || null }));
    },
  });
}
