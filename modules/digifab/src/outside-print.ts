// A print Cobblr did not start (the owner pressed Start in the Bambu app or at the printer's screen) is on the floor like one it did: its
// file name, progress, layer and time left, marked "started outside Cobblr". The pump records it as an observed print (observed-prints.ts)
// from the printer's report (gcode_file / subtask_name for the file; mc_percent, layer_num, total_layer_num, mc_remaining_time for the rest,
// kept in the live status). This reads the open one back, the same shape for the floor, the fleet cards and the assistant.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import type { FleetLive } from "./core/families.js";

export interface OutsidePrint {
  id: string;
  file: string | null;
  started_at: string | null;
  progress: number | null;
  remaining_min: number | null;
  layer_num: number | null;
  total_layers: number | null;
  started_outside_cobblr: true;
}

/** The name a person knows a print by: the printer's file path or name without its folders and its .gcode / .3mf ending. PURE. */
export function printName(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const name = ref.replace(/^.*[\\/]/, "").replace(/\.(gcode|3mf)(\.\w+)?$/i, "").trim();
  return name || null;
}

export interface OpenObserved { id: string; connection_id: string; serial: string; file_ref: string | null; started_at: Date | null }

/** One observed print as the floor shows it, with the printer's own live numbers beside it. PURE. */
export function outsidePrintOf(row: OpenObserved, live: Pick<FleetLive, "progress" | "remaining_min" | "layer_num" | "total_layers"> | null | undefined): OutsidePrint {
  return {
    id: row.id,
    file: printName(row.file_ref),
    started_at: row.started_at ? row.started_at.toISOString() : null,
    progress: live?.progress ?? null,
    remaining_min: live?.remaining_min ?? null,
    layer_num: live?.layer_num ?? null,
    total_layers: live?.total_layers ?? null,
    started_outside_cobblr: true,
  };
}

/** Every observed print still printing, newest first per printer, keyed `connection:serial`. One read for the whole floor. */
export async function openObservedPrints(db: Kysely<DigifabDB>): Promise<Map<string, OpenObserved>> {
  const rows = await db
    .selectFrom("digifab_observed_prints")
    .select(["id", "connection_id", "serial", "file_ref", "started_at"])
    .where("status", "=", "printing")
    .where("ended_at", "is", null)
    .orderBy("created_at", "desc")
    .execute();
  const out = new Map<string, OpenObserved>();
  for (const r of rows) if (!out.has(`${r.connection_id}:${r.serial}`)) out.set(`${r.connection_id}:${r.serial}`, r);
  return out;
}

/** Whether a printer's own state says a print is on it now, so a stale open row (the pump was down when it ended) is not shown as running. PURE. */
export function isPrintingNow(state: string | null | undefined): boolean {
  return state === "printing" || state === "paused";
}
