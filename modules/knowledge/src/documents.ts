// A controlled document's life: drafted, sent for approval, released, replaced.
//
//   draft -> in_review -> released -> obsolete
//                      \-> approved (waiting for its day) -> released
//
// The released revision's text is copied onto the entry, so every reader of an
// entry reads what was approved. The database refuses the two ways that could
// stop being true (0003_controlled_documents.sql); this file is the only writer.

import { ActionRefusal, platform } from "@cobblr/platform-contract";
import { dayIn, dayLabel, isRealDay, type Day } from "@cobblr/platform-contract/day";
import { withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { FIRST_REVISION, freeRevisionLabel } from "@cobblr/platform-contract/revision-label";
import type { Kysely } from "kysely";
import type { Entry, KnowledgeDB, Revision } from "./db.js";

export type Db = Kysely<KnowledgeDB>;
type Log = Parameters<Parameters<ReturnType<typeof platform>["activity"]["transaction"]>[2]>[1];
export interface Who {
  orgId: string;
  userId: string | null;
}

export const OPEN = ["draft", "in_review", "approved"] as const;
export const entryRef = (id: string) => ({ module: "knowledge", entityType: "entry", entityId: id });

/** The day it is in the workspace, which is when a revision takes effect. */
export async function workspaceDay(orgId: string, now = new Date()): Promise<Day> {
  return dayIn(now, (await platform().orgs.get(orgId))?.time_zone);
}

function day(v: unknown): Day | null {
  if (v === undefined || v === null || v === "") return null;
  const d = typeof v === "string" ? v.trim().slice(0, 10) : v;
  if (!isRealDay(d)) throw new ActionRefusal("The effective date has to be a day, like 2027-01-15.");
  return d;
}

/** The entry, locked: every change to a document takes its row first, so two
 *  people releasing at once are one after the other. */
export async function lockEntry(trx: Db, id: string): Promise<Entry> {
  const e = await trx.selectFrom("knowledge_entries").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
  if (!e) throw new ActionRefusal("That entry is not here any more.");
  return e;
}
async function lockDocument(trx: Db, id: string): Promise<Entry> {
  const e = await lockEntry(trx, id);
  if (!e.controlled) throw new ActionRefusal(`${e.title} is not under revision control.`);
  return e;
}
export const openRevision = (db: Db, entryId: string): Promise<Revision | undefined> =>
  db.selectFrom("knowledge_revisions").selectAll().where("entry_id", "=", entryId).where("status", "in", OPEN).executeTakeFirst();
const revisionsOf = (db: Db, entryId: string): Promise<Revision[]> =>
  db.selectFrom("knowledge_revisions").selectAll().where("entry_id", "=", entryId).orderBy("seq", "desc").execute();

// event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
const changed = (orgId: string, entryId: string) => platform().events.emit("knowledge.entry.updated", { orgId, entryId });

export interface FirstText {
  title: string;
  body: string | null;
  image_path: string | null;
  rev?: string | null;
}

/** The first draft of a document just put under control, on the caller's transaction. */
export async function firstDraft(trx: Db, who: Who, entryId: string, text: FirstText): Promise<Revision> {
  return trx
    .insertInto("knowledge_revisions")
    .values({ entry_id: entryId, seq: 1, rev: text.rev?.trim() || FIRST_REVISION, title: text.title, body: text.body, image_path: text.image_path, created_by: who.userId })
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** Put an entry under revision control. Its text becomes the first draft, or,
 *  when it is already in use, the first released revision. */
export async function controlEntry(db: Db, who: Who, entryId: string, o: { inUse: boolean; rev?: string | null; effective?: unknown }): Promise<{ entry: Entry; revision: Revision }> {
  const today = await workspaceDay(who.orgId);
  const since = day(o.effective) ?? today;
  if (o.inUse && since > today) throw new ActionRefusal("Text already in use cannot start on a later day. Leave the date out, or give the day it came into use.");
  const out = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await lockEntry(trx, entryId);
    if (e.controlled) throw new ActionRefusal(`${e.title} is already under revision control.`);
    const draft = await firstDraft(trx, who, e.id, { title: e.title, body: e.body, image_path: e.image_path, rev: o.rev });
    if (!o.inUse) {
      const entry = await trx.updateTable("knowledge_entries").set({ controlled: true, doc_status: "unreleased", body: null, image_path: null, updated_at: new Date() }).where("id", "=", e.id).returningAll().executeTakeFirstOrThrow();
      await log({ orgId: who.orgId, userId: who.userId, action: "document_controlled", ref: entryRef(e.id), diff: { name: e.title, rev: draft.rev } });
      return { entry, revision: draft };
    }
    await trx.updateTable("knowledge_revisions").set({ status: "in_review", submitted_by: who.userId, submitted_at: new Date(), approved_by: who.userId, approved_at: new Date(), effective_date: since }).where("id", "=", draft.id).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "document_controlled", ref: entryRef(e.id), diff: { name: e.title, rev: draft.rev } });
    return putInForce(trx, log, who, e, { ...draft, effective_date: since });
  });
  void changed(who.orgId, entryId);
  return out;
}

