// Bank accounts, and paying vendors from them: a payment run posts one payment
// per vendor, and prints checks or makes an ACH file for the bank. Nothing here
// moves money. A check number is used once, for good: a check printed again
// gets a new number and the old one is void, so the bank's list and ours agree.

import { sql, type Selectable } from "kysely";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { isRealDay } from "@cobblr/platform-contract/day";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { nachaFile, routingIsValid } from "./bank-files/nacha.js";
import { GENERIC_CSV, GENERIC_FIXED, positivePayFile, PositivePayLayoutSchema, type PositivePayLayout } from "./bank-files/positive-pay.js";
import { MICR_GLYPHS_CONFIRMED } from "./bank-files/micr-glyphs.js";
import { checksPdf, DEFAULT_CHECK_LAYOUT, type CheckLayout, type CheckToPrint } from "./bank-files/check-pdf.js";
import type { BanksTable, ChecksTable, Db, PayeesTable, Trx } from "./db.js";
import { applyItems, postItem, readItem, readItems, type OpenItem } from "./items.js";
import { LedgerRefused, lockBooks } from "./ledger.js";
import { voidOne, whoAt } from "./open-service.js";
import { rateOn } from "./rates.js";
import { change, findAccount, type Who } from "./service.js";

type Bank = Selectable<BanksTable>;
type Check = Selectable<ChecksTable>;
const day = z.string().refine(isRealDay, "Use a day on the calendar, as YYYY-MM-DD.");
const said = (max: number) => optionalField(z.string().trim().max(max));
const routing = z.string().trim().refine(routingIsValid, "That is not a routing number: nine digits, and the last one checks the others.");
const accountNumber = z.string().trim().regex(/^[0-9 -]{4,17}$/, "An account number is 4 to 17 digits.");

export const CheckLayoutInput = z.object({
  position: z.enum(["top", "middle", "bottom"]).default(DEFAULT_CHECK_LAYOUT.position),
  micr: z.boolean().default(DEFAULT_CHECK_LAYOUT.micr).refine((on) => !on || MICR_GLYPHS_CONFIRMED, "The line of magnetic numbers can't be printed yet. Use check stock that has it printed already."),
  signature_line: z.boolean().default(DEFAULT_CHECK_LAYOUT.signature_line),
  offset_x: z.number().min(-72).max(72).default(0),
  offset_y: z.number().min(-72).max(72).default(0),
}).strict();
export const BankInput = z.object({
  /** The account in the chart this bank account is. */
  account: z.string().trim().min(1).max(200),
  bank_name: z.string().trim().min(1).max(100),
  routing,
  /** Left out on a change, the saved one stays. */
  account_number: optionalField(accountNumber),
  shop_address: said(300),
  next_check_no: optionalField(z.number().int().min(1).max(999_999_999)),
  ach_company_id: optionalField(z.string().trim().regex(/^[A-Za-z0-9 ]{10}$/, "The bank's company id is ten letters and digits.")),
  check_layout: optionalField(CheckLayoutInput),
  /** `{ "format": "fixed" }` alone is the documented fixed-width layout. */
  positive_pay: optionalField(z.union([z.object({ format: z.literal("fixed") }).strict().transform(() => GENERIC_FIXED), PositivePayLayoutSchema])),
}).strict();
export type BankInput = z.infer<typeof BankInput>;

const seal = (orgId: string, account: string) => platform().integrations.encryptCredentials(orgId, { account });
async function unseal(orgId: string, sealed: string): Promise<string> {
  try {
    if (sealed === "restore:enter-payment-details") throw new Error("details needed");
    return String((await platform().integrations.decryptCredentials(orgId, sealed)).account ?? "");
  } catch {
    throw new LedgerRefused("payment_details_needed", "Enter the bank or vendor account details again in Settings after this restore. For a saved ACH file, create a new payment run after checking what was already sent.", 400);
  }
}

