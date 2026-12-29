// The actions behind "Stop this job" (builds:stop-job, builds:lift-stop): the same service the routes call.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "../db.js";
import { lift, stop, type Outcome } from "./stops.js";

function answer(out: Outcome) {
  return out.ok ? { ok: true as const, summary: out.summary, data: { stop: out.stop } } : { ok: false as const, error: out.message, code: out.code };
}

export function registerStopActions(): void {
  const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>;
  const admin = async (orgId: string, userId: string | null) => (userId ? platform().auth.userHasRole({ orgId, userId, minRole: "admin" }) : false);
  platform().actions.registerHandler("builds.stop-job", async (ctx) => {
    const build = requireActionEntity(ctx);
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    return answer(await stop(await dbOf(ctx.orgId), { orgId: ctx.orgId, userId: ctx.userId ?? null, admin: await admin(ctx.orgId, ctx.userId ?? null) }, build.id, { why: a.why, until: a.until, who_may_lift: a.who_may_lift }));
  });
  platform().actions.registerHandler("builds.lift-stop", async (ctx) => {
    const build = requireActionEntity(ctx);
    return answer(await lift(await dbOf(ctx.orgId), { orgId: ctx.orgId, userId: ctx.userId ?? null, admin: await admin(ctx.orgId, ctx.userId ?? null) }, build.id, ctx.args?.note, ctx.args?.stop_id));
  });
  // UNDO: lifts the stop this run made, by its id; a stop somebody made since is left alone
  platform().actions.registerUndo("builds.stop-job", (result) => {
    const r = result as { ok?: boolean; data?: { stop?: { id: string } } } | null;
    return r?.ok && r.data?.stop ? { action_id: "builds:lift-stop", args: { stop_id: r.data.stop.id, note: "Undone" } } : null;
  });
}
