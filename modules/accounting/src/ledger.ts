// The one door into the ledger. Every posting, whoever asked for it (a person,
// the assistant, an invoice's event), goes through postEntry, and a correction
// is reverseEntry, never an edit. The database holds the same rules
// (0001_init.sql), so a door that forgets this file still cannot unbalance it.

import { sql } from "kysely";
import type { ActivityLogParams } from "@cobblr/platform-contract";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { isRealDay } from "@cobblr/platform-contract/day";
import { amount, type AccountRole, type AccountsTable, type Db, type EntriesTable, type Trx } from "./db.js";
import type { Selectable } from "kysely";

export type Entry = Selectable<EntriesTable>;
export type Account = Selectable<AccountsTable>;
export type Log = (p: ActivityLogParams) => Promise<void>;

/** A posting the books will not take, in words for the person who asked. */
export class LedgerRefused extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}

export interface PostLine {
  account_id?: string;
  role?: AccountRole;
  debit?: number;
  credit?: number;
  memo?: string | null;
}
export interface PostInput {
  orgId: string;
  userId: string | null;
  date: string;
  memo: string;
  currency: string;
  home: string;
  /** Home currency per one unit of `currency`; needed when the two differ. */
  rate?: number;
  kind?: string;
  source?: { kind: string; id: string } | null;
  sourceKey?: string | null;
  reversesId?: string | null;
  lines: PostLine[];
}

const REFUSALS: Array<[RegExp, string, (m: string) => string]> = [
  [/accounting_period_closed: (.*)/, "period_closed", (name) => `${name} is closed, so nothing can be posted into it. Use a later date, or reopen the period.`],
  [/accounting_period_locked: (.*)/, "period_locked", (name) => `${name} is locked and can't be changed.`],
  [/accounting_unbalanced/, "unbalanced", () => "The debits and credits of an entry have to be equal."],
  [/accounting_over_applied/, "too_much", () => "That is more than is open."],
  [/accounting_cannot_apply/, "cannot_apply", () => "Those two can't be matched."],
  [/accounting_still_applied/, "still_applied", () => "It is matched with something else. Take that match back first."],
];

/** The database's own refusal, as the sentence a person reads; anything else as it was. */
export function readRefusal(e: unknown): unknown {
  const text = e instanceof Error ? e.message : "";
  for (const [shape, code, say] of REFUSALS) {
    const m = shape.exec(text);
    if (m) return new LedgerRefused(code, say(m[1] ?? ""));
  }
  return e;
}

/** Hold the books for this transaction: numbers stay gapless, and a period
 *  can't close, nor the setting flip, underneath a posting. */
export async function lockBooks(trx: Trx) {
  return trx.selectFrom("accounting_settings").selectAll().where("id", "=", 1).forUpdate().executeTakeFirstOrThrow();
}

export async function accountOfRole(db: Db | Trx, role: AccountRole): Promise<Account> {
  const a = await db.selectFrom("accounting_accounts").selectAll().where("role", "=", role).executeTakeFirst();
  if (!a) throw new LedgerRefused("no_account", `The chart of accounts has no account for ${role.replace(/_/g, " ")}.`);
  return a;
}

/** Each line in the workspace's own currency. Rounding each line can leave the
 *  sides a cent apart, so the difference goes on the biggest line of the short
 *  side, where it is the smallest change. */
export function homeAmounts(lines: ReadonlyArray<{ debit: number; credit: number }>, rate: number, home: string): Array<{ home_debit: number; home_credit: number }> {
  const out = lines.map((l) => ({ home_debit: roundMoneyAmount(l.debit * rate, home), home_credit: roundMoneyAmount(l.credit * rate, home) }));
  const off = roundMoneyAmount(out.reduce((n, l) => n + l.home_debit - l.home_credit, 0), home);
  if (off !== 0) {
    const side = off > 0 ? "home_credit" : "home_debit";
    const originalSide = off > 0 ? "credit" : "debit";
    // Converted lines can all round to zero; keep the adjustment on its original side.
    const biggest = lines.reduce((best, l, i) => (l[originalSide] > lines[best]![originalSide] ? i : best), 0);
    out[biggest]![side] = roundMoneyAmount(out[biggest]![side] + Math.abs(off), home);
  }
  return out;
}

