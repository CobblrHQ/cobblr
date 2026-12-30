// CSV import — paste or choose a file, preview, commit. Two-step flow:
//   1. user pastes a CSV or chooses a .csv file (#8871) → "Preview" → dry-run server-side
//      returns parsed rows + detected headers
//   2. user reviews → "Import N rows" → commit server-side

import { errorSentence } from "@cobblr/platform-web";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, FileUp } from "lucide-react";
import { LocationPicker, Modal } from "@cobblr/platform-web";
import { useInventory } from "./context";
import type { ImportResponse } from "./api";
import { parseCsv, toCsv } from "@cobblr/platform-contract/csv";
import { PART_FIELD_LABELS } from "../part-field-labels";
import { countOf } from "@cobblr/platform-contract/plural";

type ImportChoices = { delimiter?: "," | ";" | "\t"; number_style?: "decimal-dot" | "decimal-comma"; mapping: Record<string, number | null>; duplicates: "add" | "skip" };

/** A native column by its name in the app; a table's own field by its own. */
const labelFor = (field: string) => (PART_FIELD_LABELS as Record<string, string>)[field] ?? field.replace(/_/g, " ");

function previewValue(row: ImportResponse["rows"][number], field: string): string {
  const values = row as unknown as Record<string, unknown>;
  if (field === "qty" && row.qty === 0 && values.approximate_qty != null && Number(values.approximate_qty) === 0) return "not counted";
  const value = field === "qty" && values.approximate_qty != null ? `~${String(values.approximate_qty)}` : row.metadata?.[field] ?? values[field === "category" ? "category_name" : field === "location" ? "location_name" : field];
  return value == null ? "—" : typeof value === "boolean" ? (value ? "Yes" : "No") : String(value);
}

