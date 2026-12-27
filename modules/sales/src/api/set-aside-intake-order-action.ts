// Set aside a waiting order (sales:set-aside-intake-order): the handler its manifest entry names. Wired in ./index.ts.
import { platform } from "@cobblr/platform-contract";
import { z } from "zod";
import { optionalText } from "@cobblr/platform-contract/optional-fields";
import type { Kysely } from "kysely";
import type { SalesDB } from "../db.js";
import { readIntake, setAsideIntakeOrder } from "../intake.js";

export const SetAsideIntakeOrder = z.object({ instance: optionalText(200).transform(value => value?.trim() || "sales"), key: z.string().min(1).max(5000) });

export function registerSetAsideIntakeOrderAction(): void {
  platform().actions.registerPlanner("sales.set-aside-intake-order", async ctx => {
    const parsed = SetAsideIntakeOrder.safeParse(ctx.args);
    if (!parsed.success) return { error: "Choose a waiting order in intake settings first." };
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<SalesDB>;
    const row = (await readIntake(db, parsed.data.instance))?.waiting?.find(waiting => waiting.key === parsed.data.key);
    if (!row) return { error: "That order is no longer waiting. Check intake again." };
    return { title: `Set aside ${row.source}: ${row.ref}`, lines: [row.error, "Skip this source order until you undo setting it aside."] };
  });
  platform().actions.registerHandler("sales.set-aside-intake-order", async (ctx) => {
    const parsed = SetAsideIntakeOrder.safeParse(ctx.args);
    if (!parsed.success || !ctx.userId) return { ok: false, error: "Choose a waiting order in intake settings first." };
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<SalesDB>;
    return setAsideIntakeOrder(db, ctx.orgId, parsed.data.instance, ctx.userId, parsed.data.key);
  });
  // UNDO: restores only the saved set-aside token; a changed source or a newer held row refuses it.
  platform().actions.registerUndo("sales.set-aside-intake-order", value => {
    const result = value as { ok?: boolean; instance?: string; token?: string };
    return result.ok && result.token ? { action_id: "sales:restore-intake-order", args: { instance: result.instance, token: result.token } } : null;
  });
}
