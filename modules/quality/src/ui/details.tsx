// One inspection, hold or report, open.

import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { editOf, EntityActionsBar, errorSentence, QueryError, RecordFormModal, useToast } from "@cobblr/platform-web";
import type { JudgedReading } from "../rules.js";
import { QualityApiError, type HoldRow, type InspectionRow, type NcrDetail, type PlanRow, type QualityApi, type TemplateRow } from "./api.js";
import { Badge, button, day, input, limitsOf, RecordExtras, samplingWords } from "./shared.js";

const retry = (failures: number, e: unknown) => !(e instanceof QualityApiError && e.status < 500) && failures < 2;

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  if (children === null || children === undefined || children === "") return null;
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="break-words text-sm text-content dark:text-mortar-100">{children}</dd>
    </div>
  );
}

function Subject({ to, title }: { to?: string | null; title: string | null }) {
  return to ? <Link className="text-accent underline" to={to}>{title}</Link> : <>{title}</>;
}

/** The modal around any of the three, with its loading, missing and failed states. */
function Shell<T>({ what, query, onClose, title, children }: { what: string; query: { data?: T; error: unknown; isError: boolean; refetch: () => unknown }; onClose: () => void; title: (d: T) => string; children: (d: T) => React.ReactNode }) {
  const missing = query.error instanceof QualityApiError && query.error.status < 500;
  return (
    <RecordFormModal open onClose={onClose} title={query.data ? title(query.data) : what}>
      {query.data ? <div className="space-y-4">{children(query.data)}</div> : missing ? <p className="text-sm text-muted">It is not here any more, or the address is wrong.</p> : query.isError ? <QueryError what={`this ${what.toLowerCase()}`} onRetry={() => void query.refetch()} /> : <p className="text-sm text-muted">Loading…</p>}
    </RecordFormModal>
  );
}

const readingText = (r: JudgedReading) => (r.values ? r.values.join(", ") : typeof r.value === "boolean" ? (r.value ? "pass" : "fail") : String(r.value ?? ""));

export function InspectionDetail({ api, id, onClose }: { api: QualityApi; id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ["quality", api.slug, "inspection", id], queryFn: () => api.inspection(id), retry });
  return (
    <Shell<InspectionRow> what="Inspection" query={q} onClose={onClose} title={(d) => `${d.name} ${d.plan_name}`}>
      {(d) => (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={d.result === "pass" ? "good" : "bad"}>{d.result === "pass" ? "Passed" : "Failed"}</Badge>
            {d.reinspection && <Badge tone="plain">Checked again</Badge>}
            {d.ncr_id && <Link className="text-sm text-accent underline" to={`/quality/ncrs/${d.ncr_id}`}>Open the report</Link>}
          </div>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Fact label="Checked"><Subject to={d.subject_url} title={d.subject_title} /></Fact>
            <Fact label="By">{d.inspected_by_name}</Fact>
            <Fact label="When">{day(d.created_at)}</Fact>
            <Fact label="Step">{d.step}</Fact>
            <Fact label="Lot">{d.lot}</Fact>
            <Fact label="Pieces checked">{d.lot_size ? `${d.sample_size} of ${d.lot_size}` : d.sample_size}</Fact>
          </dl>
          <ul className="divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700">
            {d.results.map((r, i) => {
              const c = d.characteristics.find((x) => x.key === r.key);
              return (
                <li key={i} className="flex items-start justify-between gap-3 px-3 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="text-content dark:text-mortar-100">{c?.name ?? r.key}{d.sample_size > 1 ? `, piece ${r.piece}` : ""}: <span className="font-medium">{readingText(r)}{r.values && c?.unit ? ` ${c.unit}` : ""}</span></div>
                    <div className="text-xs text-muted">{c ? limitsOf(c) : ""}{r.gauge?.title ? `. Read with ${r.gauge.title}` : ""}</div>
                    {r.why && <div className="text-xs text-red-700 dark:text-red-400">{r.why}</div>}
                  </div>
                  <Badge tone={r.pass ? "good" : "bad"}>{r.pass ? "Pass" : "Fail"}</Badge>
                </li>
              );
            })}
          </ul>
          {d.notes && <p className="whitespace-pre-wrap text-sm text-content dark:text-mortar-100">{d.notes}</p>}
          <RecordExtras api={api} kind="quality:inspection" id={d.id} title={`${d.name} ${d.plan_name}`} values={d.metadata ?? {}} save={(edit) => api.updateInspection(d.id, edit)} />
        </>
      )}
    </Shell>
  );
}

