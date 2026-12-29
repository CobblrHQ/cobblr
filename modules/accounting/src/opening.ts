// Opening balances: the trial balance and the open invoices and bills a shop
// brings from the program it leaves.
//
// The receivable and payable accounts are the sum of their open items, so the
// trial balance's own figure for them is never posted: it is what the items
// have to add up to. When the two differ a person is told before anything is
// written.

import { z } from "zod";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { addDays, isRealDay } from "@cobblr/platform-contract/day";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { ACCOUNT_TYPES, type AccountType, type Db, type Side, type Trx } from "./db.js";
import { partyKey, postItem, readItems } from "./items.js";
import { LedgerRefused, lockBooks, postEntry, type Log, type PostLine } from "./ledger.js";
import { rateOn } from "./rates.js";
import { change, type Who } from "./service.js";

const day = z.string().refine(isRealDay, "Use a day on the calendar, as YYYY-MM-DD.");
const said = z.string().trim().min(1).max(200);
const Open = z.object({
  party: said, number: z.string().trim().min(1, "Every open item needs its number.").max(100), date: day, due_on: optionalField(day),
  /** What is still open. Below zero is a credit they still have. */
  amount: z.number().finite().max(1e13).min(-1e13).refine((n) => n !== 0, "An open item has an amount."),
  currency: optionalField(z.string().regex(/^[A-Z]{3}$/)),
  rate: optionalField(z.number().positive().finite()),
}).strict();
export const OpeningInput = z.object({
  trial_balance: z.array(z.object({
    /** Its number or name in the chart, or the number for a new one. */
    account: said, name: optionalField(z.string().trim().max(200)), type: optionalField(z.enum(ACCOUNT_TYPES)),
    /** Which account of the chart it goes to, when a person said so; "new" adds one. */
    into: optionalField(said),
    debit: optionalField(z.number().finite().min(0).max(1e13)), credit: optionalField(z.number().finite().min(0).max(1e13)),
  }).strict()).max(2000).default([]),
  receivable: z.array(Open).max(10000).default([]),
  payable: z.array(Open).max(10000).default([]),
  accept_differences: z.boolean().default(false),
}).strict().refine((o) => o.trial_balance.length + o.receivable.length + o.payable.length > 0, "Give a trial balance, open invoices or open bills.");
export type OpeningInput = z.infer<typeof OpeningInput>;

const SIDES: readonly Side[] = ["receivable", "payable"];
const KEY = "opening:trial-balance";

export interface OpeningPlan {
  /** The day before the books start. */
  as_of: string; currency: string;
  debits: number; credits: number;
  /** Where each account of the file goes. `ask` waits for a person: the chart has no such account
   *  and the file gives no kind for it, or its number is another account's here. */
  accounts: Array<{ account: string; name: string | null; to: string | null; how: "matched" | "new" | "ask"; type: AccountType | null }>;
  /** The control accounts: what the trial balance says, and what the open items come to with those already here. */
  control: Array<{ side: Side; trial_balance: number | null; items: number; already: number; ties: boolean }>;
  /** Items already in the books under the same customer or vendor and number: they are left alone. */
  known_items: number; new_items: number;
  problems: string[];
}

