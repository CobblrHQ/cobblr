// The door to the spreadsheet import, on its own: the shell listens for it and
// the API client shapes its bodies on every page, while the words and the money
// the import sheet speaks (./sheet-import) load with the sheet.
import type { SheetsBody } from "./sheet-import";

/** Anything (the dashboard, the command menu, Scan, Integrations, an activity
 *  row) opens the one import sheet the shell mounts; `runId` opens it on a
 *  past import, its undo included. */
export const OPEN_SHEET_IMPORT_EVENT = "cobblr:open-sheet-import";

export function openSheetImport(opts: { runId?: string } = {}): void {
  window.dispatchEvent(new CustomEvent(OPEN_SHEET_IMPORT_EVENT, { detail: opts }));
}

export function bodyOf(b: SheetsBody): Record<string, unknown> {
  return { ...b.source, ...(b.overrides ? { overrides: b.overrides } : {}) };
}
