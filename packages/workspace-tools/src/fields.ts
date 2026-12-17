// A read tool that returns record rows can return only the columns asked for.
// The REST routes have no field list, so the tool projects: the row keeps its
// id, kind and title however the list is worded, so it is always identifiable,
// and a name that is no field of any kind in the answer is said back, never
// dropped. The projection runs before secrets are masked and before the
// field meanings are written, so a secret asked for by name still comes out
// as presence only and the meanings cover only what is shown.

import { z } from "zod";
import { titleFieldOf, type KindRec } from "./kinds.js";

export const FIELDS_PARAM = z.array(z.string()).optional().describe("Only these fields");

export const UNKNOWN_FIELDS_NOTE = "These names are not fields of the kinds returned, so nothing was shown for them. Check list_record_kinds for the exact names.";

type Row = { kind?: unknown; id?: unknown; fields?: unknown };
const isRow = (v: unknown): v is Row & { fields: Record<string, unknown> } =>
  !!v && typeof v === "object" && typeof (v as Row).kind === "string" && !!(v as Row).fields && typeof (v as Row).fields === "object" && !Array.isArray((v as Row).fields);

const ALWAYS = new Set(["id", "kind", "title"]);

export function asked(args: Record<string, unknown>): string[] | null {
  if (!Array.isArray(args.fields)) return null;
  const names = args.fields.map((f) => String(f).trim()).filter(Boolean);
  return names.length ? [...new Set(names)] : null;
}

function project(row: Row & { fields: Record<string, unknown> }, names: string[], kinds: readonly KindRec[]) {
  const title = titleFieldOf(String(row.kind), kinds as KindRec[]);
  const keep = new Set(names);
  if (title) keep.add(title);
  const fields: Record<string, unknown> = {};
  const meta = row.fields.metadata && typeof row.fields.metadata === "object" && !Array.isArray(row.fields.metadata) ? (row.fields.metadata as Record<string, unknown>) : null;
  const inMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row.fields)) if (keep.has(k)) fields[k] = v;
  if (meta && !keep.has("metadata")) for (const [k, v] of Object.entries(meta)) if (keep.has(k)) inMeta[k] = v;
  if (Object.keys(inMeta).length) fields.metadata = inMeta;
  return { ...row, fields };
}

/** The body with each record row cut to the fields asked for, and the names
 *  that are no field of any kind in it said back. A body with no record rows
 *  passes through, and so does a call that asked for no fields. */
export function projectRows(body: unknown, args: Record<string, unknown>, kinds: readonly KindRec[]): unknown {
  const names = asked(args);
  if (!names || !body || typeof body !== "object") return body;
  const b = body as Record<string, unknown>;
  const rows: unknown[] = Array.isArray(b.items) ? b.items : [b];
  if (!rows.some(isRow)) return body;
  const known = new Set<string>(ALWAYS);
  for (const row of rows) {
    if (!isRow(row)) continue;
    const kind = kinds.find((k) => k.id === String(row.kind));
    for (const f of kind?.fields ?? []) known.add(f.name);
    for (const f of kind?.custom_fields ?? []) known.add(f.name);
    for (const k of Object.keys(row.fields)) known.add(k);
    const meta = row.fields.metadata;
    if (meta && typeof meta === "object") for (const k of Object.keys(meta)) known.add(k);
  }
  const unknown = names.filter((n) => !known.has(n));
  const shaped = (r: unknown) => (isRow(r) ? project(r, names, kinds) : r);
  const out = Array.isArray(b.items) ? { ...b, items: b.items.map(shaped) } : (shaped(b) as Record<string, unknown>);
  return { ...out, ...(unknown.length ? { unknown_fields: unknown, unknown_fields_note: UNKNOWN_FIELDS_NOTE } : {}) };
}
