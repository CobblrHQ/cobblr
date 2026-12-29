// Taking parts in: whose they are, their PO, and one block per part number.

import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { CreateDraftNote, errorSentence, FieldPack, fieldNeed, LocationPicker, MoneyInput, NumberField, RecordFormModal, useCreateDraft, useToast } from "@cobblr/platform-web";
import type { CustomerMaterialApi, NewLine, Picked } from "./api.js";

export const box = "w-full min-h-9 rounded border border-line bg-surface px-3 py-2 text-sm text-content";
const label = "mb-1 block text-xs text-muted";

const blank = (): NewLine => ({ part_number: null, description: "", qty_expected: null, qty_received: 1, qty_damaged: 0, damage_note: null, location_id: null, service: null, unit_price: null, price_basis: "piece" });

export function ReceiveModal({ api, orgSlug, onClose, onReceived }: { api: CustomerMaterialApi; orgSlug: string; onClose: () => void; onReceived: (id: string) => void }) {
  const toast = useToast();
  const [customer, setCustomer] = useState<{ name: string; kind?: string; id?: string }>({ name: "" });
  const [po, setPo] = useState("");
  const [slip, setSlip] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<NewLine[]>([blank()]);
  const draft = useCreateDraft({
    form: "customer-material:receive", slug: orgSlug, token: api.getToken(),
    values: { name: customer.name, kind: customer.kind ?? null, id: customer.id ?? null, po, slip, notes, lines: JSON.stringify(lines) },
    empty: { name: "", kind: null, id: null, po: "", slip: "", notes: "", lines: JSON.stringify([blank()]) },
    restore: (v) => {
      setCustomer({ name: String(v.name ?? ""), ...(typeof v.id === "string" ? { id: v.id, kind: String(v.kind) } : {}) });
      setPo(String(v.po ?? "")); setSlip(String(v.slip ?? "")); setNotes(String(v.notes ?? ""));
      try { setLines(JSON.parse(String(v.lines)) as NewLine[]); } catch { setLines([blank()]); }
    },
  });
  const change = (i: number, patch: Partial<NewLine>) => setLines((ls) => ls.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  const missing = !customer.name.trim() ? "Say whose parts these are." : lines.some((l) => !l.description.trim()) ? "Say what each line of parts is." : null;

  const receive = useMutation({
    mutationFn: () => api.receive({ customer: { ...customer, name: customer.name.trim() }, customer_po: po.trim() || null, packing_slip: slip.trim() || null, notes: notes.trim() || null, lines: lines.map(({ unit_price, price_basis, ...l }) => ({ ...l, ...(unit_price != null ? { unit_price, price_basis } : {}) })) }),
    onSuccess: (r) => { draft.clear(); toast.success(`Received as ${r.receipt_number}`); onReceived(r.id); },
    onError: (e) => toast.error(errorSentence(e)),
  });

  return (
    <RecordFormModal open onClose={onClose} title="Receive customer parts">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!missing) receive.mutate(); }}>
        <CreateDraftNote draft={draft} />
        <FieldPack items={[
          { need: fieldNeed("customer", { control: "picker", label: "Customer" }), node: <CustomerField api={api} orgSlug={orgSlug} value={customer} onChange={setCustomer} /> },
          { need: fieldNeed("customer_po", { control: "text", label: "Their PO" }), node: <label><span className={label}>Their PO</span><input value={po} onChange={(e) => setPo(e.target.value)} className={box} /></label> },
          { need: fieldNeed("packing_slip", { control: "text", label: "Their packing slip" }), node: <label><span className={label}>Their packing slip</span><input value={slip} onChange={(e) => setSlip(e.target.value)} className={box} /></label> },
        ]} />
        {lines.map((l, i) => (
          <fieldset key={i} className="space-y-2 border-t border-line pt-3">
            <legend className="sr-only">Parts {i + 1}</legend>
            <div className="flex items-end gap-2">
              <label className="min-w-0 flex-1"><span className={label}>What the parts are</span><input aria-label={`Parts ${i + 1}: what they are`} value={l.description} onChange={(e) => change(i, { description: e.target.value })} className={box} /></label>
              {lines.length > 1 && <button type="button" aria-label={`Remove parts ${i + 1}`} title={`Remove parts ${i + 1}`} onClick={() => setLines((ls) => ls.filter((_, n) => n !== i))} className="grid min-h-9 min-w-9 place-items-center rounded text-muted hover:text-content"><Trash2 size={16} /></button>}
            </div>
            <FieldPack items={[
              { need: fieldNeed("part_number", { control: "text", label: "Their part number" }), node: <label><span className={label}>Their part number</span><input value={l.part_number ?? ""} onChange={(e) => change(i, { part_number: e.target.value || null })} className={box} /></label> },
              { need: fieldNeed("qty_received", { control: "number", label: "Counted" }), node: <div><span className={label}>Counted</span><NumberField label={`Parts ${i + 1}: counted`} value={l.qty_received} min={0} onChange={(n) => change(i, { qty_received: n })} className={box} /></div> },
              { need: fieldNeed("qty_expected", { control: "number", label: "Their slip says" }), node: <div><span className={label}>Their slip says</span><NumberField label={`Parts ${i + 1}: their slip says`} value={l.qty_expected} min={0} onChange={(n) => change(i, { qty_expected: n })} onClear={() => change(i, { qty_expected: null })} className={box} /></div> },
              { need: fieldNeed("qty_damaged", { control: "number", label: "Arrived damaged" }), node: <div><span className={label}>Arrived damaged</span><NumberField label={`Parts ${i + 1}: arrived damaged`} value={l.qty_damaged} min={0} max={l.qty_received} onChange={(n) => change(i, { qty_damaged: n })} className={box} /></div> },
              { need: fieldNeed("location", { control: "picker", label: "Where it goes" }), node: <div><span className={label}>Where it goes</span><LocationPicker value={l.location_id} onChange={(v) => change(i, { location_id: v })} label={`Parts ${i + 1}: where it goes`} noneLabel="No place" /></div> },
            ]} />
            {l.qty_expected !== null && l.qty_expected !== l.qty_received && (
              <p role="status" className="text-xs text-content">Their slip says {l.qty_expected.toLocaleString()}, you counted {l.qty_received.toLocaleString()}. Both numbers are kept.</p>
            )}
            {l.qty_damaged > 0 && <label className="block"><span className={label}>What the damage is</span><input value={l.damage_note ?? ""} onChange={(e) => change(i, { damage_note: e.target.value || null })} className={box} /></label>}
            <FieldPack items={[
              { need: fieldNeed("service", { control: "text", label: "Work to do" }), node: <label><span className={label}>Work to do</span><input value={l.service ?? ""} onChange={(e) => change(i, { service: e.target.value || null })} className={box} /></label> },
              { need: fieldNeed("unit_price", { control: "money", label: "Price for the work" }), node: <div><span className={label}>Price for the work</span><MoneyInput live storage="amount" value={l.unit_price} onCommit={(v) => change(i, { unit_price: v })} ariaLabel={`Parts ${i + 1}: price for the work`} className={box} /></div> },
              { need: fieldNeed("price_basis", { control: "choice", label: "Priced per" }), node: <BasisSelect value={l.price_basis ?? "piece"} onChange={(v) => change(i, { price_basis: v })} /> },
            ]} />
          </fieldset>
        ))}
        <button type="button" onClick={() => setLines((ls) => [...ls, blank()])} className="inline-flex min-h-9 items-center gap-1.5 rounded border border-line px-3 text-sm text-content"><Plus size={14} /> Another part number</button>
        <label className="block"><span className={label}>How it arrived</span><textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} className={box} /></label>
        <p className="text-xs text-muted">Photos and their packing slip go on the receipt once it is made.</p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {missing && <span className="mr-auto text-xs text-muted">{missing}</span>}
          <button type="button" onClick={onClose} className="min-h-9 rounded bg-subtle px-3 text-sm text-content">Cancel</button>
          <button type="submit" disabled={!!missing || receive.isPending} className="min-h-9 rounded bg-cobble-600 px-3 text-sm text-white disabled:opacity-50">Receive</button>
        </div>
      </form>
    </RecordFormModal>
  );
}

