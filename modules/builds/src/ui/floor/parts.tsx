// What every floor screen shares: the look, the state chip, and who is working.
import { errorSentence, fieldNeed, Modal, SecretInput, useToast } from "@cobblr/platform-web";
import { dayLabel } from "@cobblr/platform-contract/day";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { BadgeCheck, UserRound } from "lucide-react";
import { Link } from "react-router-dom";
import type { BuildsApi, FloorWorker, Job, JobOperation, JobStop, OwnPlan } from "../api.js";

export const INPUT = "w-full min-h-11 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-base sm:text-sm";
export const PRIMARY = "min-h-11 inline-flex items-center justify-center gap-1.5 rounded bg-cobble-600 px-4 text-sm font-medium text-white hover:bg-cobble-700 disabled:opacity-50";
export const SECONDARY = "min-h-11 inline-flex items-center justify-center gap-1.5 rounded border border-line dark:border-slate-600 px-3 text-sm text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 disabled:opacity-50";
export const CARD = "rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-3";

export const minutesText = (m: number): string => (m >= 60 ? `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, "0")}m` : `${Math.round(m)}m`);
export const dueText = (day: string): string => `due ${dayLabel(day, { month: "short", day: "numeric" })}`;

const STATES: Record<JobOperation["status"], { says: string; look: string }> = {
  waiting: { says: "Waiting", look: "bg-subtle dark:bg-slate-800 text-muted" },
  ready: { says: "Ready", look: "bg-blue-50 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200" },
  doing: { says: "In progress", look: "bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200" },
  paused: { says: "Paused", look: "bg-subtle dark:bg-slate-800 text-content dark:text-mortar-100" },
  blocked: { says: "Blocked", look: "bg-red-50 dark:bg-red-900/30 text-red-800 dark:text-red-200" },
  done: { says: "Done", look: "bg-green-50 dark:bg-green-900/30 text-green-800 dark:text-green-200" },
  skipped: { says: "Skipped", look: "bg-subtle dark:bg-slate-800 text-muted" },
};
export const stateWord = (s: JobOperation["status"]): string => STATES[s].says;

/** Where an operation is. One that would start but for a hold says so, never "Ready". */
export function StateChip({ op, stop }: { op: JobOperation; stop?: JobStop | null }) {
  const s = stop && (op.status === "ready" || op.status === "paused" || op.status === "waiting") ? { says: "On hold", look: STATES.blocked.look } : STATES[op.status];
  return <span data-testid="operation-state" className={`inline-flex shrink-0 items-center rounded px-2 py-0.5 text-xs font-medium ${s.look}`}>{s.says}</span>;
}

/** "SO-1004: On hold (HOLD-0004): deposit not paid.", in one line for a row that is itself a link. */
export const stopText = (s: JobStop): string => (s.on ? `${s.on.title}: ${s.sentence}` : s.sentence);

/** What stops a job, who lifts it, and the way to it. */
export function StopNote({ stop }: { stop: JobStop }) {
  const link = "inline-flex min-h-11 items-center text-accent hover:underline";
  return (
    <div role="status" data-testid="job-stopped" className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-800 dark:bg-red-900/30 dark:text-red-100">
      <p className="[overflow-wrap:anywhere]">{stopText(stop)}</p>
      {stop.cleared_by && <p>Who can release it: {stop.cleared_by}</p>}
      {(stop.url || stop.on?.url) && <p className="flex flex-wrap gap-x-4">{stop.url && <Link className={link} to={stop.url}>Open the hold</Link>}{stop.on?.url && <Link className={link} to={stop.on.url}>Open {stop.on.title}</Link>}</p>}
    </div>
  );
}

