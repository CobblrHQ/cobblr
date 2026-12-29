// Which recipe of a part is the one in use, and what may still change.
//
// A part under revision control has one released revision; each revision has its
// own recipe (a builds_builds row). Everything that starts work asks here first.
// The database holds the hard rules (0021_item_revisions.sql); this says them to
// a person before they are met.

import { ActionRefusal, platform } from "@cobblr/platform-contract";
import { dayIn, isRealDay, type Day } from "@cobblr/platform-contract/day";
import { sql, type Kysely } from "kysely";
import type { BuildsDB, ItemRevision } from "./db.js";

export type Db = Kysely<BuildsDB>;
export const OPEN_REVISION = ["draft", "in_review", "approved"] as const;

export async function workspaceDay(orgId: string, now = new Date()): Promise<Day> {
  return dayIn(now, (await platform().orgs.get(orgId))?.time_zone);
}

export function askedDay(v: unknown): Day | null {
  if (v === undefined || v === null || v === "") return null;
  const d = typeof v === "string" ? v.trim().slice(0, 10) : v;
  if (!isRealDay(d)) throw new ActionRefusal("The effective date has to be a day, like 2027-01-15.");
  return d;
}

/** The revision a recipe belongs to, or null for a part nobody controls. */
export async function revisionOf(db: Db, buildId: string): Promise<ItemRevision | null> {
  return (await db.selectFrom("builds_item_revisions as r").innerJoin("builds_builds as b", "b.item_revision_id", "r.id").selectAll("r").where("b.id", "=", buildId).executeTakeFirst()) ?? null;
}

export async function releasedRevision(db: Db, partId: string): Promise<ItemRevision | null> {
  return (await db.selectFrom("builds_item_revisions").selectAll().where("part_id", "=", partId).where("status", "=", "released").executeTakeFirst()) ?? null;
}

/** Of recipes sharing a name, the one a person means: the draft being worked on
 *  when there is one, then the one in use. Null when that leaves more than one. */
export async function meantByName<T extends { id: string }>(db: Db, rows: readonly T[]): Promise<T | null> {
  if (rows.length < 2) return rows[0] ?? null;
  const of = await db.selectFrom("builds_builds as b").leftJoin("builds_item_revisions as r", "r.id", "b.item_revision_id").select(["b.id as id", "r.status as status"]).where("b.id", "in", rows.map((r) => r.id)).execute();
  for (const status of ["draft", "released"]) {
    const hit = of.filter((o) => o.status === status);
    if (hit.length === 1 && of.every((o) => o.status)) return rows.find((r) => r.id === hit[0]!.id)!;
  }
  return null;
}

/** Before a recipe's lines or steps change: a draft's may, nothing later. */
export async function refuseIfLocked(db: Db, buildId: string): Promise<void> {
  const r = await revisionOf(db, buildId);
  if (!r || r.status === "draft") return;
  if (r.status === "released") throw new ActionRefusal(`Revision ${r.rev} of ${r.part_name} is released, so its recipe cannot change. Ask for a change to it.`);
  if (r.status === "obsolete") throw new ActionRefusal(`Revision ${r.rev} of ${r.part_name} is obsolete. Its recipe is kept as it was.`);
  throw new ActionRefusal(`Revision ${r.rev} of ${r.part_name} was sent for approval. Take its change back to work on it.`);
}

/** Whether a build's recipe is one nobody may change now. */
export async function isLocked(db: Db, buildId: string): Promise<boolean> {
  const r = await revisionOf(db, buildId);
  return !!r && r.status !== "draft";
}

/** Before a person plans or makes one. An old revision may still finish the
 *  jobs planned to it; nothing new starts on it, or on one nobody approved.
 *  planning refuses obsolete revisions; finishing lets an already released job
 *  start its remaining operations after its revision becomes obsolete. */
async function checkInUse(db: Db, buildId: string, o: { planning?: boolean; finishing?: boolean } = {}): Promise<void> {
  const r = await revisionOf(db, buildId);
  if (!r || r.status === "released" || (o.finishing && r.status === "obsolete")) return;
  const now = await releasedRevision(db, r.part_id);
  if (r.status !== "obsolete") throw new ActionRefusal(`Revision ${r.rev} of ${r.part_name} is not released yet.${now ? ` Revision ${now.rev} is the one in use.` : ""}`);
  if (!o.planning && (await db.selectFrom("builds_planned").select("id").where("build_id", "=", buildId).where("status", "=", "planned").executeTakeFirst())) return;
  throw new ActionRefusal(`Revision ${r.rev} of ${r.part_name} is obsolete.${now ? ` Make it to revision ${now.rev}.` : ""}`);
}