/** Start the next revision from the text in force (or, when nothing is, from
 *  the newest text there was). */
export async function startRevision(db: Db, who: Who, entryId: string, o: { rev?: string | null; title?: string | null; body?: string | null; change_notes?: string | null; read_again?: boolean }): Promise<Revision> {
  const row = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await lockDocument(trx, entryId);
    const all = await revisionsOf(trx, e.id);
    const open = all.find((r) => (OPEN as readonly string[]).includes(r.status));
    if (open) throw new ActionRefusal(`Revision ${open.rev} of ${e.title} is already ${statusWords(open)}. Finish that one first.`);
    const from = all.find((r) => r.id === e.current_revision_id) ?? all[0];
    const typed = o.rev?.trim();
    if (typed && all.some((r) => r.rev.toLowerCase() === typed.toLowerCase())) throw new ActionRefusal(`${e.title} already has a revision ${typed}. Choose another label.`);
    const row = await trx
      .insertInto("knowledge_revisions")
      .values({
        entry_id: e.id,
        seq: (all[0]?.seq ?? 0) + 1,
        rev: typed || freeRevisionLabel(from?.rev, all.map((r) => r.rev)),
        title: o.title?.trim() || from?.title || e.title,
        body: o.body ?? from?.body ?? null,
        image_path: from?.image_path ?? null,
        change_notes: o.change_notes ?? null,
        read_again: o.read_again ?? true,
        created_by: who.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "revision_started", ref: entryRef(e.id), diff: { name: e.title, rev: row.rev } });
    return row;
  });
  void changed(who.orgId, entryId);
  return row;
}

export interface DraftPatch {
  rev?: string;
  title?: string;
  body?: string | null;
  image_path?: string | null;
  change_notes?: string | null;
  effective_date?: string | null;
  read_again?: boolean;
  /** The workspace's own fields. */
  metadata?: Record<string, unknown>;
}

/** Change a draft. Anything already sent for approval is refused. */
export async function changeDraft(db: Db, who: Who, revisionId: string, patch: DraftPatch): Promise<Revision | null> {
  const found = await db.selectFrom("knowledge_revisions").select("entry_id").where("id", "=", revisionId).executeTakeFirst();
  if (!found) return null;
  const effective = patch.effective_date === undefined ? {} : { effective_date: day(patch.effective_date) };
  const row = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    await lockDocument(trx, found.entry_id);
    const all = await revisionsOf(trx, found.entry_id);
    const before = all.find((r) => r.id === revisionId);
    if (!before) return null;
    // The workspace's own fields are not the text somebody approved, so they stay open.
    const { metadata, ...text } = patch;
    if (Object.keys(text).length && before.status !== "draft") throw new ActionRefusal(`Revision ${before.rev} is ${statusWords(before)}, so its text can no longer change. ${before.status === "in_review" || before.status === "approved" ? "Take it back to a draft first." : "Start a new revision."}`);
    const label = patch.rev?.trim();
    if (label && all.some((r) => r.id !== revisionId && r.rev.toLowerCase() === label.toLowerCase())) throw new ActionRefusal(`There is already a revision ${label}. Choose another label.`);
    const row = await trx.updateTable("knowledge_revisions").set(withMetadataMerged({ ...text, ...effective, ...(metadata === undefined ? {} : { metadata }), updated_at: new Date() }) as never).where("id", "=", revisionId).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "revision_updated", ref: { module: "knowledge", entityType: "revision", entityId: row.id }, diff: patch, before });
    return row;
  });
  if (row) void changed(who.orgId, found.entry_id);
  return row;
}

