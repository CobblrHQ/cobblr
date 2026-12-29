import { readUnitNumber } from "@cobblr/platform-contract/unit-number";
import { readStockCount } from "@cobblr/platform-contract/stock-count";
// CSV bulk import: paste, preview, commit.
//
// Preview and commit are one plan (planImport): the same reading, the same
// checks, the same names resolved, so a preview that says "Import 3 rows"
// is exactly what the commit writes. Every row is held to the schema a
// record made by hand is held to (PartCreate, the one POST /parts uses), so a
// value the record would refuse (a quantity below zero) is a row the preview
// names and the commit leaves out, never a 500 that takes the whole file
// with it (#7618). A cell that does not read as its column's type (a
// quantity of "nope") is never guessed into a number: the row is named with
// the reason and left out (#7619). Every column the file has is either read
// or named as not read, so an export of this table comes back with every
// field it had (#7617), and nothing a person wrote is dropped unseen.

import { Router, type Request } from "express";
import { z } from "zod";
import { platform, type DefinedField } from "@cobblr/platform-contract";
import { parseCsv, unguardCsvText, detectCsvDelimiter } from "@cobblr/platform-contract/csv";
import { parseMeasure, measureUnitCode } from "@cobblr/platform-contract/measure";
import { BUILTIN_UNITS, resolveUnitIn, convertBetween } from "@cobblr/platform-contract/unit-figure";
import { castFieldValue } from "@cobblr/platform-contract/field-values";
import { fieldCurrency } from "@cobblr/platform-contract/money";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { recordName } from "@cobblr/platform-contract/record-name";
import { instanceOf, instanceQtyUnit, sessionUser, tenantContext, tenantDb } from "../db.js";
import { PartCreate } from "./part-fields.js";
import { asyncHandler, badBody, requireCapability } from "./util.js";
import { freeSlug } from "./category-writer.js";

export const importRouter = Router({ mergeParams: true });

const ImportBody = z.object({
  delimiter: optionalField(z.enum([",", ";", "\t"])),
  number_style: optionalField(z.enum(["decimal-dot", "decimal-comma"])),
  mapping: z.record(z.number().int().min(0).nullable()).optional(),
  duplicates: z.enum(["add", "skip"]).default("add"),
  csv: z.string().min(1).max(10 * 1024 * 1024), // 10 MB cap, ~200k rows
  dry_run: z.boolean().default(false),
  // Default category/location to apply when the CSV doesn't specify
  // (or doesn't have those columns at all).
  default_category_id: z.string().uuid().nullable().optional(),
  default_location_id: z.string().uuid().nullable().optional(),
  // A category the file names and the workspace has not got is made, so the
  // import keeps it (#8870); false drops it as before, with a note per row.
  make_categories: z.boolean().default(true),
});

type PartInput = z.infer<typeof PartCreate>;

export interface ParsedRow {
  name: string;
  description: string | null;
  qty: number;
  approximate_qty: number | null;
  unit: string | null;
  cost: number | null;
  min_qty: number | null;
  manufacturer: string | null;
  notes: string | null;
  state: PartInput["state"] | null;
  category_name: string | null;
  location_name: string | null;
  serial_number: string | null;
  model_number: string | null;
  assigned_to: string | null;
  warranty_expires: string | null; // YYYY-MM-DD
  lifetime_warranty: boolean;
  warranty_details: string | null;
  insured: boolean;
  archived: boolean;
  supplier_url: string | null;
  /** The product's code, kept where a scan looks for it (metadata.barcode),
   *  so an imported thing is recognised by the scanner like one made by hand. */
  barcode: string | null;
  /** The table's own fields (a bookshelf's author, a pantry's expiry), by
   *  field name, typed by the field's definition. What the export writes
   *  after the native columns, read back. */
  metadata: Record<string, unknown>;
  row_number: number;
  /** What the import did with this row that the file did not say outright:
   *  a category it has no such name for, a place it could not find. */
  warnings: string[];
}

export interface ImportPlan {
  reading?: { delimiter: string; number_style: string; example: string | null };
  source_headers?: string[];
  rows: ParsedRow[];
  /** Rows the import leaves out, each with every reason. */
  errors: { row_number: number; message: string }[];
  detected_headers: Record<string, string | null>;
  /** Columns of the file the import does not read, and why. */
  unread_columns: { header: string; reason: string }[];
}

