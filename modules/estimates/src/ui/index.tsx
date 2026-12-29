// estimates UI: the host mounts <EstimatesUI /> at /estimates. Three lists,
// estimates, jobs and work centres, each at its own address, and a dialog for
// the one that is open (/estimates/<id>, /estimates/jobs/<id>).

import { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Calculator, Plus } from "lucide-react";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { CollectionHeader, headerButton, QueryError, SearchInput, useListSearch, usePageTitle, useRecordInPath, useRoleAtLeast } from "@cobblr/platform-web";
import { EstimatesApi, type EstimateRow, type EstimateStatus, type JobStatus } from "./api.js";
import { amount, each, ShowMore, StatusPill, usePagedList, useSettled } from "./bits.js";
import { EstimateModal } from "./estimate-detail.js";
import { NewEstimate } from "./estimate-dialogs.js";
import { JobList, JobModal, NewJob } from "./jobs.js";
import { WorkCentreList, WorkCentreModal } from "./work-centres.js";

export const navItems = [{ label: "Estimates", path: "/estimates", icon: Calculator }];

const TABS = [
  { id: "estimates", path: "", label: "Estimates", kind: "estimates:estimate", make: "New estimate" },
  { id: "jobs", path: "jobs", label: "Jobs", kind: "estimates:job", make: "New job" },
  { id: "work-centres", path: "work-centres", label: "Work centres", kind: "estimates:work-centre", make: "New work centre" },
] as const;

export function EstimatesUI({ orgSlug, getToken }: { orgSlug: string; getToken: () => string | null }) {
  usePageTitle("Estimates");
  const api = new EstimatesApi(orgSlug, getToken);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [estimate, setEstimate] = useRecordInPath("estimates", { reserved: ["jobs", "work-centres"] });
  const [job, setJob] = useRecordInPath("estimates", { sub: "jobs" });
  const [centre, setCentre] = useRecordInPath("estimates", { sub: "work-centres" });
  const [creating, setCreating] = useState(false);
  const setsRates = useRoleAtLeast(ADMIN_TIER);
  const [estimateStatus, setEstimateStatus] = useState<EstimateStatus | "">("");
  const [jobStatus, setJobStatus] = useState<JobStatus | "">("");
  const [search, setSearch] = useListSearch("q");
  const q = useSettled(search.trim());
  const m = /^(.*?\/estimates)(?:\/(jobs|work-centres))?(?:\/|$)/.exec(pathname);
  const home = m?.[1] ?? "/estimates";
  const tab = TABS.find((t) => t.path === (m?.[2] ?? ""))!;
  const pick = "rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1 text-xs";
  const closeTo = (path: string) => navigate(path ? `${home}/${path}` : home);
  return (
    <div className="max-w-4xl space-y-4">
      <CollectionHeader
        title={tab.label.toLowerCase()}
        kind={tab.kind}
        nav={
          <nav aria-label="Estimates pages" className="flex flex-wrap gap-1">
            {TABS.map((t) => (
              <button key={t.id} type="button" aria-current={t === tab ? "page" : undefined} onClick={() => closeTo(t.path)}
                className={`h-9 rounded-md px-3 text-sm ${t === tab ? "bg-subtle font-medium text-content dark:bg-slate-800 dark:text-mortar-100" : "text-muted hover:bg-subtle dark:hover:bg-slate-800"}`}>{t.label}</button>
            ))}
          </nav>
        }
        search={<SearchInput value={search} onChange={setSearch} placeholder="search…" aria-label={`Search ${tab.label.toLowerCase()}`} wrapperClassName="w-48 max-sm:w-full max-sm:basis-full" />}
        filters={
          tab.id === "estimates" ? (
            <select value={estimateStatus} onChange={(e) => setEstimateStatus(e.target.value as EstimateStatus | "")} aria-label="Status" className={pick}>
              <option value="">Any status</option>{(["draft", "quoted", "accepted", "declined"] as const).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          ) : tab.id === "jobs" ? (
            <select value={jobStatus} onChange={(e) => setJobStatus(e.target.value as JobStatus | "")} aria-label="Status" className={pick}>
              <option value="">Any status</option>{(["open", "closed", "cancelled"] as const).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          ) : undefined
        }
        actions={tab.id !== "work-centres" || setsRates ? <button type="button" onClick={() => setCreating(true)} className={headerButton("primary")}><Plus size={14} /> {tab.make}</button> : undefined}
      />
      {tab.id === "estimates" && <EstimateList api={api} q={q} status={estimateStatus} onOpen={setEstimate} />}
      {tab.id === "jobs" && <JobList api={api} q={q} status={jobStatus} onOpen={setJob} onOpenEstimate={setEstimate} />}
      {tab.id === "work-centres" && <WorkCentreList api={api} q={q} onOpen={setCentre} />}

      {creating && tab.id === "estimates" && <NewEstimate api={api} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setEstimate(id); }} />}
      {creating && tab.id === "jobs" && <NewJob api={api} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setJob(id); }} />}
      {creating && tab.id === "work-centres" && <WorkCentreModal api={api} id={null} onClose={() => setCreating(false)} />}
      {estimate && tab.id === "estimates" && <EstimateModal key={estimate} api={api} id={estimate} onClose={() => setEstimate(null)} onOpen={setEstimate} onOpenJob={setJob} />}
      {job && <JobModal key={job} api={api} id={job} onClose={() => closeTo("jobs")} onOpenEstimate={setEstimate} />}
      {centre && <WorkCentreModal key={centre} api={api} id={centre} onClose={() => closeTo("work-centres")} />}
    </div>
  );
}

function EstimateList({ api, q, status, onOpen }: { api: EstimatesApi; q: string; status: EstimateStatus | ""; onOpen: (id: string) => void }) {
  const list = usePagedList<EstimateRow>(["estimates", api.slug, q, status], (offset) => api.listEstimates({ q, status, offset }));
  if (list.isError) return <QueryError what="the estimates" onRetry={() => void list.refetch()} />;
  if (list.isLoading) return <p className="text-sm text-muted">Loading…</p>;
  if (!list.items.length) return <p className="text-sm text-muted">{q || status ? "No estimates match." : "No estimates yet. Price a part at a few quantities, send the quote, and an accepted one becomes a job."}</p>;
  return (
    <>
      <ul className="divide-y divide-line rounded border border-line dark:divide-slate-700 dark:border-slate-700">
        {list.items.map((e) => (
          <li key={e.id}>
            <button type="button" onClick={() => onOpen(e.id)} className="flex min-h-[56px] w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-subtle dark:hover:bg-slate-800">
              <span className="min-w-0 flex-1 max-sm:basis-full">
                <span data-testid="estimate-name" className="block text-sm font-medium text-content [overflow-wrap:anywhere] dark:text-mortar-100">{e.number}{e.version > 1 ? ` v${e.version}` : ""} · {e.part_name}</span>
                <span className="block truncate text-xs text-muted">{e.customer_name ?? "No customer yet"}{e.missing > 0 ? " · not finished" : ""}</span>
              </span>
              {e.missing === 0 && <span className="text-xs tabular-nums text-muted max-sm:order-last max-sm:basis-full">{e.prices.slice(0, 3).map((p) => `${amount(p.qty)} at ${each(p.unit_price, e.currency)}`).join(", ")}</span>}
              <StatusPill status={e.status} />
            </button>
          </li>
        ))}
      </ul>
      <ShowMore list={list} noun="estimates" />
    </>
  );
}
