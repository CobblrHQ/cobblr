// Record an inspection (quality:record-inspection): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { InspectionInput, recordInspection } from "../inspections.js";
import { findPlan } from "../plans.js";
import { holdNumber, inspectionNumber, ncrNumber } from "../rules.js";
import { count, text } from "../subject.js";
import { qualityDb, subjectOf } from "./subject-of.js";

/** The readings, however they came: a list, or the JSON of one from a form field. */
function readings(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

export function registerRecordInspectionAction(): void {
  platform().actions.registerHandler("quality.record-inspection", async (ctx) => {
    const s = await subjectOf(ctx.orgId, requireActionEntity(ctx));
    const a = ctx.args ?? {};
    const db = await qualityDb(ctx.orgId);
    const plan = await findPlan(db, s, text(a.plan) ?? "");
    const parsed = InspectionInput.safeParse({
      plan_id: plan.id,
      results: readings(a.results),
      step: text(a.step, 200),
      lot: text(a.lot, 120),
      lot_size: count(a.lot_size, "The lot size"),
      sample_size: count(a.sample_size, "The number of pieces checked"),
      notes: text(a.notes, 5_000),
    });
    if (!parsed.success) {
      const checks = plan.characteristics.map((c) => `${c.key} (${c.name}${c.type === "measure" && c.points > 1 ? `, ${c.points} readings` : ""})`).join(", ");
      return { ok: false, error: `${invalidBodyMessage(parsed.error.issues)} ${plan.name} checks ${checks}.` };
    }
    const out = await recordInspection(db, ctx.orgId, ctx.userId, s, parsed.data);
    const name = inspectionNumber(out.inspection.number);
    const summary =
      out.inspection.result === "pass"
        ? `${name}: ${s.title} passed ${plan.name}.${out.released.length ? ` Released ${out.released.map((h) => holdNumber(h.number)).join(", ")}.` : ""}`
        : `${name}: ${s.title} failed ${plan.name}. ${out.hold ? `It is on hold (${holdNumber(out.hold.number)}) and ${ncrNumber(out.ncr!.number)} is open.` : `It stays on hold, and ${ncrNumber(out.ncr!.number)} needs a new decision.`}`;
    return { ok: true, summary, data: { inspection: out.inspection.id, result: out.inspection.result, ncr: out.ncr?.id ?? null, hold: out.hold?.id ?? null } };
  });
}
