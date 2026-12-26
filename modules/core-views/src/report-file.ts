// A saved view as a report: the rows its reader may see, its columns, its
// grouping's subtotals, as a header and rows. The .xlsx download and the
// scheduled send both read this; the rows come through the one export seam, so
// a field a role may not read is in neither.

import { countOf, platform, viewQuery, type EntityListQuery } from "@cobblr/platform-contract";
import { parseCsv, unguardCsvText } from "@cobblr/platform-contract/csv";
import { columnLabel } from "@cobblr/platform-contract/record-columns";
import { aggregateOf } from "@cobblr/platform-contract/field-aggregate";
import { moneyStorageOf } from "@cobblr/platform-contract/money";
import { ViewInputsSchema, resolveViewInputs } from "@cobblr/platform-contract/view-inputs";
import type { SheetCell } from "@cobblr/platform-contract/spreadsheet";

export interface ReportView {
  name: string;
  entity_kind: string;
  config: Record<string, unknown> | null;
}

export interface ReportSheet {
  header: string[];
  rows: SheetCell[][];
  /** False when the list stopped at its cap. */
  complete: boolean;
  recordCount: number;
}

/** The query a view's file and send are read with: its filter, sort, inputs
 *  and, when it groups, its grouping with subtotals. */
export function reportQuery(view: ReportView, today: string, askedInputs?: Record<string, unknown>): EntityListQuery {
  const config = (view.config ?? {}) as Record<string, unknown>;
  const declared = ViewInputsSchema.safeParse(config.inputs);
  return {
    today,
    ...viewQuery(config, today),
    ...(declared.success && declared.data.length ? { inputs: resolveViewInputs(declared.data, askedInputs).values } : {}),
    ...(config.group_by ? { group_by: config.group_by as string, group_subtotals: true } : {}),
    dropUnreadable: true,
  };
}

/** A number as a file wrote it. A part number with a leading zero and a code
 *  longer than a spreadsheet keeps exactly stay text. */
const NUMBER = /^-?(0|[1-9]\d{0,14})(\.\d+)?$/;

/** The columns that hold numbers, and those a total adds up, by their header. */
async function numberColumns(orgId: string, kind: string): Promise<{ numeric: Set<string>; summed: Set<string> }> {
  const record = (await platform().entities.listKindsForOrg(orgId)).find((k) => k.id === kind);
  const fields = [...(record?.fields ?? []), ...(await platform().entities.fieldsFor(orgId, kind))];
  const numeric = new Set<string>(["Quantity"]);
  const summed = new Set<string>(["Quantity"]);
  for (const f of fields as Array<{ name: string; type: string; display_label?: string | null; aggregate?: string | null }>) {
    const money = moneyStorageOf(f as Parameters<typeof moneyStorageOf>[0]);
    if (!money && f.type !== "number") continue;
    const label = f.display_label || columnLabel(f.name);
    numeric.add(label);
    if (aggregateOf({ type: f.type, aggregate: f.aggregate, money }) === "sum") summed.add(label);
  }
  return { numeric, summed };
}

/** The last row of an ungrouped report: each summed column added up. A column
 *  holding anything that is not a plain number (two currencies) has no total,
 *  because adding it would be wrong. */
export function totalRow(header: readonly string[], rows: ReadonlyArray<ReadonlyArray<SheetCell>>, summed: ReadonlySet<string>): SheetCell[] | null {
  let any = false;
  const out = header.map((label, i): SheetCell => {
    if (i === 0 || !summed.has(label)) return null;
    const values = rows.map((r) => r[i] ?? null).filter((v) => v !== null && v !== "");
    if (!values.length || values.some((v) => typeof v !== "number")) return null;
    any = true;
    // Added at six decimals, so 0.1 and 0.2 make 0.3.
    return (values as number[]).reduce((a, b) => a + Math.round(b * 1e6), 0) / 1e6;
  });
  if (!any) return null;
  out[0] = "Total";
  return out;
}

export async function reportSheet(
  orgId: string,
  view: ReportView,
  viewer: { userId?: string; role?: string },
  today: string,
  askedInputs?: Record<string, unknown>,
): Promise<ReportSheet | null> {
  const config = (view.config ?? {}) as Record<string, unknown>;
  const only = Array.isArray(config.visible_fields) ? config.visible_fields.filter((f): f is string => typeof f === "string") : undefined;
  const query = reportQuery(view, today, askedInputs);
  const out = await platform().entities.exportCsv(orgId, view.entity_kind, query, viewer, only);
  if (!out) return null;
  const [header = [], ...body] = parseCsv(out.csv.replace(/^﻿/, ""));
  const { numeric, summed } = await numberColumns(orgId, view.entity_kind);
  const rows = body
    .filter((r) => !(r.length === 1 && r[0] === ""))
    .map((r) => r.map((cell, i): SheetCell => (cell === "" ? null : numeric.has(header[i]!) && NUMBER.test(cell) ? Number(cell) : unguardCsvText(cell))));
  if (!query.group_by) {
    const total = totalRow(header, rows, summed);
    if (total) rows.push(total);
  }
  if (!out.complete) rows.push([`Report cut off after ${countOf(out.rows, "row")}. Narrow the view to get the rest.`]);
  return { header, rows, complete: out.complete, recordCount: out.rows };
}
