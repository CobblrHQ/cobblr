// The vendor side: bills, what arrived without one, payment runs and checks.
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { errorSentence, Modal, MoneyInput, NumberField, QueryError, RecordFormModal, useConfirm, useToast } from "@cobblr/platform-web";
import { addDays, dayHere, dayLabel } from "@cobblr/platform-contract/day";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { AccountingApiError, type AccountingApi, type Bank, type Payee, type Receipt } from "./api.js";
import { Buttons, OpenTab } from "./open.js";
import { DownloadButton, field, Labeled, money, quiet, useBooksChanged } from "./shared.js";

interface Props { api: AccountingApi; orgSlug: string; onItem: (id: string) => void }

export function PayablesTab(props: Props) {
  const { api, orgSlug } = props;
  const [form, setForm] = useState<"bill" | "run" | "checks" | null>(null);
  const [from, setFrom] = useState<Receipt[]>([]);
  const waiting = useQuery({ queryKey: ["accounting", orgSlug, "receipts"], queryFn: () => api.receipts() });
  const vendors = new Map<string, Receipt[]>();
  // One bill is one vendor's, in one currency, counted at one rate.
  for (const r of waiting.data?.items ?? []) vendors.set(`${r.party_id ?? r.party_name}|${r.currency}|${r.fx_rate}`, [...(vendors.get(`${r.party_id ?? r.party_name}|${r.currency}|${r.fx_rate}`) ?? []), r]);
  return (
    <div className="space-y-6">
      <OpenTab {...props} side="payable" extra={<>
        <button type="button" className={quiet} onClick={() => setForm("checks")}>Runs and checks</button>
        <button type="button" className={quiet} onClick={() => setForm("run")}>Pay bills</button>
        <button type="button" className={quiet} onClick={() => { setFrom([]); setForm("bill"); }}><Plus size={14} /> Enter a bill</button>
      </>} />
      {waiting.isError && <QueryError what="what arrived" onRetry={() => void waiting.refetch()} />}
      {vendors.size > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">Arrived, waiting for a bill</h2>
          <ul className="divide-y divide-line rounded border border-line dark:divide-slate-800 dark:border-slate-700">
            {[...vendors.entries()].map(([key, rs]) => (
              <li key={key} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm">
                <span className="min-w-0"><span className="block break-words font-medium">{rs[0]!.party_name}</span><span className="block break-words text-xs text-muted">{rs.slice(0, 4).map((r) => `${r.left_qty} ${r.description || "items"}`).join(", ")}{rs.length > 4 ? ` and ${rs.length - 4} more` : ""}</span></span>
                <span className="flex items-center gap-3"><span className="tabular-nums">{money(roundMoneyAmount(rs.reduce((n, r) => n + (r.left_amount ?? 0), 0), rs[0]!.currency), rs[0]!.currency)}</span><button type="button" className={quiet} onClick={() => { setFrom(rs); setForm("bill"); }}>Enter its bill</button></span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {form === "bill" && <BillForm api={api} orgSlug={orgSlug} receipts={from} onClose={() => setForm(null)} />}
      {form === "run" && <RunForm api={api} orgSlug={orgSlug} onDone={() => setForm("checks")} onClose={() => setForm(null)} />}
      {form === "checks" && <RunsSheet api={api} orgSlug={orgSlug} onClose={() => setForm(null)} />}
    </div>
  );
}

interface Line { key: number; receipt: Receipt | null; use: boolean; account: string; description: string; qty: number | null; amount: number | null }
let nextKey = 0;
const blank = (): Line => ({ key: nextKey++, receipt: null, use: true, account: "", description: "", qty: null, amount: null });

function BillForm({ api, orgSlug, receipts, onClose }: { api: AccountingApi; orgSlug: string; receipts: Receipt[]; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const changed = useBooksChanged(orgSlug);
  const accounts = useQuery({ queryKey: ["accounting", orgSlug, "accounts"], queryFn: () => api.accounts() });
  const settings = useQuery({ queryKey: ["accounting", orgSlug, "settings"], queryFn: () => api.settings() });
  const [vendor, setVendor] = useState(receipts[0]?.party_name ?? "");
  const [number, setNumber] = useState("");
  const [day, setDay] = useState(dayHere());
  const [due, setDue] = useState(addDays(dayHere(), 30));
  const [lines, setLines] = useState<Line[]>(() => (receipts.length ? receipts.map((r) => ({ ...blank(), receipt: r, qty: r.left_qty, amount: r.left_amount })) : [blank()]));
  const currency = receipts[0]?.currency ?? settings.data?.currency ?? "USD";
  const set = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const used = lines.filter((l) => l.use && l.amount);
  const total = roundMoneyAmount(used.reduce((n, l) => n + (l.amount ?? 0), 0), currency);
  const ready = vendor.trim() && number.trim() && used.length > 0 && total > 0 && used.every((l) => l.receipt ? l.qty : l.account);
  const save = useMutation({
    mutationFn: (accept: boolean) => api.enterBill({
      ...(receipts.length ? {} : { vendor: vendor.trim() }), number: number.trim(), date: day, due_on: due, currency, accept_differences: accept,
      lines: used.map((l) => ({ amount: l.amount!, ...(l.receipt ? { receipt: l.receipt.id, qty: l.qty! } : { account: l.account }), ...(l.description.trim() ? { description: l.description.trim() } : {}) })),
    }),
    onSuccess: () => { toast.success("Bill entered"); changed(); onClose(); },
    onError: async (e) => {
      if (!(e instanceof AccountingApiError) || e.code !== "differs") { toast.error(errorSentence(e)); return; }
      // The bill, the order and the arrival don't agree: a person decides, having read how.
      if (await confirm({ title: "This bill doesn't match", message: errorSentence(e), confirmLabel: "Post it as it is", cancelLabel: "Go back" })) save.mutate(true);
    },
  });
  // draft-not-kept: a bill is typed in one go from the paper in hand, and nothing is owed until it is entered.
  return (
    <RecordFormModal open onClose={onClose} title={receipts.length ? `Bill from ${vendor}` : "Enter a bill"}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ready) save.mutate(false); }}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {!receipts.length && <Labeled label="Vendor"><input autoFocus className={field} value={vendor} maxLength={300} onChange={(e) => setVendor(e.target.value)} /></Labeled>}
          <Labeled label="Bill number"><input className={field} value={number} maxLength={100} onChange={(e) => setNumber(e.target.value)} /></Labeled>
          <Labeled label="Bill day"><input type="date" className={field} value={day} onChange={(e) => e.target.value && setDay(e.target.value)} /></Labeled>
          <Labeled label="Due"><input type="date" className={field} value={due} min={day} onChange={(e) => e.target.value && setDue(e.target.value)} /></Labeled>
        </div>
        <ul className="space-y-3">
          {lines.map((l, i) => (
            <li key={l.key} className="space-y-2 rounded border border-line p-3 dark:border-slate-700">
              {l.receipt ? (
                <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={l.use} onChange={(e) => set(l.key, { use: e.target.checked })} /><span className="min-w-0 break-words">{l.receipt.description || "Goods"}<span className="block text-xs text-muted">{l.receipt.left_qty} arrived {dayLabel(l.receipt.received_on)}{l.receipt.order_number ? `, order ${l.receipt.order_number}` : ""}{l.receipt.left_amount == null ? ", bill decides the cost" : ""}{l.receipt.posting_note ? ` ${l.receipt.posting_note}` : ""}</span></span></label>
              ) : (
                <div className="flex items-end gap-2"><div className="min-w-0 flex-1"><Labeled label={`Account ${i + 1}`}><select className={field} value={l.account} onChange={(e) => set(l.key, { account: e.target.value })}><option value="">Choose an account</option>{(accounts.data?.items ?? []).filter((a) => !a.archived && a.role !== "receivable" && a.role !== "payable").map((a) => <option key={a.id} value={a.id}>{a.number} {a.name}</option>)}</select></Labeled></div>
                  <button type="button" aria-label={`Remove line ${i + 1}`} title="Remove this line" disabled={lines.length < 2} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} className="inline-flex h-11 w-11 items-center justify-center text-muted disabled:opacity-30"><Trash2 size={16} /></button></div>
              )}
              {l.use && <div className="grid grid-cols-2 gap-2">
                {l.receipt ? <Labeled label="Quantity billed"><NumberField className={field} min={0} value={l.qty} onChange={(qty) => set(l.key, { qty })} onClear={() => set(l.key, { qty: null })} /></Labeled>
                  : <Labeled label="For"><input className={field} value={l.description} maxLength={500} onChange={(e) => set(l.key, { description: e.target.value })} /></Labeled>}
                <Labeled label={`Amount (${currency})`}><MoneyInput ariaLabel={`Amount on line ${i + 1}`} live storage="amount" currency={currency} value={l.amount} onCommit={(v) => set(l.key, { amount: v })} className={field} /></Labeled>
              </div>}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-2"><button type="button" className={quiet} onClick={() => setLines((ls) => [...ls, blank()])}><Plus size={14} /> Add a line</button><p role="status" className="text-sm font-semibold tabular-nums">Total {money(total, currency)}</p></div>
        <Buttons onClose={onClose} label="Enter the bill" disabled={!ready || save.isPending} />
      </form>
    </RecordFormModal>
  );
}

function RunForm({ api, orgSlug, onDone, onClose }: { api: AccountingApi; orgSlug: string; onDone: () => void; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const changed = useBooksChanged(orgSlug);
  const [by, setBy] = useState(addDays(dayHere(), 7));
  const [method, setMethod] = useState<"check" | "ach">("check");
  const [bank, setBank] = useState("");
  const [off, setOff] = useState<Record<string, boolean>>({});
  const banks = useQuery({ queryKey: ["accounting", orgSlug, "banks"], queryFn: () => api.banks() });
  const due = useQuery({ queryKey: ["accounting", orgSlug, "due", by], queryFn: () => api.dueBills(by) });
  const bills = due.data?.items ?? [];
  const chosen = bills.filter((b) => !off[b.id] && b.currency === "USD");
  const from = bank || banks.data?.items[0]?.id || "";
  const total = roundMoneyAmount(chosen.reduce((n, b) => n + b.open, 0), "USD");
  const vendors = new Set(chosen.map((b) => b.party_key)).size;
  const pay = useMutation({ mutationFn: () => api.payBills({ bank: from, method, bills: chosen.map((b) => ({ id: b.id })) }), onSuccess: () => { toast.success("Payment run made"); changed(); onDone(); }, onError: (e) => toast.error(errorSentence(e)) });
  if (banks.data && !banks.data.items.length) return <Modal open onClose={onClose} title="Pay bills" size="sm"><p className="text-sm">Add the bank account you pay from in Settings first. Payments made another way are recorded with Record a payment.</p></Modal>;
  return (
    <RecordFormModal open onClose={onClose} title="Pay bills">
      <form className="space-y-4" onSubmit={async (e) => {
        e.preventDefault();
        if (chosen.length && await confirm({ title: `Pay ${money(total, "USD")} to ${vendors} ${vendors === 1 ? "vendor" : "vendors"}?`, message: method === "check" ? "The payments are posted now, and each vendor's check gets the next number. Print and send them after." : "The payments are posted now. Your bank pays them once you upload the ACH file to it.", confirmLabel: "Make the run" })) pay.mutate();
      }}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Labeled label="Bills due by"><input type="date" className={field} value={by} onChange={(e) => e.target.value && setBy(e.target.value)} /></Labeled>
          <Labeled label="Pay by"><select className={field} value={method} onChange={(e) => setMethod(e.target.value as "check" | "ach")}><option value="check">Check</option><option value="ach">ACH file</option></select></Labeled>
          <Labeled label="From"><select className={field} value={from} onChange={(e) => setBank(e.target.value)}>{banks.data?.items.map((b) => <option key={b.id} value={b.id}>{b.bank_name}, ending {b.account_last4}</option>)}</select></Labeled>
        </div>
        {due.isError && <QueryError what="the bills" onRetry={() => void due.refetch()} />}
        {due.data && !bills.length && <p className="text-sm text-muted">No bill is due by then.</p>}
        <ul className="divide-y divide-line rounded border border-line empty:hidden dark:divide-slate-800 dark:border-slate-700">
          {bills.map((b) => <li key={b.id}><label className="flex min-h-11 items-center justify-between gap-3 px-3 py-2 text-sm"><span className="flex min-w-0 items-center gap-2"><input type="checkbox" checked={!off[b.id] && b.currency === "USD"} disabled={b.currency !== "USD"} onChange={(e) => setOff((o) => ({ ...o, [b.id]: !e.target.checked }))} /><span className="min-w-0 break-words">{b.party_name}<span className="block text-xs text-muted">Bill {b.number}{b.due_on ? `, due ${dayLabel(b.due_on)}` : ""}{b.currency !== "USD" ? `, in ${b.currency}: pay it by hand` : ""}</span></span></span><span className="shrink-0 tabular-nums">{money(b.open, b.currency)}</span></label></li>)}
        </ul>
        <p role="status" className="text-sm font-semibold">{vendors} {vendors === 1 ? "vendor" : "vendors"}, {money(total, "USD")}</p>
        <Buttons onClose={onClose} label="Make the run" disabled={!chosen.length || !from || pay.isPending} />
      </form>
    </RecordFormModal>
  );
}

function RunsSheet({ api, orgSlug, onClose }: { api: AccountingApi; orgSlug: string; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const changed = useBooksChanged(orgSlug);
  const runs = useQuery({ queryKey: ["accounting", orgSlug, "runs"], queryFn: () => api.runs() });
  const checks = useQuery({ queryKey: ["accounting", orgSlug, "checks"], queryFn: () => api.checks() });
  const gone = useMutation({ mutationFn: (c: { id: string; reprint: boolean }) => api.voidCheck(c.id, c.reprint), onSuccess: (r) => { toast.success(r.check ? `The payment is now check ${r.check.number}` : `Check ${r.voided} is void`); changed(); }, onError: (e) => toast.error(errorSentence(e)) });
  const all = checks.data?.items ?? [];
  // Checks not printed yet, bank by bank: one print is one account's stock.
  const toPrint = new Map<string, typeof all>();
  for (const c of all) if (c.status === "issued" && !c.printed_at) toPrint.set(c.bank_id, [...(toPrint.get(c.bank_id) ?? []), c]);
  return (
    <Modal open onClose={onClose} title="Runs and checks" size="lg">
      <div className="space-y-5 text-sm">
        {[...toPrint.entries()].map(([bank, cs]) => <div key={bank} className="flex flex-wrap items-center justify-between gap-2 rounded bg-subtle px-3 py-2 dark:bg-slate-800"><span>{cs.length} {cs.length === 1 ? "check" : "checks"} to print, {cs[0]!.bank_name}</span><DownloadButton api={api} path="/checks/print" body={{ checks: cs.map((c) => c.id) }} name="checks.pdf" onDone={changed}>Print</DownloadButton></div>)}
        {runs.data && !runs.data.items.length && <p className="text-muted">No payment run yet. Pay bills makes one.</p>}
        <ul className="divide-y divide-line rounded border border-line empty:hidden dark:divide-slate-800 dark:border-slate-700">
          {runs.data?.items.map((r) => <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"><span>Run {r.number}, {dayLabel(r.run_date)}<span className="block text-xs text-muted">{r.method === "ach" ? "ACH" : "Checks"}, {r.payments} {r.payments === 1 ? "payment" : "payments"}, {r.bank_name}</span></span><span className="flex items-center gap-2 tabular-nums">{money(r.total, "USD")}{r.method === "ach" && r.payments > 0 && <DownloadButton api={api} path={`/runs/${r.id}/ach`} name={`ach-run-${r.number}.txt`}>ACH file</DownloadButton>}</span></li>)}
        </ul>
        {all.length > 0 && <div className="space-y-2"><h3 className="font-semibold">Checks</h3>
          <ul className="divide-y divide-line rounded border border-line dark:divide-slate-800 dark:border-slate-700">
            {all.map((c) => <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"><span className="min-w-0"><span className="block break-words">{c.number}, {c.payee}</span><span className="block text-xs text-muted">{dayLabel(c.check_date)}, {c.status === "void" ? `void${c.void_reason ? `: ${c.void_reason}` : ""}` : c.printed_at ? "printed" : "not printed"}</span></span>
              <span className="flex flex-wrap items-center gap-2"><span className="tabular-nums">{money(c.amount, "USD")}</span>
                {c.status === "issued" && <><button type="button" className={quiet} disabled={gone.isPending} onClick={async () => { if (await confirm({ title: `Print check ${c.number} again?`, message: `Check ${c.number} is void for good and the payment gets the next number.`, confirmLabel: "New number" })) gone.mutate({ id: c.id, reprint: true }); }}>New number</button>
                  <button type="button" className={quiet} disabled={gone.isPending} onClick={async () => { if (await confirm({ title: `Void check ${c.number}?`, message: "Its payment is void too, and the bills it paid are open again. Tell your bank if it was already sent.", confirmLabel: "Void", destructive: true })) gone.mutate({ id: c.id, reprint: false }); }}>Void</button></>}</span></li>)}
          </ul></div>}
      </div>
    </Modal>
  );
}

/** Where a vendor's check is sent and their ACH goes. The number is typed in and never shown again. */
export function PayeeForm({ api, orgSlug, party, name, onClose }: { api: AccountingApi; orgSlug: string; party: string; name: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ["accounting", orgSlug, "payee", party], queryFn: () => api.payee(party) });
  return (
    <Modal open onClose={onClose} title={`Paying ${name}`} size="sm">
      {q.isError && <QueryError what="their details" onRetry={() => void q.refetch()} />}
      {q.data && <PayeeFields api={api} orgSlug={orgSlug} party={party} payee={q.data.payee} onClose={onClose} />}
    </Modal>
  );
}

function PayeeFields({ api, orgSlug, party, payee, onClose }: { api: AccountingApi; orgSlug: string; party: string; payee: Payee | null; onClose: () => void }) {
  const toast = useToast();
  const changed = useBooksChanged(orgSlug);
  const [f, bind] = useFields(() => ({ address: payee?.address ?? "", routing: payee?.routing ?? "", account_number: "", account_type: payee?.account_type ?? "checking" }));
  const save = useMutation({ mutationFn: (body: Record<string, string>) => api.savePayee({ vendor: party, ...body }), onSuccess: () => { toast.success("Saved"); changed(); onClose(); }, onError: (e) => toast.error(errorSentence(e)) });
  // draft-not-kept: bank details are never kept in the browser.
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v))); }}>
      <Labeled label="Address on their checks"><textarea rows={3} maxLength={300} className={field} {...bind("address")} /></Labeled>
      <Labeled label="Routing number"><input inputMode="numeric" autoComplete="off" className={field} {...bind("routing")} /></Labeled>
      <Labeled label={payee?.account_last4 ? `Account number (saved, ending ${payee.account_last4})` : "Account number"}><input inputMode="numeric" autoComplete="off" className={field} {...bind("account_number")} /></Labeled>
      <Labeled label="Kind of account"><select className={field} {...bind("account_type")}><option value="checking">Checking</option><option value="savings">Savings</option></select></Labeled>
      <p className="text-xs text-muted">Call the vendor on a number you already have before you change where their money goes. A changed account in an email is the usual way payments are stolen.</p>
      <Buttons onClose={onClose} label="Save" disabled={save.isPending} />
    </form>
  );
}

/** A dialog's text fields as one draft, taken when it opens and saved whole. */
function useFields<T extends Record<string, string>>(from: () => T) {
  const [f, setF] = useState(from);
  const bind = (k: keyof T & string) => ({ name: k, value: f[k], onChange: (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value })) });
  return [f, bind] as const;
}

