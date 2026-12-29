// One operation of a job: start, stop, report, and what to do when it cannot go on.
import { FieldPack, NumberField, offerUndo, SegmentedChoice, useConfirm, useRunAction, useToast, errorSentence } from "@cobblr/platform-web";
import { countOf } from "@cobblr/platform-contract/plural";
import { randomId } from "@cobblr/platform-contract/random-id";
import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Ban, Pause, Play, Scissors, SkipForward } from "lucide-react";
import type { BuildsApi, FloorWorker, Job, JobOperation } from "../api.js";
import { cell, countsText, Field, INPUT, minutesText, PRIMARY, SECONDARY, StateChip, StopNote, useFloorWrite, whoIsOn } from "./parts.js";

type Sheet = "report" | "block" | "skip" | "split" | null;

export function OperationPanel({ api, job, op, worker, refresh, onSplit, onReported }: {
  api: BuildsApi;
  job: Job;
  op: JobOperation;
  worker: FloorWorker | null;
  refresh: () => void;
  /** Open the portion a split made. */
  onSplit?: (id: string) => void;
  onReported?: () => void;
}) {
  const [sheet, setSheet] = useState<Sheet>(null);
  const as = worker ? { worker_id: worker.id, worker_session: worker.worker_session } : {};
  const start = useFloorWrite((kind: "labor" | "setup") => api.startOperation(job.id, op.id, { ...as, kind }), refresh, () => `Started ${op.name}.`);
  const pause = useFloorWrite(() => api.pauseOperation(job.id, op.id, as), refresh, () => `Stopped your time on ${op.name}.`);
  const change = useFloorWrite((v: { change: "unblock" | "reopen" }) => api.changeOperation(job.id, op.id, { ...as, ...v }), refresh, (_r, v) => (v.change === "unblock" ? `${op.name} is cleared.` : `${op.name} is back in the routing.`));
  const stop = job.stopped ?? null;
  const busy = start.isPending || pause.isPending || change.isPending;
  const open = job.status === "planned";
  const held = !!op.blocked_by && /^[a-z][a-z0-9-]*:/.test(op.blocked_by);
  const working = worker ? op.working.some((w) => w.worker_id === worker.id) : op.working.some((w) => !w.worker_id);
  const live = op.status !== "done" && op.status !== "skipped" && op.status !== "blocked";

  return (
    <div className="space-y-3" data-testid="operation-panel">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex-1 min-w-0 text-lg font-semibold text-content dark:text-mortar-100 [overflow-wrap:anywhere]">{op.name}</h3>
        <StateChip op={op} stop={stop} />
      </div>
      <p className="text-sm text-muted">{[op.work_centre, countsText(op), op.required_skill ? `needs ${op.required_skill}` : null].filter(Boolean).join(" · ")}</p>
      {op.state_reason && (op.status === "blocked" || op.status === "paused" || op.status === "skipped") && <p className="text-sm text-content dark:text-mortar-100">{op.state_reason}</p>}
      {op.description && <p className="whitespace-pre-wrap text-sm text-content dark:text-mortar-100">{op.description}</p>}
      {op.working.length > 0 && <p className="text-sm text-muted">On it now: {whoIsOn(op)}</p>}
      {op.status === "waiting" && <p className="text-sm text-muted">Nothing has reached this operation yet.</p>}

      {open && live && stop && <StopNote stop={stop} />}
      {open && live && (
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
          {working
            ? <button type="button" className={SECONDARY} disabled={busy} onClick={() => pause.mutate(undefined)}><Pause size={16} /> Stop</button>
            : <button type="button" className={PRIMARY} disabled={busy || !!stop?.start} onClick={() => start.mutate("labor")}><Play size={16} /> Start</button>}
          <button type="button" className={working ? PRIMARY : SECONDARY} disabled={busy || !!stop?.report || (!!stop?.start && !working && op.minutes <= 0)} onClick={() => setSheet(sheet === "report" ? null : "report")}>Report pieces</button>
          {!working && op.setup_minutes > 0 && op.good + op.scrap === 0 && <button type="button" className={SECONDARY} disabled={busy || !!stop?.start} onClick={() => start.mutate("setup")}>Start setup ({minutesText(op.setup_minutes)})</button>}
        </div>
      )}
      {sheet === "report" && <ReportForm api={api} job={job} op={op} as={as} refresh={refresh} onDone={() => { setSheet(null); onReported?.(); }} />}

      {open && (
        <div className="flex flex-wrap gap-2">
          {op.status === "blocked" && !held && <button type="button" className={PRIMARY} disabled={busy} onClick={() => change.mutate({ change: "unblock" })}>It can go on</button>}
          {op.status === "blocked" && held && <p className="text-sm text-muted">A hold on another record stops this. It goes on when that hold is released.</p>}
          {op.status === "skipped" && <button type="button" className={SECONDARY} disabled={busy} onClick={() => change.mutate({ change: "reopen" })}>Put it back</button>}
          {live && <button type="button" className={SECONDARY} onClick={() => setSheet(sheet === "block" ? null : "block")}><Ban size={15} /> Blocked</button>}
          {op.available > 0 && op.status !== "skipped" && <button type="button" className={SECONDARY} onClick={() => setSheet(sheet === "split" ? null : "split")}><Scissors size={15} /> Split off</button>}
          {live && <button type="button" className={SECONDARY} onClick={() => setSheet(sheet === "skip" ? null : "skip")}><SkipForward size={15} /> Skip</button>}
        </div>
      )}
      {(sheet === "block" || sheet === "skip") && <ReasonForm key={sheet} what={sheet} api={api} job={job} op={op} as={as} refresh={refresh} onDone={() => setSheet(null)} />}
      {sheet === "split" && <SplitForm api={api} job={job} op={op} as={as} refresh={refresh} onDone={(id) => { setSheet(null); onSplit?.(id); }} />}
    </div>
  );
}

