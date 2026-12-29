// What a printer must be doing before a control may move it or heat it. A stop or a pause runs whenever it is asked
// (motion-gate.ts); a move, a home or a heater setting needs a machine that was just read as idle (or finished), that no cell
// holds, and values inside what its driver declares. Home during a print, or G28 on a part half made, is the cost.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { machineHoldRefusal } from "./core/holds.js";
import type { CommandResult, ControlDef, MachineDriver } from "./drivers/types.js";
import { runControlWithCloudFallback } from "./jobs-core.js";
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
  // Finished counts: a Bambu says so until its next print starts, so "idle only" would lock its controls for days.
  if (kind === "idle" || kind === "complete") return null;
  if (kind === "printing") return "This printer is printing. Moving or heating it would ruin the print; pause or stop it first.";
  if (kind === "paused") return "This printer's print is paused. Resume or stop it before moving or heating it.";
  return "Cobblr cannot tell that this printer is idle, so it will not move or heat it. Check the printer and try again.";
}

/** The controls that end a print, under every name a driver gives them. */
const ENDS_A_PRINT: ReadonlySet<string> = new Set(["stop", "cancel", "abort"]);

/** A Stop pressed on the floor ends the job running there: the job learns the stop was Cobblr's own, so a printer that reports a
 *  stopped print as failed (a Bambu does) reads as cancelled, not as a failure to retry onto the same plate. A stop the printer
 *  refused is not recorded; one nobody answered is, because it may have arrived. It says only that a stop was ASKED: the job is
 *  cancelled when the printer says it stopped, and completed when the printer finished the print first (job-truth.ts). */
export async function recordStopOnJob(db: Kysely<DigifabDB>, args: { connectionId: string; deviceId: string; id: string; result: CommandResult }): Promise<void> {
  if (!ENDS_A_PRINT.has(args.id) || (!args.result.ok && !args.result.noAnswer)) return;
  await db.updateTable("digifab_jobs").set({ cancel_requested_at: new Date(), updated_at: new Date() })
    .where("connection_id", "=", args.connectionId).where("target_device", "=", args.deviceId)
    .where("status", "in", ["sent", "printing", "paused"]).where("cancel_requested_at", "is", null).execute();
}

export type ControlSent =
  | { ok: true; ref?: string }
  | { ok: false; code: "unsupported" | "bad_control_value" | "printer_not_idle" | "control_failed" | "control_unknown"; message: string };

/** What a person reads when a command got no answer. */
export const CONTROL_UNKNOWN_NOTE = "The printer did not answer, so the command may have run. Look at the printer before sending it again.";

/** THE ONE WAY a printer is sent a control: the card's buttons, a print-update rule's steps, anything later. It checks the values,
 *  reads the printer fresh before a move or a heat, lets a stop or a pause through whatever the printer is doing, and says
 *  which of the three results came back. every-door-that-sends-a-control-asks-the-guard.test.ts holds the callers to it. */
export async function sendPrinterControl(db: Kysely<DigifabDB>, args: { orgId?: string; recordKind?: string; connectionId: string; deviceId: string; id: string; params?: Record<string, unknown>; driver: MachineDriver | null; lanPrimary?: boolean; buildCloud?: () => Promise<MachineDriver | null>; onFallback?: (detail: string | undefined) => void }): Promise<ControlSent> {
  const result = await sendPrinterControlChecked(db, args);
  if (args.orgId && args.recordKind) {
    const machine = await db.selectFrom("digifab_device_links").select("machine_id")
      .where("connection_id", "=", args.connectionId).where("remote_device_id", "=", args.deviceId).executeTakeFirst().catch(() => undefined);
    if (machine?.machine_id) {
      const [module, entityType] = args.recordKind.split(":") as [string, string];
      await platform().activity.explain({ orgId: args.orgId, ref: { module, entityType, entityId: machine.machine_id },
        said: result.ok ? "A printer control was accepted." : "A printer control was not confirmed.",
        because: { rule: result.ok ? "The requested control passed the machine and value guards." : result.code === "control_failed" ? "The printer refused this control." : result.message,
          saw: { before: { control: args.id }, after: { accepted: result.ok } }, leftAlone: !result.ok, subject: `control:${args.id}` } });
    }
  }
  return result;
}

async function sendPrinterControlChecked(db: Kysely<DigifabDB>, args: { orgId?: string; recordKind?: string; connectionId: string; deviceId: string; id: string; params?: Record<string, unknown>; driver: MachineDriver | null; lanPrimary?: boolean; buildCloud?: () => Promise<MachineDriver | null>; onFallback?: (detail: string | undefined) => void }): Promise<ControlSent> {
  const { connectionId, deviceId, id, driver } = args;
  if (!driver?.runControl) return { ok: false, code: "unsupported", message: "this printer can't be controlled here" };
  let params = args.params ?? {};
  // A stop or a pause is sent at once: no reading, no list of controls, nothing in front of it that can be slow or fail.
  if (!isStopControl(id)) {
    const def = (await Promise.resolve(driver.listControls?.(deviceId)).catch(() => undefined))?.find((c) => c.id === id);
    if (movesOrHeats(id, def)) {
      const checked = checkedParams(id, params, def);
      if (!checked.ok) return { ok: false, code: "bad_control_value", message: checked.message };
      params = checked.params;
      const refused = await controlRefusal(db, { connectionId, deviceId, id, driver });
      if (refused) return { ok: false, code: "printer_not_idle", message: refused };
    }
  }
  const result = await runControlWithCloudFallback({ primary: driver, lanPrimary: args.lanPrimary === true, buildCloud: args.buildCloud ?? (async () => null), deviceId, id, params, onFallback: args.onFallback });
  await recordStopOnJob(db, { connectionId, deviceId, id, result });
  if (result.ok) return { ok: true, ...(result.ref ? { ref: result.ref } : {}) };
  if (result.noAnswer) return { ok: false, code: "control_unknown", message: CONTROL_UNKNOWN_NOTE };
  return { ok: false, code: "control_failed", message: result.detail ?? "command not accepted by the printer" };
}
