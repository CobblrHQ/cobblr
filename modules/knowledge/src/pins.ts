// A job is released against the revision of each controlled document that was in force for its part, and
// keeps it: a later revision never moves a released job by itself. When one is released the pin says so,
// the next step is stopped (platform().blocks, the one source this file registers), and a person with the
// right decides: move to the new one, or carry on with the pinned one and say why. The decision is kept
// with who made it, so the estimate, the certificate and the floor all read one answer: the pinned revision.

import { ActionRefusal, platform, type BlockRef, type RecordBlock } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import { baseRef, releasedFor, type RecordRef } from "./attachments.js";
import type { Entry, KnowledgeDB, Pin, Revision } from "./db.js";
import { entryRef, type Db, type Who } from "./documents.js";
import { releaseDue } from "./release-due.js";

export const DECIDE_ACTION = "knowledge:decide-drawing-change";

/** What a screen at a machine opens: the pinned revision of one document, and whether a newer one has been released. */
export interface PinView {
  id: string;
  target: RecordRef;
  entry_id: string;
  title: string;
  code: string | null;
  /** "drawing" or whatever the shop calls the category; null for a document with none. */
  category: string | null;
  rev: string;
  revision_id: string;
  file: string | null;
  page: string | null;
  pinned_at: string;
  pinned_by: string | null;
  /** A newer revision released since, that nobody has decided about. */
  newer: { rev: string; revision_id: string; released_at: string | null; effective_date: string | null } | null;
  /** What was last decided about a newer revision. */
  decided: { decision: "keep" | "move"; rev: string | null; reason: string | null; by: string | null; at: string } | null;
  /** The sentence a person reads when a newer one is waiting; null when none is. */
  sentence: string | null;
}

const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const noun = (p: Pick<Pin, "category" | "doc_title" | "doc_code">) =>
  p.category && p.category.trim().toLowerCase() === "drawing" ? "Drawing" : (p.doc_code ? `${p.doc_title} (${p.doc_code})` : p.doc_title);

export function newerSentence(p: Pick<Pin, "category" | "doc_title" | "doc_code" | "rev" | "target_title">, newerRev: string): string {
  return `${noun(p)} ${newerRev} was released after ${p.target_title} was released on ${p.rev}. Move it to ${newerRev}, or carry on with ${p.rev} and say why.`;
}

async function reading(db: Db, pins: readonly Pin[]) {
  if (!pins.length) return { entries: new Map<string, Entry>(), revisions: new Map<string, Revision>() };
  const entries = new Map((await db.selectFrom("knowledge_entries").selectAll().where("id", "in", [...new Set(pins.map((p) => p.entry_id))]).execute()).map((e) => [e.id, e]));
  const ids = [...new Set(pins.flatMap((p) => [p.revision_id, p.decided_revision_id ?? [], entries.get(p.entry_id)?.current_revision_id ?? []]).flat())];
  const revisions = new Map((await db.selectFrom("knowledge_revisions").selectAll().where("id", "in", ids).execute()).map((r) => [r.id, r]));
  return { entries, revisions };
}

function view(p: Pin, e: Entry | undefined, revs: Map<string, Revision>): PinView {
  const current = e?.doc_status === "released" && e.current_revision_id ? revs.get(e.current_revision_id) : undefined;
  const open = !!current && current.id !== p.revision_id && p.decided_revision_id !== current.id;
  return {
    id: p.id, target: { kind: p.target_kind, id: p.target_id }, entry_id: p.entry_id, title: p.doc_title, code: p.doc_code, category: p.category,
    rev: p.rev, revision_id: p.revision_id, file: p.file, page: p.page, pinned_at: iso(p.pinned_at)!, pinned_by: p.pinned_by,
    newer: open ? { rev: current!.rev, revision_id: current!.id, released_at: iso(current!.released_at), effective_date: current!.effective_date } : null,
    decided: p.decision ? { decision: p.decision, rev: p.decided_revision_id ? (revs.get(p.decided_revision_id)?.rev ?? null) : null, reason: p.decision_reason, by: p.decided_by, at: iso(p.decided_at)! } : null,
    sentence: open ? newerSentence(p, current!.rev) : null,
  };
}

/** What these records are released against, each with whether a newer revision waits for a decision. */
export async function pinsFor(db: Db, orgId: string, asked: readonly RecordRef[]): Promise<PinView[]> {
  await releaseDue(db, orgId);
  const refs = await Promise.all(asked.map((r) => baseRef(orgId, r)));
  const ids = [...new Set(refs.map((r) => r.id))];
  if (!ids.length) return [];
  const rows = (await db.selectFrom("knowledge_pins").selectAll().where("target_id", "in", ids).orderBy("doc_title").execute())
    .filter((p) => refs.some((r) => r.kind === p.target_kind && r.id === p.target_id));
  const { entries, revisions } = await reading(db, rows);
  return rows.map((p) => view(p, entries.get(p.entry_id), revisions));
}

