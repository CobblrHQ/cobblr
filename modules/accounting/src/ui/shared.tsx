// What every accounting tab shares: how money reads, one refresh, the controls' look.
import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { downloadBlob, errorSentence, useToast } from "@cobblr/platform-web";
import { formatStoredMoney } from "@cobblr/platform-contract/money";
import type { AccountingApi } from "./api.js";

export const money = (n: number, currency: string) => formatStoredMoney(n, "amount", { currency }) ?? String(n);
export const field = "w-full min-h-11 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm text-content dark:text-mortar-100";
export const primary = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded bg-cobble-600 px-4 py-2 text-sm text-white hover:bg-cobble-700 disabled:opacity-50";
export const quiet = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded bg-subtle px-3 py-2 text-sm text-content dark:bg-slate-800 dark:text-mortar-100 disabled:opacity-50";

/** One posting moves the reports, the balances and the lists, so all are read again. */
export function useBooksChanged(orgSlug: string) {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: ["accounting", orgSlug] });
}

export function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block min-w-0"><span className="mb-1 block text-xs text-muted">{label}</span>{children}</label>;
}

export function DownloadButton({ api, path, name, children, onDone, body }: { api: AccountingApi; path: string; name: string; children: ReactNode; onDone?: () => void; body?: unknown }) {
  const toast = useToast();
  return (
    <button type="button" className={quiet} onClick={async () => {
      try { downloadBlob(await api.file(path, body), name); onDone?.(); } catch (e) { toast.error(errorSentence(e)); }
    }}>{children}</button>
  );
}
