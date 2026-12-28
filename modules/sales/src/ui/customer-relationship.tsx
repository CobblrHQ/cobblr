// A customer's page below its name card: where we stand, the terms, the people, the places, what was said
// and who has to pick it up again, and everything we have done for them. One column at 390 px, two at a desk.

import { ChevronDown } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { formatStoredMoney } from "@cobblr/platform-contract/money";
import { editOf, errorSentence, useConfirm, useToast } from "@cobblr/platform-web";
import type { CustomerAddress, CustomerContact, CustomerNote, CustomerNoteKind, CustomerOrderRow, CustomerRelationship as Relationship, SalesApi } from "./api.js";

const field = "w-full min-w-0 min-h-11 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm";
const say = (n: number, currency: string) => formatStoredMoney(n, "amount", { currency }) ?? String(n);
const day = (v: string | null) => (v ? v.slice(0, 10) : "");
const PLACE_WORDS: Record<CustomerAddress["kind"], string> = { billing: "Billing", shipping: "Shipping", other: "Other" };
const KINDS: Array<[CustomerNoteKind, string]> = [["note", "Note"], ["call", "Call"], ["visit", "Visit"], ["complaint", "Complaint"]];

function Section({ title, count, children, open }: { title: string; count?: number; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="group/section rounded-lg border border-line dark:border-slate-700 [&_summary]:min-h-11">
      <summary className="flex cursor-pointer items-center justify-between px-3 py-2 text-sm font-medium">
        <span>{title}</span>
        <span className="flex items-center gap-2">
          {count !== undefined && <span className="text-xs text-muted tabular-nums">{count}</span>}
          <ChevronDown aria-hidden className="h-4 w-4 text-muted transition-transform group-open/section:rotate-180" />
        </span>
      </summary>
      <div className="space-y-2 border-t border-line dark:border-slate-700 p-3">{children}</div>
    </details>
  );
}

export function CustomerRelationship({ api, customerId }: { api: SalesApi; customerId: string }) {
  const q = useQuery({ queryKey: ["sales-customers", "relationship", customerId], queryFn: () => api.relationship(customerId) });
  const qc = useQueryClient();
  const refresh = () => { void qc.invalidateQueries({ queryKey: ["sales-customers"] }); };
  if (q.isLoading) return <div className="text-sm text-muted">Loading…</div>;
  if (!q.data) return <div className="text-sm text-muted">This customer's page could not be read: {errorSentence(q.error)}</div>;
  const r = q.data;
  return (
    <div data-testid="customer-relationship" className="mt-2 space-y-2">
      <Standing r={r} />
      <FollowUps api={api} id={customerId} r={r} onDone={refresh} />
      <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
        <div className="space-y-2 min-w-0">
          <Terms api={api} r={r} onDone={refresh} />
          <Contacts api={api} id={customerId} contacts={r.contacts} onDone={refresh} />
          <Addresses api={api} id={customerId} addresses={r.addresses} onDone={refresh} />
        </div>
        <div className="space-y-2 min-w-0">
          <Notes api={api} id={customerId} r={r} onDone={refresh} />
          <History r={r} />
        </div>
      </div>
    </div>
  );
}

function Standing({ r }: { r: Relationship }) {
  const s = r.standing;
  if (!s) return <div className="rounded-lg border border-line dark:border-slate-700 px-3 py-2 text-sm text-muted">What they owe could not be worked out just now. Orders {r.order_count}.</div>;
  return (
    <div className={"rounded-lg border px-3 py-2 text-sm " + (s.over_credit || s.at_limit ? "border-ember-400 bg-ember-50 dark:bg-ember-950/30" : "border-line dark:border-slate-700")}>
      <div className="flex flex-wrap gap-x-6 gap-y-1">
        <span><span className="text-xs uppercase tracking-widest text-muted">Owes you </span><span className="font-semibold tabular-nums">{say(s.owed, s.currency)}</span></span>
        {s.credit_limit !== null && <span><span className="text-xs uppercase tracking-widest text-muted">Limit </span><span className="tabular-nums">{say(s.credit_limit, s.currency)}</span></span>}
        {r.customer.payment_terms && <span><span className="text-xs uppercase tracking-widest text-muted">Terms </span>{r.customer.payment_terms}</span>}
        <span><span className="text-xs uppercase tracking-widest text-muted">Orders </span>{r.order_count}</span>
      </div>
      <p className="mt-1 text-xs text-muted">{s.means ?? "Owed counts invoices not yet paid."}{s.made_not_invoiced ? ` Made, not invoiced: ${say(s.made_not_invoiced, s.currency)}.` : ""}</p>
      {s.credit_limit !== null && s.credit_used !== undefined && (
        <p className="mt-1 tabular-nums">{say(s.credit_used, s.currency)} of {say(s.credit_limit, s.currency)}: {say(s.owed, s.currency)} owed, {say(s.made_not_invoiced ?? 0, s.currency)} made and not invoiced, {say(s.on_order ?? 0, s.currency)} on order.</p>
      )}
      {s.at_limit && !s.over_credit && <p role="alert" className="mt-1 font-medium text-ember-700 dark:text-ember-300">At their credit limit. Check before confirming another order.</p>}
      {s.over_credit && <p role="alert" className="mt-1 font-medium text-ember-700 dark:text-ember-300">Over their credit limit by {say(s.over_by!, s.currency)}. Check before taking another job.</p>}
    </div>
  );
}

