// The spreadsheets a person fills in, made from the one list of columns.

import { CUTOVER_TEMPLATES, cutoverTemplate, type CutoverEntity } from "@cobblr/platform-contract/cutover";
import { toCsv } from "@cobblr/platform-contract/csv";
import * as XLSX from "xlsx";

export function templateCsv(entity: CutoverEntity): string {
  return toCsv(cutoverTemplate(entity).columns.map((c) => c.label), []);
}

/** One workbook, a tab each, and a first tab saying what every column is. */
export function templateWorkbook(): Buffer {
  const book = XLSX.utils.book_new();
  const about: string[][] = [["Sheet", "Column", "Needed", "What goes in it"]];
  for (const t of CUTOVER_TEMPLATES) for (const c of t.columns) about.push([t.label, c.label, c.required ? "Yes" : "", c.help]);
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(about), "Read me");
  for (const t of CUTOVER_TEMPLATES) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([t.columns.map((c) => c.label)]), t.label.slice(0, 31));
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
}
