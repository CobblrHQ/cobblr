// The small pieces every estimates screen shares.

import { useEffect, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { SearchInput } from "@cobblr/platform-web";
import { sameCustomerName } from "@cobblr/platform-contract/customer-choice";
import { formatStoredMoney, formatUnitPrice } from "@cobblr/platform-contract/money";
import type { EstimatesApi, Option, Paged } from "./api.js";

export const money = (n: number, currency: string) => formatStoredMoney(n, "amount", { currency }) ?? String(n);
export const each = (n: number, currency: string) => formatUnitPrice(n, { currency }) ?? String(n);
export const amount = (n: number, places = 2) => n.toLocaleString(undefined, { maximumFractionDigits: places });
/** 90 minutes as "1 h 30 min": what a person reads off a traveler. */
export function duration(minutes: number): string {
  const m = Math.round(minutes * 10) / 10;
  if (m < 60) return `${amount(m, 1)} min`;
  const h = Math.floor(m / 60);
  const rest = Math.round(m - h * 60);
  return rest ? `${amount(h)} h ${rest} min` : `${amount(h)} h`;
}
export const day = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString();

export const primary = "inline-flex items-center gap-1.5 rounded bg-cobble-600 px-3 py-2 text-sm text-white hover:bg-cobble-700 disabled:opacity-50";
export const secondary = "inline-flex items-center gap-1.5 rounded border border-line dark:border-slate-600 px-3 py-2 text-sm text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 disabled:opacity-50";
export const quiet = "text-xs text-accent hover:underline disabled:opacity-50";

export function Field({ label, hint, children, className = "" }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <label className={`!block min-w-0 ${className}`}>
      <span className="mb-1 block text-xs text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-faint">{hint}</span>}
    </label>
  );
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2 border-t border-line pt-3 dark:border-slate-700">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-content dark:text-mortar-100">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

const TONES: Record<string, string> = {
  quoted: "bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300",
  "made, close it": "bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200",
  "shipped, close it": "bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200",
  open: "bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300",
  accepted: "bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300",
  closed: "bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300",
  declined: "bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300",
  cancelled: "bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300",
};
export function StatusPill({ status }: { status: string }) {
  return <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${TONES[status] ?? "bg-subtle text-muted dark:bg-slate-800"}`}>{status}</span>;
}

/** The value once it has stopped changing: one question per pause, not per key. */
export function useSettled<T>(value: T, ms = 250): T {
  // DRAFT-OK: not a record's value; the effect below follows every change
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

export function usePagedList<T>(key: unknown[], fetchPage: (offset: number) => Promise<Paged<T>>) {
  const q = useInfiniteQuery({
    queryKey: key,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    getNextPageParam: (last, all) => (last.complete ? undefined : all.reduce((n, p) => n + p.items.length, 0)),
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  return { ...q, items, total: q.data?.pages[0]?.total ?? items.length };
}
export function ShowMore({ list, noun }: { list: { items: unknown[]; total: number; isFetchingNextPage: boolean; fetchNextPage: () => unknown }; noun: string }) {
  if (list.items.length >= list.total) return null;
  return (
    <div className="flex items-center justify-center gap-3 pt-1 text-xs text-muted">
      <span>{list.items.length} of {list.total} {noun}</span>
      <button type="button" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage} className={secondary}>{list.isFetchingNextPage ? "Loading…" : "Show more"}</button>
    </div>
  );
}

const reach = (o: Option) => [o.fields.email, o.fields.phone].filter((v) => typeof v === "string" && v).join(", ");

/** A name that may be a record of another app: typed freely, or picked from what matches. */
export function NamePicker({ api, kind, name, linkedId, label, placeholder, sayOnFile = false, onChange }: {
  api: EstimatesApi; kind: "sales:customer" | "inventory:part"; name: string; linkedId: string | null; label: string; placeholder?: string;
  /** Say who is on file under this very name while it is typed: for a person or company, which a name may repeat. */
  sayOnFile?: boolean;
  onChange: (name: string, picked: Option | null) => void;
}) {
  const [typing, setTyping] = useState(false);
  // The search reads the letters as they are, so a doubled space would find nobody.
  const q = useSettled(name.replace(/\s+/g, " ").trim());
  const found = useQuery({ queryKey: ["estimates-find", api.slug, kind, q], queryFn: () => api.find(kind, q), enabled: (typing || sayOnFile) && q.length > 0 && !linkedId });
  const options = typing && !linkedId && name.trim() ? found.data ?? [] : [];
  const same = sayOnFile && !linkedId ? (found.data ?? []).filter((o) => sameCustomerName(o.title, name)) : [];
  return (
    <div>
      <SearchInput value={name} aria-label={label} placeholder={placeholder} busy={found.isFetching} onChange={(v) => { setTyping(true); onChange(v, null); }} />
      {linkedId && <p className="mt-1 text-xs text-muted">Linked to the one on file. Type to change it.</p>}
      {same.length === 1 && <p role="status" data-testid="customer-on-file" className="mt-1 text-xs text-muted">On file: {same[0]!.title}{reach(same[0]!) && ` (${reach(same[0]!)})`}.</p>}
      {same.length > 1 && <p role="status" data-testid="customer-on-file" className="mt-1 text-xs text-muted">{same.length} customers on file have this name. Choose the one it is for.</p>}
      {options.length > 0 && (
        <ul aria-label={`${label}: matches on file`} className="mt-1 max-h-44 overflow-auto rounded border border-line bg-surface dark:border-slate-700 dark:bg-slate-900">
          {options.map((o) => (
            <li key={o.id}>
              <button type="button" onClick={() => { setTyping(false); onChange(o.title, o); }} className="min-h-[40px] w-full px-3 py-2 text-left text-sm hover:bg-subtle dark:hover:bg-slate-800">
                {o.title}{(o.subtitle || reach(o)) && <span className="ml-2 text-xs text-muted">{o.subtitle || reach(o)}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
