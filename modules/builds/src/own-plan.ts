// The steps a record in another module was priced at (an estimate), kept on a run
// that is made to a revision's recipe. They price the work and never change the
// recipe: the job goes through the revision's steps, and where the two differ a
// person sees both before the job is released. PURE.

export interface AskedStep { ref: string; name: string; minutes: number; work_centre: string | null }
/** `builds_planned.asked_plan`. The same words a routing of its own keeps in its build's metadata. */
export interface AskedPlan {
  made_for: { kind: string; id: string };
  job_no?: string;
  customer?: { id?: string | null; name?: string | null };
  customer_po?: string;
  steps: AskedStep[];
}

export interface PlanLine { name: string; minutes: number | null; work_centre: string | null }
export interface OwnPlan {
  /** The revision the job is made to. */
  rev: string;
  /** Other steps, another order, or another place for one. Times are shown and never count as a difference. */
  differs: boolean;
  planned: PlanLine[];
  recipe: PlanLine[];
}

export interface RecipeStep { name: string; est_minutes: unknown; setup_minutes: unknown; work_centre: string | null }
const same = (s: string) => s.trim().toLowerCase();

/** The estimate's steps beside the revision's, minutes for the whole run on both sides. */
export function comparePlans(asked: AskedPlan, rev: string, recipe: readonly RecipeStep[], qty: number): OwnPlan {
  const planned = asked.steps.map(({ name, minutes, work_centre }): PlanLine => ({ name, minutes, work_centre }));
  const lines = recipe.map((s): PlanLine => ({
    name: s.name,
    minutes: s.est_minutes == null && s.setup_minutes == null ? null : Math.round(((Number(s.setup_minutes) || 0) + (Number(s.est_minutes) || 0) * qty) * 100) / 100,
    work_centre: s.work_centre,
  }));
  const differs = planned.length > 0 && (planned.length !== lines.length || planned.some((p, i) => {
    const r = lines[i]!;
    return same(p.name) !== same(r.name) || (!!p.work_centre && !!r.work_centre && same(p.work_centre) !== same(r.work_centre));
  }));
  return { rev, differs, planned, recipe: lines };
}

/** Which of the asked steps each recipe step is, by name and in order: two of one name are the first and the second. */
export function refsByName(asked: AskedPlan, recipe: ReadonlyArray<{ id: string; name: string }>): Map<string, string> {
  const left = [...asked.steps];
  const out = new Map<string, string>();
  for (const r of recipe) {
    const at = left.findIndex((s) => same(s.name) === same(r.name));
    if (at >= 0) out.set(r.id, left.splice(at, 1)[0]!.ref);
  }
  return out;
}
