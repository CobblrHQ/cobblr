// Where work is done and what an hour of it costs. Other modules read this
// shape through the estimates:work-centres action (scheduling, documents).

import { platform } from "@cobblr/platform-contract";
import { withoutHiddenFields } from "@cobblr/platform-contract/field-scope-projection";
import { ask, type Who } from "./doors.js";
import type { Kysely, Selectable } from "kysely";
import { byName } from "@cobblr/platform-contract/name-order";
import type { EstimatesDB, WorkCentresTable } from "./db.js";

export interface WorkCentreView {
  rate_missing?: boolean;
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

export async function workCentres(db: Kysely<EstimatesDB>, opts: { activeOnly?: boolean; who?: Who; on?: string } = {}): Promise<WorkCentreView[]> {
  let q = db.selectFrom("estimates_work_centres").selectAll();
  if (opts.activeOnly) q = q.where("active", "=", true);
  const centres = (await q.orderBy(byName("name")).orderBy("id").execute()).map(workCentreView);
  if (!opts.who) return centres;
  return datedWorkCentres(centres, opts.who, opts.on);
}

type RateRow = { work_centre?: string; effective_on: string; labour_rate: number; machine_rate: number; setup_rate: number | null };
type AskedRates = { ok: boolean; hidden?: boolean; items?: RateRow[] };
async function askRates(who: Who, centre?: string): Promise<AskedRates> {
  const r = await ask(who, "builds:cost-rates", centre === undefined ? {} : { work_centre: centre });
  const data = r.data as { hidden?: boolean; items?: RateRow[] } | undefined;
  return { ok: r.ok === true, hidden: data?.hidden, items: data?.items };
}

/** Every centre with the rate in force, from one question to Builds however long the list.
 *  In force on the asker's own day, the one the rate form saves under: read by the day that has
 *  arrived everywhere, a rate saved this morning did not count until the afternoon (#9869). */
export async function datedWorkCentres(centres: WorkCentreView[], who: Who, on = ""): Promise<WorkCentreView[]> {
  if (!centres.length) return [];
  const asked = await askRates(who);
  const day = on || await platform().accounts.dayFor(who.userId);
  const by = new Map<string, RateRow[]>();
  // Builds keys a rate by the name in small letters, as its floor finds it.
  for (const r of asked.items ?? []) by.set(r.work_centre!, [...(by.get(r.work_centre!) ?? []), r]);
  return centres.map((c) => withRate(c, asked.items ? { ...asked, items: by.get(c.name.trim().toLowerCase()) ?? [] } : asked, day));
}

export async function datedWorkCentre(centre: WorkCentreView, who: Who, on = ""): Promise<WorkCentreView> {
  return withRate(centre, await askRates(who, centre.name), on || await platform().accounts.dayFor(who.userId));
}

function withRate(centre: WorkCentreView, asked: AskedRates, day: string): WorkCentreView {
  if (asked.hidden) return withoutHiddenFields({ ...centre, rate_missing: true }, new Set(["cost"])) as WorkCentreView;
  const rates = asked.items;
  // A rate typed before rates had dates, or while Builds was off, is on the work centre alone and still counts.
  const own = centre.labour_rate > 0 || centre.machine_rate > 0;
  if (!rates?.length) return asked.ok && Array.isArray(rates) && !own ? { ...centre, rate_missing: true } : centre;
  const rate = rates.find((item) => item.effective_on <= day);
  return rate ? { ...centre, labour_rate: rate.labour_rate, machine_rate: rate.machine_rate, setup_rate: rate.setup_rate } : { ...centre, rate_missing: true };
}
