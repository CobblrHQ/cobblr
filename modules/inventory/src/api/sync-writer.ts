// In-process entity writer for inventory:part.
//
// The isolation-clean way for another module to READ + WRITE a part without
// touching inventory's table directly (module-isolation) or looping through the
// HTTP route. core-mobility uses it to stamp `away_since` / return an item home;
// core-integrations' sync engine uses it to MIRROR a full external item.
//
// It maps every native inventory column the caller supplies (a sync source
// brings serial / warranty / cost / manufacturer …) — anything with no native
// column rides in `metadata`. Only keys actually present in `fields` are
// written, so a partial write (core-mobility stamping one metadata key) touches
// nothing else, and a full mirror (the Homebox sync) lands every column.
//
// DELIBERATELY SILENT — update() does NOT emit `inventory.part.updated`. A
// reactor like core-mobility runs ON that event and writes back to the same
// part; an emit here would re-fire the wire. (Contrast machines' writer, which
// emits for the sync engine — inventory's writer-consumers today are a same-part
// reactor + the sync engine's own upsert, so silence is correct. Add an opt-in
// emit if a future sync TARGET needs the downstream cascade.)

import { stockUnitRefusal } from "../stock-unit.js";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { PartCreate, PartUpdate } from "./part-fields.js";
import { ActionRefusal, findRowIdByKey, mergeRowMetadata, platform, restoreRow, snapshotRow, snapshotRowTree, restoreRowTree, rowVersionOf, updateRowAt } from "@cobblr/platform-contract";
import { storedPicture } from "@cobblr/platform-contract/image-reference";
import { sql, type Kysely } from "kysely";
import type { InventoryDB } from "../db.js";
import { costOnOwned, ownerOf } from "../owner.js";
import { restartOpening } from "./stock-ledger.js";
import { adoptAxisValuesInto } from "./adopt-axis-values.js";

let registered = false;

/** What the page's route would be handed for the columns this writer writes,
 *  each in the shape this writer already coerced it to (a count that arrives as
 *  text is a number, an empty string is none). The picture and the metadata bag
 *  are read by the writer itself. */
function bodyOf(fields: Record<string, unknown>): Record<string, unknown> {
  const has = (k: string): boolean => k in fields && fields[k] !== undefined;
  const body: Record<string, unknown> = {};
  if (has("name")) body.name = String(fields.name);
  for (const k of ["description", "category_id", "location_id", "manufacturer", "supplier_url", "notes", "serial_number", "model_number", "warranty_details"]) {
    if (has(k)) body[k] = asStr(fields[k]);
  }
  if (has("unit") && asStr(fields.unit) != null) body.unit = asStr(fields.unit);
  if (has("qty") && asNum(fields.qty) != null) body.qty = Number(asNum(fields.qty));
  for (const k of ["cost", "min_qty"]) if (has(k)) body[k] = asNum(fields[k]) == null ? null : Number(asNum(fields[k]));
  if (has("warranty_expires")) body.warranty_expires = asDate(fields.warranty_expires);
  for (const k of ["lifetime_warranty", "insured", "archived"]) if (has(k)) body[k] = asBool(fields[k]);
  return body;
}

/** The fields, held to what the page's route holds a body to; what comes back
 *  is the fields with those columns as the schema read them. */
function checked(fields: Record<string, unknown>, creating: boolean): Record<string, unknown> {
  const parsed = creating ? PartCreate.safeParse(bodyOf(fields)) : PartUpdate.safeParse(bodyOf(fields));
  if (!parsed.success) throw new Error(invalidBodyMessage(parsed.error.issues));
  return { ...fields, ...parsed.data };
}

/** What `update` and `updateIf` write for these fields. */
async function patchOf(db: Kysely<InventoryDB>, id: string, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
  const patch: Record<string, unknown> = { updated_at: new Date(), ...nativeValues(checked(fields, false)) };
  if (typeof patch.unit === "string") {
    const refusal = await stockUnitRefusal(db, id, patch.unit);
    if (refusal) throw new ActionRefusal(refusal);
  }
  if (patch.cost !== undefined && patch.cost !== null) {
    const { owner_name: owner } = await ownerOf(db, id);
    if (owner) throw new ActionRefusal(costOnOwned(owner));
  }
  if (fields.metadata !== undefined) {
    patch.metadata = sql`${JSON.stringify(fields.metadata ?? {})}::jsonb`;
  }
  return patch;
}

/** Run a write that may set the count. A mirrored or put-back count has no
 *  ledger line (see the header), so the number check starts again from it. */
async function writingCount<T>(db: Kysely<InventoryDB>, id: string, setsCount: boolean, write: (db: Kysely<InventoryDB>) => Promise<T>): Promise<T> {
  if (!setsCount) return write(db);
  return db.transaction().execute(async trx => {
    const count = () => trx.selectFrom("inventory_parts").select("qty").where("id", "=", id);
    const before = await count().forUpdate().executeTakeFirst();
    const result = await write(trx);
    if (!before) return result;
    const after = await count().executeTakeFirst();
    if (after && Number(after.qty) !== Number(before.qty)) await restartOpening(trx, id);
    return result;
  });
}

