// What customers owe (receivable) and what is owed to vendors (payable): how
// late it is, the items, one item with what settled it, and the forms.
import { randomId } from "@cobblr/platform-contract/random-id";
import { useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Download, Plus } from "lucide-react";
import { errorSentence, Modal, MoneyInput, QueryError, RecordFormModal, SearchInput, useConfirm, useToast } from "@cobblr/platform-web";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { dayHere, dayLabel } from "@cobblr/platform-contract/day";
import type { AccountingApi, Aging, OpenItem, Side } from "./api.js";
import { PayeeForm } from "./payables.js";
import { DownloadButton, field, Labeled, money, primary, quiet, useBooksChanged } from "./shared.js";

export const ITEM_KIND: Record<OpenItem["kind"], string> = { invoice: "Invoice", bill: "Bill", credit: "Credit", payment: "Payment", refund: "Refund" };
const WORDS = {
  receivable: { party: "Customer", none: "Nobody owes anything.", list: "Nothing here yet. An invoice made on a sales order shows up here by itself.", pay: "Record a payment", who: "Who paid" },
  payable: { party: "Vendor", none: "Nothing is owed to a vendor.", list: "Nothing here yet. Enter a bill to start.", pay: "Record a payment", who: "Who was paid" },
} as const;
interface TabProps { api: AccountingApi; orgSlug: string; side: Side; onItem: (id: string) => void; extra?: ReactNode }

export function OpenTab({ api, orgSlug, side, onItem, extra }: TabProps) {
  const [party, setParty] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [text, setText] = useState("");
  const [all, setAll] = useState(false);
  const [limit, setLimit] = useState(100);
  const words = WORDS[side];
  const aging = useQuery({ queryKey: ["accounting", orgSlug, "aging", side], queryFn: () => api.aging(side) });
  const items = useQuery({ queryKey: ["accounting", orgSlug, "items", side, text, all, limit], queryFn: () => api.items({ side, q: text, open: !all, limit }) });
  const a = aging.data;
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <DownloadButton api={api} path={`/aging/${side}?format=csv`} name={`${side}-aging.csv`}><Download size={14} /> CSV</DownloadButton>
        {extra}
        <button type="button" className={primary} onClick={() => setPaying(true)}><Plus size={14} /> {words.pay}</button>
      </div>
      {aging.isError && <QueryError what="what is owed" onRetry={() => void aging.refetch()} />}
      {a && <AgingList aging={a} side={side} onParty={setParty} />}
      {a && !a.control.ties && <p role="alert" className="rounded border border-ember-300 px-3 py-2 text-sm">Open items: {money(a.control.items, a.currency)}. {a.control.account} in the ledger: {money(a.control.ledger, a.currency)}. They should be the same.</p>}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-[min(100%,12rem)] flex-1"><SearchInput value={text} onChange={setText} placeholder={`Find by ${words.party.toLowerCase()} or number`} /></div>
          <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show settled and void</label>
        </div>
        {items.isError && <QueryError what="the items" onRetry={() => void items.refetch()} />}
        {items.data && !items.data.items.length && <p className="text-sm text-muted">{text ? "Nothing matches." : all || side === "payable" ? words.list : "Nothing is open."}</p>}
        <ul className="divide-y divide-line rounded border border-line empty:hidden dark:divide-slate-800 dark:border-slate-700">
          {items.data?.items.map((i) => (
            <li key={i.id}><button type="button" onClick={() => onItem(i.id)} className="flex w-full items-start justify-between gap-3 px-3 py-2.5 text-left text-sm hover:bg-subtle dark:hover:bg-slate-800">
              <span className="min-w-0"><span className="block break-words">{i.party_name}</span><span className="block text-xs text-muted">{ITEM_KIND[i.kind]}{i.number ? ` ${i.number}` : ""}, {dayLabel(i.item_date)}{i.due_on ? `, due ${dayLabel(i.due_on)}` : ""}{i.voided_on ? ", void" : ""}</span></span>
              <span className="shrink-0 text-right tabular-nums">{i.owed ? "" : "−"}{money(i.voided_on ? i.total : i.open || i.total, i.currency)}<span className="block text-xs text-muted">{i.voided_on ? "Void" : i.open === 0 ? "Settled" : i.open < i.total ? `of ${money(i.total, i.currency)}` : "Open"}</span></span>
            </button></li>
          ))}
        </ul>
        {items.data && !items.data.complete && <button type="button" className={quiet} onClick={() => setLimit((n) => Math.min(1000, n + 200))} disabled={limit >= 1000}>{limit >= 1000 ? "Search to reach older items" : `Show more of ${items.data.total?.toLocaleString()}`}</button>}
      </div>
      {paying && <PaymentForm api={api} orgSlug={orgSlug} side={side} onClose={() => setPaying(false)} />}
      {party && <StatementSheet api={api} orgSlug={orgSlug} side={side} party={party} onItem={(id) => { setParty(null); onItem(id); }} onClose={() => setParty(null)} />}
    </section>
  );
}

