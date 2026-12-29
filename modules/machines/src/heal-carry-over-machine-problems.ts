// Carry a problem note kept in a machine's metadata onto the engine's own record of a machine's problem.
//
// DONE WHEN: no machines_machines row holds a metadata.problem, whatever its date. Check with, per workspace:
//   select count(*) from machines_machines where metadata ? 'problem';
// Every note is carried, not only the ones dated before the merge: the metadata key is refused at write
// only from the update on, and a self-hosted server updates whenever its owner does, so a note written on
// the old engine after the merge and before the update must still reach the new record. One open problem
// per machine makes a second pass harmless (the row exists already, the note is only stripped).
// /healthz reports the count (noteHealShim, through registerHealPass). A problem a person left open
// is an open machines_problems row afterwards, with the words, the start and the name it had;
// one already carried (or a machine that has an open problem of its own) is left as it is.
//
// BORN WITH: the metadata key is refused at write now (problemWriteRefusal in api/machine-fields.ts),
// so a machine made or edited from now on can only hold a problem through machines:report-problem.
//
// WHY IT EXISTS: A shop-floor client kept { note, by, at } in the machine's metadata, where no other module
// could read it: a job on a machine that was down started anyway. The note is words and a time;
// nothing else it held (it had no history) is invented.

import { sql, type Kysely } from "kysely";
import { registerHealPass } from "@cobblr/platform-contract/heal-pass";
import type { MachinesDB } from "./db.js";

interface Legacy {
  id: string;
  problem: { note?: unknown; by?: unknown; at?: unknown };
}

/** The carried row, or null when the note is not a note a person wrote (no words). */
export function legacyProblem(l: Legacy, fallback: Date): { words: string; since: Date; by: string | null } | null {
  const words = typeof l.problem.note === "string" ? l.problem.note.trim().slice(0, 500) : "";
  if (!words) return null;
  const at = typeof l.problem.at === "string" ? new Date(l.problem.at) : null;
  const by = typeof l.problem.by === "string" && l.problem.by.trim() ? l.problem.by.trim().slice(0, 120) : null;
  return { words, since: at && !Number.isNaN(at.getTime()) ? at : fallback, by };
}

/** Heal one workspace; answers how many problems it carried over. */
export async function carryOverMachineProblems(db: Kysely<MachinesDB>, since: Date): Promise<number> {
  const rows = await sql<{ id: string; problem: Legacy["problem"] }>`
    select id, metadata -> 'problem' as problem
      from machines_machines
     where jsonb_typeof(metadata -> 'problem') = 'object'
     limit 500`.execute(db);
  let carried = 0;
  for (const r of rows.rows) {
    const p = legacyProblem(r, since);
    await db.transaction().execute(async (trx) => {
      if (p) {
        const made = await trx
          .insertInto("machines_problems")
          .values({ machine_id: r.id, words: p.words, since: p.since, reported_by: null, reported_by_name: p.by, carried_from: "metadata.problem" })
          .onConflict((oc) => oc.column("machine_id").where("cleared_at", "is", null).doNothing())
          .returning("id")
          .executeTakeFirst();
        if (made) carried++;
      }
      // Whether carried, already open on the engine, or not words at all: the second copy goes, so nothing says "down" twice.
      await sql`update machines_machines set metadata = metadata - 'problem' where id = ${r.id}`.execute(trx);
    });
  }
  return carried;
}

export function registerCarryOverMachineProblems(): void {
  // SAYS-WHY: no value changes. The same words, start and reporter move into the machine's problem history, whose carried_from names where they were.
  registerHealPass({
    name: "machines.carry-over-machine-problems",
    since: "2026-12-22T22:00:00Z",
    shim: "modules/machines/src/heal-carry-over-machine-problems.ts",
    module: "machines",
    visit: async ({ db, since }) => {
      const n = await carryOverMachineProblems(db as Kysely<MachinesDB>, since);
      if (n) console.log(`[machines] carried over ${n} machine problem${n === 1 ? "" : "s"} from the metadata`);
      return n;
    },
  });
}
