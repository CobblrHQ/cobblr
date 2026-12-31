// What the floor made for one record of another module (a sales order, a shop
// job): each planned run with how many were set to be made and how many came out
// good. builds:work-orders-for answers with it, and it is how a module that bills
// an order hears that a line came out short, without reading these tables.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { registerLineCounter, type CountedLine, type LineCount } from "@cobblr/platform-contract/line-counts";
import type { BuildsDB } from "./db.js";
import { madeByWorkOrder } from "./work-orders.js";

export interface MadeFor {
  id: string; build_id: string; build_name: string; output_part_id: string | null; qty: number; made: number; status: string;
  /** The same as `made`, except for a run somebody closed without counting anything: their word is all there is, so it reads as filled. */
  good: number;
  /** The order line it was started for, when it was started from one. */
  line_id: string | null;
  /** The record another module keeps this run under, when that is not the one it is made for. */
  kept_under: { kind: string; id: string } | null;
}

const lineOf = (key: string | null): string | null => {
  try { const k = JSON.parse(key ?? "null") as unknown; return Array.isArray(k) && typeof k[2] === "string" ? k[2] : null; } catch { return null; }
};

export async function madeFor(db: Kysely<BuildsDB>, sourceKind: string, sourceId: string): Promise<MadeFor[]> {
  const mine = await db.selectFrom("builds_planned").innerJoin("builds_builds", "builds_builds.id", "builds_planned.build_id")
    .select(["builds_planned.id as id", "builds_planned.build_id as build_id", "builds_builds.name as build_name", "builds_builds.output_part_id as output_part_id", "builds_planned.launch_key as launch_key", "builds_planned.asked_plan as asked_plan", "builds_builds.metadata as metadata"])
    .where("builds_planned.source_kind", "=", sourceKind).where("builds_planned.source_id", "=", sourceId).where("builds_planned.status", "!=", "cancelled")
    .orderBy("builds_planned.created_at").orderBy("builds_planned.id").execute();
  const made = await madeByWorkOrder(db, [...new Set(mine.map((m) => m.build_id))]);
  return mine.map((m) => {
    const w = made.get(m.id);
    const qty = w?.qty ?? 0;
    const count = w?.made ?? 0;
    const kept = m.asked_plan?.made_for ?? (m.metadata as { made_for?: { kind?: unknown; id?: unknown } } | null)?.made_for;
    return {
      id: m.id, build_id: m.build_id, build_name: m.build_name, output_part_id: m.output_part_id, qty, made: count, status: w?.status ?? "planned",
      good: w && !w.job && w.status === "done" && count === 0 ? qty : count,
      line_id: lineOf(m.launch_key),
      kept_under: typeof kept?.kind === "string" && typeof kept.id === "string" && kept.kind !== sourceKind ? { kind: kept.kind, id: kept.id } : null,
    };
  });
}

/** The runs put to the lines they are for: the line a run was started from, else the lines of the part it makes, in the order they stand. */
export function countsOfLines(runs: readonly MadeFor[], lines: readonly CountedLine[]): Map<string, LineCount> {
  const out = new Map<string, LineCount>();
  const add = (id: string, planned: number, made: number) => { const had = out.get(id) ?? { planned: 0, made: 0 }; out.set(id, { planned: had.planned + planned, made: had.made + made }); };
  for (const r of runs) {
    // Kept by another module: it knows which line, and answers for it.
    if (r.kept_under || !(r.qty > 0)) continue;
    const named = r.line_id ? lines.filter((l) => l.id === r.line_id) : [];
    const own = named.length ? named : lines.filter((l) => l.part_id !== null && l.part_id === r.output_part_id);
    const at = own.length ? own : lines.length === 1 ? [...lines] : [];
    let planned = r.qty;
    let made = r.good;
    at.forEach((l, i) => {
      const last = i === at.length - 1;
      const p = last ? planned : Math.min(planned, Math.max(0, l.qty - (out.get(l.id)?.planned ?? 0)));
      const m = last ? made : Math.min(made, p);
      if (p > 0) add(l.id, p, m);
      planned -= p; made -= m;
    });
  }
  return out;
}

export function registerMadeForOrders(): void {
  registerLineCounter({
    module: "builds",
    read: async (orgId, order, lines) => countsOfLines(await madeFor((await platform().tenants.getDb(orgId)) as Kysely<BuildsDB>, order.kind, order.id), lines),
  });
}