/** Release `target` against what is in force for `from` (its part): one pin per document, never moved by this call. */
export async function pinReleased(db: Db, who: Who, target: RecordRef, from: readonly RecordRef[]): Promise<{ pinned: PinView[]; already: number }> {
  const found = await platform().entities.lookup(who.orgId, target.kind, target.id).catch(() => null);
  if (!found) throw new ActionRefusal("That record is not here any more.");
  const base = { kind: await platform().entities.baseKindOf(who.orgId, target.kind), id: target.id };
  const docs = await releasedFor(db, who.orgId, from);
  let already = 0;
  await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    for (const d of docs) {
      const rev = await trx.selectFrom("knowledge_revisions").selectAll().where("id", "=", d.revision_id).executeTakeFirstOrThrow();
      const row = await trx.insertInto("knowledge_pins").values({
        target_kind: base.kind, target_id: base.id, target_title: found.title, entry_id: d.entry_id, revision_id: d.revision_id, rev: d.rev,
        doc_title: d.title, doc_code: d.code, category: d.category, file: rev.image_path, page: null, pinned_by: who.userId,
      }).onConflict((oc) => oc.columns(["target_kind", "target_id", "entry_id"]).doNothing()).returning("id").executeTakeFirst();
      if (!row) { already++; continue; }
      await log({ orgId: who.orgId, userId: who.userId, action: "document_pinned", ref: entryRef(d.entry_id), diff: { name: d.title, to: found.title, rev: d.rev } });
    }
  });
  return { pinned: await pinsFor(db, who.orgId, [base]), already };
}

/** Decide about the newer revision of a pinned document. A reason is needed to carry on with the old one. */
export async function decideChange(db: Db, who: Who, target: RecordRef, entryId: string, o: { choice: "keep" | "move"; reason?: string | null }): Promise<PinView> {
  const reason = o.reason?.trim() || null;
  if (o.choice === "keep" && !reason) throw new ActionRefusal("Say why it carries on with the older revision: the reason is kept with who said it.");
  await releaseDue(db, who.orgId);
  const base = { kind: await platform().entities.baseKindOf(who.orgId, target.kind), id: target.id };
  return platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const pin = await trx.selectFrom("knowledge_pins").selectAll().where("target_kind", "=", base.kind).where("target_id", "=", base.id).where("entry_id", "=", entryId).forUpdate().executeTakeFirst();
    if (!pin) throw new ActionRefusal("That record was not released against this document.");
    const e = await trx.selectFrom("knowledge_entries").selectAll().where("id", "=", entryId).executeTakeFirstOrThrow();
    const current = e.doc_status === "released" && e.current_revision_id ? await trx.selectFrom("knowledge_revisions").selectAll().where("id", "=", e.current_revision_id).executeTakeFirst() : undefined;
    if (!current || current.id === pin.revision_id) throw new ActionRefusal(`There is no newer revision of ${pin.doc_title} to decide about: ${pin.target_title} is on ${pin.rev}, which is the one in force.`);
    if (pin.decided_revision_id === current.id) throw new ActionRefusal(`That was decided already: ${pin.decision === "keep" ? `carrying on with ${pin.rev}` : `moved to ${current.rev}`}.`);
    const moved = o.choice === "move";
    const updated = await trx.updateTable("knowledge_pins").set({
      ...(moved ? { revision_id: current.id, rev: current.rev, file: current.image_path, doc_title: current.title } : {}),
      decided_revision_id: current.id, decision: o.choice, decision_reason: reason, decided_by: who.userId, decided_at: new Date(),
    }).where("id", "=", pin.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "drawing_change_decided", ref: entryRef(entryId), diff: { name: pin.doc_title, on: pin.target_title, from: pin.rev, newer: current.rev, decision: moved ? `moved to ${current.rev}` : `carried on with ${pin.rev}`, ...(reason ? { reason } : {}) } });
    const { entries, revisions } = await reading(trx, [updated]);
    return view(updated, entries.get(updated.entry_id), revisions);
  });
}

/** What stops a record that is released against a revision that is no longer the newest. */
export async function pinBlocks(db: Db, orgId: string, refs: readonly BlockRef[]): Promise<RecordBlock[]> {
  const waiting = (await pinsFor(db, orgId, refs)).filter((p) => p.newer);
  return waiting.map((p) => ({
    kind: "newer-revision",
    source: { kind: "knowledge:entry", id: p.entry_id },
    on: p.target,
    acts: ["start"] as const,
    qty: null,
    lot: null,
    sentence: p.sentence!,
    since: p.newer!.released_at,
    clearedBy: "Anyone allowed to decide about a drawing change.",
    clearAction: DECIDE_ACTION,
    clearParams: { document: p.entry_id },
    mayOverride: false,
  }));
}

export function registerPinBlocks(): void {
  platform().blocks.registerSource("knowledge:newer-revision", async (orgId, q) => {
    const db = (q.db as Kysely<KnowledgeDB> | undefined) ?? ((await platform().tenants.getDb(orgId)) as Kysely<KnowledgeDB>);
    return pinBlocks(db, orgId, q.refs);
  }, { module: "knowledge" });
}
