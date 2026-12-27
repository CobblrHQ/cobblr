import { readIncomingMaterials } from "../incoming-materials.js";
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { PurchasesDB } from "../db.js";

export function registerIncomingMaterialsAction(): void {
  platform().actions.registerHandler("purchases.incoming-materials", async (ctx) => {
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<PurchasesDB>;
    return readIncomingMaterials(db);
  });
}