// ─────────────────────── Columns ────────────────────────

/** Each native column: the headers that mean it (first match wins, in
 *  this order, and a header is claimed once), and what a person calls it. */
const COLUMNS: Record<string, { headers: string[]; label: string }> = {
  name: { headers: ["name", "part", "item", "title", "description", "product", "size"], label: "Name" },
  description: { headers: ["description"], label: "Description" },
  qty: { headers: ["qty", "quantity", "count", "stock", "on_hand", "on hand", "how many"], label: "Quantity" },
  approximate_qty: { headers: ["approximate_qty", "approx_qty", "estimated_qty", "estimate", "roughly"], label: "Estimated quantity" },
  unit: { headers: ["unit", "uom"], label: "Unit" },
  cost: { headers: ["cost", "price", "unit_cost", "unit_price", "unit cost", "each", "value"], label: "Cost" },
  min_qty: { headers: ["min_qty", "minimum", "min", "reorder", "reorder_at", "threshold"], label: "Reorder at" },
  manufacturer: { headers: ["manufacturer", "brand", "maker", "vendor"], label: "Manufacturer" },
  notes: { headers: ["notes", "note", "comment", "remarks"], label: "Notes" },
  state: { headers: ["state"], label: "State" },
  category: { headers: ["category", "type", "group", "kind"], label: "Category" },
  location: { headers: ["location", "bin", "shelf", "where", "place"], label: "Location" },
  // HomeBox parity fields (round-trips with /parts/export.csv).
  serial_number: { headers: ["serial_number", "serial", "sn"], label: "Serial number" },
  model_number: { headers: ["model_number", "model", "model_no"], label: "Model number" },
  assigned_to: { headers: ["assigned_to", "assigned to"], label: "Assigned to" },
  warranty_expires: { headers: ["warranty_expires", "warranty", "warranty_until", "expires"], label: "Warranty expires" },
  warranty_details: { headers: ["warranty_details", "warranty_notes"], label: "Warranty details" },
  lifetime_warranty: { headers: ["lifetime_warranty", "lifetime"], label: "Lifetime warranty" },
  insured: { headers: ["insured"], label: "Insured" },
  archived: { headers: ["archived"], label: "Archived" },
  supplier_url: { headers: ["supplier_url", "supplier", "url", "link"], label: "Supplier link" },
  barcode: { headers: ["barcode", "upc", "ean", "gtin", "upc_code", "ean_code", "ean13", "gtin13", "gtin14", "isbn"], label: "Barcode" },
};

/** Columns the export writes that a new record cannot take: it is given its
 *  own. Named in the preview, so nobody wonders where they went. */
const IDENTITY_COLUMNS: Record<string, string> = {
  asset_id: "a new record gets its own asset number",
  created_at: "a new record is made now",
};

function detectHeaders(rawHeaders: string[], claimed: Set<number>): Record<string, number> {
  const result: Record<string, number> = {};
  const norm = rawHeaders.map((h) => h.toLowerCase().trim());
  for (const [field, { headers }] of Object.entries(COLUMNS)) {
    for (const syn of headers) {
      const idx = norm.findIndex((h, i) => h === syn && !claimed.has(i));
      if (idx >= 0) {
        result[field] = idx;
        claimed.add(idx);
        break;
      }
    }
  }
  return result;
}

/** Which CSV column carries each of the table's own fields. The export writes
 *  the field NAME as the header; a hand-made file may use the label instead,
 *  so both match, case-insensitively. Own fields are claimed first. */
function detectOwnFields(rawHeaders: string[], fields: DefinedField[], claimed: Set<number>): Array<{ field: DefinedField; idx: number }> {
  const norm = rawHeaders.map((h) => h.toLowerCase().trim());
  const out: Array<{ field: DefinedField; idx: number }> = [];
  for (const field of fields) {
    const wants = [field.name.toLowerCase(), field.display_label.toLowerCase()];
    const exact = norm.findIndex((h, i) => !claimed.has(i) && h === wants[0]);
    const labelled = exact >= 0 ? exact : norm.findIndex((h, i) => !claimed.has(i) && h === wants[1] && !fields.some((f) => f.name.toLowerCase() === h));
    const shortLabel = (f: DefinedField) => f.unit ? f.display_label.toLowerCase().replace(/\s*\([^()]+\)$/, "").trim() : f.display_label.toLowerCase();
    const idx = labelled >= 0 ? labelled : norm.findIndex((h, i) => !claimed.has(i) && !!field.unit && h === shortLabel(field) && fields.filter(f => f.name.toLowerCase() === h || shortLabel(f) === h).length === 1);
    if (idx >= 0) {
      out.push({ field, idx });
      claimed.add(idx);
    }
  }
  return out;
}

