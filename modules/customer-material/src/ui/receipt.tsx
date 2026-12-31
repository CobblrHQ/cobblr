// One receipt: what came in, what became of it, what went back, what is billed.

import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileDown, Receipt as ReceiptIcon, Trash2, Truck, Undo2 } from "lucide-react";
import { ContributedDetailPanels, CustomFieldsPanel, downloadBlob, editOf, errorSentence, FieldPack, fieldNeed, Modal, MoneyInput, NumberField, RecordFormModal, useConfirm, useRecordAsOpened, useToast, WhichCustomer } from "@cobblr/platform-web";
import { customerChoices } from "@cobblr/platform-contract/customer-choice";
import { openRecordPath } from "@cobblr/platform-contract/instance-detail";
import { randomId } from "@cobblr/platform-contract/random-id";
import type { CustomerMaterialApi, JobOption, Move, Receipt, ReceiptLine } from "./api.js";
import { BasisSelect, box, useSettled } from "./receive.js";

const KIND = "customer-material:receipt";
const label = "mb-1 block text-xs text-muted";
const button = "inline-flex min-h-9 items-center gap-1.5 rounded border border-line px-3 text-sm text-content hover:bg-subtle disabled:opacity-50";
const primary = "inline-flex min-h-9 items-center gap-1.5 rounded bg-cobble-600 px-3 text-sm text-white disabled:opacity-50";
const nameOf = (l: Pick<ReceiptLine, "part_number" | "description">) => [l.part_number, l.description].filter(Boolean).join(" ");
const WORD: Record<Move["kind"], string> = { processed: "processed", scrapped: "scrapped", short: "missing", consumed: "consumed on job", returned: "sent back" };

