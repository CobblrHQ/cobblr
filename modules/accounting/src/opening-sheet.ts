// A spreadsheet from another program, read as opening balances. core-import
// reads the file; this says which of its columns is which and turns its rows
// into what the import takes. Nothing here writes.
import type { AccountType } from "./db.js";

export interface SheetColumn { header: string; type: string }
export interface SheetRow { row: number; values: unknown[]; texts?: string[] }
export interface Sheet { name: string; columns: SheetColumn[]; rows: SheetRow[] }

export type OpeningKind = "trial_balance" | "receivable" | "payable";
export type Part = "account" | "name" | "type" | "debit" | "credit" | "balance" | "party" | "number" | "date" | "due_on" | "amount" | "currency";
export const PARTS: Record<OpeningKind, readonly Part[]> = {
  trial_balance: ["account", "name", "type", "debit", "credit", "balance"],
  receivable: ["party", "number", "date", "due_on", "amount", "currency"],
  payable: ["party", "number", "date", "due_on", "amount", "currency"],
};
export const PART_LABEL: Record<Part, string> = {
  account: "Account number", name: "Account name", type: "Kind of account", debit: "Debit", credit: "Credit", balance: "Balance (debit above zero)",
  party: "Customer or vendor", number: "Number", date: "Date", due_on: "Due", amount: "Still open", currency: "Currency",
};
export type Columns = Partial<Record<Part, number>>;

