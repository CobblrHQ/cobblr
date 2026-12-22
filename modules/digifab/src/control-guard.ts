// What a printer must be doing before a control may move it or heat it. A stop or a pause runs whenever it is asked
// (motion-gate.ts); a move, a home or a heater setting needs a machine that was just read as idle (or finished), that no cell
// holds, and values inside what its driver declares. Home during a print, or G28 on a part half made, is the cost.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { machineHoldRefusal } from "./core/holds.js";
import type { ControlDef, MachineDriver } from "./drivers/types.js";
import { isStopControl } from "./motion-gate.js";
import { classify } from "./state.js";

const MOVE_OR_HEAT_IDS: ReadonlySet<string> = new Set(["home", "jog", "nozzle_temp", "bed_temp"]);
const DEFAULT_AXES = ["x", "y", "z"];
const MOST_JOG_MM = 100;

/** A control that moves the machine or heats it. A stop or a pause never is. */
export function movesOrHeats(id: string, def?: ControlDef): boolean {
  if (isStopControl(id)) return false;
  return MOVE_OR_HEAT_IDS.has(id) || def?.group === "motion" || def?.group === "temperature";
}

/** The values a control may carry: the axis from its declared set, a distance and a temperature inside the declared limits. */
export function checkedParams(id: string, params: Record<string, unknown>, def?: ControlDef): { ok: true; params: Record<string, unknown> } | { ok: false; message: string } {
  if (id === "jog") {
    const axes = (def?.axes ?? DEFAULT_AXES).map((a) => a.toLowerCase());
    const axis = String(params.axis ?? "z").toLowerCase();
    if (!axes.includes(axis)) return { ok: false, message: `Move along ${axes.join(", ")}; "${axis}" is not an axis of this printer.` };
    const dist = Number(params.dist);
    const most = Math.max(MOST_JOG_MM, ...(def?.steps ?? []));
    if (!Number.isFinite(dist) || dist === 0 || Math.abs(dist) > most) return { ok: false, message: `Move by a distance between -${most} and ${most} mm, not ${String(params.dist)}.` };
    return { ok: true, params: { ...params, axis, dist } };
  }
  if (def?.kind === "number" || id === "nozzle_temp" || id === "bed_temp") {
    const value = Number(params.value);
    if (!Number.isFinite(value)) return { ok: false, message: "Give a temperature as a number." };
    const min = def?.min ?? 0;
    const max = def?.max ?? (id === "bed_temp" ? 120 : 300);
    return { ok: true, params: { ...params, value: Math.min(max, Math.max(min, value)) } };
  }
  return { ok: true, params };
}

/** Why this printer takes no move or heat now, or null. Reads the printer's state fresh, never from a cache. */
export async function controlRefusal(db: Kysely<DigifabDB>, args: { connectionId: string; deviceId: string; id: string; driver: MachineDriver }): Promise<string | null> {
  const held = await machineHoldRefusal(db, args.connectionId, args.deviceId);
  if (held) return held;
  let devices;
  try { devices = await args.driver.listDevices(); } catch { return "Cobblr could not read the printer's state just now, so it will not move or heat it. Try again when the printer answers."; }
  const device = devices.find((d) => d.id === args.deviceId) ?? (devices.length === 1 ? devices[0] : undefined);
  const kind = classify(device?.state ?? "");
  if (kind === "idle" || kind === "complete") return null;
  if (kind === "printing") return "This printer is printing. Moving or heating it would ruin the print; pause or stop it first.";
  if (kind === "paused") return "This printer's print is paused. Resume or stop it before moving or heating it.";
  return "Cobblr cannot tell that this printer is idle, so it will not move or heat it. Check the printer and try again.";
}

/** A Stop pressed on the floor ends the job running there: the job learns the stop was Cobblr's own, so a printer that reports a
 *  stopped print as failed (a Bambu does) reads as cancelled, not as a failure to retry onto the same plate. Only a stop that
 *  the machine accepted; a pause is not one. */
export async function recordStopOnJob(db: Kysely<DigifabDB>, args: { connectionId: string; deviceId: string; id: string }): Promise<void> {
  if (args.id !== "stop" && args.id !== "abort") return;
  await db.updateTable("digifab_jobs").set({ cancel_requested_at: new Date(), updated_at: new Date() })
    .where("connection_id", "=", args.connectionId).where("target_device", "=", args.deviceId)
    .where("status", "in", ["sent", "printing", "paused"]).where("cancel_requested_at", "is", null).execute();
}
