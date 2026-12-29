// Put a removed view back (core-views:restore-view): the handler its manifest entry names. Wired in ./index.ts.
// The way back for delete-view: the view and everything hanging off it, as the
// delete kept it (../removed.ts). What the caller hands back only says which.
import { platform, readJsonArg } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { CoreViewsDB } from "../db.js";
import type { ViewRow } from "./view-lookup.js";
import { putViewBack } from "../removed.js";
import { roleOf } from "../visibility.js";

export function registerRestoreViewAction(): void {
  platform().actions.registerHandler("core-views.restore-view", async (ctx) => {
    const v = readJsonArg<Partial<ViewRow>>(ctx.args, "view");
    if (!v?.id || !v.entity_kind || !v.name || !v.view_type) return { ok: false, error: "missing the view to put back" };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<CoreViewsDB>;
    const back = await putViewBack(db, { ...v, id: v.id }, { userId: ctx.userId, role: await roleOf(ctx.orgId, ctx.userId) });
    if (back.outcome === "not-theirs") return { ok: false, error: "That view was not yours to put back." };
    if (back.outcome === "there") return { ok: true, skipped: true, summary: `The ${v.name} view is already there.` };
    const row = back;
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    await platform().events.emit("core-views.view.created", { orgId: ctx.orgId, viewId: row.id, entity_kind: v.entity_kind, view_type: v.view_type });
    const note = back.outcome === "back-closed" ? " It is for owners and admins until someone chooses who it is for." : "";
    return { ok: true, summary: `The ${row.name} view is back.${note}`, data: { id: row.id } };
  });
}
