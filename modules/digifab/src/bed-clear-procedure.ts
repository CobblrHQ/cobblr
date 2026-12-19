// "Clear this bed": one driver-side capability. The cooling, the removal moves and the camera check sit behind it; Cobblr
// records the answer. It moves a machine, so it runs on its own only where the printer's removal switch is on (per printer,
// off by default, turned on only by a person in the app). With the switch off the bed waits for a person.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import type { MachineDriver } from "./drivers/types.js";
import { confirmBedClear, readBed, removalEnabled, setBedSubStatus, type BedKey } from "./bed-state.js";
import { printHasPartOutcomes, recordPartOutcomes } from "./part-outcomes.js";

type Db = Kysely<DigifabDB>;

export type ClearThisBedOutcome =
  | { ran: false; code: "removal_off" | "not_needs_clearing" | "no_procedure"; message: string }
  | { ran: true; result: "clear" | "needs_a_person"; message: string };

export async function clearThisBed(db: Db, key: BedKey, driver: Pick<MachineDriver, "clearBed"> | null): Promise<ClearThisBedOutcome> {
  if (!(await removalEnabled(db, key))) {
    await setBedSubStatus(db, key, "waiting for a person");
    return { ran: false, code: "removal_off", message: "This printer's removal switch is off, so its bed waits for a person. A person turns the switch on in the app." };
  }
  const bed = await readBed(db, key);
  if (bed.state !== "needs_clearing") return { ran: false, code: "not_needs_clearing", message: bed.state === "printing" ? "A print is on this bed." : "This bed is already clear." };
  if (!driver?.clearBed) {
    await setBedSubStatus(db, key, "waiting for a person");
    return { ran: false, code: "no_procedure", message: "This printer has no removal procedure, so its bed waits for a person." };
  }
  await setBedSubStatus(db, key, "removing");
  let answer;
  try {
    answer = await driver.clearBed(key.deviceId, { printRef: bed.print_ref });
  } catch (e) {
    await setBedSubStatus(db, key, `removal failed: ${e instanceof Error ? e.message : "the printer did not answer"}`.slice(0, 200));
    return { ran: true, result: "needs_a_person", message: "The removal did not finish. A person needs to look." };
  }
  if (answer.parts?.length) {
    await recordPartOutcomes(db, { jobId: bed.print_kind === "job" ? bed.print_ref : null, observedPrintId: bed.print_kind === "observed" ? bed.print_ref : null, connectionId: key.connectionId, deviceId: key.deviceId },
      { parts: answer.parts, by: { kind: "sweep" }, pictures: answer.pictures });
  }
  if (answer.result === "clear") {
    const c = await confirmBedClear(db, key, { by: "camera", removalWatched: answer.removalWatched, pictures: answer.pictures });
    if (c.ok) {
      await recordWholePlateRemoved(db, key, bed, answer.pictures);
      return { ran: true, result: "clear", message: "The camera watched the parts come off and the bed is clear." };
    }
    return { ran: true, result: "needs_a_person", message: c.message };
  }
  await setBedSubStatus(db, key, answer.subStatus ?? (answer.result === "unsure" ? "camera unsure" : "removal failed"));
  return { ran: true, result: "needs_a_person", message: answer.result === "unsure" ? "The camera is not sure. A person needs to look." : "The removal did not finish. A person needs to look." };
}

async function recordWholePlateRemoved(db: Db, key: BedKey, bed: { print_ref: string | null; print_kind: "job" | "observed" | null }, pictures?: string[]): Promise<void> {
  const ref = { jobId: bed.print_kind === "job" ? bed.print_ref : null, observedPrintId: bed.print_kind === "observed" ? bed.print_ref : null };
  if (await printHasPartOutcomes(db, ref)) return;
  await recordPartOutcomes(db, { ...ref, connectionId: key.connectionId, deviceId: key.deviceId }, { wholePlate: "removed", by: { kind: "camera" }, pictures });
}

/** A print just ended: clear the bed on its own where the removal switch is on, and do nothing at all where it is off.
 *  Never throws: a failed removal leaves the bed waiting for a person. */
export async function autoClearWhereEnabled(db: Db, key: BedKey, buildDriver: () => Promise<Pick<MachineDriver, "clearBed"> | null>): Promise<void> {
  try {
    if (!(await removalEnabled(db, key))) return;
    await clearThisBed(db, key, await buildDriver());
  } catch {
    /* the bed keeps waiting for a person */
  }
}
