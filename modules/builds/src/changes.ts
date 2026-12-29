// A change order's life: asked for, worked on, approved, released.
//
//   requested -> in_work -> in_review -> released
//        \-> declined  ^---- back ----/   \-> approved (waiting for its day)
//
// Accepting a change drafts the next revision of every part it covers, recipe
// and all. Releasing it puts all of them in use in one transaction.

import { ActionRefusal, countOf, platform } from "@cobblr/platform-contract";
import { normaliseActionResult } from "@cobblr/platform-contract/action-result";
import { FIRST_REVISION, freeRevisionLabel } from "@cobblr/platform-contract/revision-label";
import { dayLabel, type Day } from "@cobblr/platform-contract/day";
import { sql } from "kysely";
import type { Change, DocumentCopy, ItemRevision } from "./db.js";
import { askedDay, copyRecipe, OPEN_REVISION, recipesInUse, workspaceDay, type Db } from "./revisions.js";

type Log = Parameters<Parameters<ReturnType<typeof platform>["activity"]["transaction"]>[2]>[1];
export interface Who {
  orgId: string;
  userId: string | null;
}

/** A routing planned for one job (routing.ts) is not the part's own recipe, so it is no revision's. */
const PARTS_OWN = sql<boolean>`metadata -> 'made_for' is null`;

export const changeName = (c: Pick<Change, "number" | "title">) => `Change ${c.number}, ${c.title}`;
const changeRef = (id: string) => ({ module: "builds", entityType: "change", entityId: id });
const revisionRef = (id: string) => ({ module: "builds", entityType: "item-revision", entityId: id });
const run = <T>(who: Who, db: Db, work: (trx: Db, log: Log) => Promise<T>) => platform().activity.transaction(who.orgId, db, (t, log) => work(t as unknown as Db, log));

/** Every change to a part's revisions takes this lock first, so two people
 *  releasing or drafting it at once are one after the other. */
const lockPart = (trx: Db, partId: string) => sql`select pg_advisory_xact_lock(hashtext('builds_item_revisions'), hashtext(${partId}))`.execute(trx);

async function lockChange(trx: Db, id: string): Promise<Change> {
  const c = await trx.selectFrom("builds_changes").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
  if (!c) throw new ActionRefusal("That change is not here any more.");
  return c;
}

async function partNamed(orgId: string, partId: string): Promise<{ id: string; name: string }> {
  const p = await platform().entities.lookup(orgId, "inventory:part", partId).catch(() => null);
  if (!p) throw new ActionRefusal("That part is not here.");
  return { id: p.id, name: p.title };
}

/** Put a part under revision control as it is made today. */
export async function startRevisions(db: Db, who: Who, partId: string, o: { rev?: string | null; effective?: unknown }): Promise<ItemRevision> {
  const part = await partNamed(who.orgId, partId);
  const today = await workspaceDay(who.orgId);
  const since = askedDay(o.effective) ?? today;
  if (since > today) throw new ActionRefusal("What is made today cannot start on a later day. Leave the date out, or give the day it came into use.");
  return run(who, db, async (trx, log) => {
    await lockPart(trx, part.id);
    const has = await trx.selectFrom("builds_item_revisions").select("rev").where("part_id", "=", part.id).executeTakeFirst();
    if (has) throw new ActionRefusal(`${part.name} is already under revision control.`);
    const recipes = await trx.selectFrom("builds_builds").select(["id", "metadata"]).where("output_part_id", "=", part.id).where(PARTS_OWN).forUpdate().execute();
    if (recipes.some((b) => (b.metadata as { assembly?: unknown } | null)?.assembly)) throw new ActionRefusal(`${part.name} is a board, and its revisions come from its board files.`);
    // check-then-insert: lockPart holds the part for the whole transaction.
    const r = await trx
      .insertInto("builds_item_revisions")
      .values({ part_id: part.id, part_name: part.name, seq: 1, rev: o.rev?.trim() || FIRST_REVISION, status: "released", effective_date: since, released_at: new Date(), created_by: who.userId, notes: null, change_id: null, obsoleted_at: null })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (recipes.length) {
      const ids = recipes.map((b) => b.id);
      await trx.updateTable("builds_builds").set({ item_revision_id: r.id }).where("id", "in", ids).execute();
      await trx.updateTable("builds_planned").set({ item_revision_id: r.id, item_rev: r.rev }).where("build_id", "in", ids).where("status", "=", "planned").execute();
    }
    await log({ orgId: who.orgId, userId: who.userId, action: "item_revisions_started", ref: revisionRef(r.id), diff: { name: part.name, rev: r.rev } });
    return r;
  });
}

