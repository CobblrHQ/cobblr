// Jobs: the work itself, and estimated against actual once it runs.

import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContributedDetailPanels, CreateDraftNote, CustomFieldsPanel, editOf, errorSentence, FieldPack, fieldNeed, isRecordGone, Modal, NumberField, QueryError, RecordFormModal, RecordGone, useConfirm, useCreateDraft, useCan, useFieldDraft, useRunAction, useToast } from "@cobblr/platform-web";
import { BUILTIN_UNITS, resolveUnitIn } from "@cobblr/platform-contract/unit-figure";
import { quantityWithUnit } from "@cobblr/platform-contract/plural";
import { quantityNumber } from "@cobblr/platform-contract/quantity-number";
import { poText } from "@cobblr/platform-contract/po-text";
import type { Comparison, EstimatesApi, Job, JobRow, JobStatus, OwnPlan } from "./api.js";
import { amount, day, duration, Field, money, NamePicker, primary, secondary, Section, ShowMore, StatusPill, usePagedList } from "./bits.js";

/** Made or gone, and still open here: nothing about it is late any more, it only wants closing. */
const finished = (j: JobRow) => j.status === "open" && (j.stage === "made" || j.stage === "shipped");
const jobWord = (j: JobRow): string => (finished(j) ? `${j.stage === "made" ? "Made" : "Shipped"}, close it` : j.stage ?? j.status);

export function JobList({ api, q, status, onOpen, onOpenEstimate }: { api: EstimatesApi; q: string; status: JobStatus | ""; onOpen: (id: string) => void; onOpenEstimate: (id: string) => void }) {
  const [closing, setClosing] = useState<string | null>(null);
  const jobs = usePagedList<JobRow>(["estimate-jobs", api.slug, q, status], (offset) => api.listJobs({ q, status, offset }));
  if (jobs.isError) return <QueryError what="the jobs" onRetry={() => void jobs.refetch()} />;
  if (jobs.isLoading) return <p className="text-sm text-muted">Loading…</p>;
  if (!jobs.items.length) return <p className="text-sm text-muted">{q || status ? "No jobs match." : "No jobs yet. Accept a quoted estimate and it becomes one, or start a job by hand."}</p>;
  const today = new Date().toLocaleDateString("en-CA");
  return (
    <>
      <ul className="divide-y divide-line rounded border border-line dark:divide-slate-700 dark:border-slate-700">
        {jobs.items.map((j) => (
          <li key={j.id}>
            <button type="button" onClick={() => onOpen(j.id)} className="flex min-h-[56px] w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-subtle dark:hover:bg-slate-800">
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-content [overflow-wrap:anywhere] dark:text-mortar-100">{j.number} · {j.part_name}</span>
                <span className="block truncate text-xs text-muted">{[j.customer_name, j.customer_po && poText(j.customer_po), `${amount(j.qty)} pieces`].filter(Boolean).join(" · ")}</span>
              </span>
              {j.due_date && j.status === "open" && !finished(j) && <span className={`text-xs ${j.due_date < today ? "font-medium text-red-700 dark:text-red-300" : "text-muted"}`}>{j.due_date < today ? "late, due" : "due"} {day(j.due_date)}</span>}
              <StatusPill status={jobWord(j)} />
            </button>
            {finished(j) && <button type="button" className={`${secondary} m-2 min-h-11`} onClick={() => setClosing(j.id)}>Close {j.number}</button>}
          </li>
        ))}
      </ul>
      <ShowMore list={jobs} noun="jobs" />
      {closing && <JobModal api={api} id={closing} onClose={() => setClosing(null)} onOpenEstimate={onOpenEstimate} startClosing />}
    </>
  );
}

const BLANK_JOB = { part: "", partId: null as string | null, customer: "", customerId: null as string | null, theirs: false, po: "", qty: 1, due: "" };

