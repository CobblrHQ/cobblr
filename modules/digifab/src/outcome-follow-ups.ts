import { platform, EventPrerequisitePending } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { creditPendingOutput } from "./output-credit.js";

/** Outcome wires may promise the job is ready. The existing output receipt
 * must confirm its stock first, including when recovery delivers the verdict. */
export function registerOutcomeFollowUps(): void {
  // SAYS-WHY: preserves the output receipt's existing stock key and acknowledgment before the saved verdict advances.
  platform().events.on("digifab.job.outcome", "digifab", async (payload, delivery) => {
    if (!delivery) return;
    const p = payload as { orgId?: string; jobId?: string };
    if (!p.orgId || !p.jobId) return;
    try {
      const db = await platform().tenants.getDb(p.orgId) as Kysely<DigifabDB>;
      await creditPendingOutput(db, p.orgId, p.jobId);
      const job = await db.selectFrom("digifab_jobs")
        .select(["linked_build_id", "build_consumed_at", "build_reversed_at", "build_output_deferred", "build_output_at", "outcome_good_qty"])
        .where("id", "=", p.jobId).executeTakeFirst();
      if (job?.linked_build_id && job.build_consumed_at && !job.build_reversed_at && job.build_output_deferred && !job.build_output_at && Number(job.outcome_good_qty) > 0) {
        throw new EventPrerequisitePending("The good output still awaits its stock acknowledgment.");
      }
    } catch (error) {
      if (error instanceof EventPrerequisitePending) throw error;
      throw new EventPrerequisitePending("The finished output's stock acknowledgment could not be checked.", { cause: error });
    }
  });
}
