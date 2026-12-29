import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// Recording an inspection: judged against its plan, and what the verdict does.
//
// A fail opens a report and puts what failed on hold in the same transaction as
// the result, so there is no moment when a failed check exists and the parts can
// still be used. A pass on work sent back for rework lets its hold go.

import { ActionRefusal, platform } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import type { Hold, Inspection, Ncr, Plan, QualityDB } from "./db.js";
import { ALL_ACTS, announceReleased, holdPlaced, placeHoldIn, releaseHoldIn } from "./holds.js";
import { ncrOpened, openNcrIn } from "./ncrs.js";
import { failureSentence, inspectionNumber, judge, sampleSize } from "./rules.js";
import { Reading } from "./schema.js";
import { isStock, type Subject } from "./subject.js";

type Db = Kysely<QualityDB>;

export const InspectionInput = z.object({
  plan_id: z.string().uuid(),
  results: z.array(Reading).min(1, "Record at least one check.").max(20_000),
  step: z.string().trim().max(200).nullable().optional(),
  lot: z.string().trim().max(120).nullable().optional(),
  lot_size: z.number().int().positive().max(100_000_000).nullable().optional(),
  /** More pieces than the plan asks for; never fewer. */
  sample_size: z.number().int().positive().max(100_000).nullable().optional(),
  notes: z.string().trim().max(5_000).nullable().optional(),
});
export type InspectionInput = z.infer<typeof InspectionInput>;

export interface Recorded {
  inspection: Inspection;
  ncr: Ncr | null;
  hold: Hold | null;
  released: Hold[];
}

/** Whether this plan may judge this subject. */
export const planFits = (p: Pick<Plan, "subject_kind" | "subject_id">, s: Pick<Subject, "kind" | "id">): boolean =>
  (!p.subject_kind || p.subject_kind === s.kind) && (!p.subject_id || p.subject_id === s.id);

