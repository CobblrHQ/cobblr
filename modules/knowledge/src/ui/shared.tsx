// What the page, the document and the panel on a record share.
import { useQueryClient } from "@tanstack/react-query";
import { usePlatformWeb, useRunAction } from "@cobblr/platform-web";
import { dayLabel } from "@cobblr/platform-contract/day";
import type { DocStatus, Revision } from "./api.js";

export const button = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded border border-line dark:border-slate-700 px-3 py-2 text-sm text-content dark:text-mortar-100 hover:border-accent disabled:opacity-50";
export const primary = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded bg-cobble-600 px-4 py-2 text-sm font-medium text-white hover:bg-cobble-700 disabled:opacity-50";
export const heading = "text-[10px] uppercase tracking-widest text-faint";
export const box = "rounded-lg border border-line dark:border-slate-700 p-3";

export function Badge({ tone, children }: { tone: "good" | "bad" | "wait" | "plain"; children: React.ReactNode }) {
  const color = {
    good: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    bad: "bg-red-500/10 text-red-700 dark:text-red-400",
    wait: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
    plain: "bg-subtle text-muted dark:bg-slate-800",
  }[tone];
  return <span className={`inline-flex shrink-0 items-center rounded px-2 py-0.5 text-xs font-medium ${color}`}>{children}</span>;
}

/** What a controlled document is right now, on a list or beside its title. */
export function DocBadge({ status, rev }: { status: DocStatus | null | undefined; rev: string | null | undefined }) {
  if (status === "released") return <Badge tone="good">Rev {rev}</Badge>;
  if (status === "obsolete") return <Badge tone="bad">Obsolete</Badge>;
  return <Badge tone="wait">Not released</Badge>;
}

export function RevisionBadge({ r }: { r: Pick<Revision, "status" | "effective_date"> }) {
  if (r.status === "released") return <Badge tone="good">In use</Badge>;
  if (r.status === "obsolete") return <Badge tone="plain">Obsolete</Badge>;
  if (r.status === "approved") return <Badge tone="wait">From {dayLabel(r.effective_date)}</Badge>;
  return <Badge tone="wait">{r.status === "draft" ? "Draft" : "Waiting for approval"}</Badge>;
}

export const moment = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" }) : "");

/** Run one of this module's actions, and refresh everything it can change. A
 *  refusal is thrown with the action's own sentence. */
export function useAct() {
  // PRESS-ARGS: every caller's own form collects what its action needs and passes it whole.
  const run = useRunAction();
  const { orgSlug } = usePlatformWeb();
  const qc = useQueryClient();
  return async (actionId: string, entity: { kind: string; id: string }, args: Record<string, unknown> = {}): Promise<string> => {
    const out = await run({ actionId, entityKind: entity.kind, entityId: entity.id, args });
    const r = (out.result ?? {}) as { ok?: boolean; error?: string; summary?: string };
    if (!out.ok || r.ok === false) throw new Error(r.error ?? "That did not work. Try again.");
    await refresh(qc, orgSlug);
    return r.summary ?? "Done.";
  };
}

export async function refresh(qc: ReturnType<typeof useQueryClient>, slug: string): Promise<void> {
  await Promise.all(["knowledge", "knowledge-entry", "knowledge-document", "knowledge-revision", "knowledge-to-read", "knowledge-attached", "knowledge-pins"].map((k) => qc.invalidateQueries({ queryKey: [k, slug] })));
}
