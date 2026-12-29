// Who has to read a document, and who has.
//
// Reading is recorded against the revision that was in force. When a new one is
// released it has to be read again, unless its author said the change does not
// need it (a typo): then reading the earlier one still counts.
//
// A reader is an entry on the workspace's People list, which holds people with
// no account too, or any record that stands for a person (a worker). Someone
// without a sign-in is recorded by whoever is with them.

import { byName } from "@cobblr/platform-contract/name-order";
import { ActionRefusal, platform } from "@cobblr/platform-contract";
import { sql } from "kysely";
import type { Entry, ReadBy, Revision } from "./db.js";
import { entryRef, type Db, type Who } from "./documents.js";

export const PERSON = "person";
export interface Reader {
  kind: string;
  id: string;
  name: string;
}
export interface ReaderState extends Reader {
  /** read: the revision in force, or one it did not ask to be read again after.
   *  again: an earlier revision only. unread: none. */
  state: "read" | "again" | "unread";
  rev: string | null;
  at: Date | null;
}

const keyOf = (r: { kind: string; id: string }) => `${r.kind} ${r.id}`;

/** Everyone on the workspace's People list. */
export async function people(orgId: string): Promise<Reader[]> {
  const fill = await platform().actions.argChoices(orgId, "knowledge:entry", [{ who: { choicesFrom: "people" } }]);
  const got = fill({ who: { choicesFrom: "people" } }) as { who: { choices?: Array<{ value: string; label: string }> } };
  return (got.who.choices ?? []).map((p) => ({ kind: PERSON, id: p.value, name: p.label }));
}

/** The person signed in, as a reader; null when they are not on the list. */
export async function readerOf(orgId: string, userId: string | null): Promise<Reader | null> {
  const id = userId ? await platform().accounts.personForUser(orgId, userId) : null;
  if (!id || !userId) return null;
  const names = await platform().accounts.displayNames(orgId, [userId]);
  return { kind: PERSON, id, name: names[userId] ?? "Someone" };
}

/** A reader somebody named: a person's id or name, or { kind, id } of a record. */
export async function findReader(orgId: string, who: unknown): Promise<Reader> {
  if (who && typeof who === "object") {
    const r = who as { kind?: unknown; id?: unknown };
    if (typeof r.kind === "string" && typeof r.id === "string" && r.kind !== PERSON) {
      const found = await platform().entities.lookup(orgId, r.kind, r.id).catch(() => null);
      if (!found) throw new ActionRefusal("That person's record is not here any more.");
      return { kind: await platform().entities.baseKindOf(orgId, r.kind), id: r.id, name: found.title };
    }
    return findReader(orgId, typeof r.id === "string" ? r.id : "");
  }
  const said = typeof who === "string" ? who.trim() : "";
  const all = await people(orgId);
  const exact = all.find((p) => p.id === said) ?? all.find((p) => p.name.toLowerCase() === said.toLowerCase());
  if (exact) return exact;
  throw new ActionRefusal(said ? `Nobody called ${said} is on the People list.` : "Say who read it.");
}

/** The oldest revision whose reading still counts for the one in force. */
export function readingCountsFrom(revisions: ReadonlyArray<Pick<Revision, "seq" | "status" | "read_again">>, inForce: number): number {
  const wereInUse = revisions.filter((r) => r.seq <= inForce && (r.status === "released" || r.status === "obsolete")).sort((a, b) => b.seq - a.seq);
  return (wereInUse.find((r) => r.read_again) ?? wereInUse.at(-1))?.seq ?? inForce;
}

/** Everyone who has to read a document and where they are with it, then anyone
 *  else who read it. Nobody has to read one that is not released. */
export async function readerStates(db: Db, orgId: string, e: Entry, revisions: readonly Revision[]): Promise<{ required: ReaderState[]; others: ReaderState[] }> {
  const named = e.read_by === "named" ? await db.selectFrom("knowledge_readers").selectAll().where("entry_id", "=", e.id).orderBy("reader_name").execute() : [];
  const required: Reader[] = e.read_by === "everyone" ? await people(orgId) : named.map((n) => ({ kind: n.reader_kind, id: n.reader_id, name: n.reader_name }));
  const acks = await db.selectFrom("knowledge_acknowledgements").selectAll().where("entry_id", "=", e.id).orderBy("acknowledged_at").execute();
  const byId = new Map(revisions.map((r) => [r.id, r]));
  const current = byId.get(e.current_revision_id ?? "");
  const from = current ? readingCountsFrom(revisions, current.seq) : 0;
  // The newest revision each person read.
  const last = new Map<string, { rev: Revision; at: Date; name: string }>();
  for (const a of acks) {
    const rev = byId.get(a.revision_id);
    const k = keyOf({ kind: a.reader_kind, id: a.reader_id });
    if (rev && rev.seq >= (last.get(k)?.rev.seq ?? 0)) last.set(k, { rev, at: a.acknowledged_at, name: a.reader_name });
  }
  const say = (r: Reader): ReaderState => {
    const l = last.get(keyOf(r));
    return { ...r, state: !l ? "unread" : current && l.rev.seq >= from ? "read" : "again", rev: l?.rev.rev ?? null, at: l?.at ?? null };
  };
  const must = new Set(required.map(keyOf));
  const others = [...last.entries()].filter(([k]) => !must.has(k)).map(([k, l]) => {
    const cut = k.indexOf(" ");
    return say({ kind: k.slice(0, cut), id: k.slice(cut + 1), name: l.name });
  });
  return { required: required.map(say), others };
}

