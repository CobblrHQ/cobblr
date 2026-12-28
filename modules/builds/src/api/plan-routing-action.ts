// Plan a routing for a record (builds:plan-routing): the handler its manifest entry names. Wired in ./index.ts.
import { platform, readJsonArg } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "../db.js";
import { planRouting } from "../routing.js";

export function registerPlanRoutingAction(): void {
  platform().actions.registerHandler("builds.plan-routing", async (ctx) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    return planRouting(db, ctx.orgId, ctx.userId, { ...a, qty: Number(a.qty), steps: readJsonArg(a, "steps") ?? [], materials: readJsonArg(a, "materials") ?? [] });
  });
}
