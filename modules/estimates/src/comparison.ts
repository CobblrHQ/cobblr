// Estimated against actual, step by step, once a job has run. PURE.
//
// A step nobody logged time on is "not logged", never "took no time": reading
// it as zero would report a saving nobody made and price the next estimate of
// that part from it. The totals compare only what was logged on both sides.

import { costOfMinutes, operationMinutes, priceQuantity, type Priceable } from "./pricing.js";
import type { Material, Operation, Rates } from "./schema.js";

export interface PlanStep extends Operation { planned_setup: number; planned_run: number; loads: number | null; planned_cost: number; rates: Rates }
export interface PlanMaterial extends Material { quantity: number; cost: number }
export interface JobPlan {
  started: number;
  steps: PlanStep[];
  materials: PlanMaterial[];
  service_cost: number;
  estimated_cost: number;
  /** What the job is sold for: the pieces and the one-off charges. Null for a job with no estimate. */
  price: number | null;
}
export interface StepActual { costs?: { labour: number; burden: number } | null; ref: string | null; name?: string; work_centre?: string | null; status: string; labor_minutes: number; machine_minutes: number; setup_minutes: number; good: number; scrap: number; rework: number }

/** The plan a job keeps: the estimate at one quantity, with the rates it was priced at. */
export function jobPlan(e: Priceable, qty: number, ratesOf: (o: Operation) => Rates | null): JobPlan {
  const p = priceQuantity(e, qty, ratesOf);
  return {
    started: p.started,
    steps: e.operations.map((o, i) => ({ ...o, rates: p.operations[i]!.rates, loads: p.operations[i]!.loads, planned_setup: p.operations[i]!.setup_minutes, planned_run: p.operations[i]!.run_minutes, planned_cost: p.operations[i]!.cost })),
    materials: e.materials.map((m, i) => ({ ...m, quantity: p.materials[i]!.quantity, cost: p.materials[i]!.cost })),
    service_cost: p.service_cost,
    estimated_cost: p.cost,
    price: p.total,
  };
}
export const EMPTY_PLAN: JobPlan = { started: 0, steps: [], materials: [], service_cost: 0, estimated_cost: 0, price: null };

export interface ComparedStep {
  id: string;
  name: string;
  status: string | null;
  estimated: { setup: number; run: number; cost: number };
  /** Null: no time was logged on it. */
  actual: { setup: number; run: number; cost: number } | null;
  good: number;
  scrap: number;
  rework: number;
  /** Work the estimate did not have: a rework step, or one added on the floor. */
  extra?: boolean;
}
export interface ComparedMaterial { id: string; name: string; unit: string; estimated: { quantity: number; cost: number }; actual: { quantity: number; cost: number } | null }
export interface Comparison {
  steps: ComparedStep[];
  materials: ComparedMaterial[];
  /** Everything with an actual, on both sides, so the two figures are about the same work. */
  compared: { estimated: number; actual: number };
  estimated_cost: number;
  /** Every step and material has its actual. Outside services are not compared. */
  complete: boolean;
  not_logged: string[];
  /** Extra work whose time has no rate, so its cost is not in the figures. */
  not_priced?: string[];
  good: number;
  scrap: number;
}