/** A job made to a revision whose estimate planned other steps: both, side by side, before anybody releases it. */
export function PlanBesideRevision({ plan }: { plan: OwnPlan | null }) {
  if (!plan?.differs) return null;
  const list = (title: string, lines: OwnPlan["planned"]) => (
    <div className="min-w-0">
      <p className="font-medium">{title}</p>
      {lines.length === 0 && <p>No steps</p>}
      <ol className="list-decimal pl-5">{lines.map((l, i) => <li key={i} className="[overflow-wrap:anywhere]">{[l.name, l.work_centre, l.minutes == null ? null : minutesText(l.minutes)].filter(Boolean).join(" · ")}</li>)}</ol>
    </div>
  );
  return (
    <div role="status" data-testid="plan-differs" className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-100">
      <p>The estimate planned other steps than revision {plan.rev}. The job is made to revision {plan.rev}.</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{list("The estimate", plan.planned)}{list(`Revision ${plan.rev}`, plan.recipe)}</div>
    </div>
  );
}

export const whoIsOn = (op: JobOperation): string => op.working.map((w) => w.name ?? w.worker_name ?? "someone signed in").join(", ");

/** "20 good · 2 scrap · 28 here": what an operation has done and has in front of it. */
export function countsText(op: JobOperation): string {
  return [
    op.good ? `${op.good} good` : null,
    op.scrap ? `${op.scrap} scrap` : null,
    op.rework ? `${op.rework} reworked` : null,
    op.split ? `${op.split} split off` : null,
    op.status === "done" || op.status === "skipped" ? null : `${op.available} here`,
    op.minutes ? minutesText(op.minutes) : null,
  ].filter(Boolean).join(" · ");
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block space-y-1"><span className="text-xs text-muted">{label}</span>{children}</label>;
}

/** One field in a FieldPack: what it needs, and the field itself. */
export const cell = (label: string, control: "text" | "number" | "date", node: ReactNode) => ({ need: fieldNeed(label, { control, label }), node });

/** The job and operation a traveler's code opens, or null for any other code. */
export function travelerCode(raw: string): { job: string; op: string | null } | null {
  const m = /\/builds\/jobs\/([0-9a-f-]{36})(?:\?(.*))?$/i.exec(raw.trim());
  return m ? { job: m[1]!, op: new URLSearchParams(m[2] ?? "").get("op") } : null;
}

const keyOf = (slug: string) => `cobblr.floor.worker.${slug}`;

/** The worker signed in at this screen. Kept for this tab only; a shared
 *  station also signs them out after `idleMs` with nobody touching it. */
export function useFloorWorker(slug: string, idleMs?: number): [FloorWorker | null, (w: FloorWorker | null) => void] {
  const [worker, setWorker] = useState<FloorWorker | null>(() => {
    try { return JSON.parse(sessionStorage.getItem(keyOf(slug)) ?? "null") as FloorWorker | null; } catch { return null; }
  });
  const set = useCallback((w: FloorWorker | null) => {
    try { if (w) sessionStorage.setItem(keyOf(slug), JSON.stringify(w)); else sessionStorage.removeItem(keyOf(slug)); } catch { /* a private window may refuse storage */ }
    setWorker(w);
  }, [slug]);
  useEffect(() => {
    if (!worker || !idleMs) return;
    let timer = window.setTimeout(() => set(null), idleMs);
    const again = () => { window.clearTimeout(timer); timer = window.setTimeout(() => set(null), idleMs); };
    const events = ["pointerdown", "keydown"] as const;
    for (const e of events) window.addEventListener(e, again);
    return () => { window.clearTimeout(timer); for (const e of events) window.removeEventListener(e, again); };
  }, [worker, idleMs, set]);
  return [worker, set];
}

