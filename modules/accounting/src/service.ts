// What a person or the assistant can do to the books. The routes and the
// actions both call these, so the page, the API and Cobb give one answer.

import { agreement } from "./agreement.js";
import { sql } from "kysely";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { withArticle } from "@cobblr/platform-contract/plural";
import { toCsv } from "@cobblr/platform-contract/csv";
import { isRealDay } from "@cobblr/platform-contract/day";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { readableNameField } from "@cobblr/platform-contract/readable-text";
import { amount, type Db, type PeriodStatus, type Trx } from "./db.js";
import { LedgerRefused, lockBooks, postEntry, readRefusal, reverseEntry, type Entry, type Log } from "./ledger.js";
import { balanceSheet, profitAndLoss, trialBalance } from "./reports.js";

export interface Who { orgId: string; userId: string | null }

/** One change to the books and its History line, committed together, with a
 *  refusal from the database read back as a sentence. */
export async function change<T>(db: Db, who: Who, work: (trx: Trx, log: Log) => Promise<T>): Promise<T> {
  try {
    return await platform().activity.transaction(who.orgId, db, work);
  } catch (e) {
    throw readRefusal(e);
  }
}

const day = z.string().refine(isRealDay, "Use a day on the calendar, as YYYY-MM-DD.");
const money = z.number().finite().min(0).max(1e13);

// ── entries ────────────────────────────────────────────────────────────────

export const EntryInput = z.object({
  date: day.optional(),
  memo: z.string().trim().min(1, "Say what this entry is for.").max(500),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  rate: z.number().positive().finite().optional(),
  lines: z.array(z.object({
    account: z.string().trim().min(1).max(200),
    debit: optionalField(money),
    credit: optionalField(money),
    memo: optionalField(z.string().trim().max(500)),
  }).strict()).min(2).max(500),
}).strict();
export type EntryInput = z.infer<typeof EntryInput>;

const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** An account by its id, its number or its exact name, as a person says it. */
export async function findAccount(db: Db | Trx, said: string) {
  let q = db.selectFrom("accounting_accounts").selectAll();
  q = UUID.test(said) ? q.where("id", "=", said) : q.where(sql<boolean>`(lower(number) = lower(${said}) or lower(name) = lower(${said}))`);
  const found = await q.limit(2).execute();
  if (found.length === 1) return found[0]!;
  throw new LedgerRefused(found.length ? "which_account" : "no_account", found.length ? `More than one account is called ${said}. Use its number.` : `There is no account ${said} in the chart of accounts.`, 400);
}

export async function postManualEntry(db: Db, who: Who, input: EntryInput): Promise<Entry> {
  const home = await platform().money.currency(who.orgId);
  const today = await platform().accounts.dayFor(who.userId);
  return change(db, who, async (trx, log) => {
    const lines = [];
    for (const l of input.lines) {
      const a = await findAccount(trx, l.account);
      // Its balance is the open items added up; an entry of its own would leave the two apart.
      if (a.role === "receivable" || a.role === "payable") throw new LedgerRefused("control_account", `${a.name} is kept by its invoices, bills and payments. Record one of those instead.`, 400);
      lines.push({ account_id: a.id, debit: l.debit ?? 0, credit: l.credit ?? 0, memo: l.memo ?? null });
    }
    const { entry } = await postEntry(trx, log, { ...who, date: input.date ?? today, memo: input.memo, currency: input.currency ?? home, home, rate: input.rate, lines });
    return entry;
  });
}

export const ENTRY_OWNERS = ["accounting_lines", "accounting_items", "accounting_applications", "accounting_receipts", "accounting_receipt_returns"] as const;

export async function refuseOwnedEntry(trx: Trx, entryId: string): Promise<void> {
  for (const table of ["accounting_receipts", "accounting_receipt_returns"] as const) {
    if (await trx.selectFrom(table).select("entry_id").where("entry_id", "=", entryId).executeTakeFirst()) {
      throw new LedgerRefused("owned_entry", "This entry belongs to goods received or sent back. Take back the arrival or return in Purchases instead, so the goods and their bill follow.");
    }
  }
  const entry = await trx.selectFrom("accounting_entries").select("source_kind").where("id", "=", entryId).executeTakeFirst();
  if (["builds:job", "sales:order-goods", "quality:ncr"].includes(entry?.source_kind ?? "")) {
    throw new LedgerRefused("owned_entry", "This entry records a job or goods cost. Correct the job, order or quality report instead, so its cost follows.");
  }
}

