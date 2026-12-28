// What was logged against a record's routing (builds:routing-actuals): the handler its manifest entry names. Wired in ./index.ts.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "../db.js";
import { WHO_MAY_RELEASE } from "../jobs.js";
import { stopsOn } from "../on-hold.js";
import { routingActuals } from "../routing.js";

export function registerRoutingActualsAction(): void {
  platform().actions.registerHandler("builds.routing-actuals", async (ctx) => {
    const a = (ctx.args ?? {}) as { source_kind?: string; source_id?: string };
    if (!a.source_kind || !a.source_id) return { ok: false, error: "Name the record the routing was made for." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    const routing = await routingActuals(db, a.source_kind, a.source_id);
    if (!routing || routing.planned_status !== "planned") return { ok: true, routing };
    const [stopped] = await stopsOn(ctx.orgId, db, [{ build_id: routing.build_id, planned_id: routing.planned_id }]);
    return { ok: true, routing: { ...routing, stopped: stopped ?? null, ...(routing.released ? {} : { who_may_release: WHO_MAY_RELEASE }) } };
  });
}
