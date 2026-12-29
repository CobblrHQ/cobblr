// The daily look at customers' follow-ups: a note whose day has come and is not done tells the shop once for that day.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { FOLLOW_UP_PASS, remindFollowUps } from "./customer-relationship.js";
import type { SalesDB } from "./db.js";

const HOUR_MS = 3_600_000;

export async function hasFollowUpWork({ db }: { db: unknown }): Promise<boolean> {
  if (await (db as Kysely<SalesDB>).selectFrom("sales_follow_up_deliveries").select("id").where("delivered", "=", false).executeTakeFirst()) return true;
  return !!await (db as Kysely<SalesDB>).selectFrom("sales_customer_notes").select("id")
    .where("follow_up_on", "is not", null).where("follow_up_done_at", "is", null).limit(1).executeTakeFirst();
}

export function registerFollowUpSweep(): void {
  // SAYS-WHY: remindFollowUps in customer-relationship.ts sends the reminder, which names the customer and the note that fell due; it changes no customer record.
  platform().sweeps.register(narrowSweep({
    name: FOLLOW_UP_PASS,
    everyMs: HOUR_MS,
    module: "sales",
    visit: async ({ orgId, db, now }) => {
      try {
        return await remindFollowUps(db as Kysely<SalesDB>, orgId, now);
      } catch (err) {
        // A workspace whose sales migrations have not caught up yet.
        if (!(err as Error).message.includes("does not exist")) throw err;
        return { reminded: 0 };
      }
    },
  }, hasFollowUpWork));
}