/** Throw a draft away. What was ever sent for approval or released is a record and stays. */
export async function discardDraft(db: Db, who: Who, revisionId: string): Promise<boolean> {
  const found = await db.selectFrom("knowledge_revisions").select("entry_id").where("id", "=", revisionId).executeTakeFirst();
  if (!found) return false;
  await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await lockDocument(trx, found.entry_id);
    const all = await revisionsOf(trx, e.id);
    const r = all.find((x) => x.id === revisionId);
    if (!r) return;
    if (r.status !== "draft") throw new ActionRefusal(`Revision ${r.rev} is ${statusWords(r)}. Only a draft can be thrown away.`);
    if (all.length === 1) throw new ActionRefusal(`Revision ${r.rev} is all there is of ${e.title}. Delete the document instead.`);
    await trx.deleteFrom("knowledge_revisions").where("id", "=", r.id).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "revision_discarded", ref: entryRef(e.id), diff: { name: e.title, rev: r.rev } });
  });
  void changed(who.orgId, found.entry_id);
  return true;
}

export async function submitRevision(db: Db, who: Who, entryId: string, asked: string | null): Promise<{ entry: Entry; revision: Revision }> {
  const out = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await lockDocument(trx, entryId);
    const r = await openRevision(trx, e.id);
    if (!r) throw new ActionRefusal(`${e.title} has no draft to send. Start a revision first.`);
    if (r.status !== "draft") throw new ActionRefusal(`Revision ${r.rev} is already ${statusWords(r)}.`);
    if (!r.body?.trim() && !r.image_path) throw new ActionRefusal(`Revision ${r.rev} is empty. Write it before sending it for approval.`);
    const revision = await trx.updateTable("knowledge_revisions").set({ status: "in_review", submitted_by: who.userId, submitted_at: new Date(), asked_person: asked, returned_note: null, updated_at: new Date() }).where("id", "=", r.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "revision_submitted", ref: entryRef(e.id), diff: { name: revision.title, rev: r.rev } });
    return { entry: e, revision };
  });
  // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
  void platform().events.emit("knowledge.revision.submitted", { orgId: who.orgId, entryId, revisionId: out.revision.id, title: out.revision.title, rev: out.revision.rev });
  return out;
}

/** Back to a draft, from review or while waiting for its day. */
export async function takeBack(db: Db, who: Who, entryId: string, note: string | null): Promise<{ entry: Entry; revision: Revision }> {
  const out = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await lockDocument(trx, entryId);
    const r = await openRevision(trx, e.id);
    if (!r || r.status === "draft") throw new ActionRefusal(`${e.title} has nothing waiting for approval.`);
    const revision = await trx.updateTable("knowledge_revisions").set({ status: "draft", returned_note: note, approved_by: null, approved_at: null, approval_note: null, updated_at: new Date() }).where("id", "=", r.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "revision_returned", ref: entryRef(e.id), diff: { name: revision.title, rev: r.rev, ...(note ? { note } : {}) } });
    return { entry: e, revision };
  });
  void changed(who.orgId, entryId);
  return out;
}

/** Approve what is in review. It takes effect today, or on the day given. The
 *  caller tells people (release-due.ts, released). */