const LATE = [["current", "Not due"], ["d30", "1 to 30 days late"], ["d60", "31 to 60"], ["d90", "61 to 90"], ["over", "Over 90"], ["unapplied", "Not applied"]] as const;
function AgingList({ aging, side, onParty }: { aging: Aging; side: Side; onParty: (key: string) => void }) {
  if (!aging.rows.length) return <p className="text-sm text-muted">{WORDS[side].none}</p>;
  const late = (r: Aging["totals"]) => LATE.filter(([k]) => r[k] !== 0).map(([k, label]) => <span key={k} className={"whitespace-nowrap " + (k === "over" || k === "d90" ? "text-ember-700 dark:text-ember-300" : "")}>{label} {money(r[k], aging.currency)}</span>);
  return (
    <div className="space-y-2">
      <h2 className="text-sm font-semibold">{side === "receivable" ? "Owed to you" : "You owe"} {money(aging.totals.total, aging.currency)}</h2>
      <ul className="divide-y divide-line rounded border border-line dark:divide-slate-800 dark:border-slate-700">
        {aging.rows.map((r) => (
          <li key={r.party_key}><button type="button" onClick={() => onParty(r.party_key)} className="flex w-full items-start justify-between gap-3 px-3 py-2.5 text-left text-sm hover:bg-subtle dark:hover:bg-slate-800">
            <span className="min-w-0"><span className="block break-words font-medium">{r.party_name}</span><span className="flex flex-wrap gap-x-3 text-xs text-muted">{late(r)}</span></span>
            <span className="shrink-0 tabular-nums">{money(r.total, aging.currency)}</span>
          </button></li>
        ))}
      </ul>
    </div>
  );
}

