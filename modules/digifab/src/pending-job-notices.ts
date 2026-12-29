import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { notifyPrint, preparePrintNotices } from "./notify.js";
import { noticeTiming } from "./notice-timing.js";

export function pendingJobNoticesPass(read?: Parameters<typeof narrowSweep>[2]) {
  return narrowSweep({ name: "digifab.pending-job-notices", module: "digifab", everyMs: 30_000,
    visit: async ({ orgId, db: raw }) => {
      const db = raw as Kysely<DigifabDB>;
      const pending = await db.selectFrom("digifab_job_notice_outbox").selectAll().where("delivered_at", "is", null).orderBy(sql`case when notice->>'kind' = 'failed' then 0 else 1 end`).orderBy("created_at").limit(100).execute();
      const prepared = await preparePrintNotices(db, orgId, pending.map((row) => row.notice));
      const delivered: typeof pending = [];
      for (const row of pending) {
        const saved = row.notice;
        try {
          await notifyPrint(orgId, { ...saved, timing: noticeTiming(false, saved.timing.after ? new Date(saved.timing.after) : null, new Date(saved.timing.by)) }, prepared.get(saved.attempt ?? row.job_id));
          delivered.push(row);
        } catch (error) {
          platform().health.notePassFailure("digifab.pending-job-notices", orgId, error);
        }
      }
      if (delivered.length) await db.updateTable("digifab_job_notice_outbox").set({ delivered_at: new Date() }).where("id", "in", delivered.map((row) => row.id)).execute();
    },
  }, async ({ db }) => !!await (db as Kysely<DigifabDB>).selectFrom("digifab_job_notice_outbox").select("job_id").where("delivered_at", "is", null).limit(1).executeTakeFirst(), read);
}

export function registerPendingJobNotices(): void {
  // SAYS-WHY: the job's own history says how it ended; this pass only delivers the saved notice, with its time.
  platform().sweeps.register(pendingJobNoticesPass());
}
