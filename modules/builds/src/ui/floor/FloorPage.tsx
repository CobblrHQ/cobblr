// /builds/floor: what is next at every work centre, in the order it is due, and
// the same list on a tablet bolted to one of them (/station/work-centre/<name>).
import { CollectionHeader, NumberField, QueryError, useCan, usePageTitle, useStationWakeLock } from "@cobblr/platform-web";
import { countOf } from "@cobblr/platform-contract/plural";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, MonitorSmartphone, SlidersHorizontal } from "lucide-react";
import type { BuildsApi, FloorPolicy, FloorQueue, QueueRow } from "../api.js";
import { OperationPanel } from "./OperationPanel.js";
import { CARD, countsText, dueText, Field, INPUT, minutesText, PRIMARY, SECONDARY, SignIn, StateChip, stopText, useFloorWorker, useFloorWrite, whoIsOn, WorkingAs } from "./parts.js";

type Camera = (onCode: (code: string) => void, onClose: () => void) => ReactNode;
const REFRESH_MS = 15_000;
/** A shared screen signs its worker out after this long untouched. */
export const STATION_IDLE_MS = 3 * 60_000;

export function FloorPage({ api, slug, camera }: { api: BuildsApi; slug: string; camera?: Camera }) {
  usePageTitle("Floor");
  const [centre, setCentre] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [mine, setMine] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [worker, setWorker] = useFloorWorker(slug);
  const maySetRules = useCan("builds:set-floor-rules");
  const rules = useQuery({ queryKey: ["builds-floor-rules", slug], queryFn: () => api.floorRules() });
  const queue = useQuery({
    queryKey: ["builds-floor", slug, centre, waiting, mine ? worker?.id ?? "me" : "", mine ? worker?.worker_session : null],
    queryFn: () => api.floorQueue({ work_centre: centre || undefined, waiting, ...(mine ? { mine: true, worker_id: worker?.id, worker_session: worker?.worker_session } : {}) }),
    refetchInterval: REFRESH_MS, placeholderData: keepPreviousData,
  });
  const centres = queue.data?.work_centres ?? [];
  return (
    <div className="max-w-4xl space-y-4">
      <CollectionHeader title="floor" exportCsv={false} nav={<><Link to="/builds/jobs">Jobs</Link> · <Link to="/builds">Builds</Link></>}
        actions={maySetRules ? <button type="button" className={SECONDARY} aria-expanded={rulesOpen} onClick={() => setRulesOpen(!rulesOpen)}><SlidersHorizontal size={15} /> Floor rules</button> : undefined} />
      {rulesOpen && rules.data && <FloorRules api={api} rules={rules.data} />}
      {rules.data?.workers && <WorkingAs api={api} worker={worker} setWorker={setWorker} camera={camera} />}
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Work centre" value={centre} onChange={(e) => setCentre(e.target.value)} className={`${INPUT} sm:w-56`}>
          <option value="">Every work centre</option>
          {[...new Set([...centres, ...(centre ? [centre] : [])])].map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <label className="inline-flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-100"><input type="checkbox" className="size-5" checked={waiting} onChange={(e) => setWaiting(e.target.checked)} /> Also what is still on its way</label>
        {rules.data?.workers && <label className="inline-flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-100"><input type="checkbox" className="size-5" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Only what {worker ? worker.name : "I"} can do</label>}
        {centre && <Link className={SECONDARY} to={`/station/work-centre/${encodeURIComponent(centre)}`}><MonitorSmartphone size={15} /> Open as a station</Link>}
      </div>
      {!centre && !!queue.data?.load.length && (
        <ul className="flex flex-wrap gap-2" aria-label="Work left at each work centre">
          {queue.data.load.map((l) => <li key={l.work_centre}><button type="button" className={SECONDARY} onClick={() => setCentre(l.work_centre)}>{l.work_centre}<span className="text-muted">{l.minutes ? `${minutesText(l.minutes)} left` : countOf(l.operations, "operation")}</span></button></li>)}
        </ul>
      )}
      {queue.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {queue.isError && <QueryError what="the floor" onRetry={() => void queue.refetch()} />}
      {queue.data && <QueueList queue={queue.data} centre={centre} row={(r) => <Link to={`/builds/jobs/${r.job_id}?op=${r.operation.id}`} className={`${CARD} block hover:border-cobble-400`}><QueueLine r={r} centre={!centre} /></Link>} />}
    </div>
  );
}

function QueueList({ queue, centre, row }: { queue: FloorQueue; centre: string; row: (r: QueueRow) => ReactNode }) {
  if (!queue.items.length) return <p className="text-sm italic text-muted">{centre ? `Nothing is ready at ${centre}.` : "Nothing is ready on the floor. Jobs come from New job, or from a planned build you release."}</p>;
  return <ul className="space-y-2" aria-label="What is next">{queue.items.map((r) => <li key={r.operation.id}>{row(r)}</li>)}</ul>;
}

function QueueLine({ r, centre, big }: { r: QueueRow; centre?: boolean; big?: boolean }) {
  return (
    <span className="flex items-start gap-2">
      <span className="flex-1 min-w-0">
        <span className={`block font-medium text-content dark:text-mortar-100 [overflow-wrap:anywhere] ${big ? "text-xl" : ""}`}>{r.operation.name} · {r.part}</span>
        <span className={`block text-muted ${big ? "text-base" : "text-sm"}`}>{[r.job_no, r.item_rev ? `Revision ${r.item_rev}` : null, centre ? r.operation.work_centre : null, r.due_date ? dueText(r.due_date) : null, r.customer, countsText(r.operation)].filter(Boolean).join(" · ")}</span>
        {r.operation.status === "blocked" && r.operation.state_reason && <span className="block text-sm text-content dark:text-mortar-100">{r.operation.state_reason}</span>}
        {r.stopped && <span data-testid="row-stopped" className={`block text-red-800 dark:text-red-200 [overflow-wrap:anywhere] ${big ? "text-base" : "text-sm"}`}>{stopText(r.stopped)}</span>}
        {r.operation.working.length > 0 && <span className="block text-sm text-muted">On it now: {whoIsOn(r.operation)}</span>}
      </span>
      <StateChip op={r.operation} stop={r.stopped} />
    </span>
  );
}

function FloorRules({ api, rules }: { api: BuildsApi; rules: FloorPolicy }) {
  const qc = useQueryClient();
  const [any, setAny] = useState(rules.allow_out_of_sequence);
  const [over, setOver] = useState(rules.over_report_pct);
  const [limited, setLimited] = useState(rules.scrap_limit_pct != null);
  const [limit, setLimit] = useState(rules.scrap_limit_pct ?? 10);
  const save = useFloorWrite(() => api.saveFloorRules({ allow_out_of_sequence: any, over_report_pct: over, scrap_limit_pct: limited ? limit : null }), () => { void qc.invalidateQueries({ queryKey: ["builds-floor-rules"] }); void qc.invalidateQueries({ queryKey: ["builds-floor"] }); }, () => "Floor rules saved.");
  const check = "flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-100";
  return (
    <form className={`${CARD} space-y-3`} onSubmit={(e) => { e.preventDefault(); save.mutate(undefined); }}>
      <label className={check}><input type="checkbox" className="size-5" checked={any} onChange={(e) => setAny(e.target.checked)} /> An operation may start before the one ahead of it has passed anything on</label>
      <Field label="An operation may report this many percent more than reached it"><NumberField label="Over-report percent" min={0} max={100} value={over} onChange={setOver} className={`${INPUT} sm:w-32`} /></Field>
      <label className={check}><input type="checkbox" className="size-5" checked={limited} onChange={(e) => setLimited(e.target.checked)} /> Stop an operation when it scraps too many</label>
      {limited && <Field label="Stop past this percent scrap"><NumberField label="Scrap limit percent" min={0} max={100} value={limit} onChange={setLimit} className={`${INPUT} sm:w-32`} /></Field>}
      <button type="submit" className={PRIMARY} disabled={save.isPending}>Save the rules</button>
    </form>
  );
}

/** A tablet at one work centre: sign in with a badge, take the next job, report it. */
export function WorkCentreStation({ api, slug, centre, camera }: { api: BuildsApi; slug: string; centre: string; camera?: Camera }) {
  usePageTitle(`${centre} station`);
  useStationWakeLock(true);
  const qc = useQueryClient();
  const [worker, setWorker] = useFloorWorker(slug, STATION_IDLE_MS);
  const [on, setOn] = useState<{ job: string; op: string | null } | null>(null);
  const rules = useQuery({ queryKey: ["builds-floor-rules", slug], queryFn: () => api.floorRules() });
  const queue = useQuery({ queryKey: ["builds-floor", slug, centre, false, ""], queryFn: () => api.floorQueue({ work_centre: centre }), refetchInterval: REFRESH_MS });
  const job = useQuery({ queryKey: ["builds-job", slug, on?.job], queryFn: () => api.job(on!.job), enabled: !!on, refetchInterval: REFRESH_MS });
  const refresh = () => { for (const k of ["builds-job", "builds-floor"]) void qc.invalidateQueries({ queryKey: [k] }); };
  const op = on && job.data ? job.data.operations.find((o) => o.id === on.op) ?? job.data.operations.find((o) => o.work_centre?.toLowerCase() === centre.toLowerCase() && o.status !== "done" && o.status !== "skipped") : undefined;
  const leave = () => { setWorker(null); setOn(null); };
  const clock = useFloorWrite((way: "in" | "out") => api.clock(way, worker!.id, worker!.worker_session), refresh, (r, way) => { if (way === "out") leave(); else setWorker({ ...worker!, clocked_in_at: new Date().toISOString() }); return r.summary ?? null; });
  const needsBadge = rules.data?.workers === true && !worker;
  return (
    <main id="main-content" className="mx-auto max-w-4xl space-y-4 p-4 pl-[max(1rem,var(--inset-left))] pr-[max(1rem,var(--inset-right))] sm:p-6">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="basis-full sm:basis-0 sm:flex-1 min-w-0 text-2xl font-semibold text-content dark:text-mortar-100 [overflow-wrap:anywhere]">{centre}</h1>
        {worker && <><span className="text-base text-content dark:text-mortar-100" data-testid="station-worker">{worker.name}</span>{!worker.clocked_in_at && <button type="button" className={PRIMARY} disabled={clock.isPending} onClick={() => clock.mutate("in")}>Clock in</button>}{worker.clocked_in_at && <button type="button" className={SECONDARY} disabled={clock.isPending} onClick={() => clock.mutate("out")}>Clock out</button>}<button type="button" className={SECONDARY} onClick={leave}>Sign out</button></>}
        <Link className={SECONDARY} to="/builds/floor">Floor</Link>
      </header>
      {rules.isError && <QueryError what="the floor rules" onRetry={() => void rules.refetch()} />}
      {needsBadge && <section className={CARD}><SignIn api={api} camera={camera} onWorker={setWorker} onTraveler={setOn} /></section>}
      {on ? (
        <section className="space-y-3">
          <button type="button" className={SECONDARY} onClick={() => setOn(null)}><ArrowLeft size={16} /> What is next</button>
          {job.isError && <QueryError what="this job" onRetry={() => void job.refetch()} />}
          {job.data && <div className={`${CARD} space-y-3`}>
            <p className="text-base text-muted">{[job.data.job_no, job.data.part, job.data.item_rev ? `Revision ${job.data.item_rev}` : null, `${job.data.qty} ordered`, job.data.due_date ? dueText(job.data.due_date) : null, job.data.customer].filter(Boolean).join(" · ")}</p>
            {job.data.spec && <p className="whitespace-pre-wrap text-base text-content dark:text-mortar-100">{job.data.spec}</p>}
            {job.data.notes && <p className="whitespace-pre-wrap text-sm text-muted">{job.data.notes}</p>}
            {!op && <p className="text-base">Nothing is left to do here on this job.</p>}
            {op && needsBadge && <><h2 className="text-lg font-semibold">{op.name}</h2><p className="text-base text-muted">Scan your badge to start or report.</p></>}
            {op && !needsBadge && rules.data && <OperationPanel key={op.id} api={api} job={job.data} op={op} worker={worker} refresh={refresh} onReported={() => setOn(null)} />}
          </div>}
        </section>
      ) : (
        <>
          {queue.isLoading && <div className="text-sm text-muted">Loading…</div>}
          {queue.isError && <QueryError what="what is next here" onRetry={() => void queue.refetch()} />}
          {queue.data && <QueueList queue={queue.data} centre={centre} row={(r) => <button type="button" className={`${CARD} block w-full text-left hover:border-cobble-400`} onClick={() => setOn({ job: r.job_id, op: r.operation.id })}><QueueLine r={r} big /></button>} />}
        </>
      )}
    </main>
  );
}
