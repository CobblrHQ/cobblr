import { groupListRows } from "@cobblr/platform-contract/grouped-list";
// Entity-kind resolvers — the in-process bridge between
// platform.entities.lookup() and our tenant tables. Other modules
// (and the platform itself) call platform().entities.lookup(orgId,
// "inventory:part", id) and the platform routes here.

import { stockViews } from "./stock-shapes.js";
import { storageViews } from "./storage.js";
import { sheetViews } from "./sheets.js";
import { placeNames } from "@cobblr/platform-contract";
import { sql, type Kysely, type Selectable } from "kysely";
import { platform, type EntityListQuery, type FilterPredicate, type ResolvedEntity } from "@cobblr/platform-contract";
import { type InventoryDB } from "../db.js";
import { applyPartFilters, exactNumberFirst, applyPartSearch, applyPartSort } from "./part-query.js";
import { readsValues, refreshMeasureReadings } from "../measure-readings.js";
import { resolveDetailPath } from "@cobblr/platform-contract/instance-detail";
import type { Remaining } from "@cobblr/platform-contract/consumption-gauge";
import { remainingFor } from "./remaining.js";
import { annotateInstalled } from "./installed.js";
import { capacitySourceField } from "../consumption-unit.js";
import { UNIT_OF_KEY, openUnitsFor, openUnitsSummary, onHandCount, isLowStock } from "../on-hand.js";
import { availableOnHand } from "../stock-derived.js";
import { holdTarget, type StockHold } from "@cobblr/platform-contract/stock-free";
import { HOLDING_OF } from "@cobblr/platform-contract/holdings";

let registered = false;