// The best match first: an open balance beats the invoice's original amount.
const WORDS: Record<Part, readonly RegExp[]> = {
  account: [/^account (number|no|code|#)\.?$/i, /^(code|number|no\.?|acct\.? ?(no|#)?\.?)$/i, /^account$/i, /account/i],
  name: [/^account name$/i, /^(name|description)$/i, /^account$/i],
  type: [/^(account )?type$/i, /^class$/i],
  debit: [/^debits?\b/i, /\bdebit/i, /^dr\.?$/i],
  credit: [/^credits?\b/i, /\bcredit/i, /^cr\.?$/i],
  balance: [/^(ending |closing |net )?balance\b/i, /^ytd/i],
  party: [/^(customer|vendor|supplier|contact|payee)( name)?$/i, /customer|vendor|supplier|contact/i, /^name$/i],
  number: [/^(invoice|bill|document|doc|reference|ref|num|number)\.? ?(number|no|num|#)?\.?$/i, /(invoice|bill|doc).*(no|num|#)/i, /^no\.?$/i, /reference/i],
  date: [/^(invoice |bill |document |transaction )?date$/i, /date/i],
  due_on: [/^due( date| on)?$/i, /due/i],
  amount: [/open (balance|amount)/i, /(amount|balance) (due|open|outstanding|remaining)/i, /^(due|outstanding|balance)$/i, /balance|outstanding/i, /^(amount|total)\b/i],
  currency: [/^currency$/i, /currency/i],
};

/** Which column is which, from the names they have. One column is never two things. */
export function guessColumns(columns: readonly SheetColumn[], kind: OpeningKind): Columns {
  const out: Columns = {};
  const taken = new Set<number>();
  // "Due" is a date in one file and an amount in another; the dates are looked for first.
  for (const part of PARTS[kind]) {
    for (const word of WORDS[part]) {
      const at = columns.findIndex((c, i) => !taken.has(i) && word.test(c.header.trim()) && ((part !== "due_on" && part !== "date") || c.type === "date" || /date/i.test(c.header)));
      if (at >= 0) { out[part] = at; taken.add(at); break; }
    }
  }
  if (out.debit !== undefined || out.credit !== undefined) delete out.balance;
  return out;
}

/** An amount as a sheet writes it: 1,234.50, $12, (45.00), 45.00-, or 12.00 CR. Null when it is not one. */
export function amountOf(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v && typeof v === "object" && "amount" in v) return amountOf((v as { amount: unknown }).amount);
  if (typeof v !== "string") return null;
  const t = v.trim();
  const minus = /^\(.*\)$|^[^\d]*-|-\s*$|\bcr\.?$/i.test(t);
  const digits = t.replace(/\b(cr|dr)\.?$/i, "").replace(/[^\d.,]/g, "");
  // 1.234,56 is written the other way round.
  const plain = /,\d{1,2}$/.test(digits) ? digits.replace(/\./g, "").replace(",", ".") : digits.replace(/,/g, "");
  if (!/\d/.test(plain) || !Number.isFinite(Number(plain))) return null;
  return minus ? -Number(plain) : Number(plain);
}

/** "1000 · Checking" or "1000 - Checking" is a number and a name in one cell. */
export function splitAccount(text: string): { number: string; name: string } | null {
  const m = /^\s*(\d[\w.-]*)\s*(?:[·:]|\s[-–]\s|\s)\s*(\S.*)$/u.exec(text);
  return m ? { number: m[1]!, name: m[2]!.trim() } : null;
}

const KIND_WORDS: ReadonlyArray<[RegExp, AccountType]> = [
  [/income tax|expense|cost|cogs/i, "expense"], [/income|revenue|sales/i, "income"], [/receivable|asset|bank|cash|inventory|stock/i, "asset"],
  [/payable|liabilit|credit card|loan/i, "liability"], [/equity|capital|retained/i, "equity"],
];
const BY_DIGIT: Record<string, AccountType> = { "1": "asset", "2": "liability", "3": "equity", "4": "income" };
/** The kind an account most likely is: what the file says, else its number the way US charts are numbered. A person checks it. */
export function kindOf(account: string, saysType: string | null): AccountType | undefined {
  const said = saysType ? KIND_WORDS.find(([w]) => w.test(saysType))?.[1] : undefined;
  return said ?? (/^\d{3,}/.test(account) ? BY_DIGIT[account[0]!] ?? "expense" : undefined);
}

export interface TrialRow { account: string; name?: string; type?: AccountType; into?: string; debit?: number; credit?: number }
export interface OpenRow { party: string; number: string; date: string; due_on?: string; amount: number; currency?: string }
/** The rows, and every row that could not be read with why: none is dropped unsaid. */
export function readRows(sheet: Sheet, kind: OpeningKind, at: Columns): { trial: TrialRow[]; open: OpenRow[]; unread: Array<{ row: number; why: string }> } {
  const trial: TrialRow[] = [], open: OpenRow[] = [], unread: Array<{ row: number; why: string }> = [];
  for (const r of sheet.rows) {
    const text = (p: Part) => { const i = at[p]; if (i === undefined) return ""; const t = r.texts?.[i]; const v = r.values[i]; return (t || (typeof v === "string" || typeof v === "number" ? String(v) : "")).trim(); };
    const value = (p: Part) => (at[p] === undefined ? null : r.values[at[p]!] ?? text(p));
    const number = (p: Part) => { const t = text(p); const n = amountOf(value(p)); return n !== null && n > 0 && t && (amountOf(t) ?? 0) < 0 ? -n : n; };
    if (kind === "trial_balance") {
      const cell = text("account") || text("name");
      if (!cell) { unread.push({ row: r.row, why: "no account" }); continue; }
      const parts = !text("name") || !text("account") ? splitAccount(cell) : null;
      const account = parts?.number ?? cell;
      const name = parts?.name ?? (text("name") || undefined);
      const net = at.balance !== undefined ? number("balance") ?? 0 : (number("debit") ?? 0) - (number("credit") ?? 0);
      if (!net) continue; // an account with nothing in it brings nothing
      const type = kindOf(account, text("type") || null);
      trial.push({ account, ...(name && name !== account ? { name } : {}), ...(type ? { type } : {}), ...(net > 0 ? { debit: cents(net) } : { credit: cents(-net) }) });
      continue;
    }
    const [party, no, amount] = [text("party"), text("number"), number("amount")];
    const day = (p: Part) => { const v = value(p); return typeof v === "string" && /^\d{4}-\d\d-\d\d/.test(v) ? v.slice(0, 10) : null; };
    const date = day("date");
    const why = !party ? "no name" : !no ? "no number" : amount === null ? "no amount" : !date ? "no date it can read" : null;
    if (why) { unread.push({ row: r.row, why }); continue; }
    if (!amount) continue;
    const due = day("due_on"), currency = text("currency").toUpperCase();
    open.push({ party, number: no, date: date!, ...(due ? { due_on: due } : {}), amount: cents(amount), ...(/^[A-Z]{3}$/.test(currency) ? { currency } : {}) });
  }
  return { trial, open, unread };
}
/** A spreadsheet's 0.1 + 0.2 is 0.30000000000000004. */
const cents = (n: number) => Number(n.toFixed(6));