function FollowUps({ api, id, r, onDone }: { api: SalesApi; id: string; r: Relationship; onDone: () => void }) {
  const toast = useToast();
  const done = useMutation({ mutationFn: (noteId: string) => api.setFollowUpDone(id, noteId, true), onSuccess: () => { toast.success("Follow-up done"); onDone(); }, onError: (e) => toast.error(errorSentence(e)) });
  if (!r.follow_ups.length) return null;
  return (
    <ul data-testid="customer-follow-ups" className="space-y-1">
      {r.follow_ups.map((n) => (
        <li key={n.id} className={"flex items-center gap-3 rounded-lg border px-3 py-2 text-sm " + (n.overdue ? "border-ember-400" : "border-line dark:border-slate-700")}>
          <div className="min-w-0 flex-1"><div className="break-words">{n.body}</div><div className="text-xs text-muted">{n.overdue ? "Late, was " : "Follow up "}{day(n.follow_up_on)}</div></div>
          <button type="button" disabled={done.isPending} onClick={() => done.mutate(n.id)} className="min-h-11 shrink-0 rounded bg-subtle dark:bg-slate-800 px-3 text-xs">Done</button>
        </li>
      ))}
    </ul>
  );
}

function Terms({ api, r, onDone }: { api: SalesApi; r: Relationship; onDone: () => void }) {
  const c = r.customer;
  const toast = useToast();
  const [v, setV] = useState({ payment_terms: c.payment_terms ?? "", tax_status: c.tax_status ?? "taxable", tax_exempt_number: c.tax_exempt_number ?? "", credit_limit: c.credit_limit === null || c.credit_limit === undefined ? "" : String(c.credit_limit), required_specs: c.required_specs ?? "", certificate_template: c.certificate_template ?? "" });
  const limit = v.credit_limit.trim() === "" ? null : Number(v.credit_limit);
  const bad = limit !== null && (!Number.isFinite(limit) || limit < 0);
  const save = useMutation({
    mutationFn: () => api.updateCustomer(c.id, editOf(c, { payment_terms: v.payment_terms.trim() || null, tax_status: v.tax_status, tax_exempt_number: v.tax_exempt_number.trim() || null, credit_limit: limit, required_specs: v.required_specs.trim() || null, certificate_template: v.certificate_template.trim() || null })),
    onSuccess: () => { toast.success("Terms saved"); onDone(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value });
  return (
    <Section title="Terms and requirements">
      <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (!bad) save.mutate(); }}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="text-xs text-muted">Payment terms<input aria-label="Payment terms" value={v.payment_terms} onChange={set("payment_terms")} placeholder="Net 30" className={field} /></label>
          <label className="text-xs text-muted">Credit limit<input aria-label="Credit limit" inputMode="decimal" value={v.credit_limit} onChange={set("credit_limit")} placeholder="No limit" className={field} /></label>
          <label className="text-xs text-muted">Tax status
            <select aria-label="Tax status" value={v.tax_status} onChange={set("tax_status")} className={field}>
              <option value="taxable">Taxable</option><option value="exempt">Tax exempt</option><option value="resale">Resale</option><option value="foreign">Foreign</option>
            </select>
          </label>
          <label className="text-xs text-muted">Exemption certificate number<input aria-label="Exemption certificate number" value={v.tax_exempt_number} onChange={set("tax_exempt_number")} className={field} /></label>
        </div>
        <label className="block text-xs text-muted">Specs they require on every job
          <textarea aria-label="Required specs" rows={2} value={v.required_specs} onChange={set("required_specs")} placeholder="AMS 2700 class 1, certified" className={field} />
        </label>
        <label className="block text-xs text-muted">Certificate template<input aria-label="Certificate template" value={v.certificate_template} onChange={set("certificate_template")} placeholder="Name of the certificate they are sent" className={field} /></label>
        {bad && <p className="text-xs text-ember-700 dark:text-ember-300">The credit limit is a number that is not below zero, or empty for none.</p>}
        <div className="flex justify-end"><button type="submit" disabled={bad || save.isPending} className="min-h-11 rounded bg-cobble-600 px-4 text-xs text-white disabled:opacity-50">Save terms</button></div>
      </form>
    </Section>
  );
}