export function registerInventoryResolvers(): void {
  if (registered) return;
  registered = true;

  platform().entities.registerResolver(
    "inventory:part",
    async (orgId, id) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      const row = await db.selectFrom("inventory_parts").selectAll().where("id", "=", id).executeTakeFirst();
      return row ? ((await resolvePartRows(orgId, db, [row])).get(row.id) ?? null) : null;
    },
    async (orgId, ids) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      return resolvePartRows(orgId, db, ids.length ? await db.selectFrom("inventory_parts").selectAll().where("id", "in", [...ids]).execute() : []);
    },
  );

  // List resolver — lets core-views (and future search) iterate the
  // kind without each consumer learning the inventory_parts table
  // shape. Supports limit/offset, optional free-text q on name +
  // description, and three filter dialects:
  //   filter.<top-level col>  → WHERE col = value          (native)
  //   filter._tag             → join through tags (D7)
  //   filter.<anything else>  → WHERE metadata ->> key = value (D8)
  // Shared parts list — used for the base `inventory:part` kind (all parts)
  // and, with an `instance` arg, for any inventory instance kind
  // (`<name>:item`), scoped to that instance's parts.
  /** A per-unit total counts what is left in the units already opened: the
   *  field a kind's capacity reads from (a yarn's length per skein) is value x
   *  the unopened count plus each record's open units, which hold their
   *  remainder in that same unit (consumption-unit.ts). Two full skeins and an
   *  opened one at 150 m are 550 m, not 400 (#5897). */
  const withOpenRemainders = async (orgId: string, query: EntityListQuery, instance?: string): Promise<EntityListQuery> => {
    const plan = query.group_plan;
    if (!plan) return query;
    const defs = await platform().entities.fieldsFor(orgId, instance ? `${instance}:item` : "inventory:part").catch(() => []);
    const source = capacitySourceField(defs.find((d) => d.name === "capacity")?.template ?? null);
    if (!source || !plan.fields.some((f) => f.name === source && f.times)) return query;
    const opened = sql<number>`(select sum(u.qty) from inventory_parts u where u.metadata->>${UNIT_OF_KEY} = (data->>'id') and u.qty > 0)`;
    // The plan itself: the platform reads its result back off this object.
    plan.plus = { ...(plan.plus ?? {}), [source]: opened };
    return query;
  };

  const partsListResolver = async (orgId: string, asked: EntityListQuery, instance?: string) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
    // "Hide unavailable" is a view filter over what is installed, not a
    // column: taken out before the column filters read it as a field name.
    const { hide_unavailable: hideFlag, ...restFilter } = asked.filter ?? {};
    const hideUnavailable = hideFlag === true || hideFlag === "true" || hideFlag === "1";
    const query: EntityListQuery = { ...asked, ...(asked.filter ? { filter: restFilter } : {}) };
    const limit = Math.min(query.limit ?? 50, 200);
    const offset = query.offset ?? 0;
    if (readsValues(query)) await refreshMeasureReadings(db, { instance });
    let q = db.selectFrom("inventory_parts").selectAll();
    if (instance) q = q.where("instance", "=", instance as never);
    // Out of use is out of the list, as on the module's own list, unless the
    // query names `archived` itself (a "Retired tools" view does). A saved
    // view on the dashboard listed the opened skein beside the yarn it was
    // opened from, because the unit is kept out of the way as archived and
    // this door had no default (#2848).
    const namesArchived =
      query.include_retired === true || query.filter?.archived !== undefined || (query.where ?? []).some((p) => p.col === "archived");
    if (!namesArchived) q = q.where("archived", "=", false);
    q = applyPartSearch(q, query.q, { unreadable: query.unreadable });
    const unapplied: FilterPredicate[] = [];
    q = applyPartFilters(q, query, { unapplied });
    const sortedQ = applyPartSort(exactNumberFirst(q, query.q), query.sort);
    const assigned = sql<number>`coalesce((select sum(a.qty) from inventory_allocations a where a.part_id = inventory_parts.id and a.status = 'reserved'), 0)`;
    const groupedQ = query.group_plan ? sortedQ.select([
      assigned.as("assigned_qty"),
      sql<number>`inventory_parts.qty - ${assigned}`.as("available_qty"),
      sql<string>`(select c.name from inventory_categories c where c.id = inventory_parts.category_id)`.as("category_name"),
    ]) : sortedQ;
    // The total is a COUNT over the same filters, not a walk: an assistant's
    // "how many" walked the list a page at a time to a 5000-row cap and said
    // "5000, incomplete" for a workspace it could have counted in one query
    // (#4789). "Hide unavailable" is decided per row below, after the query,
    // so a count would not match it and is left out then.
    const [rows, counted] = await Promise.all([
      (async () => (await groupListRows(db, groupedQ, await withOpenRemainders(orgId, query, instance))) ?? await sortedQ.limit(limit).offset(offset).execute())(),
      hideUnavailable ? Promise.resolve(null) : q.clearSelect().select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirst(),
    ]);
    const [names, places, left, held, opened, inst, figures] = await Promise.all([
      categoryNames(db, rows),
      locationNames(orgId, rows),
      remainingFor(orgId, db, rows),
      reservedFor(db, rows),
      openUnitsFor(db, rows.map((r) => r.id)),
      annotateInstalled(orgId, rows.map((r) => ({ id: r.id, qty: Number(r.qty), approximate_qty: r.approximate_qty == null ? null : Number(r.approximate_qty) }))),
      stockFiguresFor(orgId, db, rows),
    ]);
    const areas = await sheetViews(db, rows);
    const stocks = await stockViews(db, rows);
    const instOf = new Map(inst.map((i) => [i.id, i]));
    const items = rows
      .map((r) => {
        const base = withReserved(toResolvedPart(r, names.get(r.category_id ?? "") ?? null, places.get(r.id) ?? null, left.get(r.id) ?? null), r, held, opened);
        const sheet = areas.get(r.id);
        const stock = stocks.get(r.id);
        const e = { ...base, fields: { ...base.fields, ...figures.get(r.id), stock, stock_used: stock?.used ?? 0, ...(sheet ? { sheet_geometry: sheet } : {}) } };
        const i = instOf.get(r.id);
        return i ? { ...e, fields: { ...e.fields, installed_qty: i.installed_qty, spare_qty: i.spare_qty, installed_in: i.installed_in } } : e;
      })
      .filter((e) => !hideUnavailable || Number((e.fields as { spare_qty?: unknown }).spare_qty ?? 1) > 0);
    return {
      items,
      ...(counted ? { total: Number(counted.n) } : {}),
      ...(unapplied.length ? { unapplied } : {}),
    };
  };
  // SCOPED TO THE DEFAULT INSTANCE, deliberately. This used to pass no
  // instance, which made the base kind a silent union of EVERY instance's
  // rows: a workspace with a Groceries table saw its groceries a second time
  // under plain Inventory - "Inventory - What's on hand" listed three items
  // while the Inventory page itself showed zero, because the module CRUD
  // scopes to the default instance and this resolver did not. Two doors, one
  // workspace, contradictory counts - and the documented contract ("instances
  // never mix") broken on the door views/search/AI all read through.
  platform().entities.registerListResolver("inventory:part", (orgId, query) =>
    partsListResolver(orgId, query, "inventory"),
  { textOps: true, tags: true });
  // Instance kinds (`<name>:item`) → this module's parts scoped to the instance.
  // Lets a Wardrobe/Filament/… instance's items flow through views/data/search.
  platform().entities.registerInstanceListResolver("inventory", (orgId, instance, query) =>
    partsListResolver(orgId, query, instance),
  { textOps: true, tags: true });
  // Single-entity twin — a `<name>:item` LOOKUP resolves the part by id scoped to
  // the instance, so instance detail/lookup resolves + gets computed fields the
  // same as the base inventory:part kind.
  platform().entities.registerInstanceResolver(
    "inventory",
    async (orgId, instance, id) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      const row = await db.selectFrom("inventory_parts").selectAll().where("id", "=", id).where("instance", "=", instance as never).executeTakeFirst();
      return row ? ((await resolvePartRows(orgId, db, [row])).get(row.id) ?? null) : null;
    },
    async (orgId, instance, ids) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      return resolvePartRows(orgId, db, ids.length ? await db.selectFrom("inventory_parts").selectAll().where("id", "in", [...ids]).where("instance", "=", instance as never).execute() : []);
    },
  );
}