async function plan(trx: Trx, who: Who, input: OpeningInput, home: string) {
  const settings = await lockBooks(trx);
  const as_of = addDays(settings.starts_on, -1);
  const round = (n: number) => roundMoneyAmount(n, home);
  const chart = await trx.selectFrom("accounting_accounts").selectAll().execute();
  const problems: string[] = [];
  const accounts: OpeningPlan["accounts"] = [];
  const fresh = new Map<string, { number: string; name: string; type: AccountType }>();
  const lines: Array<{ account_id?: string; key?: string; debit: number; credit: number }> = [];
  const control = new Map<Side, number>();
  const plain = (t: string) => t.replace(/\(.*?\)/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const numbered = (n: string) => chart.find((x) => x.number.toLowerCase() === n.toLowerCase());
  let [debits, credits] = [0, 0];
  for (const r of input.trial_balance) {
    const [debit, credit] = [round(r.debit ?? 0), round(r.credit ?? 0)];
    debits = round(debits + debit); credits = round(credits + credit);
    if (debit === credit) continue;
    const name = r.name || (/^\d/.test(r.account) ? null : r.account);
    const byNumber = numbered(r.account);
    // Another program's 1200 is not this chart's 1200 unless the names agree: the name decides, and a number alone only when there is no name.
    const named = name ? chart.filter((a) => plain(a.name) === plain(name)) : [];
    const into = r.into && r.into !== "new" ? chart.find((x) => x.id === r.into) ?? numbered(r.into) : undefined;
    const a = r.into ? into : byNumber && named.includes(byNumber) ? byNumber : named.length === 1 ? named[0] : name ? undefined : byNumber;
    const base = { account: r.account, name: name === r.account ? null : name };
    if (a) {
      accounts.push({ ...base, to: `${a.number} ${a.name}`, how: "matched", type: a.type });
      if (a.archived) { problems.push(`${a.number} ${a.name} is archived. Bring it back in Accounts first.`); continue; }
      if (a.role === "receivable" || a.role === "payable") { control.set(a.role, round((control.get(a.role) ?? 0) + (a.role === "receivable" ? debit - credit : credit - debit))); continue; }
    } else if (!r.type || (r.into && r.into !== "new") || (byNumber && r.into !== "new")) {
      accounts.push({ ...base, to: byNumber ? `${byNumber.number} ${byNumber.name}` : null, how: "ask", type: r.type ?? null });
      continue;
    } else accounts.push({ ...base, to: null, how: "new", type: r.type });
    const key = r.account.toLowerCase();
    if (!a && !fresh.has(key)) {
      let number = r.account.slice(0, 40);
      for (let n = 2; numbered(number) || [...fresh.values()].some((f) => f.number.toLowerCase() === number.toLowerCase()); n++) number = `${r.account.slice(0, 36)}-${n}`;
      fresh.set(key, { number, name: name ?? r.account, type: r.type! });
    }
    const net = round(debit - credit);
    lines.push({ ...(a ? { account_id: a.id } : { key }), debit: Math.max(net, 0), credit: Math.max(-net, 0) });
  }
  const ask = accounts.filter((a) => a.how === "ask");
  if (debits !== credits) problems.push(`The trial balance has ${debits} in debits and ${credits} in credits. They have to be equal.`);
  if (ask.length) problems.push(`Say where ${ask.length === 1 ? "this account goes" : "these accounts go"}: ${ask.slice(0, 10).map((a) => `${a.account}${a.name ? ` ${a.name}` : ""}`).join(", ")}${ask.length > 10 ? ` and ${ask.length - 10} more` : ""}.`);
  if (input.trial_balance.length) {
    const before = await trx.selectFrom("accounting_entries as e").select("e.number").where(sql<boolean>`strpos(e.source_key, ${KEY}) = 1`).where(sql<boolean>`not exists (select 1 from accounting_entries r where r.reverses_id = e.id)`).executeTakeFirst();
    if (before) problems.push(`Entry ${before.number} already holds a trial balance. Reverse it first to bring in another.`);
  }

  const items: Array<{ side: Side; row: z.infer<typeof Open>; currency: string; rate: number; again: boolean }> = [];
  const checks: OpeningPlan["control"] = [];
  const differs: string[] = [];
  for (const side of SIDES) {
    const word = side === "receivable" ? { one: "invoice", who: "Customers", acc: "receivable" } : { one: "bill", who: "Vendors", acc: "payable" };
    const here = (await readItems(trx, { side })).filter((i) => i.item_date <= as_of);
    const seen = new Set(here.map((i) => `${partyKey({ name: i.party_name })}|${i.number.toLowerCase()}`));
    const inFile = new Set<string>();
    let sum = 0;
    for (const row of input[side]) {
      const key = `${partyKey({ name: row.party })}|${row.number.toLowerCase()}`;
      if (inFile.has(key)) { problems.push(`${row.party}'s ${word.one} ${row.number} is in the file twice.`); continue; }
      inFile.add(key);
      if (row.date > as_of) { problems.push(`${row.party}'s ${word.one} ${row.number} is dated ${row.date}, after the books start. Enter it as a normal ${word.one}.`); continue; }
      const currency = row.currency ?? home;
      const again = seen.has(key);
      const rate = currency === home ? 1 : row.rate ?? (await rateOn(who.orgId, currency, home, row.date));
      if (!again) sum = round(sum + roundMoneyAmount(row.amount, currency) * rate);
      items.push({ side, row, currency, rate, again });
    }
    const already = round(here.reduce((n, i) => n + (i.owed ? i.home_open : -i.home_open), 0));
    const tb = control.get(side) ?? (input.trial_balance.length ? 0 : null);
    const ties = tb === null || tb === round(sum + already);
    checks.push({ side, trial_balance: tb, items: sum, already, ties });
    if (!ties) differs.push(`${word.who}: the trial balance says ${tb} for accounts ${word.acc}, and the open items come to ${round(sum + already)}.`);
  }
  const fine: OpeningPlan = { as_of, currency: home, debits, credits, accounts, control: checks, known_items: items.filter((i) => i.again).length, new_items: items.filter((i) => !i.again).length, problems };
  return { fine, lines, fresh, items: items.filter((i) => !i.again), differs };
}

/** What the import would do, with nothing written. */
export async function checkOpening(db: Db, who: Who, input: OpeningInput): Promise<OpeningPlan & { differs: string[] }> {
  const home = await platform().money.currency(who.orgId);
  return change(db, who, async (trx) => { const p = await plan(trx, who, input, home); return { ...p.fine, differs: p.differs }; });
}

export async function importOpening(db: Db, who: Who, input: OpeningInput): Promise<OpeningPlan & { entry_number: number | null }> {
  const home = await platform().money.currency(who.orgId);
  return change(db, who, async (trx, log: Log) => {
    const { fine, lines, fresh, items, differs } = await plan(trx, who, input, home);
    if (fine.problems.length) throw new LedgerRefused("opening_problems", fine.problems.slice(0, 5).join(" "), 400);
    if (differs.length && !input.accept_differences) throw new LedgerRefused("differs", `${differs.join(" ")} What is left over goes to Opening balances.`);
    const ids = new Map<string, string>();
    for (const [key, a] of fresh) {
      const made = await trx.insertInto("accounting_accounts").values({ number: a.number, name: a.name, type: a.type, parent_id: null, role: null, notes: null }).returning("id").executeTakeFirstOrThrow();
      ids.set(key, made.id);
      await log({ ...who, action: "created", ref: { module: "accounting", entityType: "account", entityId: made.id }, diff: { name: a.name, number: a.number } });
    }
    let entry_number: number | null = null;
    if (lines.length) {
      const post: PostLine[] = lines.map((l) => ({ account_id: l.account_id ?? ids.get(l.key!)!, debit: l.debit, credit: l.credit }));
      // The control accounts are left to their items, so their share waits in Opening balances.
      const off = roundMoneyAmount(lines.reduce((n, l) => n + l.debit - l.credit, 0), home);
      if (off) post.push({ role: "opening", ...(off > 0 ? { credit: off } : { debit: -off }) });
      const n = await trx.selectFrom("accounting_entries").select(sql<string>`count(*)`.as("n")).where(sql<boolean>`strpos(source_key, ${KEY}) = 1`).executeTakeFirstOrThrow();
      const { entry } = await postEntry(trx, log, { ...who, date: fine.as_of, memo: "Opening balances", currency: home, home, kind: "opening", sourceKey: `${KEY}:${Number(n.n) + 1}`, lines: post });
      entry_number = entry.number;
    }
    for (const { side, row, currency, rate } of items) {
      const owed = row.amount > 0;
      await postItem(trx, log, { ...who, home }, {
        side, kind: owed ? (side === "receivable" ? "invoice" : "bill") : "credit", party: { name: row.party }, number: row.number, date: row.date, due_on: owed ? row.due_on ?? null : null,
        currency, rate, memo: `Open before the books started: ${row.number}, ${row.party}`, source: { kind: "accounting:opening", id: side }, offsets: [{ role: "opening", amount: Math.abs(row.amount) }],
      });
    }
    return { ...fine, entry_number };
  });
}
