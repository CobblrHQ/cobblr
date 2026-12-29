// The old system's exports read into the cutover's shapes: which tab is which
// sheet, which heading is which column, what each row says. Pure, and it writes
// nothing. A row that cannot be read is named with why, never dropped.

import { CUTOVER_TEMPLATES, cutoverTemplate, type CutoverColumn, type CutoverEntity, type CutoverTemplate, type CutoverValue, type CutoverValues } from "@cobblr/platform-contract/cutover";
import type { Cell, RawSheet } from "./sheet-read.js";

/** By tab name: what it is, and the heading each column is read from. */
export type SavedMapping = Record<string, { entity: CutoverEntity | null; columns?: Record<string, string | null> }>;

export interface WorkRecord {
  external_id: string;
  /** The first row of the file it came from, counted as the sheet does. */
  row: number;
  values: CutoverValues;
  lines: CutoverValues[];
}
export interface Problem { sheet: string; row: number; problem: string }
export interface CutoverWork {
  entities: Partial<Record<CutoverEntity, WorkRecord[]>>;
  problems: Problem[];
}

export interface ReadTab {
  sheet: string;
  entity: CutoverEntity | null;
  headings: string[];
  /** Column key to the heading it is read from; null when it has none. */
  columns: Record<string, string | null>;
  missing: string[];
  rows: number;
  records: number;
  totals: Record<string, number>;
  problems: Problem[];
}

