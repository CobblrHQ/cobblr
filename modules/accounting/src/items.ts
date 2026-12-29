// What is owed, item by item, on both sides: customers (receivable) and vendors
// (payable). Every item posts one entry whose control line is its total, and an
// application matches what is owed with what settles it. The open amount is
// always worked out, never stored, so the items and the control account cannot
// drift apart (controlCheck shows it). The database holds the same rules
// (0002_open_items.sql).

import { sql, type Selectable } from "kysely";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { AccountRole, Db, ItemsTable, ItemKind, Side, Trx } from "./db.js";
import { accountOfRole, LedgerRefused, lockBooks, postEntry, reverseEntry, type Log, type PostLine } from "./ledger.js";

export type Item = Selectable<ItemsTable>;
export interface Party { id?: string | null; name: string; address?: string | null }
export interface ItemWho { orgId: string; userId: string | null; home: string }

/** Two items belong together when they name the same customer or vendor: by id, else by name. */
export const partyKey = (p: Party) => p.id || `name:${p.name.trim().toLowerCase()}`;
/** The same customer or vendor, whether an item names them by record or, as an
 *  opening balance does, only by name. Items known by name join the record the
 *  first time it is met, so a payment can settle an invoice from before. */
export async function sameParty(trx: Trx, side: Side, p: Party): Promise<Party> {
  const byName = partyKey({ name: p.name });
  const others = await trx.selectFrom("accounting_items").select("party_id").distinct().where("side", "=", side).where("party_id", "is not", null)
    .where(sql<boolean>`lower(btrim(party_name)) = ${p.name.trim().toLowerCase()}`).limit(2).execute();
  // Two records with one name stay apart: a name alone can't say which was meant.
  if (!p.id) return others.length === 1 ? { ...p, id: others[0]!.party_id } : p;
  if (others.some((o) => o.party_id !== p.id)) return p;
  await trx.updateTable("accounting_items").set({ party_id: p.id, party_key: p.id }).where("side", "=", side).where("party_key", "=", byName).execute();
  if (side === "payable") await sql`update accounting_payees set party_key = ${p.id} where party_key = ${byName} and not exists (select 1 from accounting_payees where party_key = ${p.id})`.execute(trx);
  return p;
}
const OWED: readonly ItemKind[] = ["invoice", "bill", "refund"];

/** Where the rest of the entry goes; a negative amount (a discount) goes on the other side. */
export interface Offset { role?: AccountRole; account_id?: string; amount: number; memo?: string | null }
export interface NewItem {
  side: Side; kind: ItemKind; party: Party; number?: string; date: string; due_on?: string | null;
  currency: string; rate?: number; tax?: number; memo?: string; method?: string | null; order_ref?: string | null;
  source?: { kind: string; id: string } | null; sourceKey?: string | null; offsets: Offset[];
}

