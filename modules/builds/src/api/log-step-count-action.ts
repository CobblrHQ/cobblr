import { dispositionFor } from "@cobblr/platform-contract/quality-disposition";
import { ActionRefusal } from "@cobblr/platform-contract";
import { findOperation, openJobOf, reportOperation } from "../jobs.js";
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
      // A saved decision names the operation by its id, which is one job's. A person names the job, and the step on it.
      const said = str(ctx.args?.step), named = str(ctx.args?.job) || null;
      const byId = /^[0-9a-f-]{36}$/i.test(said)
        ? await db.selectFrom("builds_operations as o").innerJoin("builds_planned as p", "p.id", "o.planned_id").select(["o.id", "o.name", "p.id as job", "p.job_no"]).where("o.id", "=", said).where("o.build_id", "=", build.id).where("p.released_at", "is not", null).executeTakeFirst()
        : undefined;
      if (byId && named && named !== byId.job && named.toLowerCase() !== byId.job_no?.toLowerCase()) throw new ActionRefusal(`${byId.name} is a step of ${byId.job_no}, not of ${named}.`);
      const job = byId ? { id: byId.job, job_no: byId.job_no ?? "" } : await openJobOf(db, build.id, named);
      const op = byId ?? findOperation(await db.selectFrom("builds_operations").select(["id", "name", "seq"]).where("planned_id", "=", job.id).orderBy("seq").execute(), said);
      if (ctx.args?.resolve_disposition === true) return { ok: true, step: op.id, job: job.id, job_no: job.job_no };
      if (!d) throw new ActionRefusal("This count needs its saved quality decision.");
      await reportOperation(db, ctx.orgId, { userId: ctx.userId }, job.id, op.id, { scrap: quantity, reason: str(ctx.args?.reason), request_key: `${d.source.kind}:${d.source.id}` });
      return { ok: true, data: { step: op.id }, summary: `Scrapped ${quantity} at ${op.name} on ${job.job_no}.` };
    }
    const step = await findStep(db, build.id, ctx.args?.step);
    if ("error" in step) return { ok: false, error: step.error };
    await logStepCount(db, ctx.orgId, build.id, step, { kind: kind as "good" | "scrap" | "rework", quantity, reason: str(ctx.args?.reason) || null }, ctx.userId);
    return { ok: true, summary: `Counted ${quantity} ${kind} at ${step.name}.`, data: { step: step.id } };
  });
}
