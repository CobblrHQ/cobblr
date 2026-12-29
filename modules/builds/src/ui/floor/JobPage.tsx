import { JobMaterials } from "./JobMaterials.js";
import { JobCost } from "./JobCost.js";
// /builds/jobs/<id>: one job. A traveler's code opens it at one operation (?op=).
import { ContributedDetailPanels, downloadBlob, editOf, errorSentence, FieldPack, QueryError, usePageTitle, useToast, CustomFieldsPanel } from "@cobblr/platform-web";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ChevronDown, FileDown, Printer } from "lucide-react";
import { poText } from "@cobblr/platform-contract/po-text";
import type { BuildsApi, Job, JobWords } from "../api.js";
import { CloseShort, OperationPanel } from "./OperationPanel.js";
import { CARD, cell, countsText, dueText, Field, INPUT, nextUp, PRIMARY, SECONDARY, StateChip, stateWord, StopNote, useFloorWorker, useFloorWrite, WorkingAs } from "./parts.js";

const EVENTS: Record<string, string> = {
  released: "Put on the floor", started: "Started", stopped: "Stopped", paused: "Paused", blocked: "Blocked", unblocked: "Cleared", skipped: "Skipped", reopened: "Reopened",
  good: "good", scrap: "scrap", rework: "to rework", taken_back: "Took back a count of", split: "Split off", rework_split: "Sent for rework", closed: "Closed", closed_short: "Closed short", cancelled: "Cancelled", step_added: "Added the step",
};
const COUNTS = new Set(["good", "scrap", "rework"]);

