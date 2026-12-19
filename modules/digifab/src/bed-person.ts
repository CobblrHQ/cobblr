// A person says the bed is clear: the app's button, or an assistant call carrying their words. It moves the bed to Clear ("a person",
// or "a person, via <connection>") and records the newest print's parts as removed by that person unless something already recorded
// them. The parts never make the bed Clear: only this call, or a camera after a removal it watched, does.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { confirmBedClear, readBed, type BedKey, type ClearResult } from "./bed-state.js";
import { printHasPartOutcomes, recordPartOutcomes } from "./part-outcomes.js";

export async function personMarksBedClear(db: Kysely<DigifabDB>, key: BedKey, who: { userId: string | null; byAssistant?: boolean; via?: string | null; pictures?: string[] }): Promise<ClearResult> {
  const before = await readBed(db, key);
  const said = await confirmBedClear(db, key, {
    by: who.byAssistant ? "person_via_assistant" : "person", userId: who.userId,
    via: who.byAssistant ? who.via ?? "assistant" : null, pictures: who.pictures,
  });
  if (said.ok && said.applied && before.print_ref) {
    const ref = { jobId: before.print_kind === "job" ? before.print_ref : null, observedPrintId: before.print_kind === "observed" ? before.print_ref : null };
    if (!(await printHasPartOutcomes(db, ref))) {
      await recordPartOutcomes(db, { ...ref, ...key }, { wholePlate: "removed", by: { kind: who.byAssistant ? "assistant" : "person", userId: who.userId, via: who.byAssistant ? who.via ?? "assistant" : null }, pictures: who.pictures });
    }
  }
  return said;
}