function Contacts({ api, id, contacts, onDone }: { api: SalesApi; id: string; contacts: CustomerContact[]; onDone: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const [v, setV] = useState({ name: "", role: "", email: "", phone: "" });
  const add = useMutation({
    mutationFn: () => api.addContact(id, { name: v.name.trim(), role: v.role.trim() || null, email: v.email.trim() || null, phone: v.phone.trim() || null }),
    onSuccess: () => { toast.success("Contact added"); setV({ name: "", role: "", email: "", phone: "" }); setAdding(false); onDone(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const primary = useMutation({ mutationFn: (cid: string) => api.changeContact(id, cid, { is_primary: true }), onSuccess: onDone, onError: (e) => toast.error(errorSentence(e)) });
  const remove = useMutation({ mutationFn: (cid: string) => api.removeContact(id, cid), onSuccess: () => { toast.success("Contact removed"); onDone(); }, onError: (e) => toast.error(errorSentence(e)) });
  return (
    <Section title="People" count={contacts.length} open={contacts.length > 0}>
      <ul className="space-y-1.5">
        {contacts.map((c) => (
          <li key={c.id} className="flex flex-wrap items-start gap-2 text-sm">
            <div className="min-w-0 basis-full sm:basis-0 sm:flex-1">
              <div className="font-medium">{c.name}{c.is_primary && <span className="ml-2 rounded bg-subtle dark:bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase tracking-widest text-muted">Primary</span>}</div>
              <div className="text-xs text-muted break-words">{[c.role, c.email, c.phone].filter(Boolean).join(" · ")}</div>
            </div>
            {!c.is_primary && <button type="button" disabled={primary.isPending} onClick={() => primary.mutate(c.id)} className="min-h-11 shrink-0 px-2 text-xs text-muted hover:text-accent">Make primary</button>}
            <button type="button" disabled={remove.isPending} aria-label={`Remove ${c.name}`} onClick={async () => { if (await confirm({ title: `Remove ${c.name}?`, message: "Their details are gone from this customer.", confirmLabel: "Remove", destructive: true })) remove.mutate(c.id); }} className="min-h-11 shrink-0 px-2 text-xs text-muted hover:text-red-500">Remove</button>
          </li>
        ))}
      </ul>
      {adding ? (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (v.name.trim()) add.mutate(); }}>
          <input autoFocus aria-label="Contact name" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder="Name *" className={field} />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <input aria-label="Contact role" value={v.role} onChange={(e) => setV({ ...v, role: e.target.value })} placeholder="Role" className={field} />
            <input aria-label="Contact email" value={v.email} onChange={(e) => setV({ ...v, email: e.target.value })} placeholder="Email" className={field} />
            <input aria-label="Contact phone" value={v.phone} onChange={(e) => setV({ ...v, phone: e.target.value })} placeholder="Phone" className={field} />
          </div>
          <div className="flex flex-wrap justify-end gap-2"><button type="button" onClick={() => setAdding(false)} className="min-h-11 rounded bg-subtle dark:bg-slate-800 px-3 text-xs">Cancel</button><button type="submit" disabled={!v.name.trim() || add.isPending} className="min-h-11 rounded bg-cobble-600 px-4 text-xs text-white disabled:opacity-50">Add person</button></div>
        </form>
      ) : <button type="button" onClick={() => setAdding(true)} className="min-h-11 min-w-11 text-xs text-accent">+ Add a person</button>}
    </Section>
  );
}

function Addresses({ api, id, addresses, onDone }: { api: SalesApi; id: string; addresses: CustomerAddress[]; onDone: () => void }) {
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [v, setV] = useState({ kind: "shipping" as CustomerAddress["kind"], label: "", address: "" });
  const add = useMutation({
    mutationFn: () => api.addAddress(id, { kind: v.kind, label: v.label.trim() || null, address: v.address.trim() }),
    onSuccess: () => { toast.success("Address added"); setV({ kind: "shipping", label: "", address: "" }); setAdding(false); onDone(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const makeDefault = useMutation({ mutationFn: (aid: string) => api.changeAddress(id, aid, { is_default: true }), onSuccess: onDone, onError: (e) => toast.error(errorSentence(e)) });
  const remove = useMutation({ mutationFn: (aid: string) => api.removeAddress(id, aid), onSuccess: () => { toast.success("Address removed"); onDone(); }, onError: (e) => toast.error(errorSentence(e)) });
  return (
    <Section title="Places" count={addresses.length} open={addresses.length > 0}>
      <ul className="space-y-1.5">
        {addresses.map((a) => (
          <li key={a.id} className="flex flex-wrap items-start gap-2 text-sm">
            <div className="min-w-0 basis-full sm:basis-0 sm:flex-1"><div className="text-xs uppercase tracking-widest text-muted">{PLACE_WORDS[a.kind]}{a.label ? ` · ${a.label}` : ""}{a.is_default ? " · default" : ""}</div><div className="whitespace-pre-line break-words">{a.address}</div></div>
            {!a.is_default && <button type="button" disabled={makeDefault.isPending} onClick={() => makeDefault.mutate(a.id)} className="min-h-11 shrink-0 px-2 text-xs text-muted hover:text-accent">Make default</button>}
            <button type="button" disabled={remove.isPending} aria-label={`Remove ${a.kind} address`} onClick={() => remove.mutate(a.id)} className="min-h-11 shrink-0 px-2 text-xs text-muted hover:text-red-500">Remove</button>
          </li>
        ))}
      </ul>
      {adding ? (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (v.address.trim()) add.mutate(); }}>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <select aria-label="Address kind" value={v.kind} onChange={(e) => setV({ ...v, kind: e.target.value as CustomerAddress["kind"] })} className={field}><option value="shipping">Shipping</option><option value="billing">Billing</option><option value="other">Other</option></select>
            <input aria-label="Address label" value={v.label} onChange={(e) => setV({ ...v, label: e.target.value })} placeholder="Name of the place" className={field} />
          </div>
          <textarea autoFocus aria-label="Address" rows={3} value={v.address} onChange={(e) => setV({ ...v, address: e.target.value })} placeholder="Street, city, postcode" className={field} />
          <div className="flex flex-wrap justify-end gap-2"><button type="button" onClick={() => setAdding(false)} className="min-h-11 rounded bg-subtle dark:bg-slate-800 px-3 text-xs">Cancel</button><button type="submit" disabled={!v.address.trim() || add.isPending} className="min-h-11 rounded bg-cobble-600 px-4 text-xs text-white disabled:opacity-50">Add place</button></div>
        </form>
      ) : <button type="button" onClick={() => setAdding(true)} className="min-h-11 min-w-11 text-xs text-accent">+ Add a place</button>}
    </Section>
  );
}

function Notes({ api, id, r, onDone }: { api: SalesApi; id: string; r: Relationship; onDone: () => void }) {
  const toast = useToast();
  const [v, setV] = useState({ kind: "note" as CustomerNoteKind, body: "", follow: "" });
  const add = useMutation({
    mutationFn: () => api.addNote(id, { kind: v.kind, body: v.body.trim(), follow_up_on: v.follow || null }),
    onSuccess: () => { toast.success(v.follow ? "Note kept, follow-up set" : "Note kept"); setV({ kind: "note", body: "", follow: "" }); onDone(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <Section title="What was said" count={r.notes.length} open>
      <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (v.body.trim()) add.mutate(); }}>
        <textarea aria-label="Note" rows={2} value={v.body} onChange={(e) => setV({ ...v, body: e.target.value })} placeholder="They called about the lot that shipped Tuesday…" className={field} />
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <select aria-label="Kind of note" value={v.kind} onChange={(e) => setV({ ...v, kind: e.target.value as CustomerNoteKind })} className={field}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <label className="block min-w-0 text-xs text-muted">Follow up on<input aria-label="Follow up on" type="date" value={v.follow} onChange={(e) => setV({ ...v, follow: e.target.value })} className={field} /></label>
        </div>
        <div className="flex justify-end"><button type="submit" disabled={!v.body.trim() || add.isPending} className="min-h-11 rounded bg-cobble-600 px-4 text-xs text-white disabled:opacity-50">Keep note</button></div>
      </form>
      <ul className="space-y-2">
        {r.notes.map((n) => <NoteRow key={n.id} n={n} />)}
        {r.notes.length === 0 && <li className="text-sm italic text-muted">Nothing written yet.</li>}
      </ul>
    </Section>
  );
}

function NoteRow({ n }: { n: CustomerNote }) {
  return (
    <li className={"rounded border px-3 py-2 text-sm " + (n.kind === "complaint" ? "border-ember-400" : "border-line dark:border-slate-700")}>
      <div className="whitespace-pre-line break-words">{n.body}</div>
      <div className="mt-0.5 text-xs text-muted">{n.kind !== "note" ? `${n.kind[0]!.toUpperCase()}${n.kind.slice(1)} · ` : ""}{n.author_name ?? "Someone"} · {day(n.created_at)}{n.follow_up_on ? ` · follow up ${day(n.follow_up_on)}${n.follow_up_done_at ? ", done" : ""}` : ""}</div>
    </li>
  );
}

function OrderLine({ o }: { o: CustomerOrderRow }) {
  return (
    <li><Link to={`/sales/${o.id}`} className="flex min-h-11 flex-wrap items-baseline gap-x-3 py-1.5 text-sm hover:underline">
      <span className="min-w-0 flex-1">{o.order_number ?? "Order"}<span className="block text-xs text-muted">{o.status}{o.due_date ? ` · due ${day(o.due_date)}` : ""}{o.late ? " · late" : ""}</span></span>
      <span className="tabular-nums">{say(o.total, o.currency)}{o.owed > 0 ? <span className="block text-xs text-muted">owes {say(o.owed, o.currency)}</span> : null}</span>
    </Link></li>
  );
}

function History({ r }: { r: Relationship }) {
  return (
    <Section title="Everything with them" count={r.order_count}>
      <h4 className="text-xs uppercase tracking-widest text-muted">Open orders</h4>
      <ul className="divide-y divide-slate-100 dark:divide-slate-800">{r.open_orders.map((o) => <OrderLine key={o.id} o={o} />)}{r.open_orders.length === 0 && <li className="py-1 text-sm italic text-muted">None open.</li>}</ul>
      {r.jobs.length > 0 && <><h4 className="text-xs uppercase tracking-widest text-muted">Jobs</h4><ul>{r.jobs.map((j) => <li key={j.id} className="py-1 text-sm">{j.detail_url ? <Link to={j.detail_url} className="hover:underline">{j.number ?? j.title}</Link> : j.number ?? j.title}<span className="text-xs text-muted"> {j.status ?? ""}{j.due_date ? ` · due ${day(j.due_date)}` : ""}</span></li>)}</ul></>}
      <h4 className="text-xs uppercase tracking-widest text-muted">Quotes and invoices</h4>
      <ul>{r.documents.map((d) => <li key={d.id} className="py-1 text-sm"><Link to={`/sales/${d.order_id}`} className="hover:underline">{d.number}</Link><span className="text-xs text-muted"> {d.kind === "invoice" ? "Invoice" : "Quote"} · {d.order_number ?? ""} · {day(d.created_at)}</span></li>)}{r.documents.length === 0 && <li className="py-1 text-sm italic text-muted">None yet.</li>}</ul>
      <h4 className="text-xs uppercase tracking-widest text-muted">Shipments</h4>
      <ul>{r.shipments.map((s) => <li key={`${s.order_id}${s.tracking_number}`} className="py-1 text-sm">{s.order_number ?? "Order"}<span className="text-xs text-muted"> {[s.carrier, s.tracking_number, day(s.shipped_at)].filter(Boolean).join(" · ")}</span></li>)}{r.shipments.length === 0 && <li className="py-1 text-sm italic text-muted">None yet.</li>}</ul>
      <h4 className="text-xs uppercase tracking-widest text-muted">Complaints</h4>
      <ul className="space-y-1">{r.complaints.map((n) => <NoteRow key={n.id} n={n} />)}{r.complaints.length === 0 && <li className="py-1 text-sm italic text-muted">None.</li>}</ul>
    </Section>
  );
}
