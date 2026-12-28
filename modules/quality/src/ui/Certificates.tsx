// Certificates of conformance: what is about to be signed, the signed ones, and
// the templates each customer's wording comes from.

import { poText } from "@cobblr/platform-contract/po-text";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { downloadBlob, editOf, EntityActionsBar, errorSentence, QueryError, RecordFormModal, useConfirm, useRecordAsOpened, useRoleAtLeast, useToast } from "@cobblr/platform-web";
import { Download, Plus, Printer, Trash2 } from "lucide-react";
import { QualityApiError, type CertificateDraftView, type CertificateRow, type QualityApi, type TemplateInput, type TemplateRow } from "./api.js";
import { Badge, button, day, input, primary, RecordExtras, useAct } from "./shared.js";
import { Row, TemplateView } from "./details.js";

const label = "block text-sm text-content dark:text-mortar-100";

function Lines({ lines }: { lines: CertificateDraftView["lines"] }) {
  return (
    <ul className="divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700">
      {lines.map((l) => (
        <li key={l.item_id} className="space-y-1 px-3 py-2 text-sm">
          <div className="font-medium text-content dark:text-mortar-100">{l.qty} × {l.description}{l.lots.length ? `, lot ${l.lots.join(", ")}` : ""}</div>
          {l.results.length === 0 && <div className="text-amber-700 dark:text-amber-400">No passed inspection</div>}
          {l.results.map((r) => (
            <div key={r.inspection_id} className="text-xs text-muted">
              <Link className="text-accent underline" to={`/quality/inspections/${r.inspection_id}`}>{r.number} {r.plan}</Link>
              {r.accepted_under ? `, accepted as is under ${r.accepted_under}` : ", passed"}: {r.summary.join("; ")}
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
}

/** What the certificate will say, before it is signed. */
export function IssueCertificate({ api, orderId, onClose }: { api: QualityApi; orderId: string; onClose: () => void }) {
  const act = useAct();
  const toast = useToast();
  const q = useQuery({ queryKey: ["quality", api.slug, "certificate-draft", orderId], queryFn: () => api.certificateDraft(orderId) });
  const [template, setTemplate] = useState<string | null>(null);
  const [po, setPo] = useState<string | null>(null);
  const [shipment, setShipment] = useState<string | null>(null);
  const [spec, setSpec] = useState<string | null>(null);
  const d = q.data;
  const chosen = d?.templates.find((t) => t.id === template) ?? d?.templates[0] ?? null;
  const issue = useMutation({
    mutationFn: () => act("quality:issue-certificate", { kind: "sales:order", id: orderId }, { template: chosen?.id, po_number: (po ?? "").trim() || undefined, shipment: (shipment ?? "").trim() || undefined, spec: (spec ?? "").trim() || undefined }),
    onSuccess: (r) => {
      toast.success(r.summary);
      onClose();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const bare = (chosen?.needs_inspection ?? true) && d?.lines.some((l) => !l.results.length);
  // draft-not-kept: three short lines over what the order already says.
  return (
    <RecordFormModal open onClose={onClose} title="Issue a certificate" subtitle={d?.order.title}>
      {q.isError && <QueryError what="the order" onRetry={() => void q.refetch()} />}
      {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {d?.stopped && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{d.stopped}</p>}
      {d && !d.stopped && (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); issue.mutate(); }}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {d.templates.length > 0 && (
              <label className={label}>
                Template
                <select className={input} value={chosen?.id ?? ""} onChange={(e) => { setTemplate(e.target.value); setSpec(null); }}>
                  {d.templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </label>
            )}
            <label className={label}>Purchase order (optional)<input className={input} maxLength={200} value={po ?? d.order.po_number ?? ""} onChange={(e) => setPo(e.target.value)} /></label>
            <label className={label}>Shipment (optional)<input className={input} maxLength={200} value={shipment ?? d.order.shipment ?? ""} onChange={(e) => setShipment(e.target.value)} /></label>
            <label className={label}>Specification met (optional)<input className={input} maxLength={500} value={spec ?? chosen?.spec ?? ""} onChange={(e) => setSpec(e.target.value)} placeholder="AAMA 2604" /></label>
          </div>
          <Lines lines={d.lines} />
          {bare && <p className="text-sm text-amber-700 dark:text-amber-400">Record an inspection for every line first, or choose a template that does not need one.</p>}
          <p className="text-sm text-muted">{chosen?.statement ?? "It certifies that these items were made and inspected to the requirements of the order."} You sign it with your name.</p>
          <div className="flex justify-end gap-2">
            <button type="button" className={button} onClick={onClose}>Cancel</button>
            <button type="submit" className={primary} disabled={bare || issue.isPending}>Sign and issue</button>
          </div>
        </form>
      )}
    </RecordFormModal>
  );
}

export function CertificateDetail({ api, id, onClose }: { api: QualityApi; id: string; onClose: () => void }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ["quality", api.slug, "certificate", id], queryFn: () => api.certificate(id), retry: (n, e) => !(e instanceof QualityApiError && e.status < 500) && n < 2 });
  const printers = useQuery({ queryKey: ["quality-printers", api.slug], queryFn: () => api.printers(), staleTime: 60_000 });
  const download = useMutation({
    mutationFn: async (c: CertificateRow) => downloadBlob(await api.certificatePdf(c.id), `${c.name}.pdf`),
    onError: (e) => toast.error(errorSentence(e)),
  });
  const print = useMutation({
    mutationFn: (p: { id: string; name: string }) => api.printCertificate(q.data!, p.id).then(() => p),
    onSuccess: (p) => toast.success(`Sent to ${p.name}`),
    onError: (e) => toast.error(errorSentence(e)),
  });
  const c = q.data;
  const missing = q.error instanceof QualityApiError && q.error.status < 500;
  return (
    <RecordFormModal open onClose={onClose} title={c ? `${c.name} ${c.customer ?? c.order_title}` : "Certificate"}>
      {!c && (missing ? <p className="text-sm text-muted">It is not here any more, or the address is wrong.</p> : q.isError ? <QueryError what="this certificate" onRetry={() => void q.refetch()} /> : <p className="text-sm text-muted">Loading…</p>)}
      {c && (
        <div className="space-y-4">
          {c.voided_at && <p role="status" className="rounded bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-400">Void: {c.void_reason}</p>}
          {!c.voided_at && !c.file_id && <p role="status" className="rounded bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-300">The PDF is not with the order's files. Download it here to send it.</p>}
          <dl className="grid grid-cols-2 gap-3 text-sm text-content sm:grid-cols-3 dark:text-mortar-100">
            <div><dt className="text-xs text-muted">Order</dt><dd><Link className="text-accent underline" to={`/sales/${c.order_id}`}>{c.order_title}</Link></dd></div>
            {c.po_number && <div><dt className="text-xs text-muted">Purchase order</dt><dd className="break-words">{c.po_number}</dd></div>}
            {c.shipment && <div><dt className="text-xs text-muted">Shipment</dt><dd className="break-words">{c.shipment}</dd></div>}
            {c.spec && <div><dt className="text-xs text-muted">Specification</dt><dd className="break-words">{c.spec}</dd></div>}
            <div><dt className="text-xs text-muted">Signed</dt><dd>{c.signed_name}, {day(c.created_at)}</dd></div>
          </dl>
          <p className="whitespace-pre-wrap text-sm text-content dark:text-mortar-100">{c.statement}</p>
          <Lines lines={c.lines} />
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primary} disabled={download.isPending} onClick={() => download.mutate(c)}><Download size={15} /> Download PDF</button>
            {!c.voided_at && printers.data?.map((p) => <button key={p.id} type="button" className={button} disabled={print.isPending} onClick={() => print.mutate(p)}><Printer size={15} /> Print on {p.name}</button>)}
          </div>
          {!c.voided_at && <EntityActionsBar entityKind="quality:certificate" entityId={c.id} entityLabel={c.name} />}
          <RecordExtras api={api} kind="quality:certificate" id={c.id} title={c.name} values={c.metadata ?? {}} save={(edit) => api.updateCertificate(c.id, edit)} />
        </div>
      )}
    </RecordFormModal>
  );
}

export function certificateRow(c: CertificateRow) {
  return <Row key={c.id} to={`/quality/certificates/${c.id}`} name={`${c.name} ${c.customer ?? c.order_title}`} sub={[c.po_number && poText(c.po_number), c.spec, day(c.created_at)].filter(Boolean).join(" · ")} badge={<Badge tone={c.voided_at ? "bad" : "good"}>{c.voided_at ? "Void" : "Issued"}</Badge>} />;
}

function TemplateForm({ api, template: shown, onClose }: { api: QualityApi; template?: TemplateRow; onClose: () => void }) {
  const t = useRecordAsOpened(shown);
  const qc = useQueryClient();
  const toast = useToast();
  const [v, setV] = useState<TemplateInput>({
    name: t?.name ?? "",
    title: t?.title ?? "Certificate of Conformance",
    customer: t?.customer ?? "",
    spec: t?.spec ?? "",
    statement: t?.statement ?? "We certify that the items listed here were made and inspected to the requirements of the order, and that they conform to them.",
    signer_title: t?.signer_title ?? "",
    show_results: t?.show_results ?? true,
    needs_inspection: t?.needs_inspection ?? true,
  });
  const set = (p: Partial<TemplateInput>) => setV((x) => ({ ...x, ...p }));
  const save = useMutation({
    mutationFn: () => {
      const body = { ...v, customer: v.customer?.trim() || null, spec: v.spec?.trim() || null, signer_title: v.signer_title?.trim() || null };
      return t ? api.updateTemplate(t.id, editOf(t, body)) : api.createTemplate(body);
    },
    onSuccess: () => {
      toast.success(t ? "Template saved" : "Template created");
      void qc.invalidateQueries({ queryKey: ["quality", api.slug] });
      onClose();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  // draft-not-kept: a few short lines and one starting paragraph.
  return (
    <RecordFormModal open onClose={onClose} title={t ? "Edit certificate template" : "New certificate template"}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={label}>Name<input required className={input} maxLength={200} value={v.name} onChange={(e) => set({ name: e.target.value })} /></label>
          <label className={label}>For one customer (optional)<input className={input} maxLength={200} value={v.customer ?? ""} onChange={(e) => set({ customer: e.target.value })} placeholder="Their name as it is on the order" /></label>
          <label className={label}>Heading<input required className={input} maxLength={200} value={v.title} onChange={(e) => set({ title: e.target.value })} /></label>
          <label className={label}>Specification met (optional)<input className={input} maxLength={500} value={v.spec ?? ""} onChange={(e) => set({ spec: e.target.value })} placeholder="AAMA 2604" /></label>
          <label className={label}>Signer's title (optional)<input className={input} maxLength={200} value={v.signer_title ?? ""} onChange={(e) => set({ signer_title: e.target.value })} placeholder="Quality manager" /></label>
        </div>
        <label className={label}>What you certify<textarea required className={input} rows={4} maxLength={5000} value={v.statement} onChange={(e) => set({ statement: e.target.value })} /></label>
        <label className="flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-100"><input type="checkbox" className="h-5 w-5" checked={v.show_results} onChange={(e) => set({ show_results: e.target.checked })} />Print the readings</label>
        <label className="flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-100"><input type="checkbox" className="h-5 w-5" checked={v.needs_inspection} onChange={(e) => set({ needs_inspection: e.target.checked })} />Every line needs a passed inspection</label>
        <div className="flex justify-end gap-2">
          <button type="button" className={button} onClick={onClose}>Cancel</button>
          <button type="submit" className={primary} disabled={!v.name.trim() || !v.statement.trim() || save.isPending}>{t ? "Save" : "Create template"}</button>
        </div>
      </form>
      {shown && <RecordExtras api={api} kind="quality:certificate-template" id={shown.id} title={shown.name} values={shown.metadata ?? {}} save={(edit) => api.updateTemplate(shown.id, edit)} />}
    </RecordFormModal>
  );
}

export function Certificates({ api, templateId, onTemplate }: { api: QualityApi; templateId?: string; onTemplate: (id: string | null) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const mayWrite = useRoleAtLeast(["admin"]);
  const [creating, setCreating] = useState(false);
  const certs = useQuery({ queryKey: ["quality", api.slug, "certificates"], queryFn: () => api.certificates() });
  const templates = useQuery({ queryKey: ["quality", api.slug, "templates"], queryFn: () => api.templates() });
  const listed = templates.data?.items.find((t) => t.id === templateId);
  const addressed = useQuery({ queryKey: ["quality", api.slug, "template", templateId], queryFn: () => api.template(templateId!), enabled: !!templateId && !!templates.data && !listed, retry: false });
  const open = templateId ? (listed ?? addressed.data) : undefined;
  const del = useMutation({
    mutationFn: (t: TemplateRow) => api.deleteTemplate(t.id),
    onSuccess: () => {
      toast.success("Template deleted");
      void qc.invalidateQueries({ queryKey: ["quality", api.slug] });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const list = "divide-y divide-line rounded-lg border border-line bg-surface dark:divide-slate-700 dark:border-slate-700 dark:bg-slate-900/40";
  const empty = "rounded-lg border border-dashed border-line p-6 text-center text-sm text-muted dark:border-slate-700";
  return (
    <div className="space-y-6">
      <section className="space-y-3">
        {certs.isError && <QueryError what="the certificates" onRetry={() => void certs.refetch()} />}
        {certs.isLoading && <p className="text-sm text-muted">Loading…</p>}
        {certs.data?.items.length === 0 && <p className={empty}>No certificates yet. Open a sales order and choose Issue a certificate.</p>}
        {!!certs.data?.items.length && <ul className={list}>{certs.data.items.map(certificateRow)}</ul>}
      </section>
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-display text-base font-bold text-content dark:text-mortar-100">Templates</h2>
          {mayWrite && <button type="button" className={button} onClick={() => setCreating(true)}><Plus size={15} /> New template</button>}
        </div>
        {templates.isError && <QueryError what="the templates" onRetry={() => void templates.refetch()} />}
        {templates.data?.items.length === 0 && <p className={empty}>No templates yet, so certificates use a plain wording. A template can carry a specification and be for one customer.</p>}
        {!!templates.data?.items.length && (
          <ul className={list}>
            {templates.data.items.map((t) => (
              <li key={t.id} className="flex items-center gap-2 pr-2">
                <button type="button" className="min-h-14 min-w-0 flex-1 px-3 py-2 text-left hover:bg-subtle dark:hover:bg-slate-800" onClick={() => onTemplate(t.id)}>
                  <span className="block break-words text-sm font-medium text-content dark:text-mortar-100">{t.name}</span>
                  <span className="block break-words text-xs text-muted">{[t.customer ? `For ${t.customer}` : "For any customer", t.spec].filter(Boolean).join(" · ")}</span>
                </button>
                {mayWrite && (
                  <button type="button" className={button} disabled={del.isPending} title="Delete this template" aria-label={`Delete ${t.name}`} onClick={async () => {
                    if (await confirm({ title: `Delete "${t.name}"?`, message: "Certificates already issued with it stay as they are.", confirmLabel: "Delete", destructive: true })) del.mutate(t);
                  }}><Trash2 size={15} /></button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {creating && <TemplateForm api={api} onClose={() => setCreating(false)} />}
      {addressed.isError && <p role="alert" className="text-sm text-muted">That template is not here any more.</p>}
      {open && (mayWrite ? <TemplateForm key={open.id} api={api} template={open} onClose={() => onTemplate(null)} /> : <TemplateView api={api} template={open} onClose={() => onTemplate(null)} />)}
    </div>
  );
}
