import { hiddenFieldsFor as hiddenResponseFields, withoutHiddenFields } from "./field-scope-projection.js";
import { normalizeGrouping } from "@cobblr/platform-contract/grouped-list";
// Any collection as a spreadsheet: one export every kind offers.
//
// Before this, three collections could be exported (inventory parts,
// locations, the scan inbox), each with its own writer; every other one
// (assets, machines, projects, lists, books, yarn, anything a person built)
// could be imported from a spreadsheet and never exported back (the 2026-09
// fundamentals audit).
//
// It reads through the same list a person sees, with THEIR viewer, so a field
// they may not read (a field read scope) never reaches the file, and a view's
// filter is the filter. Columns are the kind's own fields in form order, then
// its custom fields, with the names a person sees (a relabelled field under its
// label, a hidden one left out) so the file reads like the table and goes back
// in through Bring your spreadsheet, which matches headers to labels.

import { csvText, toCsv } from "@cobblr/platform-contract/csv";
import { columnLabel, isWritableCustomField, isWritableNativeField } from "@cobblr/platform-contract/record-columns";
import { quantityNumber } from "@cobblr/platform-contract/quantity-number";
import { placePaths, quantityWithUnit, SYSTEM_VIEWER, type EntityListQuery, type ExportedRecords, type ExportShape, type ExportShapeColumn, type ResolvedEntity } from "@cobblr/platform-contract";
import { currentVia } from "../lib/request-context.js";
import { dayForPerson } from "./person-day.js";
import { rowsInTheirDays } from "./instants-as-days.js";
import { SecretFieldError, secretValuesForExport } from "./secret-fields.js";
import { logExport } from "./record-access.js";
import { meta } from "../db/meta.js";
import { hiddenFieldsFor, list, listAll, listKindsForOrg } from "./entities.js";
import { ListReadError } from "./entity-list-walk.js";
import { resolveFieldDefsForKind } from "./field-defs.js";
import { addressText } from "@cobblr/platform-contract/address";
import { formatMoney, centsFromAmount, readMoney, fieldCurrency, moneyCellText, moneyStorageOf, type MoneyStorage } from "@cobblr/platform-contract/money";

export interface ExportColumn extends ExportShapeColumn {
  cell: (row: ResolvedEntity) => unknown;
}

/** Decimals a quantity is written with: enough for any amount somebody typed
 *  (a file that says 0 for 0.0004 brings back 0), short of the noise adding
 *  up leaves in the sixteenth. */
const QUANTITY_DIGITS = 12;

/** A value as a person reads it: a link by its label, a list joined. */
function readable(v: unknown): unknown {
  if (!Array.isArray(v)) {
    // A measured value is written as it was typed ("4k7"), never as the object it is kept in.
    const measured = v && typeof v === "object" && "value" in v ? (v as { text?: unknown }).text : null;
    return typeof measured === "string" ? measured : v;
  }
  return v
    .map((x) => {
      if (!x || typeof x !== "object") return x;
      const o = x as Record<string, unknown>;
      return o.label ?? o.name ?? o.title ?? JSON.stringify(x);
    })
    .join("; ");
}
const field = (name: string) => (row: ResolvedEntity) => {
  const f = row.fields as Record<string, unknown>;
  const labelled = f[`${name}_label`];
  return readable(labelled !== undefined && labelled !== null ? labelled : f[name]);
};

/** An address as one cell: "MVC Lodi Agency, 8 Mill St, Lodi, NJ 07644". */
const addressCell = (name: string) => (row: ResolvedEntity) => {
  const f = row.fields as Record<string, unknown>;
  return addressText(name in f ? f[name] : ((f.metadata as Record<string, unknown> | undefined) ?? {})[name]) || null;
};

/** A money column as a spreadsheet keeps it: "4300.00", never 430000 cents. */
const moneyCell = (name: string, storage: MoneyStorage) => (row: ResolvedEntity) => {
  const f = row.fields as Record<string, unknown>;
  const raw = name in f ? f[name] : ((f.metadata as Record<string, unknown> | undefined) ?? {})[name];
  const text = moneyCellText(raw, storage);
  if (text === null) return readable(raw);
  const explicit = typeof raw === "object" ? "" : fieldCurrency(f.metadata, name, "");
  return explicit ? `${readMoney(raw, storage)?.amount ?? text} ${explicit}` : text;
};

