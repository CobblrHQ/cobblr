// quality UI. The host mounts <QualityUI /> at /quality: figures, plans,
// inspections, holds, reports and certificates, each at its own address.

import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, QueryError, SegmentedChoice, useConfirm, usePageTitle, useRoleAtLeast, useToast } from "@cobblr/platform-web";
import { BadgeCheck, Plus, Trash2 } from "lucide-react";
import { QualityApi, type PlanRow } from "./api.js";
import { CertificateDetail, Certificates } from "./Certificates.js";
import { HoldDetail, InspectionDetail, NcrDetailView, ncrState, PlanView, Row } from "./details.js";
import { PlanForm } from "./PlanForm.js";
import { Badge, button, day, primary, samplingWords } from "./shared.js";

export { QualityPanel } from "./QualityPanel.js";
export const navItems = [{ label: "Quality", path: "/quality", icon: BadgeCheck }];

interface Props {
  orgSlug: string;
  getToken: () => string | null;
}

const TABS = [
  { value: "overview", label: "Overview" },
  { value: "ncrs", label: "Reports" },
  { value: "holds", label: "Holds" },
  { value: "inspections", label: "Inspections" },
  { value: "certificates", label: "Certificates" },
  { value: "plans", label: "Plans" },
] as const;
type Tab = (typeof TABS)[number]["value"];

const list = "divide-y divide-line rounded-lg border border-line bg-surface dark:divide-slate-700 dark:border-slate-700 dark:bg-slate-900/40";
const Empty = ({ children }: { children: React.ReactNode }) => <p className="rounded-lg border border-dashed border-line p-6 text-center text-sm text-muted dark:border-slate-700">{children}</p>;

export function QualityUI({ orgSlug, getToken }: Props) {
  usePageTitle("Quality");
  const api = useMemo(() => new QualityApi(orgSlug, getToken), [orgSlug, getToken]);
  const navigate = useNavigate();
  const [said, id] = (useParams()["*"] ?? "").split("/");
  // A template lives with the certificates written from it.
  const tab: Tab = said === "templates" ? "certificates" : (TABS.find((t) => t.value === said)?.value ?? "overview");
  const close = () => navigate(`/quality/${tab}`);
  return (
    <div className="max-w-4xl space-y-4">
      <div className="border-b border-line pb-3 dark:border-slate-700">
        <h1 className="page-title font-display text-2xl font-extrabold text-content dark:text-mortar-100">quality</h1>
      </div>
      <nav aria-label="Quality" className="flex flex-wrap gap-1">
        {TABS.map((t) => (
          <Link key={t.value} to={t.value === "overview" ? "/quality" : `/quality/${t.value}`} aria-current={t.value === tab ? "page" : undefined} className={`inline-flex min-h-11 items-center rounded px-3 text-sm font-medium ${t.value === tab ? "bg-cobble-600 text-white" : "text-content hover:bg-subtle dark:text-mortar-100 dark:hover:bg-slate-800"}`}>{t.label}</Link>
        ))}
      </nav>
      {tab === "overview" && <Overview api={api} />}
      {tab === "plans" && <Plans api={api} openId={id} onOpen={(p) => navigate(`/quality/plans/${p}`)} onClose={close} />}
      {tab === "inspections" && <Inspections api={api} />}
      {tab === "holds" && <Holds api={api} />}
      {tab === "ncrs" && <Ncrs api={api} />}
      {tab === "certificates" && <Certificates api={api} templateId={said === "templates" ? id : undefined} onTemplate={(t) => navigate(t ? `/quality/templates/${t}` : "/quality/certificates")} />}
      {said === "certificates" && id && <CertificateDetail api={api} id={id} onClose={close} />}
      {tab === "inspections" && id && <InspectionDetail api={api} id={id} onClose={close} />}
      {tab === "holds" && id && <HoldDetail api={api} id={id} onClose={close} />}
      {tab === "ncrs" && id && <NcrDetailView key={id} api={api} id={id} onClose={close} />}
    </div>
  );
}