const norm = (s: string) => s.toLowerCase().replace(/#/g, " number ").replace(/[^a-z0-9]+/g, " ").replace(/\b(nbr|num)\b/g, "number").trim();

const namesOf = (c: CutoverColumn) => [c.label, c.key, ...(c.also ?? [])].map(norm);

/** The heading each column is read from. A heading serves one column, the
 *  closest name first: the label, then the other names in order. */
export function matchColumns(t: CutoverTemplate, headings: readonly string[], saved?: Record<string, string | null>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const free = new Set(headings);
  for (const c of t.columns) {
    const h = saved?.[c.key];
    if (h === null) out[c.key] = null;
    else if (h !== undefined && free.has(h)) { out[c.key] = h; free.delete(h); }
  }
  const most = Math.max(...t.columns.map((c) => namesOf(c).length));
  for (let depth = 0; depth < most; depth++) {
    for (const c of t.columns) {
      if (c.key in out) continue;
      const name = namesOf(c)[depth];
      const hit = name && [...free].find((h) => norm(h) === name);
      if (hit) { out[c.key] = hit; free.delete(hit); }
    }
  }
  for (const c of t.columns) out[c.key] ??= null;
  return out;
}

const missingOf = (t: CutoverTemplate, columns: Record<string, string | null>) => t.columns.filter((c) => c.required && !columns[c.key]).map((c) => c.label);

/** Which sheet a tab is: by its name, else by the one shape whose required
 *  columns are all there, when exactly one fits best. */
export function matchEntity(name: string, headings: readonly string[]): CutoverEntity | null {
  const said = norm(name.replace(/\.[a-z0-9]+$/i, ""));
  const named = CUTOVER_TEMPLATES.find((t) => [t.entity, t.label, ...t.also].map(norm).includes(said));
  if (named) return named.entity;
  const fits = CUTOVER_TEMPLATES.map((t) => {
    const columns = matchColumns(t, headings);
    return { entity: t.entity, ok: missingOf(t, columns).length === 0, score: Object.values(columns).filter(Boolean).length };
  }).filter((f) => f.ok).sort((a, b) => b.score - a.score);
  return fits[0] && fits[0].score > (fits[1]?.score ?? 0) ? fits[0].entity : null;
}

/** "1,299.50", "$40", "(12.00)", "12.00-", "12.00 CR": what books write. */
export function readAmount(text: string): number | null {
  let s = text.trim().replace(/^[$€£¥]\s*|\s*[$€£¥]$/g, "").trim();
  let sign = 1;
  if (/^\(.*\)$/.test(s)) { sign = -1; s = s.slice(1, -1); }
  if (/-$/.test(s)) { sign = -sign; s = s.slice(0, -1); }
  if (/\s*cr$/i.test(s)) { sign = -sign; s = s.replace(/\s*cr$/i, ""); }
  if (/^-/.test(s)) { sign = -sign; s = s.slice(1); }
  s = s.trim().replace(/^[$€£¥]\s*/, "");
  if (!/^(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?$/.test(s) || !/\d/.test(s)) return null;
  return sign * Number(s.replace(/,/g, ""));
}

const real = (y: number, m: number, d: number) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };
const iso = (y: number, m: number, d: number) => `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** Whether a column writes the day first. Settled by a value only one way can
 *  read; where every value reads both ways, by where the person is. */
export function dayFirst(texts: readonly string[], locale: string | undefined): boolean {
  for (const t of texts) {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}$/.exec(t.trim());
    if (m && Number(m[1]) > 12) return true;
    if (m && Number(m[2]) > 12) return false;
  }
  return !!locale && !/^en-(us|ph)\b|^en$/i.test(locale);
}

export function readDay(cell: Cell, first: boolean): string | null {
  // DAY-OK: sheet-read builds a cell's date in UTC, so its UTC day is the cell's day.
  if (cell.v instanceof Date) return cell.v.toISOString().slice(0, 10);
  const s = cell.text.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) return real(+m[1]!, +m[2]!, +m[3]!) ? iso(+m[1]!, +m[2]!, +m[3]!) : null;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s);
  if (!m) return null;
  const [month, day] = first ? [+m[2]!, +m[1]!] : [+m[1]!, +m[2]!];
  const year = m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return real(year, month, day) ? iso(year, month, day) : null;
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

/** The template's totals over rows of one shape: a sum, rounded once at the end. */
export function totalsOf(t: CutoverTemplate, records: readonly WorkRecord[]): Record<string, number> {
  const rows = records.flatMap((r) => (r.lines.length ? r.lines.map((l) => ({ ...r.values, ...l })) : [r.values]));
  return Object.fromEntries(t.totals.map((x) => [x.key, tidy(rows.reduce((s, r) => s + x.of.reduce((p, k) => p * Number(r[k] ?? 0), 1), 0), x.money)]));
}

/** Money to the cent, counts to four places, so both sides compare exactly. */
// MONEY-OK: both sides of a comparison rounded one way, in the unit the files write; nothing is stored or shown from it as cents.
export const tidy = (n: number, money = false) => (money ? Math.round(Number((n * 100).toFixed(4))) / 100 : round(n));

const cellText = (c: Cell | null | undefined) => (c ? c.text.trim() : "");
/** An id is what the sheet shows: "0042" stays "0042". A number cell shown
 *  rounded or grouped is its own digits. */
const idText = (c: Cell | null | undefined) => (c && typeof c.v === "number" && !/^0/.test(c.text) ? String(c.v) : cellText(c));

/** The heading row: the first with at least two filled cells. */
function headingRow(s: RawSheet): number {
  return s.rows.findIndex((r) => r.filter((c) => cellText(c)).length >= 2);
}

export function readTabs(sheets: ReadonlyArray<{ file: string; sheet: RawSheet; only: boolean }>, saved: SavedMapping, locale?: string): { tabs: ReadTab[]; work: CutoverWork } {
  const work: CutoverWork = { entities: {}, problems: [] };
  const tabs: ReadTab[] = [];
  for (const { file, sheet, only } of sheets) {
    // A CSV's one tab has no name of its own: the file's is what a person gave it.
    const name = only ? file : sheet.name;
    const top = headingRow(sheet);
    const headings = top < 0 ? [] : [...new Set(sheet.rows[top]!.map(cellText).filter(Boolean))];
    const mine = Object.hasOwn(saved, name) ? saved[name] : undefined;
    const entity = mine ? mine.entity : matchEntity(name, headings);
    const tab: ReadTab = { sheet: name, entity, headings, columns: {}, missing: [], rows: 0, records: 0, totals: {}, problems: [] };
    tabs.push(tab);
    if (!entity || top < 0) continue;
    const t = cutoverTemplate(entity);
    tab.columns = matchColumns(t, headings, mine?.columns);
    tab.missing = missingOf(t, tab.columns);
    const body = sheet.rows.slice(top + 1).map((cells, i) => ({ cells, row: top + 2 + i })).filter((r) => r.cells.some((c) => cellText(c)));
    tab.rows = body.length;
    if (tab.missing.length) continue;

    const at = Object.fromEntries(t.columns.map((c) => [c.key, tab.columns[c.key] ? sheet.rows[top]!.findIndex((h) => cellText(h) === tab.columns[c.key]) : -1]));
    const firsts = Object.fromEntries(t.columns.filter((c) => c.type === "date").map((c) => [c.key, dayFirst(body.map((r) => cellText(r.cells[at[c.key]!])), locale)]));
    const records = new Map<string, WorkRecord>();
    const refuse = (row: number, problem: string) => tab.problems.push({ sheet: name, row, problem });
    const many = t.columns.some((c) => c.line);

    for (const { cells, row } of body) {
      const v: CutoverValues = {};
      const wrong: string[] = [];
      for (const c of t.columns) {
        const cell = at[c.key]! >= 0 ? cells[at[c.key]!] : null;
        const text = c.type === "text" ? idText(cell) : cellText(cell);
        let value: CutoverValue = null;
        if (text) {
          if (c.type === "text") value = text;
          else if (c.type === "date") value = readDay(cell!, firsts[c.key]!);
          else value = typeof cell!.v === "number" ? cell!.v : readAmount(text);
          if (value === null) wrong.push(`${c.label} "${text}" is not ${c.type === "date" ? "a date" : "a number"}`);
        } else if (c.required) wrong.push(`${c.label} is empty`);
        v[c.key] = value;
      }
      // A report's own foot ("Total 41,220.00") names no record.
      if (t.key.every((k) => v[k] === null) || t.key.some((k) => /^(grand )?(sub)?totals?:?$/i.test(String(v[k] ?? "")))) {
        refuse(row, "Left out: it names no record. A total line is one of these.");
        continue;
      }
      if (wrong.length) { refuse(row, `Left out: ${wrong.join("; ")}.`); continue; }
      const id = t.key.map((k) => v[k] ?? "").join(" @ ").replace(/ @ $/, "");
      const same = id.toLowerCase();
      const record = Object.fromEntries(Object.entries(v).filter(([k]) => !t.columns.find((c) => c.key === k)!.line));
      const line = Object.fromEntries(Object.entries(v).filter(([k]) => t.columns.find((c) => c.key === k)!.line));
      const had = records.get(same);
      if (!had) records.set(same, { external_id: id, row, values: record, lines: many ? [line] : [] });
      else if (many) had.lines.push(line);
      else if (entity === "stock" && had.values.unit_cost === v.unit_cost) had.values.qty = round(Number(had.values.qty) + Number(v.qty));
      else refuse(row, `Left out: ${id} is already on row ${had.row}.`);
    }
    // A template tab nobody filled in is not a sheet of nothing.
    if (!body.length) continue;
    const into = (work.entities[entity] ??= []);
    const seen = new Map(into.map((r) => [r.external_id.toLowerCase(), r]));
    const fresh = [...records.values()].filter((r) => {
      if (!seen.has(r.external_id.toLowerCase())) return true;
      refuse(r.row, `Left out: ${r.external_id} is also in another sheet.`);
      return false;
    });
    into.push(...fresh);
    tab.records = fresh.length;
    tab.totals = totalsOf(t, fresh);
    work.problems.push(...tab.problems);
  }
  // Stock with no cost of its own is valued at its part's.
  const cost = new Map((work.entities.parts ?? []).map((p) => [p.external_id.toLowerCase(), p.values.unit_cost ?? null]));
  for (const s of work.entities.stock ?? []) s.values.unit_cost ??= cost.get(String(s.values.part_number).toLowerCase()) ?? null;
  const stock = tabs.filter((t) => t.entity === "stock" && t.records);
  if (stock.length === 1) stock[0]!.totals = totalsOf(cutoverTemplate("stock"), work.entities.stock!);
  return { tabs, work };
}