/** Post an item and its entry. One that was already posted under its source key is answered as it is. */
export async function postItem(trx: Trx, log: Log, who: ItemWho, n: NewItem): Promise<{ item: Item; posted: boolean }> {
  await lockBooks(trx);
  if (n.sourceKey) {
    const already = await trx.selectFrom("accounting_items").selectAll().where("source_key", "=", n.sourceKey).executeTakeFirst();
    if (already) return { item: already, posted: false };
  }
  const party = await sameParty(trx, n.side, n.party);
  const round = (v: number) => roundMoneyAmount(v, n.currency);
  const total = round(n.offsets.reduce((s, o) => s + round(o.amount), 0));
  if (!Number.isFinite(total) || !(total > 0)) throw new LedgerRefused("not_an_amount", "The amount has to be more than zero.", 400);
  // What a customer owes is a debit; what is owed to a vendor is a credit.
  const controlDebit = (n.side === "receivable") === OWED.includes(n.kind);
  const line = (at: Pick<PostLine, "account_id" | "role">, v: number, debit: boolean, memo?: string | null): PostLine =>
    ({ ...at, memo, ...((v >= 0) === debit ? { debit: Math.abs(v) } : { credit: Math.abs(v) }) });
  const memo = n.memo?.trim() || `${KIND_WORD[n.kind]}${n.number ? ` ${n.number}` : ""}, ${n.party.name}`;
  const { entry } = await postEntry(trx, log, {
    orgId: who.orgId, userId: who.userId, date: n.date, memo, currency: n.currency, home: who.home, rate: n.rate, kind: n.kind,
    source: n.source ?? null, sourceKey: n.sourceKey ? `item:${n.sourceKey}` : null,
    lines: [line({ role: n.side }, total, controlDebit), ...n.offsets.map((o) => line(o.account_id ? { account_id: o.account_id } : { role: o.role }, round(o.amount), !controlDebit, o.memo))],
  });
  const control = await trx.selectFrom("accounting_lines").select(["home_debit", "home_credit"]).where("entry_id", "=", entry.id).where("position", "=", 1).executeTakeFirstOrThrow();
  const tax = round(n.tax ?? 0);
  // check-then-insert: lockBooks above holds the settings row, so two postings take turns
  const item = await trx.insertInto("accounting_items").values({
    side: n.side, kind: n.kind, number: n.number?.trim() ?? "", party_key: partyKey(party), party_id: party.id ?? null, party_name: n.party.name.trim(), party_address: n.party.address?.trim() || null,
    item_date: n.date, due_on: n.due_on ?? null, currency: n.currency, fx_rate: entry.fx_rate, subtotal: String(round(total - tax)), tax: String(tax), total: String(total),
    home_total: String(Number(control.home_debit) + Number(control.home_credit)), memo, method: n.method ?? null, order_ref: n.order_ref ?? null,
    source_kind: n.source?.kind ?? null, source_id: n.source?.id ?? null, source_key: n.sourceKey ?? null, entry_id: entry.id, created_by: who.userId,
  }).returningAll().executeTakeFirstOrThrow();
  return { item, posted: true };
}
const KIND_WORD: Record<ItemKind, string> = { invoice: "Invoice", bill: "Bill", credit: "Credit note", payment: "Payment", refund: "Refund" };
/** An item as History names it: every member reads that, so never whose it is or how much. */
const itemWords = (i: { kind: ItemKind; number: string | null }): string => `${KIND_WORD[i.kind].toLowerCase()}${i.number ? ` ${i.number}` : ""}`;

export interface OpenItem extends Item { open: number; home_open: number }

/** Items with what is still open on each. `asOf` reads them as they stood at the end of that day. */
export async function readItems(db: Db | Trx, f: { side?: Side; ids?: readonly string[]; party?: string; order?: string; asOf?: string | null; openOnly?: boolean; withVoid?: boolean; limit?: number; offset?: number; q?: string; unreadable?: ReadonlySet<string> } = {}): Promise<OpenItem[]> {
  const asOf = f.unreadable?.has("item_date") ? null : f.asOf ?? null;
  const party = f.unreadable?.has("party_key") || f.unreadable?.has("party_name") ? null : f.party ?? null;
  const live = sql`(x.undone_on is null or (${asOf}::date is not null and x.undone_on > ${asOf}::date)) and (${asOf}::date is null or x.applied_on <= ${asOf}::date)`;
  const text = f.q?.trim() ?? "";
  const r = await sql<Item & { home_currency: string; used: string; home_used: string }>`
    select * from (
      select i.*, e.home_currency, coalesce(u.used, 0) as used, coalesce(u.home_used, 0) as home_used
        from accounting_items i
        join accounting_entries e on e.id = i.entry_id
        left join lateral (
          select sum(x.amount) as used, sum(case when i.owed then x.home_owed else x.home_settles end) as home_used
            from accounting_applications x where (x.owed_id = i.id or x.settles_id = i.id) and ${live}
        ) u on true
       where (${f.side ?? null}::text is null or i.side = ${f.side ?? null})
         and (${f.ids ? [...f.ids] : null}::uuid[] is null or i.id = any(${f.ids ? [...f.ids] : null}::uuid[]))
         and (${party}::text is null or i.party_key = ${party})
         and (${f.order ?? null}::uuid is null or i.order_ref = ${f.order ?? null}::uuid)
         and (${asOf}::date is null or i.item_date <= ${asOf}::date)
         and (${text} = '' or (${!f.unreadable?.has("party_name")} and strpos(lower(i.party_name), lower(${text})) > 0) or (${!f.unreadable?.has("number")} and strpos(lower(i.number), lower(${text})) > 0))
         and (${f.withVoid ?? false} or i.voided_on is null or (${asOf}::date is not null and i.voided_on > ${asOf}::date))
    ) t
    where (not ${f.openOnly ?? false} or t.used < t.total)
    order by ${sql.join([...(f.unreadable?.has("item_date") ? [] : [sql.ref("t.item_date")]), ...(f.unreadable?.has("created_at") ? [] : [sql.ref("t.created_at")]), sql.ref("t.id")])}
    limit ${f.limit ?? 100000} offset ${f.offset ?? 0}`.execute(db);
  return r.rows.map(({ used, home_used, ...i }) => ({
    ...i, open: i.voided_on && (!asOf || i.voided_on <= asOf) ? 0 : roundMoneyAmount(Number(i.total) - Number(used), i.currency), home_open: i.voided_on && (!asOf || i.voided_on <= asOf) ? 0 : roundMoneyAmount(Number(i.home_total) - Number(home_used), i.home_currency),
  }));
}