// ─────────────────────── Cells ────────────────────────

/** A cell as text, or a reason it is not the column's type. */
type Read<T> = { ok: true; value: T | undefined } | { ok: false; reason: string };

export type ImportOptions = { delimiter?: "," | ";" | "\t"; number_style?: "decimal-dot" | "decimal-comma"; mapping?: Record<string, number | null>; hidden_native?: string[] };

function asNumber(raw: string, style: string): number | null {
  let cleaned = raw.replace(/[$€£¥]/g, "").trim();
  if (style === "decimal-comma" && !/^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d+)?(?:[eE][+-]?\d+)?$/.test(cleaned)) return null;
  if (style !== "decimal-comma" && cleaned.includes(",") && !/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(cleaned)) return null;
  if (style === "decimal-comma") cleaned = cleaned.replace(/\./g, "").replace(",", ".");
  else cleaned = cleaned.replace(/,/g, "");
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function readNumber(raw: string | undefined, label: string, style = "decimal-dot"): Read<number> {
  if (raw === undefined) return { ok: true, value: undefined };
  const n = asNumber(raw, style);
  return n === null ? { ok: false, reason: `${label} "${raw}" is not a number` } : { ok: true, value: n };
}

const TRUE = new Set(["true", "yes", "y", "1"]);
const FALSE = new Set(["false", "no", "n", "0"]);

function readBool(raw: string | undefined, label: string): Read<boolean> {
  if (raw === undefined) return { ok: true, value: undefined };
  const s = raw.toLowerCase();
  if (TRUE.has(s)) return { ok: true, value: true };
  if (FALSE.has(s)) return { ok: true, value: false };
  return { ok: false, reason: `${label} "${raw}" is not yes or no` };
}

function readDay(raw: string | undefined, label: string): Read<string> {
  if (raw === undefined) return { ok: true, value: undefined };
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/);
  return m ? { ok: true, value: `${m[1]}-${m[2]}-${m[3]}` } : { ok: false, reason: `${label} "${raw}" is not a date (write it as 2027-01-31)` };
}

/** A cell of the table's own field, typed by its definition. A number or a
 *  yes/no that does not read as one is a reason, never a guess; everything
 *  else is cast the way every other door stores it ("4k7" in a measure
 *  field is 4700 Ω, a date is a day). */
function readOwn(field: DefinedField, raw: string | undefined, style: string): Read<unknown> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (field.type === "number") {
    const plain = readNumber(raw, field.display_label, style);
    if (plain.ok || !field.unit) return plain;
    if (/["″]|\bin(?:ch(?:es)?)?$/i.test(raw)) {
      const inches = readUnitNumber(raw, field.unit, style === "decimal-comma" ? "de-DE" : "en-US");
      if (inches.value !== null) return { ok: true, value: inches.value };
      return { ok: false, reason: `${field.display_label}: couldn't read "${raw}" in ${field.unit}` };
    }
    const measured = parseMeasure(raw, { unit: field.unit });
    const target = measureUnitCode(field.unit);
    const value = measured && (measured.unit === target ? measured.value : convertBetween(measured.value, resolveUnitIn(measured.unit, BUILTIN_UNITS), resolveUnitIn(target, BUILTIN_UNITS)));
    return value != null ? { ok: true, value } : { ok: false, reason: `${field.display_label} "${raw}" is not a length or number in ${field.unit}` };
  }
  if (field.type === "boolean") return readBool(raw, field.display_label);
  return { ok: true, value: castFieldValue(field.type, raw, field.unit ?? null) };
}

/** A schema refusal as a sentence about the cell: which column, what was
 *  written, and what it must be. */