export function BasisSelect({ value, onChange }: { value: "piece" | "lot"; onChange: (v: "piece" | "lot") => void }) {
  return <label><span className={label}>Priced per</span><select value={value} onChange={(e) => onChange(e.target.value === "lot" ? "lot" : "piece")} className={box}><option value="piece">Piece</option><option value="lot">Lot</option></select></label>;
}

export function useSettled<T>(value: T, ms = 250): T {
  // DRAFT-OK: not a record's value; the effect below follows every change
  const [settled, setSettled] = useState(value);
  useEffect(() => { const t = setTimeout(() => setSettled(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return settled;
}

/** A name typed, or one of the customers already in Sales. */
function CustomerField({ api, orgSlug, value, onChange }: { api: CustomerMaterialApi; orgSlug: string; value: { name: string; id?: string }; onChange: (v: { name: string; kind?: string; id?: string }) => void }) {
  const q = useSettled(value.name.trim());
  const found = useQuery({ queryKey: ["customer-material", orgSlug, "customers", q], queryFn: () => api.customers(q), enabled: !value.id && q.length > 0 });
  const offers: Picked[] = value.id ? [] : (found.data?.items ?? []).slice(0, 5);
  return (
    <div>
      <label><span className={label}>Customer</span><input value={value.name} onChange={(e) => onChange({ name: e.target.value })} autoComplete="off" className={box} /></label>
      {offers.length > 0 && (
        <ul aria-label="Customers you have" className="mt-1 divide-y divide-line rounded border border-line">
          {offers.map((c) => <li key={c.id}><button type="button" onClick={() => onChange({ name: c.name, kind: c.kind, id: c.id })} className="min-h-9 w-full px-3 py-1.5 text-left text-sm text-content hover:bg-subtle">{c.name}</button></li>)}
        </ul>
      )}
      {value.id && <span className="mt-1 block text-xs text-muted">A customer in Sales</span>}
    </div>
  );
}