export function NewJob({ api, onClose, onCreated }: { api: EstimatesApi; onClose: () => void; onCreated: (id: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [v, setV] = useState(BLANK_JOB);
  const set = (p: Partial<typeof v>) => setV((x) => ({ ...x, ...p }));
  const draft = useCreateDraft({ form: "estimates:new-job", slug: api.slug, token: api.getToken(), values: v, empty: BLANK_JOB, restore: setV });
  const create = useMutation({
    mutationFn: () => api.createJob({ part_name: v.part.trim(), part_id: v.partId, customer_name: v.customer.trim() || null, customer_id: v.customerId, customer_part: v.theirs, customer_po: v.po.trim() || null, qty: v.qty, due_date: v.due || null }),
    onSuccess: (j) => { draft.clear(); if (!j.routing.ok) toast.info(`Job ${j.number} is made. ${j.routing.message}`); void qc.invalidateQueries({ queryKey: ["estimate-jobs", api.slug] }); onCreated(j.id); },
  });
  return (
    <RecordFormModal open onClose={onClose} title="New job">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <CreateDraftNote draft={draft} />
        <p className="text-sm text-muted">For work nobody estimated. An accepted estimate makes its own job, with its operations.</p>
        <div><span className="mb-1 block text-xs text-muted">Part</span><NamePicker api={api} kind="inventory:part" label="Part" name={v.part} linkedId={v.partId} onChange={(part, o) => set({ part, partId: o?.id ?? null })} /></div>
        <div><span className="mb-1 block text-xs text-muted">Customer</span><NamePicker api={api} kind="sales:customer" sayOnFile label="Customer" name={v.customer} linkedId={v.customerId} onChange={(customer, o) => set({ customer, customerId: o?.id ?? null })} /></div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={v.theirs} onChange={(e) => set({ theirs: e.target.checked })} /><span>The customer sends us the parts</span></label>
        <FieldPack maxCols={2} items={[
          { need: fieldNeed("qty", { control: "number", label: "Pieces" }), node: <Field label="Pieces"><NumberField className="input" integer min={1} value={v.qty} onChange={(qty) => set({ qty })} label="Pieces" /></Field> },
          { need: fieldNeed("due", { control: "date", label: "Due" }), node: <Field label="Due"><input type="date" className="input" value={v.due} onChange={(e) => set({ due: e.target.value })} /></Field> },
        ]} />
        <Field label="Customer PO"><input className="input" value={v.po} onChange={(e) => set({ po: e.target.value })} /></Field>
        {create.isError && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{errorSentence(create.error)}</p>}
        <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className={secondary}>Cancel</button><button type="submit" disabled={create.isPending || !v.part.trim()} className={primary}>Create</button></div>
      </form>
    </RecordFormModal>
  );
}

/** "12.5 lb", "3 hanks": two decimals, its digits grouped as every other figure here. */
const measured = (n: number, unit: string) => quantityWithUnit(n, unit, resolveUnitIn(unit, BUILTIN_UNITS), [], 2).replace(quantityNumber(n, 2), amount(n));

/** "12% over", in words, so it is never told by colour alone. */
export function difference(estimated: number, actual: number): string {
  if (estimated <= 0) return "";
  const pct = Math.round(((actual - estimated) / estimated) * 100);
  return pct === 0 ? "as estimated" : pct > 0 ? `${amount(pct)}% over` : `${amount(-pct)}% under`;
}

/** The floor's word for where a step is. */
const STEP_WORDS: Record<string, string> = { todo: "not started", doing: "in progress" };
const stepWord = (status: string) => STEP_WORDS[status] ?? status.replace(/_/g, " ");

export function ComparisonView({ c, currency }: { c: Comparison; currency: string }) {
  if (!c.steps.length && !c.materials.length) return <p className="text-sm text-muted">This job has no estimate to compare with.</p>;
  const cell = "px-2 py-1.5 text-right tabular-nums";
  const head = "px-2 py-1.5 text-left font-normal";
  const over = (est: number, act: number) => <span className={`block text-xs ${act > est * 1.005 ? "text-amber-700 dark:text-amber-300" : "text-muted"}`}>{difference(est, act)}</span>;
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto rounded border border-line dark:border-slate-700">
        <table data-testid="estimate-vs-actual" className="w-full text-sm text-content dark:text-mortar-100">
          <thead><tr className="border-b border-line text-xs text-muted dark:border-slate-700"><th scope="col" className={head}>What</th><th scope="col" className={cell}>Estimated</th><th scope="col" className={cell}>Actual</th><th scope="col" className={cell}>Scrap</th></tr></thead>
          <tbody>
            {c.steps.map((s) => (
              <tr key={s.id} className="border-b border-line align-top dark:border-slate-700">
                <th scope="row" className={head}>{s.name}{s.status && <span className="block text-xs text-muted">{stepWord(s.status)}</span>}</th>
                <td className={cell}>{s.extra ? <span className="text-muted">not estimated</span> : <>{duration(s.estimated.setup + s.estimated.run)}<span className="block text-xs text-muted">{money(s.estimated.cost, currency)}</span></>}</td>
                <td className={cell}>{s.actual ? <>{duration(s.actual.setup + s.actual.run)}<span className="block text-xs text-muted">{c.not_priced?.includes(s.name) ? "no rate" : money(s.actual.cost, currency)}</span>{over(s.estimated.cost, s.actual.cost)}</> : <span className="text-muted">{c.not_priced?.includes(s.name) ? "not costed" : s.status === "skipped" ? "skipped" : "not logged"}</span>}</td>
                <td className={cell}>{s.scrap > 0 ? amount(s.scrap) : ""}</td>
              </tr>
            ))}
            {c.materials.map((m) => (
              <tr key={m.id} className="border-b border-line align-top dark:border-slate-700">
                <th scope="row" className={head}>{m.name}</th>
                <td className={cell}>{measured(m.estimated.quantity, m.unit)}<span className="block text-xs text-muted">{money(m.estimated.cost, currency)}</span></td>
                <td className={cell}>{m.actual ? <>{measured(m.actual.quantity, m.unit)}<span className="block text-xs text-muted">{money(m.actual.cost, currency)}</span>{over(m.estimated.cost, m.actual.cost)}</> : <span className="text-muted">not counted</span>}</td>
                <td className={cell} />
              </tr>
            ))}
          </tbody>
          {c.compared.actual > 0 && <tfoot><tr className="font-medium"><th scope="row" className={head}>{c.complete ? "Total" : "Of what was logged"}</th><td className={cell}>{money(c.compared.estimated, currency)}</td><td className={cell} data-testid="actual-total">{money(c.compared.actual, currency)}{over(c.compared.estimated, c.compared.actual)}</td><td className={cell}>{c.scrap > 0 ? amount(c.scrap) : ""}</td></tr></tfoot>}
        </table>
      </div>
      {c.not_logged.length > 0 && <p data-testid="not-logged" className="text-xs text-muted">Nothing logged yet on {c.not_logged.join(", ")}, so {c.not_logged.length === 1 ? "it is" : "they are"} left out of the total.</p>}
      {!!c.not_priced?.length && <p data-testid="not-priced" className="text-xs text-muted">{c.not_priced.join(", ")} {c.not_priced.length === 1 ? "has" : "have"} no work centre with a rate, so what {c.not_priced.length === 1 ? "it" : "they"} cost is not in the total.</p>}
    </div>
  );
}

export function JobModal({ api, id, onClose, onOpenEstimate, startClosing = false }: { api: EstimatesApi; id: string; onClose: () => void; onOpenEstimate: (id: string) => void; startClosing?: boolean }) {
  const job = useQuery({ queryKey: ["estimate-job", api.slug, id], queryFn: () => api.getJob(id) });
  const j = job.data;
  return (
    <Modal open onClose={onClose} size="lg" title={j ? `${j.number} · ${j.part_name}` : "Job"} subtitle={j?.customer_name ?? undefined}>
      {job.isError && (isRecordGone(job.error) ? <RecordGone slug={api.slug} getToken={api.getToken} kind="estimates:job" id={id} noun="job" kept={!!j} /> : <QueryError what="this job" onRetry={() => void job.refetch()} />)}
      {job.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {j && <JobBody startClosing={startClosing} api={api} j={j} onClose={onClose} onOpenEstimate={onOpenEstimate} />}
    </Modal>
  );
}

function JobBody({ api, j, onClose, onOpenEstimate, startClosing }: { api: EstimatesApi; j: Job; onClose: () => void; onOpenEstimate: (id: string) => void; startClosing: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [closing, setClosing] = useState(startClosing);
  const po = useFieldDraft(j.customer_po ?? "");
  const notes = useFieldDraft(j.notes ?? "");
  const refresh = () => { void qc.invalidateQueries({ queryKey: ["estimate-job", api.slug, j.id] }); void qc.invalidateQueries({ queryKey: ["estimate-jobs", api.slug] }); };
  const act = <T,>(fn: () => Promise<T>, said: string, then?: (r: T) => void) => ({ mutationFn: fn, onSuccess: (r: T) => { toast.success(said); refresh(); then?.(r); } });
  const failed = (e: unknown) => { toast.error(errorSentence(e)); };
  const update = useMutation({ mutationFn: (next: Parameters<typeof editOf<{ customer_po?: string | null; due_date?: string | null; notes?: string | null; metadata?: Record<string, unknown> }>>[1]) => api.updateJob(j.id, editOf(j, next)), onSuccess: refresh, onError: (e) => { toast.error(errorSentence(e)); refresh(); } });
  const plan = useMutation({ ...act(() => api.planJob(j.id), "The operations are in Builds."), onError: failed });
  const reopen = useMutation({ ...act(() => api.reopenJob(j.id), `${j.number} is open again.`), onError: failed });
  const cancel = useMutation({ ...act(() => api.cancelJob(j.id), `${j.number} is cancelled.`), onError: failed });
  const remove = useMutation({ ...act(() => api.deleteJob(j.id), "Job deleted.", onClose), onError: failed });
  const next = useMutation({ ...act(() => api.estimateFromJob(j.id), "A new estimate has the times this job took.", (e) => { void qc.invalidateQueries({ queryKey: ["estimates", api.slug] }); onOpenEstimate(e.id); }), onError: failed });
  const busy = [plan, reopen, cancel, remove, next].some((m) => m.isPending);
  const save = (f: typeof po, was: string, key: "customer_po" | "notes") => { const v = f.draft.trim(); if (v === was.trim() || !f.mayWrite()) return; f.committed(v); update.mutate({ [key]: v || null }); };
  const profit = j.plan.price !== null && j.comparison.complete && j.status === "closed" ? j.plan.price - j.comparison.compared.actual - j.plan.service_cost : null;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
        <StatusPill status={jobWord(j)} />
        <span>{amount(j.qty)} pieces</span>
        {j.plan.price !== null && <span>sold for {money(j.plan.price, j.currency)}</span>}
        {j.customer_part && <span>customer's own parts</span>}
        {j.steps > 0 && <span data-testid="steps-done">{j.steps_done} of {j.steps} operations done</span>}
        {j.order_id && <Link className="text-accent hover:underline" to={`/sales/${j.order_id}`}>Order</Link>}
        {j.build_id && <Link className="text-accent hover:underline" to={`/builds/${j.run?.build_id ?? j.build_id}`}>Run in Builds</Link>}
        {j.estimate_id && <button type="button" className="text-accent hover:underline" onClick={() => onOpenEstimate(j.estimate_id!)}>Estimate</button>}
      </div>
      {!j.build_id && j.status === "open" && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-subtle/60 px-3 py-2 text-sm dark:border-slate-700">
          <span>This job's operations are not in Builds, so nobody can log time on them yet.</span>
          <button type="button" disabled={busy} onClick={() => plan.mutate()} className={secondary}>Put them in Builds</button>
        </div>
      )}
      {j.status === "open" && j.build_id && j.run && !j.run.released && j.run.status === "planned" && <ReleaseRun j={j} run={j.run} refresh={refresh} />}
      {j.status === "open" && finished(j) && <p role="status" data-testid="made-close-it" className="rounded border border-line bg-subtle/60 px-3 py-2 text-sm dark:border-slate-700">This is {j.stage}. Close the job to keep what it took.</p>}
      <FieldPack maxCols={2} items={[
        { need: fieldNeed("customer_po", { control: "text", label: "Customer PO" }), node: <Field label="Customer PO"><input className="input" value={po.draft} onChange={(e) => po.setDraft(e.target.value)} onBlur={() => save(po, j.customer_po ?? "", "customer_po")} /></Field> },
        // WRITES-ON-PICK: a date written the moment it is picked
        { need: fieldNeed("due", { control: "date", label: "Due" }), node: <Field label="Due"><input type="date" className="input" value={j.due_date ?? ""} onChange={(e) => update.mutate({ due_date: e.target.value || null })} /></Field> },
      ]} />
      <Section title="Estimated and actual"><ComparisonView c={j.comparison} currency={j.currency} /></Section>
      {profit !== null && <p data-testid="job-profit" className="text-sm text-content dark:text-mortar-100">{profit >= 0 ? "Made" : "Lost"} {money(Math.abs(profit), j.currency)} on this job{j.plan.service_cost > 0 ? ", with outside services at their estimated cost" : ""}{j.comparison.not_priced?.length ? `, not counting the time on ${j.comparison.not_priced.join(", ")}` : ""}.</p>}
      <Field label="Notes"><textarea rows={3} className="input" value={notes.draft} onChange={(e) => notes.setDraft(e.target.value)} onBlur={() => save(notes, j.notes ?? "", "notes")} /></Field>
      <CustomFieldsPanel entityKind="estimates:job" entityId={j.id} values={j.metadata} onCommit={(name, value) => update.mutate({ metadata: { [name]: value } })} />
      <ContributedDetailPanels target="estimates:job" ctx={{ slug: api.slug, entityId: j.id, entityTitle: `${j.number} ${j.part_name}` }} />
      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3 dark:border-slate-700">
        {j.status === "open" && <button type="button" disabled={busy} onClick={() => setClosing(true)} className={primary}>Close the job</button>}
        {j.status === "closed" && <button type="button" disabled={busy} onClick={() => next.mutate()} className={primary}>Estimate this part again</button>}
        {j.status === "closed" && <button type="button" disabled={busy} onClick={() => reopen.mutate()} className={secondary}>Reopen</button>}
        <span className="flex-1" />
        {j.status === "open" && <button type="button" disabled={busy} className={secondary} onClick={async () => { if (await confirm({ title: `Cancel ${j.number}?`, message: "It leaves the schedule. Its order in Sales stays as it is.", confirmLabel: "Cancel the job", destructive: true })) cancel.mutate(); }}>Cancel the job</button>}
        {(j.status !== "open" || !j.build_id) && <button type="button" disabled={busy} className="px-3 py-2 text-sm text-red-700 hover:underline dark:text-red-300" onClick={async () => { if (await confirm({ title: `Delete ${j.number}?`, message: "The job and what it took are removed.", confirmLabel: "Delete", destructive: true })) remove.mutate(); }}>Delete</button>}
      </div>
      {closing && <CloseJob api={api} j={j} onClose={() => setClosing(false)} onDone={() => { setClosing(false); refresh(); }} />}
    </div>
  );
}

/** An accepted job still off the floor: the button for whoever may release it, and who may for the rest. */
function ReleaseRun({ j, run, refresh }: { j: Job; run: NonNullable<Job["run"]>; refresh: () => void }) {
  const may = useCan("builds:release-job");
  const toast = useToast();
  // PRESS-ARGS: the plan is the only argument a release needs, and it is this job's own.
  const press = useRunAction();
  const release = useMutation({
    mutationFn: async () => {
      const out = await press({ actionId: "builds:release-job", entityKind: "builds:build", entityId: run.build_id, args: { plan: run.planned_id } });
      const r = (out.result ?? {}) as { ok?: boolean; error?: string; summary?: string };
      if (!out.ok || r.ok === false) throw new Error(r.error ?? "It could not be released. Try again.");
      return r.summary ?? `${j.number} is on the floor.`;
    },
    onSuccess: (said) => toast.success(said),
    onError: (e) => { toast.error(errorSentence(e)); },
    onSettled: refresh,
  });
  return (
    <div role="status" data-testid="release-run" className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-subtle/60 px-3 py-2 text-sm dark:border-slate-700">
      <span className="min-w-0 flex-1 basis-56">Not on the floor yet, so nobody can start it.
        {run.stopped && <span data-testid="run-stopped" className="block text-red-800 dark:text-red-200">{run.stopped.on ? `${run.stopped.on.title}: ` : ""}{run.stopped.sentence}{run.stopped.url && <> <Link className="underline" to={run.stopped.url}>Open the hold</Link></>}</span>}
        {run.own_plan?.differs && <PlanBesideRevision plan={run.own_plan} />}
        {may === false && run.who_may_release && <span className="block text-muted">Who can release it: {run.who_may_release}</span>}
      </span>
      {may && <button type="button" disabled={release.isPending || !!run.stopped} onClick={() => release.mutate()} className={`${primary} min-h-11`}>Release to the floor</button>}
    </div>
  );
}

/** The part is kept by revision and this estimate planned other steps: both, before anybody releases it. */
function PlanBesideRevision({ plan }: { plan: OwnPlan }) {
  const list = (title: string, lines: OwnPlan["planned"]) => (
    <span className="block min-w-0">
      <strong className="block font-medium">{title}</strong>
      {lines.length === 0 && <span className="block">No steps</span>}
      {lines.map((l, i) => <span key={i} className="block break-words">{i + 1}. {[l.name, l.work_centre, l.minutes == null ? null : duration(l.minutes)].filter(Boolean).join(" · ")}</span>)}
    </span>
  );
  return (
    <span data-testid="plan-differs" className="my-2 block space-y-2 text-amber-800 dark:text-amber-200">
      <span className="block">This estimate planned other steps than revision {plan.rev}. The job is made to revision {plan.rev}.</span>
      <span className="grid grid-cols-1 gap-3 sm:grid-cols-2">{list("This estimate", plan.planned)}{list(`Revision ${plan.rev}`, plan.recipe)}</span>
    </span>
  );
}

function CloseJob({ api, j, onClose, onDone }: { api: EstimatesApi; j: Job; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const uncounted = j.comparison.materials.filter((m) => !m.actual);
  const [used, setUsed] = useState<Record<string, number>>({});
  const close = useMutation({
    mutationFn: () => api.closeJob(j.id, Object.entries(used).map(([id, quantity]) => ({ id, quantity }))),
    onSuccess: () => { toast.success(`${j.number} is closed.`); onDone(); },
  });
  const unlogged = j.comparison.steps.filter((s) => !s.actual && s.status !== "skipped").map((s) => s.name);
  return (
    <Modal open onClose={onClose} title={`Close ${j.number}`}>
      <div className="space-y-3">
        {unlogged.length > 0 && <p className="text-sm text-amber-700 dark:text-amber-300">No time is logged on {unlogged.join(", ")}. The next estimate keeps the estimated time for {unlogged.length === 1 ? "it" : "them"}.</p>}
        {uncounted.length > 0 && <p className="text-sm text-muted">How much did it really use? Leave a line empty when you do not know.</p>}
        {uncounted.map((m) => (
          <Field key={m.id} label={`${m.name}${m.unit ? `, ${m.unit}` : ""}`} hint={`Estimated ${amount(m.estimated.quantity)}`}>
            <NumberField className="input" min={0} value={used[m.id] ?? null} onChange={(n) => setUsed((x) => ({ ...x, [m.id]: n }))} onClear={() => setUsed(({ [m.id]: _gone, ...rest }) => rest)} label={`${m.name} used`} />
          </Field>
        ))}
        {close.isError && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{errorSentence(close.error)}</p>}
        <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className={secondary}>Not yet</button><button type="button" disabled={close.isPending} onClick={() => close.mutate()} className={primary}>{close.isPending ? "Closing…" : "Close the job"}</button></div>
      </div>
    </Modal>
  );
}
