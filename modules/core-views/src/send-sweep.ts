// The pass that sends the reports that have come due, on the kernel's walk.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { CoreViewsDB } from "./db.js";
import { sendDueReports } from "./send-report.js";

export const SEND_PASS = "core-views.send-reports";

export function registerReportSends(): void {
  // SAYS-WHY: send-report.ts keeps each send, its time and whether it arrived on the schedule a person set.
  platform().sweeps.register(
    narrowSweep(
      {
        name: SEND_PASS,
        everyMs: 15 * 60_000,
        module: "core-views",
        visit: async ({ orgId, db, now }) => {
          await sendDueReports(orgId, db as Kysely<CoreViewsDB>, now);
        },
      },
      // A workspace with any schedule is looked at every round: a time coming
      // due changes nothing a write fingerprint could see.
      async ({ db }) => !!(await (db as Kysely<CoreViewsDB>).selectFrom("core_views_sends").select("id").limit(1).executeTakeFirst()),
    ),
  );
}