/** Ask for a change to a part. Anybody may; nothing about the part moves yet. */
export async function requestChange(db: Db, who: Who, partId: string, o: { title: string; reason: string | null }): Promise<Change> {
  const part = await partNamed(who.orgId, partId);
  return run(who, db, async (trx, log) => {
    const c = await trx
      .insertInto("builds_changes")
      .values({ title: o.title, reason: o.reason, requested_by: who.userId, effective_date: null, stock_note: null, asked_person: null, accepted_by: null, accepted_at: null, submitted_by: null, submitted_at: null, approved_by: null, approved_at: null, decision_note: null, released_at: null })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx.insertInto("builds_change_items").values({ change_id: c.id, part_id: part.id, part_name: part.name, from_revision_id: null, to_revision_id: null }).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "change_created", ref: changeRef(c.id), diff: { name: changeName(c), part: part.name } });
    return c;
  });
}

/** Draft the next revision of a part for a change, from the one in use. */
async function draftRevision(trx: Db, who: Who, change: Change, part: { id: string; name: string }): Promise<{ from: ItemRevision | null; to: ItemRevision; copied: Array<{ from: string; to: string }> }> {
  await lockPart(trx, part.id);
  const all = await trx.selectFrom("builds_item_revisions").selectAll().where("part_id", "=", part.id).orderBy("seq", "desc").execute();
  const open = all.find((r) => (OPEN_REVISION as readonly string[]).includes(r.status));
  if (open) {
    const other = open.change_id ? await trx.selectFrom("builds_changes").select(["number", "title"]).where("id", "=", open.change_id).executeTakeFirst() : null;
    throw new ActionRefusal(`Revision ${open.rev} of ${part.name} is already being worked on${other ? ` in ${changeName(other)}` : ""}.`);
  }
  const from = all.find((r) => r.status === "released") ?? null;
  const recipes = from ? await trx.selectFrom("builds_builds").select("id").where("item_revision_id", "=", from.id).orderBy("created_at").execute() : [];
  if (!from && !all.length && (await trx.selectFrom("builds_builds").select("id").where("output_part_id", "=", part.id).where(PARTS_OWN).executeTakeFirst())) throw new ActionRefusal(`${part.name} is not under revision control yet. Put it under control first, so what is made today is its first revision.`);
  // check-then-insert: lockPart holds the part for the whole transaction.
  const to = await trx
    .insertInto("builds_item_revisions")
    .values({ part_id: part.id, part_name: part.name, seq: (all[0]?.seq ?? 0) + 1, rev: freeRevisionLabel(all[0]?.rev ?? null, all.map((r) => r.rev)), notes: null, links: JSON.stringify(from?.links ?? []), effective_date: null, change_id: change.id, created_by: who.userId, released_at: null, obsoleted_at: null })
    .returningAll()
    .executeTakeFirstOrThrow();
  const copied: Array<{ from: string; to: string }> = [];
  for (const b of recipes) copied.push({ from: b.id, to: await copyRecipe(trx, b.id, to.id) });
  return { from, to, copied };
}

const pendingDocuments = (c: Change): DocumentCopy[] => c.document_copies;