/** Parts as the platform reads them, a page at a time: every related read
 *  (category, place, what is left, storage, sheet, stock) is one statement for
 *  the page, not one per part. The dashboard's activity named 100 parts one at
 *  a time, eight statements each, 1,968 a request on staging (#9021). */
async function resolvePartRows(orgId: string, db: Kysely<InventoryDB>, rows: Array<Selectable<InventoryDB["inventory_parts"]>>): Promise<Map<string, ResolvedEntity>> {
  const out = new Map<string, ResolvedEntity>();
  if (!rows.length) return out;
  const [categories, places, remaining, readiness, sheets, stocks, held, opened, figures] = await Promise.all([
    categoryNames(db, rows),
    locationNames(orgId, rows),
    remainingFor(orgId, db, rows),
    storageViews(db, orgId, rows as never),
    sheetViews(db, rows),
    stockViews(db, rows),
    reservedFor(db, rows),
    openUnitsFor(db, rows.map((r) => r.id)),
    stockFiguresFor(orgId, db, rows),
  ]);
  for (const row of rows) {
    const resolved = withReserved(toResolvedPart(row, categories.get(row.category_id ?? "") ?? null, places.get(row.id) ?? null, remaining.get(row.id) ?? null), row, held, opened);
    const ready = readiness.get(row.id);
    if (ready) resolved.fields.storage_readiness = ready;
    const sheet = sheets.get(row.id);
    const stock = stocks.get(row.id);
    out.set(row.id, { ...resolved, fields: { ...resolved.fields, ...figures.get(row.id), stock, stock_used: stock?.used ?? 0, ...(sheet ? { sheet_geometry: sheet } : {}) } });
  }
  return out;
}

/** Where each row is, by name. "Where is my lamp" was answered with the
 *  collection because the resolved record carried a location id and no name
 *  (2026-09-13); a thing inside a Backpack has the Backpack's line. */
function locationNames(orgId: string, rows: ReadonlyArray<{ id: string; location_id?: string | null }>): Promise<Map<string, string>> {
  return placeNames(orgId, "inventory:part", rows);
}

/** The names of the categories these rows are filed under, one query. Kept
 *  out of the part queries themselves: a join there would make every
 *  unqualified column in the filter dialects ambiguous (both tables have a
 *  name), and a category is a lookup, not a filter. */
async function categoryNames(
  db: Kysely<InventoryDB>,
  rows: ReadonlyArray<{ category_id?: string | null }>,
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.category_id).filter((id): id is string => !!id))];
  if (!ids.length) return new Map();
  const cats = await db.selectFrom("inventory_categories").select(["id", "name"]).where("id", "in", ids).execute();
  return new Map(cats.map((c) => [c.id, c.name]));
}

/** What is reserved of each row, in ONE query for the page. */
async function reservedFor(db: Kysely<InventoryDB>, rows: readonly { id: string }[]): Promise<Map<string, number>> {
  if (rows.length === 0) return new Map();
  const sums = await db
    .selectFrom("inventory_allocations")
    .select(["part_id", sql<string>`sum(qty)`.as("held")])
    .where("status", "=", "reserved")
    .where("part_id", "in", rows.map((r) => r.id))
    .groupBy("part_id")
    .execute();
  return new Map(sums.map((x) => [x.part_id, Number(x.held)]));
}