export function HoldDetail({ api, id, onClose }: { api: QualityApi; id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ["quality", api.slug, "hold", id], queryFn: () => api.hold(id), retry });
  return (
    <Shell<HoldRow> what="Hold" query={q} onClose={onClose} title={(d) => `${d.name} ${d.subject_title}`}>
      {(d) => (
        <>
          {d.status === "held" && <EntityActionsBar entityKind="quality:hold" entityId={d.id} entityLabel={d.name} />}
          <Badge tone={d.status === "held" ? "bad" : "good"}>{d.status === "held" ? "On hold" : "Released"}</Badge>
          <p className="text-sm text-content dark:text-mortar-100">{d.reason}</p>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Fact label="What"><Subject to={d.subject_url} title={d.subject_title} /></Fact>
            <Fact label="How much">{d.lot ? `Lot ${d.lot}` : (d.qty ?? "All of it")}</Fact>
            <Fact label="Placed by">{d.placed_by_name}</Fact>
            <Fact label="Placed">{day(d.created_at)}</Fact>
            <Fact label="Released by">{d.released_by_name}</Fact>
            <Fact label="Released">{d.released_at ? day(d.released_at) : null}</Fact>
            <Fact label="Why">{d.release_note}</Fact>
          </dl>
          {d.status === "held" && !d.acts.includes("start") && <p className="text-sm text-muted">Being reworked: the job's steps may go on. It can't be used or shipped until it passes inspection.</p>}
          {d.ncr_id && <Link className={button} to={`/quality/ncrs/${d.ncr_id}`}>Open its report</Link>}
          <RecordExtras api={api} kind="quality:hold" id={d.id} title={d.name} values={d.metadata ?? {}} save={(edit) => api.updateHold(d.id, edit)} />
        </>
      )}
    </Shell>
  );
}

const SOURCES = { inspection: "A failed inspection", customer_return: "A customer return", manual: "Reported by hand" };
export const ncrState = (d: { status: string; disposition_words: string | null }) => (d.status === "closed" ? "Closed" : d.disposition_words ?? "Needs a decision");

export function NcrDetailView({ api, id, onClose }: { api: QualityApi; id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ["quality", api.slug, "ncr", id], queryFn: () => api.ncr(id), retry });
  return (
    <Shell<NcrDetail> what="Report" query={q} onClose={onClose} title={(d) => `${d.name} ${d.title}`}>
      {(d) => (
        <>
          {d.status !== "closed" && <EntityActionsBar entityKind="quality:ncr" entityId={d.id} entityLabel={d.name} />}
          <Badge tone={d.status === "closed" ? "good" : d.status === "open" ? "bad" : "wait"}>{ncrState(d)}</Badge>
          {d.description && <p className="whitespace-pre-wrap text-sm text-content dark:text-mortar-100">{d.description}</p>}
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Fact label="What"><Subject to={d.subject_url} title={d.subject_title} /></Fact>
            <Fact label="How many">{d.qty}</Fact>
            <Fact label="Lot">{d.lot}</Fact>
            <Fact label="Job">{d.job_no}</Fact>
            <Fact label="Step">{d.step}</Fact>
            <Fact label="From">{SOURCES[d.source]}</Fact>
            <Fact label="Opened">{`${day(d.created_at)}${d.opened_by_name ? `, ${d.opened_by_name}` : ""}`}</Fact>
            <Fact label="Decided by">{d.disposed_by_name}</Fact>
            <Fact label="Decision note">{d.disposition_note}</Fact>
            <Fact label="Closed">{d.closed_at ? `${day(d.closed_at)}${d.closed_by_name ? `, ${d.closed_by_name}` : ""}` : null}</Fact>
          </dl>
          {d.disposition === "rework" && d.holds.some((h) => h.status === "held") && <p className="text-sm text-muted">Waiting for the rework to pass: record an inspection on {d.subject_title} and the hold is released.</p>}
          <Words api={api} ncr={d} />
          {(d.holds.length > 0 || d.inspections.length > 0) && (
            <ul className="divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700">
              {d.inspections.map((i) => <Row key={i.id} to={`/quality/inspections/${i.id}`} name={`${i.name} ${i.plan_name}`} sub={day(i.created_at)} badge={<Badge tone={i.result === "pass" ? "good" : "bad"}>{i.result === "pass" ? "Passed" : "Failed"}</Badge>} />)}
              {d.holds.map((h) => <Row key={h.id} to={`/quality/holds/${h.id}`} name={`${h.name}${h.lot ? ` lot ${h.lot}` : ""}`} sub={h.reason} badge={<Badge tone={h.status === "held" ? "bad" : "good"}>{h.status === "held" ? "On hold" : "Released"}</Badge>} />)}
            </ul>
          )}
          <RecordExtras api={api} kind="quality:ncr" id={d.id} title={`${d.name} ${d.title}`} values={d.metadata ?? {}} save={(edit) => api.updateNcr(d.id, edit)} />
        </>
      )}
    </Shell>
  );
}

