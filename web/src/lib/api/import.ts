import { bodyOf } from "../sheet-import-door";
import type { ImportRun, SheetsBody, SheetsPlan, UndoReport } from "../sheet-import";
import { fetchCsv, request } from "./client";
import type { CutoverBody, CutoverRun, CutoverTab } from "../cutover";

export const importApi = {
  /** Moving a whole business over: what the files hold, written nowhere. */
  cutoverRead: (slug: string, body: CutoverBody) => request<{ tabs: CutoverTab[]; fingerprint: string }>("POST", `/orgs/${slug}/modules/core-import/cutover/read`, body),
  cutoverRun: (slug: string, body: CutoverBody & { mode: "practice" | "real"; fingerprint?: string }) => request<{ run_id: string }>("POST", `/orgs/${slug}/modules/core-import/cutover/run`, body),
  cutoverRuns: (slug: string) => request<{ items: CutoverRun[] }>("GET", `/orgs/${slug}/modules/core-import/cutover/runs`),
  cutoverSources: (slug: string) => request<{ items: Array<{ name: string }> }>("GET", `/orgs/${slug}/modules/core-import/cutover/sources`),
  cutoverDiscard: (slug: string, id: string) => request<{ ok: true }>("POST", `/orgs/${slug}/modules/core-import/cutover/runs/${id}/discard`, {}),
  cutoverWorkbook: (slug: string) => fetchCsv(`/orgs/${slug}/modules/core-import/cutover/template.xlsx`),
  cutoverSheet: (slug: string, entity: string) => fetchCsv(`/orgs/${slug}/modules/core-import/cutover/template/${entity}.csv`),
  /** Bring your spreadsheet: what each sheet would become, written nowhere. */
  sheetsPlan: (slug: string, body: SheetsBody) =>
    request<SheetsPlan>("POST", `/orgs/${slug}/modules/core-import/sheets/plan`, bodyOf(body)),
  /** Carry the plan out, as one run that can be undone. */
  sheetsImport: (slug: string, body: SheetsBody) =>
    request<{ run_id: string; total: number }>("POST", `/orgs/${slug}/modules/core-import/sheets/import`, bodyOf(body)),
  sheetsImports: (slug: string) => request<{ items: ImportRun[] }>("GET", `/orgs/${slug}/modules/core-import/sheets/imports`),
  sheetsImportRun: (slug: string, id: string) => request<ImportRun>("GET", `/orgs/${slug}/modules/core-import/sheets/imports/${id}`),
  sheetsImportUndo: (slug: string, id: string, force = false) =>
    request<UndoReport>("POST", `/orgs/${slug}/modules/core-import/sheets/imports/${id}/undo`, force ? { force: true } : {}),
};