const DATE_FORMATS = ["MM/DD/YYYY", "YYYY-MM-DD", "YYYYMMDD", "MMDDYYYY", "MMDDYY"] as const;
export function BanksSection({ api, orgSlug }: { api: AccountingApi; orgSlug: string }) {
  const banks = useQuery({ queryKey: ["accounting", orgSlug, "banks"], queryFn: () => api.banks() });
  const [editing, setEditing] = useState<Bank | "new" | null>(null);
  const [from, setFrom] = useState(dayHere());
  const [to, setTo] = useState(dayHere());
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-sm font-semibold">Bank accounts you pay from</h2><button type="button" className={quiet} onClick={() => setEditing("new")}><Plus size={14} /> Add a bank account</button></div>
      {banks.isError && <QueryError what="the bank accounts" onRetry={() => void banks.refetch()} />}
      {banks.data && !banks.data.items.length && <p className="text-sm text-muted">Add one to print checks, make ACH files and give your bank a positive pay file.</p>}
      {!!banks.data?.items.length && <>
        <ul className="divide-y divide-line rounded border border-line dark:divide-slate-800 dark:border-slate-700">
          {banks.data.items.map((b) => <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"><span className="min-w-0">{b.bank_name}, ending {b.account_last4}<span className="block text-xs text-muted">{b.account_no} {b.account_name}, next check {b.next_check_no}</span></span><span className="flex gap-2"><DownloadButton api={api} path={`/banks/${b.id}/positive-pay?from=${from}&to=${to}`} name={`positive-pay-${to}.${b.positive_pay.format === "csv" ? "csv" : "txt"}`}>Positive pay file</DownloadButton><button type="button" className={quiet} onClick={() => setEditing(b)}>Change</button></span></li>)}
        </ul>
        <div className="flex flex-wrap items-end gap-2"><Labeled label="Checks from"><input type="date" className={field} value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Labeled><Labeled label="to"><input type="date" className={field} value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></Labeled></div>
        <p className="text-sm text-muted">A positive pay file lists the checks you wrote and voided on those days, so the bank refuses any other.</p>
      </>}
      {editing && <BankForm api={api} orgSlug={orgSlug} bank={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function BankForm({ api, orgSlug, bank, onClose }: { api: AccountingApi; orgSlug: string; bank: Bank | null; onClose: () => void }) {
  const toast = useToast();
  const changed = useBooksChanged(orgSlug);
  const accounts = useQuery({ queryKey: ["accounting", orgSlug, "accounts"], queryFn: () => api.accounts() });
  const [f, bind] = useFields(() => ({
    account: "", account_number: "", bank_name: bank?.bank_name ?? "", routing: bank?.routing ?? "", ach_company_id: bank?.ach_company_id ?? "", shop_address: bank?.shop_address ?? "", position: bank?.check_layout.position ?? "top",
    date_format: bank?.positive_pay.date_format ?? "MM/DD/YYYY", issued: bank?.positive_pay.issued_code ?? "I", void: bank?.positive_pay.void_code ?? "V",
  }));
  const [ticks, setTicks] = useState(() => ({ signature_line: bank?.check_layout.signature_line ?? true, header: bank?.positive_pay.header ?? true }));
  const [next, setNext] = useState<number | null>(() => bank?.next_check_no ?? 1001);
  const [move, setMove] = useState(() => ({ x: bank?.check_layout.offset_x ?? 0, y: bank?.check_layout.offset_y ?? 0 }));
  const inChart = (accounts.data?.items ?? []).filter((a) => !a.archived && a.type === "asset" && (!a.role || a.role === "bank"));
  const [layout, setLayout] = useState(() => JSON.stringify(bank?.positive_pay.format === "fixed" ? bank.positive_pay : null, null, 2));
  const [format, setFormat] = useState(bank?.positive_pay.format ?? "csv");
  const save = useMutation({ mutationFn: (body: unknown) => api.saveBank(body), onSuccess: () => { toast.success("Bank account saved"); changed(); onClose(); }, onError: (e) => toast.error(errorSentence(e)) });
  // draft-not-kept: bank details are never kept in the browser.
  return (
    <Modal open onClose={onClose} title={bank ? "Change the bank account" : "Add a bank account"} size="lg">
      <form className="space-y-4" onSubmit={(e) => {
        e.preventDefault();
        let positive_pay: unknown;
        if (format === "csv") positive_pay = { format: "csv", header: ticks.header, date_format: f.date_format, amount: "decimal", issued_code: f.issued.trim() || "I", void_code: f.void.trim() || "V", line_end: "crlf", fields: ["account", "number", "date", "amount", "payee", "status"].map((x) => ({ field: x })) };
        // An empty box keeps the documented layout, which the server fills in.
        else try { positive_pay = layout.trim() && layout.trim() !== "null" ? JSON.parse(layout) : { format: "fixed" }; } catch { toast.error("The layout is not valid JSON."); return; }
        save.mutate({
          account: bank?.account_id ?? (f.account || inChart[0]?.id || ""), bank_name: f.bank_name.trim(), routing: f.routing.trim(), ...(f.account_number.trim() ? { account_number: f.account_number.trim() } : {}), shop_address: f.shop_address.trim() || null, next_check_no: next ?? undefined, ach_company_id: f.ach_company_id.trim() || null,
          check_layout: { position: f.position, micr: false, signature_line: ticks.signature_line, offset_x: move.x, offset_y: move.y }, positive_pay,
        });
      }}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {!bank && <Labeled label="Account in your chart"><select className={field} {...bind("account")} value={f.account || inChart[0]?.id || ""}>{inChart.map((a) => <option key={a.id} value={a.id}>{a.number} {a.name}</option>)}</select></Labeled>}
          <Labeled label="Bank"><input required maxLength={100} className={field} {...bind("bank_name")} /></Labeled>
          <Labeled label="Routing number"><input required inputMode="numeric" autoComplete="off" className={field} {...bind("routing")} /></Labeled>
          <Labeled label={bank ? `Account number (saved, ending ${bank.account_last4})` : "Account number"}><input required={!bank} inputMode="numeric" autoComplete="off" className={field} {...bind("account_number")} /></Labeled>
          <Labeled label="Next check number"><NumberField integer min={1} className={field} value={next} onChange={setNext} onClear={() => setNext(null)} /></Labeled>
          <Labeled label="Company id for ACH, from your bank"><input minLength={10} maxLength={10} className={field} {...bind("ach_company_id")} /></Labeled>
        </div>
        <fieldset className="space-y-3"><legend className="text-sm font-semibold">Checks</legend>
          <p className="text-xs text-muted">Use check stock with the bank's numbers already printed along the bottom, three parts to a page.</p>
          <Labeled label="Your address on the check"><textarea rows={2} maxLength={300} className={field} {...bind("shop_address")} /></Labeled>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Labeled label="The check is at the"><select className={field} {...bind("position")}><option value="top">Top</option><option value="middle">Middle</option><option value="bottom">Bottom</option></select></Labeled>
            <Labeled label="Move right (points)"><NumberField min={-72} max={72} className={field} value={move.x} onChange={(x) => setMove((m) => ({ ...m, x }))} /></Labeled>
            <Labeled label="Move up (points)"><NumberField min={-72} max={72} className={field} value={move.y} onChange={(y) => setMove((m) => ({ ...m, y }))} /></Labeled>
          </div>
          <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={ticks.signature_line} onChange={(e) => setTicks((x) => ({ ...x, signature_line: e.target.checked }))} /> Print a signature line</label>
        </fieldset>
        <fieldset className="space-y-3"><legend className="text-sm font-semibold">Positive pay file</legend>
          <Labeled label="What your bank reads"><select className={field} value={format} onChange={(e) => setFormat(e.target.value as "csv" | "fixed")}><option value="csv">Comma separated (CSV)</option><option value="fixed">Fixed width</option></select></Labeled>
          {format === "csv" ? <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Labeled label="Dates"><select className={field} {...bind("date_format")}>{DATE_FORMATS.map((d) => <option key={d}>{d}</option>)}</select></Labeled>
            <Labeled label="Code for issued"><input maxLength={20} className={field} {...bind("issued")} /></Labeled>
            <Labeled label="Code for void"><input maxLength={20} className={field} {...bind("void")} /></Labeled>
            <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={ticks.header} onChange={(e) => setTicks((x) => ({ ...x, header: e.target.checked }))} /> Column names first</label>
          </div> : <Labeled label="Columns, as your bank lists them (JSON). Leave it empty for the standard layout."><textarea rows={8} className={field} value={layout === "null" ? "" : layout} onChange={(e) => setLayout(e.target.value)} /></Labeled>}
        </fieldset>
        <Buttons onClose={onClose} label="Save" disabled={save.isPending} />
      </form>
    </Modal>
  );
}
