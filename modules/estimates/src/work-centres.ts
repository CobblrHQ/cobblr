// Where work is done and what an hour of it costs. Other modules read this
// shape through the estimates:work-centres action (scheduling, documents).

import type { Kysely, Selectable } from "kysely";
import { byName } from "@cobblr/platform-contract/name-order";
import type { EstimatesDB, WorkCentresTable } from "./db.js";

export interface WorkCentreView {
  id: string;
  name: string;
  description: string | null;
  basis: "piece" | "load";
  labour_rate: number;
  machine_rate: number;
  setup_rate: number | null;
  pieces_per_load: number | null;
  load_minutes: number | null;
  stations: number;
  hours_per_day: number | null;
  /** Minutes of work it can take in a day, over all its stations. Null when its hours are not set. */
  minutes_per_day: number | null;
  active: boolean;
  notes: string | null;
  metadata: Record<string, unknown>;
}

const num = (v: string | null) => (v === null ? null : Number(v));
export function workCentreView(r: Selectable<WorkCentresTable>): WorkCentreView {
  const hours = num(r.hours_per_day);
  return {
    id: r.id, name: r.name, description: r.description, basis: r.basis,
    labour_rate: Number(r.labour_rate), machine_rate: Number(r.machine_rate), setup_rate: num(r.setup_rate),
    pieces_per_load: num(r.pieces_per_load), load_minutes: num(r.load_minutes),
    stations: r.stations, hours_per_day: hours, minutes_per_day: hours === null ? null : hours * 60 * r.stations,
    active: r.active, notes: r.notes, metadata: r.metadata,
  };
}

export async function workCentres(db: Kysely<EstimatesDB>, opts: { activeOnly?: boolean } = {}): Promise<WorkCentreView[]> {
  let q = db.selectFrom("estimates_work_centres").selectAll();
  if (opts.activeOnly) q = q.where("active", "=", true);
  return (await q.orderBy(byName("name")).orderBy("id").execute()).map(workCentreView);
}
