// "Print a file already on the printer's card", over the cloud MQTT the pump
// holds. The file got to the card some other way (the printer's own screen, or
// a local transfer); this only publishes the `project_file` message that starts
// it. The printer is never sent a start unless it is before Bambu's lock and
// not busy; the transport is a seam so tests use a fake, never a broker.
import type { CommandResult } from "../../../drivers/types.js";
import { cloudStartGate } from "./bambu-lock.js";
import { pickPurge, type Filament, type PurgeDecision, type PurgeSource } from "./bambu-purge.js";

/** What the pump knows of one printer right now. */
export interface BambuLiveFacts { firmware: string | null; gcodeState: string | null }

export interface BambuTransport {
  publish(connId: string, serial: string, payload: Record<string, unknown>): boolean;
  live(connId: string, serial: string): BambuLiveFacts | null;
}

/** The printer states a start may be sent in: not printing, paused, preparing or
 *  mid-anything. */
export const START_READY_STATES: readonly string[] = ["IDLE", "FINISH", "FAILED"];
/** A printer that finished or failed a print may still have the last part on the
 *  bed; a start then drives the nozzle into it. Those states need the bed said to be clear. */
export const BED_MAY_BE_FULL_STATES: readonly string[] = ["FINISH", "FAILED"];

const CARD_FILE = /^[A-Za-z0-9][A-Za-z0-9 _.()+-]{0,98}\.3mf$/i;

export function cardFileError(file: string): string | null {
  if (!CARD_FILE.test(file) || file.includes("..")) return "Name the file as it is on the printer's card: a .3mf name, with no folder.";
  return null;
}

export function projectFileMessage(sequence: string, file: string, plate = 1): Record<string, unknown> {
  const name = file.replace(/\.3mf$/i, "");
  return {
    print: {
      sequence_id: sequence,
      command: "project_file",
      param: `Metadata/plate_${plate}.gcode`,
      url: `ftp:///${file}`,
      subtask_name: name,
      project_id: "0",
      profile_id: "0",
      task_id: "0",
      subtask_id: "0",
      bed_type: "auto",
      bed_leveling: true,
      flow_cali: false,
      vibration_cali: true,
      layer_inspect: false,
      use_ams: false,
      ams_mapping: [0],
      timelapse: false,
    },
  };
}

export interface StartFromCardInput {
  connId: string;
  serial: string;
  model: string;
  file: string;
  plate?: number;
  /** The printer's name, for the sentence that refuses. */
  name?: string;
  /** Someone said the bed is clear, or Cobblr has a bed-clear verdict recorded after the last print. */
  bedClear?: boolean;
  /** Optional: what was last on the printer and what the file uses, to say how much to purge. */
  filament?: { previous: Partial<Record<PurgeSource, Filament | null>>; next: Filament | null };
}

/** Refuses with a plain sentence (ok:false) before anything is published. */
export function startFromCard(t: BambuTransport, i: StartFromCardInput, sequence = String(Date.now() % 100000)): CommandResult & { purge?: PurgeDecision } {
  const fileError = cardFileError(i.file);
  if (fileError) return { ok: false, detail: fileError };
  const live = t.live(i.connId, i.serial);
  if (!live) return { ok: false, detail: "No live cloud stream for this printer, so Cobblr cannot see what it is doing. Try again in a moment." };
  const gate = cloudStartGate(i.model, live.firmware);
  if (!gate.allowed) return { ok: false, detail: gate.message };
  const state = String(live.gcodeState ?? "").toUpperCase();
  if (!START_READY_STATES.includes(state)) {
    return { ok: false, detail: state ? `The printer is busy (${state.toLowerCase()}), so a start was not sent.` : "The printer has not said what it is doing yet, so a start was not sent." };
  }
  if (BED_MAY_BE_FULL_STATES.includes(state) && i.bedClear !== true) {
    return { ok: false, detail: `${i.name || "The printer"} finished a print and its bed may not be empty. Clear the bed, then start again saying it is clear.` };
  }
  const purge = i.filament ? pickPurge(i.filament.previous, i.filament.next) : undefined;
  const sent = t.publish(i.connId, i.serial, projectFileMessage(sequence, i.file, i.plate ?? 1));
  if (!sent) return { ok: false, detail: "No live cloud stream for this printer. Nothing was sent." };
  return { ok: true, ref: sequence, detail: `Start sent for ${i.file}. The printer decides whether to obey; watch it.`, ...(purge ? { purge } : {}) };
}