/** Keep the intent with the drafts. Retrying an attachment is idempotent. */
async function carryDocuments(trx: Db, who: Who, c: Change): Promise<void> {
  const copies = pendingDocuments(c);
  if (!copies.length) return;
  const ask = async (actionId: string, id: string, args: Record<string, unknown>) => normaliseActionResult(await platform().actions.invoke(
    actionId, {
      orgId: who.orgId,
      userId: who.userId,
      entity: { kind: "builds:build", id },
      event: { name: "builds.change.accepted", payload: {}, actor: { user_id: who.userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "event" },
      args,
    }), actionId,
  ) as { ok: boolean; code?: string; data?: { documents?: Array<{ entry_id: string }> } };
  for (const copy of copies) {
    if (!await trx.selectFrom("builds_builds").select("id").where("id", "=", copy.to).executeTakeFirst()) continue;
    const got = await ask("knowledge:released-documents", copy.from, {});
    if (!got.ok && got.code === "module_not_enabled") continue;
    if (!got.ok || !Array.isArray(got.data?.documents)) throw new ActionRefusal("The recipe's instructions could not be copied. Try submitting the change again.");
    for (const d of got.data.documents) {
      const attached = await ask("knowledge:attach-document", copy.to, { document: d.entry_id });
      if (!attached.ok) throw new ActionRefusal("The recipe's instructions could not be copied. Try submitting the change again.");
    }
  }
  await trx.updateTable("builds_changes").set({ document_copies: JSON.stringify([]) }).where("id", "=", c.id).execute();
}

async function finishDocuments(db: Db, who: Who, id: string): Promise<void> {
  await run(who, db, async (trx) => carryDocuments(trx, who, await lockChange(trx, id)));
}

/** Take a request on: every part it names gets its next revision to work in. */
export async function acceptChange(db: Db, who: Who, id: string): Promise<{ change: Change; drafted: ItemRevision[] }> {
  const copied: Array<{ from: string; to: string }> = [];
  const out = await run(who, db, async (trx, log) => {
    const c = await lockChange(trx, id);
    if (c.status !== "requested" && c.status !== "declined") throw new ActionRefusal(`${changeName(c)} was already taken on.`);
    const items = await trx.selectFrom("builds_change_items").selectAll().where("change_id", "=", c.id).orderBy("part_id").execute();
    const drafted: ItemRevision[] = [];
    for (const i of items) {
      const d = await draftRevision(trx, who, c, { id: i.part_id, name: i.part_name });
      await trx.updateTable("builds_change_items").set({ from_revision_id: d.from?.id ?? null, to_revision_id: d.to.id }).where("change_id", "=", c.id).where("part_id", "=", i.part_id).execute();
      drafted.push(d.to);
      copied.push(...d.copied);
    }
    const change = await trx.updateTable("builds_changes").set({ document_copies: JSON.stringify(copied), status: "in_work", accepted_by: who.userId, accepted_at: new Date(), decision_note: null, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "change_accepted", ref: changeRef(c.id), diff: { name: changeName(c), revisions: drafted.map((r) => `${r.part_name} ${r.rev}`).join(", ") } });
    return { change, drafted };
  });
  await finishDocuments(db, who, id);
  return out;
}

export async function addToChange(db: Db, who: Who, id: string, partId: string): Promise<{ change: Change; part: string; drafted: ItemRevision | null }> {
  const part = await partNamed(who.orgId, partId);
  let copied: Array<{ from: string; to: string }> = [];
  const out = await run(who, db, async (trx, log) => {
    const c = await lockChange(trx, id);
    if (c.status !== "requested" && c.status !== "in_work") throw new ActionRefusal(`${changeName(c)} is past the point where parts are added.`);
    const d = c.status === "in_work" ? await draftRevision(trx, who, c, part) : null;
    const row = await trx
      .insertInto("builds_change_items")
      .values({ change_id: c.id, part_id: part.id, part_name: part.name, from_revision_id: d?.from?.id ?? null, to_revision_id: d?.to.id ?? null })
      .onConflict((oc) => oc.columns(["change_id", "part_id"]).doNothing())
      .returning("part_id")
      .executeTakeFirst();
    if (!row) throw new ActionRefusal(`${part.name} is already in ${changeName(c)}.`);
    copied = d?.copied ?? [];
    await trx.updateTable("builds_changes").set({ document_copies: JSON.stringify([...pendingDocuments(c), ...copied]) }).where("id", "=", c.id).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "change_part_added", ref: changeRef(c.id), diff: { name: changeName(c), part: part.name } });
    return { change: c, part: part.name, drafted: d?.to ?? null };
  });
  await finishDocuments(db, who, id);
  return out;
}

/** Throw away a part's draft revision with the recipe made for it. */
async function dropDraft(trx: Db, revisionId: string): Promise<void> {
  await trx.deleteFrom("builds_builds").where("item_revision_id", "=", revisionId).execute();
  await trx.deleteFrom("builds_item_revisions").where("id", "=", revisionId).where("status", "=", "draft").execute();
}

export async function removeFromChange(db: Db, who: Who, id: string, partId: string): Promise<{ change: Change; part: string }> {
  return run(who, db, async (trx, log) => {
    const c = await lockChange(trx, id);
    if (c.status !== "requested" && c.status !== "in_work") throw new ActionRefusal(`${changeName(c)} is past the point where parts are taken out.`);
    const items = await trx.selectFrom("builds_change_items").selectAll().where("change_id", "=", c.id).execute();
    const i = items.find((x) => x.part_id === partId);
    if (!i) throw new ActionRefusal(`That part is not in ${changeName(c)}.`);
    if (items.length === 1) throw new ActionRefusal(`${i.part_name} is the only part in ${changeName(c)}. Decline the change instead.`);
    await trx.deleteFrom("builds_change_items").where("change_id", "=", c.id).where("part_id", "=", partId).execute();
    if (i.to_revision_id) await dropDraft(trx, i.to_revision_id);
    await log({ orgId: who.orgId, userId: who.userId, action: "change_part_removed", ref: changeRef(c.id), diff: { name: changeName(c), part: i.part_name } });
    return { change: c, part: i.part_name };
  });
}

