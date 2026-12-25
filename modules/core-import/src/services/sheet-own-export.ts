// A file this workspace exported, brought back.
//
// Reading a hand-kept list means guessing: a row with one filled cell is a
// heading, "Total" at the foot is arithmetic, a repeated name cannot be told
// apart. Every one of those guesses is wrong about our own export, where each
// row is a record and each column a field. An asset with only a name became a
// heading, the rows under it gained a "Section", and a list exported and
// imported straight back said "5 changed" with nobody having changed a thing.
//
// So a file whose first row is the headers the export writes is not guessed
// at. Its cells are compared with the cells the export would write for each
// record NOW: the same cell is no change, whatever the value looks like and
// however little of it a reader could understand. Only a cell somebody edited
// is read, by the type of the field it belongs to.
//
// Pure: a grid and the records in, the understood rows and what each one is
// out. planSheet makes the plan from it like any other.

import type { ExportedRecords, ExportShape, ExportShapeColumn } from "@cobblr/platform-contract";
import { csvText, unguardCsvText } from "@cobblr/platform-contract/csv";
import { castFieldValue } from "@cobblr/platform-contract/field-values";
import { moneyForStorage } from "@cobblr/platform-contract/money";
import { quantityWithUnit } from "@cobblr/platform-contract/plural";
import type { Cell, RawSheet } from "./sheet-read.js";
import type { Destination, ExistingRecord, OwnRows } from "./sheet-plan.js";
import { letterOf, parseBoolean, parseDate, parseNumber, parseQuantity, understandColumn, type ColumnType, type DateOrder, type SkippedRow, type UnderstoodColumn, type UnderstoodSheet, type Value } from "./sheet-understand.js";

/** The export's own file name, as a browser saves a second or third copy. */
const STAMPED = /-\d{4}-\d{2}-\d{2}(?:[ _-]?\(?\d{1,3}\)?)?\.[a-z]+$/i;
/** The lines a grouped view's export adds between its records. */
const GROUP_LINE = /^(subtotal: .*\(\d+\)|grand total)$/i;

const headerKey = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Which export column each column of the sheet is (null: one a person added),
 *  or null when the sheet is not one of ours: its first row must start with
 *  the name's header, repeat none, and hold either every column the export
 *  writes or, in a file still named as we named it, nothing but them (a
 *  view exports the columns it shows). */
export function exportColumnsIn(raw: RawSheet, shape: ExportShape, filename: string): Array<number | null> | null {
  const header = raw.rows[0] ?? [];
  const known = new Map(shape.columns.map((c, i) => [headerKey(unguardCsvText(c.label)), i]));
  const seen = new Set<string>();
  const at: Array<number | null> = [];
  for (const cell of header) {
    if (!cell) {
      at.push(null);
      continue;
    }
    const k = headerKey(unguardCsvText(cell.text));
    if (cell.merged || seen.has(k)) return null;
    seen.add(k);
    at.push(known.get(k) ?? null);
  }
  if (at[0] !== 0) return null;
  const found = at.filter((i) => i !== null).length;
  if (found === shape.columns.length) return at;
  return found >= 2 && found === at.length && STAMPED.test(filename) ? at : null;
}