export async function reverse(db: Db, who: Who, entryId: string, opts: { date?: string | null; memo?: string | null }): Promise<Entry> {
  if (!UUID.test(entryId)) throw new LedgerRefused("not_found", "That entry is not in the ledger.", 404);
  const today = await platform().accounts.dayFor(who.userId);
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    await refuseOwnedEntry(trx, entryId);
    const item = await trx.selectFrom("accounting_items").select(["id", "kind"]).where((e) => e.or([e("entry_id", "=", entryId), e("void_entry_id", "=", entryId)])).executeTakeFirst();
    const match = item ? null : await trx.selectFrom("accounting_applications").select("id").where("entry_id", "=", entryId).executeTakeFirst();
    if (item || match) throw new LedgerRefused("item_entry", item ? `This entry belongs to ${withArticle(item.kind)}. Void that instead, so what is owed follows.` : "This entry belongs to a match between two items. Take the match back instead.");
    return reverseEntry(trx, log, { ...who, entryId, date: opts.date || today, memo: opts.memo });
  });
}

export async function entryDetail(db: Db, id: string) {
  if (!UUID.test(id)) return null;
  const entry = await db.selectFrom("accounting_entries").selectAll().where("id", "=", id).executeTakeFirst();
  if (!entry) return null;
  const lines = await db.selectFrom("accounting_lines as l").innerJoin("accounting_accounts as a", "a.id", "l.account_id")
    .select(["l.id", "l.position", "l.account_id", "a.number", "a.name", "l.debit", "l.credit", "l.home_debit", "l.home_credit", "l.memo"])
    .where("l.entry_id", "=", id).orderBy("l.position").execute();
  const reversedBy = await db.selectFrom("accounting_entries").select(["id", "number"]).where("reverses_id", "=", id).executeTakeFirst();
  return {
    ...entry, fx_rate: Number(entry.fx_rate), reversed_by: reversedBy ?? null,
    lines: lines.map((l) => ({ ...l, debit: amount(l.debit), credit: amount(l.credit), home_debit: amount(l.home_debit), home_credit: amount(l.home_credit) })),
  };
}

/** Every posted line, in the columns QuickBooks Online and Xero read for a journal import. */
export async function journalCsv(db: Db, from: string, to: string): Promise<string> {
  const rows = await db.selectFrom("accounting_lines as l").innerJoin("accounting_entries as e", "e.id", "l.entry_id").innerJoin("accounting_accounts as a", "a.id", "l.account_id")
    .select(["e.number as entry", "e.entry_date", "e.memo as entry_memo", "e.currency", "a.number", "a.name", "l.debit", "l.credit", "l.memo"])
    .where("e.entry_date", ">=", from).where("e.entry_date", "<=", to)
    .orderBy("e.number").orderBy("l.position").execute();
  return toCsv(["Journal No", "Journal Date", "Account Number", "Account Name", "Debits", "Credits", "Description", "Currency"],
    rows.map((r) => [r.entry, r.entry_date, r.number, r.name, amount(r.debit) || null, amount(r.credit) || null, r.memo || r.entry_memo, r.currency]));
}

// ── periods ────────────────────────────────────────────────────────────────

export const PeriodInput = z.object({ name: readableNameField(80), starts_on: day, ends_on: day }).strict()
  .refine((p) => p.ends_on >= p.starts_on, { message: "A period ends on or after the day it starts.", path: ["ends_on"] });

export async function addPeriod(db: Db, who: Who, input: z.infer<typeof PeriodInput>) {
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const over = await trx.selectFrom("accounting_periods").select("name").where("starts_on", "<=", input.ends_on).where("ends_on", ">=", input.starts_on).executeTakeFirst();
    if (over) throw new LedgerRefused("period_overlaps", `Those days are already in ${over.name}.`);
    const p = await trx.insertInto("accounting_periods").values(input).returningAll().executeTakeFirstOrThrow();
    await log({ ...who, action: "period_created", ref: { module: "accounting", entityType: "period", entityId: p.id }, diff: { name: p.name } });
    return p;
  });
}

export async function findPeriod(db: Db | Trx, said: string) {
  const q = db.selectFrom("accounting_periods").selectAll();
  const p = await (UUID.test(said) ? q.where("id", "=", said) : q.where(sql<boolean>`lower(name) = lower(${said})`)).executeTakeFirst();
  if (!p) throw new LedgerRefused("not_found", `There is no period called ${said}.`, 404);
  return p;
}

export async function setPeriodStatus(db: Db, who: Who, said: string, status: PeriodStatus) {
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const p = await findPeriod(trx, said);
    if (p.status === status) return { period: p, was: p.status };
    if (p.status === "open" && status === "locked") throw new LedgerRefused("close_first", `Close ${p.name} first. A lock can't be undone.`);
    const period = await trx.updateTable("accounting_periods").set({ status, updated_at: new Date() }).where("id", "=", p.id).returningAll().executeTakeFirstOrThrow();
    await log({ ...who, action: status === "open" ? "period_reopened" : status === "closed" ? "period_closed" : "period_locked", ref: { module: "accounting", entityType: "period", entityId: p.id }, diff: { name: p.name, status: { from: p.status, to: status } } });
    return { period, was: p.status };
  });
}

