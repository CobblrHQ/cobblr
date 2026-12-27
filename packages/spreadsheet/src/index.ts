// The one spreadsheet library, for the two places that need it: reading a
// workbook somebody brings (core-import) and writing a report as .xlsx
// (core-views). Server only: nothing the browser loads imports this file. A
// package of its own because the library comes from a URL, not the registry: a
// published package that names it cannot be installed (#9756).

import * as XLSX from "xlsx";

export { XLSX };

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** A cell as written: a number stays a number, everything else is text. Text is
 *  never a formula in the file, whatever it starts with. */
export type SheetCell = string | number | null;

export function toXlsx(header: readonly string[], rows: ReadonlyArray<ReadonlyArray<SheetCell>>, sheetName = "Report"): Buffer {
  const sheet = XLSX.utils.aoa_to_sheet([[...header], ...rows.map((r) => [...r])]);
  sheet["!cols"] = header.map((h, i) => ({ wch: Math.min(60, Math.max(h.length, ...rows.slice(0, 200).map((r) => String(r[i] ?? "").length)) + 2) }));
  const book = XLSX.utils.book_new();
  // A sheet name may not hold []:*?/\ and stops at 31 characters.
  XLSX.utils.book_append_sheet(book, sheet, sheetName.replace(/[[\]:*?/\\]/g, " ").trim().slice(0, 31) || "Report");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
}