export function JobPage({ api, slug, id, camera }: { api: BuildsApi; slug: string; id: string; camera?: (onCode: (code: string) => void, onClose: () => void) => ReactNode }) {
  const [params, setParams] = useSearchParams();
  const go = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const job = useQuery({ queryKey: ["builds-job", slug, id], queryFn: () => api.job(id), refetchInterval: 20_000 });
  const rules = useQuery({ queryKey: ["builds-floor-rules", slug], queryFn: () => api.floorRules() });
  const [worker, setWorker] = useFloorWorker(slug);
  const [picked, setPicked] = useState<string | null>(params.get("op"));
  const [editing, setEditing] = useState(false);
  usePageTitle(job.data ? `${job.data.job_no} · ${job.data.part}` : "Job");
  const refresh = () => { for (const k of ["builds-job", "builds-jobs", "builds-job-history", "builds-job-cost", "builds-floor", "builds-schedule"]) void qc.invalidateQueries({ queryKey: [k] }); };
  const pdf = useMutation({ mutationFn: () => api.traveler(id), onSuccess: (b) => downloadBlob(b, `traveler-${job.data?.job_no ?? "job"}.pdf`), onError: (e) => toast.error(errorSentence(e)) });
  const setField = useMutation({ mutationFn: (metadata: Record<string, unknown>) => api.editJob(id, editOf(job.data, { metadata })), onSuccess: refresh, onError: (e) => toast.error(errorSentence(e)) });
  const print = useFloorWrite(() => api.printTraveler(id), () => {}, (r) => (r.ready ? `The traveler is on its way to ${r.printer}.` : `${r.printer} is not answering. It prints once it does.`));

  const j = job.data;
  // The code on the sheet names its operation; without one, the work is where it has got to.
  const opened = j ? (j.operations.some((o) => o.id === picked) ? picked : picked === "none" ? null : nextUp(j)?.id ?? null) : null;
  const landed = useRef(false);
  useEffect(() => {
    if (landed.current || !j || !params.get("op")) return;
    landed.current = true;
    document.getElementById(`op-${params.get("op")}`)?.scrollIntoView({ block: "center" });
  }, [j, params]);
  const pick = (op: string) => { setPicked(opened === op ? "none" : op); if (params.has("op")) setParams({}, { replace: true }); };

  if (job.isError) return <QueryError what="this job" onRetry={() => void job.refetch()} />;
  if (!j) return <div className="text-sm text-muted">Loading…</div>;
  return (
    <div className="max-w-3xl space-y-4">
      <nav className="flex gap-4 text-sm"><Link className="inline-flex min-h-11 items-center text-accent hover:underline" to="/builds/jobs">Jobs</Link><Link className="inline-flex min-h-11 items-center text-accent hover:underline" to="/builds/floor">Floor</Link></nav>
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold text-content dark:text-mortar-100 [overflow-wrap:anywhere]">{j.job_no} · {j.part}</h1>
        {j.item_rev && <p data-testid="job-revision" className="text-lg font-semibold text-content dark:text-mortar-100">Revision {j.item_rev}</p>}
        <p className="text-sm text-muted" data-testid="job-progress">{[`${j.made} of ${j.qty} made`, j.scrap ? `${j.scrap} scrap` : null, j.due_date ? dueText(j.due_date) : null, j.customer, j.customer_po ? poText(j.customer_po) : null, j.status === "done" ? (j.short_reason ? `closed short: ${j.short_reason}` : "closed") : j.status === "cancelled" ? "cancelled" : null].filter(Boolean).join(" · ")}</p>
        {j.parent_id && <Link className="inline-flex min-h-11 items-center text-sm text-accent hover:underline" to={`/builds/jobs/${j.parent_id}`}>Split off from another job</Link>}
        {j.spec && <p className="whitespace-pre-wrap text-sm text-content dark:text-mortar-100">{j.spec}</p>}
        {j.notes && <p className="whitespace-pre-wrap text-sm text-muted">{j.notes}</p>}
      </header>
      {j.stopped && !opened && <StopNote stop={j.stopped} />}

      {j.status === "planned" && rules.data?.workers && <WorkingAs api={api} worker={worker} setWorker={setWorker} camera={camera} />}

      <ol className="space-y-2" aria-label="Operations">
        {j.operations.map((op, i) => (
          <li key={op.id} id={`op-${op.id}`} className={`${CARD} ${opened === op.id ? "border-cobble-400" : ""}`}>
            <button type="button" className="flex min-h-11 w-full items-center gap-2 text-left" aria-expanded={opened === op.id} onClick={() => pick(op.id)}>
              <span className="w-5 text-sm tabular-nums text-muted">{i + 1}.</span>
              <span className="flex-1 min-w-0">
                <span className="block text-content dark:text-mortar-100 [overflow-wrap:anywhere]">{op.name}</span>
                <span className="block text-xs text-muted">{[op.work_centre, countsText(op)].filter(Boolean).join(" · ")}</span>
              </span>
              <StateChip op={op} stop={j.stopped} />
              <ChevronDown size={16} className={`shrink-0 text-muted transition ${opened === op.id ? "rotate-180" : ""}`} />
            </button>
            {opened === op.id && <div className="mt-3 border-t border-line pt-3 dark:border-slate-700"><OperationPanel key={op.id} api={api} job={j} op={op} worker={worker} refresh={refresh} onSplit={(portion) => go(`/builds/jobs/${portion}`)} /></div>}
          </li>
        ))}
      </ol>

      {j.portions.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-content dark:text-mortar-100">Split off from this job</h2>
          <ul className="space-y-2">{j.portions.map((p) => <li key={p.id}><Link to={`/builds/jobs/${p.id}`} className={`${CARD} flex min-h-11 flex-wrap gap-x-2 text-sm`}><strong>{p.job_no}</strong><span className="flex-1">{p.made} of {p.qty} made</span><span className="text-muted">{p.status === "planned" ? "open" : p.status === "done" ? "closed" : p.status}</span></Link></li>)}</ul>
        </section>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" className={SECONDARY} disabled={pdf.isPending} onClick={() => pdf.mutate()}><FileDown size={15} /> Traveler PDF</button>
        <button type="button" className={SECONDARY} disabled={print.isPending} onClick={() => print.mutate(undefined)}><Printer size={15} /> Print traveler</button>
        {j.status === "planned" && <button type="button" className={SECONDARY} onClick={() => setEditing(!editing)}>Edit details</button>}
        {j.status === "planned" && <CloseShort api={api} job={j} worker={worker} refresh={refresh} />}
      </div>
      {editing && <EditJob api={api} job={j} refresh={refresh} onDone={() => setEditing(false)} />}
      <CustomFieldsPanel entityKind="builds:job" entityId={id} values={j.metadata ?? {}} onCommit={(name, value) => setField.mutate({ [name]: value })} />
      {j.status === "planned" && <JobMaterials job={j} refresh={refresh} />}
      <JobCost api={api} slug={slug} id={id} />
      <JobHistory api={api} slug={slug} id={id} />
      <ContributedDetailPanels target="builds:job" ctx={{ slug, entityId: id, entityTitle: j.job_no }} />
    </div>
  );
}

function EditJob({ api, job, refresh, onDone }: { api: BuildsApi; job: Job; refresh: () => void; onDone: () => void }) {
  const was = { customer: job.customer ?? "", customer_po: job.customer_po ?? "", due_date: job.due_date ?? "", spec: job.spec ?? "", notes: job.notes ?? "" };
  const [f, setF] = useState(was);
  // The job as this form opened it: the page reads it again every few seconds.
  const [opened] = useState(job);
  const next = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim() || null])) as unknown as JobWords;
  const edit = editOf(opened, next);
  const save = useFloorWrite(() => api.editJob(job.id, edit), refresh, () => { onDone(); return "Saved."; });
  const field = (k: keyof typeof f) => ({ value: f[k], onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }), className: INPUT });
  return (
    <form className={`${CARD} space-y-3`} onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
      <FieldPack items={[
            cell("Customer", "text", <Field label="Customer"><input {...field("customer")} /></Field>),
            cell("Customer's PO", "text", <Field label="Customer's PO"><input {...field("customer_po")} /></Field>),
            cell("Due", "date", <Field label="Due"><input type="date" {...field("due_date")} /></Field>),
          ]} />
      <Field label="Specification"><textarea rows={2} {...field("spec")} /></Field>
      <Field label="Notes for the floor"><textarea rows={2} {...field("notes")} /></Field>
      <button type="submit" className={PRIMARY} disabled={!Object.keys(edit.body).length || save.isPending}>Save</button>
    </form>
  );
}