export async function removePeriod(db: Db, who: Who, id: string): Promise<void> {
  await change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const p = await findPeriod(trx, id);
    if (p.status !== "open") throw new LedgerRefused("period_closed", `${p.name} is ${p.status}, so it stays. Reopen a closed period to remove it.`);
    await trx.deleteFrom("accounting_periods").where("id", "=", p.id).execute();
    await log({ ...who, action: "period_deleted", ref: { module: "accounting", entityType: "period", entityId: p.id }, diff: { name: p.name } });
  });
}

// ── settings ───────────────────────────────────────────────────────────────

/** Where the books are kept, and the day they start: an invoice or a payment
 *  another module reports from before it is left out, as part of the opening
 *  balances. */
export async function setBooks(db: Db, who: Who, to: { books?: "cobblr" | "elsewhere"; starts_on?: string }) {
  if (to.starts_on !== undefined && !isRealDay(to.starts_on)) throw new LedgerRefused("not_a_day", "Use a day on the calendar, as YYYY-MM-DD.", 400);
  return change(db, who, async (trx, log) => {
    const before = await lockBooks(trx);
    const was = { books: before.books, starts_on: before.starts_on };
    const now = { books: to.books ?? was.books, starts_on: to.starts_on ?? was.starts_on };
    if (was.starts_on !== now.starts_on && await trx.selectFrom("accounting_entries").select("id").limit(1).executeTakeFirst()) {
      throw new LedgerRefused("start_in_use", "The books already have entries, so their starting day stays. Keep corrections in the journal.");
    }
    if (was.books !== now.books || was.starts_on !== now.starts_on) {
      await trx.updateTable("accounting_settings").set({ ...now, updated_at: new Date() }).where("id", "=", 1).execute();
      await log({ ...who, action: "books_setting_changed", ref: { module: "accounting", entityType: "settings", entityId: "1" }, diff: { name: "the books", ...(was.books !== now.books ? { books: { from: was.books, to: now.books } } : {}), ...(was.starts_on !== now.starts_on ? { starts_on: { from: was.starts_on, to: now.starts_on } } : {}) } });
    }
    return { ...now, was };
  });
}

// ── reports ────────────────────────────────────────────────────────────────

export const REPORTS = ["trial-balance", "profit-and-loss", "balance-sheet", "agreement"] as const;
export type ReportName = (typeof REPORTS)[number];

export async function readReport(db: Db, who: Who, name: ReportName, range: { from?: string | null; to?: string | null }) {
  const currency = await platform().money.currency(who.orgId);
  const to = range.to || (await platform().accounts.dayFor(who.userId));
  const from = range.from || `${to.slice(0, 4)}-01-01`;
  if (!isRealDay(to) || !isRealDay(from)) throw new LedgerRefused("not_a_day", "Use a day on the calendar, as YYYY-MM-DD.", 400);
  if (name === "trial-balance") return { report: name, ...(await trialBalance(db, to, currency)) };
  if (name === "profit-and-loss") return { report: name, ...(await profitAndLoss(db, from, to, currency)) };
  if (name === "agreement") return { report: name, ...(await agreement(db, who.orgId, to, currency)) };
  return { report: name, ...(await balanceSheet(db, to, currency)) };
}

export function reportCsv(r: Awaited<ReturnType<typeof readReport>>): string {
  if (r.report === "agreement" && "checks" in r) {
    return toCsv(["Check", "Record", `Your records (${r.currency})`, `The books (${r.currency})`, "Entries"],
      r.checks.flatMap((c) => [[c.label, "Total", c.records, c.books, null], ...c.differences.map((d) => [c.label, d.name, d.records, d.books, d.entries.join(" ")])]));
  }
  if (r.report === "trial-balance" && "rows" in r) {
    return toCsv(["Account number", "Account", "Type", `Debit (${r.currency})`, `Credit (${r.currency})`],
      [...r.rows.map((x) => [x.number, x.name, x.type, x.debit || null, x.credit || null]), [null, "Total", null, r.debits, r.credits]]);
  }
  const part = (section: string, rows: ReadonlyArray<{ number: string; name: string; amount: number }>, sum: number) =>
    [...rows.map((x) => [section, x.number, x.name, x.amount]), [section, null, `Total ${section.toLowerCase()}`, sum]];
  const head = ["Section", "Account number", "Account", `Amount (${r.currency})`];
  if ("income" in r) return toCsv(head, [...part("Income", r.income, r.total_income), ...part("Expenses", r.expenses, r.total_expenses), [null, null, "Net income", r.net_income]]);
  if ("total_assets" in r) return toCsv(head, [...part("Assets", r.assets, r.total_assets), ...part("Liabilities", r.liabilities, r.total_liabilities), ...part("Equity", r.equity, r.total_equity)]);
  return "";
}
