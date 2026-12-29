// "Print a file already on the printer's card", over the cloud MQTT the pump
// holds. The file got to the card some other way (the printer's own screen, or
// a local transfer); this only publishes the `project_file` message that starts
// it. The printer is never sent a start unless it is before Bambu's lock and
// not busy, and a start counts only once the printer shows the job; the
// transport is a seam so tests use a fake, never a broker.
import type { CommandResult } from "../../../drivers/types.js";
import { FilamentSourcesSchema, type FilamentSource } from "@cobblr/platform-contract/filament-sources";
import { cloudStartGate } from "./bambu-lock.js";
import { pickPurge, type Filament, type PurgeDecision, type PurgeSource } from "./bambu-purge.js";
import { LOCK_REFUSAL, RUNNING_STATES, nextSequence, sameFile } from "./bambu-report.js";
import { WAITS, waitFor } from "./bambu-hear.js";

/** What the pump knows of one printer right now. */
export interface BambuLiveFacts {
  firmware: string | null;
  gcodeState: string | null;
  subtask?: string | null;
  /** The HMS code of the lock is showing. */
  locked?: boolean;
  /** The print that ended was cancelled by somebody. */
  cancelled?: boolean;
  /** How many status reports have come. */
  reports?: number;
}

export interface BambuAnswer { result: string; reason: string }

export interface BambuTransport {
  publish(connId: string, serial: string, payload: Record<string, unknown>): boolean;
  live(connId: string, serial: string): BambuLiveFacts | null;
  /** Hold a place for the printer's answer to this command; call before publishing. */
  expect(connId: string, serial: string, command: string, sequence: string): () => BambuAnswer | null;
  waits?: typeof WAITS;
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

export function projectFileMessage(sequence: string, file: string, plate = 1, sources: FilamentSource[] = [{ filament: 0, source: "external" }]): Record<string, unknown> {
  // Cobblr cannot read the card from the cloud, so it has no md5 to give. The
  // key is sent empty, which skips the check where the key alone is wanted.
  const name = file.replace(/\.3mf$/i, "");
  return {
    print: {
      sequence_id: sequence,
      command: "project_file",
      param: `Metadata/plate_${plate}.gcode`,
      url: `ftp:///${file}`,
      md5: "",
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
      use_ams: sources.some(source => source.source === "ams"),
      ams_mapping: sources.map(source => source.source === "ams" ? source.unit * 4 + source.tray : 0),
      ams_mapping2: sources.map(source => source.source === "ams" ? { ams_id: source.unit, slot_id: source.tray } : { ams_id: 255, slot_id: 0 }),
      timelapse: false,
    },
  };
}

export interface StartFromCardInput {
  filament_sources?: FilamentSource[];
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

export type CardStartResult = CommandResult & { purge?: PurgeDecision; bedNotClear?: boolean };

const refused = (detail: string): CardStartResult => ({ ok: false, noAnswer: false, detail });

/** Refuses with a plain sentence (ok:false) before anything is published, and
 *  after it waits for the printer to show the job. */
export async function startFromCard(t: BambuTransport, i: StartFromCardInput, sequence = nextSequence()): Promise<CardStartResult> {
  const chosen = FilamentSourcesSchema.safeParse(i.filament_sources ?? []);
  if (!chosen.success) return refused("Choose each file filament source once, with an AMS tray from 0 to 3.");
  const sources = chosen.data.length ? [...chosen.data].sort((a, b) => a.filament - b.filament) : [{ filament: 0, source: "external" } as const];
  if (sources.some((source, index) => source.filament !== index)) return refused("Choose a source for every file filament in file order.");
  if (sources.some(source => source.source === "external") && sources.some(source => source.source === "ams")) return refused("A cloud card start cannot safely mix the external holder and AMS trays. Send the stored file through a bridge that declares ams-slots.");
  const fileError = cardFileError(i.file);
  if (fileError) return refused(fileError);
  const live = t.live(i.connId, i.serial);
  if (!live) return refused("No live cloud stream for this printer, so Cobblr cannot see what it is doing. Try again in a moment.");
  const gate = cloudStartGate(i.model, live.firmware);
  if (!gate.allowed) return refused(gate.message);
  const state = String(live.gcodeState ?? "").toUpperCase();
  if (!START_READY_STATES.includes(state)) {
    return refused(state ? `The printer is busy (${state.toLowerCase()}), so a start was not sent.` : "The printer has not said what it is doing yet, so a start was not sent.");
  }
  if (BED_MAY_BE_FULL_STATES.includes(state) && i.bedClear !== true) {
    return { ...refused(`${i.name || "The printer"} finished a print and its bed may not be empty. Clear the bed, then start again saying it is clear.`), bedNotClear: true };
  }
  const purge = i.filament ? pickPurge(i.filament.previous, i.filament.next) : undefined;
  const waits = t.waits ?? WAITS;
  const now = () => t.live(i.connId, i.serial);
  const lockedBefore = live.locked === true;
  const answer = t.expect(i.connId, i.serial, "project_file", sequence);
  if (!t.publish(i.connId, i.serial, projectFileMessage(sequence, i.file, i.plate ?? 1, sources))) return refused("No live cloud stream for this printer. Nothing was sent.");

  const running = () => {
    const f = now();
    return !!f && RUNNING_STATES.includes(String(f.gcodeState ?? "").toUpperCase()) && sameFile(f.subtask, i.file);
  };
  const failed = () => !!answer() && answer()!.result.toLowerCase() !== "success";
  await waitFor(waits.start, () => running() || failed() || (!lockedBefore && now()?.locked === true));
  let fresh = false;
  if (!running() && !failed() && (lockedBefore || now()?.locked !== true)) {
    const reports = now()?.reports ?? 0;
    t.publish(i.connId, i.serial, { pushing: { sequence_id: nextSequence(), command: "pushall" } });
    fresh = await waitFor(waits.report, () => (now()?.reports ?? 0) > reports);
  }
  const unknown = (detail: string): CardStartResult => ({ ok: false, noAnswer: true, detail });
  if (running()) return { ok: true, ref: sequence, detail: `${i.file} is starting on the printer.${chosen.data.length ? "" : " It will use the external holder."}`, ...(purge ? { purge } : {}) };
  const reply = answer();
  if (now()?.locked === true && !reply) return refused(LOCK_REFUSAL);
  if (reply && reply.result.toLowerCase() !== "success") return refused(`The printer refused the start: ${reply.reason || reply.result}.`);
  if (reply) return unknown("The printer accepted the start but has not shown the print yet. Look at the printer.");
  if (!fresh) return unknown("The start was sent and the printer has not answered. Look at the printer.");
  return refused(`The printer did not start this print: it still reads ${String(now()?.gcodeState ?? "").toLowerCase() || "not printing"} after the start was sent.`);
}