/** Revisions of a change move with it, so their recipes lock and unlock. */
const setRevisions = (trx: Db, changeId: string, status: "draft" | "in_review" | "approved", effective?: Day) =>
  trx.updateTable("builds_item_revisions").set({ status, updated_at: new Date(), ...(effective ? { effective_date: effective } : {}) }).where("change_id", "=", changeId).where("status", "in", OPEN_REVISION).execute();

export async function submitChange(db: Db, who: Who, id: string, approver: string | null): Promise<Change> {
  return run(who, db, async (trx, log) => {
    const c = await lockChange(trx, id);
    if (c.status !== "in_work") throw new ActionRefusal(c.status === "requested" ? `Nobody has taken ${changeName(c)} on yet.` : `${changeName(c)} is not being worked on.`);
    await carryDocuments(trx, who, c);
    await setRevisions(trx, c.id, "in_review");
    const row = await trx.updateTable("builds_changes").set({ status: "in_review", submitted_by: who.userId, submitted_at: new Date(), asked_person: approver, decision_note: null, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "change_submitted", ref: changeRef(c.id), diff: { name: changeName(c) } });
    return row;
  });
}

export async function returnChange(db: Db, who: Who, id: string, note: string | null): Promise<Change> {
  return run(who, db, async (trx, log) => {
    const c = await lockChange(trx, id);
    if (c.status !== "in_review" && c.status !== "approved") throw new ActionRefusal(`${changeName(c)} is not waiting for approval.`);
    await setRevisions(trx, c.id, "draft");
    const row = await trx.updateTable("builds_changes").set({ status: "in_work", approved_by: null, approved_at: null, decision_note: note, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "change_returned", ref: changeRef(c.id), diff: { name: changeName(c), ...(note ? { note } : {}) } });
    return row;
  });
}

/** Say no. The drafts made for it go; the request and the reason stay. */
export async function declineChange(db: Db, who: Who, id: string, note: string | null): Promise<Change> {
  return run(who, db, async (trx, log) => {
    const c = await lockChange(trx, id);
    if (c.status === "released") throw new ActionRefusal(`${changeName(c)} is released. Ask for another change to undo it.`);
    if (c.status === "declined") throw new ActionRefusal(`${changeName(c)} was already declined.`);
    await setRevisions(trx, c.id, "draft");
    const items = await trx.selectFrom("builds_change_items").select("to_revision_id").where("change_id", "=", c.id).execute();
    for (const i of items) if (i.to_revision_id) await dropDraft(trx, i.to_revision_id);
    const row = await trx.updateTable("builds_changes").set({ status: "declined", approved_by: null, approved_at: null, decision_note: note, updated_at: new Date() }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "change_declined", ref: changeRef(c.id), diff: { name: changeName(c), ...(note ? { note } : {}) } });
    return row;
  });
}

export interface Released {
  change: Change;
  revisions: Array<{ from: string | null; to: ItemRevision; moved: number; staying: number }>;
}

