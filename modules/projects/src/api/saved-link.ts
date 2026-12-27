import { canonicalLink } from "@cobblr/platform-contract/link-key";
import { sql, type Kysely } from "kysely";
import type { ProjectsDB } from "../db.js";

/** The record in this table whose own link is this page. The link on the record is what counts: one whose link somebody
 *  changed or cleared no longer stands for the page it was saved from. */
export async function findSavedLink(db: Kysely<ProjectsDB>, instance: string, link: string, field: string) {
  const key = canonicalLink(link);
  const linked = await db.selectFrom("projects_projects").select(["id", sql<string | null>`metadata->>${field}`.as("link")]).where("instance", "=", instance).orderBy("created_at", "asc").execute();
  const known = linked.find((row) => {
    try { return !!row.link && canonicalLink(row.link) === key; } catch { return false; }
  });
  return known && db.selectFrom("projects_projects").selectAll().where("id", "=", known.id).executeTakeFirst();
}

/** Two people saving one page: the second waits here until the first one's record is committed, and finds it.
 *  The caller keeps the transaction open until then. */
export async function reuseSavedLink(db: Kysely<ProjectsDB>, instance: string, link: string, field: string, orgId: string) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([orgId, instance, canonicalLink(link)])}, 0))`.execute(db);
  return findSavedLink(db, instance, link, field);
}
