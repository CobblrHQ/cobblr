// Put the earlier print order back (digifab:restore-planned-order): the Undo of digifab:order-planned-prints. Wired in ./index.ts.
import { platform, readListArg } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { setPlannedOrder } from "../planned-prints.js";

export function registerRestorePlannedOrderAction(): void {
  platform().actions.registerHandler("digifab.restore-planned-order", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    await setPlannedOrder(db, readListArg(ctx.args, "tasks"));
    return { ok: true, summary: "The order of the planned prints is back as it was." };
  });
}