function refusalOf(issue: z.ZodIssue, written: Record<string, string | undefined>): string {
  const key = String(issue.path[0] ?? "");
  const label = COLUMNS[key]?.label ?? key;
  const raw = written[key];
  const what = raw === undefined ? label : `${label} "${raw}"`;
  if (issue.code === "too_small" && issue.type === "number") return `${what} is below zero`;
  if (issue.code === "too_big" && issue.type === "string") return `${what} is longer than ${issue.maximum} characters`;
  if (issue.code === "invalid_enum_value") return `${what} is not one of: ${issue.options.join(", ")}`;
  if (issue.code === "invalid_string" && issue.validation === "url") return `${what} is not a web address`;
  return `${what}: ${issue.message}`;
}

// ─────────────────────── The plan ────────────────────────

/** Read a CSV into the rows an import would make and the rows it would not,
 *  with every reason. Pure: names are resolved after (resolveNames). */
export function planCsv(text: string, ownFields: DefinedField[] = [], options: ImportOptions = {}): ImportPlan {
  const delimiter = options.delimiter ?? detectCsvDelimiter(text);
  let grid: string[][];
  try {
    grid = parseCsv(text.replace(/^﻿/, ""), { strict: true, delimiter });
  } catch (e) {
    return { rows: [], errors: [{ row_number: 0, message: (e as Error).message }], detected_headers: {}, unread_columns: [] };
  }
  const cellsOf = (r: string[]) => r.map((s) => unguardCsvText(s.trim()));
  const records = grid.map(cellsOf).map((cells, i) => ({ cells, row_number: i + 1 })).filter((r) => r.cells.some((c) => c !== ""));
  if (records.length === 0) return { rows: [], errors: [{ row_number: 0, message: "Empty CSV" }], detected_headers: {}, unread_columns: [] };

  const headers = records[0]!.cells;
  const claimed = new Set<number>();
  const ownCols = detectOwnFields(headers, ownFields, claimed);
  const colIdx = detectHeaders(headers, claimed);
  for (const hidden of options.hidden_native ?? []) {
    const key = hidden === "category_id" ? "category" : hidden === "location_id" ? "location" : hidden;
    const idx = colIdx[key];
    if (idx !== undefined && headers[idx]?.toLowerCase() !== key) { delete colIdx[key]; claimed.delete(idx); }
  }
  for (const [key, idx] of Object.entries(options.mapping ?? {})) {
    const own = ownFields.find((f) => f.name === key);
    if (own) {
      const previous = ownCols.findIndex((c) => c.field.name === key);
      if (previous >= 0) ownCols.splice(previous, 1);
      if (idx != null && idx < headers.length) ownCols.push({ field: own, idx });
    } else if (key in COLUMNS) {
      delete colIdx[key];
      if (idx != null && idx < headers.length) colIdx[key] = idx;
    }
  }
  claimed.clear();
  Object.values(colIdx).forEach((i) => claimed.add(i));
  ownCols.forEach((c) => claimed.add(c.idx));
  const numericIndices = [...["qty", "approximate_qty", "cost", "min_qty"].flatMap((k) => colIdx[k] === undefined ? [] : [colIdx[k]!]), ...ownCols.filter((c) => c.field.type === "number").map((c) => c.idx)];
  const numeric = records.slice(1).flatMap((r) => numericIndices.map((i) => r.cells[i] ?? ""));
  const comma = numeric.some((v) => /^(?:[$€£¥])?\d{1,3}(?:\.\d{3})*,\d+$/.test(v) && (!/^\d{1,3},\d{3}$/.test(v) || /^0,/.test(v))) || numeric.some((v) => /^\d+,\d+$/.test(v) && !/^[1-9]\d{0,2},\d{3}$/.test(v));
  const dot = numeric.some((v) => /\d,\d{3}\.\d|,\d{3},\d{3}/.test(v));
  const style = options.number_style ?? (comma && !dot ? "decimal-comma" : "decimal-dot");
  const example = numeric.find((v) => /,/.test(v)) ?? null;
  const reading = { delimiter, number_style: style, example: example ? `${example} = ${asNumber(example, style) ?? "unreadable"}` : null };

  const detected_headers: Record<string, string | null> = {};
  for (const field of Object.keys(COLUMNS)) {
    const idx = colIdx[field];
    detected_headers[field] = idx === undefined ? null : (headers[idx] ?? null);
  }
  // The table's own fields show in the preview beside the native ones, so a
  // person can see that "author" was recognised before committing.
  for (const field of ownFields) detected_headers[field.name] = headers[ownCols.find((c) => c.field.name === field.name)?.idx ?? -1] ?? null;

  const unread_columns = headers.flatMap((h, i) =>
    claimed.has(i) || h === "" ? [] : [{ header: h, reason: IDENTITY_COLUMNS[h.toLowerCase()] ?? "no field of this table is called that" }],
  );

  if (colIdx.name === undefined) {
    return {
      rows: [],
      errors: records.slice(1).map(row => ({ row_number: row.row_number, message: "Choose the column that names each item in Change which goes where." })),
      detected_headers,
      unread_columns, reading, source_headers: headers,
    };
  }

  const rows: ParsedRow[] = [];
  const errors: ImportPlan["errors"] = [];
  for (const { cells, row_number } of records.slice(1)) {
    const get = (col: string): string | undefined => {
      const idx = colIdx[col];
      const v = idx === undefined ? undefined : cells[idx];
      return v === undefined || v === "" ? undefined : v;
    };
    const name = recordName(get("name") ?? "");
    if (!name) {
      errors.push({ row_number, message: "Missing name, skipped" });
      continue;
    }

    const reasons: string[] = comma && dot && !options.number_style ? ["Conflicting number styles; choose how to read numbers before importing"] : [];
    const take = <T>(r: Read<T>): T | undefined => {
      if (r.ok) return r.value;
      reasons.push(r.reason);
      return undefined;
    };
    const metadata: Record<string, unknown> = {};
    for (const { field, idx } of ownCols) {
      const v = take(readOwn(field, cells[idx] === "" ? undefined : cells[idx], style));
      if (v !== undefined) metadata[field.name] = v;
    }
    const written: Record<string, string | undefined> = Object.fromEntries(Object.keys(COLUMNS).map((k) => [k, get(k)]));
    const count = readStockCount(get("qty") ?? "", style === "decimal-comma" ? "de" : "en");
    const candidate = {
      name,
      description: get("description"),
      qty: count.count !== null ? count.estimate ? 0 : count.count : take(readNumber(get("qty"), COLUMNS.qty!.label, style)),
      approximate_qty: get("approximate_qty") ? take(readNumber(get("approximate_qty"), COLUMNS.approximate_qty!.label, style)) : count.estimate ? count.count : get("qty") === undefined ? 0 : undefined,
      unit: get("unit"),
      cost: take(readNumber(get("cost"), COLUMNS.cost!.label, style)),
      min_qty: take(readNumber(get("min_qty"), COLUMNS.min_qty!.label, style)),
      manufacturer: get("manufacturer"),
      notes: get("notes"),
      state: get("state")?.toLowerCase().replace(/[\s-]+/g, "_"),
      serial_number: get("serial_number"),
      model_number: get("model_number"),
      assigned_to: get("assigned_to"),
      warranty_expires: take(readDay(get("warranty_expires"), COLUMNS.warranty_expires!.label)),
      lifetime_warranty: take(readBool(get("lifetime_warranty"), COLUMNS.lifetime_warranty!.label)),
      warranty_details: get("warranty_details"),
      insured: take(readBool(get("insured"), COLUMNS.insured!.label)),
      archived: take(readBool(get("archived"), COLUMNS.archived!.label)),
      supplier_url: get("supplier_url"),
    };
    // The schema a record made by hand is held to, so the import refuses
    // exactly what creating it one at a time would.
    const checked = PartCreate.safeParse(candidate);
    if (!checked.success) reasons.push(...checked.error.issues.map((i) => refusalOf(i, written)));
    if (reasons.length || !checked.success) {
      errors.push({ row_number, message: reasons.join("; ") });
      continue;
    }
    const d = checked.data;
    rows.push({
      name: d.name,
      description: d.description ?? null,
      qty: d.qty ?? 0,
      approximate_qty: d.approximate_qty ?? null,
      unit: d.unit ?? null,
      cost: d.cost ?? null,
      min_qty: d.min_qty ?? null,
      manufacturer: d.manufacturer ?? null,
      notes: d.notes ?? null,
      state: d.state ?? null,
      category_name: get("category") ?? null,
      location_name: get("location") ?? null,
      serial_number: d.serial_number ?? null,
      model_number: d.model_number ?? null,
      assigned_to: d.assigned_to ?? null,
      warranty_expires: d.warranty_expires ?? null,
      lifetime_warranty: d.lifetime_warranty ?? false,
      warranty_details: d.warranty_details ?? null,
      insured: d.insured ?? false,
      archived: d.archived ?? false,
      supplier_url: d.supplier_url ?? null,
      // "4000-0002-0993" and "4000 0002 0993" are the same code a scan reads.
      barcode: get("barcode")?.replace(/[\s-]/g, "") || null,
      metadata,
      row_number,
      warnings: colIdx.qty !== undefined && !get("qty") && !get("approximate_qty") ? ["No count given, kept as not counted"] : [],
    });
  }
  return { rows, errors, detected_headers, unread_columns, reading, source_headers: headers };
}

