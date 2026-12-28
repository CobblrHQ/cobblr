// What a document is for: the parts, jobs, operations and work centres it hangs
// on, and what is released for one of them (the point of work).

import { byName } from "@cobblr/platform-contract/name-order";
import { ActionRefusal, platform, textSearchWhere, type EntityViewer } from "@cobblr/platform-contract";
import type { Entry } from "./db.js";
import { entryRef, type Db, type Who } from "./documents.js";
import { releaseDue } from "./release-due.js";

export interface RecordRef {
  kind: string;
  id: string;
}
/** A released document as a job or a printed traveler names it. */
export interface ReleasedDocument {
  entry_id: string;
  title: string;
  /** The document's own number, when it has one. */
  code: string | null;
  category: string | null;
  rev: string;
  revision_id: string;
  effective_date: string | null;
  url: string;
  /** The record it is attached to, of the ones asked about. */
  on: RecordRef;
}

export async function baseRef(orgId: string, r: RecordRef): Promise<RecordRef> {
  return { kind: await platform().entities.baseKindOf(orgId, r.kind), id: r.id };
}

/** The entry somebody named: its id, its number or its title. */
export async function findDocument(db: Db, said: unknown): Promise<Entry> {
  const s = typeof said === "string" ? said.trim() : "";
  if (!s) throw new ActionRefusal("Say which document.");
  if (/^[0-9a-f-]{36}$/i.test(s)) {
    const e = await db.selectFrom("knowledge_entries").selectAll().where("id", "=", s).executeTakeFirst();
    if (e) return e;
  }
  const exact = await db.selectFrom("knowledge_entries").selectAll().where((eb) => eb.or([eb(eb.fn("lower", ["code"]), "=", s.toLowerCase()), eb(eb.fn("lower", ["title"]), "=", s.toLowerCase())])).limit(3).execute();
  const found = exact.length ? exact : await db.selectFrom("knowledge_entries").selectAll().where((eb) => textSearchWhere(eb, s, { text: ["title", "code"], unreadable: undefined })!).orderBy(byName("title")).limit(3).execute();
  if (found.length === 1) return found[0]!;
  throw new ActionRefusal(found.length ? `More than one document matches ${s}: ${found.map((f) => f.title).join(", ")}. Say which.` : `There is no document called ${s}.`);
}

export async function attach(db: Db, who: Who, entryId: string, target: RecordRef, viewer?: EntityViewer): Promise<{ entry: Entry; title: string; already: boolean }> {
  const found = await platform().entities.lookup(who.orgId, target.kind, target.id, viewer).catch(() => null);
  if (!found) throw new ActionRefusal("That record is not here any more.");
  const on = await baseRef(who.orgId, target);
  if (on.kind === "knowledge:entry" && on.id === entryId) throw new ActionRefusal("A document cannot be attached to itself.");
  return platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const entry = await trx.selectFrom("knowledge_entries").selectAll().where("id", "=", entryId).executeTakeFirst();
    if (!entry) throw new ActionRefusal("That document is not here any more.");
    const row = await trx.insertInto("knowledge_attachments").values({ entry_id: entryId, target_kind: on.kind, target_id: on.id, target_title: found.title, created_by: who.userId }).onConflict((oc) => oc.columns(["entry_id", "target_kind", "target_id"]).doNothing()).returning("entry_id").executeTakeFirst();
    if (row) await log({ orgId: who.orgId, userId: who.userId, action: "document_attached", ref: entryRef(entryId), diff: { name: entry.title, to: found.title } });
    return { entry, title: found.title, already: !row };
  });
}

export async function detach(db: Db, who: Who, entryId: string, target: RecordRef): Promise<{ title: string; from: string }> {
  const on = await baseRef(who.orgId, target);
  return platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const entry = await trx.selectFrom("knowledge_entries").selectAll().where("id", "=", entryId).executeTakeFirst();
    const row = await trx.deleteFrom("knowledge_attachments").where("entry_id", "=", entryId).where("target_kind", "=", on.kind).where("target_id", "=", on.id).returning("target_title").executeTakeFirst();
    if (!row || !entry) throw new ActionRefusal("That document is not attached to it.");
    await log({ orgId: who.orgId, userId: who.userId, action: "document_detached", ref: entryRef(entryId), diff: { name: entry.title, from: row.target_title } });
    return { title: entry.title, from: row.target_title };
  });
}

/** What is attached to these records, in the order asked. */
export async function attachedTo(db: Db, orgId: string, refs: readonly RecordRef[]): Promise<Array<{ entry: Entry; on: RecordRef }>> {
  if (!refs.length) return [];
  await releaseDue(db, orgId);
  const base = await Promise.all(refs.map((r) => baseRef(orgId, r)));
  const rows = await db.selectFrom("knowledge_attachments").select(["entry_id", "target_kind", "target_id"]).where("target_id", "in", [...new Set(base.map((r) => r.id))]).execute();
  if (!rows.length) return [];
  const entries = new Map((await db.selectFrom("knowledge_entries").selectAll().where("id", "in", [...new Set(rows.map((r) => r.entry_id))]).execute()).map((e) => [e.id, e]));
  const out: Array<{ entry: Entry; on: RecordRef }> = [];
  for (const on of base) {
    const here = rows.filter((r) => r.target_id === on.id && r.target_kind === on.kind).flatMap((r) => entries.get(r.entry_id) ?? []);
    out.push(...here.sort((a, b) => a.title.localeCompare(b.title)).map((entry) => ({ entry, on })));
  }
  return out;
}

/** The released documents for these records, each once: what a job runs under.
 *  A draft, one in review, an obsolete one and an ordinary note are not in it. */
export async function releasedFor(db: Db, orgId: string, refs: readonly RecordRef[]): Promise<ReleasedDocument[]> {
  const seen = new Set<string>();
  return (await attachedTo(db, orgId, refs)).flatMap(({ entry: e, on }) => {
    if (!e.controlled || e.doc_status !== "released" || !e.rev || !e.current_revision_id || seen.has(e.id)) return [];
    seen.add(e.id);
    return [{ entry_id: e.id, title: e.title, code: e.code, category: e.kind, rev: e.rev, revision_id: e.current_revision_id, effective_date: e.effective_date, url: `/knowledge/${e.id}`, on }];
  });
}
