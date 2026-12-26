import { platform } from "@cobblr/platform-contract";
import { curatesViews, roleOf } from "../visibility.js";
import { audienceOf, readAudience, setAudience } from "../report-settings.js";
import { theirView } from "./report-action-view.js";

export function registerShareViewAction(): void {
  platform().actions.registerPlanner("core-views.share-view", async (ctx) => {
    const found = await theirView(ctx);
    if ("error" in found) return found;
    const audience = readAudience(ctx.args?.with);
    if (typeof audience === "object" && !Array.isArray(audience)) return audience;
    const who = Array.isArray(audience) ? `${audience.join(", ")}, owners and admins` : audience === "only-me" ? "only you" : "everyone in the workspace";
    return { title: `Choose who can open ${found.view.name}`, lines: [`Who can open it: ${who}.`, "This sends no report. Each person still reads only the records and columns they may read."] };
  });
  platform().actions.registerHandler("core-views.share-view", async (ctx) => {
    const found = await theirView(ctx);
    if ("error" in found) return { ok: false, error: found.error };
    if (!curatesViews(await roleOf(ctx.orgId, found.userId))) return { ok: false, error: "Only an owner or admin chooses who a view is for." };
    const audience = readAudience(ctx.args?.with);
    if (typeof audience === "object" && !Array.isArray(audience)) return { ok: false, error: audience.error };
    const before = audienceOf(found.view);
    const after = await setAudience(found.db, ctx.orgId, found.view.id, found.userId, audience, typeof ctx.args?.expected === "string" ? ctx.args.expected : found.view.updated_at.toISOString());
    const said = audience === "everyone" ? "everyone in the workspace" : audience === "only-me" ? "only you" : audience.join(", ");
    return { ok: true, summary: `The ${found.view.name} view is now for ${said}.`, data: { view_id: found.view.id, before, expected: after.updated_at.toISOString() } };
  });
  // UNDO: gives the view back the audience it had
  platform().actions.registerUndo("core-views.share-view", (result) => {
    const r = result as { ok?: unknown; data?: { view_id?: string; before?: unknown; expected?: string } } | null;
    if (r?.ok !== true || !r.data?.view_id) return null;
    return { action_id: "core-views:share-view", args: { view: r.data.view_id, expected: r.data.expected, with: Array.isArray(r.data.before) ? r.data.before.join(", ") : r.data.before } };
  });
}