/** A cell as the text the export wrote, whichever program saved it since. */
function textOf(cell: Cell | null | undefined): string {
  if (!cell) return "";
  if (cell.v instanceof Date) {
    const iso = cell.v.toISOString();
    // DAY-OK: the reader builds a cell's date in UTC, so its UTC day is the cell's day.
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  return clean(typeof cell.v === "string" ? cell.v : csvText(cell.v));
}

const clean = (s: string) => s.replace(/\r\n?/g, "\n").trim();

function plainNumber(t: string): number | null {
  return /^-?\d*\.?\d+(e[-+]?\d+)?$/i.test(t) ? Number(t) : parseNumber(t);
}

const MONEY_WITH_CODE = /^(.*\d)\s*([A-Z]{3})$/;

const isMoney = (c: ExportShapeColumn) => !!c.money || c.type === "money";

/** One spelling for each value, so 4300 and "4300.00", or TRUE and "true", are
 *  the same cell: a spreadsheet that opened and saved the file rewrites them. */
function canon(c: ExportShapeColumn, text: string, order: DateOrder): string {
  if (!text) return "";
  if (isMoney(c)) {
    const coded = MONEY_WITH_CODE.exec(text);
    const n = plainNumber(coded ? coded[1]! : text);
    return n === null ? text : `${n}${coded ? ` ${coded[2]}` : ""}`;
  }
  if (c.type === "number" || c.type === "quantity") {
    const n = plainNumber(text);
    return n === null ? text : String(n);
  }
  // An unticked box and one nobody ever touched both mean no.
  if (c.type === "boolean") return parseBoolean(text) === false ? "" : text.toLowerCase();
  if (c.type === "date") return parseDate(text, order) ?? text;
  return text;
}

/** The same text whether or not a spreadsheet kept the apostrophe the export
 *  puts before a formula-like cell. */
function sameCell(c: ExportShapeColumn, cell: string, now: string, order: DateOrder): boolean {
  return canon(c, cell, order) === canon(c, now, order) || clean(unguardCsvText(cell)) === now;
}

// ─── which record each row is ────────────────────────────────────────────────

interface Held {
  record: ExistingRecord;
  retired: boolean;
  /** The export's cells for it now, in the sheet's column order; "" where
   *  the column is a person's own. */
  cells: string[];
}

interface Row {
  row: number;
  cells: string[];
  raw: Array<Cell | null>;
}

const JOIN = "\u0001";
/** Past this many comparisons in one name, rows are taken in order. */
const MOST_COMPARED = 200_000;

/** Pair rows with records, each record once: a row that is a record exactly;
 *  then by a serial or an identifier only one row and one record has; then by
 *  name, the closest first, where two things share one. Records still in use
 *  come before ones that are gone. */
function pairRows(rows: Row[], held: Held[], columns: Array<ExportShapeColumn | null>, order: DateOrder): Map<number, Held> {
  const pairs = new Map<number, Held>();
  const used = new Set<Held>();
  const take = (r: Row, h: Held) => {
    pairs.set(r.row, h);
    used.add(h);
  };
  const live = [...held.filter((h) => !h.retired), ...held.filter((h) => h.retired)];
  const canonOf = (cells: string[]) => columns.map((c, i) => (c ? canon(c, cells[i] ?? "", order) : "")).join(JOIN);

  const whole = new Map<string, Held[]>();
  for (const h of live) push(whole, canonOf(h.cells), h);
  for (const r of rows) {
    const h = whole.get(canonOf(r.cells))?.shift();
    if (h) take(r, h);
  }

  columns.forEach((c, i) => {
    if (!c || !(c.field_role === "identifier" || c.field === "serial_number")) return; // VOCAB-ENUMERATION OK: the field role that identifies one thing
    const byValue = new Map<string, Held[]>();
    for (const h of live) if (!used.has(h) && h.cells[i]) push(byValue, h.cells[i]!.toLowerCase(), h);
    const mine = new Map<string, Row[]>();
    for (const r of rows) if (!pairs.has(r.row) && r.cells[i]) push(mine, r.cells[i]!.toLowerCase(), r);
    for (const [value, rs] of mine) {
      const hs = byValue.get(value);
      if (rs.length === 1 && hs?.length === 1) take(rs[0]!, hs[0]!);
    }
  });

  const nameAt = 0;
  // Without the apostrophe a program may have kept in front of "=5V rail".
  const nameOf = (cells: string[]) => unguardCsvText(cells[nameAt]!).toLowerCase();
  const byName = new Map<string, Held[]>();
  for (const h of live) if (!used.has(h)) push(byName, nameOf(h.cells), h);
  const rowsByName = new Map<string, Row[]>();
  for (const r of rows) if (!pairs.has(r.row) && r.cells[nameAt]) push(rowsByName, nameOf(r.cells), r);
  for (const [name, rs] of rowsByName) {
    const free = [...(byName.get(name) ?? [])];
    const compare = rs.length * free.length <= MOST_COMPARED;
    for (const r of rs) {
      if (!free.length) break;
      let at = 0;
      if (compare) {
        const apart = (h: Held) => columns.reduce((n, c, i) => n + (c && !sameCell(c, r.cells[i] ?? "", h.cells[i] ?? "", order) ? 1 : 0), 0);
        // In use first: they lead the list, and a gone one is no candidate while one is left.
        const choices = free.filter((h) => h.retired === free[0]!.retired).map(apart);
        at = choices.indexOf(Math.min(...choices));
      }
      take(r, free.splice(at, 1)[0]!);
    }
  }
  return pairs;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

// ─── a changed cell, by its field's type ─────────────────────────────────────

type Read = { value: Value } | { ready: unknown } | { note: string };

function readChanged(c: ExportShapeColumn, text: string, stored: unknown, ctx: { unit: unknown; now: string; list: boolean; named: boolean; order: DateOrder }): Read {
  if (ctx.named || c.type === "member" || c.type === "person") return { note: `${c.label}: "${text}" names someone or something else in the workspace, which a spreadsheet cannot change. Change it on the record.` };
  if (c.type === "quantity") {
    const q = parseQuantity(text, true);
    if (!q) return { value: text };
    const unit = typeof ctx.unit === "string" ? ctx.unit : "";
    return { value: q.unit === null || text === quantityWithUnit(q.amount, unit, null, [], 12) ? q.amount : { ...q, text } };
  }
  if (isMoney(c)) {
    const coded = MONEY_WITH_CODE.exec(text);
    const own = stored && typeof stored === "object" ? (stored as { currency?: unknown }).currency : null;
    if (c.type === "money" && !c.native) {
      const v = castFieldValue("money", text);
      if (typeof v === "object") return { ready: v };
      if (typeof v !== "number") return { value: text };
      return { ready: typeof own === "string" ? { amount: v, currency: own } : v };
    }
    // The currency of a plain amount is the record's, kept beside it.
    const code = MONEY_WITH_CODE.exec(ctx.now)?.[2];
    if (coded && coded[2] !== code) return { note: `${c.label}: "${text}" is in ${coded[2]}, and a spreadsheet cannot change the currency of this field. Change it on the record.` };
    const amount = moneyForStorage(coded ? coded[1]! : text, c.money ?? "amount");
    return amount === null ? { value: text } : { ready: amount };
  }
  if (c.type === "number") {
    const n = plainNumber(text);
    return n === null ? { value: text } : { ready: n };
  }
  if (c.type === "boolean") {
    const b = parseBoolean(text);
    return b === null ? { value: text } : { ready: b };
  }
  if (c.type === "date") {
    const day = parseDate(text, ctx.order);
    return day ? { ready: day } : { value: text };
  }
  if (c.type === "address" || c.type === "measure") return { ready: castFieldValue(c.type, text, c.unit ?? null) };
  if (ctx.list) return { ready: text.split(/\s*;\s*/).filter(Boolean) };
  return { ready: text };
}

const COLUMN_TYPE: Record<string, ColumnType> = { quantity: "quantity", number: "number", money: "money", date: "date", boolean: "boolean", measure: "measure", url: "url" };

function destinationOf(c: ExportShapeColumn): Destination {
  if (c.field === "title") return { to: "name" };
  // The three columns with a home of their own say so in their type.
  if (c.type === "quantity" || c.type === "location" || c.type === "category") return { to: c.type }; // VOCAB-ENUMERATION OK: the destinations sheet-plan declares
  return { to: "field", field: c.field, label: c.label, native: c.native };
}

const samePlace = (a: Destination, b: Destination) => a.to === b.to && ("field" in a ? a.field : "") === ("field" in b ? b.field : "");

// ─── the file ────────────────────────────────────────────────────────────────

export interface OwnExport {
  sheet: UnderstoodSheet;
  own: OwnRows;
  /** Where each column that is ours goes, by position among sheet.columns. */
  columns: Record<number, Destination>;
}

/** A record as the planner matches against. */
export function existingOf(r: { id: string; title: string; fields: Record<string, unknown> }): ExistingRecord {
  const f = r.fields ?? {};
  const meta = (f.metadata && typeof f.metadata === "object" ? f.metadata : {}) as Record<string, unknown>;
  return { id: r.id, name: String(f.name ?? r.title ?? ""), values: { ...meta, ...f } };
}

export function readOwnExport(input: {
  raw: RawSheet;
  /** exportColumnsIn's answer for this sheet. */
  at: Array<number | null>;
  records: ExportedRecords;
  order: DateOrder;
  /** Where a person sent columns, by position. One sent somewhere other than
   *  its own field is read as written, like any sheet's. */
  chosen?: Readonly<Record<number, Destination>>;
}): OwnExport {
  const { raw, at, records, order } = input;
  const width = raw.rows.reduce((n, r) => Math.max(n, r.length), at.length);
  const present = Array.from({ length: width }, (_, i) => i).filter((i) => raw.rows.some((r) => r[i]));
  const columnAt = present.map((i) => (at[i] == null ? null : records.columns[at[i]!]!));
  const held: Held[] = records.rows.map((r) => ({ record: existingOf(r), retired: r.retired, cells: present.map((i) => (at[i] == null ? "" : clean(r.cells[at[i]!] ?? ""))) }));
  const names = new Set(held.map((h) => h.cells[0]!.toLowerCase()));

  const skipped: SkippedRow[] = [];
  const rows: Row[] = [];
  const header = present.map((i) => textOf(raw.rows[0]?.[i])).join(JOIN).toLowerCase();
  raw.rows.slice(1).forEach((source, n) => {
    const row = n + 2;
    const cells = present.map((i) => textOf(source[i]));
    if (cells.every((c) => !c)) return void skipped.push({ row, reason: "blank" });
    const first = cells[0]!;
    if (!names.has(first.toLowerCase())) {
      if (cells.join(JOIN).toLowerCase() === header) return void skipped.push({ row, reason: "repeated-header" });
      if (GROUP_LINE.test(first)) return void skipped.push({ row, reason: "total", text: cells.filter(Boolean).join(" · ") });
    }
    rows.push({ row, cells, raw: present.map((i) => source[i] ?? null) });
  });
  // A blank line at the foot is the file's end, not a row.
  while (skipped.length && skipped[skipped.length - 1]!.reason === "blank" && skipped[skipped.length - 1]!.row > (rows[rows.length - 1]?.row ?? 1)) skipped.pop();

  const paired = pairRows(rows, held, columnAt, order);
  const pairs = new Map([...paired].map(([row, h]) => [row, h.record] as const));
  const ready = new Map<number, Map<number, unknown>>();
  const notes = new Map<number, string[]>();
  const named = new Set(records.named);

  const columns: UnderstoodColumn[] = [];
  const values: Value[][] = rows.map(() => []);
  const texts: string[][] = rows.map(() => []);
  const dests: Record<number, Destination> = {};

  present.forEach((index, k) => {
    const c = columnAt[k];
    const label = raw.rows[0]?.[index]?.text.trim() || `Column ${letterOf(index)}`;
    const chosen = input.chosen?.[k];
    if (!c || (chosen && !samePlace(chosen, destinationOf(c)))) {
      const read = understandColumn(index, label, rows.map((r) => r.raw[k] ?? null), order);
      columns.push(read.column);
      rows.forEach((_, n) => {
        values[n]!.push(read.values[n]!);
        texts[n]!.push(read.texts[n]!);
      });
      return;
    }
    const filled = rows.map((r) => r.cells[k]!).filter(Boolean);
    const distinct = new Set(filled.map((t) => t.toLowerCase())).size;
    columns.push({
      index, letter: letterOf(index), header: c.label, header_parts: [c.label],
      type: isMoney(c) ? "money" : (COLUMN_TYPE[c.type] ?? "text"),
      role: c.field === "title" ? "name" : null,
      filled: filled.length, distinct, unique: filled.length > 0 && distinct === filled.length,
      samples: [...new Set(filled)].slice(0, 3), odd: { count: 0, samples: [] },
    });
    dests[k] = destinationOf(c);
    const lists = held.map((h) => h.record.values[c.field]).filter(Array.isArray) as unknown[][];
    // A list of things kept as links is somebody else's names; a list of words is ours to split.
    const linked = named.has(c.field) || lists.some((l) => l.some((x) => x !== null && typeof x === "object"));
    rows.forEach((r, n) => {
      const text = r.cells[k]!;
      const pair = paired.get(r.row);
      const same = !!pair && sameCell(c, text, pair.cells[k]!, order);
      const put = (value: Value) => {
        values[n]!.push(value);
        texts[n]!.push(text);
      };
      if (c.field === "title") return put(same && pair ? pair.record.name : text || null);
      if (!text || same) return put(null);
      const read = readChanged(c, text, pair?.record.values[c.field], { unit: pair?.record.values.unit, now: pair?.cells[k] ?? "", list: lists.length > 0, named: linked, order });
      if ("note" in read) {
        push(notes, r.row, read.note);
        return put(null);
      }
      if ("value" in read) return put(read.value);
      if (!ready.has(r.row)) ready.set(r.row, new Map());
      ready.get(r.row)!.set(k, read.ready);
      put(text);
    });
  });

  return {
    sheet: {
      name: raw.name, hidden: raw.hidden, empty: rows.length === 0, title: null, header_row: 1, headerless: false,
      columns, rows: rows.map((r, n) => ({ row: r.row, values: values[n]!, texts: texts[n]! })), skipped, summary: [],
    },
    own: { pairs, ready, notes },
    columns: dests,
  };
}