export async function recordInspection(db: Db, orgId: string, userId: string | null, s: Subject, input: InspectionInput): Promise<Recorded> {
  const plan = await db.selectFrom("quality_plans").selectAll().where("id", "=", input.plan_id).executeTakeFirst();
  if (!plan) throw new ActionRefusal("That inspection plan is not here any more.");
  if (!plan.active) throw new ActionRefusal(`${plan.name} is turned off. Turn it on, or choose another plan.`);
  if (!planFits(plan, s)) throw new ActionRefusal(`${plan.name} is for ${plan.subject_title ?? "something else"}, not ${s.title}.`);

  const needed = sampleSize(plan.sampling, input.lot_size ?? null);
  if ((plan.sampling.rule === "all" || plan.sampling.rule === "every" || plan.sampling.rule === "table") && !input.lot_size) throw new ActionRefusal(`${plan.name} checks pieces by the size of the lot. Say how many pieces there are.`);
  if (input.sample_size && input.sample_size < needed) throw new ActionRefusal(`${plan.name} checks ${needed} of ${input.lot_size ?? "these"} pieces, not ${input.sample_size}.`);
  const sample = Math.max(needed, input.sample_size ?? 0);

  // Judged before the gauges are asked about: a gauge out of calibration is only
  // worth saying about readings that make sense.
  const verdict = judge(plan.characteristics, input.results, sample, plan.sampling.accept ?? 0);
  if (!verdict.ok) throw new ActionRefusal(verdict.error);
  const gauges = [...new Map(input.results.flatMap((r) => (r.gauge ? [[`${r.gauge.kind}:${r.gauge.id}`, r.gauge] as const] : []))).values()];
  if (gauges.length) {
    for (const g of gauges) if (!(await platform().entities.lookup(orgId, g.kind, g.id).catch(() => null))) throw new ActionRefusal("One of the gauges is not here any more. Choose it again.");
    const [stop] = await platform().blocks.on(orgId, { act: "measure", refs: gauges, db });
    if (stop) throw new ActionRefusal(`${gauges.find((g) => g.id === stop.on.id)?.title ?? "That gauge"} can't be used to inspect. ${stop.sentence}`);
  }

  const out = await platform().activity.transaction(orgId, db, async (t, log): Promise<Recorded> => {
    const trx = t as Db;
    // Work sent back for rework by a report on the same thing, checked again by
    // the plan that failed it (or by any plan, for a report nobody inspected).
    const rework = await trx
      .selectFrom("quality_ncrs as n")
      .selectAll("n")
      .where("n.subject_kind", "=", s.kind)
      .where("n.subject_id", "=", s.id)
      .where("n.status", "=", "dispositioned")
      .where("n.disposition", "=", "rework")
      .where("n.disposition_done", "=", true)
      .where(sql<boolean>`n.lot is not distinct from ${input.lot ?? null}`)
      .where(sql<boolean>`exists (select 1 from quality_holds h where h.ncr_id = n.id and h.status = 'held')`)
      .where(sql<boolean>`not exists (select 1 from quality_inspections f where f.ncr_id in (n.id, n.split_from) and f.plan_id is distinct from ${plan.id})`)
      .orderBy("n.number")
      .forUpdate()
      .execute();
    const failedBefore = await trx.selectFrom("quality_inspections").select("id").where("subject_kind", "=", s.kind).where("subject_id", "=", s.id).where("plan_id", "=", plan.id).where("ncr_id", "in", rework.length ? rework.map((n) => n.id) : [plan.id]).limit(1).executeTakeFirst();

    let ncr: Ncr | null = rework[0] ?? null;
    const why = verdict.result === "fail" ? failureSentence(plan.characteristics, verdict.readings) : "";
    if (verdict.result === "fail" && !ncr) {
      ncr = await openNcrIn(trx, log, orgId, userId, s, { title: `${plan.name} failed on ${s.title}`, description: why, source: "inspection", step: input.step ?? plan.step, lot: input.lot ?? null, qty: input.lot_size ?? null });
    }
    const inspection = await trx
      .insertInto("quality_inspections")
      .values({
        plan_id: plan.id,
        plan_name: plan.name,
        subject_kind: s.kind,
        subject_id: s.id,
        subject_title: s.title,
        step: input.step ?? plan.step,
        lot: input.lot ?? null,
        lot_size: input.lot_size ?? null,
        sample_size: sample,
        characteristics: JSON.stringify(plan.characteristics),
        results: JSON.stringify(verdict.readings),
        failed_pieces: verdict.failedPieces,
        result: verdict.result,
        ncr_id: ncr?.id ?? null,
        reinspection: !!failedBefore || rework.length > 0,
        inspected_by: userId,
        notes: input.notes ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const name = inspectionNumber(inspection.number);
    await log({ orgId, userId, action: "inspection_created", ref: { module: "quality", entityType: "inspection", entityId: inspection.id }, diff: { name, plan: plan.name, subject: s.title, result: verdict.result, ...(why ? { why } : {}) } });

    const released: Hold[] = [];
    let hold: Hold | null = null;
    if (verdict.result === "pass") {
      for (const n of rework) {
        for (const h of await trx.selectFrom("quality_holds").select("id").where("ncr_id", "=", n.id).where("status", "=", "held").execute()) {
          const r = await releaseHoldIn(trx, log, orgId, userId, h.id, `Passed again: ${name}`);
          if (r) released.push(r);
        }
      }
    } else if (rework.length) {
      // Failed again: every report waiting on this rework is undecided once more.
      const ids = rework.map((n) => n.id);
      await trx.updateTable("quality_ncrs").set({ status: "open", disposition: null, disposition_note: null, disposition_done: false, disposed_by: null, disposed_at: null, updated_at: new Date() }).where("id", "in", ids).execute();
      await trx.updateTable("quality_holds").set({ acts: ALL_ACTS, updated_at: new Date() }).where("ncr_id", "in", ids).where("status", "=", "held").execute();
      for (const n of rework) await log({ orgId, userId, action: "ncr_reopened", ref: { module: "quality", entityType: "ncr", entityId: n.id }, diff: { inspection: name, why } });
      ncr = await trx.selectFrom("quality_ncrs").selectAll().where("id", "=", ncr!.id).executeTakeFirstOrThrow();
    } else {
      hold = await placeHoldIn(trx, log, orgId, userId, s, { reason: why, lot: isStock(s) ? (input.lot ?? null) : null, inspection_id: inspection.id, ncr_id: ncr!.id });
    }
    await keepEvent(trx, `quality:inspection:${inspection.id}`, inspection.result === "pass" ? "quality.inspection.passed" : "quality.inspection.failed", { orgId, inspectionId: inspection.id, number: inspectionNumber(inspection.number), planName: inspection.plan_name, subjectKind: inspection.subject_kind, subjectId: inspection.subject_id, subjectTitle: inspection.subject_title });
    return { inspection, ncr, hold, released };
  });

  await deliverKeptEvents(orgId, db, [`quality:inspection:${out.inspection.id}`]);
  if (out.hold) {
    await ncrOpened(orgId, out.ncr!, db);
    await holdPlaced(orgId, out.hold, db);
  }
  await announceReleased(orgId, out.released, db);
  return out;
}