export function Row({ to, name, sub, badge }: { to: string; name: string; sub: string; badge: React.ReactNode }) {
  return (
    <li>
      <Link to={to} className="flex min-h-14 items-center justify-between gap-3 px-3 py-2 hover:bg-subtle dark:hover:bg-slate-800">
        <span className="min-w-0">
          <span className="block break-words text-sm font-medium text-content dark:text-mortar-100">{name}</span>
          <span className="block break-words text-xs text-muted">{sub}</span>
        </span>
        {badge}
      </Link>
    </li>
  );
}

/** Cause and corrective action, written while the report is worked on. */
function Words({ api, ncr }: { api: QualityApi; ncr: NcrDetail }) {
  const qc = useQueryClient();
  const toast = useToast();
  // What these two said when they were last read or saved: a save says it, so
  // one from an older tab can't put back a cause somebody rewrote.
  const [opened, setOpened] = useState({ cause: ncr.cause, corrective_action: ncr.corrective_action });
  const [cause, setCause] = useState(ncr.cause ?? "");
  const [fix, setFix] = useState(ncr.corrective_action ?? "");
  const changed = cause !== (opened.cause ?? "") || fix !== (opened.corrective_action ?? "");
  const save = useMutation({
    mutationFn: () => api.updateNcr(ncr.id, editOf(opened, { cause: cause.trim() || null, corrective_action: fix.trim() || null })),
    onSuccess: (now) => {
      setOpened({ cause: now.cause, corrective_action: now.corrective_action });
      toast.success("Saved");
      void qc.invalidateQueries({ queryKey: ["quality", api.slug] });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <label className="block text-sm text-content dark:text-mortar-100">What caused it<input className={input} maxLength={300} value={cause} onChange={(e) => setCause(e.target.value)} placeholder="Gun voltage set too low" /></label>
      <label className="block text-sm text-content dark:text-mortar-100">What changes so it does not happen again<textarea className={input} rows={2} maxLength={2000} value={fix} onChange={(e) => setFix(e.target.value)} /></label>
      {changed && <button type="submit" className={button} disabled={save.isPending}>Save</button>}
    </form>
  );
}

/** A plan for somebody who may read it but not change it. */
export function PlanView({ api, plan, onClose }: { api: QualityApi; plan: PlanRow; onClose: () => void }) {
  return (
    <RecordFormModal open onClose={onClose} title={plan.name}>
      <div className="space-y-4">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Fact label="For">{plan.subject_title ?? "Any item or job"}</Fact>
          <Fact label="Step">{plan.step}</Fact>
          <Fact label="How many to check">{samplingWords(plan.sampling)}</Fact>
        </dl>
        <ul className="divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700">
          {plan.characteristics.map((c) => (
            <li key={c.key} className="px-3 py-2 text-sm">
              <div className="text-content dark:text-mortar-100">{c.name}</div>
              <div className="text-xs text-muted">{[limitsOf(c), c.method].filter(Boolean).join(". ")}</div>
            </li>
          ))}
        </ul>
        <RecordExtras api={api} kind="quality:plan" id={plan.id} title={plan.name} values={plan.metadata ?? {}} />
      </div>
    </RecordFormModal>
  );
}

/** A certificate template for somebody who may not change it. */
export function TemplateView({ api, template: t, onClose }: { api: QualityApi; template: TemplateRow; onClose: () => void }) {
  return (
    <RecordFormModal open onClose={onClose} title={t.name}>
      <div className="space-y-4">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Fact label="Heading">{t.title}</Fact>
          <Fact label="For">{t.customer ?? "Any customer"}</Fact>
          <Fact label="Specification">{t.spec}</Fact>
          <Fact label="Signer's title">{t.signer_title}</Fact>
        </dl>
        <p className="whitespace-pre-wrap text-sm text-content dark:text-mortar-100">{t.statement}</p>
        <RecordExtras api={api} kind="quality:certificate-template" id={t.id} title={t.name} values={t.metadata ?? {}} />
      </div>
    </RecordFormModal>
  );
}
