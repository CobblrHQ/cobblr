// Making an estimate, giving the customer a price, and taking the yes.

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CreateDraftNote, errorSentence, Modal, NumberField, RecordFormModal, useCreateDraft, useToast, WhichCustomer } from "@cobblr/platform-web";
import { customerChoices } from "@cobblr/platform-contract/customer-choice";
import type { Estimate, EstimatesApi } from "./api.js";
import { amount, each, Field, money, NamePicker, primary, secondary } from "./bits.js";

/** "10, 50 200" as the quantities it names. */
export function readQuantities(text: string): { quantities: number[]; bad: string[] } {
  const words = text.split(/[^\d.]+/).filter(Boolean);
  const bad = words.filter((w) => !/^\d+$/.test(w) || Number(w) === 0);
  return { quantities: [...new Set(words.filter((w) => !bad.includes(w)).map(Number))].sort((a, b) => a - b), bad };
}

export function NewEstimate({ api, onClose, onCreated }: { api: EstimatesApi; onClose: () => void; onCreated: (id: string) => void }) {
  const qc = useQueryClient();
  const empty = { part: "", partId: null as string | null, number: "", ours: true, customer: "", customerId: null as string | null, quantities: "" };
  const [v, setV] = useState(empty);
  const set = (p: Partial<typeof empty>) => setV((x) => ({ ...x, ...p }));
  const draft = useCreateDraft({ form: "estimates:new-estimate", slug: api.slug, token: api.getToken(), values: v, empty, restore: (k) => setV({ ...empty, ...(k as typeof empty) }) });
  const read = readQuantities(v.quantities);
  const create = useMutation({
    mutationFn: () => api.createEstimate({ part_name: v.part.trim(), part_id: v.partId, part_number: v.number.trim() || null, customer_part: !v.ours, customer_name: v.customer.trim() || null, customer_id: v.customerId, quantities: read.quantities }),
    onSuccess: (e) => { draft.clear(); void qc.invalidateQueries({ queryKey: ["estimates", api.slug] }); onCreated(e.id); },
  });
  return (
    <RecordFormModal open onClose={onClose} title="New estimate">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        <CreateDraftNote draft={draft} />
        <div><span className="mb-1 block text-xs text-muted">Customer</span><NamePicker api={api} kind="sales:customer" sayOnFile label="Customer" name={v.customer} linkedId={v.customerId} placeholder="Who is it for?" onChange={(customer, o) => set({ customer, customerId: o?.id ?? null })} /></div>
        <div><span className="mb-1 block text-xs text-muted">Part</span><NamePicker api={api} kind="inventory:part" label="Part" name={v.part} linkedId={v.partId} placeholder="What are you pricing?" onChange={(part, o) => set({ part, partId: o?.id ?? null })} /></div>
        <Field label="Part number"><input className="input" value={v.number} onChange={(e) => set({ number: e.target.value })} /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!v.ours} onChange={(e) => set({ ours: !e.target.checked })} /><span>The customer sends us the parts</span></label>
        <Field label="Quantities to price" hint={read.quantities.length ? `Prices it at ${read.quantities.map((q) => amount(q)).join(" and ")} pieces.` : "Three to six, with commas between them."}><input className="input" inputMode="text" value={v.quantities} onChange={(e) => set({ quantities: e.target.value })} placeholder="10, 50, 200" /></Field>
        {read.bad.length > 0 && <p role="alert" className="text-xs text-ember-700 dark:text-ember-300">{read.bad.join(", ")} is not a whole quantity.</p>}
        {create.isError && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{errorSentence(create.error)}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className={secondary}>Cancel</button>
          <button type="submit" disabled={create.isPending || !v.part.trim() || read.bad.length > 0} className={primary}>Create</button>
        </div>
      </form>
    </RecordFormModal>
  );
}

function QuantityChoice({ estimate, value, onChange }: { estimate: Estimate; value: number; onChange: (n: number) => void }) {
  return (
    <div role="group" aria-label="Quantity" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {estimate.prices.map((p) => (
        <button key={p.qty} type="button" aria-pressed={p.qty === value} onClick={() => onChange(p.qty)}
          className={`rounded border px-3 py-2 text-left text-sm ${p.qty === value ? "border-cobble-600 bg-cobble-50 dark:bg-cobble-900/30" : "border-line dark:border-slate-600"} text-content dark:text-mortar-100`}>
          <span className="font-medium">{amount(p.qty)} pieces{p.qty === value ? " (chosen)" : ""}</span>
          <span className="block text-xs text-muted">{each(p.unit_price, estimate.currency)} each, {money(p.total, estimate.currency)} in all</span>
        </button>
      ))}
    </div>
  );
}

