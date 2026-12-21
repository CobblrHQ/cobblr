// Put the planned prints in order (digifab:order-planned-prints): the handler its manifest entry names. Wired in ./index.ts.
// It writes the owner's order (digifab_planned_order); nothing is sent to a machine.
import { platform, readListArg } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { orderPlannedPrints } from "../planned-prints.js";

export function registerOrderPlannedPrintsAction(): void {
  platform().actions.registerHandler("digifab.order-planned-prints", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const r = await orderPlannedPrints(db, ctx.orgId, { userId: ctx.userId ?? undefined }, readListArg(ctx.args, "tasks"));
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, summary: `Planned prints now go in the order you named (${r.order.length}).`, data: { order: r.order, before: r.before } };
  });
  // UNDO: puts back the order this run replaced (digifab:restore-planned-order); the order is one list per workspace, so it is the owner's last word either way
  platform().actions.registerUndo("digifab.order-planned-prints", (result) => {
    const d = result as { ok?: unknown; data?: { before?: string[] } } | null;
    return d?.ok === true && d.data?.before ? { action_id: "digifab:restore-planned-order", args: { tasks: d.data.before } } : null;
  });
}
