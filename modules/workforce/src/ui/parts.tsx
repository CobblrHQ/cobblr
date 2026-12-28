// Small things every tab uses.
import type { ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { errorSentence, useToast } from "@cobblr/platform-web";

export const INPUT = "w-full h-11 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 text-sm";
export const PRIMARY = "h-11 sm:h-9 px-4 rounded bg-cobble-600 text-white text-sm hover:bg-cobble-700 disabled:opacity-50";
export const SECONDARY = "h-11 sm:h-9 px-3 rounded border border-line dark:border-slate-600 text-sm text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 disabled:opacity-50";
export const CARD = "rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-3";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs text-muted">{label}</span>
      {children}
    </label>
  );
}

/** "7h 05m", with a minus for time on operations beyond the clock. */
export function hoursText(minutes: number): string {
  const m = Math.abs(Math.round(minutes));
  return `${minutes < 0 ? "-" : ""}${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export const clockText = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** Every write on these pages: do it, say what happened, refresh the module. */
export function useWrite<V = void>(orgSlug: string, run: (v: V) => Promise<unknown>, after?: () => void) {
  const toast = useToast();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: (out) => {
      const summary = (out as { summary?: string } | undefined)?.summary;
      if (summary) toast.success(summary);
      after?.();
      void qc.invalidateQueries({ queryKey: ["workforce", orgSlug] });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
}