export async function readItem(db: Db | Trx, id: string): Promise<OpenItem> {
  const [i] = await readItems(db, { ids: [id], withVoid: true });
  if (!i) throw new LedgerRefused("not_found", "That item is not in the books.", 404);
  return i;
}

const later = (...days: string[]) => days.reduce((a, b) => (a > b ? a : b));

/** Match what is owed with what settles it, up to what is open on both. */
export async function applyItems(trx: Trx, log: Log, who: ItemWho, a: { owed: string; settles: string; amount?: number | null; on: string }): Promise<{ id: string; amount: number } | null> {
  await lockBooks(trx);
  const [o, s] = [await readItem(trx, a.owed), await readItem(trx, a.settles)];
  if (!o.owed || s.owed || o.side !== s.side) throw new LedgerRefused("cannot_apply", "A payment or a credit is applied to an invoice, a bill or a refund.", 400);
  if (o.party_key !== s.party_key) throw new LedgerRefused("other_party", `${s.party_name} and ${o.party_name} are not the same, so one can't settle the other.`);
  if (o.currency !== s.currency) throw new LedgerRefused("other_currency", `One is in ${s.currency} and the other in ${o.currency}, so they can't be matched.`);
  const amount = a.amount == null ? Math.min(o.open, s.open) : roundMoneyAmount(a.amount, o.currency);
  if (a.amount != null && !(amount > 0)) throw new LedgerRefused("not_an_amount", "The amount has to be more than zero.", 400);
  if (amount > o.open || amount > s.open) throw new LedgerRefused("too_much", `Only ${Math.min(o.open, s.open)} ${o.currency} is open to match.`);
  if (!(amount > 0)) return null;
  const inHome = (i: OpenItem) => (amount === i.open ? i.home_open : Math.min(i.home_open, roundMoneyAmount(amount * Number(i.fx_rate), who.home)));
  const [homeOwed, homeSettles] = [inHome(o), inHome(s)];
  const on = later(a.on, o.item_date, s.item_date);
  const off = roundMoneyAmount(homeOwed - homeSettles, who.home);
  let entryId: string | null = null;
  if (off !== 0) {
    // The rate moved between the two: what is left in the control account is a gain or a loss.
    const clearsByCredit = (o.side === "receivable") === off > 0;
    const v = Math.abs(off);
    const { entry } = await postEntry(trx, log, {
      ...who, date: on, currency: who.home, kind: "exchange", memo: `Exchange difference, ${o.party_name}${o.number ? ` ${o.number}` : ""}`,
      lines: clearsByCredit ? [{ role: "exchange", debit: v }, { role: o.side, credit: v }] : [{ role: o.side, debit: v }, { role: "exchange", credit: v }],
    });
    entryId = entry.id;
  }
  const made = await trx.insertInto("accounting_applications").values({
    owed_id: o.id, settles_id: s.id, amount: String(amount), home_owed: String(homeOwed), home_settles: String(homeSettles), applied_on: on, entry_id: entryId, created_by: who.userId,
  }).returning("id").executeTakeFirstOrThrow();
  await log({ orgId: who.orgId, userId: who.userId, action: "item_applied", ref: { module: "accounting", entityType: "item", entityId: o.id }, diff: { name: itemWords(o), from: s.number || KIND_WORD[s.kind], to: o.number || KIND_WORD[o.kind] } });
  return { id: made.id, amount };
}

