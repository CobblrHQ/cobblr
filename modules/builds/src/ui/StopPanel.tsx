// "Stop this job": the banner a stopped job wears, the form that stops one, and the button that lifts it.
// Not the sales stock reservation ("Stock kept until"): this is about starting work.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorSentence, useToast } from "@cobblr/platform-web";
import type { BuildsApi, PersonStop } from "./api.js";

const WHO: Array<{ id: "anyone" | "admin" | "stopper"; label: string }> = [
  { id: "anyone", label: "Anyone who works here" },
  { id: "stopper", label: "Only me (and an admin)" },
  { id: "admin", label: "Only an admin" },
];

export function StopPanel({ api, buildId, stopped, onChanged }: { api: BuildsApi; buildId: string; stopped: PersonStop | null; onChanged: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState("");
  const [until, setUntil] = useState("");
  const [who, setWho] = useState<"anyone" | "admin" | "stopper">("anyone");
  const [error, setError] = useState<string | null>(null);
  const done = () => {
    void qc.invalidateQueries({ queryKey: ["builds-stop", buildId] });
    onChanged();
  };
  const stop = useMutation({
    mutationFn: () => api.stopJob(buildId, { why, until: until || null, who_may_lift: who }),
    onSuccess: (made) => {
      setOpen(false);
      setWhy("");
      setUntil("");
      done();
      // UNDO: lifts the stop just made on this job; the route refuses when the person may not lift it, so a later change is never overridden
      toast.action("Job stopped.", { actionLabel: "Undo", duration: 8000, onAction: async () => { try { await api.liftJobStop(buildId, "Undone", made.id); } catch (e) { toast.error(errorSentence(e)); } done(); } });
    },
    onError: (e) => setError(errorSentence(e)),
  });
  const lift = useMutation({
    mutationFn: () => api.liftJobStop(buildId, undefined, stopped?.id),
    onSuccess: () => { toast.success("Stop lifted. Work can start again."); done(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const input = "w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1.5 text-sm";

  if (stopped) {
    return (
      <div data-testid="job-stopped" role="status" className="rounded-lg border border-ember-300 dark:border-ember-700 bg-ember-50 dark:bg-ember-950/30 p-3 space-y-1.5">
        <p className="text-sm font-medium text-ember-800 dark:text-ember-200">{stopped.sentence}</p>
        <p className="text-xs text-muted">No work can be started on this job until it is lifted{stopped.until ? ` (it lets go by itself on ${stopped.until})` : ""}. {stopped.who_may_lift_sentence}</p>
        <button type="button" disabled={lift.isPending} onClick={() => lift.mutate()} className="text-xs text-accent hover:underline">Lift the stop</button>
      </div>
    );
  }
  return (
    <div data-testid="job-stop" className="text-sm">
      {!open ? (
        <button type="button" onClick={() => setOpen(true)} className="text-xs text-accent hover:underline">Stop this job…</button>
      ) : (
        <form className="space-y-2 rounded-lg border border-line dark:border-slate-700 p-3" onSubmit={(e) => { e.preventDefault(); setError(null); stop.mutate(); }}>
          <label className="block space-y-1">
            <span className="text-sm font-medium">Why is it stopped?</span>
            <input className={input} value={why} maxLength={500} onChange={(e) => setWhy(e.target.value)} placeholder="The customer asked us to wait" />
          </label>
          <label className="block space-y-1">
            <span className="text-sm font-medium">Stopped until (optional)</span>
            <input className={input} type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
            <span className="block text-xs text-muted">Leave empty to stop it until someone lifts it.</span>
          </label>
          <label className="block space-y-1">
            <span className="text-sm font-medium">Who may lift it</span>
            <select className={input} value={who} onChange={(e) => setWho(e.target.value as typeof who)}>
              {WHO.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
            </select>
          </label>
          {error && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpen(false)} className="px-3 py-2 text-sm text-muted">Cancel</button>
            <button type="submit" disabled={stop.isPending || !why.trim()} className="px-3 py-2 text-sm rounded bg-cobble-600 text-white disabled:opacity-60">Stop this job</button>
          </div>
        </form>
      )}
    </div>
  );
}
