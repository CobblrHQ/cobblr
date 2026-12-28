// What the change orders, a part's revisions and the build page share.
import { useQueryClient } from "@tanstack/react-query";
import { useRunAction } from "@cobblr/platform-web";
import { dayLabel } from "@cobblr/platform-contract/day";
import type { ChangeStatus, RevisionStatus } from "./api.js";

export const button = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded border border-line dark:border-slate-700 px-3 py-2 text-sm text-content dark:text-mortar-100 hover:border-accent disabled:opacity-50";
export const primary = "inline-flex min-h-11 items-center justify-center gap-1.5 rounded bg-cobble-600 px-4 py-2 text-sm font-medium text-white hover:bg-cobble-700 disabled:opacity-50";
export const heading = "text-xs uppercase tracking-wide text-muted";
export const box = "rounded-lg border border-line dark:border-slate-700 p-3";
export const listBox = "divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700";

function Badge({ tone, children }: { tone: "good" | "wait" | "plain"; children: React.ReactNode }) {
  const color = {
    good: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    wait: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
    plain: "bg-subtle text-muted dark:bg-slate-800",
  }[tone];
  return <span className={`inline-flex shrink-0 items-center rounded px-2 py-0.5 text-xs font-medium ${color}`}>{children}</span>;
}

/** What a revision is right now, in the words of somebody about to make one. */
export function RevisionBadge({ status, from }: { status: RevisionStatus; from?: string | null }) {
  if (status === "released") return <Badge tone="good">In use</Badge>;
  if (status === "obsolete") return <Badge tone="plain">Replaced</Badge>;
  if (status === "approved") return <Badge tone="wait">{from ? `From ${dayLabel(from)}` : "Approved"}</Badge>;
  return <Badge tone="wait">{status === "draft" ? "Draft" : "Waiting for approval"}</Badge>;
}

export function ChangeBadge({ status, from }: { status: ChangeStatus; from?: string | null }) {
  if (status === "released") return <Badge tone="good">Released</Badge>;
  if (status === "declined") return <Badge tone="plain">Declined</Badge>;
  if (status === "approved") return <Badge tone="wait">{from ? `From ${dayLabel(from)}` : "Approved"}</Badge>;
  return <Badge tone="wait">{status === "requested" ? "Asked for" : status === "in_work" ? "Being worked on" : "Waiting for approval"}</Badge>;
}

export const moment = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" }) : "");

/** Everything a change can move: the parts, their recipes, the jobs. */
export async function refreshBuilds(qc: ReturnType<typeof useQueryClient>): Promise<void> {
  await Promise.all(["builds", "builds-detail", "builds-schedule", "builds-changes", "builds-change", "builds-item-revision", "builds-part-revisions"].map((k) => qc.invalidateQueries({ queryKey: [k] })));
}

/** Run one of this module's actions and refresh what it can change. A refusal
 *  is thrown with the action's own sentence. */
export function useAct() {
  // PRESS-ARGS: every caller's own form collects what its action needs and passes it whole.
  const run = useRunAction();
  const qc = useQueryClient();
  return async (actionId: string, entity: { kind: string; id: string }, args: Record<string, unknown> = {}): Promise<{ said: string; data: Record<string, unknown> }> => {
    const out = await run({ actionId, entityKind: entity.kind, entityId: entity.id, args });
    const r = (out.result ?? {}) as { ok?: boolean; error?: string; summary?: string; data?: Record<string, unknown> };
    if (!out.ok || r.ok === false) throw new Error(r.error ?? "That did not work. Try again.");
    await refreshBuilds(qc);
    return { said: r.summary ?? "Done.", data: r.data ?? {} };
  };
}