export async function undoApplication(trx: Trx, log: Log, who: ItemWho, id: string, on: string): Promise<{ owed_id: string; settles_id: string; amount: number }> {
  await lockBooks(trx);
  const x = await trx.selectFrom("accounting_applications").selectAll().where("id", "=", id).executeTakeFirst();
  if (!x) throw new LedgerRefused("not_found", "That match is not in the books.", 404);
  if (x.undone_on) throw new LedgerRefused("already_undone", "That match was already taken back.");
  const day = later(on, x.applied_on);
  if (x.entry_id) await reverseEntry(trx, log, { ...who, entryId: x.entry_id, date: day });
  await trx.updateTable("accounting_applications").set({ undone_on: day }).where("id", "=", id).execute();
  await log({ orgId: who.orgId, userId: who.userId, action: "item_unapplied", ref: { module: "accounting", entityType: "item", entityId: x.owed_id }, diff: { name: itemWords(await readItem(trx, x.owed_id)) } });
  return { owed_id: x.owed_id, settles_id: x.settles_id, amount: Number(x.amount) };
}

/** Take an item back: its entry is reversed and it stays on the list as void. */
export async function voidItem(trx: Trx, log: Log, who: ItemWho, id: string, on: string, opts: { bank_cancelled?: boolean; unapply?: boolean; memo?: string | null; match_ids?: string[] } = {}): Promise<Item> {
  await lockBooks(trx);
  const i = await readItem(trx, id);
  if (i.void_entry_id) throw new LedgerRefused("already_void", "That is already void.");
  const exported = await trx.selectFrom("accounting_run_payments as p").innerJoin("accounting_payment_runs as r", "r.id", "p.run_id").select("r.id").where("p.item_id", "=", id).where("r.ach_sealed", "is not", null).executeTakeFirst();
  if (exported && !opts.bank_cancelled) throw new LedgerRefused("bank_cancellation_required", "Confirm that the bank cancelled this payment before voiding it.");
  if (exported) await trx.updateTable("accounting_payment_runs").set({ ach_cancelled: true }).where("id", "=", exported.id).execute();
  const applied = await trx.selectFrom("accounting_applications").select("id").where((e) => e.or([e("owed_id", "=", id), e("settles_id", "=", id)])).where("undone_on", "is", null).execute();
  if (opts.match_ids && applied.some((x) => !opts.match_ids!.includes(x.id))) throw new LedgerRefused("matches_changed", "Someone matched this payment afterwards. Take those matches back before undoing the payment.");
  if (applied.length && !opts.unapply) throw new LedgerRefused("still_applied", "It is matched with something else. Take that match back first.");
  for (const x of applied) await undoApplication(trx, log, who, x.id, on);
  const day = later(on, i.item_date);
  const back = await reverseEntry(trx, log, { ...who, entryId: i.entry_id, date: day, memo: opts.memo?.trim() || `Void: ${i.memo}` });
  const gone = await trx.updateTable("accounting_items").set({ void_entry_id: back.id, voided_on: day }).where("id", "=", id).returningAll().executeTakeFirstOrThrow();
  await log({ orgId: who.orgId, userId: who.userId, action: "item_voided", ref: { module: "accounting", entityType: "item", entityId: id }, diff: { name: itemWords(i), kind: i.kind, number: i.number, ...(exported ? { bank_cancelled: true } : {}) } });
  return gone;
}

// ── what the items say ─────────────────────────────────────────────────────

export interface AgingRow { party_key: string; party_name: string; current: number; d30: number; d60: number; d90: number; over: number; unapplied: number; total: number }
const DAY = 86_400_000;
const daysPast = (due: string, asOf: string) => Math.round((Date.parse(asOf) - Date.parse(due)) / DAY);

