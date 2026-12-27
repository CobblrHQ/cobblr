// What the floor, the API and the assistant read about a printer's bed: its state, who confirmed it, the removal switch, and what
// happened to the newest print's parts. One shape for all three, so the screen and the assistant say the same thing.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { bedReports, bedReportOf, type BedReport } from "./bed-state.js";
import { partOutcomesForPrints, type PartOutcomeRow } from "./part-outcomes.js";

export interface BedPayload {
  state: "printing" | "needs_clearing" | "clear";
  ended_how: "finished" | "failed" | "cancelled" | null;
  sub_status: string | null;
  confirmed_by: "person" | "camera" | "person_via_assistant" | null;
  confirmed_via: string | null;
  /** A person has marked this bed clear at least once; a slicer starts nothing onto one that has not been. */
  person_confirmed: boolean;
  pictures: string[];
  since: string | null;
  removal_enabled: boolean;
  print: { id: string; kind: "job" | "observed" } | null;
  parts: { name: string | null; whole_plate: boolean; outcome: string; by: string; at: string; pictures: string[] }[];
}

export function bedPayload(b: BedReport, parts: PartOutcomeRow[]): BedPayload {
  return {
    state: b.state, ended_how: b.ended_how, sub_status: b.sub_status, confirmed_by: b.confirmed_by, confirmed_via: b.confirmed_via,
    person_confirmed: !!b.person_confirmed_at,
    pictures: b.picture_urls, since: b.state_since.getTime() > 0 ? b.state_since.toISOString() : null, removal_enabled: b.removal_enabled,
    print: b.print_ref && b.print_kind ? { id: b.print_ref, kind: b.print_kind } : null,
    parts: parts.map((p) => ({ name: p.part_name, whole_plate: p.whole_plate, outcome: p.outcome, by: p.by_kind, at: new Date(p.recorded_at).toISOString(), pictures: p.picture_urls })),
  };
}

/** Every printer's bed payload, keyed `connection:device`, in three reads for the whole floor. */
export async function floorBeds(db: Kysely<DigifabDB>): Promise<{ of: (connectionId: string, deviceId: string) => BedPayload }> {
  const reports = await bedReports(db);
  const jobs = [...reports.values()].filter((r) => r.print_kind === "job" && r.print_ref).map((r) => r.print_ref!);
  const observed = [...reports.values()].filter((r) => r.print_kind === "observed" && r.print_ref).map((r) => r.print_ref!);
  const parts = await partOutcomesForPrints(db, jobs, observed);
  return { of: (c, d) => { const r = reports.get(`${c}:${d}`) ?? bedReportOf(undefined, null, false); return bedPayload(r, r.print_ref ? parts.get(r.print_ref) ?? [] : []); } };
}