/** A bank as a screen may show it: never its account number, only the last four. */
export function shown(b: Bank & { account_no?: string; account_name?: string }) {
  const { account_sealed: _never, ...rest } = b;
  return { ...rest, check_layout: { ...DEFAULT_CHECK_LAYOUT, ...b.check_layout } as CheckLayout, positive_pay: (Object.keys(b.positive_pay ?? {}).length ? b.positive_pay : GENERIC_CSV) as unknown as PositivePayLayout };
}
export async function listBanks(db: Db | Trx) {
  const rows = await db.selectFrom("accounting_banks as b").innerJoin("accounting_accounts as a", "a.id", "b.account_id").selectAll("b").select(["a.number as account_no", "a.name as account_name"]).orderBy("a.number").execute();
  return rows.map(shown);
}
async function bankRow(db: Db | Trx, id: string, lock = false): Promise<Bank> {
  let q = db.selectFrom("accounting_banks").selectAll().where("id", "=", id);
  if (lock) q = q.forUpdate();
  const b = await q.executeTakeFirst();
  if (!b) throw new LedgerRefused("no_bank", "That bank account is not set up here.", 404);
  return b;
}

export async function saveBank(db: Db, who: Who, input: BankInput) {
  const digits = input.account_number?.replace(/[ -]/g, "");
  const sealed = digits ? await seal(who.orgId, digits) : null;
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const a = await findAccount(trx, input.account);
    if (a.type !== "asset" || a.role === "receivable" || a.role === "inventory_asset" || a.role === "wip") throw new LedgerRefused("not_a_bank", `${a.name} is not a bank account in the chart.`, 400);
    const before = await trx.selectFrom("accounting_banks").selectAll().where("account_id", "=", a.id).forUpdate().executeTakeFirst();
    if (!before && !sealed) throw new LedgerRefused("no_account_number", "Give the account number, as it is on a check.", 400);
    if (before && input.next_check_no) {
      const used = await trx.selectFrom("accounting_checks").select("number").where("bank_id", "=", before.id).where("number", ">=", input.next_check_no).orderBy("number", "desc").executeTakeFirst();
      if (used) throw new LedgerRefused("number_used", `Check ${used.number} was already used, so the next one is ${used.number + 1} or higher.`, 400);
    }
    const values = {
      bank_name: input.bank_name, routing: input.routing, ...(sealed ? { account_sealed: sealed, account_last4: digits!.slice(-4) } : {}),
      ...(input.shop_address !== undefined ? { shop_address: input.shop_address } : {}), ...(input.next_check_no ? { next_check_no: input.next_check_no } : {}), ...(input.ach_company_id !== undefined ? { ach_company_id: input.ach_company_id } : {}),
      ...(input.check_layout ? { check_layout: sql`${JSON.stringify(input.check_layout)}::jsonb` } : {}), ...(input.positive_pay ? { positive_pay: sql`${JSON.stringify(input.positive_pay)}::jsonb` } : {}),
    };
    const row = before
      ? await trx.updateTable("accounting_banks").set({ ...values, updated_at: new Date() }).where("id", "=", before.id).returningAll().executeTakeFirstOrThrow()
      // check-then-insert: lockBooks above holds the settings row, so two saves take turns
      : await trx.insertInto("accounting_banks").values({ shop_address: null, ach_company_id: null, check_layout: sql`'{}'::jsonb`, positive_pay: sql`'{}'::jsonb`, ...values, account_sealed: sealed!, account_last4: digits!.slice(-4), account_id: a.id }).returningAll().executeTakeFirstOrThrow();
    await log({ ...who, action: before ? "bank_updated" : "bank_created", ref: { module: "accounting", entityType: "bank", entityId: row.id }, diff: { name: row.bank_name } });
    return shown(row);
  });
}

// ── where a vendor is paid ─────────────────────────────────────────────────

export const PayeeInput = z.object({
  vendor: z.string().trim().min(1).max(300),
  address: said(300),
  routing: optionalField(routing),
  account_number: optionalField(accountNumber),
  account_type: optionalField(z.enum(["checking", "savings"])),
}).strict();