/** Columns the system keeps up to date by itself, never a person's data, so a
 *  record's snapshot leaves them out. Concurrency bookkeeping advances across
 *  undo. A part's value readings ("100nF" is 1e-7) are filled in by the first
 *  search that reads values (refreshMeasureReadings), and a snapshot that held
 *  them made one search look like an edit to every part an import had just
 *  written, so Undo held them all (#8726). A restore leaves them to be read
 *  again from the restored text. */
export const DERIVED_COLUMNS = ["stock_revision", "measures", "measures_for", "measures_key", "search_blob"] as const;

export function registerInventoryWriter(): void {
  if (registered) return;
  registered = true;

  platform().entities.registerWriter("inventory:part", {
    counters: {
      defs: [{ key: "stock_used", label: "stock use" }],
      async read(orgId, id) {
        const db = await platform().tenants.getDb(orgId) as Kysely<InventoryDB>;
        const row = await db.selectFrom("inventory_stock").select("used").where("part_id", "=", id).executeTakeFirst();
        return { stock_used: row ? Number(row.used) : null };
      },
    },
    table: "inventory_parts",
    snapshotDeletion: async (orgId, id) => snapshotRowTree(await platform().tenants.getDb(orgId), "inventory_parts", id, "inventory_"),
    restoreDeletion: async (orgId, snapshot) => restoreRowTree(await platform().tenants.getDb(orgId), "inventory_parts", snapshot, "inventory_"),
    // A record that already carries the source's key is adopted by a sync, never
    // duplicated (#3836).
    findByKey: async (orgId, key, value) => findRowIdByKey(await platform().tenants.getDb(orgId), "inventory_parts", key, value),
    mergeMetadata: async (orgId, id, fields) => mergeRowMetadata(await platform().tenants.getDb(orgId), "inventory_parts", id, fields),
    async create(orgId, fields) {
      return createPart(await platform().tenants.getDb(orgId) as Kysely<InventoryDB>, fields);
    },
    async createKeyed(orgId, key, value, fields) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(key.field) || !value) throw new ActionRefusal("Choose a stable stock source.");
      const db = await platform().tenants.getDb(orgId) as Kysely<InventoryDB>;
      const source = JSON.stringify([key.metadata, key.field, value]);
      return db.transaction().execute(async trx => {
        await sql`select pg_advisory_xact_lock(hashtextextended(${`inventory-create:${source}`}, 0))`.execute(trx);
        const old = await trx.selectFrom("inventory_create_receipts").selectAll().where("source", "=", source).executeTakeFirst();
        if (old) {
          if (JSON.stringify(canonical(old.fields)) !== JSON.stringify(canonical(fields))) throw new ActionRefusal("This stock source already describes a different record.");
          const present = await trx.selectFrom("inventory_parts").select("id").where("id", "=", old.part_id).executeTakeFirst();
          if (!present) throw new ActionRefusal("The stock created for this operation was deleted. Restore it before retrying.");
          return old.part_id;
        }
        const adopted = await findRowIdByKey(trx, "inventory_parts", key, value);
        const metadata = { ...(fields.metadata as Record<string, unknown> ?? {}), [key.field]: value };
        const stamped = key.metadata ? { ...fields, metadata } : { ...fields, [key.field]: value };
        const id = adopted ?? await createPart(trx, stamped);
        await trx.insertInto("inventory_create_receipts").values({ source, fields: sql`${JSON.stringify(fields)}::jsonb`, part_id: id }).execute();
        return id;
      });
    },

    async update(orgId, id, fields) {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      const patch = await patchOf(db, id, fields);
      await writingCount(db, id, patch.qty !== undefined, on => on.updateTable("inventory_parts").set(patch as never).where("id", "=", id).execute());
      // No emit — see the file header.
    },

    version: async (orgId, id) => rowVersionOf(await platform().tenants.getDb(orgId), "inventory_parts", id),

    async updateIf(orgId, id, fields, version) {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      const patch = await patchOf(db, id, fields);
      const v = await writingCount(db, id, patch.qty !== undefined, on => updateRowAt(on, "inventory_parts", id, patch, version));
      // No emit — see the file header.
      return v;
    },

    async delete(orgId, id) {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      await db.deleteFrom("inventory_parts").where("id", "=", id).execute();
    },

    /** Something that left is archived: out of the lists, still found by
     *  search, its history kept. How it left is the caller's to note. */
    async retire(orgId, id) {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      await db.updateTable("inventory_parts").set({ archived: true, updated_at: new Date() } as never).where("id", "=", id).execute();
    },

    async unretire(orgId, id) {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      await db.updateTable("inventory_parts").set({ archived: false, updated_at: new Date() } as never).where("id", "=", id).execute();
    },

    /** Put the row back exactly as it was, id and all (EntityWriter.restore).
     *  Not a create: no name-clash rule, no re-derived id, no new row for
     *  everything that pointed at the old one to miss. */
    async restore(orgId, image) {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      await writingCount(db, String(image.id), typeof image.id === "string" && image.qty !== undefined, on => restoreRow(on, "inventory_parts", image));
    },

    /** Every column of one row — the state a change ledger keeps so an undo
     *  has something real to put back (EntityWriter.snapshot). */
    async snapshot(orgId, id) {
      const image = await snapshotRow(await platform().tenants.getDb(orgId), "inventory_parts", id);
      if (image) for (const column of DERIVED_COLUMNS) delete image[column];
      return image;
    },

    /** Scan-category values into inventory's own tree, before the platform
     *  removes the field they were held under (#3223). See adopt-axis-values.ts. */
    async adoptAxisValues(orgId, args) {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      return adoptAxisValuesInto(db, args);
    },

    async read(orgId, id) {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;
      const row = await db
        .selectFrom("inventory_parts")
        .select(["name", "location_id", "metadata"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row) return null;
      return { name: row.name, location_id: row.location_id, metadata: row.metadata };
    },
  });
}