/** Sign in with a badge, or an employee number and PIN. */
export function SignIn({ api, onWorker, onTraveler, camera }: { api: BuildsApi; onWorker: (w: FloorWorker) => void; onTraveler?: (t: { job: string; op: string | null }) => void; camera?: (onCode: (code: string) => void, onClose: () => void) => ReactNode }) {
  const [code, setCode] = useState("");
  const [byNumber, setByNumber] = useState(false);
  const [employee, setEmployee] = useState("");
  const [pin, setPin] = useState("");
  const [looking, setLooking] = useState(false);
  const identify = useMutation({
    mutationFn: (v: { badge?: string; employee_no?: string; pin?: string }) => api.identify(v),
    onSuccess: (w) => { setPin(""); setEmployee(""); setByNumber(false); onWorker(w); },
    onSettled: () => { setCode(""); setPin(""); },
  });
  const take = (raw: string) => {
    const t = travelerCode(raw);
    if (t && onTraveler) { setCode(""); identify.reset(); onTraveler(t); return; }
    if (raw.trim()) identify.mutate({ badge: raw.trim() });
  };
  return (
    <div className="space-y-3">
      {!byNumber ? (
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); take(code); }}>
          <input autoFocus aria-label={onTraveler ? "Scan a badge or a traveler" : "Scan your badge"} placeholder={onTraveler ? "Scan a badge or a traveler" : "Scan your badge"} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" className={`${INPUT} flex-1 basis-48`} />
          <button type="submit" className={PRIMARY} disabled={!code.trim() || identify.isPending}>Go</button>
          {camera && <button type="button" className={SECONDARY} onClick={() => setLooking(true)}>Use camera</button>}
        </form>
      ) : (
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); identify.mutate({ employee_no: employee.trim(), pin }); }}>
          <input autoFocus aria-label="Employee number" placeholder="Employee number" value={employee} onChange={(e) => setEmployee(e.target.value)} autoComplete="off" className={`${INPUT} flex-1 basis-36`} />
          <SecretInput secret what="PIN" aria-label="PIN" placeholder="PIN" inputMode="numeric" value={pin} onChange={(e) => setPin(e.target.value)} autoComplete="off" className={`${INPUT} flex-1 basis-24`} />
          <button type="submit" className={PRIMARY} disabled={!employee.trim() || !pin || identify.isPending}>Sign in</button>
        </form>
      )}
      <button type="button" className="min-h-11 text-sm text-accent hover:underline" onClick={() => { identify.reset(); setByNumber(!byNumber); }}>{byNumber ? "Use a badge" : "No badge? Use your number and PIN"}</button>
      {identify.isError && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{errorSentence(identify.error)}</p>}
      {looking && camera?.((c) => { setLooking(false); take(c); }, () => setLooking(false))}
    </div>
  );
}

/** Whose time and counts these are, and the way to change it. */
export function WorkingAs({ api, worker, setWorker, camera }: { api: BuildsApi; worker: FloorWorker | null; setWorker: (w: FloorWorker | null) => void; camera?: (onCode: (code: string) => void, onClose: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`${CARD} flex flex-wrap items-center gap-2 text-sm`} data-testid="working-as">
      {worker ? <BadgeCheck size={16} className="text-green-700 dark:text-green-300" /> : <UserRound size={16} className="text-muted" />}
      <span className="flex-1 min-w-0 [overflow-wrap:anywhere]">{worker ? <><strong>{worker.name}</strong>{worker.crew ? ` · ${worker.crew}` : ""}</> : "Working under your own login"}</span>
      {worker
        ? <button type="button" className={SECONDARY} onClick={() => setWorker(null)}>Sign out</button>
        : <button type="button" className={SECONDARY} onClick={() => setOpen(true)}>Sign in with a badge</button>}
      {open && <Modal open onClose={() => setOpen(false)} title="Who is working?" size="sm"><SignIn api={api} camera={camera} onWorker={(w) => { setWorker(w); setOpen(false); }} /></Modal>}
    </div>
  );
}

/** Every write on a floor screen: do it, say what happened, read the floor again. */
export function useFloorWrite<V, R = unknown>(run: (v: V) => Promise<R>, refresh: () => void, said?: (r: R, v: V) => string | null) {
  const toast = useToast();
  return useMutation({
    mutationFn: run,
    onSuccess: (r, v) => { const words = said?.(r, v); if (words) toast.success(words); },
    onError: (e) => toast.error(errorSentence(e)),
    onSettled: refresh,
  });
}

export const nextUp = (job: Job): JobOperation | undefined => job.operations.find((o) => o.status !== "done" && o.status !== "skipped");