type FormProps = { api: BuildsApi; job: Job; op: JobOperation; as: { worker_id?: string; worker_session?: string }; refresh: () => void };

function ReportForm({ api, job, op, as, refresh, onDone }: FormProps & { onDone: () => void }) {
  const [good, setGood] = useState(op.available);
  const [scrap, setScrap] = useState(0);
  const [rework, setRework] = useState(0);
  const [reason, setReason] = useState("");
  // One key a form: a press that timed out and is pressed again counts once.
  const key = useRef(randomId());
  const toast = useToast();
  // PRESS-ARGS: it runs the step the report handed back, with the rows it wrote.
  const run = useRunAction();
  const report = useMutation({
    mutationFn: () => api.reportOperation(job.id, op.id, { ...as, good, scrap, rework, reason: reason.trim() || undefined, request_key: key.current }),
    onSuccess: (r) => {
      const said = [good ? `${good} good` : null, scrap ? `${scrap} scrap` : null, rework ? `${rework} to rework` : null].filter(Boolean).join(", ");
      const words = r.job.status === "done" ? `${op.name}: ${said}. ${job.job_no} is done.` : `${op.name}: ${said}.`;
      const undo = { action_id: "builds:take-back-report", args: { report: r.report, ...as }, entity_kind: "builds:job", entity_id: job.id };
      const back = async (b: Parameters<typeof run>[0]) => { const out = await run(b, { undo: "is-undo" }); refresh(); return out; };
      if (r.repeated || !offerUndo(toast, back, { undo, result: null }, { entityKind: "builds:job", entityId: job.id }, words)) toast.success(words);
      onDone();
    },
    onError: (e) => toast.error(errorSentence(e)),
    onSettled: refresh,
  });
  const needsWhy = scrap > 0 || rework > 0;
  return (
    <form className="space-y-3 rounded-lg border border-line dark:border-slate-700 p-3" onSubmit={(e) => { e.preventDefault(); report.mutate(); }}>
      <FieldPack items={[
            cell("Good", "number", <Field label="Good"><NumberField label="Good" min={0} value={good} onChange={setGood} className={INPUT} /></Field>),
            cell("Scrap", "number", <Field label="Scrap"><NumberField label="Scrap" min={0} value={scrap} onChange={(n) => { setScrap(n); setGood((g) => Math.min(g, Math.max(0, op.available - n - rework))); }} className={INPUT} /></Field>),
            cell("Needs rework", "number", <Field label="Needs rework"><NumberField label="Needs rework" min={0} value={rework} onChange={(n) => { setRework(n); setGood((g) => Math.min(g, Math.max(0, op.available - n - scrap))); }} className={INPUT} /></Field>),
          ]} />
      {needsWhy && <Field label="Why"><input value={reason} onChange={(e) => setReason(e.target.value)} className={INPUT} /></Field>}
      {rework > 0 && <p className="text-xs text-muted">Reworked pieces stay at this operation until they are reported good or scrap. To send them back or give them a step of their own, split them off.</p>}
      <button type="submit" className={`${PRIMARY} w-full sm:w-auto`} disabled={report.isPending || good + scrap + rework <= 0 || (needsWhy && !reason.trim())}>Save the count</button>
    </form>
  );
}

