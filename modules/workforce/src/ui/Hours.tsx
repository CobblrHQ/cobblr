import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { CollectionHeader, QueryError, RecordFormModal, downloadBlob, errorSentence, useToast, useViewerRole } from "@cobblr/platform-web";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { addDays, dayHere, dayLabel } from "@cobblr/platform-contract/day";
import type { Entry, WorkforceApi } from "./api.js";
import { CARD, Field, INPUT, PRIMARY, SECONDARY, clockText, hoursText, useWrite } from "./parts.js";

export function Hours({ api, orgSlug, nav }: { api: WorkforceApi; orgSlug: string; nav: React.ReactNode }) {
  const admin = roleSatisfies(useViewerRole(), ["owner", "admin"]);
  const toast = useToast();
  const [to, setTo] = useState(dayHere());
  const [from, setFrom] = useState(addDays(dayHere(), -6));
  const [correcting, setCorrecting] = useState<Entry | null>(null);
  const ready = !!from && !!to;
  const hours = useQuery({ queryKey: ["workforce", orgSlug, "hours", from, to], queryFn: () => api.hours(from, to), enabled: ready, retry: false });
  const download = useMutation({
    mutationFn: () => api.payroll(from, to),
    onSuccess: ({ blob, open }) => {
      downloadBlob(blob, `payroll-${from}-to-${to}.csv`);
      if (open) toast.info(`${open} open ${open === 1 ? "entry was" : "entries were"} left out of the file.`);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  return (
    <div className="space-y-4">
      <CollectionHeader title="workforce" nav={nav} />
      <div className="flex flex-wrap items-end gap-2">
        <Field label="From"><input type="date" className={INPUT} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="To"><input type="date" className={INPUT} value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        {admin && <button type="button" className={PRIMARY} disabled={!ready || download.isPending} onClick={() => download.mutate()}>Download payroll CSV</button>}
      </div>
      {hours.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {hours.isError && <QueryError what="the hours" onRetry={() => void hours.refetch()} />}
      {!!hours.data?.open_entries.length && (
        <div role="alert" className="rounded-lg border border-amber-500 bg-amber-50 dark:bg-amber-950 p-3 text-sm text-amber-900 dark:text-amber-200">
          Not counted, because they are still clocked in: {hours.data.open_entries.map((e) => `${e.worker} (since ${clockText(e.clocked_in_at)})`).join(", ")}.
        </div>
      )}
      {hours.data && hours.data.days.length === 0 && <div className="text-sm text-muted italic">No hours in this period.</div>}
      {!!hours.data?.days.length && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted">
                {["Day", "Worker", "Clocked", "On operations", "Unaccounted", "Overtime"].map((h) => <th key={h} className="py-1 pr-3 font-medium">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {hours.data.days.map((d) => (
                <tr key={`${d.worker_id}-${d.day}`} className="border-t border-line dark:border-slate-700">
                  <td className="py-2 pr-3 whitespace-nowrap">{dayLabel(d.day, { weekday: "short", day: "numeric", month: "short" })}</td>
                  <td className="py-2 pr-3">{d.worker}</td>
                  <td className="py-2 pr-3 whitespace-nowrap">{hoursText(d.clock_minutes)}</td>
                  <td className="py-2 pr-3 whitespace-nowrap">{hoursText(d.operation_minutes)}</td>
                  <td className={`py-2 pr-3 whitespace-nowrap ${d.unaccounted_minutes !== 0 ? "text-amber-700 dark:text-amber-400 font-medium" : ""}`}>{hoursText(d.unaccounted_minutes)}</td>
                  <td className={`py-2 whitespace-nowrap ${d.overtime_minutes > 0 ? "text-red-600 dark:text-red-400 font-medium" : "text-muted"}`}>{d.overtime_minutes > 0 ? `Overtime ${hoursText(d.overtime_minutes)}` : "None"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!!hours.data?.entries.length && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">Clock entries</h2>
          <ul className="space-y-2">
            {hours.data.entries.map((e) => (
              <li key={e.id} className={`${CARD} flex items-center justify-between gap-3 text-sm`}>
                <div>
                  <div className="font-medium">{e.worker}</div>
                  <div className="text-xs text-muted">
                    {clockText(e.clocked_in_at)} to {e.clocked_out_at ? clockText(e.clocked_out_at) : "still in"}
                    {e.pay_code ? ` · ${e.pay_code}` : ""}{e.edited_at ? " · corrected" : ""}
                  </div>
                </div>
                {admin && <button type="button" className={SECONDARY} onClick={() => setCorrecting(e)}>Correct</button>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {correcting && <CorrectEntry api={api} orgSlug={orgSlug} entry={correcting} onClose={() => setCorrecting(null)} />}
    </div>
  );
}

/** An instant as a datetime-local box shows it. */
function localInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function CorrectEntry({ api, orgSlug, entry, onClose }: { api: WorkforceApi; orgSlug: string; entry: Entry; onClose: () => void }) {
  const was = { in: localInput(entry.clocked_in_at), out: localInput(entry.clocked_out_at) };
  const [times, setTimes] = useState(was);
  const [reason, setReason] = useState("");
  // Only a time that was changed is sent: the box holds minutes, the entry holds seconds.
  const sent = (v: string, old: string) => (v && v !== old ? new Date(v).toISOString() : undefined);
  const save = useWrite(orgSlug, () => api.operate("PATCH", `/clock-entries/${entry.id}`, { clocked_in_at: sent(times.in, was.in), clocked_out_at: sent(times.out, was.out), reason }), onClose);
  return (
    <RecordFormModal open onClose={onClose} title={`Correct ${entry.worker}'s entry`}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <Field label="Clocked in"><input type="datetime-local" className={INPUT} value={times.in} onChange={(e) => setTimes({ ...times, in: e.target.value })} /></Field>
        <Field label="Clocked out"><input type="datetime-local" className={INPUT} value={times.out} onChange={(e) => setTimes({ ...times, out: e.target.value })} /></Field>
        <Field label="Reason"><input className={INPUT} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        <div className="flex justify-end gap-2">
          <button type="button" className={SECONDARY} onClick={onClose}>Cancel</button>
          <button type="submit" className={PRIMARY} disabled={!reason.trim() || save.isPending}>Save correction</button>
        </div>
      </form>
    </RecordFormModal>
  );
}
