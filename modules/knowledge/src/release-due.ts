// An approved revision takes effect on its day.
//
// Reading a document asks releaseDue first, so the floor never sees yesterday's
// text because a timer was late; the sweep is what makes it happen, and tells
// people, when nobody opens it. Both ask the same question and only one of them
// can answer it: putInForce runs under the entry's lock.

import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { Entry, KnowledgeDB, Revision } from "./db.js";
import { announceReleased, lockEntry, putInForce, workspaceDay, type Db } from "./documents.js";
import { askToRead } from "./notices.js";

/** What follows a release, however it came about. */
export async function released(db: Db, orgId: string, from: string | null, out: { entry: Entry; revision: Revision }): Promise<void> {
  await announceReleased(orgId, out);
  const revisions = await db.selectFrom("knowledge_revisions").selectAll().where("entry_id", "=", out.entry.id).execute();
  await askToRead(db, orgId, from, out.entry, revisions);
}

/** Release every approved revision whose day has come. One indexed read when
 *  none is waiting. */
export async function releaseDue(db: Db, orgId: string, now = new Date()): Promise<number> {
  const waiting = await db.selectFrom("knowledge_revisions").select(["id", "entry_id", "effective_date"]).where("status", "=", "approved").execute();
  if (!waiting.length) return 0;
  const today = await workspaceDay(orgId, now);
  let n = 0;
  for (const w of waiting) {
    if (!w.effective_date || w.effective_date > today) continue;
    const done = await platform().activity.transaction(orgId, db, async (t, log) => {
      const trx = t as unknown as Db;
      const e = await lockEntry(trx, w.entry_id);
      const r = await trx.selectFrom("knowledge_revisions").selectAll().where("id", "=", w.id).where("status", "=", "approved").executeTakeFirst();
      return r ? putInForce(trx, log, { orgId, userId: null }, e, r) : null;
    });
    if (!done) continue; // another reader got there first
    n++;
    void released(db, orgId, null, done).catch((err: unknown) => console.error("[knowledge] released, but not everyone was told:", (err as Error).message));
  }
  return n;
}

export function registerReleaseSweep(): void {
  platform().sweeps.register({
    name: "knowledge.release-due",
    everyMs: 30 * 60_000,
    module: "knowledge",
    // BORN WITH: nothing to set up; a workspace has no approved revision until someone approves one.
    everyWorkspace: "one indexed read of the revisions waiting for their day, only in a workspace that keeps a knowledge base",
    visit: async ({ orgId, db }) => ({ released: await releaseDue(db as Kysely<KnowledgeDB>, orgId) }),
  });
}
