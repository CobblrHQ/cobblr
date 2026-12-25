import { customFieldsReader } from "@cobblr/platform-contract/entity-metadata";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
// Entity-kind resolvers — let other modules + core-views read lists
// entities via platform().entities.lookup()/list() without knowing our tables.

import { registerRowHistoryWriter } from "@cobblr/platform-contract";
import { type Kysely } from "kysely";
import { platform, textSearchWhere, type ResolvedEntity } from "@cobblr/platform-contract";
import type { ListsDB } from "../db.js";

let registered = false;

export function registerListResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("lists:list", "lists_lists");
  registerRowHistoryWriter("lists:item", "lists_items");

  platform().entities.registerResolver("lists:list", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<ListsDB>;
    const row = await db.selectFrom("lists_lists").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? listToResolved(row, await customFieldsReader(orgId, "lists:list")) : null;
  });

  platform().entities.registerListResolver("lists:list", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<ListsDB>;
    let q = db.selectFrom("lists_lists").selectAll();
    // Workspace search hands every resolver its words. Ignoring them here made
    // every search return the first shopping lists, whatever was typed.
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["title", "description"] })!);
    const rows = (await groupListRows(db, q .orderBy("created_at", "desc"), query)) ?? await q
      .limit(Math.min(query.limit ?? 50, 200))
      .offset(query.offset ?? 0)
      .orderBy("created_at", "desc")
      .execute();
    const own = await customFieldsReader(orgId, "lists:list");
    return { items: rows.map((r) => listToResolved(r, own)) };
  });

  platform().entities.registerResolver("lists:item", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<ListsDB>;
    const row = await db.selectFrom("lists_items").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? itemToResolved(row, await customFieldsReader(orgId, "lists:item")) : null;
  });

  platform().entities.registerListResolver("lists:item", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<ListsDB>;
    let q = db.selectFrom("lists_items").selectAll();
    const listId = query.filter?.list_id;
    if (typeof listId === "string") q = q.where("list_id", "=", listId);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["title", "note"] })!);
    const rows = (await groupListRows(db, q.orderBy("created_at", "asc"), query)) ?? await q.limit(Math.min(query.limit ?? 100, 500)).offset(query.offset ?? 0).orderBy("created_at", "asc").execute();
    const own = await customFieldsReader(orgId, "lists:item");
    return { items: rows.map((r) => itemToResolved(r, own)) };
  });
}

function listToResolved(row: { id: string; title: string; description: string | null; metadata: unknown }, own: (metadata: unknown) => Record<string, unknown> | undefined): ResolvedEntity {
  return {
    kind: "lists:list",
    id: row.id,
    title: row.title,
    subtitle: row.description ?? undefined,
    detailUrl: `/lists/${row.id}`,
    fields: { title: row.title, description: row.description, metadata: own(row.metadata) },
  };
}

function itemToResolved(row: {
  id: string; list_id: string; title: string; note: string | null; qty: string | null; checked: boolean; metadata: unknown;
}, own: (metadata: unknown) => Record<string, unknown> | undefined): ResolvedEntity {
  return {
    kind: "lists:item",
    id: row.id,
    title: row.title,
    subtitle: row.qty ?? row.note ?? undefined,
    fields: { title: row.title, note: row.note, qty: row.qty, checked: row.checked, list_id: row.list_id, metadata: own(row.metadata) },
  };
}