export async function setReaders(db: Db, who: Who, entryId: string, readBy: ReadBy, readers: readonly Reader[]): Promise<Entry> {
  if (readBy === "named" && !readers.length) throw new ActionRefusal("Choose who has to read it.");
  const row = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await trx.selectFrom("knowledge_entries").selectAll().where("id", "=", entryId).forUpdate().executeTakeFirst();
    if (!e) throw new ActionRefusal("That entry is not here any more.");
    if (!e.controlled) throw new ActionRefusal(`${e.title} is not under revision control, so there is no revision to have read.`);
    const row = await trx.updateTable("knowledge_entries").set({ read_by: readBy, updated_at: new Date() }).where("id", "=", e.id).returningAll().executeTakeFirstOrThrow();
    await trx.deleteFrom("knowledge_readers").where("entry_id", "=", e.id).execute();
    if (readBy === "named") {
      const once = [...new Map(readers.map((r) => [keyOf(r), r])).values()];
      // check-then-insert: the entry's row is locked above and its readers were just removed
      await trx.insertInto("knowledge_readers").values(once.map((r) => ({ entry_id: e.id, reader_kind: r.kind, reader_id: r.id, reader_name: r.name }))).execute();
    }
    await log({ orgId: who.orgId, userId: who.userId, action: "document_readers_set", ref: entryRef(e.id), diff: { name: e.title, read_by: readBy === "named" ? readers.map((r) => r.name).join(", ") : readBy } });
    return row;
  });
  // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
  void platform().events.emit("knowledge.entry.updated", { orgId: who.orgId, entryId });
  return row;
}

/** Record that somebody read the revision in force. `rev` is the one they were
 *  looking at: read one, have another released under you, and it is not counted. */
export async function acknowledge(db: Db, who: Who, entryId: string, reader: Reader, rev: string | null): Promise<{ entry: Entry; revision: Revision; already: boolean }> {
  const out = await platform().activity.transaction(who.orgId, db, async (t, log) => {
    const trx = t as unknown as Db;
    const e = await trx.selectFrom("knowledge_entries").selectAll().where("id", "=", entryId).forUpdate().executeTakeFirst();
    if (!e) throw new ActionRefusal("That document is not here any more.");
    const revision = e.current_revision_id ? await trx.selectFrom("knowledge_revisions").selectAll().where("id", "=", e.current_revision_id).executeTakeFirst() : undefined;
    if (!revision) throw new ActionRefusal(`${e.title} has no released revision to read.`);
    if (rev && rev.trim().toLowerCase() !== revision.rev.toLowerCase()) throw new ActionRefusal(`Revision ${revision.rev} of ${e.title} was released since. Read that one.`);
    const row = await trx
      .insertInto("knowledge_acknowledgements")
      .values({ entry_id: e.id, revision_id: revision.id, reader_kind: reader.kind, reader_id: reader.id, reader_name: reader.name, recorded_by: who.userId })
      .onConflict((oc) => oc.columns(["revision_id", "reader_kind", "reader_id"]).doNothing())
      .returning("id")
      .executeTakeFirst();
    if (row) await log({ orgId: who.orgId, userId: who.userId, action: "document_read", ref: entryRef(e.id), diff: { name: e.title, rev: revision.rev, reader: reader.name } });
    return { entry: e, revision, already: !row };
  });
  // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
  if (!out.already) void platform().events.emit("knowledge.document.acknowledged", { orgId: who.orgId, entryId, title: out.entry.title, rev: out.revision.rev, reader: reader.name });
  return out;
}

/** The released documents this person still has to read. */
export async function toRead(db: Db, reader: Reader | null): Promise<Entry[]> {
  if (!reader) return [];
  return db
    .selectFrom("knowledge_entries as e")
    .selectAll("e")
    .where("e.controlled", "=", true)
    .where("e.doc_status", "=", "released")
    .where((eb) =>
      eb.or([
        ...(reader.kind === PERSON ? [eb("e.read_by", "=", "everyone")] : []),
        eb.and([
          eb("e.read_by", "=", "named"),
          eb.exists(eb.selectFrom("knowledge_readers as r").select("r.reader_id").whereRef("r.entry_id", "=", "e.id").where("r.reader_kind", "=", reader.kind).where("r.reader_id", "=", reader.id)),
        ]),
      ]),
    )
    // readingCountsFrom, in SQL: no reading at or after the newest released
    // revision that asked to be read again (or the first one ever in use).
    .where(
      sql<boolean>`not exists (
        select 1 from knowledge_acknowledgements a join knowledge_revisions ar on ar.id = a.revision_id
        where a.entry_id = e.id and a.reader_kind = ${reader.kind} and a.reader_id = ${reader.id}
          and ar.seq >= coalesce(
            (select max(seq) from knowledge_revisions where entry_id = e.id and read_again and status in ('released', 'obsolete')),
            (select min(seq) from knowledge_revisions where entry_id = e.id and status in ('released', 'obsolete'))))`,
    )
    .orderBy(byName("e.title"))
    .execute();
}
