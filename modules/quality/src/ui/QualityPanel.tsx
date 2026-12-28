// Quality on a part, a job or an order: what holds it, what was found, and the
// door a phone opens after scanning its label.

import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { QueryError, useRoleAtLeast, type EntityDetailPanelCtx } from "@cobblr/platform-web";
import { ClipboardCheck, FileBadge } from "lucide-react";
import { QualityApi } from "./api.js";
import { certificateRow, IssueCertificate } from "./Certificates.js";
import { ncrState, Row } from "./details.js";
import { InspectForm } from "./InspectForm.js";
import { Badge, button, day, primary } from "./shared.js";

export function QualityPanel({ ctx, getToken }: { ctx: EntityDetailPanelCtx; getToken: () => string | null }) {
  const api = useMemo(() => new QualityApi(ctx.slug, getToken), [ctx.slug, getToken]);
  const kind = ctx.kind ?? "";
  const mayRecord = useRoleAtLeast(["member"]);
  const maySign = useRoleAtLeast(["admin"]);
  const [signing, setSigning] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const q = useQuery({ queryKey: ["quality", ctx.slug, "subject", kind, ctx.entityId], queryFn: () => api.subject(kind, ctx.entityId), enabled: !!kind });
  const certifiable = q.data?.subject.certifiable === true;
  const certs = useQuery({ queryKey: ["quality", ctx.slug, "certificates", ctx.entityId], queryFn: () => api.certificates(ctx.entityId), enabled: certifiable });
  if (q.isError) return <QueryError what="its quality records" onRetry={() => void q.refetch()} />;
  if (!q.data) return <p className="text-sm text-muted">Loading…</p>;
  const { plans, holds, ncrs, inspections } = q.data;
  const nothing = !holds.length && !ncrs.length && !inspections.length;
  return (
    <div className="space-y-3" data-testid="quality-panel">
      {holds.map((h) => (
        <Link key={h.id} to={`/quality/holds/${h.id}`} className="block rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-400">
          <span className="font-medium">{h.lot ? `Lot ${h.lot} is on hold` : h.qty ? `${h.qty} on hold` : "On hold"} ({h.name})</span>
          <span className="block">{h.reason}</span>
        </Link>
      ))}
      {(ncrs.length > 0 || inspections.length > 0) && (
        <ul className="divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700">
          {ncrs.map((n) => <Row key={n.id} to={`/quality/ncrs/${n.id}`} name={`${n.name} ${n.title}`} sub={`Opened ${day(n.created_at)}`} badge={<Badge tone={n.status === "open" ? "bad" : "wait"}>{ncrState(n)}</Badge>} />)}
          {inspections.map((i) => <Row key={i.id} to={`/quality/inspections/${i.id}`} name={`${i.name} ${i.plan_name}`} sub={`${day(i.created_at)}${i.inspected_by_name ? `, ${i.inspected_by_name}` : ""}`} badge={<Badge tone={i.result === "pass" ? "good" : "bad"}>{i.result === "pass" ? "Passed" : "Failed"}</Badge>} />)}
        </ul>
      )}
      {plans.length > 0 ? (
        mayRecord && <button type="button" className={primary} onClick={() => setInspecting(true)}><ClipboardCheck size={15} /> Record an inspection</button>
      ) : (
        nothing && !certifiable && <p className="text-sm text-muted">No inspection plan covers this. <Link className="text-accent underline" to="/quality/plans">Write one</Link></p>
      )}
      {!!certs.data?.items.length && <ul className="divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700">{certs.data.items.map(certificateRow)}</ul>}
      {certifiable && maySign && <button type="button" className={button} onClick={() => setSigning(true)}><FileBadge size={15} /> Issue a certificate</button>}
      {signing && <IssueCertificate api={api} orderId={ctx.entityId} onClose={() => setSigning(false)} />}
      {inspecting && <InspectForm api={api} view={q.data} onClose={() => setInspecting(false)} />}
    </div>
  );
}