function JobHistory({ api, slug, id }: { api: BuildsApi; slug: string; id: string }) {
  const [open, setOpen] = useState(false);
  const history = useQuery({ queryKey: ["builds-job-history", slug, id], queryFn: () => api.jobHistory(id), enabled: open });
  return (
    <section>
      <button type="button" className="min-h-11 text-sm text-accent hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide what happened" : "What happened on this job"}</button>
      {history.isError && <QueryError what="what happened" onRetry={() => void history.refetch()} />}
      {open && history.data && (
        <ul className="divide-y divide-line rounded border border-line text-sm dark:divide-slate-700 dark:border-slate-700">
          {history.data.items.map((e) => {
            const what = COUNTS.has(e.kind) ? `${Number(e.quantity)} ${EVENTS[e.kind]}` : e.kind === "state" ? stateWord(e.to_status as never) : `${EVENTS[e.kind] ?? e.kind}${e.quantity ? ` ${Number(e.quantity)}` : ""}`;
            return <li key={e.id} className="px-3 py-2"><span className="text-content dark:text-mortar-100">{e.operation ? `${e.operation}: ` : ""}{what}</span><span className="block text-xs text-muted">{[new Date(e.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }), e.worker_name, e.reason].filter(Boolean).join(" · ")}</span></li>;
          })}
        </ul>
      )}
    </section>
  );
}