export function QuoteDialog({ api, estimate, onClose, onDone }: { api: EstimatesApi; estimate: Estimate; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [quantity, setQuantity] = useState(estimate.prices[0]?.qty ?? 0);
  const [tax, setTax] = useState(0);
  const quote = useMutation({
    mutationFn: (whose: { customer_id?: string; new_customer?: boolean }) => api.quote(estimate.id, { quantity, tax_rate: tax, ...whose }),
    onSuccess: (r) => {
      if (r.warning) toast.error(r.warning);
      else toast.success(`${r.quote_number ? `Quote ${r.quote_number}` : "The quote"} is on order ${r.order_number ?? "in Sales"}.`);
      onDone();
    },
  });
  const which = customerChoices(quote.error);
  return (
    <Modal open onClose={onClose} title={`Quote ${estimate.number}`} subtitle={estimate.customer_name ?? undefined}>
      <div className="space-y-3">
        <p className="text-sm text-muted">This makes a draft order in Sales with the quote ready to download or email. The other quantities are listed on it, and these prices stop changing.</p>
        {estimate.markup_pct === 0 && <p role="status" data-testid="no-markup-quote" className="text-sm text-amber-700 dark:text-amber-300">The {estimate.markup_mode} is 0%, so no profit is added to the cost. Sold at cost.</p>}
        <QuantityChoice estimate={estimate} value={quantity} onChange={setQuantity} />
        <Field label="Tax, %"><NumberField className="input" min={0} max={100} value={tax} onChange={setTax} label="Tax percent" /></Field>
        {which && quote.error && <WhichCustomer message={errorSentence(quote.error)} choices={which} busy={quote.isPending} onChoose={(c) => quote.mutate({ customer_id: c.id })} onNew={() => quote.mutate({ new_customer: true })} />}
        {quote.isError && !which && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{errorSentence(quote.error)}</p>}
        <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className={secondary}>Cancel</button><button type="button" disabled={quote.isPending || !quantity} onClick={() => quote.mutate({})} className={primary}>{quote.isPending ? "Quoting…" : "Make the quote"}</button></div>
      </div>
    </Modal>
  );
}

export function AcceptDialog({ api, estimate, onClose, onDone }: { api: EstimatesApi; estimate: Estimate; onClose: () => void; onDone: (jobId: string) => void }) {
  const toast = useToast();
  const [quantity, setQuantity] = useState(estimate.accepted_qty ?? estimate.quoted_qty ?? 0);
  const [po, setPo] = useState(estimate.customer_po ?? "");
  const [due, setDue] = useState("");
  const accept = useMutation({
    mutationFn: () => api.accept(estimate.id, { quantity, ...(po.trim() ? { customer_po: po.trim() } : {}), due_date: due || null }),
    onSuccess: (r) => {
      if (r.routing.ok) toast.success(`Job ${r.job.number} is ready.`);
      else toast.info(`Job ${r.job.number} is made. ${r.routing.message}`);
      onDone(r.job.id);
    },
  });
  return (
    <Modal open onClose={onClose} title="The customer said yes" subtitle={`${estimate.number} · ${estimate.part_name}`}>
      <div className="space-y-3">
        <QuantityChoice estimate={estimate} value={quantity} onChange={setQuantity} />
        <Field label="Customer PO"><input className="input" value={po} onChange={(e) => setPo(e.target.value)} /></Field>
        <Field label="Due"><input type="date" className="input" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
        <p className="text-sm text-muted">The order is confirmed at this quantity and becomes a job with its operations.</p>
        {accept.isError && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{errorSentence(accept.error)}</p>}
        <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className={secondary}>Cancel</button><button type="button" disabled={accept.isPending} onClick={() => accept.mutate()} className={primary}>{accept.isPending ? "Making the job…" : "Accept and make the job"}</button></div>
      </div>
    </Modal>
  );
}
