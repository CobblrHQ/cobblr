import { coerceMetadata, customFieldsReader } from "@cobblr/platform-contract/entity-metadata";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
// Entity-kind resolvers — let other modules + core-views read knowledge entries
// via platform().entities.lookup()/list() without knowing our table.

import { registerRowHistoryWriter } from "@cobblr/platform-contract";
import { type Kysely } from "kysely";
import { platform, type ResolvedEntity, textSearchWhere } from "@cobblr/platform-contract";
import type { Entry, KnowledgeDB, Revision } from "../db.js";
import { OPEN, statusWords } from "../documents.js";
import { releaseDue } from "../release-due.js";
import { ENTRY_SEARCH, REVISION_SEARCH } from "../search-columns.js";

let registered = false;

export function registerKnowledgeResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("knowledge:entry", "knowledge_entries", { refuse: async (db, image) => {
    const now = await (db as Kysely<KnowledgeDB>).selectFrom("knowledge_entries").selectAll().where("id", "=", String(image.id)).executeTakeFirst();
    const same = (["title", "body", "image_path", "controlled", "current_revision_id", "doc_status", "rev"] as const).every((k) => image[k] === undefined || image[k] === now?.[k]);
    return (now?.controlled || image.controlled === true) && !same ? "This is a controlled document, so an earlier version cannot be put back over it. Start a revision from the text you want." : null;
  } });
  registerRowHistoryWriter("knowledge:revision", "knowledge_revisions", { refuse: async (db, image) => {
    const now = await (db as Kysely<KnowledgeDB>).selectFrom("knowledge_revisions").select(["rev", "status"]).where("id", "=", String(image.id)).executeTakeFirst();
    return now?.status === "draft" && image.status === "draft" ? null : `Revision ${now?.rev ?? ""} was sent for approval, so its text can no longer change.`;
  } });

  platform().entities.registerResolver("knowledge:entry", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<KnowledgeDB>;
    await releaseDue(db, orgId);
    const row = await db
      .selectFrom("knowledge_entries")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? entryToResolved(row, await customFieldsReader(orgId, "knowledge:entry")) : null;
  });

  platform().entities.registerListResolver("knowledge:entry", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<KnowledgeDB>;
    await releaseDue(db, orgId);
    let q = db.selectFrom("knowledge_entries").selectAll();
    const controlled = query.filter?.controlled;
    if (controlled === true || controlled === "true") q = q.where("controlled", "=", true);
    const status = query.filter?.doc_status;
    if (status === "unreleased" || status === "released" || status === "obsolete") q = q.where("doc_status", "=", status);
    const kind = query.filter?.kind;
    if (typeof kind === "string") q = q.where("kind", "=", kind);
    const pinned = query.filter?.pinned;
    if (pinned === true || pinned === "true") q = q.where("pinned", "=", true);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { ...ENTRY_SEARCH, unreadable: query.unreadable })!);
    const rows = (await groupListRows(db, q .orderBy("updated_at", "desc"), query)) ?? await q
      .limit(Math.min(query.limit ?? 50, 500))
      .offset(query.offset ?? 0)
      .orderBy("updated_at", "desc")
      .execute();
    const own = await customFieldsReader(orgId, "knowledge:entry");
    return { items: rows.map((r) => entryToResolved(r, own)) };
  });

  platform().entities.registerResolver("knowledge:revision", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<KnowledgeDB>;
    const row = await db.selectFrom("knowledge_revisions").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? revisionToResolved(row) : null;
  });

  platform().entities.registerListResolver("knowledge:revision", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<KnowledgeDB>;
    let q = db.selectFrom("knowledge_revisions").selectAll();
    const entry = query.filter?.entry_id;
    if (typeof entry === "string") q = q.where("entry_id", "=", entry);
    const status = query.filter?.status;
    if (status === "draft" || status === "in_review" || status === "approved" || status === "released" || status === "obsolete") q = q.where("status", "=", status);
    if (query.q?.trim()) {
      q = q.where((eb) => textSearchWhere(eb, query.q, { ...REVISION_SEARCH, unreadable: query.unreadable })!);
      // A search meets the released text as the entry itself. An old revision
      // beside it, by the same name, is how somebody works to the wrong sheet:
      // it is in the document's own history, or a view that asks for it.
      if (!status) q = q.where("status", "in", OPEN);
    }
    const rows = (await groupListRows(db, q.orderBy("updated_at", "desc"), query)) ?? (await q
      .limit(Math.min(query.limit ?? 50, 500))
      .offset(query.offset ?? 0)
      .orderBy("updated_at", "desc")
      .execute());
    return { items: rows.map(revisionToResolved) };
  });
}

function revisionToResolved(r: Revision): ResolvedEntity {
  const words = statusWords(r);
  return {
    kind: "knowledge:revision",
    id: r.id,
    title: `${r.title}, revision ${r.rev}`,
    subtitle: words.charAt(0).toUpperCase() + words.slice(1),
    image_path: r.image_path ?? undefined,
    detailUrl: `/knowledge/revisions/${r.id}`,
    fields: { ...coerceMetadata(r.metadata), title: r.title, rev: r.rev, status: r.status, change_notes: r.change_notes, effective_date: r.effective_date, read_again: r.read_again, entry_id: r.entry_id, body: r.body, released_at: r.released_at, obsoleted_at: r.obsoleted_at },
  };
}

function entryToResolved(row: Entry, own: (metadata: unknown) => Record<string, unknown> | undefined): ResolvedEntity {
  return {
    kind: "knowledge:entry",
    id: row.id,
    title: row.title,
    subtitle: [row.kind, row.controlled ? (row.doc_status === "released" ? `Rev ${row.rev}` : row.doc_status === "obsolete" ? "Obsolete" : "Not released") : null].filter(Boolean).join(", ") || undefined,
    image_path: row.image_path ?? undefined,
    detailUrl: `/knowledge/${row.id}`,
    fields: {
      title: row.title,
      body: row.body,
      kind: row.kind,
      pinned: row.pinned,
      code: row.code,
      image_path: row.image_path,
      controlled: row.controlled,
      doc_status: row.doc_status,
      rev: row.rev,
      effective_date: row.effective_date,
      metadata: own(row.metadata),
    },
  };
}