export function flagDuplicates(rows: ParsedRow[], existing: ReadonlyArray<{ name: string; metadata: unknown }>, fields: DefinedField[], choice: "add" | "skip"): ParsedRow[] {
  const signature = (name: string, metadata: unknown) => JSON.stringify([name, fields.map((f) => (metadata as Record<string, unknown> | null)?.[f.name] ?? null)]);
  const seen = new Set(existing.map((r) => signature(r.name, r.metadata)));
  return rows.filter((r) => {
    const key = signature(r.name, r.metadata);
    const duplicate = seen.has(key);
    seen.add(key);
    if (duplicate) r.warnings.push(`"${r.name}" is already in the table or earlier in this file`);
    return !duplicate || choice === "add";
  });
}

class PlacesUnreadable extends Error {
  constructor() {
    super("Couldn't read all your places, so nothing was imported.");
  }
}

interface Resolved {
  category_id: string | null;
  location_id: string | null;
  /** A category the file names that the import makes, when it has no id yet. */
  new_category?: string;
}

/** The categories a file names that the workspace has not got, each once, in
 *  the file's own spelling of its first mention (#8870). */
export function categoriesToMake(rows: ReadonlyArray<{ category_name?: string | null }>, known: ReadonlySet<string>): string[] {
  const seen = new Map<string, string>();
  for (const r of rows) {
    const name = r.category_name?.trim();
    if (name && !known.has(name.toLowerCase()) && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  }
  return [...seen.values()];
}

/** Each row's category and place by name, the same for the preview and the
 *  commit. A name the workspace has no match for is said on the row, with
 *  what the import uses instead. */
export async function resolveNames(req: Request, plan: ImportPlan, defaults: { category?: string | null; location?: string | null }, makeCategories = false): Promise<Resolved[]> {
  const db = tenantDb(req);
  const ctx = tenantContext(req);
  const cats = await db.selectFrom("inventory_categories").select(["id", "name"]).execute();
  const catByName = new Map(cats.map((c) => [c.name.toLowerCase(), c.id]));
  // Locations are owned by core-locations — cross-module read goes
  // through the platform resolver, never a direct SELECT.
  const locsResult = await platform().entities.listAll(ctx.org.id, "core-locations:location", {}, undefined, { cap: 20_000 });
  if (!locsResult.complete) throw new PlacesUnreadable();
  const locations = locsResult.items;
  const locById = new Map(locations.map((l) => [l.id, l]));
  const namesOf = (loc: (typeof locations)[number]): string[] => [...new Set([
    loc.fields?.name, loc.fields?.short_name,
    ...(typeof loc.fields?.name === "string" ? [] : [loc.title]),
  ].filter((name): name is string => typeof name === "string" && !!name.trim()).map(name => name.trim().toLowerCase()))];
  const ancestorsOf = (id: string) => {
    const chain: typeof locations = [];
    const seen = new Set<string>();
    let at: string | undefined = id;
    while (at && !seen.has(at)) {
      const loc = locById.get(at);
      if (!loc) break;
      seen.add(at);
      chain.unshift(loc);
      at = typeof loc.fields?.parent_id === "string" ? loc.fields.parent_id : undefined;
    }
    return chain;
  };
  type PlaceMatch = { id: string; path: string; names: string[][] };
  const locByName = new Map<string, PlaceMatch[]>();
  for (const loc of locations) {
    const chain = ancestorsOf(loc.id);
    const match = {
      id: loc.id,
      path: chain.map(place => String(place.fields?.name ?? place.title ?? "")).filter(Boolean).join(" > "),
      names: chain.map(namesOf),
    };
    for (const key of new Set([...namesOf(loc), String(loc.title ?? "").trim().toLowerCase()].filter(Boolean))) locByName.set(key, [...(locByName.get(key) ?? []), match]);
  }
  const matchesFor = (written: string): PlaceMatch[] => {
    // A slash may belong to the place's own name rather than separate levels.
    const exact = locByName.get(written);
    if (exact) return exact;
    for (const between of [/\s*>\s*/, /\s+\/\s+/, /\s*[>/]\s*/]) {
      const parts = written.split(between);
      const found = (locByName.get(parts.at(-1)!) ?? []).filter(match =>
        match.names.length === parts.length && match.names.every((names, i) => names.includes(parts[i]!)),
      );
      if (found.length) return found;
    }
    return [];
  };
  const instead = (fallback: string | null | undefined) => (fallback ? "the default you chose is used" : "it is left without one");
  return plan.rows.map((row) => {
    const category_id = row.category_name ? (catByName.get(row.category_name.toLowerCase()) ?? null) : null;
    const new_category = row.category_name && !category_id && makeCategories ? row.category_name.trim() : undefined;
    if (row.category_name && !category_id && !new_category) row.warnings.push(`No category is called "${row.category_name}", so ${instead(defaults.category)}`);
    // As written first: a place may be called "Nuts/bolts" itself.
    const written = row.location_name?.toLowerCase().trim();
    const matches = written ? matchesFor(written) : [];
    const ambiguous = matches.length > 1;
    const location_id = matches.length === 1 ? matches[0]!.id : null;
    if (ambiguous) row.warnings.push(`Place "${row.location_name}" matches ${matches.map((m) => m.path).join(", ")}; it is left without a place`);
    if (row.location_name && !location_id && !ambiguous) row.warnings.push(`No place is called "${row.location_name}", so ${instead(defaults.location)}`);
    return { category_id: category_id ?? (new_category ? null : defaults.category ?? null), location_id: ambiguous ? null : location_id ?? defaults.location ?? null, ...(new_category ? { new_category } : {}) };
  });
}

// ────────────────────────── HTTP routes ──────────────────────────

// AI-REACH: exempt takes or produces a file (multipart or binary), which an action cannot carry
importRouter.post(
  "/import",
  asyncHandler(async (req, res) => {
    // Bulk import IS a create — gate it on the same capability as
    // POST /parts so a member can't bulk-insert past the permission.
    if (!(await requireCapability(req, res, "inventory:create-part"))) return;
    const parsed = ImportBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    // The table this import lands in. A named collection (a Bookshelf) has
    // its own fields under `<instance>:item` and its own rows under the
    // instance column; both used to be ignored, so a bookshelf's file came
    // back as bare parts in the base inventory.
    const instance = instanceOf(req);
    const kind = instance === "inventory" ? "inventory:part" : `${instance}:item`;
    const ctx = tenantContext(req);
    const ownFields = await platform().entities.fieldsFor(ctx.org.id, kind);
    const hidden_native = await platform().fields.hiddenNative({ orgId: ctx.org.id, kind });
    const plan = planCsv(parsed.data.csv, ownFields, { mapping: parsed.data.mapping, delimiter: parsed.data.delimiter ?? undefined, number_style: parsed.data.number_style ?? undefined, hidden_native });
    const existing = await tenantDb(req).selectFrom("inventory_parts").select(["name", "metadata"]).where("instance", "=", instance).execute();
    plan.rows = flagDuplicates(plan.rows, existing, ownFields, parsed.data.duplicates);
    let resolved: Resolved[];
    try {
      resolved = await resolveNames(req, plan, { category: parsed.data.default_category_id, location: parsed.data.default_location_id }, parsed.data.make_categories);
    } catch (e) {
      if (!(e instanceof PlacesUnreadable)) throw e;
      res.status(503).json({ error: { code: "places_unreadable", message: e.message } });
      return;
    }
    // The categories the import makes, said before it does: the preview showed
    // a category on every row and then dropped them all (#8870).
    const new_categories = categoriesToMake(resolved.map((r) => ({ category_name: r.new_category })), new Set());
    const answer = { reading: plan.reading, source_headers: plan.source_headers, rows: plan.rows, errors: plan.errors, detected_headers: plan.detected_headers, unread_columns: plan.unread_columns, new_categories };

    if (parsed.data.dry_run || plan.rows.length === 0) {
      res.json({ ...answer, committed: 0 });
      return;
    }

    const db = tenantDb(req);
    const session = sessionUser(req);
    const currency = await platform().money.currency(ctx.org.id);
    const now = new Date();
    // Bulk-insert in chunks. A 40k import was 32s of row-by-row round trips;
    // chunked multi-row inserts bring it to a couple of seconds.
    const valueRows = plan.rows.map((row, i) => ({
      instance,
      name: row.name,
      description: row.description,
      qty: String(row.qty),
      approximate_qty: row.approximate_qty == null ? null : String(row.approximate_qty),
      estimated_at: row.approximate_qty == null ? null : now,
      unit: row.unit ?? instanceQtyUnit(req) ?? "each",
      cost: row.cost == null ? null : String(row.cost),
      min_qty: row.min_qty == null ? null : String(row.min_qty),
      manufacturer: row.manufacturer,
      notes: row.notes,
      state: row.state ?? "active",
      category_id: resolved[i]!.category_id,
      location_id: resolved[i]!.location_id,
      serial_number: row.serial_number,
      model_number: row.model_number,
      assigned_to: row.assigned_to,
      warranty_expires: row.warranty_expires,
      lifetime_warranty: row.lifetime_warranty,
      warranty_details: row.warranty_details,
      insured: row.insured,
      archived: row.archived,
      supplier_url: row.supplier_url,
      metadata: {
        ...row.metadata,
        ...(row.barcode ? { barcode: row.barcode } : {}),
        ...(row.cost == null ? {} : { money_currencies: { cost: fieldCurrency(row.metadata, "cost", currency) } }),
      },
    }));

    const CHUNK = 500;
    const inserted = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const made = new Map<string, string>();
      for (const name of new_categories) {
        const row = await trx
          .insertInto("inventory_categories")
          .values({ name, slug: await freeSlug(trx, instance, name), instance, color: null, parent_id: null })
          .onConflict((oc) => oc.doNothing())
          .returning("id")
          .executeTakeFirst();
        const id = row?.id ?? (await trx.selectFrom("inventory_categories").select("id").where("name", "=", name).executeTakeFirstOrThrow()).id;
        made.set(name.toLowerCase(), id);
      }
      resolved.forEach((r, i) => {
        if (r.new_category) valueRows[i]!.category_id = made.get(r.new_category.toLowerCase()) ?? null;
      });
      const ids: string[] = [];
      for (let i = 0; i < valueRows.length; i += CHUNK) {
        const rows = await trx
          .insertInto("inventory_parts")
          .values(valueRows.slice(i, i + CHUNK))
          .returning("id")
          .execute();
        ids.push(...rows.map((r) => r.id));
      }
      await log({
        orgId: ctx.org.id,
        userId: session.id,
        action: "parts_imported",
        ref: { module: "inventory", entityType: "part", entityId: ids[0] ?? "" },
        diff: { count: ids.length, source: "csv_import" },
      });
      return ids;
    });

    // Each record's own History says it was made by this import (#5963):
    // one part_created per row, written in one INSERT per chunk and marked
    // as an import's row, so the feeds show only the summary line.
    // Per-row part.created events stay dropped: nothing subscribes to them,
    // and search indexes via the generated search_blob column, not an event.
    await platform().activity.logMany({
      orgId: ctx.org.id,
      userId: session.id,
      rows: inserted.map((id, i) => ({
        action: "part_created",
        ref: { module: "inventory", entityType: "part", entityId: id },
        diff: { name: valueRows[i]?.name ?? null, qty: valueRows[i]?.qty ?? null, instance, source: "csv_import" },
      })),
    });

    res.json({ ...answer, committed: inserted.length, ids: inserted });
  }),
);