/** The columns a viewer's export of a kind carries, in order: the name, the
 *  columns the spreadsheet import reads back by their own words (Quantity,
 *  Location, Category), then every field a person writes. `only` (a table
 *  view's visible fields) picks and orders them; the name always leads. */
export async function exportColumns(
  orgId: string,
  kind: string,
  viewer: { userId?: string; role?: string },
  only?: string[],
  includeSecrets = false,
): Promise<ExportColumn[] | null> {
  const record = (await listKindsForOrg(orgId)).find((k) => k.id === kind);
  if (!record) return null;
  const overrides = await meta
    .selectFrom("native_field_overrides")
    .select(["name", "display_label", "hidden"])
    .where("org_id", "=", orgId)
    .where("entity_kind", "=", kind)
    .execute();
  const byName = new Map(overrides.map((o) => [o.name, o]));
  const hidden = await hiddenFieldsFor(orgId, kind, viewer);
  const shown = (name: string) => !hidden.has(name) && !byName.get(name)?.hidden;
  const has = (name: string) => record.fields.some((f) => f.name === name);

  const all: ExportColumn[] = [];
  if (has("qty") && shown("qty")) {
    all.push({
      label: "Quantity",
      field: "qty",
      type: "quantity",
      native: true,
      cell: (row) => {
        const f = row.fields as Record<string, unknown>;
        if (f.qty === null || f.qty === undefined) return null;
        // "3 hanks", not "3 hank": the importer keeps the words beside a count.
        return typeof f.unit === "string" && f.unit && f.unit !== "each" ? quantityWithUnit(Number(f.qty), f.unit, null, [], QUANTITY_DIGITS) : quantityNumber(Number(f.qty), QUANTITY_DIGITS);
      },
    });
  }
  if (has("location_id") && shown("location_id")) {
    const paths = await placePaths(orgId, viewer);
    all.push({ label: "Location", field: "location_id", type: "location", native: true, cell: (row) => paths.get(String(row.fields.location_id)) ?? field("location_name")(row) });
  }
  if (has("category_id") && shown("category_id")) all.push({ label: "Category", field: "category_id", type: "category", native: true, cell: field("category_name") });
  // A field already a column (Quantity above) is not a second one: a machine's
  // file had two Quantity columns, and a spreadsheet maps one header once (#7631).
  const seen = new Set<string>(all.map((c) => c.field));
  for (const f of record.fields) {
    if (seen.has(f.name)) continue;
    if (!isWritableNativeField(f) || !shown(f.name)) continue;
    seen.add(f.name);
    const money = moneyStorageOf(f);
    all.push({ label: byName.get(f.name)?.display_label || columnLabel(f.name), field: f.name, type: f.type ?? "text", native: true, money, field_role: f.fieldRole ?? null, cell: money ? moneyCell(f.name, money) : field(f.name) });
  }
  for (const d of await resolveFieldDefsForKind(orgId, kind)) {
    if ((!includeSecrets && d.type === "secret") || seen.has(d.name) || !isWritableCustomField(d) || !shown(d.name)) continue;
    seen.add(d.name);
    const money = moneyStorageOf(d);
    all.push({ label: d.display_label || columnLabel(d.name), field: d.name, type: d.type, native: false, money, unit: (d as { unit?: string | null }).unit ?? null, field_role: d.field_role ?? null, cell: money ? moneyCell(d.name, money) : d.type === "address" ? addressCell(d.name) : field(d.name) });
  }
  const name: ExportColumn = { label: byName.get("name")?.display_label || "Name", field: "title", type: "text", native: true, cell: (row) => row.title };
  tellApart([name, ...all]);
  if (!only?.length) return [name, ...all];
  const picked = only.map((f) => all.find((c) => c.field === f)).filter((c): c is ExportColumn => !!c);
  return [name, ...picked];
}

/** Two columns under one header are one column to a reader: a custom field a
 *  person called "Quantity" came back beside the count it shadowed as a new
 *  "Quantity 2". The later one says which field it is. */
function tellApart(columns: ExportColumn[]): void {
  const taken = new Set<string>();
  const key = (s: string) => s.trim().toLowerCase();
  for (const c of columns) {
    if (!key(c.label)) c.label = columnLabel(c.field);
    if (taken.has(key(c.label))) c.label = `${c.label.trim()} (${c.field})`;
    taken.add(key(c.label));
  }
}

const shapeOf = ({ cell: _cell, ...c }: ExportColumn): ExportShapeColumn => c;

