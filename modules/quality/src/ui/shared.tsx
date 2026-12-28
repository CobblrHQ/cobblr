// What the page, the forms and the record panel share.

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContributedDetailPanels, CustomFieldsPanel, editOf, errorSentence, usePlatformWeb, useRunAction, useRoleAtLeast, useToast, type Edit } from "@cobblr/platform-web";
import type { Characteristic, Sampling } from "../rules.js";
import type { Bag, Pick, QualityApi } from "./api.js";

export const input = "block w-full min-h-11 rounded border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 px-3 py-2 text-sm text-content dark:text-mortar-100";
export const button = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded border border-line dark:border-slate-700 px-3 py-2 text-sm text-content dark:text-mortar-100 hover:border-accent disabled:opacity-50";
export const primary = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded bg-cobble-600 px-4 py-2 text-sm font-medium text-white hover:bg-cobble-700 disabled:opacity-50";

export const day = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function Badge({ tone, children }: { tone: "good" | "bad" | "wait" | "plain"; children: React.ReactNode }) {
  const color = {
    good: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    bad: "bg-red-500/10 text-red-700 dark:text-red-400",
    wait: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
    plain: "bg-subtle text-muted dark:bg-slate-800",
  }[tone];
  return <span className={`inline-flex shrink-0 items-center rounded px-2 py-0.5 text-xs font-medium ${color}`}>{children}</span>;
}

/** "2 to 3.5 mils, 5 readings" */
export function limitsOf(c: Characteristic): string {
  if (c.type === "pass_fail") return "pass or fail";
  if (c.type === "choice") return `passes: ${c.accept?.join(", ")}`;
  const unit = c.unit ? ` ${c.unit}` : "";
  const range = c.min !== undefined && c.max !== undefined ? `${c.min} to ${c.max}${unit}` : c.min !== undefined ? `at least ${c.min}${unit}` : `at most ${c.max}${unit}`;
  return `${range}${c.points > 1 ? `, ${c.points} readings${c.judge === "average" ? ", judged on their average" : ""}` : ""}`;
}

export function samplingWords(s: Sampling): string {
  const base = { first: "the first piece", every: `one in every ${s.every}`, final: "the last piece", all: "every piece", table: "a sample by lot size" }[s.rule];
  return s.accept ? `${base}, up to ${s.accept} may fail` : base;
}

/** Run one of this module's actions, and refresh everything it can change. */
export function useAct() {
  const { orgSlug } = usePlatformWeb();
  // PRESS-ARGS: only the inspection and certificate forms run through here, and each has asked for every argument.
  const run = useRunAction();
  const qc = useQueryClient();
  return async (actionId: string, entity: { kind: string; id: string }, args: Record<string, unknown>): Promise<{ summary: string; data: Record<string, unknown> }> => {
    const out = await run({ actionId, entityKind: entity.kind, entityId: entity.id, args });
    const r = (out.result ?? {}) as { ok?: boolean; error?: string; summary?: string; data?: Record<string, unknown> };
    if (!out.ok || r.ok === false) throw new Error(r.error ?? "That did not work. Try again.");
    await qc.invalidateQueries({ queryKey: ["quality", orgSlug] });
    return { summary: r.summary ?? "Done.", data: r.data ?? {} };
  };
}

/** The kinds with a sheet of their own here. */
type SheetKind = "quality:plan" | "quality:inspection" | "quality:hold" | "quality:ncr" | "quality:certificate" | "quality:certificate-template";

/** What every sheet here ends with: the workspace's own fields on the kind,
 *  its tags and its discussion. `save` sends one changed field;
 *  a sheet for somebody who may only read leaves it out. */
export function RecordExtras({ api, kind, id, title, values, save }: { api: QualityApi; kind: SheetKind; id: string; title: string; values: Record<string, unknown>; save?: (edit: Edit<Bag>) => Promise<unknown> }) {
  const qc = useQueryClient();
  const toast = useToast();
  const mayWrite = useRoleAtLeast(["member"]) && !!save;
  const commit = useMutation({
    mutationFn: async (metadata: Record<string, unknown>) => save?.(editOf<Bag>({ metadata: values }, { metadata })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["quality", api.slug] }),
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <>
      <CustomFieldsPanel entityKind={kind} entityId={id} values={values} readOnly={!mayWrite} onCommit={(name, value) => commit.mutate({ [name]: value })} />
      <ContributedDetailPanels target={kind} ctx={{ slug: api.slug, entityId: id, entityTitle: title }} />
    </>
  );
}

/** Type part of a name, choose the record. */
export function RecordPick({ api, what, label, value, onChange }: { api: QualityApi; what: "subject" | "gauge"; label: string; value: Pick | null; onChange: (p: Pick | null) => void }) {
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setAsked(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const found = useQuery({ queryKey: ["quality-pick", api.slug, what, asked], queryFn: () => api.pick(what, asked), enabled: asked.length > 1 });
  if (value) {
    return (
      <div className="flex min-h-11 items-center justify-between gap-2 rounded border border-line dark:border-slate-700 px-3 text-sm">
        <span className="min-w-0 break-words text-content dark:text-mortar-100">{value.title}</span>
        <button type="button" className="min-h-11 shrink-0 px-2 text-accent" onClick={() => { onChange(null); setQ(""); }}>Change</button>
      </div>
    );
  }
  return (
    <div>
      <input className={input} aria-label={label} placeholder="Start typing its name" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
      {asked.length > 1 && (
        <ul className="mt-1 divide-y divide-line rounded border border-line dark:divide-slate-700 dark:border-slate-700">
          {found.isError && <li className="px-3 py-2 text-sm text-red-600 dark:text-red-400">The search did not answer. Type again to retry.</li>}
          {found.isLoading && <li className="px-3 py-2 text-sm text-muted">Searching…</li>}
          {found.data?.items.length === 0 && <li className="px-3 py-2 text-sm text-muted">Nothing called that.</li>}
          {found.data?.items.map((p) => (
            <li key={`${p.kind}:${p.id}`}>
              <button type="button" className="block min-h-11 w-full px-3 py-2 text-left text-sm hover:bg-subtle dark:hover:bg-slate-800" onClick={() => onChange(p)}>
                <span className="text-content dark:text-mortar-100">{p.title}</span>
                {p.subtitle && <span className="block text-xs text-muted">{p.subtitle}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
