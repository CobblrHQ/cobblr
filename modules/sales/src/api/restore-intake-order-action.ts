// Hold a set-aside order again (sales:restore-intake-order): the handler its manifest entry names. Wired in ./index.ts.
import { platform } from "@cobblr/platform-contract";
import { z } from "zod";
import { optionalText } from "@cobblr/platform-contract/optional-fields";
import type { Kysely } from "kysely";
import type { SalesDB } from "../db.js";
import { restoreIntakeOrder } from "../intake.js";

const RestoreIntakeOrder = z.object({ instance: optionalText(200).transform(value => value?.trim() || "sales"), token: z.string().uuid() });

export function registerRestoreIntakeOrderAction(): void {
  platform().actions.registerHandler("sales.restore-intake-order", async (ctx) => {
    const parsed = RestoreIntakeOrder.safeParse(ctx.args);
    if (!parsed.success || !ctx.userId) return { ok: false, error: "Use the Undo issued when the order was set aside." };
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<SalesDB>;
    return restoreIntakeOrder(db, ctx.orgId, parsed.data.instance, ctx.userId, parsed.data.token);
  });
}