/** `ratesAt` answers a work centre's rates by its name, for work the estimate did not have. */
export function compareJob(plan: JobPlan, steps: readonly StepActual[], used: ReadonlyMap<string, number>, ratesAt: (workCentre: string) => Rates | null = () => null): Comparison {
  const byRef = new Map(steps.filter((s) => s.ref).map((s) => [s.ref!, s]));
  const not_priced: string[] = [];
  const planned: ComparedStep[] = plan.steps.map((s) => {
    const a = byRef.get(s.id);
    const run = a ? Math.max(a.labor_minutes, a.machine_minutes) : 0;
    const logged = !!a && run + a.setup_minutes > 0;
    // Only one of the two clocks was kept: the person and the machine ran together, as estimated.
    if (a?.costs === null && logged) not_priced.push(s.name);
    const c = a ? costOfMinutes(s.rates, { setup: a.setup_minutes, labour: a.labor_minutes || a.machine_minutes, machine: a.machine_minutes || a.labor_minutes }) : null;
    return {
      id: s.id, name: s.name, status: a?.status ?? null,
      estimated: { setup: s.planned_setup, run: s.planned_run, cost: s.planned_cost },
      actual: logged && c && a?.costs !== null ? { setup: a!.setup_minutes, run, cost: a?.costs ? a.costs.labour + a.costs.burden : c.setup + c.run } : null,
      good: a?.good ?? 0, scrap: a?.scrap ?? 0, rework: a?.rework ?? 0,
    };
  });
  // Rework costs the shop as much as planned work: left out, a job that was done twice reads as a profit.
  const inPlan = new Set(plan.steps.map((s) => s.id));
  const extras = steps.filter((a) => plan.steps.length > 0 && !(a.ref && inPlan.has(a.ref)) && a.labor_minutes + a.machine_minutes + a.setup_minutes + a.good + a.scrap > 0).map((a, i): ComparedStep => {
    const name = a.name ?? "Extra work";
    const rates = a.work_centre ? ratesAt(a.work_centre) : null;
    const run = Math.max(a.labor_minutes, a.machine_minutes);
    const logged = run + a.setup_minutes > 0;
    if (logged && (a.costs === null || (a.costs === undefined && !rates))) not_priced.push(name);
    const c = costOfMinutes(rates ?? { labour_rate: 0, machine_rate: 0, setup_rate: null }, { setup: a.setup_minutes, labour: a.labor_minutes || a.machine_minutes, machine: a.machine_minutes || a.labor_minutes });
    return { id: `extra:${i}`, name, status: a.status, estimated: { setup: 0, run: 0, cost: 0 }, actual: logged && a.costs !== null && (a.costs || rates) ? { setup: a.setup_minutes, run, cost: a.costs ? a.costs.labour + a.costs.burden : c.setup + c.run } : null, good: a.good, scrap: a.scrap, rework: a.rework, extra: true };
  });
  const compared = [...planned, ...extras];
  const materials: ComparedMaterial[] = plan.materials.map((m) => {
    const q = used.get(m.id);
    return { id: m.id, name: m.name, unit: m.unit, estimated: { quantity: m.quantity, cost: m.cost }, actual: q === undefined ? null : { quantity: q, cost: q * m.unit_cost } };
  });
  const lines = [...compared.map((s) => ({ name: s.name, est: s.estimated.cost, act: s.actual?.cost ?? null, skipped: s.status === "skipped" })), ...materials.map((m) => ({ name: m.name, est: m.estimated.cost, act: m.actual?.cost ?? null, skipped: false }))];
  const known = lines.filter((l) => l.act !== null);
  const not_logged = lines.filter((l) => l.act === null && !l.skipped).map((l) => l.name);
  return {
    steps: compared,
    materials,
    compared: { estimated: known.reduce((n, l) => n + l.est, 0), actual: known.reduce((n, l) => n + l.act!, 0) },
    estimated_cost: plan.estimated_cost,
    complete: known.length > 0 && not_logged.length === 0 && not_priced.length === 0,
    not_logged,
    not_priced,
    // Zero output at the terminal operation is still the finished count.
    good: [...planned].reverse().find((s) => s.status !== "skipped")?.good ?? 0,
    scrap: compared.reduce((n, s) => n + s.scrap, 0),
  };
}

const round = (n: number, places: number) => Number(n.toFixed(places));

/** The operations and materials for the next estimate of this part: what each
 *  really took where it was logged, what was estimated where it was not. */
export function learnedFrom(plan: JobPlan, c: Comparison, qty: number): { operations: Operation[]; materials: Material[]; scrap_pct: number | null; learned: string[] } {
  const learned: string[] = [];
  // What a step really handled is its own count: a later step nobody counted says nothing about it.
  const own = c.steps.filter((s) => !s.extra).map((s) => s.good + s.scrap);
  const made = Math.max(0, ...own) || plan.started || qty;
  const operations = plan.steps.map(({ planned_setup: _s, planned_run: _r, planned_cost: _c, loads: _l, rates: _rates, ...o }): Operation => {
    const step = c.steps.find((s) => s.id === o.id), a = step?.actual;
    if (!a) return o;
    const done = step.good + step.scrap || made;
    learned.push(o.name);
    const next = { ...o };
    // A clock nobody ran for the setup leaves the estimated setup: it is not zero, it is unknown.
    if (a.setup > 0) next.setup_minutes = round(a.setup, 2);
    if (a.run > 0) next.run_minutes = round(o.basis === "load" ? a.run / Math.max(1, operationMinutes(o, done).loads ?? 1) : a.run / done, 4);
    return next;
  });
  const materials = plan.materials.map(({ quantity: _q, cost: _c, ...m }): Material => {
    const a = c.materials.find((x) => x.id === m.id)?.actual;
    if (!a || a.quantity <= 0) return m;
    learned.push(m.name);
    // A coating learns how much of it stayed on the part, never more than all of it.
    if (m.basis === "area" && m.area_per_piece && m.coverage) {
      const efficiency = ((m.area_per_piece * made) / (m.coverage * a.quantity)) * 100;
      if (efficiency <= 100) return { ...m, efficiency_pct: round(efficiency, 2) };
      return { ...m, basis: "each", qty_per_piece: round(a.quantity / made, 6) };
    }
    return { ...m, qty_per_piece: round(a.quantity / made, 6) };
  });
  const scrap_pct = c.good > 0 && c.good + c.scrap > 0 ? Math.min(95, round((c.scrap / (c.good + c.scrap)) * 100, 2)) : null;
  return { operations, materials, scrap_pct, learned };
}