/** What every other module needs to answer "how many are free for this"
 *  (stock-free.ts): what is held, by what it is held for, and what the thing
 *  holds across every place it is kept (a card at the closet with 0 and 40 on
 *  an ambulance is 40, not 0). Two statements for the page, the second only
 *  when a row is a card with places. */
async function stockFiguresFor(
  orgId: string,
  db: Kysely<InventoryDB>,
  rows: ReadonlyArray<{ id: string; qty: string; instance: string }>,
): Promise<Map<string, { holds: StockHold[]; stock_total: number }>> {
  const out = new Map<string, { holds: StockHold[]; stock_total: number }>();
  if (rows.length === 0) return out;
  const ids = rows.map((r) => r.id);
  const held = await db
    .selectFrom("inventory_allocations")
    .select(["part_id", "target_module", "target_entity_type", "target_entity_id", sql<string>`sum(qty)`.as("qty")])
    .where("status", "=", "reserved")
    .where("part_id", "in", ids)
    .groupBy(["part_id", "target_module", "target_entity_type", "target_entity_id"])
    .execute();
  const holdsOf = new Map<string, StockHold[]>();
  for (const h of held) holdsOf.set(h.part_id, [...(holdsOf.get(h.part_id) ?? []), { qty: Number(h.qty), target: holdTarget(h.target_module, h.target_entity_type, h.target_entity_id) }]);
  const places = new Map<string, number>();
  const byKind = new Map<string, string[]>();
  for (const r of rows) {
    const kind = r.instance === "inventory" || !r.instance ? "inventory:part" : `${r.instance}:item`;
    byKind.set(kind, [...(byKind.get(kind) ?? []), r.id]);
  }
  for (const [kind, cardIds] of byKind) {
    const pairs = await platform().pairings.findByTargets({ orgId, sourceKind: kind, targetKind: kind, targetIds: cardIds, relationshipKind: HOLDING_OF });
    if (!pairs.length) continue;
    const qtys = await db.selectFrom("inventory_parts").select(["id", "qty"]).where("id", "in", pairs.map((p) => p.sourceId)).execute();
    const qtyOf = new Map(qtys.map((q) => [q.id, Number(q.qty)]));
    for (const p of pairs) places.set(p.targetId, (places.get(p.targetId) ?? 0) + (qtyOf.get(p.sourceId) ?? 0));
  }
  for (const r of rows) out.set(r.id, { holds: holdsOf.get(r.id) ?? [], stock_total: Math.round((Number(r.qty) + (places.get(r.id) ?? 0)) * 1e9) / 1e9 });
  return out;
}

/** A part's record carries its instance and the stock figures the parts list
 *  shows, from the same rules (on-hand.ts, stock-derived.ts): what is on hand
 *  (the unopened count and every open unit still holding something), what is
 *  reserved, what is Available and whether it is low. So a reader in another
 *  module, Cobb and Search (a pattern matching its yarn) see what the stash
 *  page sees. The record used to count only the unopened ones, so the last
 *  skein opened read 0 available beside the list's 1, and its single read
 *  carried no figure at all (#7921 class 6). */
function withReserved(
  e: ResolvedEntity,
  row: { id: string; qty: string; instance: string; min_qty: string | null; approximate_qty?: string | null },
  held: Map<string, number>,
  opened: Map<string, Array<{ qty: number }>>,
): ResolvedEntity {
  const assigned = held.get(row.id) ?? 0;
  const qty = Number.isFinite(Number(row.qty)) ? Number(row.qty) : 0;
  const onHand = onHandCount(qty, openUnitsSummary(opened.get(row.id) as never)?.remaining ?? []);
  const minQty = row.min_qty == null ? null : Number(row.min_qty);
  const approximate = row.approximate_qty == null ? null : Number(row.approximate_qty);
  return {
    ...e,
    fields: {
      ...e.fields,
      instance: row.instance,
      assigned_qty: assigned,
      available_qty: availableOnHand({ qty, available_qty: qty - assigned, on_hand: onHand }),
      on_hand: onHand,
      low_stock: isLowStock({ onHand, assigned, minQty, approximate }),
    },
  };
}

/** The values set: a blank text, a null and an unticked box are left out. */
function held(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null && v !== undefined && v !== false && v !== ""));
}