const payeeShown = ({ account_sealed: _never, ...p }: Selectable<PayeesTable>) => p;
export async function readPayee(db: Db, key: string) {
  const p = await db.selectFrom("accounting_payees").selectAll().where("party_key", "=", key).executeTakeFirst();
  return p ? payeeShown(p) : null;
}
export async function savePayee(db: Db, who: Who, input: z.infer<typeof PayeeInput>) {
  const digits = input.account_number?.replace(/[ -]/g, "");
  const sealed = digits ? await seal(who.orgId, digits) : null;
  return change(db, who, async (trx, log) => {
    const known = (await readItems(trx, { side: "payable", party: input.vendor })).at(-1) ?? (await readItems(trx, { side: "payable", q: input.vendor })).filter((i) => i.party_name.toLowerCase() === input.vendor.toLowerCase()).at(-1);
    if (!known) throw new LedgerRefused("which_vendor", `There is no bill from ${input.vendor} yet. Enter one first.`, 404);
    const values = { name: known.party_name, ...(input.address !== undefined ? { address: input.address } : {}), ...(input.routing !== undefined ? { routing: input.routing } : {}), ...(input.account_type !== undefined ? { account_type: input.account_type } : {}), ...(sealed ? { account_sealed: sealed, account_last4: digits!.slice(-4) } : {}) };
    const row = await trx.insertInto("accounting_payees").values({ party_key: known.party_key, address: null, routing: null, account_type: null, account_sealed: null, account_last4: null, ...values })
      .onConflict((c) => c.column("party_key").doUpdateSet({ ...values, updated_at: new Date() })).returningAll().executeTakeFirstOrThrow();
    // Who a vendor's money goes to is what a thief changes, so History says it was changed. Every member reads
    // History and only an admin reads the books, so no line of it says a payee, a digit or an amount.
    await log({ ...who, action: "payee_updated", ref: { module: "accounting", entityType: "payee", entityId: "payee" }, diff: { name: "a vendor's payment details", ...(sealed || input.routing ? { bank_details: "changed" } : {}), ...(input.address !== undefined ? { address: "changed" } : {}) } });
    return payeeShown(row);
  });
}

// ── payment runs ───────────────────────────────────────────────────────────

export const RunInput = z.object({
  bank: z.string().uuid(),
  method: z.enum(["check", "ach"]),
  date: optionalField(day),
  /** The bills to pay, each in full or by an amount. */
  bills: z.array(z.object({ id: z.string().uuid(), amount: optionalField(z.number().positive().finite()) }).strict()).min(1).max(500),
}).strict();
export type RunInput = z.infer<typeof RunInput>;

/** Bills due by a day, for a person to pick from. */
export async function dueBills(db: Db, by: string): Promise<OpenItem[]> {
  return (await readItems(db, { side: "payable", openOnly: true })).filter((i) => i.kind === "bill" && (i.due_on ?? i.item_date) <= by).sort((a, b) => (a.due_on ?? a.item_date).localeCompare(b.due_on ?? b.item_date));
}

