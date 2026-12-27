import { useMutation, useQueryClient } from "@tanstack/react-query";
import { errorSentence, productName, useToast } from "@cobblr/platform-web";
import { api, type DigifabFleetDevice } from "../../lib/api";
import { bedLine, outsidePrintLine, partsLine } from "./bed-line";

/** A printer's bed on its card: what state it is in and who said so, what happened to the newest print's parts, and the per-printer
 *  removal switch with "Clear this bed". Marking the bed clear is the verdict row above it, which a person presses. */
export function BedStrip({ slug, connId, d, canSwitch }: { slug: string; connId: string; d: DigifabFleetDevice; canSwitch: boolean }) {
  const bed = d.bed;
  const qc = useQueryClient();
  const toast = useToast();
  const refresh = () => void qc.invalidateQueries({ queryKey: ["digifab-fleet", slug] });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.setDigifabBedRemoval(slug, connId, d.id, enabled),
    onSuccess: (r) => { toast.success(r.removal_enabled ? `${d.name} will clear its own bed after a print` : `${d.name}'s bed waits for a person`); refresh(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const clear = useMutation({
    mutationFn: () => api.clearDigifabBed(slug, connId, d.id),
    onSuccess: (r) => { toast.success(r.summary); refresh(); },
    onError: (e) => { toast.error(errorSentence(e)); refresh(); },
  });
  const mark = useMutation({
    mutationFn: () => api.markDigifabBedClear(slug, connId, d.id),
    onSuccess: (r) => { toast.success(r.summary); refresh(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const parts = useMutation({
    mutationFn: (outcome: "removed" | "still_there" | "unknown") => api.recordDigifabPartOutcome(slug, connId, d.id, outcome),
    onSuccess: (r) => { toast.success(r.summary); refresh(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const line = bedLine(bed);
  const outsideLine = outsidePrintLine(d.outside_print, productName());
  if (!bed || !line) return null;
  const partsText = partsLine(bed);
  return (
    <div className="mt-1.5 text-[10px] text-faint leading-tight" data-testid="bed-strip">
      {outsideLine && <div className="text-content" data-testid="outside-print">{outsideLine}</div>}
      <div className={bed.state === "needs_clearing" ? "text-amber-700 dark:text-amber-400" : undefined}>{line}</div>
      {partsText && <div>{partsText}</div>}
      {bed.pictures.length > 0 && (
        <div className="flex gap-1 flex-wrap">{bed.pictures.slice(0, 3).map((u, i) => <a key={u} href={u} target="_blank" rel="noreferrer" className="underline">picture {i + 1}</a>)}</div>
      )}
      {bed.state === "needs_clearing" && (
        <div className="mt-1 flex gap-1">
          <button type="button" onClick={() => mark.mutate()} disabled={mark.isPending} className="flex-1 text-[11px] rounded bg-moss-600 hover:bg-moss-700 disabled:opacity-50 text-white py-0.5">Mark bed clear</button>
          <button type="button" onClick={() => parts.mutate("still_there")} disabled={parts.isPending} className="flex-1 text-[11px] rounded border border-line dark:border-slate-600 hover:bg-subtle py-0.5">Part still there</button>
        </div>
      )}
      {bed.state === "clear" && bed.person_confirmed === false && (
        <div className="mt-1">
          <button type="button" onClick={() => mark.mutate()} disabled={mark.isPending} className="w-full text-[11px] rounded border border-line dark:border-slate-600 hover:bg-subtle py-0.5">Mark bed clear</button>
          <div>Nobody has confirmed this bed yet, so a slicer cannot start a print here.</div>
        </div>
      )}
      {bed.state === "printing" && ["idle", "complete", "error"].includes(d.klass) && (
        <div className="mt-1" data-testid="stale-print-clear">
          <button type="button" onClick={() => mark.mutate()} disabled={mark.isPending} className="w-full text-[11px] rounded bg-moss-600 hover:bg-moss-700 disabled:opacity-50 text-white py-0.5">The print has ended: mark bed clear</button>
          <div>{productName()} still holds this bed as printing. It asks the printer first and clears it only if the printer says it is finished.</div>
        </div>
      )}
      {canSwitch && (
        <label className="mt-1 flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={bed.removal_enabled} disabled={toggle.isPending} onChange={(e) => toggle.mutate(e.target.checked)} />
          Clear its own bed after a print (moves the printer)
        </label>
      )}
      {canSwitch && bed.removal_enabled && bed.state === "needs_clearing" && (
        <button type="button" onClick={() => clear.mutate()} disabled={clear.isPending} className="mt-1 w-full text-[11px] rounded border border-line dark:border-slate-600 hover:bg-subtle py-0.5">
          {clear.isPending ? "Clearing…" : "Clear this bed"}
        </button>
      )}
    </div>
  );
}
