// Opening balances: three lists from the program the shop leaves, each from a
// spreadsheet, checked against each other before anything is posted.
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { errorSentence, RecordFormModal, useConfirm, useToast } from "@cobblr/platform-web";
import { dayLabel } from "@cobblr/platform-contract/day";
import { guessColumns, PART_LABEL, PARTS, readRows, type Columns, type OpeningKind, type Sheet, type TrialRow } from "../opening-sheet.js";
import type { AccountingApi, AccountType, OpeningPlan } from "./api.js";
import { Buttons } from "./open.js";
import { field, Labeled, money, quiet, useBooksChanged } from "./shared.js";

const KINDS: ReadonlyArray<{ kind: OpeningKind; label: string; hint: string }> = [
  { kind: "trial_balance", label: "Trial balance", hint: "Every account and its balance" },
  { kind: "receivable", label: "Open invoices", hint: "What customers still owe, one row per invoice" },
  { kind: "payable", label: "Open bills", hint: "What you still owe vendors, one row per bill" },
];
interface Picked { filename: string; sheets: Sheet[]; at: number; columns: Columns }
const TYPE_LABEL: Record<AccountType, string> = { asset: "Asset", liability: "Liability", equity: "Equity", income: "Income", expense: "Expense" };

export function OpeningSection({ api, orgSlug, startsOn }: { api: AccountingApi; orgSlug: string; startsOn: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <h2 className="text-sm font-semibold">Opening balances</h2>
      <p className="text-sm text-muted">Bring in the trial balance, open invoices and open bills from the program you leave, as they stood the day before {dayLabel(startsOn)}.</p>
      <button type="button" className={quiet} onClick={() => setOpen(true)}>Bring in opening balances</button>
      {open && <OpeningForm api={api} orgSlug={orgSlug} onClose={() => setOpen(false)} />}
    </div>
  );
}

const base64 = (f: File) => new Promise<string>((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(",")[1] ?? "");
  r.onerror = () => no(new Error("That file could not be read."));
  r.readAsDataURL(f);
});

