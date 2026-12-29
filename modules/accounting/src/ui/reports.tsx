// The three reports. A figure opens the entries behind it.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { QueryError, SegmentedChoice } from "@cobblr/platform-web";
import { dayHere } from "@cobblr/platform-contract/day";
import type { AccountingApi, BalanceSheet, ProfitAndLoss, ReportRow, TrialBalance, Agreement } from "./api.js";
import { DownloadButton, field, Labeled, money } from "./shared.js";

type Name = "profit-and-loss" | "balance-sheet" | "trial-balance" | "agreement";
type OpenAccount = (id: string) => void;

export function ReportsTab({ api, orgSlug, onAccount }: { api: AccountingApi; orgSlug: string; onAccount: OpenAccount }) {
  const today = dayHere();
  const [name, setName] = useState<Name>("profit-and-loss");
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const range = name === "profit-and-loss" ? { from, to } : { to };
  const q = useQuery({ queryKey: ["accounting", orgSlug, "report", name, range], queryFn: () => api.report<unknown>(name, range) });
  const csv = `/reports/${name}?format=csv&to=${to}${name === "profit-and-loss" ? `&from=${from}` : ""}`;
  return (
    <section className="space-y-4">
      <SegmentedChoice label="Report" value={name} onChange={setName} options={[
        { value: "profit-and-loss", label: "Profit and loss" }, { value: "balance-sheet", label: "Balance sheet" }, { value: "trial-balance", label: "Trial balance" }, { value: "agreement", label: "Do the books agree?" },
      ]} />
      <div className="flex flex-wrap items-end gap-3">
        {name === "profit-and-loss" && <Labeled label="From"><input type="date" className={field} value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Labeled>}
        <Labeled label={name === "profit-and-loss" ? "To" : "As of"}><input type="date" className={field} value={to} onChange={(e) => e.target.value && setTo(e.target.value)} /></Labeled>
        <DownloadButton api={api} path={csv} name={`${name}-${to}.csv`}><Download size={14} /> CSV</DownloadButton>
      </div>
      {q.isError && <QueryError what="the report" onRetry={() => void q.refetch()} />}
      {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {q.data !== undefined && name === "profit-and-loss" && <ProfitLoss r={q.data as ProfitAndLoss} onAccount={onAccount} />}
      {q.data !== undefined && name === "balance-sheet" && <Sheet r={q.data as BalanceSheet} onAccount={onAccount} />}
      {q.data !== undefined && name === "agreement" && <AgreementView r={q.data as Agreement} />}
      {q.data !== undefined && name === "trial-balance" && <Trial r={q.data as TrialBalance} onAccount={onAccount} />}
    </section>
  );
}

function AccountName({ id, number, name, onAccount }: { id: string | null; number: string; name: string; onAccount: OpenAccount }) {
  const words = <><span className="text-faint tabular-nums">{number}</span> {name}</>;
  if (!id) return <span className="min-w-0 break-words">{name}</span>;
  return <button type="button" onClick={() => onAccount(id)} className="min-h-11 min-w-0 break-words text-left hover:underline">{words}</button>;
}

function Part({ title, rows, total, currency, onAccount }: { title: string; rows: ReportRow[]; total: number; currency: string; onAccount: OpenAccount }) {
  return (
    <div>
      <h2 className="border-b border-line pb-1 text-xs uppercase tracking-widest text-muted dark:border-slate-700">{title}</h2>
      {rows.length === 0 && <p className="py-2 text-sm text-faint">Nothing posted.</p>}
      <ul>{rows.map((r) => (
        <li key={r.account_id ?? r.name} className="flex min-h-11 items-center justify-between gap-3 border-b border-line text-sm dark:border-slate-800">
          <AccountName id={r.account_id} number={r.number} name={r.name} onAccount={onAccount} /><span className="shrink-0 tabular-nums">{money(r.amount, currency)}</span>
        </li>))}</ul>
      <div className="flex justify-between gap-3 py-2 text-sm font-semibold"><span>Total {title.toLowerCase()}</span><span className="tabular-nums">{money(total, currency)}</span></div>
    </div>
  );
}

function ProfitLoss({ r, onAccount }: { r: ProfitAndLoss; onAccount: OpenAccount }) {
  return (
    <div className="space-y-4">
      <Part title="Income" rows={r.income} total={r.total_income} currency={r.currency} onAccount={onAccount} />
      <Part title="Expenses" rows={r.expenses} total={r.total_expenses} currency={r.currency} onAccount={onAccount} />
      <div className="flex justify-between gap-3 border-t-2 border-line pt-2 font-semibold dark:border-slate-600"><span>{r.net_income < 0 ? "Net loss" : "Net income"}</span><span data-testid="net-income" className="tabular-nums">{money(r.net_income, r.currency)}</span></div>
    </div>
  );
}

function Ties({ ok, children }: { ok: boolean; children: string }) {
  return <p role="status" data-testid="ties" className={"text-sm " + (ok ? "text-moss-700 dark:text-moss-300" : "text-ember-700 dark:text-ember-300")}>{children}</p>;
}

function Sheet({ r, onAccount }: { r: BalanceSheet; onAccount: OpenAccount }) {
  return (
    <div className="space-y-4">
      <Part title="Assets" rows={r.assets} total={r.total_assets} currency={r.currency} onAccount={onAccount} />
      <Part title="Liabilities" rows={r.liabilities} total={r.total_liabilities} currency={r.currency} onAccount={onAccount} />
      <Part title="Equity" rows={r.equity} total={r.total_equity} currency={r.currency} onAccount={onAccount} />
      <Ties ok={r.ties}>{r.ties ? "Assets equal liabilities plus equity." : "Assets do not equal liabilities plus equity."}</Ties>
    </div>
  );
}

function Trial({ r, onAccount }: { r: TrialBalance; onAccount: OpenAccount }) {
  if (!r.rows.length) return <p className="text-sm text-muted">Nothing is posted up to that day.</p>;
  return (
    <div className="space-y-3">
      <table className="w-full table-fixed text-sm">
        <thead><tr className="border-b border-line text-left text-xs text-muted dark:border-slate-700"><th className="w-1/2 py-1 font-normal">Account</th><th className="py-1 text-right font-normal">Debit</th><th className="py-1 text-right font-normal">Credit</th></tr></thead>
        <tbody>{r.rows.map((x) => (
          <tr key={x.account_id} className="border-b border-line dark:border-slate-800">
            <td className="pr-2"><AccountName id={x.account_id} number={x.number} name={x.name} onAccount={onAccount} /></td>
            <td className="break-words text-right tabular-nums">{x.debit ? money(x.debit, r.currency) : ""}</td>
            <td className="break-words text-right tabular-nums">{x.credit ? money(x.credit, r.currency) : ""}</td>
          </tr>))}</tbody>
        <tfoot><tr className="font-semibold"><td className="py-2">Total</td><td data-testid="total-debits" className="break-words py-2 text-right tabular-nums">{money(r.debits, r.currency)}</td><td data-testid="total-credits" className="break-words py-2 text-right tabular-nums">{money(r.credits, r.currency)}</td></tr></tfoot>
      </table>
      <Ties ok={r.ties}>{r.ties ? "Debits equal credits." : "Debits and credits differ."}</Ties>
    </div>
  );
}

function AgreementView({ r }: { r: Agreement }) {
  if (r.books_elsewhere) return <p className="text-sm text-muted">This workspace keeps its books in another program, so there is nothing here to compare.</p>;
  return (
    <div className="space-y-4">
      <Ties ok={r.agree}>{r.agree ? "The books agree with your records." : "The books and your records differ."}</Ties>
      {r.unread.map((u) => <p key={u} className="text-sm text-ember-700 dark:text-ember-300">Left out: {u}</p>)}
      {r.checks.map((c) => (
        <div key={c.key}>
          <h2 className="border-b border-line pb-1 text-xs uppercase tracking-widest text-muted dark:border-slate-700">{c.label}</h2>
          <p className="py-2 text-sm tabular-nums">Your records {money(c.records, r.currency)} · The books {money(c.books, r.currency)}{c.difference ? ` · Difference ${money(c.difference, r.currency)}` : ""}</p>
          <ul>{c.differences.map((d, i) => (
            <li key={i} className="border-b border-line py-2 text-sm dark:border-slate-800">
              <span className="break-words">{d.name}</span>
              <span className="block text-muted tabular-nums">records {money(d.records, r.currency)}, books {money(d.books, r.currency)}{d.entries.length ? `, entry ${d.entries.join(", ")}` : ""}</span>
            </li>))}</ul>
          {c.behind.length > 0 && <details className="text-sm"><summary className="min-h-11 cursor-pointer py-2">What is behind it</summary>
            <ul>{c.behind.map((b, i) => <li key={i} className="flex justify-between gap-3 border-b border-line py-1 dark:border-slate-800"><span className="min-w-0 break-words">{b.name}</span><span className="shrink-0 tabular-nums">{money(b.amount, r.currency)}</span></li>)}</ul>
          </details>}
        </div>))}
    </div>
  );
}