/** The revision a new recipe for a part joins: none for a part nobody controls,
 *  the draft when one is being worked on, and otherwise refused. */
export async function revisionForRecipe(db: Db, partId: string | null): Promise<string | null> {
  if (!partId) return null;
  const all = await db.selectFrom("builds_item_revisions").select(["id", "status", "part_name"]).where("part_id", "=", partId).execute();
  if (!all.length) return null;
  const draft = all.find((r) => r.status === "draft");
  if (draft) return draft.id;
  throw new ActionRefusal(`${all[0]!.part_name} is under revision control. Ask for a change to it, and add the recipe to the next revision.`);
}

/** For lines naming a recipe that has since been replaced: the recipe in use
 *  now. Revisions of a part are interchangeable, so an assembly takes the
 *  current one and nobody edits every parent when a bracket goes to B. */
export async function recipesInUse(db: Db, buildIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!buildIds.length) return out;
  const rows = await db
    .selectFrom("builds_builds as o")
    .innerJoin("builds_item_revisions as r", "r.id", "o.item_revision_id")
    .select(["o.id as id"])
    .select(
      sql<string | null>`(select n.id from builds_builds n join builds_item_revisions nr on nr.id = n.item_revision_id
        where nr.part_id = r.part_id and nr.status = 'released'
        order by (coalesce(n.same_recipe_as, n.id) = coalesce(o.same_recipe_as, o.id)) desc, n.created_at desc limit 1)`.as("now"),
    )
    .where("r.status", "=", "obsolete")
    .where("o.id", "in", [...new Set(buildIds)])
    .execute();
  for (const r of rows) if (r.now) out.set(r.id, r.now);
  return out;
}

/** A recipe copied for the next revision: its lines and its steps, none of them
 *  started. A step that names a job is that job's own and stays with it. Copied
 *  by the database column for column, so a column another change adds to either
 *  table comes along. */
export async function copyRecipe(trx: Db, buildId: string, revisionId: string): Promise<string> {
  const { id } = (
    await sql<{ id: string }>`
      insert into builds_builds
      select (jsonb_populate_record(null::builds_builds, to_jsonb(b) || jsonb_build_object(
        'id', gen_random_uuid(), 'item_revision_id', ${revisionId}::uuid, 'same_recipe_as', coalesce(b.same_recipe_as, b.id), 'created_at', now(), 'updated_at', now()))).*
      from builds_builds b where b.id = ${buildId}::uuid returning id`.execute(trx)
  ).rows[0]!;
  await sql`
    insert into builds_components
    select (jsonb_populate_record(null::builds_components, to_jsonb(c) || jsonb_build_object('id', gen_random_uuid(), 'build_id', ${id}::uuid))).*
    from builds_components c where c.build_id = ${buildId}::uuid`.execute(trx);
  await sql`
    insert into builds_operations
    select (jsonb_populate_record(null::builds_operations, to_jsonb(o) || jsonb_build_object(
      'id', gen_random_uuid(), 'build_id', ${id}::uuid, 'status', 'todo', 'created_at', now(), 'updated_at', now()))).*
    from builds_operations o where o.build_id = ${buildId}::uuid and (to_jsonb(o) ->> 'planned_id') is null`.execute(trx);
  return id;
}

export async function refuseUnlessInUse(db: Db, buildId: string, o: { planning?: boolean; finishing?: boolean } = {}): Promise<void> {
  const refusal = await platform().recordAccess.enforcingRead(null, db, async (systemDb) => {
    try { await checkInUse(systemDb as Db, buildId, o); return null; }
    catch (error) {
      if (error instanceof ActionRefusal) return error;
      throw error;
    }
  });
  if (!refusal) return;
  const hidden = await platform().recordAccess.unreadableFields();
  if (!["rev", "part_name", "status"].some((field) => hidden.has(field)) && await revisionOf(db, buildId)) {
    await checkInUse(db, buildId, o);
  }
  throw new ActionRefusal("This revision is not available for this work. Ask someone allowed to review released revisions.");
}
