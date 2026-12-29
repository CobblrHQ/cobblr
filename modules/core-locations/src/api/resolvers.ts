import { placeTitles } from "./place-titles.js";
import { customFieldsReader } from "@cobblr/platform-contract/entity-metadata";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
import { registerDeletedPlacesHeal } from "../heal-deleted-records.js";
// Entity-kind resolvers for core-locations. Lets every module that
// references a location_id resolve it back to a human-displayable
// chip without knowing the locations table shape.

import { platform, type ResolvedEntity, textSearchWhere } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import type { CoreLocationsDB } from "../db.js";
import { byName } from "@cobblr/platform-contract/name-order";

let registered = false;

export function registerLocationsResolvers(): void {
  if (registered) return;
  registered = true;
  registerDeletedPlacesHeal();

  platform().entities.registerResolver(
    "core-locations:location",
    async (orgId, id) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<CoreLocationsDB>;
      const row = await db
        .selectFrom("core_locations_locations")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row) return null;
      const place = toResolved(row, await customFieldsReader(orgId, "core-locations:location"));
      // Only a caption that another place carries too needs the whole tree; one place is looked up far too often to read it every time.
      const label = row.short_name || row.name;
      const twin = await db.selectFrom("core_locations_locations").select("id").where("id", "!=", row.id)
        .where(sql<string>`lower(coalesce(nullif(short_name, ''), name))`, "=", label.toLowerCase()).limit(1).executeTakeFirst();
      if (!twin) return { ...place, title: label };
      const titles = placeTitles(await db.selectFrom("core_locations_locations").select(["id", "name", "short_name", "parent_id"]).execute());
      return { ...place, title: titles.get(row.id) ?? label };
    },
    async (orgId, ids) => {
      if (!ids.length) return new Map();
      const db = (await platform().tenants.getDb(orgId)) as Kysely<CoreLocationsDB>;
      const rows = await db.selectFrom("core_locations_locations").selectAll().where("id", "in", [...ids]).execute();
      if (!rows.length) return new Map();
      const titles = placeTitles(await db.selectFrom("core_locations_locations").select(["id", "name", "short_name", "parent_id"]).execute());
      const own = await customFieldsReader(orgId, "core-locations:location");
      return new Map(rows.map(row => [row.id, { ...toResolved(row, own), title: titles.get(row.id) ?? row.name }]));
    },
  );

  platform().entities.registerListResolver(
    "core-locations:location",
    async (orgId, query) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<CoreLocationsDB>;
      const limit = Math.min(query.limit ?? 50, 200);
      const offset = query.offset ?? 0;
      let q = db.selectFrom("core_locations_locations").selectAll();
      if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["name", "short_name", "kind"], json: ["metadata"] })!);
      if (query.filter) {
        for (const [key, val] of Object.entries(query.filter)) {
          if (val === undefined || val === null) continue;
          if (key === "kind" && typeof val === "string") {
            q = q.where("kind", "=", val as "area" | "container");
            continue;
          }
          if (key === "parent_id" && typeof val === "string") {
            q = q.where("parent_id", "=", val);
            continue;
          }
          if (key === "_tag") {
            const tagName = String(val).trim().toLowerCase();
            q = q.where(sql<boolean>`exists (
              select 1 from core_tags_assignments a
              join core_tags_tags t on t.id = a.tag_id
              where a.source_module = 'core-locations'
                and a.source_type = 'location'
                and a.source_id = core_locations_locations.id
                and lower(t.name) = ${tagName}
            )`);
            continue;
          }
          // Fall through to metadata field lookup.
          q = q.where(sql<boolean>`metadata ->> ${key} = ${String(val)}`);
        }
      }
      const [rows, counted] = await Promise.all([
        (async () => (await groupListRows(db, q.orderBy("depth").orderBy("position").orderBy(byName("name")), query)) ?? await q
          // Match the /locations list endpoint's order EXACTLY so the user's
          // manual sibling order (set by drag → `position`) is honoured
          // EVERYWHERE locations surface through the generic layer — pickers,
          // the labels browser, other modules' location dropdowns — not just on
          // the Locations page. Shallow first, then manual order, then natural
          // name as the tiebreaker.
          .orderBy("depth")
          .orderBy("position")
          .orderBy(byName("name"))
          .limit(limit)
          .offset(offset)
          .execute())(),
        q.clearSelect().select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirst(),
      ]);
      const titles = rows.length ? placeTitles(await db.selectFrom("core_locations_locations").select(["id", "name", "short_name", "parent_id"]).execute()) : new Map<string, string>();
      const own = await customFieldsReader(orgId, "core-locations:location");
      return { items: rows.map((row) => ({ ...toResolved(row, own), title: titles.get(row.id) ?? row.name })), total: Number(counted?.n ?? 0) };
    },
    { tags: true },
  );
}

function toResolved(row: {
  id: string;
  name: string;
  short_name: string | null;
  description: string | null;
  image_path: string | null;
  metadata?: Record<string, unknown> | null;
  kind: "area" | "container";
  parent_id: string | null;
  depth: number;
  position?: number;
}, own: (metadata: unknown) => Record<string, unknown> | undefined): ResolvedEntity {
  return {
    kind: "core-locations:location",
    id: row.id,
    title: row.short_name ?? row.name,
    subtitle: row.kind,
    fields: {
      name: row.name,
      short_name: row.short_name,
      description: row.description,
      image_path: row.image_path,
      kind: row.kind,
      parent_id: row.parent_id,
      depth: row.depth,
      position: row.position,
      // Declared interior size ({x,y,z} in mm). Of the rest of the blob only
      // the workspace's own fields are exposed; what the module keeps there
      // (the floor plan) stays its own.
      interior_mm: (row.metadata as { interior_mm?: unknown } | null)?.interior_mm ?? null,
      metadata: own(row.metadata),
    },
  };
}