export async function approveChange(db: Db, who: Who, id: string, o: { effective?: unknown; note?: string | null; openJobs?: "finish" | "move" }): Promise<{ change: Change; released: Released | null }> {
  const today = await workspaceDay(who.orgId);
  return run(who, db, async (trx, log) => {
    const c = await lockChange(trx, id);
    if (c.status !== "in_review") throw new ActionRefusal(c.status === "approved" ? `${changeName(c)} is already approved. It takes effect on ${dayLabel(c.effective_date)}.` : `${changeName(c)} is not waiting for approval.`);
    const wanted = askedDay(o.effective) ?? c.effective_date;
    // A day already past is today: nothing was made to it before it was approved.
    const effective = wanted && wanted > today ? wanted : today;
    const change = await trx
      .updateTable("builds_changes")
      .set({ status: "approved", approved_by: who.userId, approved_at: new Date(), decision_note: o.note ?? null, effective_date: effective, ...(o.openJobs ? { open_jobs: o.openJobs } : {}), updated_at: new Date() })
      .where("id", "=", c.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await setRevisions(trx, c.id, "approved", effective);
    await log({ orgId: who.orgId, userId: who.userId, action: "change_approved", ref: changeRef(c.id), diff: { name: changeName(c), effective_date: effective } });
    if (effective > today) return { change, released: null };
    const released = await release(trx, log, who, change);
    return { change: released.change, released };
  });
}

/** Put every revision of an approved change in use, on the caller's transaction. */
export async function release(trx: Db, log: Log, who: Who, c: Change): Promise<Released> {
  const now = new Date();
  const items = await trx.selectFrom("builds_change_items").selectAll().where("change_id", "=", c.id).orderBy("part_id").execute();
  const revisions: Released["revisions"] = [];
  for (const i of items) {
    if (!i.to_revision_id) continue;
    await lockPart(trx, i.part_id);
    const old = await trx.updateTable("builds_item_revisions").set({ status: "obsolete", obsoleted_at: now, updated_at: now }).where("part_id", "=", i.part_id).where("status", "=", "released").returning(["id", "rev"]).executeTakeFirst();
    const to = await trx.updateTable("builds_item_revisions").set({ status: "released", released_at: now, updated_at: now }).where("id", "=", i.to_revision_id).returningAll().executeTakeFirstOrThrow();
    const jobs = old ? await openJobs(trx, old.id) : [];
    const moved = c.open_jobs === "move" ? await moveJobs(trx, jobs) : 0;
    revisions.push({ from: old?.rev ?? null, to, moved, staying: jobs.length - moved });
    await log({ orgId: who.orgId, userId: who.userId, action: "item_revision_released", ref: revisionRef(to.id), diff: { name: to.part_name, rev: to.rev, ...(old ? { replaces: old.rev } : {}) } });
  }
  const change = await trx.updateTable("builds_changes").set({ status: "released", released_at: now, updated_at: now }).where("id", "=", c.id).returningAll().executeTakeFirstOrThrow();
  await log({ orgId: who.orgId, userId: who.userId, action: "change_released", ref: changeRef(c.id), diff: { name: changeName(c) } });
  return { change, revisions };
}

/** Say what was released: what an automation and another module start from. */
export async function announceReleased(orgId: string, out: Released): Promise<void> {
  for (const r of out.revisions)
    // event-loss-ok: The recipe, schedule and counts are stored and execution reads them directly; this optional planning notice does not move stock or record time.
    await platform().events.emit("builds.item_revision.released", { orgId, partId: r.to.part_id, partName: r.to.part_name, revisionId: r.to.id, rev: r.to.rev, replaces: r.from, effectiveDate: r.to.effective_date, changeId: out.change.id, change: changeName(out.change) });
}

/** Jobs planned to a revision and not done, and whether anything was made. */
export async function openJobs(db: Db, revisionId: string): Promise<Array<{ id: string; build_id: string; qty: string; started: boolean }>> {
  const rows = await db
    .selectFrom("builds_planned as p")
    .select(["p.id", "p.build_id", "p.qty"])
    // Good parts are counted against the recipe, not the job, so any made since
    // the job was planned may be its own. A job on the floor has its own copy of
    // the steps, so its recipe can't be swapped under it: it is started.
    .select(
      sql<boolean>`(exists (select 1 from builds_op_qty q where q.build_id = p.build_id and q.logged_at >= p.created_at)
        or exists (select 1 from builds_op_time t where t.build_id = p.build_id and t.logged_at >= p.created_at)
        or exists (select 1 from builds_runs u where u.build_id = p.build_id and u.built_at >= p.created_at)
        or (to_jsonb(p) ->> 'released_at') is not null)`.as("started"),
    )
    .where("p.item_revision_id", "=", revisionId)
    .where("p.status", "=", "planned")
    .where("p.assembly", "is", null)
    .orderBy("p.created_at")
    .execute();
  return rows;
}

/** Move jobs nothing was made for to the recipe in use. */
export async function moveJobs(trx: Db, jobs: ReadonlyArray<{ id: string; build_id: string; started: boolean }>): Promise<number> {
  const now = await recipesInUse(trx, jobs.map((j) => j.build_id));
  let moved = 0;
  for (const j of jobs) {
    const to = now.get(j.build_id);
    if (j.started || !to) continue;
    await trx.updateTable("builds_planned").set({ build_id: to, updated_at: new Date() }).where("id", "=", j.id).execute();
    moved += 1;
  }
  return moved;
}

/** What a release did to the jobs already planned, in a sentence or nothing. */
export function jobsSentence(out: Released): string {
  const moved = out.revisions.reduce((a, r) => a + r.moved, 0);
  const staying = out.revisions.reduce((a, r) => a + r.staying, 0);
  return [moved ? `${countOf(moved, "planned job")} moved to it.` : "", staying ? `${countOf(staying, "job")} will finish on the old revision.` : ""].filter(Boolean).join(" ");
}