function Overview({ api }: { api: QualityApi }) {
  const navigate = useNavigate();
  const [days, setDays] = useState<"30" | "90" | "365">("90");
  const q = useQuery({ queryKey: ["quality", api.slug, "summary", days], queryFn: () => api.summary(Number(days)) });
  if (q.isError) return <QueryError what="the quality figures" onRetry={() => void q.refetch()} />;
  if (!q.data) return <p className="text-sm text-muted">Loading…</p>;
  const { first_pass, causes, ncrs_open, holds_open } = q.data;
  const most = Math.max(1, ...causes.map((c) => c.count));
  const tile = "min-w-0 rounded-lg border border-line bg-surface p-4 text-left dark:border-slate-700 dark:bg-slate-900/40";
  const figure = "font-display text-3xl font-extrabold text-content dark:text-mortar-100";
  return (
    <div className="space-y-4">
      <SegmentedChoice label="Period" value={days} onChange={setDays} options={[{ value: "30", label: "30 days" }, { value: "90", label: "90 days" }, { value: "365", label: "A year" }]} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className={tile} data-testid="first-pass-yield">
          <div className="text-sm text-muted">Passed first time</div>
          <div className={figure}>{first_pass.yield === null ? "No checks yet" : `${Math.round(first_pass.yield * 1000) / 10}%`}</div>
          {first_pass.yield !== null && <div className="text-xs text-muted">{first_pass.passed} of {first_pass.inspected} inspections</div>}
        </div>
        <button type="button" className={`${tile} hover:border-accent`} onClick={() => navigate("/quality/holds")}>
          <div className="text-sm text-muted">On hold now</div>
          <div className={figure}>{holds_open}</div>
        </button>
        <button type="button" className={`${tile} hover:border-accent`} onClick={() => navigate("/quality/ncrs")}>
          <div className="text-sm text-muted">Reports not closed</div>
          <div className={figure}>{ncrs_open}</div>
        </button>
      </div>
      <section className={tile}>
        <h2 className="mb-3 font-display text-base font-bold text-content dark:text-mortar-100">What caused the problems</h2>
        {causes.length === 0 && <p className="text-sm text-muted">No reports in this period.</p>}
        <ul className="space-y-2">
          {causes.map((c) => (
            <li key={c.cause ?? ""}>
              <div className="flex justify-between gap-3 text-sm text-content dark:text-mortar-100"><span className="min-w-0 break-words">{c.cause ?? "No cause written yet"}</span><span className="tabular-nums">{c.count}</span></div>
              <div className="mt-1 h-2 rounded bg-subtle dark:bg-slate-800" aria-hidden><div className="h-2 rounded bg-cobble-600" style={{ width: `${(c.count / most) * 100}%` }} /></div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function Plans({ api, openId, onOpen, onClose }: { api: QualityApi; openId?: string; onOpen: (id: string) => void; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const mayWrite = useRoleAtLeast(["member"]);
  const [creating, setCreating] = useState(false);
  const q = useQuery({ queryKey: ["quality", api.slug, "plans"], queryFn: () => api.plans() });
  const listed = q.data?.items.find((p) => p.id === openId);
  const addressed = useQuery({ queryKey: ["quality", api.slug, "plan", openId], queryFn: () => api.plan(openId!), enabled: !!openId && !!q.data && !listed, retry: false });
  const open = openId ? (listed ?? addressed.data) : undefined;
  const del = useMutation({
    mutationFn: (p: PlanRow) => api.deletePlan(p.id),
    onSuccess: () => {
      toast.success("Plan deleted");
      void qc.invalidateQueries({ queryKey: ["quality", api.slug] });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <div className="space-y-3">
      {mayWrite && <button type="button" className={primary} onClick={() => setCreating(true)}><Plus size={15} /> New plan</button>}
      {q.isError && <QueryError what="the plans" onRetry={() => void q.refetch()} />}
      {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {addressed.isError && <p role="alert" className="text-sm text-muted">That plan is not here any more.</p>}
      {q.data?.items.length === 0 && <Empty>No inspection plans yet. A plan lists what to check on a part or a job, and what passes.</Empty>}
      {!!q.data?.items.length && (
        <ul className={list}>
          {q.data.items.map((p) => (
            <li key={p.id} className="flex items-center gap-2 pr-2">
              <button type="button" className="min-h-14 min-w-0 flex-1 px-3 py-2 text-left hover:bg-subtle dark:hover:bg-slate-800" onClick={() => onOpen(p.id)}>
                <span className="block break-words text-sm font-medium text-content dark:text-mortar-100">{p.name}</span>
                <span className="block break-words text-xs text-muted">{[p.subject_title ?? "Any item or job", p.step, `checks ${samplingWords(p.sampling)}`, p.characteristics.map((c) => c.name).join(", ")].filter(Boolean).join(" · ")}</span>
              </button>
              {!p.active && <Badge tone="plain">Off</Badge>}
              {mayWrite && (
                <button type="button" className={button} disabled={del.isPending} title="Delete this plan" aria-label={`Delete ${p.name}`} onClick={async () => {
                  if (await confirm({ title: `Delete "${p.name}"?`, message: "Its past inspections stay.", confirmLabel: "Delete", destructive: true })) del.mutate(p);
                }}><Trash2 size={15} /></button>
              )}
            </li>
          ))}
        </ul>
      )}
      {creating && <PlanForm api={api} onClose={() => setCreating(false)} />}
      {open && (mayWrite ? <PlanForm key={open.id} api={api} plan={open} onClose={onClose} /> : <PlanView api={api} plan={open} onClose={onClose} />)}
    </div>
  );
}

function Inspections({ api }: { api: QualityApi }) {
  const q = useQuery({ queryKey: ["quality", api.slug, "inspections"], queryFn: () => api.inspections() });
  if (q.isError) return <QueryError what="the inspections" onRetry={() => void q.refetch()} />;
  if (!q.data) return <p className="text-sm text-muted">Loading…</p>;
  if (!q.data.items.length) return <Empty>No inspections yet. Open a part, a job or an order, or scan its label, and choose Record an inspection.</Empty>;
  return <ul className={list}>{q.data.items.map((i) => <Row key={i.id} to={`/quality/inspections/${i.id}`} name={`${i.name} ${i.subject_title}`} sub={[i.plan_name, i.lot && `lot ${i.lot}`, day(i.created_at), i.inspected_by_name].filter(Boolean).join(" · ")} badge={<Badge tone={i.result === "pass" ? "good" : "bad"}>{i.result === "pass" ? "Passed" : "Failed"}</Badge>} />)}</ul>;
}

function Holds({ api }: { api: QualityApi }) {
  const [status, setStatus] = useState<"held" | "released">("held");
  const q = useQuery({ queryKey: ["quality", api.slug, "holds", status], queryFn: () => api.holds(status) });
  return (
    <div className="space-y-3">
      <SegmentedChoice label="Which holds" value={status} onChange={setStatus} options={[{ value: "held", label: "On hold" }, { value: "released", label: "Released" }]} />
      {q.isError && <QueryError what="the holds" onRetry={() => void q.refetch()} />}
      {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {q.data?.items.length === 0 && <Empty>{status === "held" ? "Nothing is on hold." : "No hold has been released yet."}</Empty>}
      {!!q.data?.items.length && <ul className={list}>{q.data.items.map((h) => <Row key={h.id} to={`/quality/holds/${h.id}`} name={`${h.name} ${h.subject_title}${h.lot ? `, lot ${h.lot}` : h.qty ? `, ${h.qty}` : ""}`} sub={`${h.reason} · ${day(h.created_at)}`} badge={<Badge tone={h.status === "held" ? "bad" : "good"}>{h.status === "held" ? "On hold" : "Released"}</Badge>} />)}</ul>}
    </div>
  );
}

function Ncrs({ api }: { api: QualityApi }) {
  const [status, setStatus] = useState<"active" | "closed">("active");
  const q = useQuery({ queryKey: ["quality", api.slug, "ncrs", status], queryFn: () => api.ncrs(status) });
  return (
    <div className="space-y-3">
      <SegmentedChoice label="Which reports" value={status} onChange={setStatus} options={[{ value: "active", label: "Not closed" }, { value: "closed", label: "Closed" }]} />
      {q.isError && <QueryError what="the reports" onRetry={() => void q.refetch()} />}
      {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {q.data?.items.length === 0 && <Empty>{status === "active" ? "No open reports. A failed inspection opens one, and Report a problem on a part, a job or an order does too." : "No closed reports yet."}</Empty>}
      {!!q.data?.items.length && <ul className={list}>{q.data.items.map((n) => <Row key={n.id} to={`/quality/ncrs/${n.id}`} name={`${n.name} ${n.title}`} sub={[n.subject_title, n.qty && `${n.qty}`, day(n.created_at)].filter(Boolean).join(" · ")} badge={<Badge tone={n.status === "closed" ? "good" : n.status === "open" ? "bad" : "wait"}>{ncrState(n)}</Badge>} />)}</ul>}
    </div>
  );
}

export default QualityUI;