function ReasonForm({ what, api, job, op, as, refresh, onDone }: FormProps & { what: "block" | "skip"; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const save = useFloorWrite(() => api.changeOperation(job.id, op.id, { ...as, change: what, reason: reason.trim() }), refresh, () => { onDone(); return what === "block" ? `${op.name} is blocked.` : `${op.name} is skipped.`; });
  return (
    <form className="space-y-3 rounded-lg border border-line dark:border-slate-700 p-3" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
      <Field label={what === "block" ? "What is stopping it?" : "Why is it skipped?"}><input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder={what === "block" ? "Out of powder" : "Not needed for this part"} className={INPUT} /></Field>
      <button type="submit" className={PRIMARY} disabled={!reason.trim() || save.isPending}>{what === "block" ? "Block it" : "Skip it"}</button>
    </form>
  );
}

function SplitForm({ api, job, op, as, refresh, onDone }: FormProps & { onDone: (id: string) => void }) {
  const [qty, setQty] = useState(1);
  const [way, setWay] = useState<"ahead" | "rework">("ahead");
  const [step, setStep] = useState("");
  const [back, setBack] = useState("");
  const [reason, setReason] = useState("");
  const earlier = job.operations.slice(0, job.operations.indexOf(op)).filter((o) => o.status !== "skipped");
  const split = useFloorWrite(
    () => api.splitJob(job.id, { ...as, operation: op.id, qty, reason: reason.trim() || undefined, ...(way === "rework" ? { rework_step: step.trim() || undefined, back_to: back || undefined } : {}) }),
    refresh,
    (r) => { onDone(r.portion.id); return `${r.portion.job_no} carries ${countOf(r.portion.qty, "piece")} on by itself.`; },
  );
  return (
    <form className="space-y-3 rounded-lg border border-line dark:border-slate-700 p-3" onSubmit={(e) => { e.preventDefault(); split.mutate(undefined); }}>
      <SegmentedChoice label="Why split them off" value={way} onChange={setWay} options={[{ value: "ahead", label: "Send ahead" }, { value: "rework", label: "Send for rework" }]} />
      <Field label={`How many of the ${op.available} here`}><NumberField label="How many" min={0} max={op.available} value={qty} onChange={setQty} className={INPUT} /></Field>
      {way === "rework" && <>
        <Field label="Extra step first (optional)"><input value={step} onChange={(e) => setStep(e.target.value)} placeholder="Strip" className={INPUT} /></Field>
        {earlier.length > 0 && <Field label="Then go back to"><select value={back} onChange={(e) => setBack(e.target.value)} className={INPUT}><option value="">{op.name}, where they are</option>{earlier.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>}
      </>}
      <Field label="Why (optional)"><input value={reason} onChange={(e) => setReason(e.target.value)} className={INPUT} /></Field>
      <button type="submit" className={PRIMARY} disabled={!(qty > 0) || split.isPending || (way === "rework" && !step.trim() && !back)}>Split off {qty}</button>
    </form>
  );
}

/** Close a job with fewer than were ordered, saying why. */
export function CloseShort({ api, job, worker, refresh }: { api: BuildsApi; job: Job; worker: FloorWorker | null; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const confirm = useConfirm();
  const close = useFloorWrite(() => api.closeJobShort(job.id, { ...(worker ? { worker_id: worker.id, worker_session: worker.worker_session } : {}), reason: reason.trim() }), refresh, (r) => { setOpen(false); return `${r.job_no} is closed with ${r.made} of ${r.qty} made.`; });
  if (!open) return <button type="button" className={SECONDARY} onClick={() => setOpen(true)}>Close short</button>;
  return (
    <form className="w-full space-y-3 rounded-lg border border-line dark:border-slate-700 p-3" onSubmit={async (e) => {
      e.preventDefault();
      if (await confirm({ title: `Close ${job.job_no} with ${job.made} of ${job.qty} made?`, message: "It cannot be opened again. What was made stays counted.", confirmLabel: "Close it", destructive: true })) close.mutate(undefined);
    }}>
      <Field label="Why it closes with fewer"><input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} className={INPUT} /></Field>
      <div className="flex gap-2"><button type="submit" className={PRIMARY} disabled={!reason.trim() || close.isPending}>Close short</button><button type="button" className={SECONDARY} onClick={() => setOpen(false)}>Cancel</button></div>
    </form>
  );
}
