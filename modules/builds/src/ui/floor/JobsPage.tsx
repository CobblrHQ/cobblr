// /builds/jobs: every job on the floor, and the form that puts one there.
import { CollectionHeader, FieldPack, headerButton, NumberField, QueryError, RecordFormModal, SearchInput, SegmentedChoice, useCreateDraft, CreateDraftNote, useListSearch, useCan, usePageTitle } from "@cobblr/platform-web";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Plus, Trash2 } from "lucide-react";
import { poText } from "@cobblr/platform-contract/po-text";
import type { BuildsApi, Job, ReadyToRelease } from "../api.js";
import { CARD, cell, dueText, Field, INPUT, nextUp, PlanBesideRevision, PRIMARY, SECONDARY, stateWord, StopNote, stopText, useFloorWrite } from "./parts.js";

export function JobsPage({ api, slug }: { api: BuildsApi; slug: string }) {
  usePageTitle("Jobs");
  const [status, setStatus] = useState<"open" | "closed">("open");
  const [q, setQ] = useListSearch("q");
  const [offset, setOffset] = useState(0);
  const [adding, setAdding] = useState(false);
  const jobs = useQuery({ queryKey: ["builds-jobs", slug, status, q, offset], queryFn: () => api.listJobs({ status, q, offset }), placeholderData: keepPreviousData });
  const items = jobs.data?.items ?? [];
  const ready = status === "open" ? jobs.data?.ready_to_release ?? [] : [];
  return (
    <div className="max-w-4xl space-y-4">
      <CollectionHeader
        title="jobs"
        kind="builds:job"
        exportQuery={q}
        nav={<><Link to="/builds/floor">Floor</Link> · <Link to="/builds">Builds</Link></>}
        filters={<SegmentedChoice label="Which jobs" value={status} onChange={(v) => { setStatus(v); setOffset(0); }} options={[{ value: "open", label: "Open" }, { value: "closed", label: "Closed" }]} />}
        search={<SearchInput value={q} onChange={(v) => { setQ(v); setOffset(0); }} placeholder="Job, part or customer" /* vocab-lint-ok: job, part and customer name the fields searched, not a workspace word */ />}
        actions={<button type="button" className={headerButton("primary")} onClick={() => setAdding(true)}><Plus size={14} /> New job</button>}
      />
      {jobs.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {jobs.isError && <QueryError what="the jobs" onRetry={() => void jobs.refetch()} />}
      {ready.length > 0 && <Waiting api={api} rows={ready} />}
      {jobs.data && items.length === 0 && !ready.length && <p className="text-sm italic text-muted">{q ? "No job matches that." : status === "open" ? "No job is open. Make one here, or release a planned build from the production schedule." : "No job is closed yet."}</p>}
      {ready.length > 0 && items.length > 0 && <h2 className="text-sm font-semibold text-content dark:text-mortar-100">On the floor</h2>}
      <ul className="space-y-2">{items.map((j) => <JobRow key={j.id} job={j} />)}</ul>
      {jobs.data && (offset > 0 || !jobs.data.complete) && (
        <div className="flex gap-2">
          <button type="button" className={SECONDARY} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Earlier</button>
          <button type="button" className={SECONDARY} disabled={jobs.data.complete} onClick={() => setOffset(offset + 50)}>More</button>
        </div>
      )}
      {adding && <NewJob api={api} slug={slug} onClose={() => setAdding(false)} />}
    </div>
  );
}

/** Accepted work nobody has put on the floor yet, with the button for whoever may. */
function Waiting({ api, rows }: { api: BuildsApi; rows: readonly ReadyToRelease[] }) {
  const qc = useQueryClient();
  const go = useNavigate();
  const may = useCan("builds:release-job");
  const release = useFloorWrite(
    (r: ReadyToRelease) => api.releasePlan(r.planned_id),
    () => { for (const k of ["builds-jobs", "builds-floor", "builds-schedule"]) void qc.invalidateQueries({ queryKey: [k] }); },
    (j) => { go(`/builds/jobs/${j.id}`); return `${j.job_no} is on the floor.`; },
  );
  return (
    <section className="space-y-2" aria-label="Waiting to be released">
      <h2 className="text-sm font-semibold text-content dark:text-mortar-100">Waiting to be released</h2>
      {may === false && <p className="text-sm text-muted">Who can release them: {rows[0]!.who_may_release}</p>}
      <ul className="space-y-2">{rows.map((r) => (
        <li key={r.planned_id} className={`${CARD} space-y-2`} data-testid="ready-to-release">
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1 basis-48">
              <span className="block text-content dark:text-mortar-100 [overflow-wrap:anywhere]">{r.job_no && <strong>{r.job_no} </strong>}{r.part}</span>
              <span className="block text-sm text-muted">{[r.item_rev ? `Revision ${r.item_rev}` : null, `${r.qty} to make`, r.customer, r.customer_po ? poText(r.customer_po) : null, r.due_date ? dueText(r.due_date) : null].filter(Boolean).join(" · ")}</span>
            </div>
            {may && <button type="button" className={PRIMARY} disabled={release.isPending || !!r.stopped?.start} onClick={() => release.mutate(r)} aria-label={`Release ${r.job_no ?? r.part} to the floor`}>Release</button>}
          </div>
          <PlanBesideRevision plan={r.own_plan} />
          {r.stopped && <StopNote stop={r.stopped} />}
        </li>
      ))}</ul>
    </section>
  );
}

function JobRow({ job }: { job: Job }) {
  const next = nextUp(job);
  return (
    <li>
      <Link to={`/builds/jobs/${job.id}`} className={`${CARD} block hover:border-cobble-400`}>
        <span className="flex flex-wrap items-baseline gap-x-2">
          <strong className="text-content dark:text-mortar-100">{job.job_no}</strong>
          <span className="flex-1 min-w-0 text-content dark:text-mortar-100 [overflow-wrap:anywhere]">{job.part}</span>
          <span className="text-sm tabular-nums text-content dark:text-mortar-100">{job.made} of {job.qty}</span>
        </span>
        <span className="block text-sm text-muted">
          {[job.item_rev ? `Revision ${job.item_rev}` : null, job.customer, job.due_date ? dueText(job.due_date) : null, job.status === "planned" ? (next ? `${next.name}: ${stateWord(next.status).toLowerCase()}` : null) : job.short_reason ? `closed short: ${job.short_reason}` : job.status === "cancelled" ? "cancelled" : "closed"].filter(Boolean).join(" · ")}
        </span>
        {job.stopped && <span className="block text-sm text-red-800 dark:text-red-200 [overflow-wrap:anywhere]">{stopText(job.stopped)}</span>}
      </Link>
    </li>
  );
}

interface Step { key: number; name: string; work_centre: string; setup: number; each: number; skill: string }
const blank = (key: number): Step => ({ key, name: "", work_centre: "", setup: 0, each: 0, skill: "" });

export const emptyJobForm = () => ({ build: "", qty: 1, part: "", customer: "", customer_po: "", due_date: "", spec: "", notes: "", steps: [blank(0)] });

function NewJob({ api, slug, onClose }: { api: BuildsApi; slug: string; onClose: () => void }) {
  const go = useNavigate();
  const qc = useQueryClient();
  const builds = useQuery({ queryKey: ["builds", slug], queryFn: () => api.listBuilds() });
  const floor = useQuery({ queryKey: ["builds-floor", slug, "centres"], queryFn: () => api.floorQueue({ waiting: true }) });
  const [form, setForm] = useState(emptyJobForm);
  const { build, qty, steps, ...f } = form;
  const setBuild = (build: string) => setForm((v) => ({ ...v, build }));
  const setQty = (qty: number) => setForm((v) => ({ ...v, qty }));
  const setSteps = (steps: Step[]) => setForm((v) => ({ ...v, steps }));
  const setF = (fields: typeof f) => setForm((v) => ({ ...v, ...fields }));
  const recipe = useQuery({ queryKey: ["builds-detail", build, 1], queryFn: () => api.getBuild(build), enabled: !!build });
  const routed = (recipe.data?.operations.length ?? 0) > 0;
  const own = !build || (!!recipe.data && !routed);
  const named = steps.filter((s) => s.name.trim());
  const kept = useCreateDraft({
    form: "builds:new-job", slug, token: api.token(),
    values: { form: JSON.stringify(form) }, empty: { form: JSON.stringify(emptyJobForm()) },
    restore: (v) => { if (typeof v.form !== "string") { setForm({ ...emptyJobForm(), ...v }); return; } try { setForm({ ...emptyJobForm(), ...JSON.parse(v.form) }); } catch { setForm(emptyJobForm()); } },
  });
  const save = useFloorWrite(
    () => api.createJob({
      build_id: build || null, qty,
      ...Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim() || null])),
      ...(own ? { operations: named.map((s) => ({ name: s.name.trim(), work_centre: s.work_centre.trim() || null, setup_minutes: s.setup || null, est_minutes: s.each || null, required_skill: s.skill.trim() || null })) } : {}),
    }),
    () => { void qc.invalidateQueries({ queryKey: ["builds-jobs"] }); void qc.invalidateQueries({ queryKey: ["builds-floor"] }); void qc.invalidateQueries({ queryKey: ["builds-schedule"] }); },
    (r) => { kept.clear(); onClose(); go(`/builds/jobs/${r.job.id}`); return `${r.job.job_no} is on the floor.`; },
  );
  const field = (k: keyof typeof f) => ({ value: f[k], onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }), className: INPUT });
  const step = (key: number, change: Partial<Step>) => setSteps(steps.map((s) => (s.key === key ? { ...s, ...change } : s)));
  return (
    <RecordFormModal open onClose={onClose} title="New job">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
        <CreateDraftNote draft={kept} />
        <Field label="From a build you have"><select value={build} onChange={(e) => setBuild(e.target.value)} className={INPUT}><option value="">None: name the part here</option>{builds.data?.items.filter((b) => !b.metadata?.assembly).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>
        {!build && <Field label="Part"><input {...field("part")} placeholder="Bracket, left" /></Field>}
        <FieldPack items={[
            cell("Quantity", "number", <Field label="Quantity"><NumberField label="Quantity" min={0} value={qty} onChange={setQty} className={INPUT} /></Field>),
            cell("Due", "date", <Field label="Due"><input type="date" {...field("due_date")} /></Field>),
            cell("Customer", "text", <Field label="Customer"><input {...field("customer")} /></Field>),
            cell("Customer's PO", "text", <Field label="Customer's PO"><input {...field("customer_po")} /></Field>),
          ]} />
        <Field label="Specification"><textarea rows={2} {...field("spec")} placeholder="Matte black, 60 to 80 microns" /></Field>
        <Field label="Notes for the floor"><textarea rows={2} {...field("notes")} /></Field>
        {!own && routed && <p className="text-sm text-muted">Operations: {recipe.data!.operations.map((o) => o.name).join(", ")}</p>}
        {own && (
          <fieldset className="space-y-3">
            <legend className="text-sm font-medium text-content dark:text-mortar-100">Operations, in order</legend>
            <datalist id="work-centres">{floor.data?.work_centres.map((c) => <option key={c} value={c} />)}</datalist>
            {steps.map((s, i) => (
              <div key={s.key} className={`${CARD} space-y-2`}>
                <div className="flex items-end gap-2">
                  <div className="flex-1"><Field label={`Operation ${i + 1}`}><input value={s.name} onChange={(e) => step(s.key, { name: e.target.value })} className={INPUT} /></Field></div>
                  {steps.length > 1 && <button type="button" className={SECONDARY} title="Remove this operation" aria-label={`Remove operation ${i + 1}`} onClick={() => setSteps(steps.filter((x) => x.key !== s.key))}><Trash2 size={16} /></button>}
                </div>
                <FieldPack items={[
            cell("Work centre", "text", <Field label="Work centre"><input list="work-centres" value={s.work_centre} onChange={(e) => step(s.key, { work_centre: e.target.value })} className={INPUT} /></Field>),
            cell("Needs the skill", "text", <Field label="Needs the skill"><input value={s.skill} onChange={(e) => step(s.key, { skill: e.target.value })} className={INPUT} /></Field>),
            cell("Setup, minutes", "number", <Field label="Setup, minutes"><NumberField label="Setup, minutes" min={0} value={s.setup} onChange={(n) => step(s.key, { setup: n })} className={INPUT} /></Field>),
            cell("Minutes each", "number", <Field label="Minutes each"><NumberField label="Minutes each" min={0} value={s.each} onChange={(n) => step(s.key, { each: n })} className={INPUT} /></Field>),
          ]} />
              </div>
            ))}
            <button type="button" className={SECONDARY} onClick={() => setSteps([...steps, blank(Math.max(...steps.map((s) => s.key)) + 1)])}><Plus size={15} /> Add an operation</button>
          </fieldset>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className={SECONDARY} onClick={onClose}>Cancel</button>
          <button type="submit" className={PRIMARY} disabled={save.isPending || !(qty > 0) || (!build && !f.part.trim()) || (own && !named.length) || (!!build && !recipe.data)}>Put it on the floor</button>
        </div>
      </form>
    </RecordFormModal>
  );
}
