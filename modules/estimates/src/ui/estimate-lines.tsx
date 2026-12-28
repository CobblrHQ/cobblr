// The lines of an estimate: operations, materials, outside services and one-off
// charges. Each row is a small grid that stacks on a phone.

import type { ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";
import { MoneyInput, NumberField, SegmentedChoice } from "@cobblr/platform-web";
import { withArticle } from "@cobblr/platform-contract/plural";
import type { Charge, EstimatesApi, Material, Operation, Service, WorkCentreView } from "./api.js";
import { Field, NamePicker, quiet, Section } from "./bits.js";

const newId = () => `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const input = "input !w-full";

function Lines<T extends { id: string; name: string }>({ title, add, lines, blank, onChange, locked, children }: {
  title: string; add: string; lines: T[]; blank: () => T; onChange: (next: T[]) => void; locked: boolean; children: (line: T, set: (patch: Partial<T>) => void) => ReactNode;
}) {
  return (
    <Section title={title} action={locked ? undefined : <button type="button" className={quiet} onClick={() => onChange([...lines, blank()])}><Plus size={12} className="mr-1 inline" aria-hidden />{add}</button>}>
      {lines.length === 0 && <p className="text-sm text-faint">None.</p>}
      {lines.map((l) => (
        <div key={l.id} data-testid="estimate-line" className="flex items-start gap-2 rounded border border-line p-2 dark:border-slate-700">
          <div className="grid min-w-0 flex-1 grid-cols-2 gap-2 sm:grid-cols-6">{children(l, (patch) => onChange(lines.map((x) => (x.id === l.id ? { ...x, ...patch } : x))))}</div>
          {!locked && (
            <button type="button" title={`Remove ${l.name || "this line"}`} aria-label={`Remove ${l.name || "this line"}`} onClick={() => onChange(lines.filter((x) => x.id !== l.id))} className="mt-6 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded text-muted hover:bg-subtle hover:text-red-600 dark:hover:bg-slate-800">
              <Trash2 size={15} />
            </button>
          )}
        </div>
      ))}
    </Section>
  );
}

export function Operations({ lines, centres, onChange, locked }: { lines: Operation[]; centres: readonly WorkCentreView[]; onChange: (next: Operation[]) => void; locked: boolean }) {
  const choose = (o: Operation, id: string | null): Partial<Operation> => {
    const c = centres.find((x) => x.id === id);
    if (!c) return { work_centre_id: null };
    // A work centre knows how it runs: an oven its load, a booth its pieces. What was typed stays.
    return {
      work_centre_id: c.id,
      ...(o.name ? {} : { name: c.name }),
      ...(o.run_minutes === 0 ? { basis: c.basis, ...(c.basis === "load" ? { pieces_per_load: o.pieces_per_load ?? c.pieces_per_load, run_minutes: c.load_minutes ?? 0 } : {}) } : {}),
    };
  };
  return (
    <Lines<Operation> title="Operations" add="Add operation" lines={lines} onChange={onChange} locked={locked} blank={() => ({ id: newId(), name: "", work_centre_id: null, setup_minutes: 0, basis: "piece", run_minutes: 0, pieces_per_load: null })}>
      {(o, set) => (
        <>
          <Field label="Operation" className="col-span-2 sm:col-span-3"><input className={input} value={o.name} onChange={(e) => set({ name: e.target.value })} placeholder="Blast, mask, coat, cure" /></Field>
          <Field label="Work centre" className="col-span-2 sm:col-span-3">
            <select className={input} value={o.work_centre_id ?? ""} onChange={(e) => set(choose(o, e.target.value || null))}>
              <option value="">Choose one</option>
              {o.work_centre_id && !centres.some((c) => c.id === o.work_centre_id) && <option value={o.work_centre_id}>(removed)</option>}
              {centres.filter((c) => c.active || c.id === o.work_centre_id).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="Setup, minutes"><NumberField className={input} min={0} value={o.setup_minutes} onChange={(n) => set({ setup_minutes: n })} label="Setup minutes" /></Field>
          <div className="col-span-1 min-w-0 sm:col-span-2">
            <span className="mb-1 block text-xs text-muted">Runs</span>
            <SegmentedChoice label="Runs by" value={o.basis} disabled={locked} options={[{ value: "piece", label: "By piece" }, { value: "load", label: "By load" }]} onChange={(basis) => set({ basis })} />
          </div>
          <Field label={o.basis === "load" ? "Minutes a load" : "Minutes a piece"} className="sm:col-span-1"><NumberField className={input} min={0} value={o.run_minutes} onChange={(n) => set({ run_minutes: n })} label={o.basis === "load" ? "Minutes a load" : "Minutes a piece"} /></Field>
          {o.basis === "load" && <Field label="Pieces a load"><NumberField className={input} min={0} value={o.pieces_per_load} onChange={(n) => set({ pieces_per_load: n > 0 ? n : null })} onClear={() => set({ pieces_per_load: null })} label="Pieces a load" /></Field>}
        </>
      )}
    </Lines>
  );
}

export function Materials({ api, lines, currency, onChange, locked }: { api: EstimatesApi; lines: Material[]; currency: string; onChange: (next: Material[]) => void; locked: boolean }) {
  return (
    <Lines<Material> title="Materials" add="Add material" lines={lines} onChange={onChange} locked={locked} blank={() => ({ id: newId(), name: "", part_id: null, unit: "", unit_cost: 0, basis: "each", qty_per_piece: 0, area_per_piece: null, coverage: null, efficiency_pct: 100 })}>
      {(m, set) => (
        <>
          <div className="col-span-2 sm:col-span-3">
            <span className="mb-1 block text-xs text-muted">Material</span>
            <NamePicker api={api} kind="inventory:part" label="Material" name={m.name} linkedId={m.part_id} placeholder="Type a name or find it in stock"
              onChange={(name, o) => set({ name, part_id: o?.id ?? null, ...(o && typeof o.fields.unit === "string" && o.fields.unit && !m.unit ? { unit: o.fields.unit } : {}) })} />
          </div>
          <div className="col-span-2 min-w-0 sm:col-span-3">
            <span className="mb-1 block text-xs text-muted">Used</span>
            <SegmentedChoice label="Used by" value={m.basis} disabled={locked} options={[{ value: "each", label: "So much a piece" }, { value: "area", label: "By area (a coating)" }]}
              onChange={(basis) => set(basis === "area" ? { basis, area_per_piece: m.area_per_piece ?? 0, coverage: m.coverage, efficiency_pct: m.efficiency_pct } : { basis })} />
          </div>
          {m.basis === "each" ? (
            <Field label="Amount a piece"><NumberField className={input} min={0} value={m.qty_per_piece} onChange={(n) => set({ qty_per_piece: n })} label="Amount a piece" /></Field>
          ) : (
            <>
              <Field label="Area a piece" hint="sq ft"><NumberField className={input} min={0} value={m.area_per_piece} onChange={(n) => set({ area_per_piece: n })} label="Area a piece" /></Field>
              <Field label="Coverage" hint={`sq ft ${withArticle(m.unit || "lb")}`}><NumberField className={input} min={0} value={m.coverage} onChange={(n) => set({ coverage: n > 0 ? n : null })} onClear={() => set({ coverage: null })} label="Coverage" /></Field>
              <Field label="Stays on, %" hint="transfer efficiency"><NumberField className={input} min={1} max={100} value={m.efficiency_pct} onChange={(n) => { if (n > 0 && n <= 100) set({ efficiency_pct: n }); }} label="Transfer efficiency percent" /></Field>
            </>
          )}
          <Field label="Unit"><input className={input} value={m.unit} onChange={(e) => set({ unit: e.target.value })} placeholder="lb" /></Field>
          <Field label="Cost a unit" className="sm:col-span-2"><MoneyInput live storage="amount" currency={currency} value={m.unit_cost} onCommit={(n) => set({ unit_cost: n ?? 0 })} ariaLabel="Cost a unit" /></Field>
        </>
      )}
    </Lines>
  );
}

export function Services({ lines, currency, onChange, locked }: { lines: Service[]; currency: string; onChange: (next: Service[]) => void; locked: boolean }) {
  return (
    <Lines<Service> title="Outside services" add="Add service" lines={lines} onChange={onChange} locked={locked} blank={() => ({ id: newId(), name: "", vendor: null, cost_per_piece: 0, lot_cost: 0 })}>
      {(s, set) => (
        <>
          <Field label="Service" className="col-span-2"><input className={input} value={s.name} onChange={(e) => set({ name: e.target.value })} placeholder="Plating, heat treat" /></Field>
          <Field label="Vendor" className="col-span-2"><input className={input} value={s.vendor ?? ""} onChange={(e) => set({ vendor: e.target.value || null })} /></Field>
          <Field label="Cost a piece"><MoneyInput live storage="amount" currency={currency} value={s.cost_per_piece} onCommit={(n) => set({ cost_per_piece: n ?? 0 })} ariaLabel="Cost a piece" /></Field>
          <Field label="Cost a lot"><MoneyInput live storage="amount" currency={currency} value={s.lot_cost} onCommit={(n) => set({ lot_cost: n ?? 0 })} ariaLabel="Cost a lot" /></Field>
        </>
      )}
    </Lines>
  );
}

export function Charges({ lines, currency, onChange, locked }: { lines: Charge[]; currency: string; onChange: (next: Charge[]) => void; locked: boolean }) {
  return (
    <Lines<Charge> title="One-off charges" add="Add charge" lines={lines} onChange={onChange} locked={locked} blank={() => ({ id: newId(), name: "", kind: "other", amount: 0 })}>
      {(c, set) => (
        <>
          <Field label="Charge" className="col-span-2 sm:col-span-3"><input className={input} value={c.name} onChange={(e) => set({ name: e.target.value })} placeholder="Masking fixture" /></Field>
          <Field label="For"><select className={input} value={c.kind} onChange={(e) => set({ kind: e.target.value as Charge["kind"] })}>
            <option value="engineering">Engineering</option><option value="setup">Setup</option><option value="tooling">Masking or fixture</option><option value="other">Other</option>
          </select></Field>
          <Field label="Price to the customer" className="sm:col-span-2"><MoneyInput live storage="amount" currency={currency} value={c.amount} onCommit={(n) => set({ amount: n ?? 0 })} ariaLabel="Price to the customer" /></Field>
        </>
      )}
    </Lines>
  );
}
