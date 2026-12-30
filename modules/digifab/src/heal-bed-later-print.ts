// DONE WHEN: no bed on prod, staging or dev waits to be cleared of a print while a later observed print of the same printer
// has ended (#10065). A settled workspace is one read of its dirty beds that changes nothing.
// BORN WITH: observedPrintStarted / recordPrintEnded (bed-state.ts), which move the bed to a later print as it is reported, so a
// printer set up now cannot get into this state.
//
// A print started at the printer on a bed still waiting to be cleared used to leave the bed on the old print, and its end was
// dropped. A print still running takes the bed on the watcher's next round (outside-watch.ts); this pass is for one that had
// already ended: the bed reports it, through the same rule a live report goes through.
import type { Kysely } from "kysely";
import { registerHealPass } from "@cobblr/platform-contract/heal-pass";
import { recordPrintEnded } from "./bed-state.js";
import type { DigifabDB } from "./db.js";

// SAYS-WHY: the bed names the later print it now waits on, which is the whole of the change.
export async function healBedLaterPrint(db: Kysely<DigifabDB>, since: Date): Promise<number> {
  const dirty = await db.selectFrom("digifab_bed_state").select(["connection_id", "remote_device_id"]).where("state", "=", "needs_clearing").execute();
  let n = 0;
  for (const bed of dirty) {
    const last = await db.selectFrom("digifab_observed_prints").select(["id", "status", "started_at", "created_at", "ended_at"])
      .where("connection_id", "=", bed.connection_id).where("serial", "=", bed.remote_device_id).where("ended_at", "is not", null).where("created_at", "<", since)
      .orderBy("ended_at", "desc").limit(1).executeTakeFirst();
    if (!last || !["completed", "failed", "cancelled"].includes(last.status)) continue;
    const d = await recordPrintEnded(db, { connectionId: bed.connection_id, deviceId: bed.remote_device_id }, {
      printRef: last.id, printKind: "observed", startedAt: last.started_at ?? last.created_at, endedAt: last.ended_at,
      how: last.status === "cancelled" ? "cancelled" : last.status === "failed" ? "failed" : "finished",
    });
    if (d.applied) n += 1;
  }
  return n;
}

export function registerBedLaterPrintHeal(): void {
  registerHealPass({
    name: "digifab.heal-bed-later-print",
    since: "2026-12-31T00:00:00Z",
    shim: "modules/digifab/src/heal-bed-later-print.ts",
    module: "digifab",
    visit: ({ db, since }) => healBedLaterPrint(db as Kysely<DigifabDB>, since),
  });
}