/** Map the supplied `fields` onto native inventory columns, coercing each to the
 *  column's type (numerics → string for kysely, dates as 'YYYY-MM-DD', booleans
 *  normalised). Only keys PRESENT in `fields` are emitted — an absent key leaves
 *  the column at its DB default (create) or untouched (update). `name` +
 *  `metadata` are handled by the caller; everything else lives here. */
function nativeValues(fields: Record<string, unknown>): Record<string, unknown> {
  const v: Record<string, unknown> = {};
  const has = (k: string): boolean => k in fields && fields[k] !== undefined;
  if (has("name")) v.name = String(fields.name);
  // The target instance a sync routes into (targetInstance / instanceBy) — so a
  // mirrored item lands under the chosen nav entry, not always the base.
  if (has("instance")) { const i = asStr(fields.instance); if (i != null) v.instance = i; }
  if (has("description")) v.description = asStr(fields.description);
  if (has("category_id")) v.category_id = asStr(fields.category_id);
  if (has("location_id")) v.location_id = asStr(fields.location_id);
  // qty is NOT NULL default 0 — never write null; a null coercion is dropped.
  if (has("qty")) { const n = asNum(fields.qty); if (n != null) v.qty = n; }
  if (has("unit")) { const u = asStr(fields.unit); if (u != null) v.unit = u; }
  if (has("cost")) v.cost = asNum(fields.cost);
  if (has("min_qty")) v.min_qty = asNum(fields.min_qty);
  if (has("manufacturer")) v.manufacturer = asStr(fields.manufacturer);
  if (has("supplier_url")) v.supplier_url = asStr(fields.supplier_url);
  if (has("image_path")) v.image_path = storedPicture(fields.image_path);
  if (has("notes")) v.notes = asStr(fields.notes);
  if (has("serial_number")) v.serial_number = asStr(fields.serial_number);
  if (has("model_number")) v.model_number = asStr(fields.model_number);
  if (has("warranty_details")) v.warranty_details = asStr(fields.warranty_details);
  if (has("warranty_expires")) v.warranty_expires = asDate(fields.warranty_expires);
  if (has("lifetime_warranty")) v.lifetime_warranty = asBool(fields.lifetime_warranty);
  if (has("insured")) v.insured = asBool(fields.insured);
  if (has("archived")) v.archived = asBool(fields.archived);
  return v;
}

function asStr(v: unknown): string | null {
  if (typeof v === "string") return v.length > 0 ? v : null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

/** Numeric columns are text-typed to kysely; return a string or null. */
function asNum(v: unknown): string | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : null;
}

function asBool(v: unknown): boolean {
  return v === true || v === "true" || v === 1 || v === "1";
}

/** A `date` column — pass the raw 'YYYY-MM-DD' (pg casts text→date with no TZ
 *  math, so no midnight-UTC-rolls-to-yesterday drift). Anything else → null. */
function asDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = v.trim().match(/^\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : null;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)]));
  return value;
}
async function createPart(db: Kysely<InventoryDB>, fields: Record<string, unknown>): Promise<string> {
  const inserted = await db.insertInto("inventory_parts").values({
    description: null, category_id: null, location_id: null, cost: null, min_qty: null, manufacturer: null, supplier_url: null, image_path: null, notes: null, serial_number: null, model_number: null, assigned_to: null, approximate_qty: null, estimated_at: null, warranty_expires: null, warranty_details: null, measures_for: null,
    name: String(fields.name ?? "Untitled"),
    ...nativeValues(checked({ ...fields, name: fields.name ?? "Untitled" }, true)),
    metadata: sql<Record<string, unknown>>`${JSON.stringify(fields.metadata ?? {})}::jsonb`,
  }).returning("id").executeTakeFirstOrThrow();
  return inserted.id;
}