/** Pay the chosen bills: one payment per vendor, a check number for each when it is a check run. */
export async function payRun(db: Db, who: Who, input: RunInput) {
  const { w, today } = await whoAt(who);
  const date = input.date ?? today;
  if (date < today) throw new LedgerRefused("run_in_the_past", "A payment run is dated today or later. Record a payment that was already made in Vendors, instead.", 400);
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const bank = await bankRow(trx, input.bank, true);
    if (new Set(input.bills.map((b) => b.id)).size !== input.bills.length) throw new LedgerRefused("bill_twice", "One bill is on the list twice.", 400);
    const byVendor = new Map<string, Array<{ bill: OpenItem; amount: number }>>();
    for (const b of input.bills) {
      const bill = await readItem(trx, b.id);
      const amount = b.amount ?? bill.open;
      if (bill.kind !== "bill" || bill.void_entry_id) throw new LedgerRefused("not_a_bill", "Only bills that still stand are paid in a run.", 400);
      if (bill.currency !== "USD") throw new LedgerRefused("not_usd", `Bill ${bill.number} is in ${bill.currency}. US checks and ACH pay US dollars; record that payment by hand.`, 400);
      if (!(bill.open > 0) || amount > bill.open) throw new LedgerRefused("too_much", `Only ${bill.open} is open on bill ${bill.number}.`);
      byVendor.set(bill.party_key, [...(byVendor.get(bill.party_key) ?? []), { bill, amount }]);
    }
    const payees = new Map((await trx.selectFrom("accounting_payees").selectAll().where("party_key", "in", [...byVendor.keys()]).execute()).map((p) => [p.party_key, p]));
    if (input.method === "ach") {
      if (!bank.ach_company_id) throw new LedgerRefused("no_company_id", "Add the company id your bank gave you for ACH in Settings first.", 400);
      const missing = [...byVendor.entries()].filter(([key]) => { const p = payees.get(key); return !p?.routing || !p.account_sealed; }).map(([, v]) => v[0]!.bill.party_name);
      if (missing.length) throw new LedgerRefused("no_bank_details", `Add bank details first for ${missing.join(", ")}.`, 400);
    }
    const run = await trx.insertInto("accounting_payment_runs").values({ bank_id: bank.id, run_date: date, method: input.method, created_by: who.userId }).returningAll().executeTakeFirstOrThrow();
    const rate = await rateOn(who.orgId, "USD", w.home, date);
    let next = bank.next_check_no;
    const payments = [];
    for (const bills of byVendor.values()) {
      const { bill } = bills[0]!;
      const amount = roundMoneyAmount(bills.reduce((n, b) => n + b.amount, 0), "USD");
      const number = input.method === "check" ? next++ : null;
      const { item } = await postItem(trx, log, w, {
        side: "payable", kind: "payment", party: { id: bill.party_id, name: bill.party_name, address: payees.get(bill.party_key)?.address ?? bill.party_address }, number: number ? String(number) : `ACH ${run.number}`, date, currency: "USD", rate, method: input.method === "check" ? "check" : "transfer",
        source: { kind: "accounting:run", id: run.id }, offsets: [{ account_id: bank.account_id, amount }],
      });
      for (const b of bills) await applyItems(trx, log, w, { owed: b.bill.id, settles: item.id, amount: b.amount, on: date });
      await trx.insertInto("accounting_run_payments").values({ run_id: run.id, item_id: item.id }).execute();
      if (number) await trx.insertInto("accounting_checks").values({ bank_id: bank.id, number, item_id: item.id, payee: bill.party_name, amount: String(amount), check_date: date, voided_on: null, void_reason: null, replaces_id: null, printed_at: null, created_by: who.userId }).execute();
      payments.push({ id: item.id, vendor: bill.party_name, amount, number });
    }
    if (next !== bank.next_check_no) await trx.updateTable("accounting_banks").set({ next_check_no: next }).where("id", "=", bank.id).execute();
    await log({ ...who, action: "payment_run_created", ref: { module: "accounting", entityType: "payment_run", entityId: run.id }, diff: { name: `payment run ${run.number}`, number: run.number, method: run.method, payments: payments.length } });
    return { run, payments };
  });
}

export async function listRuns(db: Db) {
  const rows = await db.selectFrom("accounting_payment_runs as r").innerJoin("accounting_run_payments as p", "p.run_id", "r.id").innerJoin("accounting_items as i", "i.id", "p.item_id").innerJoin("accounting_banks as b", "b.id", "r.bank_id")
    .select(["r.id", "r.number", "r.run_date", "r.method", "b.bank_name", "b.account_last4", sql<string>`count(*) filter (where i.void_entry_id is null)`.as("payments"), sql<string>`coalesce(sum(i.total) filter (where i.void_entry_id is null), 0)`.as("total")])
    .groupBy(["r.id", "b.id"]).orderBy("r.number", "desc").limit(200).execute();
  return rows.map((r) => ({ ...r, payments: Number(r.payments), total: Number(r.total) }));
}

// ── checks ─────────────────────────────────────────────────────────────────

export async function listChecks(db: Db, f: { bank?: string | null; from?: string | null; to?: string | null; run?: string | null }) {
  let q = db.selectFrom("accounting_checks as c").innerJoin("accounting_banks as b", "b.id", "c.bank_id").selectAll("c").select(["b.bank_name", "b.account_last4"]);
  if (f.bank) q = q.where("c.bank_id", "=", f.bank);
  if (f.from) q = q.where("c.check_date", ">=", f.from);
  if (f.to) q = q.where("c.check_date", "<=", f.to);
  if (f.run) q = q.where("c.item_id", "in", (e) => e.selectFrom("accounting_run_payments").select("item_id").where("run_id", "=", f.run!));
  return (await q.orderBy("c.number", "desc").limit(1000).execute()).map((c) => ({ ...c, amount: Number(c.amount) }));
}

