// An approved change takes effect on its day. Whatever starts or lists work
// asks releaseDue first, so nobody builds yesterday's revision because a timer
// was late; the sweep is what releases it when nobody asks.

import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "./db.js";
import { announceReleased, release } from "./changes.js";
import { workspaceDay, type Db } from "./revisions.js";

/** Release every approved change whose day has come. One indexed read when none waits. */
export async function releaseDue(db: Db, orgId: string, now = new Date()): Promise<number> {
  const waiting = await db.selectFrom("builds_changes").select(["id", "effective_date"]).where("status", "=", "approved").execute();
  if (!waiting.length) return 0;
  const today = await workspaceDay(orgId, now);
  let n = 0;
  for (const w of waiting) {
    if (!w.effective_date || w.effective_date > today) continue;
    const done = await platform().activity.transaction(orgId, db, async (t, log) => {
      const trx = t as unknown as Db;
      const c = await trx.selectFrom("builds_changes").selectAll().where("id", "=", w.id).where("status", "=", "approved").forUpdate().executeTakeFirst();
      return c ? release(trx, log, { orgId, userId: null }, c) : null;
    });
    if (!done) continue; // another reader got there first
    n++;
    await announceReleased(orgId, done);
  }
  return n;
}

export function registerChangeSweep(): void {
  platform().sweeps.register({
    name: "builds.release-due",
    everyMs: 30 * 60_000,
    module: "builds",
    // BORN WITH: nothing to set up; a workspace has no approved change until someone approves one.
    everyWorkspace: "one indexed read of the changes waiting for their day, only in a workspace that keeps builds",
    visit: async ({ orgId, db }) => ({ released: await releaseDue(db as Kysely<BuildsDB>, orgId) }),
  });
}