function OpeningForm({ api, orgSlug, onClose }: { api: AccountingApi; orgSlug: string; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const changed = useBooksChanged(orgSlug);
  const [picked, setPicked] = useState<Partial<Record<OpeningKind, Picked>>>({});
  /** What a person chose for an account of the file: an account's id here, or "new:" and its kind. */
  const [choice, setChoice] = useState<Record<string, string>>({});
  const chart = useQuery({ queryKey: ["accounting", orgSlug, "accounts"], queryFn: () => api.accounts() });
  const [plan, setPlan] = useState<OpeningPlan | null>(null);
  const fail = (e: unknown) => toast.error(errorSentence(e));
  // Anything changed makes the last check out of date.
  const put = (kind: OpeningKind, p: Picked | undefined) => { setPlan(null); setPicked((x) => ({ ...x, [kind]: p })); };
  const read = useMutation({
    mutationFn: async ({ kind, file }: { kind: OpeningKind; file: File }) => {
      const r = await api.readSheet(await base64(file), file.name);
      const sheets = r.sheets.map((s) => ({ name: s.name, columns: s.columns, rows: s.preview })).filter((s) => s.rows.length);
      if (!sheets.length) throw new Error("There are no rows in that file.");
      return { kind, picked: { filename: file.name, sheets, at: 0, columns: guessColumns(sheets[0]!.columns, kind) } };
    },
    onSuccess: (r) => put(r.kind, r.picked), onError: fail,
  });
  const rows = (kind: OpeningKind) => { const p = picked[kind]; return p ? readRows(p.sheets[p.at]!, kind, p.columns) : { trial: [], open: [], unread: [] }; };
  const parts = { trial_balance: rows("trial_balance"), receivable: rows("receivable"), payable: rows("payable") };
  const body = () => ({
    trial_balance: parts.trial_balance.trial.map((r): TrialRow => { const to = choice[r.account]; return !to ? r : to.startsWith("new:") ? { ...r, into: "new", type: to.slice(4) as AccountType } : { ...r, into: to }; }),
    receivable: parts.receivable.open, payable: parts.payable.open,
  });
  const unread = KINDS.flatMap(({ kind, label }) => parts[kind].unread.map((u) => `${label}, row ${u.row}: ${u.why}`));
  const check = useMutation({ mutationFn: () => api.checkOpening(body()), onSuccess: setPlan, onError: fail });
  const post = useMutation({ mutationFn: (accept: boolean) => api.importOpening({ ...body(), accept_differences: accept }), onSuccess: () => { toast.success("Opening balances are in the books"); changed(); onClose(); }, onError: fail });
  const any = KINDS.some(({ kind }) => parts[kind].trial.length + parts[kind].open.length > 0);
  const busy = read.isPending || check.isPending || post.isPending;
  const ready = !!plan && !plan.problems.length;
  const asked = plan?.accounts.filter((a) => a.how !== "matched") ?? [];
  const matched = plan?.accounts.filter((a) => a.how === "matched") ?? [];
  // A changed answer is checked again, with the list kept in view.
  const send = (a: string, to: string) => { setChoice((g) => ({ ...g, [a]: to })); setPlan((p) => p && { ...p, problems: ["Check them again with what you chose."] }); };
  // draft-not-kept: the lists live in the files they came from; nothing is typed here that a second look would not guess again.
  return (
    <RecordFormModal open onClose={onClose} title="Bring in opening balances">
      <form className="space-y-5" onSubmit={async (e) => {
        e.preventDefault();
        if (!ready) { check.mutate(); return; }
        const warn = [...(plan!.differs ?? []), ...(unread.length ? [`${unread.length} ${unread.length === 1 ? "row" : "rows"} could not be read and will be left out.`] : [])];
        if (!warn.length || await confirm({ title: "These don't tie yet", message: `${warn.join(" ")} You can go back and fix the file, or post it and let the difference sit in Opening balances.`, confirmLabel: "Post it anyway", cancelLabel: "Go back" })) post.mutate(warn.length > 0);
      }}>
        {KINDS.map(({ kind, label, hint }) => {
          const p = picked[kind];
          const got = parts[kind];
          return (
            <fieldset key={kind} className="space-y-2 rounded border border-line p-3 dark:border-slate-700">
              <legend className="px-1 text-sm font-semibold">{label}</legend>
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="min-w-0 break-words text-muted">{p ? `${p.filename}: ${got.trial.length + got.open.length} ${got.trial.length + got.open.length === 1 ? "row" : "rows"}` : hint}</span>
                <label className={quiet + " cursor-pointer focus-within:ring-2"}>{p ? "Another file" : "Choose a file"}<input type="file" className="sr-only" aria-label={`${label} file`} accept=".xlsx,.xls,.ods,.csv,.tsv" disabled={busy} onChange={(e) => { const file = e.target.files?.[0]; if (file) read.mutate({ kind, file }); e.target.value = ""; }} /></label>
              </div>
              {p && <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {p.sheets.length > 1 && <Labeled label="Sheet"><select className={field} value={p.at} onChange={(e) => { const at = Number(e.target.value); put(kind, { ...p, at, columns: guessColumns(p.sheets[at]!.columns, kind) }); }}>{p.sheets.map((s, i) => <option key={i} value={i}>{s.name}</option>)}</select></Labeled>}
                {PARTS[kind].map((part) => <Labeled key={part} label={PART_LABEL[part]}><select className={field} value={p.columns[part] ?? ""} onChange={(e) => { const columns = { ...p.columns }; if (e.target.value === "") delete columns[part]; else columns[part] = Number(e.target.value); put(kind, { ...p, columns }); }}><option value="">Not in this file</option>{p.sheets[p.at]!.columns.map((c, i) => <option key={i} value={i}>{c.header || `Column ${i + 1}`}</option>)}</select></Labeled>)}
              </div>}
            </fieldset>
          );
        })}
        {unread.length > 0 && <div className="text-sm"><p className="font-semibold">Rows that can't be read</p><ul className="list-disc pl-5 text-muted">{unread.slice(0, 5).map((u) => <li key={u}>{u}</li>)}{unread.length > 5 && <li>and {unread.length - 5} more</li>}</ul></div>}
        {plan && <div className="space-y-3 text-sm" role="status">
          {plan.problems.length > 0 && <ul className="list-disc space-y-1 pl-5 text-ember-700 dark:text-ember-300">{plan.problems.slice(0, 8).map((x) => <li key={x}>{x}</li>)}</ul>}
          <p>As of {dayLabel(plan.as_of)}: debits {money(plan.debits, plan.currency)}, credits {money(plan.credits, plan.currency)}, {plan.new_items} open {plan.new_items === 1 ? "item" : "items"}{plan.known_items ? `, and ${plan.known_items} already here that ${plan.known_items === 1 ? "is" : "are"} left alone` : ""}.</p>
          <ul className="space-y-1">{plan.control.filter((c) => c.trial_balance !== null || c.items || c.already).map((c) => <li key={c.side}>{c.side === "receivable" ? "Accounts receivable" : "Accounts payable"}: open items {money(c.items + c.already, plan.currency)}{c.trial_balance === null ? ". No trial balance to check it against." : c.ties ? ", the same as the trial balance." : `, and the trial balance says ${money(c.trial_balance, plan.currency)}.`}</li>)}</ul>
          {asked.length > 0 && <div className="space-y-2"><p className="font-semibold">Accounts this chart doesn't have by that name</p>
            {asked.map((a) => <div key={a.account} className="grid grid-cols-1 items-center gap-2 sm:grid-cols-2"><span className="min-w-0 break-words">{a.account}{a.name ? ` ${a.name}` : ""}</span><select aria-label={`Where to put ${a.account}`} className={field} value={choice[a.account] ?? (a.how === "new" && a.type ? `new:${a.type}` : "")} onChange={(e) => send(a.account, e.target.value)}>
              <option value="" disabled>Choose where it goes</option>
              <optgroup label="Add it as">{(Object.keys(TYPE_LABEL) as AccountType[]).map((t) => <option key={t} value={`new:${t}`}>{TYPE_LABEL[t]}</option>)}</optgroup>
              <optgroup label="Or put it in">{(chart.data?.items ?? []).filter((x) => !x.archived).map((x) => <option key={x.id} value={x.id}>{x.number} {x.name}</option>)}</optgroup>
            </select></div>)}</div>}
          {matched.length > 0 && <details><summary className="min-h-11 cursor-pointer py-2">{matched.length} {matched.length === 1 ? "account matches" : "accounts match"} the chart</summary><ul className="space-y-1 pl-4 text-muted">{matched.map((a) => <li key={a.account}>{a.account}{a.name ? ` ${a.name}` : ""}: {a.to}</li>)}</ul></details>}
        </div>}
        <Buttons onClose={onClose} label={ready ? "Post them" : "Check them"} disabled={!any || busy} />
      </form>
    </RecordFormModal>
  );
}
