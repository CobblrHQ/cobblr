// A machine's problem: what is wrong, since when and who said so, shown on the machine until someone puts
// it back in use (saying what they did), with Undo for the 15 minutes after. The engine keeps it
// (modules/machines problems.ts); starting work on a machine with one open is refused with these words.

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertOctagon } from "lucide-react";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { api, type Machine, type MachineProblem } from "../lib/api";

/** "3 days", "2 hours", "5 minutes": how long it has been down. */
export function downFor(sinceIso: string, now: number): string {
  const mins = Math.max(0, Math.round((now - Date.parse(sinceIso)) / 60_000));
  if (mins < 1) return "less than a minute";
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"}`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} days`;
}

export function MachineProblemPanel({ slug, machine: m, instance }: { slug: string; machine: Machine; instance?: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [writing, setWriting] = useState<"report" | "clear" | null>(null);
  const [text, setText] = useState("");
  const [cleared, setCleared] = useState<MachineProblem | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["machine", slug] });
    void qc.invalidateQueries({ queryKey: ["machines", slug] });
  };
  const failed = (e: unknown) => toast.error(errorSentence(e));
  const report = useMutation({
    mutationFn: (words: string) => api.reportMachineProblem(slug, m.id, words, instance),
    onSuccess: () => { setWriting(null); setText(""); setCleared(null); refresh(); },
    onError: failed,
  });
  const clear = useMutation({
    mutationFn: (what: string) => api.putMachineBackInUse(slug, m.id, what, instance, m.problem?.id),
    onSuccess: (p) => { setWriting(null); setText(""); setCleared(p); refresh(); },
    onError: failed,
  });
  const undo = useMutation({
    mutationFn: () => api.undoMachineBackInUse(slug, m.id, instance, (cleared ?? m.last_problem)?.id),
    onSuccess: () => { setCleared(null); refresh(); },
    onError: failed,
  });

  const problem = m.problem ?? null;
  const back = cleared ?? m.last_problem ?? null;
  const undoable = back?.undo_until && Date.parse(back.undo_until) > Date.now();

  if (problem) {
    return (
      <div role="alert" data-testid="machine-problem" className="rounded-lg border border-red-300 bg-red-50 dark:bg-red-950/30 dark:border-red-800 px-3 py-2 text-sm space-y-2">
        <p className="flex items-start gap-2 font-semibold text-red-700 dark:text-red-300"><AlertOctagon size={16} className="mt-0.5 shrink-0" />{problem.words}</p>
        <p className="text-xs text-muted">
          Down for {downFor(problem.since, Date.now())}{problem.reported_by.name ? `, reported by ${problem.reported_by.name}` : ""}. New work on this machine is refused until it is put back in use.
        </p>
        {writing === "clear" ? (
          <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (text.trim()) clear.mutate(text.trim()); }}>
            <input aria-label="What was done" className="flex-1 min-w-[12rem] rounded border border-line dark:border-slate-600 bg-transparent px-2 py-1" autoFocus required value={text} placeholder="What was done (greased the rail)" onChange={(e) => setText(e.target.value)} />
            <button className="px-3 py-1 text-xs rounded bg-cobble-600 text-white disabled:opacity-50" disabled={clear.isPending || !text.trim()}>Put back in use</button>
            <button type="button" className="px-3 py-1 text-xs rounded border border-line dark:border-slate-600" onClick={() => setWriting(null)}>Cancel</button>
          </form>
        ) : (
          <button type="button" className="px-3 py-1 text-xs rounded border border-red-300 hover:border-red-500" onClick={() => { setText(""); setWriting("clear"); }}>Put back in use</button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2" data-testid="machine-no-problem">
      {back && (
        <p className="rounded-lg border border-line dark:border-slate-700 px-3 py-2 text-sm flex flex-wrap items-center gap-2">
          <span className="flex-1 min-w-0">Back in use: {back.what_was_done}.</span>
          {undoable && <button type="button" className="px-3 py-1 text-xs rounded border border-line dark:border-slate-600 hover:border-cobble-500" disabled={undo.isPending} onClick={() => undo.mutate()}>Undo (15 minutes)</button>}
        </p>
      )}
      {writing === "report" ? (
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (text.trim()) report.mutate(text.trim()); }}>
          <input aria-label="What is wrong" className="flex-1 min-w-[12rem] rounded border border-line dark:border-slate-600 bg-transparent px-2 py-1 text-sm" autoFocus required value={text} placeholder="What is wrong (exhaust fan not spinning)" onChange={(e) => setText(e.target.value)} />
          <button className="px-3 py-1 text-xs rounded bg-cobble-600 text-white disabled:opacity-50" disabled={report.isPending || !text.trim()}>Report it</button>
          <button type="button" className="px-3 py-1 text-xs rounded border border-line dark:border-slate-600" onClick={() => setWriting(null)}>Cancel</button>
        </form>
      ) : (
        <button type="button" className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs border border-dashed border-line dark:border-slate-600 text-muted hover:border-red-400 hover:text-red-600 transition" onClick={() => { setText(""); setWriting("report"); }}>
          <AlertOctagon size={12} />Report a problem
        </button>
      )}
    </div>
  );
}