export function ReceiptModal({ api, orgSlug, id, onClose }: { api: CustomerMaterialApi; orgSlug: string; id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [counting, setCounting] = useState<ReceiptLine | null>(null);
  const [editing, setEditing] = useState<ReceiptLine | null>(null);
  const [sending, setSending] = useState(false);
  const [details, setDetails] = useState(false);
  const receipt = useQuery({ queryKey: ["customer-material", orgSlug, "receipt", id], queryFn: () => api.receipt(id) });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["customer-material", orgSlug] });
  const failed = (e: unknown) => toast.error(errorSentence(e));

  const undo = useMutation({ mutationFn: (by: { move_ids: string[] } | { return_id: string }) => api.undo(by), onSuccess: () => { toast.success("Taken back"); refresh(); }, onError: failed });
  const setField = useMutation({ mutationFn: (m: { name: string; value: unknown }) => api.changeReceipt(id, editOf({ metadata: receipt.data?.metadata ?? {} }, { metadata: { [m.name]: m.value } }) as never), onSuccess: refresh, onError: failed });
  const invoice = useMutation({ mutationFn: (whose: { customer_id?: string; new_customer?: boolean }) => api.invoice(id, whose), onSuccess: () => { toast.success("Invoiced the work"); refresh(); }, onError: (e) => { if (!customerChoices(e)) failed(e); } });
  const which = customerChoices(invoice.error);
  const del = useMutation({ mutationFn: () => api.deleteReceipt(id), onSuccess: () => { toast.success("Receipt deleted"); onClose(); refresh(); }, onError: failed });
  const pdf = async (s: { id: string; return_number: string }) => {
    try { downloadBlob(await api.packingList(s.id), `packing-list-${s.return_number}.pdf`); } catch (e) { failed(e); }
  };

  const r = receipt.data;
  const here = r?.lines.reduce((n, l) => n + l.counts.here, 0) ?? 0;
  const toInvoice = r?.lines.reduce((n, l) => n + l.counts.to_invoice, 0) ?? 0;
  // Pressed before and not finished (Sales asked something, or the answer was lost): the same press finishes it.
  const unfinished = r?.invoices?.some((i) => !i.sales_order_id) ?? false;
  return (
    <Modal open onClose={onClose} title={r ? `${r.receipt_number} ${r.customer_name}` : "Receipt"} size="lg">
      {receipt.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {receipt.error && <p role="alert" className="text-sm text-content">{errorSentence(receipt.error)}</p>}
      {r && (
        <div className="space-y-5">
          <p className="text-sm text-muted">{[r.customer_po ? `PO ${r.customer_po}` : "No PO", r.packing_slip ? `their slip ${r.packing_slip}` : null, `received ${r.received_on}`].filter(Boolean).join(", ")}</p>
          {r.notes && <p className="whitespace-pre-wrap break-words text-sm text-content">{r.notes}</p>}

          <ul className="divide-y divide-line border-y border-line">
            {r.lines.map((l) => <li key={l.id} className="space-y-2 py-3"><Line l={l} onCount={() => setCounting(l)} onEdit={() => setEditing(l)} /></li>)}
          </ul>

          <div className="flex flex-wrap gap-2">
            <button type="button" className={primary} disabled={here <= 0} onClick={() => setSending(true)}><Truck size={14} /> Send parts back</button>
            {r.invoices !== undefined && <button type="button" className={button} disabled={(toInvoice <= 0 && !unfinished) || invoice.isPending} onClick={() => invoice.mutate({})}><ReceiptIcon size={14} /> Invoice the work</button>}
            <button type="button" className={button} onClick={() => setDetails(true)}>Edit details</button>
          </div>
          {which && invoice.error && <WhichCustomer message={errorSentence(invoice.error)} choices={which} busy={invoice.isPending} onChoose={(c) => invoice.mutate({ customer_id: c.id })} onNew={() => invoice.mutate({ new_customer: true })} />}

          {r.returns.length > 0 && (
            <section aria-label="Sent back">
              <h3 className="text-sm font-semibold text-content">Sent back</h3>
              <ul className="divide-y divide-line">
                {r.returns.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <span className="min-w-0 break-words text-content">{[s.return_number, s.returned_on, s.carrier, s.tracking_number].filter(Boolean).join(" · ")}</span>
                    <span className="flex gap-2">
                      <button type="button" className={button} onClick={() => void pdf(s)}><FileDown size={14} /> Packing list</button>
                      <button type="button" className={button} aria-label={`Undo ${s.return_number}`} title={`Undo ${s.return_number}`} disabled={undo.isPending} onClick={() => undo.mutate({ return_id: s.id })}><Undo2 size={14} /></button>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {r.invoices?.some((i) => i.sales_order_id) && (
            <section aria-label="Invoices">
              <h3 className="text-sm font-semibold text-content">Invoices</h3>
              <ul>{r.invoices?.filter((i) => i.sales_order_id).map((i) => <li key={i.id}><Link to={`/sales/${i.sales_order_id}`} className="inline-flex min-h-9 items-center text-sm text-accent underline">Invoice for the work, in Sales</Link></li>)}</ul>
            </section>
          )}

          <Counts r={r} busy={undo.isPending} onUndo={(m) => undo.mutate({ move_ids: [m.id] })} />

          <CustomFieldsPanel entityKind="customer-material:receipt" entityId={r.id} values={r.metadata} onCommit={(name, value) => setField.mutate({ name, value })} />

          <ContributedDetailPanels target={KIND} ctx={{ slug: orgSlug, entityId: r.id, entityTitle: `${r.receipt_number} ${r.customer_name}` }} />

          {r.moves.length === 0 && (
            <button type="button" className={button} disabled={del.isPending} onClick={async () => {
              if (await confirm({ title: `Delete ${r.receipt_number}?`, message: "The receipt goes, and its parts leave your stock list.", confirmLabel: "Delete", destructive: true })) del.mutate();
            }}><Trash2 size={14} /> Delete receipt</button>
          )}
        </div>
      )}
      {counting && <CountModal api={api} line={counting} onClose={() => setCounting(null)} onDone={(ids) => {
        setCounting(null); refresh();
        // UNDO: it names the counts it made; the server refuses any already invoiced or sent in a shipment.
        toast.success("Counted", { actionLabel: "Undo", onAction: () => { undo.mutate({ move_ids: ids }); } });
      }} />}
      {details && r && <DetailsModal api={api} receipt={r} onClose={() => setDetails(false)} onDone={() => { setDetails(false); refresh(); }} />}
      {editing && <LineModal api={api} orgSlug={orgSlug} line={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); refresh(); }} />}
      {sending && r && <SendBackModal api={api} receipt={r} onClose={() => setSending(false)} onDone={(s) => { setSending(false); refresh(); toast.success(`Sent back on ${s.return_number}`); void pdf(s); }} />}
    </Modal>
  );
}

function Line({ l, onCount, onEdit }: { l: ReceiptLine; onCount: () => void; onEdit: () => void }) {
  const c = l.counts;
  const figures: Array<[string, number]> = [["Came in", c.received], ["To do", c.to_do], ["Processed", c.processed], ["Scrapped", c.scrapped], ["Missing", c.short], ["Consumed on job", c.consumed], ["Sent back", c.returned], ["Still here", c.here]];
  const expected = l.qty_expected === null ? null : Number(l.qty_expected);
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words text-sm font-medium text-content">{nameOf(l)}</p>
          <p className="break-words text-xs text-muted">{[l.service ?? "No work set", l.unit_price != null ? `${Number(l.unit_price).toLocaleString()}${l.price_basis ? ` per ${l.price_basis}` : ""}` : l.unit_price === null ? "no price yet" : null].filter(Boolean).join(", ")}</p>
          {(l.at_operation || l.job) && <p className="break-words text-xs text-muted">{l.at_operation ? `At ${l.at_operation}` : null}{l.at_operation && l.job ? ", " : null}{l.job && (l.job.href ? <Link to={l.job.href} className="text-accent underline">{l.job.title}</Link> : l.job.title)}</p>}
        </div>
        <div className="flex gap-2">
          <button type="button" className={button} disabled={c.to_do <= 0} onClick={onCount}>Count work</button>
          <button type="button" className={button} onClick={onEdit}>Edit</button>
        </div>
      </div>
      <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {figures.filter(([k, n]) => n > 0 || k === "Came in" || k === "Still here").map(([k, n]) => <div key={k} className="flex gap-1.5"><dt className="text-muted">{k}</dt><dd className="tabular-nums text-content">{n.toLocaleString()}</dd></div>)}
      </dl>
      {expected !== null && expected !== c.received && <p className="text-xs text-content">Their slip says {expected.toLocaleString()}.</p>}
      {Number(l.qty_damaged) > 0 && <p className="break-words text-xs text-content">{Number(l.qty_damaged).toLocaleString()} arrived damaged{l.damage_note ? `: ${l.damage_note}` : ""}.</p>}
      {l.stock_part_id && <Link to={openRecordPath("inventory:part", l.stock_part_id)} className="inline-flex min-h-9 items-center text-xs text-accent underline">In stock as theirs</Link>}
    </>
  );
}

