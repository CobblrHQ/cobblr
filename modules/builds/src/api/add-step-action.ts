// Add a step (builds:add-step): the handler its manifest entry names. Wired in ./index.ts.
// The same append as Add step on the build's routing (POST /builds/:id/operations).
import { dispositionFor } from "@cobblr/platform-contract/quality-disposition";
import { openJobOf, reworkOnJob } from "../jobs.js";
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "../db.js";
import { isLocked } from "../revisions.js";
import { onBuild } from "./build-steps.js";
import { addStep } from "./build-steps.js";

const num = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : Number(v));
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function registerAddStepAction(): void {
  platform().actions.registerHandler("builds.add-step", async (ctx) => {
    const build = requireActionEntity(ctx);
    const name = str(ctx.args?.name).slice(0, 200);
    if (!name) return { ok: false, error: "Say what the step is called." };
    const est = num(ctx.args?.est_minutes);
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    const decision = dispositionFor(ctx.orgId, build.id);
    const named = str(ctx.args?.job) || null;
    const resolving = ctx.args?.resolve_disposition === true;
    if (named && !decision && !resolving) return { ok: false, error: "A step for one job only comes from a quality report. Decide the report as rework, or leave the job out to add the step to this build's routing." };
    if (decision || resolving) {
      // Rework is for the pieces being made. It goes on the one job they are on; only a build nobody runs
      // as jobs, whose recipe may still change, keeps it in its own steps.
      const description = str(ctx.args?.description) || null;
      const locked = await isLocked(db, build.id);
      const onFloor = await db.selectFrom("builds_planned").select("id").where("build_id", "=", build.id).where("released_at", "is not", null).executeTakeFirst();
      const job = locked || onFloor || named ? await openJobOf(db, build.id, named) : null;
      if (resolving) return { ok: true, job: job?.id ?? null, job_no: job?.job_no ?? null };
      if (job) {
        await reworkOnJob(db, ctx.orgId, { userId: ctx.userId ?? null }, job, { name, description, source_operation_id: decision!.source.id });
        return { ok: true, summary: `${name} is a step of ${job.job_no} only; the recipe is unchanged.`, data: { job: job.id, jobs_only: true } };
      }
      // Asked again after a crash: the description names the report, so the step is the one already there.
      const there = await db.selectFrom("builds_operations").select("id").where("build_id", "=", build.id).where("planned_id", "is", null).where("name", "=", name).where("description", "=", description ?? "").executeTakeFirst();
      if (there) return { ok: true, summary: `The step ${name} is on this build already.`, data: { step: there.id } };
    }
    const row = await addStep(db, ctx.orgId, build.id, { name, description: str(ctx.args?.description) || null, est_minutes: est ?? null, setup_minutes: num(ctx.args?.setup_minutes) ?? null, work_centre: str(ctx.args?.work_centre) || null, required_skill: str(ctx.args?.required_skill) || null });
    return { ok: true, summary: `Added the step ${row.name}${est != null ? ` (${est} minutes)` : ""} at the end of this build's routing.`, data: { step: row.id } };
  });
  platform().actions.registerUndo("builds.add-step", (result, uctx) => {
    const d = (result as { ok?: unknown; data?: { step?: string } } | null);
    if (d?.ok !== true || !d.data?.step) return null;
    return { action_id: "builds:remove-step", args: { step: d.data.step }, ...onBuild(uctx) };
  });
}