export async function exportShape(orgId: string, kind: string, viewer: { userId?: string; role?: string }): Promise<ExportShape | null> {
  const columns = await exportColumns(orgId, kind, viewer);
  if (!columns) return null;
  return { noun: nounOf((await listKindsForOrg(orgId)).find((k) => k.id === kind)!, kind), columns: columns.map(shapeOf) };
}

/** As many records as an import looks through for the ones a file names. */
const RECORDS_CAP = 50_000;

export async function exportRecords(orgId: string, kind: string, viewer: { userId?: string; role?: string }): Promise<ExportedRecords | null> {
  const columns = await exportColumns(orgId, kind, viewer);
  if (!columns) return null;
  const record = (await listKindsForOrg(orgId)).find((k) => k.id === kind)!;
  const got = await listAll(orgId, kind, { include_retired: true }, { ...viewer, export: true }, { cap: RECORDS_CAP });
  if (got.failed) throw new ListReadError("Some of the records already here could not be read, so the file could not be compared with them. Nothing was changed. Try again in a moment.");
  // As the file has them: the same days, the same cells.
  const hiddenNested = viewer.userId ? await hiddenResponseFields(orgId, viewer.userId, viewer.role ?? "member") : await hiddenFieldsFor(orgId, kind, viewer);
  const items = await rowsInTheirDays(withoutHiddenFields(got.items, hiddenNested) as ResolvedEntity[], dateFieldsOf(record), (at) => dayForPerson(viewer.userId, { now: at }));
  const labelled = columns.filter((c) => items.some((r) => (r.fields as Record<string, unknown>)[`${c.field}_label`] != null));
  return {
    noun: nounOf(record, kind),
    columns: columns.map(shapeOf),
    named: labelled.map((c) => c.field),
    rows: items.map((r) => ({ id: r.id, title: r.title, retired: r.retired === true, fields: r.fields as Record<string, unknown>, cells: columns.map((c) => csvText(c.cell(r))) })),
    complete: got.complete,
  };
}

type KindForFile = { display_name?: string | null; display_name_plural?: string | null; fields: ReadonlyArray<{ name: string; type?: string }> };

const nounOf = (record: KindForFile, kind: string) =>
  (record.display_name_plural || record.display_name || kind).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "export";

const dateFieldsOf = (record: KindForFile) => record.fields.filter((f) => f.type === "date").map((f) => f.name);

export interface EntityExport {
  csv: string;
  filename: string;
  rows: number;
  /** False when the list stopped at its cap: the file says it is not all. */
  complete: boolean;
}