export function ImportDialog({ onClose }: { onClose: (importedCount: number) => void }) {
  const { api, itemNounPlural } = useInventory();
  const qc = useQueryClient();
  // What the preview guessed and a person changed. Each change reads the file again and keeps them on the preview.
  const [choices, setChoices] = useState<ImportChoices>({ mapping: {}, duplicates: "add" });
  const [csv, setCsv] = useState("");
  const [defaultCat, setDefaultCat] = useState("");
  const [defaultLoc, setDefaultLoc] = useState("");
  const [makeCategories, setMakeCategories] = useState(true);
  const [preview, setPreview] = useState<ImportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sourceRows = useMemo(() => parseCsv(csv, { delimiter: preview?.reading?.delimiter ?? "," }), [csv, preview?.reading?.delimiter]);
  const change = (patch: Partial<ImportChoices>) => {
    const next = { ...choices, ...patch };
    setChoices(next);
    dryRun.mutate(next);
  };

  const cats = useQuery({ queryKey: ["inventory-categories"], queryFn: () => api.listCategories() });

  const dryRun = useMutation({
    mutationFn: (now: ImportChoices) =>
      api.importParts({
        csv,
        ...now,
        dry_run: true,
        default_category_id: defaultCat || null,
        default_location_id: defaultLoc || null,
        make_categories: makeCategories,
      }),
    onSuccess: (r) => {
      setPreview(r);
      setError(null);
    },
    onError: (e: unknown) => {
      setError(errorSentence(e, "Couldn't parse CSV"));
    },
  });

  const commit = useMutation({
    mutationFn: () =>
      api.importParts({
        csv,
        ...choices,
        dry_run: false,
        default_category_id: defaultCat || null,
        default_location_id: defaultLoc || null,
        make_categories: makeCategories,
      }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["inventory-parts"] });
      onClose(r.committed);
    },
    onError: (e: unknown) => {
      setError(errorSentence(e, "Import failed"));
    },
  });

  function reset() {
    setPreview(null);
    setError(null);
  }

  return (
    <Modal
      open
      onClose={() => onClose(0)}
      title={`Import ${itemNounPlural.toLowerCase()} from CSV`}
      subtitle="paste a CSV or choose a file (common headers auto-detected; at minimum a name column)"
      size="lg"
    >
      <div className="min-w-0 space-y-4" data-touch-legible>
        {!preview && (
          <>
            {/* A file on a phone cannot be opened and copied into the box, so it
                is chosen and read here; the same preview runs (#8871). */}
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-line dark:border-slate-700 px-3 text-sm text-content dark:text-mortar-200 hover:bg-subtle">
              <FileUp size={14} /> Choose a CSV file
              <input
                type="file"
                accept=".csv,text/csv,text/plain"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  void file.text().then((text) => { setCsv(text); setError(null); }, () => setError(`Couldn't read ${file.name}.`));
                }}
              />
            </label>
            <textarea
              value={csv}
              onChange={(e) => setCsv(e.target.value)}
              placeholder="name,qty,unit,cost,location&#10;M3x10 screw,200,each,0.05,Bin A1"
              rows={10}
              className="input font-mono text-xs leading-relaxed"
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">
                  Default category (if row's blank)
                </span>
                <select value={defaultCat} onChange={(e) => setDefaultCat(e.target.value)} className="input">
                  <option value=""> - none - </option>
                  {cats.data?.items.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <LocationPicker
                label="Default location (if row's blank)"
                value={defaultLoc || null}
                onChange={(id) => setDefaultLoc(id ?? "")}
                noneLabel="No default"
              />
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-200">
              <input type="checkbox" checked={makeCategories} onChange={(e) => setMakeCategories(e.target.checked)} />
              Make the categories the file names that are not here yet
            </label>
            {error && <div className="text-xs text-ember-500">{error}</div>}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onClose(0)}
                className="min-h-11 min-w-0 basis-40 flex-1 rounded-md border border-line dark:border-slate-700 text-sm text-content dark:text-mortar-200 hover:bg-subtle dark:bg-slate-800/70 transition py-2"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => dryRun.mutate(choices)}
                disabled={!csv.trim() || dryRun.isPending}
                className="min-h-11 min-w-0 basis-40 flex-1 rounded-md bg-slate-700 hover:bg-slate-600 text-mortar-50 text-sm font-medium py-2 transition disabled:opacity-50"
              >
                {dryRun.isPending ? "…" : "Preview"}
              </button>
            </div>
          </>
        )}

        {preview && (
          <>
            <ReadAs preview={preview} choices={choices} busy={dryRun.isPending} onChange={change} />
            {preview.errors.length > 0 && (
              <div className="rounded-md bg-ember-50 border border-ember-100 px-3 py-2 text-xs text-ember-600 dark:text-ember-400">
                <div className="flex items-center gap-1.5 font-medium mb-1">
                  <AlertTriangle size={12} /> {countOf(preview.errors.length, "row")} will not be imported
                </div>
                <ul className="max-h-64 overflow-auto break-words space-y-0.5 font-mono">
                  {preview.errors.map((e, i) => (
                    <li key={i}>
                      row {e.row_number}: {e.message}
                      <div>{(sourceRows[e.row_number - 1] ?? []).join(" · ")}</div>
                    </li>
                  ))}

                </ul>
              </div>
            )}
            {preview.errors.length > 0 && <button type="button" className="min-h-11 underline" onClick={() => {
              const grid = parseCsv(csv, { delimiter: preview.reading?.delimiter ?? "," });
              const blob = new Blob([toCsv([...(grid[0] ?? []), "Reason"], preview.errors.map((e) => [...(grid[e.row_number - 1] ?? []), e.message]))], { type: "text/csv;charset=utf-8" });
              const url = URL.createObjectURL(blob);
              const link = document.createElement("a"); link.href = url; link.download = "problem-rows.csv"; link.click(); URL.revokeObjectURL(url);
            }}>Save problem rows as CSV</button>}
            <ImportNotes preview={preview} />
            <ol aria-label="Rows to import" className="space-y-3 sm:hidden">
              {preview.rows.map((row) => <li key={row.row_number} className="min-w-0 rounded-md border border-line p-3">
                <p className="text-sm font-medium">Row {row.row_number}</p>
                <dl className="space-y-2">
                  {Object.entries(preview.detected_headers).filter(([, source]) => source !== null).map(([field]) => <div key={field}>
                    <dt className="text-xs text-muted">{labelFor(field)}</dt>
                    <dd className="text-sm [overflow-wrap:anywhere]">{previewValue(row, field)}</dd>
                  </div>)}
                </dl>
              </li>)}
            </ol>
            <div className="hidden sm:block rounded-md border border-line dark:border-slate-700 max-w-full max-h-[280px] overflow-auto">
              <table className="w-full text-xs">
                <thead className="bg-mortar-100 dark:bg-slate-800 sticky-in-scroller">
                  <tr className="text-[10px] uppercase tracking-widest text-muted dark:text-slate-400">
                    <th className="px-2 py-1.5 text-left">#</th>
                    {Object.entries(preview.detected_headers).filter(([, v]) => v !== null).map(([field]) => <th key={field} className="px-2 py-1.5 text-left">{labelFor(field)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.row_number} className="border-t border-line dark:border-slate-700">
                      <td className="px-2 py-1 text-faint dark:text-slate-500 font-mono">{r.row_number}</td>
                      {Object.entries(preview.detected_headers).filter(([, v]) => v !== null).map(([field]) => <td key={field} className="px-2 py-1">{previewValue(r, field)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {error && <div className="text-xs text-ember-500">{error}</div>}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={reset}
                className="min-h-11 min-w-0 basis-40 flex-1 rounded-md border border-line dark:border-slate-700 text-sm text-content dark:text-mortar-200 hover:bg-subtle dark:bg-slate-800/70 transition py-2"
              >
                Back
              </button>
              <button
                type="button"
                onClick={() => commit.mutate()}
                disabled={commit.isPending || preview.rows.length === 0}
                className="min-h-11 min-w-0 basis-40 flex-1 rounded-md bg-slate-700 hover:bg-slate-600 text-mortar-50 text-sm font-medium py-2 transition disabled:opacity-50 flex items-center justify-center gap-2"
              >
                <FileUp size={14} />
                {commit.isPending ? "…" : `Import ${countOf(preview.rows.length, "row")}`}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** How the file was read, said in a line, with each choice beside it; which
 *  column goes where is folded away until somebody wants it. */
function ReadAs({ preview, choices, busy, onChange }: { preview: ImportResponse; choices: ImportChoices; busy: boolean; onChange: (patch: Partial<ImportChoices>) => void }) {
  const sources = preview.source_headers ?? [];
  const mapped = Object.values(preview.detected_headers).filter((v) => v !== null).length;
  const label = "block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1";
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="block min-w-0">
          <span className={label}>Columns are split by</span>
          <select className="input" disabled={busy} value={choices.delimiter ?? preview.reading?.delimiter ?? ","} onChange={(e) => onChange({ delimiter: e.target.value as ImportChoices["delimiter"], mapping: {} })}>
            <option value=",">Commas</option>
            <option value=";">Semicolons</option>
            <option value={"\t"}>Tabs</option>
          </select>
        </label>
        <label className="block min-w-0">
          <span className={label}>A comma in a number</span>
          <select className="input" disabled={busy} value={choices.number_style ?? preview.reading?.number_style ?? "decimal-dot"} onChange={(e) => onChange({ number_style: e.target.value as ImportChoices["number_style"] })}>
            <option value="decimal-dot">Thousands: 1,234 is 1234</option>
            <option value="decimal-comma">Decimals: 1,5 is one and a half</option>
          </select>
          {preview.reading?.example && <span className="mt-1 block text-xs text-muted dark:text-slate-400">In your file: {preview.reading.example}</span>}
        </label>
        <label className="block min-w-0">
          <span className={label}>Rows you already have</span>
          <select className="input" disabled={busy} value={choices.duplicates} onChange={(e) => onChange({ duplicates: e.target.value as ImportChoices["duplicates"] })}>
            <option value="add">Add them anyway</option>
            <option value="skip">Leave them out</option>
          </select>
        </label>
      </div>
      <details className="rounded-md bg-mortar-100 dark:bg-slate-800 px-3 py-2 text-xs text-muted dark:text-slate-400">
        <summary className="min-h-11 flex items-center cursor-pointer text-accent">{countOf(mapped, "column")} matched. Change which goes where</summary>
        <div className="mt-2 grid grid-cols-1 sm:grid-cols-3 gap-3">
          {Object.entries(preview.detected_headers).map(([field, src]) => (
            <label key={field} className="block min-w-0">
              <span className={label}>{labelFor(field)}</span>
              <select className="input" disabled={busy} value={src == null ? "" : sources.indexOf(src)} onChange={(e) => onChange({ mapping: { ...choices.mapping, [field]: e.target.value === "" ? null : Number(e.target.value) } })}>
                <option value="">Not in the file</option>
                {sources.map((source, i) => (
                  <option key={i} value={i}>{source || `Column ${i + 1}`}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </details>
    </div>
  );
}

/** What the import does that the file did not say outright: a row's value it
 *  read differently (a category it has no such name for), and every column
 *  it does not read. Said before Import, never only after. */
function ImportNotes({ preview }: { preview: ImportResponse }) {
  const noted = preview.rows.flatMap((r) => r.warnings.map((w) => ({ row: r.row_number, text: w })));
  const unread = preview.unread_columns ?? [];
  const made = preview.new_categories ?? [];
  if (noted.length === 0 && unread.length === 0 && made.length === 0) return null;
  return (
    <div role="status" className="rounded-md bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 space-y-1">
      {noted.length > 0 && (
        <>
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle size={12} /> Check {countOf(noted.length, "note")} before importing
          </div>
          <ul className="max-h-64 overflow-auto break-words space-y-0.5">
            {noted.map((n, i) => (
              <li key={i}>
                row {n.row}: {n.text}
              </li>
            ))}

          </ul>
        </>
      )}
      {made.length > 0 && (
        <div>
          <span className="font-medium">Makes {countOf(made.length, { singular: "new category", plural: "new categories" })}:</span> {made.join(", ")}
        </div>
      )}
      {unread.length > 0 && (
        <div>
          <span className="font-medium">Not read from the file:</span>{" "}
          {unread.map((c) => `${c.header} (${c.reason})`).join(", ")}
        </div>
      )}
    </div>
  );
}
