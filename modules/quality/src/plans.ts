// Inspection plans: what is checked, how often, and what passes.

import { ActionRefusal } from "@cobblr/platform-contract";
import { byName } from "@cobblr/platform-contract/name-order";
import type { Kysely } from "kysely";
import { z } from "zod";
import type { Plan, QualityDB } from "./db.js";
import { planFits } from "./inspections.js";
import { Characteristics, Sampling } from "./schema.js";
import { readSubject, type Subject } from "./subject.js";

type Db = Kysely<QualityDB>;

const fields = {
  name: z.string().trim().min(1, "Give the plan a name.").max(200),
  description: z.string().trim().max(5_000).nullable().optional(),
  subject_kind: z.string().trim().max(120).nullable().optional(),
  subject_id: z.string().trim().max(200).nullable().optional(),
  step: z.string().trim().max(200).nullable().optional(),
  active: z.boolean().optional(),
  metadata: z.record(z.unknown()).optional(),
};
export const PlanCreate = z.object({ ...fields, sampling: Sampling.default({ rule: "first" }), characteristics: Characteristics });
export const PlanUpdate = z.object({ ...fields, name: fields.name.optional(), sampling: Sampling.optional(), characteristics: Characteristics.optional() });

/** What a plan is for, by its base kind and with its name as it reads now. */
export async function planSubject(orgId: string, kind: string | null | undefined, id: string | null | undefined): Promise<{ subject_kind: string | null; subject_id: string | null; subject_title: string | null }> {
  if (!kind || !id) return { subject_kind: null, subject_id: null, subject_title: null };
  const s = await readSubject(orgId, kind, id);
  return { subject_kind: s.kind, subject_id: s.id, subject_title: s.title };
}

/** The plans that may judge a subject, the ones written for it first. */
export async function plansFor(db: Db, s: Pick<Subject, "kind" | "id">): Promise<Plan[]> {
  const rows = await db
    .selectFrom("quality_plans")
    .selectAll()
    .where("active", "=", true)
    .where((eb) => eb.or([eb("subject_id", "is", null), eb("subject_id", "=", s.id)]))
    .orderBy(byName("name"))
    .execute();
  return rows.filter((p) => planFits(p, s)).sort((a, b) => Number(!!b.subject_id) - Number(!!a.subject_id));
}

/** The plan somebody named, by id or name; the only one that fits when nobody did. */
export async function findPlan(db: Db, s: Subject, said: string): Promise<Plan> {
  const fit = await plansFor(db, s);
  const names = fit.map((p) => p.name).join(", ");
  if (!said) {
    const own = fit.filter((p) => p.subject_id);
    const one = own.length === 1 ? own[0] : fit.length === 1 ? fit[0] : undefined;
    if (one) return one;
    throw new ActionRefusal(fit.length ? `Say which inspection plan: ${names}.` : `No inspection plan covers ${s.title}. Write one in Quality first.`);
  }
  const hits = fit.filter((p) => p.id === said || p.name.toLowerCase() === said.toLowerCase());
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) throw new ActionRefusal(`Two plans are called ${said}. Rename one, or choose by id.`);
  throw new ActionRefusal(fit.length ? `No plan called ${said} covers ${s.title}. It has ${names}.` : `No inspection plan covers ${s.title}.`);
}
