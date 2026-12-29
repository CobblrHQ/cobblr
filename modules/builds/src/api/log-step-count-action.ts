import { dispositionFor } from "@cobblr/platform-contract/quality-disposition";
import { ActionRefusal } from "@cobblr/platform-contract";
import { reportOperation } from "../jobs.js";
// Count good or scrap at a step (builds:log-step-count): the handler its manifest entry names. Wired in ./index.ts.
// The same entry as Log quantity on a step (POST /builds/:id/operations/:opId/quantities).
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "../db.js";
import { findStep, logStepCount } from "./build-steps.js";

const num = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : Number(v));
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function registerLogStepCountAction(): void {
  platform().actions.registerHandler("builds.log-step-count", async (ctx) => {
    const build = requireActionEntity(ctx);
    const quantity = num(ctx.args?.quantity);
    if (!(quantity != null && quantity > 0)) return { ok: false, error: "Say how many." };
    const kind = str(ctx.args?.kind).toLowerCase();
    if (!["good", "scrap", "rework"].includes(kind)) return { ok: false, error: "The count is good, scrap or rework." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    if (ctx.args?.disposition === true || ctx.args?.resolve_disposition === true) {
      const d = dispositionFor(ctx.orgId, build.id);
      if (ctx.args?.resolve_disposition !== true && (!d || kind !== "scrap" || quantity !== d.qty)) throw new ActionRefusal("This count needs its saved quality decision.");
      const ops = await db.selectFrom("builds_operations as o").innerJoin("builds_planned as p", "p.id", "o.planned_id")
        .select(["o.id", "o.name", "o.planned_id"]).where("o.build_id", "=", build.id).where("p.released_at", "is not", null)
        .where((eb) => eb.or([eb("o.id", "=", /^[0-9a-f-]{36}$/i.test(str(ctx.args?.step)) ? str(ctx.args?.step) : "00000000-0000-0000-0000-000000000000"), eb("o.name", "=", str(ctx.args?.step))])).execute();
      if (ops.length !== 1) throw new ActionRefusal("Name the job operation by its ID so the scrap reaches the affected run.");
      const op = ops[0]!;
      if (ctx.args?.resolve_disposition === true) return { ok: true, step: op.id };
      if (!d) throw new ActionRefusal("This count needs its saved quality decision.");
      await reportOperation(db, ctx.orgId, { userId: ctx.userId }, op.planned_id!, op.id, { scrap: quantity, reason: str(ctx.args?.reason), request_key: `${d.source.kind}:${d.source.id}` });
      return { ok: true, data: { step: op.id }, summary: `Scrapped ${quantity} on the job.` };
    }
    const step = await findStep(db, build.id, ctx.args?.step);
    if ("error" in step) return { ok: false, error: step.error };
    await logStepCount(db, ctx.orgId, build.id, step, { kind: kind as "good" | "scrap" | "rework", quantity, reason: str(ctx.args?.reason) || null }, ctx.userId);
    return { ok: true, summary: `Counted ${quantity} ${kind} at ${step.name}.`, data: { step: step.id } };
  });
}