/** The pages to print for these checks. A void one is never printed again. */
export async function printChecks(db: Db, who: Who, ids: readonly string[], shop: string): Promise<Uint8Array> {
  const checks = ids.length ? await db.selectFrom("accounting_checks").selectAll().where("id", "in", [...ids]).where("status", "=", "issued").orderBy("number").execute() : [];
  if (!checks.length) throw new LedgerRefused("no_checks", "There is no check to print there.", 404);
  if (new Set(checks.map((c) => c.bank_id)).size > 1) throw new LedgerRefused("two_banks", "Print the checks of one bank account at a time.", 400);
  const bank = await bankRow(db, checks[0]!.bank_id);
  const pages: CheckToPrint[] = [];
  const payees: Array<{ kind: string; id: string }> = [];
  for (const c of checks) {
    const pay = await readItem(db, c.item_id);
    if (pay.party_id) payees.push({ kind: pay.side === "receivable" ? "sales:customer" : "purchases:vendor", id: pay.party_id });
    const paid = await db.selectFrom("accounting_applications as x").innerJoin("accounting_items as i", "i.id", "x.owed_id").select(["i.number", "i.item_date", "x.amount"]).where("x.settles_id", "=", c.item_id).where("x.undone_on", "is", null).orderBy("i.item_date").execute();
    const address = (await db.selectFrom("accounting_payees").select("address").where("party_key", "=", pay.party_key).executeTakeFirst())?.address ?? pay.party_address;
    pages.push({ number: c.number, date: c.check_date, payee: c.payee, payee_address: address, amount: Number(c.amount), memo: paid.map((p) => p.number).filter(Boolean).join(", "), stub: paid.map((p) => ({ number: p.number, date: p.item_date, amount: Number(p.amount) })) });
  }
  const pdf = await checksPdf(pages, { shop_name: shop, shop_address: bank.shop_address, bank_name: bank.bank_name, routing: bank.routing, account: await unseal(who.orgId, bank.account_sealed) }, shown(bank).check_layout);
  await db.updateTable("accounting_checks").set({ printed_at: new Date() }).where("id", "in", checks.map((c) => c.id)).where("status", "=", "issued").execute();
  // A bank reads a check's face, so it carries no banner; that a labelled payee's check was printed is still logged.
  await platform().recordAccess.logExport(who.orgId, payees, { how: "Print", detail: `Checks ${checks.map((c) => c.number).join(", ")}` });
  return pdf;
}

/** A check that was spoiled, lost or stopped. Its number stays void for good.
 *  `reprint` keeps the payment and gives it the next number; without it the
 *  payment is void too, and what it paid is open again. */
export async function voidCheck(db: Db, who: Who, id: string, o: { reason?: string | null; reprint: boolean }): Promise<{ voided: number; check: Check | null }> {
  const c = await db.selectFrom("accounting_checks").selectAll().where("id", "=", id).executeTakeFirst();
  if (!c) throw new LedgerRefused("not_found", "That check is not in the books.", 404);
  if (c.status === "void") throw new LedgerRefused("already_void", `Check ${c.number} is already void.`);
  if (!o.reprint) {
    await voidOne(db, who, c.item_id, { unapply: true, reason: o.reason || `Check ${c.number} void` });
    return { voided: c.number, check: null };
  }
  const { today } = await whoAt(who);
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const bank = await bankRow(trx, c.bank_id, true);
    const gone = await trx.updateTable("accounting_checks").set({ status: "void", voided_on: today, void_reason: o.reason?.trim() || "Printed again" }).where("id", "=", id).where("status", "=", "issued").returning("id").executeTakeFirst();
    if (!gone) throw new LedgerRefused("already_void", `Check ${c.number} is already void.`);
    const check = await trx.insertInto("accounting_checks").values({ bank_id: bank.id, number: bank.next_check_no, item_id: c.item_id, payee: c.payee, amount: c.amount, check_date: today, voided_on: null, void_reason: null, replaces_id: c.id, printed_at: null, created_by: who.userId }).returningAll().executeTakeFirstOrThrow();
    await trx.updateTable("accounting_banks").set({ next_check_no: bank.next_check_no + 1 }).where("id", "=", bank.id).execute();
    await trx.updateTable("accounting_items").set({ number: String(check.number) }).where("id", "=", c.item_id).execute();
    await log({ ...who, action: "check_reissued", ref: { module: "accounting", entityType: "check", entityId: check.id }, diff: { name: `check ${check.number}`, void: c.number, number: check.number } });
    return { voided: c.number, check };
  });
}