function Counts({ r, busy, onUndo }: { r: Receipt; busy: boolean; onUndo: (m: Move) => void }) {
  const counts = r.moves.filter((m) => !m.return_id);
  if (!counts.length) return null;
  return (
    <section aria-label="Counts">
      <h3 className="text-sm font-semibold text-content">Counts</h3>
      <ul className="divide-y divide-line">
        {counts.map((m) => {
          const l = r.lines.find((x) => x.id === m.line_id);
          return (
            <li key={m.id} className="flex items-center justify-between gap-2 py-1.5 text-sm">
              <span className="min-w-0 break-words text-content">{Number(m.qty).toLocaleString()} {WORD[m.kind]}{l ? `, ${l.part_number ?? l.description}` : ""}{m.reason ? `: ${m.reason}` : ""}</span>
              <button type="button" className={button} aria-label={`Undo ${Number(m.qty)} ${WORD[m.kind]}`} title={`Undo ${Number(m.qty)} ${WORD[m.kind]}`} disabled={busy} onClick={() => onUndo(m)}><Undo2 size={14} /></button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function CountModal({ api, line, onClose, onDone }: { api: CustomerMaterialApi; line: ReceiptLine; onClose: () => void; onDone: (ids: string[]) => void }) {
  const toast = useToast();
  const key = useRef(randomId());
  const [processed, setProcessed] = useState(line.counts.to_do);
  const [scrapped, setScrapped] = useState(0);
  const [short, setShort] = useState(0);
  const [reason, setReason] = useState("");
  const [operation, setOperation] = useState(line.at_operation ?? "");
  const lost = scrapped + short > 0;
  const total = processed + scrapped + short;
  const no = total <= 0 ? "Count at least one." : total > line.counts.to_do ? `Only ${line.counts.to_do.toLocaleString()} are left to count.` : lost && !reason.trim() ? "Say why, so the customer can be told." : null;
  const save = useMutation({
    mutationFn: () => api.report({ line_id: line.id, processed, scrapped, short, reason: reason.trim() || null, operation: operation.trim() || null, key: key.current }),
    onSuccess: (r) => onDone(r.move_ids),
    onError: (e) => toast.error(errorSentence(e)),
  });
  // Scrap comes out of the good count, which is how a person counts a rack.
  const lose = (set: (n: number) => void, was: number) => (n: number) => { set(n); setProcessed((p) => Math.max(0, p - (n - was))); };
  return (
    <RecordFormModal open onClose={onClose} title={`Count ${line.part_number ?? line.description}`}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!no) save.mutate(); }}>
        <FieldPack items={[
          { need: fieldNeed("processed", { control: "number", label: "Processed" }), node: <div><span className={label}>Processed</span><NumberField label="Processed" value={processed} min={0} onChange={setProcessed} className={box} /></div> },
          { need: fieldNeed("scrapped", { control: "number", label: "Scrapped" }), node: <div><span className={label}>Scrapped</span><NumberField label="Scrapped" value={scrapped} min={0} onChange={lose(setScrapped, scrapped)} className={box} /></div> },
          { need: fieldNeed("short", { control: "number", label: "Missing" }), node: <div><span className={label}>Missing</span><NumberField label="Missing" value={short} min={0} onChange={lose(setShort, short)} className={box} /></div> },
          { need: fieldNeed("operation", { control: "text", label: "Operation" }), node: <label><span className={label}>Operation</span><input value={operation} onChange={(e) => setOperation(e.target.value)} className={box} /></label> },
        ]} />
        {lost && <label className="block"><span className={label}>Why, as the customer will read it</span><input value={reason} onChange={(e) => setReason(e.target.value)} className={box} /></label>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {no && <span className="mr-auto text-xs text-muted">{no}</span>}
          <button type="button" className={button} onClick={onClose}>Cancel</button>
          <button type="submit" className={primary} disabled={!!no || save.isPending}>Count</button>
        </div>
      </form>
    </RecordFormModal>
  );
}

function DetailsModal({ api, receipt, onClose, onDone }: { api: CustomerMaterialApi; receipt: Receipt; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const opened = useRecordAsOpened(receipt);
  const [po, setPo] = useState(opened.customer_po ?? "");
  const [slip, setSlip] = useState(opened.packing_slip ?? "");
  const [day, setDay] = useState(opened.received_on);
  const [notes, setNotes] = useState(opened.notes ?? "");
  const save = useMutation({
    mutationFn: () => api.changeReceipt(receipt.id, editOf(opened, { customer_po: po.trim() || null, packing_slip: slip.trim() || null, received_on: day || opened.received_on, notes: notes.trim() || null, metadata: {} })),
    onSuccess: () => { toast.success("Saved"); onDone(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <RecordFormModal open onClose={onClose} title={`${receipt.receipt_number} details`}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <FieldPack items={[
          { need: fieldNeed("customer_po", { control: "text", label: "Their PO" }), node: <label><span className={label}>Their PO</span><input value={po} onChange={(e) => setPo(e.target.value)} className={box} /></label> },
          { need: fieldNeed("packing_slip", { control: "text", label: "Their packing slip" }), node: <label><span className={label}>Their packing slip</span><input value={slip} onChange={(e) => setSlip(e.target.value)} className={box} /></label> },
          { need: fieldNeed("received_on", { control: "date", label: "Received on" }), node: <label><span className={label}>Received on</span><input type="date" value={day} onChange={(e) => setDay(e.target.value)} className={box} /></label> },
        ]} />
        <label className="block"><span className={label}>How it arrived</span><textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} className={box} /></label>
        <div className="flex justify-end gap-2">
          <button type="button" className={button} onClick={onClose}>Cancel</button>
          <button type="submit" className={primary} disabled={save.isPending}>Save</button>
        </div>
      </form>
    </RecordFormModal>
  );
}

function LineModal({ api, orgSlug, line, onClose, onDone }: { api: CustomerMaterialApi; orgSlug: string; line: ReceiptLine; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const opened = useRecordAsOpened({ ...line, unit_price: line.unit_price == null ? null : Number(line.unit_price) });
  const [service, setService] = useState(line.service ?? "");
  const [price, setPrice] = useState<number | null>(line.unit_price == null ? null : Number(line.unit_price));
  const [basis, setBasis] = useState<"piece" | "lot">(line.price_basis ?? "piece");
  const [operation, setOperation] = useState(line.operation ?? "");
  const [job, setJob] = useState<{ kind: string | null; id: string | null; label: string }>({ kind: line.job_kind, id: line.job_id, label: line.job?.title ?? line.job_label ?? "" });
  const q = useSettled(job.label.trim());
  const jobs = useQuery({ queryKey: ["customer-material", orgSlug, "jobs", q], queryFn: () => api.jobs(q), enabled: !job.id && q.length > 0 });
  const save = useMutation({
    mutationFn: () => api.changeLine(line.id, editOf(opened, { service: service.trim() || null, ...("unit_price" in line ? { unit_price: price } : {}), ...("price_basis" in line ? { price_basis: basis } : {}), operation: operation.trim() || null, job_kind: job.kind, job_id: job.id, job_label: job.label.trim() || null })),
    onSuccess: () => { toast.success("Saved"); onDone(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const offers: JobOption[] = job.id ? [] : (jobs.data?.items ?? []).slice(0, 5);
  return (
    <RecordFormModal open onClose={onClose} title={nameOf(line)}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <FieldPack items={[
          { need: fieldNeed("service", { control: "text", label: "Work to do" }), node: <label><span className={label}>Work to do</span><input value={service} onChange={(e) => setService(e.target.value)} className={box} /></label> },
          line.unit_price !== undefined && { need: fieldNeed("unit_price", { control: "money", label: "Price for the work" }), node: <div><span className={label}>Price for the work</span><MoneyInput live storage="amount" value={price} onCommit={setPrice} ariaLabel="Price for the work" className={box} /></div> },
          line.price_basis !== undefined && line.counts.invoiced === 0 && { need: fieldNeed("price_basis", { control: "choice", label: "Priced per" }), node: <BasisSelect value={basis} onChange={setBasis} /> },
          { need: fieldNeed("job", { control: "text", label: "Job" }), node: (
            <div>
              <label><span className={label}>Job</span><input value={job.label} onChange={(e) => setJob({ kind: null, id: null, label: e.target.value })} autoComplete="off" className={box} /></label>
              {offers.length > 0 && <ul aria-label="Jobs you have" className="mt-1 divide-y divide-line rounded border border-line">{offers.map((o) => <li key={`${o.kind}|${o.id}`}><button type="button" onClick={() => setJob({ kind: o.kind, id: o.id, label: o.title })} className="min-h-9 w-full px-3 py-1.5 text-left text-sm text-content hover:bg-subtle">{o.title}</button></li>)}</ul>}
            </div>
          ) },
          { need: fieldNeed("operation", { control: "text", label: "Operation" }), node: <label><span className={label}>Operation it is at</span><input value={operation} onChange={(e) => setOperation(e.target.value)} className={box} /></label> },
        ]} />
        <div className="flex justify-end gap-2">
          <button type="button" className={button} onClick={onClose}>Cancel</button>
          <button type="submit" className={primary} disabled={save.isPending}>Save</button>
        </div>
      </form>
    </RecordFormModal>
  );
}

function SendBackModal({ api, receipt, onClose, onDone }: { api: CustomerMaterialApi; receipt: Receipt; onClose: () => void; onDone: (s: { id: string; return_number: string }) => void }) {
  const toast = useToast();
  const here = receipt.lines.filter((l) => l.counts.here > 0);
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(here.map((l) => [l.id, l.counts.ready])));
  const [tracking, setTracking] = useState("");
  const [carrier, setCarrier] = useState("");
  const [notes, setNotes] = useState("");
  const lines = here.map((l) => ({ line_id: l.id, qty: qty[l.id] ?? 0 })).filter((l) => l.qty > 0);
  const lost = receipt.lines.reduce((n, l) => n + l.counts.scrapped + l.counts.short, 0);
  const send = useMutation({
    mutationFn: () => api.sendBack(receipt.id, { lines, tracking_number: tracking.trim() || null, carrier: carrier.trim() || null, notes: notes.trim() || null }),
    onSuccess: onDone,
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <RecordFormModal open onClose={onClose} title="Send parts back">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (lines.length) send.mutate(); }}>
        <ul className="divide-y divide-line border-y border-line">
          {here.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0 break-words text-sm text-content">{nameOf(l)}<span className="block text-xs text-muted">{l.counts.here.toLocaleString()} here, {l.counts.ready.toLocaleString()} processed</span></span>
              <NumberField label={`In the box: ${l.part_number ?? l.description}`} value={qty[l.id] ?? 0} min={0} max={l.counts.here} onChange={(n) => setQty((v) => ({ ...v, [l.id]: n }))} className={`${box} !w-28 shrink-0`} />
            </li>
          ))}
        </ul>
        {lost > 0 && <p className="text-xs text-muted">The packing list also says what was scrapped or is missing, and why.</p>}
        <FieldPack items={[
          { need: fieldNeed("tracking_number", { control: "text", label: "Tracking number" }), node: <label><span className={label}>Tracking number</span><input value={tracking} onChange={(e) => setTracking(e.target.value)} className={box} /></label> },
          { need: fieldNeed("carrier", { control: "text", label: "Carrier" }), node: <label><span className={label}>Carrier</span><input value={carrier} onChange={(e) => setCarrier(e.target.value)} className={box} /></label> },
        ]} />
        <label className="block"><span className={label}>Note on the packing list</span><textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} className={box} /></label>
        <div className="flex justify-end gap-2">
          <button type="button" className={button} onClick={onClose}>Cancel</button>
          <button type="submit" className={primary} disabled={!lines.length || send.isPending}>Send back</button>
        </div>
      </form>
    </RecordFormModal>
  );
}