export async function exportEntitiesCsv(
  orgId: string,
  kind: string,
  query: EntityListQuery,
  viewer: { userId?: string; role?: string },
  only?: string[],
  options?: { includeSecrets?: boolean },
): Promise<EntityExport | null> {
  const includeSecrets = options?.includeSecrets === true;
  // role-gate: exact: secret access is explicitly limited to owner/admin, creator or the configured field capability.
  if (includeSecrets && ((viewer.role !== "owner" && viewer.role !== "admin") || currentVia()?.kind === "assistant" || currentVia()?.kind === "mcp")) throw new SecretFieldError(403, "secret_hidden", "Only an owner or admin can export secrets themselves.");
  const columns = await exportColumns(orgId, kind, viewer, only, includeSecrets);
  if (!columns) return null;
  const record = (await listKindsForOrg(orgId)).find((k) => k.id === kind)!;
  const rows: unknown[][] = [];
  const exported = new Set<string>();
  // SYSTEM-READ: an explicitly requested owner/admin export reads encrypted values internally before writing its audited CSV.
  const readViewer = includeSecrets ? SYSTEM_VIEWER : { ...viewer, export: true };
  // A day fact stored as a moment (a sale's paid_at) is written as the person's day, as their page reads it (#8789).
  const dateFields = dateFieldsOf(record);
  const written: string[] = [];
  const hiddenNested = viewer.userId ? await hiddenResponseFields(orgId, viewer.userId, viewer.role ?? "member") : await hiddenFieldsFor(orgId, kind, viewer);
  const values = async (all: ResolvedEntity[]) => {
    for (const row of all) written.push(row.id);
    all = withoutHiddenFields(all, hiddenNested) as ResolvedEntity[];
    const items = await rowsInTheirDays(all, dateFields, (at) => dayForPerson(viewer.userId, { now: at }));
    if (!includeSecrets) return items;
    for (const row of items) exported.add(row.id);
    return secretValuesForExport(orgId, kind, items, viewer);
  };
  let complete = true;
  if (query.group_by && query.group_subtotals) {
    const cap = 5000;
    let groupOffset = 0;
    let rowCount = 0;
    const by = normalizeGrouping(query.group_by);
    let parent: import("@cobblr/platform-contract").EntityGroup | undefined;
    let parentLabel = "";
    let grand: import("@cobblr/platform-contract").GroupedResult["totals"] = {};
    // A per-unit column's subtotal is value x quantity (#5079): said so, since
    // it sits under a heading that names one item.
    let weighted: Record<string, string> = {};
    const subtotal = (label: string, totals: typeof grand) => columns.map((c) => {
      if (c.field === "title") return label;
      const cell = (totals[c.field] ?? []).map((a) => a.currency ? formatMoney(centsFromAmount(a.value), { currency: a.currency }) : String(a.value)).join(" · ");
      return cell && weighted[c.field] ? `${cell} (total)` : cell;
    });
    while (rowCount < cap) {
      const page = await list(orgId, kind, { ...query, group_offset: groupOffset, limit: 50 }, readViewer);
      if (page.failed) throw new ListReadError();
      grand = page.totals ?? {};
      weighted = page.weighted_by ?? {};
      const depth = Math.max(0, ...(page.groups ?? []).map((g) => g.keys.length));
      const leaves = (page.groups ?? []).filter((g) => g.keys.length === depth);
      if (!leaves.length) break;
      for (const group of leaves) {
        if (parent && parent.keys[0] !== group.keys[0]) {
          rows.push(subtotal(`Subtotal: ${parentLabel} (${parent.count})`, parent.totals));
          parent = undefined;
        }
        let items = page.items.filter((r) => group.item_ids.includes(r.id));
        const labels = group.keys.map((v, i) => {
          const label = items[0]?.fields[`${by[i]?.field}_label`];
          return label ? String(label) : v === "true" ? "Yes" : v === "false" ? "No" : v ?? "Not set";
        });
        const header = (page.groups ?? []).find((g) => g.keys.length === 1 && g.keys[0] === group.keys[0]);
        if (depth === 2 && header) { parent = header; parentLabel = labels[0]!; }
        let offset = 0;
        while (items.length && rowCount < cap) {
          for (const item of await values(items.slice(0, cap - rowCount))) {
            if (rowCount >= cap) break;
            rows.push(columns.map((c) => c.cell(item)));
            rowCount++;
          }
          offset += items.length;
          if (offset >= group.count || rowCount >= cap) break;
          const next = await list(orgId, kind, { ...query, group_keys: group.keys, offset, limit: 50 }, readViewer);
          if (next.failed) throw new ListReadError();
          items = next.items;
        }
        rows.push(subtotal(`Subtotal: ${labels.join(" / ")} (${group.count})`, group.totals));
        if (rowCount >= cap && offset < group.count) complete = false;
      }
      groupOffset += leaves.length;
      if (groupOffset >= (page.group_total ?? 0)) break;
      if (rowCount >= cap) complete = false;
    }
    if (parent) rows.push(subtotal(`Subtotal: ${parentLabel} (${parent.count})`, parent.totals));
    rows.push(subtotal("Grand total", grand));
  } else {
    const got = await listAll(orgId, kind, query, readViewer);
    if (got.failed) throw new ListReadError();
    rows.push(...(await values(got.items)).map((row) => columns.map((c) => c.cell(row))));
    complete = got.complete;
  }
  await logExport(orgId, written.map((id) => ({ kind, id })), { how: "Spreadsheet", detail: record.display_name_plural || record.display_name || undefined });
  if (includeSecrets) {
    const { log } = await import("./activity.js");
    const defs = await resolveFieldDefsForKind(orgId, kind);
    await log({ orgId, userId: viewer.userId, action: "secrets_exported", ref: { module: null, entityType: "org", entityId: orgId }, diff: { name: record.display_name_plural || record.display_name, kind, fields: defs.filter((def) => def.type === "secret" && columns.some((column) => column.field === def.name)).map((def) => def.name), record_ids: [...exported], record_count: exported.size } });
  }
  return {
    csv: toCsv(
      columns.map((c) => c.label),
      rows,
    ),
    // UTC-DAY OK: the download's filename stamp, not a claim about anybody's calendar.
    filename: `${nounOf(record, kind)}-${new Date().toISOString().slice(0, 10)}.csv`,
    rows: rows.length,
    complete,
  };
}
