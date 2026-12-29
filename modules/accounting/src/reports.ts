// The three reports, all read from the posted lines in the workspace's own
// currency, never from a stored balance: a figure here is always the sum of
// entries a person can open.

import { sql } from "kysely";
import { addDays } from "@cobblr/platform-contract/day";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { AccountRole, AccountType, Db, Trx } from "./db.js";

export interface AccountTotal {
  account_id: string;
  number: string;
  name: string;
  type: AccountType;
  role: AccountRole | null;
  /** Debits less credits. */
  net: number;
}

export async function accountTotals(db: Db | Trx, range: { from?: string | null; to?: string | null }): Promise<AccountTotal[]> {
  const r = await sql<Omit<AccountTotal, "net"> & { net: string }>`
    select a.id as account_id, a.number, a.name, a.type, a.role, sum(l.home_debit - l.home_credit) as net
      from accounting_lines l
      join accounting_entries e on e.id = l.entry_id
      join accounting_accounts a on a.id = l.account_id
     where (${range.from ?? null}::date is null or e.entry_date >= ${range.from ?? null}::date)
       and (${range.to ?? null}::date is null or e.entry_date <= ${range.to ?? null}::date)
     group by a.id order by a.number, a.id`.execute(db);
  return r.rows.map((x) => ({ ...x, net: Number(x.net) }));
}

export interface ReportRow { account_id: string | null; number: string; name: string; amount: number }
export interface TrialBalance {
  as_of: string; currency: string;
  rows: Array<{ account_id: string; number: string; name: string; type: AccountType; debit: number; credit: number }>;
  debits: number; credits: number; ties: boolean;
}
const total = (xs: ReadonlyArray<{ amount: number }>, currency: string) => roundMoneyAmount(xs.reduce((n, x) => n + x.amount, 0), currency);

export async function trialBalance(db: Db | Trx, asOf: string, currency: string): Promise<TrialBalance> {
  const rows = (await accountTotals(db, { to: asOf })).filter((r) => r.net !== 0)
    .map((r) => ({ account_id: r.account_id, number: r.number, name: r.name, type: r.type, debit: r.net > 0 ? r.net : 0, credit: r.net < 0 ? -r.net : 0 }));
  const debits = roundMoneyAmount(rows.reduce((n, r) => n + r.debit, 0), currency);
  const credits = roundMoneyAmount(rows.reduce((n, r) => n + r.credit, 0), currency);
  return { as_of: asOf, currency, rows, debits, credits, ties: debits === credits };
}

const rowsOf = (all: readonly AccountTotal[], type: AccountType, sign: 1 | -1): ReportRow[] =>
  all.filter((r) => r.type === type && r.net !== 0).map((r) => ({ account_id: r.account_id, number: r.number, name: r.name, amount: sign * r.net }));

export interface ProfitAndLoss { from: string; to: string; currency: string; income: ReportRow[]; expenses: ReportRow[]; total_income: number; total_expenses: number; net_income: number }
export async function profitAndLoss(db: Db | Trx, from: string, to: string, currency: string): Promise<ProfitAndLoss> {
  const all = await accountTotals(db, { from, to });
  const income = rowsOf(all, "income", -1), expenses = rowsOf(all, "expense", 1);
  const total_income = total(income, currency), total_expenses = total(expenses, currency);
  return { from, to, currency, income, expenses, total_income, total_expenses, net_income: roundMoneyAmount(total_income - total_expenses, currency) };
}

export interface BalanceSheet { as_of: string; currency: string; assets: ReportRow[]; liabilities: ReportRow[]; equity: ReportRow[]; total_assets: number; total_liabilities: number; total_equity: number; ties: boolean }
/** Income and expenses are never closed out by an entry: what they come to so
 *  far is shown as earnings, split at the start of the calendar year. */
export async function balanceSheet(db: Db | Trx, asOf: string, currency: string): Promise<BalanceSheet> {
  const all = await accountTotals(db, { to: asOf });
  const yearStart = `${asOf.slice(0, 4)}-01-01`;
  const earned = (rows: readonly AccountTotal[]) => roundMoneyAmount(rows.filter((r) => r.type === "income" || r.type === "expense").reduce((n, r) => n - r.net, 0), currency);
  const before = earned(await accountTotals(db, { to: addDays(yearStart, -1) }));
  const thisYear = roundMoneyAmount(earned(all) - before, currency);
  const equity = rowsOf(all, "equity", -1);
  if (before !== 0) equity.push({ account_id: null, number: "", name: "Earnings from earlier years", amount: before });
  if (thisYear !== 0) equity.push({ account_id: null, number: "", name: "Earnings this year", amount: thisYear });
  const assets = rowsOf(all, "asset", 1), liabilities = rowsOf(all, "liability", -1);
  const total_assets = total(assets, currency), total_liabilities = total(liabilities, currency), total_equity = total(equity, currency);
  return { as_of: asOf, currency, assets, liabilities, equity, total_assets, total_liabilities, total_equity, ties: total_assets === roundMoneyAmount(total_liabilities + total_equity, currency) };
}
