// The weekly reports: pick one, read the rows, take the file. Cards on a phone, a table at a desk.

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { formatStoredMoney } from "@cobblr/platform-contract/money";
import { downloadBlob, errorSentence, Modal, useToast } from "@cobblr/platform-web";
import type { ReportKind, ReportView, SalesApi } from "./api.js";

export const REPORTS: Array<[ReportKind, string]> = [["open-orders", "Open orders"], ["late-orders", "Late orders"], ["owed", "What is owed"], ["on-time-delivery", "On-time delivery"], ["margin", "Sold for, less parts"]];

function cell(c: ReportView["columns"][number], row: Record<string, string | number | null>): string {
  const v = row[c.key];
  if (v === null || v === undefined || v === "") return "";
  if (c.type === "money") return formatStoredMoney(Number(v), "amount", { currency: String(row.currency ?? "USD") }) ?? String(v);
  if (c.type === "percent") return `${v}%`;
  return String(v);
}

/** An order or customer in a row opens its page when the row carries its id. */
function Cell({ c, row }: { c: ReportView["columns"][number]; row: Record<string, string | number | null> }) {
  const text = cell(c, row);
  const to = text && c.key === "order" && row.order_id ? `/sales/${row.order_id}` : text && c.key === "customer" && row.customer_id ? `/sales/customers/${row.customer_id}` : null;
  return to ? <Link to={to} className="inline-flex min-h-11 max-w-full items-center [overflow-wrap:anywhere] hover:underline">{text}</Link> : <>{text}</>;
}

export function ReportsModal({ api, orgSlug, onClose }: { api: SalesApi; orgSlug: string; onClose: () => void }) {
  const [kind, setKind] = useState<ReportKind>("open-orders");
  const toast = useToast();
  const [by, setBy] = useState<"month" | "week">("month");
  const q = useQuery({ queryKey: ["sales-reports", orgSlug, kind, by], queryFn: () => api.report(kind, by) });
  const r = q.data;
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try { downloadBlob(await api.reportCsv(kind, by), `${kind}.csv`); } catch (e) { toast.error(errorSentence(e)); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Reports" size="xl">
      <div data-testid="sales-reports" className="space-y-3">
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Report">
          {REPORTS.map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={k === kind} onClick={() => setKind(k)} className={"min-h-11 rounded-full px-3 text-xs " + (k === kind ? "bg-cobble-600 text-white" : "bg-subtle dark:bg-slate-800")}>{label}</button>
          ))}
        </div>
        {kind === "on-time-delivery" && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Group by">
            {(["month", "week"] as const).map((b) => <button key={b} type="button" aria-pressed={b === by} onClick={() => setBy(b)} className={"min-h-11 rounded-full px-3 text-xs " + (b === by ? "bg-cobble-600 text-white" : "bg-subtle dark:bg-slate-800")}>By {b}</button>)}
          </div>
        )}
        {q.isLoading && <div className="text-sm text-muted">Loading…</div>}
        {q.isError && <div role="alert" className="text-sm text-ember-700 dark:text-ember-300">{errorSentence(q.error)}</div>}
        {r && (
          <>
            <p className="text-sm text-muted">{r.about}</p>
            {r.totals.length > 0 && <p className="text-sm font-medium tabular-nums">{r.totals.map((t) => `${Object.entries(t.figures).map(([k, v]) => `${k} ${formatStoredMoney(v, "amount", { currency: t.currency }) ?? v}`).join(", ")} (${t.currency})`).join(" · ")}</p>}
            {r.rows.length === 0 ? <p className="text-sm italic text-muted">Nothing to report: no orders match.</p> : (
              <>
                <ul className="space-y-2 sm:hidden">
                  {r.rows.map((row, i) => (
                    <li key={i} className="rounded-lg border border-line dark:border-slate-700 px-3 py-2 text-sm">
                      <div className="break-words font-medium">{cell(r.columns[0]!, row) ? <Cell c={r.columns[0]!} row={row} /> : "-"}</div>
                      <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs">
                        {r.columns.slice(1).filter((c) => cell(c, row) !== "").map((c) => <div key={c.key} className="min-w-0"><dt className="text-muted">{c.label}</dt><dd className="break-words tabular-nums"><Cell c={c} row={row} /></dd></div>)}
                      </dl>
                    </li>
                  ))}
                </ul>
                <div className="hidden overflow-x-auto sm:block">
                  <table className="w-full text-sm">
                    <thead><tr className="text-left text-xs uppercase tracking-widest text-muted">{r.columns.map((c) => <th key={c.key} className={"py-1 pr-3 font-normal " + (c.type === "money" || c.type === "number" || c.type === "percent" ? "text-right" : "")}>{c.label}</th>)}</tr></thead>
                    <tbody>{r.rows.map((row, i) => <tr key={i} className="border-t border-line dark:border-slate-700">{r.columns.map((c) => <td key={c.key} className={"py-1.5 pr-3 " + (c.type === "money" || c.type === "number" || c.type === "percent" ? "text-right tabular-nums" : "")}><Cell c={c} row={row} /></td>)}</tr>)}</tbody>
                  </table>
                </div>
              </>
            )}
            {r.note && <p className="text-xs text-muted">{r.note}</p>}
            <div className="flex justify-end"><button type="button" disabled={busy} onClick={() => void download()} className="min-h-11 rounded bg-cobble-600 px-4 text-xs text-white disabled:opacity-50">Download CSV</button></div>
          </>
        )}
      </div>
    </Modal>
  );
}
