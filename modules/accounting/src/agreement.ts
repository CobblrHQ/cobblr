// Do the books agree with the records? Each module says what its records add
// up to; this sets that beside the ledger account they belong on and names
// every record where the two differ. It reads and changes nothing.

import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { booksFigures, type BooksFigure, type FigureRecord } from "@cobblr/platform-contract/books-figures";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { Db } from "./db.js";
import { aging, readItems } from "./items.js";

export interface Difference { name: string; records: number; books: number; entries: string[] }
export interface Check { key: string; label: string; records: number; books: number; difference: number; differences: Difference[]; behind: Array<{ name: string; amount: number }> }

interface Posted { source_kind: string | null; source_id: string | null; at: string; entries: string[]; memo: string }

/** `recordsOnly` leaves out the books' own documents (a bill, a credit) and
 *  what took one back: a bill names the order it pays for and clears the same
 *  account, so counting it made every billed order look unreceived. */
async function posted(db: Db, role: string, recordsOnly = false): Promise<Posted[]> {
  const r = await sql<Posted>`
    select e.source_kind, e.source_id::text as source_id, sum(l.home_debit - l.home_credit)::text as at,
           array_agg(distinct e.number::text) as entries, (array_agg(e.memo order by e.number))[1] as memo
      from accounting_lines l join accounting_entries e on e.id = l.entry_id join accounting_accounts a on a.id = l.account_id
     where a.role = ${role} and not (${recordsOnly} and exists (select 1 from accounting_items i where i.entry_id = coalesce(e.reverses_id, e.id)))
     group by e.source_kind, e.source_id, case when e.source_id is null then e.id end`.execute(db);
  return r.rows;
}

interface Booked { books: number; entries: string[]; name: string }

/** What the books hold for each record the figure can be read by. */
async function byRecord(db: Db, figure: BooksFigure): Promise<Map<string, Booked> | null> {
  const out = new Map<string, Booked>();
  const add = (id: string, amount: number, entries: string[], name: string) => {
    const at = out.get(id) ?? { books: 0, entries: [], name };
    out.set(id, { books: at.books + amount, entries: [...at.entries, ...entries], name: at.name });
  };
  if (figure.openItems) {
    for (const i of await readItems(db, { side: "receivable" })) {
      const amount = i.owed ? i.home_open : -i.home_open;
      if (i.order_ref) add(i.order_ref, amount, [], `${i.number}, ${i.party_name}`);
      // Money taken in the books and put on nothing: no order knows of it.
      else if (!i.owed && i.source_kind !== "accounting:opening") add(i.id, amount, [], `On account, ${i.party_name}`);
    }
    return out;
  }
  if (!figure.sources?.length) return null;
  const sign = figure.credit ? -1 : 1;
  for (const l of await posted(db, figure.account, true)) if (figure.sources.includes(l.source_kind ?? "")) add(l.source_id ?? "", sign * Number(l.at), l.entries, l.memo);
  return out;
}

export async function checkFigure(db: Db, figure: BooksFigure, records: FigureRecord[], home: string): Promise<Check> {
  const round = (v: number) => roundMoneyAmount(v, home);
  const said = round(records.reduce((n, r) => n + r.amount, 0));
  const booked = await byRecord(db, figure);
  const differences: Difference[] = [];
  const behind: Check["behind"] = [];
  let books: number;
  if (booked) {
    books = round([...booked.values()].reduce((n, b) => n + b.books, 0));
    for (const r of records) {
      const b = booked.get(r.id);
      booked.delete(r.id);
      if (round(r.amount - (b?.books ?? 0))) differences.push({ name: r.name, records: round(r.amount), books: round(b?.books ?? 0), entries: b?.entries ?? [] });
    }
    for (const b of booked.values()) if (round(b.books)) differences.push({ name: b.name, records: 0, books: round(b.books), entries: b.entries });
  } else {
    const sign = figure.credit ? -1 : 1;
    const lines = await posted(db, figure.account);
    books = round(sign * lines.reduce((n, l) => n + Number(l.at), 0));
    // With no per-record link, what is behind the difference is both lists.
    if (round(said - books)) behind.push(
      ...[...records].sort((a, b) => b.amount - a.amount).slice(0, 50).map((r) => ({ name: r.name, amount: round(r.amount) })),
      ...lines.filter((l) => round(Number(l.at))).slice(-50).map((l) => ({ name: `In the books: ${l.memo} (entry ${l.entries.join(", ")})`, amount: round(sign * Number(l.at)) })),
    );
  }
  return { key: figure.key, label: figure.label, records: said, books, difference: round(said - books), differences, behind };
}

export async function agreement(db: Db, orgId: string, asOf: string, home: string) {
  const settings = await db.selectFrom("accounting_settings").select(["books", "starts_on"]).where("id", "=", 1).executeTakeFirstOrThrow();
  const meta = platform().db.meta as unknown as Kysely<{ org_modules: { org_id: string; module_name: string } }>;
  const on = new Set((await meta.selectFrom("org_modules").select("module_name").where("org_id", "=", orgId).execute()).map((m) => m.module_name));
  const checks: Check[] = [];
  const unread: string[] = [];
  // Books kept elsewhere have nothing of ours in them to compare.
  if (settings.books === "elsewhere") return { agree: true, books_elsewhere: true, currency: home, as_of: asOf, checks, unread };
  for (const figure of booksFigures().filter((f) => on.has(f.module))) {
    const records = await figure.read(orgId, settings.starts_on);
    const here: FigureRecord[] = [];
    for (const r of records) {
      const currency = r.currency || home;
      if (currency === home) { here.push(r); continue; }
      const turned = await platform().money.total(orgId, [{ value: { amount: r.amount, currency }, day: asOf }], home);
      if (Object.keys(turned.excluded).length) unread.push(`${r.name}: no rate from ${currency} to ${home}`);
      else here.push({ ...r, amount: turned.amount });
    }
    checks.push(await checkFigure(db, figure, here, home));
  }
  // The books' own lists against their own accounts.
  for (const [side, label] of [["receivable", "Open customer items"], ["payable", "Open supplier bills"]] as const) {
    const { control } = await aging(db, side, asOf, home);
    const difference = roundMoneyAmount(control.items - control.ledger, home);
    checks.push({ key: `open_${side}`, label, records: control.items, books: control.ledger, difference, differences: [], behind: [] });
  }
  return { agree: !unread.length && checks.every((c) => !c.difference && !c.differences.length), books_elsewhere: false, currency: home, as_of: asOf, checks, unread };
}
