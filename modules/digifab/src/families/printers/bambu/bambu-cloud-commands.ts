// Heater, filament and AMS commands over the Bambu cloud MQTT the pump holds.
// Each is a physical effect, so each is behind a registered action that needs a
// person (digifab:set-nozzle-temperature and its neighbours); this file is the
// part that decides whether the printer may be sent it, and what is sent. The
// transport is a seam so tests use a fake, never a broker.
//
// Payload sources (a request to `device/<serial>/request`, one JSON object):
//   - gcode_line, for the heaters: the shape the driver already sends for its
//     nozzle_temp and bed_temp controls (bambu-cloud-driver.ts runControl) and the
//     OpenBambuAPI project documents (github.com/Doridian/OpenBambuAPI, mqtt.md,
//     "gcode_line": {"print":{"sequence_id":"0","command":"gcode_line","param":"<gcode>\n"}}).
//     M104 sets the nozzle target and M140 the bed target, in degrees C.
//   - ams_change_filament: {"print":{"sequence_id","command":"ams_change_filament",
//     "target":<tray>,"curr_temp":<old C>,"tar_temp":<new C>}} (OpenBambuAPI mqtt.md,
//     "ams_change_filament"). The document names `target` "ID of filament tray" and
//     does not list the two non-tray values: 254 is the external spool (the same
//     value `tray_now` reports for it there) and 255 is unload, as the Bambu
//     clients send them.
//   - ams_control: {"print":{"sequence_id","command":"ams_control","param":"resume"}}
//     (OpenBambuAPI lists "resume", "reset" and "pause"). "done" is the answer
//     the Bambu clients send when a filament change is finished; it is not in the
//     public document, so it is pinned by the exact-payload test and must be
//     confirmed against a real printer by the owner before it is relied on.
//   - ams_filament_setting: {"print":{"sequence_id","command":"ams_filament_setting",
//     "ams_id":255,"tray_id":254,"tray_info_idx","tray_color":"RRGGBBFF",
//     "nozzle_temp_min","nozzle_temp_max","tray_type"}} (OpenBambuAPI mqtt.md,
//     "ams_filament_setting"; 255/254 is the external spool there). The
//     `tray_info_idx` values are Bambu's own generic filaments. Not confirmed
//     against a real printer yet.
import type { CloudCommand, CommandResult } from "../../../drivers/types.js";
export type { CloudCommand };
import { cloudStartGate, normaliseModel } from "./bambu-lock.js";
import { START_READY_STATES, type BambuTransport } from "./bambu-start-from-card.js";
import { nextSequence } from "./bambu-report.js";
import { sendAndHear } from "./bambu-hear.js";

/** The external spool holder, and unload, as `ams_change_filament`'s `target`. */
export const EXTERNAL_SPOOL = 254;
export const UNLOAD = 255;
/** An AMS tray is ams*4 + slot: four AMS units of four trays. */
export const MAX_AMS_TRAY = 15;

/** Bambu's own generic filament for a material, the only ones Cobblr sets. */
export const GENERIC_FILAMENT: Readonly<Record<string, string>> = {
  PLA: "GFL99", PETG: "GFG99", ABS: "GFB99", ASA: "GFB98", TPU: "GFU99", PA: "GFN99", PC: "GFC99",
};

/** The hottest a Bambu printer's nozzle and bed may be told to go, by model (normalised). A model with
 *  no row is refused: a limit Cobblr does not know is not one it may guess. */
export const HEATER_LIMITS: Readonly<Record<string, { nozzle: number; bed: number }>> = {
  P1P: { nozzle: 300, bed: 100 },
  P1S: { nozzle: 300, bed: 100 },
  X1: { nozzle: 300, bed: 110 },
  X1C: { nozzle: 300, bed: 110 },
  X1E: { nozzle: 320, bed: 110 },
  A1: { nozzle: 300, bed: 100 },
  A1MINI: { nozzle: 300, bed: 80 },
  H2D: { nozzle: 350, bed: 120 },
  H2S: { nozzle: 350, bed: 120 },
  P2S: { nozzle: 300, bed: 110 },
};

/** The temperature a load or unload heats to when the call names none. */
export const DEFAULT_FILAMENT_TEMP = 220;
/** The coolest a filament change may be told to heat to. */
export const MIN_FILAMENT_TEMP = 150;

export interface CloudCommandInput {
  connId: string;
  serial: string;
  model: string;
  /** The printer's name, for the sentence that refuses. */
  name?: string;
  command: CloudCommand;
}

/** The states a heater or filament command may be sent in: the printer is not printing. */
export const COMMAND_READY_STATES: readonly string[] = START_READY_STATES;
/** The extra state a done or retry answers: a print paused waiting on the AMS. */
export const ANSWER_READY_STATES: readonly string[] = [...START_READY_STATES, "PAUSE"];

/** The exact message sent to the printer for a command. Pure. */
export function cloudCommandPayload(command: CloudCommand, sequence: string, filamentTemp = DEFAULT_FILAMENT_TEMP): Record<string, unknown> {
  const gcode = (g: string) => ({ print: { sequence_id: sequence, command: "gcode_line", param: `${g}\n` } });
  switch (command.kind) {
    case "nozzle_temp": return gcode(`M104 S${command.value}`);
    case "bed_temp": return gcode(`M140 S${command.value}`);
    case "load_filament":
      return { print: { sequence_id: sequence, command: "ams_change_filament", target: command.tray ?? EXTERNAL_SPOOL, curr_temp: command.from ?? filamentTemp, tar_temp: filamentTemp } };
    case "unload_filament":
      return { print: { sequence_id: sequence, command: "ams_change_filament", target: UNLOAD, curr_temp: filamentTemp, tar_temp: filamentTemp } };
    case "filament_answer":
      return { print: { sequence_id: sequence, command: "ams_control", param: command.answer === "done" ? "done" : "resume" } };
    case "set_filament":
      return {
        print: {
          sequence_id: sequence, command: "ams_filament_setting", ams_id: 255, tray_id: EXTERNAL_SPOOL, tray_info_idx: GENERIC_FILAMENT[command.material] ?? "",
          tray_color: `${command.color.replace(/^#/, "").toUpperCase()}FF`, nozzle_temp_min: command.range[0], nozzle_temp_max: command.range[1], tray_type: command.material,
        },
      };
  }
}