export async function postEntry(trx: Trx, log: Log, input: PostInput): Promise<{ entry: Entry; posted: boolean }> {
  const settings = await lockBooks(trx);
  if (input.sourceKey) {
    const already = await trx.selectFrom("accounting_entries").selectAll().where("source_key", "=", input.sourceKey).executeTakeFirst();
    if (already) return { entry: already, posted: false };
  }
  if (settings.books === "elsewhere") throw new LedgerRefused("books_elsewhere", "This workspace keeps its books in another program, so nothing is posted here. Change that in Accounting, Settings.");
  if (!isRealDay(input.date)) throw new LedgerRefused("not_a_day", "That is not a day on the calendar.", 400);
  const rate = input.currency === input.home ? 1 : input.rate;
  if (!rate || !Number.isFinite(rate) || rate <= 0) throw new LedgerRefused("no_rate", `Say how much one ${input.currency} is worth in ${input.home}.`, 400);

  const lines: Array<{ account_id: string; debit: number; credit: number; memo: string | null }> = [];
  for (const l of input.lines) {
    const debit = roundMoneyAmount(l.debit ?? 0, input.currency);
    const credit = roundMoneyAmount(l.credit ?? 0, input.currency);
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0) throw new LedgerRefused("not_an_amount", "Every amount has to be a number above zero.", 400);
    if (debit > 0 && credit > 0) throw new LedgerRefused("both_sides", "A line is a debit or a credit, not both.", 400);
    if (debit === 0 && credit === 0) continue;
    lines.push({ account_id: l.account_id ?? (await accountOfRole(trx, l.role!)).id, debit, credit, memo: l.memo?.trim() || null });
  }
  if (lines.length < 2) throw new LedgerRefused("too_few_lines", "An entry needs at least one debit and one credit.", 400);
  const off = roundMoneyAmount(lines.reduce((n, l) => n + l.debit - l.credit, 0), input.currency);
  if (off !== 0) throw new LedgerRefused("unbalanced", `The debits and credits differ by ${Math.abs(off)}. An entry has to balance.`, 400);

  const ids = [...new Set(lines.map((l) => l.account_id))];
  const accounts = await trx.selectFrom("accounting_accounts").select(["id", "number", "name", "archived"]).where("id", "in", ids).execute();
  if (accounts.length !== ids.length) throw new LedgerRefused("no_account", "One of those accounts is not in the chart of accounts.", 400);
  const shut = accounts.find((a) => a.archived);
  if (shut && !input.reversesId) throw new LedgerRefused("archived_account", `${shut.number} ${shut.name} is archived, so nothing new can be posted to it.`);

  const home = homeAmounts(lines, rate, input.home);
  const number = settings.last_entry_no + 1;
  try {
    await trx.updateTable("accounting_settings").set({ last_entry_no: number }).where("id", "=", 1).execute();
    // check-then-insert: lockBooks above holds the settings row, so two postings take turns
    const entry = await trx.insertInto("accounting_entries").values({
      number, entry_date: input.date, memo: input.memo.trim(), kind: input.kind ?? "manual",
      currency: input.currency, home_currency: input.home, fx_rate: String(rate),
      source_kind: input.source?.kind ?? null, source_id: input.source?.id ?? null, source_key: input.sourceKey ?? null,
      reverses_id: input.reversesId ?? null, line_count: lines.length, created_by: input.userId,
    }).returningAll().executeTakeFirstOrThrow();
    await trx.insertInto("accounting_lines").values(lines.map((l, i) => ({
      entry_id: entry.id, position: i + 1, account_id: l.account_id, memo: l.memo,
      debit: String(l.debit), credit: String(l.credit), home_debit: String(home[i]!.home_debit), home_credit: String(home[i]!.home_credit),
    }))).execute();
    // Judge the balance now, so a refusal is this call's and not the commit's.
    await sql`set constraints all immediate`.execute(trx);
    await sql`set constraints all deferred`.execute(trx);
    await log({
      orgId: input.orgId, userId: input.userId, action: input.reversesId ? "entry_reversed" : "entry_posted",
      ref: { module: "accounting", entityType: "entry", entityId: entry.id },
      diff: { name: `entry ${number}`, number, date: input.date, kind: entry.kind },
    });
    return { entry, posted: true };
  } catch (e) {
    throw readRefusal(e);
  }
}

/** The correction: the same lines on the other side, dated when it is made. */
export async function reverseEntry(trx: Trx, log: Log, opts: { orgId: string; userId: string | null; entryId: string; date: string; memo?: string | null; sourceKey?: string | null }): Promise<Entry> {
  await lockBooks(trx);
  const old = await trx.selectFrom("accounting_entries").selectAll().where("id", "=", opts.entryId).executeTakeFirst();
  if (!old) throw new LedgerRefused("not_found", "That entry is not in the ledger.", 404);
  if (old.reverses_id) throw new LedgerRefused("is_a_reversal", "That entry is itself a reversal. Post the original again instead.");
  const done = await trx.selectFrom("accounting_entries").select("number").where("reverses_id", "=", old.id).executeTakeFirst();
  if (done) throw new LedgerRefused("already_reversed", `Entry ${old.number} was already reversed by entry ${done.number}.`);
  const lines = await trx.selectFrom("accounting_lines").selectAll().where("entry_id", "=", old.id).orderBy("position").execute();
  const { entry } = await postEntry(trx, log, {
    orgId: opts.orgId, userId: opts.userId, date: opts.date, memo: opts.memo?.trim() || `Reverses entry ${old.number}${old.memo ? `: ${old.memo}` : ""}`,
    currency: old.currency, home: old.home_currency, rate: Number(old.fx_rate), kind: "reversal",
    source: old.source_kind && old.source_id ? { kind: old.source_kind, id: old.source_id } : null,
    sourceKey: opts.sourceKey ?? null, reversesId: old.id,
    lines: lines.map((l) => ({ account_id: l.account_id, debit: amount(l.credit), credit: amount(l.debit), memo: l.memo })),
  });
  return entry;
}