function StatementSheet({ api, orgSlug, side, party, onItem, onClose }: { api: AccountingApi; orgSlug: string; side: Side; party: string; onItem: (id: string) => void; onClose: () => void }) {
  const today = dayHere();
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [currency, setCurrency] = useState<string | undefined>();
  const [paying, setPaying] = useState(false);
  const q = useQuery({ queryKey: ["accounting", orgSlug, "statement", side, party, from, to, currency ?? ""], queryFn: () => api.statement(side, { party, from, to, currency }), retry: 1 });
  const s = q.data;
  return (
    <Modal open onClose={onClose} title={s?.party_name ?? "Statement"} size="lg">
      <div className="space-y-4">
        <div className="flex flex-wrap items-end gap-2">
          <Labeled label="From"><input type="date" className={field} value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Labeled>
          <Labeled label="To"><input type="date" className={field} value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></Labeled>
          {s && s.currencies.length > 1 && <Labeled label="Currency"><select className={field} value={s.currency} onChange={(e) => setCurrency(e.target.value)}>{s.currencies.map((c) => <option key={c}>{c}</option>)}</select></Labeled>}
          {s && side === "payable" && <button type="button" className={quiet} onClick={() => setPaying(true)}>How they are paid</button>}
          {s && <DownloadButton api={api} path={api.statementPath(side, { party, from, to, currency: s.currency, format: "pdf" })} name={`statement-${to}.pdf`}><Download size={14} /> PDF</DownloadButton>}
        </div>
        {q.isError && <p className="text-sm text-muted">{errorSentence(q.error)}</p>}
        {s && <>
          <p className="flex justify-between text-sm text-muted"><span>Balance before {dayLabel(s.from)}</span><span className="tabular-nums">{money(s.opening, s.currency)}</span></p>
          <ul className="divide-y divide-line border-y border-line empty:hidden dark:divide-slate-800 dark:border-slate-700">
            {s.rows.map((r) => <li key={`${r.id}:${r.kind}`}><button type="button" onClick={() => onItem(r.id)} className="flex w-full justify-between gap-3 py-2.5 text-left text-sm"><span className="min-w-0">{r.kind === "void" ? "Void" : ITEM_KIND[r.kind]} {r.number}<span className="block text-xs text-muted">{dayLabel(r.date)}{r.due_on ? `, due ${dayLabel(r.due_on)}` : ""}</span></span><span className="shrink-0 text-right tabular-nums">{money(r.amount, s.currency)}<span className="block text-xs text-muted">{money(r.balance, s.currency)}</span></span></button></li>)}
          </ul>
          <p className="flex justify-between text-sm font-semibold"><span>Balance</span><span className="tabular-nums">{money(s.closing, s.currency)}</span></p>
        </>}
        {paying && s && <PayeeForm api={api} orgSlug={orgSlug} party={party} name={s.party_name} onClose={() => setPaying(false)} />}
      </div>
    </Modal>
  );
}