// ── files for the bank ─────────────────────────────────────────────────────

/** Every check issued in these days, and every one voided in them, whenever it was issued. */
export async function positivePay(db: Db, who: Who, bankId: string, from: string, to: string): Promise<{ text: string; name: string }> {
  if (!isRealDay(from) || !isRealDay(to) || from > to) throw new LedgerRefused("not_a_day", "Use days on the calendar, the first before the last.", 400);
  const bank = await bankRow(db, bankId);
  const rows = await db.selectFrom("accounting_checks").selectAll().where("bank_id", "=", bankId)
    .where((e) => e.or([e.and([e("check_date", ">=", from), e("check_date", "<=", to)]), e.and([e("voided_on", ">=", from), e("voided_on", "<=", to)])])).orderBy("number").execute();
  if (!rows.length) throw new LedgerRefused("no_checks", "No check was issued or voided in those days.", 404);
  const layout = shown(bank).positive_pay;
  try {
    const text = positivePayFile(rows.map((c) => ({ number: c.number, amount: Number(c.amount), date: c.check_date, payee: c.payee, status: c.status })), { account: await unseal(who.orgId, bank.account_sealed), routing: bank.routing }, layout);
    return { text, name: `positive-pay-${from}-to-${to}.${layout.format === "csv" ? "csv" : "txt"}` };
  } catch (e) { throw new LedgerRefused("file_not_made", (e as Error).message, 400); }
}

/** The ACH file of one run, the same bytes each time it is asked for. */
export async function achFile(db: Db, who: Who, runId: string, shop: string): Promise<{ text: string; name: string }> {
  return db.transaction().execute(async (trx) => {
    await lockBooks(trx);
    const run = await trx.selectFrom("accounting_payment_runs").selectAll().where("id", "=", runId).executeTakeFirst();
    if (!run || run.method !== "ach") throw new LedgerRefused("not_found", "That is not an ACH payment run.", 404);
    if (run.ach_cancelled) throw new LedgerRefused("run_cancelled", "A payment in this downloaded run was cancelled. Create a new run for the remaining bills.");
    if (run.ach_sealed) return { text: await unseal(who.orgId, run.ach_sealed), name: `ach-run-${run.number}.txt` };
    const bank = await bankRow(trx, run.bank_id);
    const rows = await trx.selectFrom("accounting_run_payments as p").innerJoin("accounting_items as i", "i.id", "p.item_id").leftJoin("accounting_payees as v", "v.party_key", "i.party_key")
      .select(["i.id", "i.party_name", "i.total", "v.routing", "v.account_sealed", "v.account_type"]).where("p.run_id", "=", runId).where("i.void_entry_id", "is", null).orderBy("i.party_name").orderBy("i.id").execute();
    const payments = [];
    for (const r of rows) {
      if (!r.routing || !r.account_sealed) throw new LedgerRefused("no_bank_details", `Add bank details first for ${r.party_name}.`, 400);
      payments.push({ id: r.id, name: r.party_name, routing: r.routing, account: await unseal(who.orgId, r.account_sealed), account_type: r.account_type ?? ("checking" as const), amount: Number(r.total), reference: `RUN ${run.number}` });
    }
    try {
      const text = nachaFile({ routing: bank.routing, bank_name: bank.bank_name, company_name: shop, company_id: bank.ach_company_id ?? "" }, { payments, effective_on: run.run_date, created_at: new Date(run.created_at).toISOString().slice(0, 16), batch_number: 1 });
      await trx.updateTable("accounting_payment_runs").set({ ach_sealed: await seal(who.orgId, text) }).where("id", "=", run.id).execute();
      return { text, name: `ach-run-${run.number}.txt` };
    } catch (e) { throw new LedgerRefused("file_not_made", (e as Error).message, 400); }
  });
}