const whole = (n: unknown) => typeof n === "number" && Number.isFinite(n) && Number.isInteger(n);

/** The sentence for a command that is out of range for this model, or null. */
export function rangeRefusal(model: string, command: CloudCommand, name = "The printer"): string | null {
  const limits = HEATER_LIMITS[normaliseModel(model)];
  if (command.kind === "nozzle_temp" || command.kind === "bed_temp") {
    if (!limits) return `Cobblr does not know the temperature limits of the ${model || "unknown"} model, so it will not heat ${name}.`;
    const max = command.kind === "nozzle_temp" ? limits.nozzle : limits.bed;
    const what = command.kind === "nozzle_temp" ? "nozzle" : "bed";
    if (!whole(command.value) || command.value < 0 || command.value > max) return `The ${model} ${what} takes 0 to ${max} degrees C (0 is off). ${command.value} was not sent.`;
  }
  if (command.kind === "load_filament" || command.kind === "unload_filament") {
    const t = command.temperature;
    if (command.kind === "load_filament" && command.from !== undefined && limits && (!whole(command.from) || command.from < MIN_FILAMENT_TEMP || command.from > limits.nozzle)) return `A filament change heats to ${MIN_FILAMENT_TEMP} to ${limits.nozzle} degrees C on the ${model}. ${command.from} was not sent.`;
    if (t !== undefined) {
      const max = limits?.nozzle;
      if (!limits) return `Cobblr does not know the temperature limits of the ${model || "unknown"} model, so it will not heat ${name}.`;
      if (!whole(t) || t < MIN_FILAMENT_TEMP || t > max!) return `A filament change heats to ${MIN_FILAMENT_TEMP} to ${max} degrees C on the ${model}. ${t} was not sent.`;
    } else if (!limits) {
      return `Cobblr does not know the temperature limits of the ${model || "unknown"} model, so it will not heat ${name}.`;
    }
    if (command.kind === "load_filament" && command.tray !== undefined && (!whole(command.tray) || command.tray < 0 || (command.tray > MAX_AMS_TRAY && command.tray !== EXTERNAL_SPOOL))) {
      return `Name an AMS tray from 0 to ${MAX_AMS_TRAY}, or leave it out for the external spool.`;
    }
  }
  if (command.kind === "set_filament") {
    if (!GENERIC_FILAMENT[command.material]) return `Cobblr does not know how ${name} names ${command.material}. Set it on the printer.`;
    if (!/^#?[0-9a-f]{6}$/i.test(command.color)) return `That is not a colour ${name} can be set to. Set it on the printer.`;
  }
  return null;
}

/** Refuses with a plain sentence (ok:false) before anything is published; a
 *  printer that is printing is never sent a heater or filament command, and a
 *  done or retry is sent only when the print is waiting (paused) or there is none. */
export async function sendCloudCommand(t: BambuTransport, i: CloudCommandInput, sequence = nextSequence()): Promise<CommandResult> {
  const name = i.name || "The printer";
  const out = rangeRefusal(i.model, i.command, name);
  if (out) return { ok: false, noAnswer: false, detail: out };
  const live = t.live(i.connId, i.serial);
  if (!live) return { ok: false, noAnswer: false, detail: "No live cloud stream for this printer, so Cobblr cannot see what it is doing. Nothing was sent." };
  const state = String(live.gcodeState ?? "").toUpperCase();
  const ready = i.command.kind === "filament_answer" ? ANSWER_READY_STATES : COMMAND_READY_STATES;
  if (!ready.includes(state)) {
    const why = state ? `${name} is busy (${state.toLowerCase()})` : `${name} has not said what it is doing yet`;
    const only = i.command.kind === "filament_answer" ? "A done or retry is answered only when the print is waiting on the AMS." : "Nothing is changed while a print runs.";
    return { ok: false, noAnswer: false, detail: `${why}. ${only} Nothing was sent.` };
  }
  const locked = lockedFirmwareRefusal(i.model, live.firmware, name);
  if (locked) return { ok: false, noAnswer: false, detail: locked };
  const filamentTemp = i.command.kind === "load_filament" || i.command.kind === "unload_filament" ? i.command.temperature : undefined;
  const heard = await sendAndHear(t, i, cloudCommandPayload(i.command, sequence, filamentTemp), { guarded: true });
  return heard.ok ? { ...heard, detail: `${name} took it.` } : heard;
}

/** Why a heater, filament or motion command is not sent over the cloud to this
 *  firmware, or null. */
export function lockedFirmwareRefusal(model: string, firmware: string | null, name = "The printer"): string | null {
  const gate = cloudStartGate(model, firmware);
  return !gate.allowed && gate.why === "firmware-locked"
    ? `${name} runs ${String(firmware).trim()}, which takes no heating or movement over the Bambu cloud. Use the printer or its supported app for that. Nothing was sent.`
    : null;
}
