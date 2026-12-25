import { customFieldsReader } from "@cobblr/platform-contract/entity-metadata";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
// Entity-kind resolvers — let other modules + core-views read knowledge entries
// via platform().entities.lookup()/list() without knowing our table.

import { registerRowHistoryWriter } from "@cobblr/platform-contract";
import { type Kysely } from "kysely";
import { platform, type ResolvedEntity, textSearchWhere } from "@cobblr/platform-contract";
import type { KnowledgeDB } from "../db.js";
import { ENTRY_SEARCH } from "../search-columns.js";

let registered = false;

export function registerKnowledgeResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("knowledge:entry", "knowledge_entries");

  platform().entities.registerResolver("knowledge:entry", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<KnowledgeDB>;
    const row = await db
      .selectFrom("knowledge_entries")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? entryToResolved(row, await customFieldsReader(orgId, "knowledge:entry")) : null;
  });

  platform().entities.registerListResolver("knowledge:entry", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<KnowledgeDB>;
    let q = db.selectFrom("knowledge_entries").selectAll();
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
}

function entryToResolved(row: {
  id: string;
  title: string;
  body: string | null;
  kind: string | null;
  pinned: boolean;
  code: string | null;
  image_path: string | null;
  metadata: unknown;
}, own: (metadata: unknown) => Record<string, unknown> | undefined): ResolvedEntity {
  return {
    kind: "knowledge:entry",
    id: row.id,
    title: row.title,
    subtitle: row.kind ?? undefined,
    image_path: row.image_path ?? undefined,
    detailUrl: `/knowledge/${row.id}`,
    fields: {
      title: row.title,
      body: row.body,
      kind: row.kind,
      pinned: row.pinned,
      code: row.code,
      image_path: row.image_path,
      metadata: own(row.metadata),
    },
  };
}