/** What is open by how late it is, one row per customer or vendor, in the workspace's own currency. */
export async function aging(db: Db | Trx, side: Side, asOf: string, home: string) {
  const rows = new Map<string, AgingRow>();
  for (const i of await readItems(db, { side, asOf })) {
    if (i.home_open === 0) continue;
    const r = rows.get(i.party_key) ?? { party_key: i.party_key, party_name: i.party_name, current: 0, d30: 0, d60: 0, d90: 0, over: 0, unapplied: 0, total: 0 };
    r.party_name = i.party_name;
    const late = daysPast(i.due_on ?? i.item_date, asOf);
    const at = !i.owed || i.kind === "refund" ? "unapplied" : late <= 0 ? "current" : late <= 30 ? "d30" : late <= 60 ? "d60" : late <= 90 ? "d90" : "over";
    const v = i.owed ? i.home_open : -i.home_open;
    r[at] = roundMoneyAmount(r[at] + v, home);
    r.total = roundMoneyAmount(r.total + v, home);
    rows.set(i.party_key, r);
  }
  const list = [...rows.values()].sort((a, b) => a.party_name.localeCompare(b.party_name));
  const sum = (k: "current" | "d30" | "d60" | "d90" | "over" | "unapplied" | "total") => roundMoneyAmount(list.reduce((n, r) => n + r[k], 0), home);
  return { side, as_of: asOf, currency: home, rows: list, totals: { current: sum("current"), d30: sum("d30"), d60: sum("d60"), d90: sum("d90"), over: sum("over"), unapplied: sum("unapplied"), total: sum("total") }, control: await controlCheck(db, side, asOf, home, sum("total")) };
}

/** The items against the control account they post to, as of one day. */
async function controlCheck(db: Db | Trx, side: Side, asOf: string, home: string, items: number) {
  const account = await accountOfRole(db, side);
  const r = await sql<{ net: string }>`select coalesce(sum(l.home_debit - l.home_credit), 0) as net from accounting_lines l join accounting_entries e on e.id = l.entry_id where l.account_id = ${account.id} and e.entry_date <= ${asOf}::date`.execute(db);
  const net = Number(r.rows[0]!.net);
  const ledger = roundMoneyAmount(side === "receivable" ? net : -net, home) || 0;
  return { account_id: account.id, account: `${account.number} ${account.name}`, ledger, items, ties: ledger === items };
}

/** One customer's (or vendor's) statement in one currency: what stood before, what happened, what is owed. */
export async function statement(db: Db | Trx, side: Side, party: string, from: string, to: string, currency?: string | null) {
  const all = await readItems(db, { side, party, asOf: to, withVoid: true });
  const latest = all.at(-1);
  if (!latest) throw new LedgerRefused("nothing_there", "There is nothing in the books for them up to that day.", 404);
  const money = currency || latest.currency;
  const mine = all.filter((i) => i.currency === money);
  const signed = (i: Item) => (i.owed ? Number(i.total) : -Number(i.total));
  const movements = mine.flatMap((i) => [
    { id: i.id, date: i.item_date, kind: i.kind as Item["kind"] | "void", number: i.number, due_on: i.due_on, memo: i.memo, amount: signed(i), open: i.owed ? i.open : -i.open },
    ...(i.voided_on && i.voided_on <= to ? [{ id: i.id, date: i.voided_on, kind: "void" as const, number: i.number, due_on: null, memo: `Void: ${i.memo}`, amount: -signed(i), open: 0 }] : []),
  ]).sort((a, b) => a.date.localeCompare(b.date));
  const opening = roundMoneyAmount(movements.filter((m) => m.date < from).reduce((n, m) => n + m.amount, 0), money);
  let balance = opening;
  const rows = movements.filter((m) => m.date >= from).map((m) => {
    balance = roundMoneyAmount(balance + m.amount, money);
    return { ...m, balance };
  });
  const open = mine.filter((i) => i.open > 0 && i.owed && i.kind !== "refund").map((i) => ({ id: i.id, number: i.number, date: i.item_date, due_on: i.due_on, total: Number(i.total), open: i.open, days_late: Math.max(0, daysPast(i.due_on ?? i.item_date, to)) }));
  return { side, party_key: party, party_name: latest.party_name, party_address: mine.map((i) => i.party_address).filter(Boolean).at(-1) ?? null, currency: money, currencies: [...new Set(all.map((i) => i.currency))], from, to, opening, rows, closing: balance, open };
}
export type Statement = Awaited<ReturnType<typeof statement>>;