export function toResolvedPart(row: {
  id: string;
  asset_id?: number;
  serial_number?: string | null;
  model_number?: string | null;
  assigned_to?: string | null;
  warranty_expires?: string | null;
  lifetime_warranty?: boolean;
  warranty_details?: string | null;
  insured?: boolean;
  name: string;
  description: string | null;
  qty: string;
  unit: string;
  cost: string | null;
  min_qty: string | null;
  manufacturer: string | null;
  supplier_url: string | null;
  image_path: string | null;
  notes: string | null;
  instance: string;
  location_id?: string | null;
  approximate_qty?: string | null;
  estimated_at?: Date | null;
  metadata: unknown;
  archived?: boolean;
  state?: string;
  category_id?: string | null;
  owner_kind?: string | null;
  owner_id?: string | null;
  owner_name?: string | null;
}, categoryName: string | null = null, locationName: string | null = null, remaining: Remaining | null = null): ResolvedEntity {
  const qty = Number(row.qty);
  // A skinned instance's items live at /instances/<name>/items/:id; the default
  // ("inventory") instance lives at the base /inventory/parts/:id. Without this,
  // clicking an instance item (e.g. a Filament TYPE in `filament-types`) from any
  // surface that uses the resolved detailUrl — a saved view, the dashboard,
  // search — navigated to the base route, which scopes to the default instance →
  // "part not found".
  const namedInstance = row.instance && row.instance !== "inventory" ? row.instance : null;
  const detailUrl = resolveDetailPath({
    kind: "inventory:part",
    id: row.id,
    instance: namedInstance,
    detailUrl: null,
    baseDetailRoute: "/inventory/parts/{id}",
  })!;
  return {
    kind: "inventory:part",
    id: row.id,
    instance: namedInstance,
    // Archived is inventory's word for "out of use". Reported generically so a
    // sweeper in another module can honour it without knowing this table.
    ...(row.archived ? { retired: true } : {}),
    title: row.name,
    subtitle: row.manufacturer ?? undefined,
    image_path: row.image_path ?? undefined,
    detailUrl,
    fields: {
      asset_id: row.asset_id ?? null,
      // What a part says only when it says it: a serial, a model, a warranty
      // or "insured" nobody set is no value, so a send never offers to map an
      // unset Lifetime warranty and an export's blank cell matches (#8710).
      ...held({ serial_number: row.serial_number, model_number: row.model_number, assigned_to: row.assigned_to, warranty_expires: row.warranty_expires, lifetime_warranty: row.lifetime_warranty, warranty_details: row.warranty_details, insured: row.insured, archived: row.archived, owner_name: row.owner_name, owner_kind: row.owner_kind, owner_id: row.owner_id }),
      name: row.name,
      state: row.state ?? "active",
      description: row.description,
      qty: Number.isFinite(qty) ? qty : 0,
      unit: row.unit,
      cost: row.cost == null ? null : Number(row.cost),
      min_qty: row.min_qty == null ? null : Number(row.min_qty),
      manufacturer: row.manufacturer,
      supplier_url: row.supplier_url,
      image_path: row.image_path,
      notes: row.notes,
      // What it is filed under, by name. Rice under Grocery IS grocery: a
      // view, a search, the assistant and the no-AI move planner all read a
      // record through here, and none of them could tell until this was said.
      // Named as the parts list route names it, so the two shapes stay one.
      category_name: categoryName,
      // Where it lives — the scan "already tracked" banner shows it, and
      // move-mode uses it to skip entities already in the active bin. Named
      // too, as the parts list route names it: the assistant reads a record
      // through here and cannot say a uuid, so without the name "where is my
      // lamp" was answered with the collection (2026-09-13).
      location_id: row.location_id ?? null,
      location_name: locationName,
      // An estimate, when this record stands for "roughly this many, jumbled".
      // Exposed through the resolver so a CONTAINER can roll its contents up
      // ("10 kinds, roughly 50") without inventory-specific knowledge, and so
      // the card can pick its shape from the signal rather than being told.
      approximate_qty: row.approximate_qty == null ? null : Number(row.approximate_qty),
      estimated_at: row.estimated_at ?? null,
      // What is LEFT, from the running balance (consumption-gauge.ts): the
      // unopened count, each open unit's remainder and, when they add up in
      // one measure, the total. A reader never works it out from a capacity,
      // which is the size of one unit, not what is left (#3651).
      ...(remaining ? { remaining } : {}),
      metadata: row.metadata,
    },
  };
}