export async function approveRevision(db: Db, who: Who, entryId: string, o: { effective?: unknown; note?: string | null }): Promise<{ entry: Entry; revision: Revision; today: Day }> {
  const today = await workspaceDay(who.orgId);
  const out = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await lockDocument(trx, entryId);
    const r = await openRevision(trx, e.id);
    if (!r) throw new ActionRefusal(`${e.title} has nothing waiting for approval.`);
    if (r.status === "draft") throw new ActionRefusal(`Revision ${r.rev} is still a draft. Send it for approval first.`);
    if (r.status === "approved") throw new ActionRefusal(`Revision ${r.rev} is already approved. It takes effect on ${dayLabel(r.effective_date)}.`);
    const wanted = day(o.effective) ?? r.effective_date;
    // A day already past is today: nobody worked to it before it was approved.
    const effective = wanted && wanted > today ? wanted : today;
    const approved = await trx.updateTable("knowledge_revisions").set({ status: "approved", approved_by: who.userId, approved_at: new Date(), approval_note: o.note ?? null, effective_date: effective, updated_at: new Date() }).where("id", "=", r.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "revision_approved", ref: entryRef(e.id), diff: { name: approved.title, rev: r.rev, effective_date: effective } });
    return effective > today ? { entry: e, revision: approved } : putInForce(trx, log, who, e, approved);
  });
  if (out.revision.status !== "released") void changed(who.orgId, entryId);
  return { ...out, today };
}

/** Make a revision the one everybody reads: the last one goes obsolete and the
 *  entry takes this one's text, all on the caller's transaction. */
export async function putInForce(trx: Db, log: Log, who: Who, e: Entry, r: Revision): Promise<{ entry: Entry; revision: Revision }> {
  const now = new Date();
  await trx.updateTable("knowledge_revisions").set({ status: "obsolete", obsoleted_at: now, updated_at: now }).where("entry_id", "=", e.id).where("status", "=", "released").execute();
  const revision = await trx.updateTable("knowledge_revisions").set({ status: "released", released_at: now, updated_at: now }).where("id", "=", r.id).returningAll().executeTakeFirstOrThrow();
  const entry = await trx
    .updateTable("knowledge_entries")
    .set({ controlled: true, doc_status: "released", rev: revision.rev, effective_date: revision.effective_date, current_revision_id: revision.id, title: revision.title, body: revision.body, image_path: revision.image_path, updated_at: now })
    .where("id", "=", e.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await log({ orgId: who.orgId, userId: who.userId, action: "revision_released", ref: entryRef(e.id), diff: { name: entry.title, rev: revision.rev, ...(e.rev ? { replaces: e.rev } : {}) } });
  return { entry, revision };
}

/** Say it was released: the event an automation starts from. */
export async function announceReleased(orgId: string, out: { entry: Entry; revision: Revision }): Promise<void> {
  await changed(orgId, out.entry.id);
  // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
  await platform().events.emit("knowledge.revision.released", { orgId, entryId: out.entry.id, revisionId: out.revision.id, title: out.entry.title, rev: out.revision.rev, code: out.entry.code, effectiveDate: out.revision.effective_date });
}

/** Take a document out of use. Its revisions and who read them stay. */
export async function makeObsolete(db: Db, who: Who, entryId: string, reason: string | null): Promise<Entry> {
  const row = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await lockDocument(trx, entryId);
    if (e.doc_status !== "released") throw new ActionRefusal(e.doc_status === "obsolete" ? `${e.title} is already obsolete.` : `${e.title} was never released.`);
    const now = new Date();
    // The entry lets go of the text first: the database will not have it show a
    // revision that is no longer the released one.
    const row = await trx.updateTable("knowledge_entries").set({ doc_status: "obsolete", current_revision_id: null, body: null, image_path: null, effective_date: null, updated_at: now }).where("id", "=", e.id).returningAll().executeTakeFirstOrThrow();
    await trx.updateTable("knowledge_revisions").set({ status: "obsolete", obsoleted_at: now, updated_at: now }).where("entry_id", "=", e.id).where("status", "=", "released").execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "document_obsolete", ref: entryRef(e.id), diff: { name: e.title, rev: e.rev, ...(reason ? { reason } : {}) } });
    return row;
  });
  void changed(who.orgId, entryId);
  // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
  void platform().events.emit("knowledge.document.obsolete", { orgId: who.orgId, entryId, title: row.title, rev: row.rev, reason });
  return row;
}

/** "in review", "approved, from 15 Jan 2027": a revision's state in a sentence. */
export function statusWords(r: Pick<Revision, "status" | "effective_date">): string {
  if (r.status === "draft") return "a draft";
  if (r.status === "in_review") return "waiting for approval";
  if (r.status === "approved") return `approved, in use from ${dayLabel(r.effective_date)}`;
  return r.status;
}
