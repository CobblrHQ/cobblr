// "Last good print": the moment a machine's last print was judged good, when
// its bed was cleared. A read of dated entries filters from it.

import { platform } from "@cobblr/platform-contract";
import { registerRecordMoment } from "@cobblr/platform-contract/record-moments";
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";

export async function lastGoodPrintAt(orgId: string, machineId: string): Promise<Date | null> {
  const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
  const job = await db
    .selectFrom("digifab_jobs")
    .select("outcome_at")
    .where("linked_machine_id", "=", machineId)
    .where("outcome", "=", "good")
    .where("outcome_at", "is not", null)
    .orderBy("outcome_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return job?.outcome_at ? new Date(job.outcome_at) : null;
}

export function registerLastGoodPrint(): void {
  registerRecordMoment({ id: "digifab:last-good-print", kind: "machines:machine", label: "Last good print", at: lastGoodPrintAt });
}