export function ItemSheet({ api, orgSlug, id, onEntry, onItem, onClose }: { api: AccountingApi; orgSlug: string; id: string; onEntry: (id: string) => void; onItem: (id: string) => void; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const changed = useBooksChanged(orgSlug);
  const [form, setForm] = useState<"pay" | "credit" | "refund" | "use" | null>(null);
  const q = useQuery({ queryKey: ["accounting", orgSlug, "item", id], queryFn: () => api.item(id), retry: 1 });
  const unmatch = useMutation({ mutationFn: (m: string) => api.unmatch(m), onSuccess: () => { toast.success("Match taken back"); changed(); }, onError: (e) => toast.error(errorSentence(e)) });
  const [cancelledPayment, setCancelledPayment] = useState<string | null>(null);
  const bankCancelled = cancelledPayment === id;
  const gone = useMutation({ mutationFn: () => api.voidItem(id, true, bankCancelled), onSuccess: () => { toast.success("Voided"); changed(); }, onError: (e) => toast.error(errorSentence(e)) });
  const i = q.data;
  const bill = i && (i.kind === "invoice" || i.kind === "bill");
  return (
    <Modal open onClose={onClose} title={i ? `${ITEM_KIND[i.kind]} ${i.number}`.trim() : "Item"} subtitle={i?.party_name} size="lg">
      {q.isError && <p className="text-sm text-muted">There is nothing at this address in the books.</p>}
      {i && (
        <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
            {([["Total", money(i.total, i.currency)], ["Open", i.voided_on ? "Void" : money(i.open, i.currency)], ["Date", dayLabel(i.item_date)], ["Due", i.due_on ? dayLabel(i.due_on) : "Not set"], ...(i.tax ? [["Tax", money(i.tax, i.currency)]] : []), ...(i.method ? [["Paid by", i.method]] : [])] as Array<[string, string]>).map(([k, v]) => <div key={k}><dt className="text-xs text-muted">{k}</dt><dd className="break-words tabular-nums">{v}</dd></div>)}
          </dl>
          <p className="break-words text-muted">{i.memo}. <button type="button" className="min-h-11 text-accent underline" onClick={() => onEntry(i.entry_id)}>Open its entry</button></p>
          {i.matches.length > 0 && (
            <div className="space-y-1"><h3 className="font-semibold">{i.owed ? "Settled by" : "Used on"}</h3>
              <ul className="divide-y divide-line rounded border border-line dark:divide-slate-800 dark:border-slate-700">
                {i.matches.map((m) => <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5"><button type="button" className="min-h-11 text-left" onClick={() => onItem(m.item_id)}>{ITEM_KIND[m.kind]} {m.number}<span className="block text-xs text-muted">{dayLabel(m.applied_on)}</span></button><span className="flex items-center gap-2 tabular-nums">{money(m.amount, i.currency)}<button type="button" className={quiet} disabled={unmatch.isPending} onClick={() => unmatch.mutate(m.id)}>Take back</button></span></li>)}
              </ul></div>
          )}
          {!i.voided_on && (
            <div className="flex flex-wrap gap-2">
              {bill && i.open > 0 && <button type="button" className={primary} onClick={() => setForm("pay")}>Record a payment</button>}
              {bill && <button type="button" className={quiet} onClick={() => setForm("credit")}>Credit</button>}
              {!i.owed && i.open > 0 && <button type="button" className={quiet} onClick={() => setForm("use")}>Use it on an open item</button>}
              {!i.owed && i.open > 0 && <button type="button" className={quiet} onClick={() => setForm("refund")}>{i.side === "receivable" ? "Give it back" : "It was paid back"}</button>}
              {i.bank_cancellation_required && <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={bankCancelled} onChange={(e) => setCancelledPayment(e.target.checked ? id : null)} />I confirmed the bank cancelled this payment</label>}
              <button type="button" className={quiet} disabled={gone.isPending || (i.bank_cancellation_required && !bankCancelled)} onClick={async () => { if (await confirm({ title: `Void this ${ITEM_KIND[i.kind].toLowerCase()}?`, message: i.matches.length ? "Its entry is reversed, and what it was matched with is open again. It can't be brought back." : "Its entry is reversed and it stays listed as void. It can't be brought back.", confirmLabel: "Void", destructive: true })) gone.mutate(); }}>Void</button>
            </div>
          )}
          {form === "pay" && <PaymentForm api={api} orgSlug={orgSlug} side={i.side} item={i} onClose={() => setForm(null)} />}
          {(form === "credit" || form === "refund") && <AmountForm api={api} orgSlug={orgSlug} item={i} what={form} onClose={() => setForm(null)} />}
          {form === "use" && <UseForm api={api} orgSlug={orgSlug} item={i} onClose={() => setForm(null)} />}
        </div>
      )}
    </Modal>
  );
}

/** Where money is kept: the accounts a payment can go into or out of. */
export function MoneyAccount({ api, orgSlug, value, onChange }: { api: AccountingApi; orgSlug: string; value: string; onChange: (id: string) => void }) {
  const q = useQuery({ queryKey: ["accounting", orgSlug, "accounts"], queryFn: () => api.accounts() });
  const holds = (q.data?.items ?? []).filter((a) => !a.archived && (a.role === "bank" || (!a.role && (a.type === "asset" || a.type === "liability"))));
  return <Labeled label="Account"><select className={field} value={value || holds.find((a) => a.role === "bank")?.id || ""} onChange={(e) => onChange(e.target.value)}>{holds.map((a) => <option key={a.id} value={a.id}>{a.number} {a.name}</option>)}</select></Labeled>;
}
const METHODS = [["check", "Check"], ["transfer", "Bank transfer"], ["card", "Card"], ["cash", "Cash"], ["other", "Other"]] as const;

function PaymentForm({ api, orgSlug, side, item, onClose }: { api: AccountingApi; orgSlug: string; side: Side; item?: OpenItem; onClose: () => void }) {
  const toast = useToast();
  const changed = useBooksChanged(orgSlug);
  const aging = useQuery({ queryKey: ["accounting", orgSlug, "aging", side], queryFn: () => api.aging(side), enabled: !item });
  const settings = useQuery({ queryKey: ["accounting", orgSlug, "settings"], queryFn: () => api.settings() });
  const [party, setParty] = useState(item?.party_key ?? "");
  const [other, setOther] = useState("");
  const [amount, setAmount] = useState<number | null>(item?.open ?? null);
  const [day, setDay] = useState(dayHere());
  const [requestId] = useState(() => randomId());
  const [method, setMethod] = useState("check");
  const [reference, setReference] = useState("");
  const [account, setAccount] = useState("");
  const [picked, setPicked] = useState<Record<string, boolean>>(item ? { [item.id]: true } : {});
  const open = useQuery({ queryKey: ["accounting", orgSlug, "items", side, "of", party], queryFn: () => api.items({ side, party, open: true, limit: 200 }), enabled: !!party && party !== "new" });
  const owed = (open.data?.items ?? []).filter((i) => i.owed && i.kind !== "refund").reverse();
  const chosen = owed.filter((i) => picked[i.id]);
  const currency = item?.currency ?? chosen[0]?.currency ?? settings.data?.currency ?? "USD";
  const save = useMutation({
    mutationFn: () => api.recordPayment({ request_id: requestId, side, amount: amount!, date: day, method, ...(reference.trim() ? { reference: reference.trim() } : {}), ...(account ? { account } : {}), ...(chosen.length ? { items: chosen.map((i) => ({ id: i.id })) } : item ? { items: [{ id: item.id }] } : { party: party === "new" ? other.trim() : party }) }),
    onSuccess: (r) => { toast.success(r.on_account ? `Payment recorded, ${money(r.on_account, currency)} stays on account` : "Payment recorded"); changed(); onClose(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const ready = !!amount && (item || (party === "new" ? other.trim() : party));
  // draft-not-kept: a payment is typed in one go from the check or the bank line in hand.
  return (
    <RecordFormModal open onClose={onClose} title={WORDS[side].pay}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (ready) save.mutate(); }}>
        {!item && <Labeled label={WORDS[side].who}><select className={field} value={party} onChange={(e) => { setParty(e.target.value); setPicked({}); }}><option value="">Choose</option>{aging.data?.rows.map((r) => <option key={r.party_key} value={r.party_key}>{r.party_name}</option>)}<option value="new">Someone else</option></select></Labeled>}
        {party === "new" && <Labeled label="Name"><input className={field} value={other} maxLength={300} onChange={(e) => setOther(e.target.value)} /></Labeled>}
        {owed.length > 0 && (
          <fieldset className="space-y-1"><legend className="text-xs text-muted">What it pays</legend>
            {owed.map((i) => <label key={i.id} className="flex min-h-11 items-center justify-between gap-3 text-sm"><span className="flex min-w-0 items-center gap-2"><input type="checkbox" checked={!!picked[i.id]} disabled={!!chosen[0] && chosen[0].currency !== i.currency} onChange={(e) => { const next = { ...picked, [i.id]: e.target.checked }; setPicked(next); setAmount(owed.filter((x) => next[x.id]).reduce((n, x) => roundMoneyAmount(n + x.open, x.currency), 0) || null); }} /><span className="min-w-0 break-words">{ITEM_KIND[i.kind]} {i.number || dayLabel(i.item_date)}{i.due_on ? `, due ${dayLabel(i.due_on)}` : ""}</span></span><span className="shrink-0 tabular-nums">{money(i.open, i.currency)}</span></label>)}
          </fieldset>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Labeled label={`Amount (${currency})`}><MoneyInput ariaLabel="Amount" live storage="amount" currency={currency} value={amount} onCommit={setAmount} className={field} /></Labeled>
          <Labeled label="Day"><input type="date" className={field} value={day} onChange={(e) => e.target.value && setDay(e.target.value)} /></Labeled>
          <Labeled label="How"><select className={field} value={method} onChange={(e) => setMethod(e.target.value)}>{METHODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Labeled>
          <Labeled label="Check number or reference"><input className={field} value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} /></Labeled>
          <MoneyAccount api={api} orgSlug={orgSlug} value={account} onChange={setAccount} />
        </div>
        <p className="text-xs text-muted">This records money that moved. It doesn't move any. Whatever is more than the items chosen stays on account.</p>
        <Buttons onClose={onClose} label="Record" disabled={!ready || save.isPending} />
      </form>
    </RecordFormModal>
  );
}

export function Buttons({ onClose, label, disabled }: { onClose: () => void; label: string; disabled: boolean }) {
  return <div className="flex justify-end gap-2"><button type="button" className={quiet} onClick={onClose}>Cancel</button><button type="submit" className={primary} disabled={disabled}>{label}</button></div>;
}

function AmountForm({ api, orgSlug, item, what, onClose }: { api: AccountingApi; orgSlug: string; item: OpenItem; what: "credit" | "refund"; onClose: () => void }) {
  const toast = useToast();
  const changed = useBooksChanged(orgSlug);
  const [amount, setAmount] = useState<number | null>(what === "refund" ? item.open : null);
  const [note, setNote] = useState("");
  const [account, setAccount] = useState("");
  const save = useMutation<unknown>({
    mutationFn: () => (what === "credit" ? api.credit(item.id, { amount: amount!, ...(note.trim() ? { reason: note.trim() } : {}) }) : api.refund(item.id, { amount: amount!, ...(note.trim() ? { reference: note.trim() } : {}), ...(account ? { account } : {}) })),
    onSuccess: () => { toast.success(what === "credit" ? "Credit made" : "Refund recorded"); changed(); onClose(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <Modal open onClose={onClose} title={what === "credit" ? `Credit on ${item.number || "this item"}` : "Money back"} size="sm">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (amount) save.mutate(); }}>
        <Labeled label={`Amount${what === "credit" && item.tax ? ", tax included" : ""} (${item.currency})`}><MoneyInput ariaLabel="Amount" live storage="amount" currency={item.currency} value={amount} onCommit={setAmount} className={field} /></Labeled>
        <Labeled label={what === "credit" ? "Why" : "Check number or reference"}><input className={field} value={note} maxLength={what === "credit" ? 500 : 100} onChange={(e) => setNote(e.target.value)} /></Labeled>
        {what === "refund" && <MoneyAccount api={api} orgSlug={orgSlug} value={account} onChange={setAccount} />}
        <Buttons onClose={onClose} label={what === "credit" ? "Make the credit" : "Record"} disabled={!amount || save.isPending} />
      </form>
    </Modal>
  );
}

function UseForm({ api, orgSlug, item, onClose }: { api: AccountingApi; orgSlug: string; item: OpenItem; onClose: () => void }) {
  const toast = useToast();
  const changed = useBooksChanged(orgSlug);
  const q = useQuery({ queryKey: ["accounting", orgSlug, "items", item.side, "of", item.party_key], queryFn: () => api.items({ side: item.side, party: item.party_key, open: true, limit: 200 }) });
  const use = useMutation({ mutationFn: (owed: string) => api.match(owed, item.id), onSuccess: () => { toast.success("Used"); changed(); onClose(); }, onError: (e) => toast.error(errorSentence(e)) });
  const owed = (q.data?.items ?? []).filter((i) => i.owed && i.currency === item.currency);
  return (
    <Modal open onClose={onClose} title={`Use ${money(item.open, item.currency)} on`} size="sm">
      {q.data && !owed.length && <p className="text-sm text-muted">Nothing of theirs is open in {item.currency}.</p>}
      <ul className="space-y-2">{owed.map((o) => <li key={o.id}><button type="button" className={quiet + " w-full !justify-between"} disabled={use.isPending} onClick={() => use.mutate(o.id)}><span>{ITEM_KIND[o.kind]} {o.number || dayLabel(o.item_date)}</span><span className="tabular-nums">{money(o.open, o.currency)}</span></button></li>)}</ul>
    </Modal>
  );
}
