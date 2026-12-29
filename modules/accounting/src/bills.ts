// Vendor bills, by hand or against what arrived.
//
// A bill line that names a receipt is matched three ways: what was ordered (the
// price on the order), what arrived (the receipt) and what is billed. When they
// differ the bill is not posted until a person says it is right; then the
// receipt is cleared at the order's price and the rest is a price difference.

import { sql } from "kysely";
import { z } from "zod";
import { isRealDay } from "@cobblr/platform-contract/day";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import type { Db } from "./db.js";
import { postItem, type Item, type Offset } from "./items.js";
import { accountOfRole, LedgerRefused, lockBooks } from "./ledger.js";
import { findParty, whoAt } from "./open-service.js";
import { rateOn } from "./rates.js";
import { waitingReceipts, type WaitingReceipt } from "./receipts.js";
import { change, findAccount, type Who } from "./service.js";

const day = z.string().refine(isRealDay, "Use a day on the calendar, as YYYY-MM-DD.");
const said = (max: number) => optionalField(z.string().trim().max(max));
export const BillLineInput = z.object({
  /** What arrived that this line bills, from the waiting receipts. */
  receipt: optionalField(z.string().uuid()),
  qty: optionalField(z.number().positive().finite()),
  /** What the line comes to. Below zero is a discount on the bill. */
  amount: z.number().finite().min(-1e13).max(1e13),
  /** For a line that names no receipt: number, name or id. */
  account: said(200),
  description: said(500),
}).strict();
export const BillInput = z.object({
  /** The vendor by the list's key or by name. Left out, it is the receipts' vendor. */
  vendor: said(300),
  number: z.string().trim().min(1, "Give the number printed on the bill.").max(100),
  date: optionalField(day),
  due_on: optionalField(day),
  currency: optionalField(z.string().regex(/^[A-Z]{3}$/)),
  rate: optionalField(z.number().positive().finite()),
  memo: said(500),
  lines: z.array(BillLineInput).min(1).max(500),
  /** Post it even though it differs from the order or from what arrived. */
  accept_differences: z.boolean().default(false),
}).strict();
export type BillInput = z.infer<typeof BillInput>;

export interface Difference { receipt: string; description: string; kind: "price" | "quantity"; expected: number; billed: number; message: string }

/** What a bill line clears of its receipt, and where the bill, the order and the arrival disagree. */
export function matchLine(r: WaitingReceipt, qty: number, amount: number): { cleared: number; differences: Difference[] } {
  const differences: Difference[] = [];
  const name = r.description || "The goods";
  if (qty > r.left_qty) differences.push({ receipt: r.id, description: r.description, kind: "quantity", expected: r.left_qty, billed: qty, message: `${name}: ${qty} billed, and ${r.left_qty} arrived and not billed yet.` });
  if (r.left_amount == null || r.amount == null) return { cleared: 0, differences };
  const should = roundMoneyAmount((r.amount * qty) / r.qty, r.currency);
  if (should !== amount) differences.push({ receipt: r.id, description: r.description, kind: "price", expected: should, billed: amount, message: `${name}: billed at ${amount} ${r.currency}, and the order says ${should}.` });
  // The last of it clears whatever is left, so rounding leaves nothing behind.
  return { cleared: qty >= r.left_qty ? r.left_amount : Math.min(should, r.left_amount), differences };
}

export async function enterBill(db: Db, who: Who, input: BillInput): Promise<{ bill: Item; differences: Difference[] }> {
  const { w, today } = await whoAt(who);
  const date = input.date ?? today;
  if (input.due_on && input.due_on < date) throw new LedgerRefused("due_before", "A bill is due on or after its own day.", 400);
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const ids = input.lines.flatMap((l) => (l.receipt ? [l.receipt] : []));
    if (new Set(ids).size !== ids.length) throw new LedgerRefused("receipt_twice", "One arrival is on this bill twice. Put it on one line.", 400);
    const receipts = new Map((await waitingReceipts(trx, ids)).map((r) => [r.id, r]));
    if (receipts.size !== ids.length) throw new LedgerRefused("no_receipt", "One of those arrivals is not in the books any more.", 404);
    const first = [...receipts.values()][0];
    const party = input.vendor ? await findParty(trx, "payable", input.vendor) : first ? { id: first.party_id, name: first.party_name } : null;
    if (!party) throw new LedgerRefused("which_vendor", "Say whose bill it is.", 400);
    // A bill typed by the vendor's name still belongs to the vendor the goods came from.
    if (first && !party.id && party.name.toLowerCase() === first.party_name.toLowerCase()) party.id = first.party_id;
    const stranger = [...receipts.values()].find((r) => (r.party_id && party.id ? r.party_id !== party.id : r.party_name.toLowerCase() !== party.name.toLowerCase()));
    if (stranger) throw new LedgerRefused("other_vendor", `${stranger.description || "Those goods"} came from ${stranger.party_name}, not ${party.name}.`, 400);
    const currency = input.currency ?? first?.currency ?? w.home;
    if ([...receipts.values()].some((r) => r.currency !== currency)) throw new LedgerRefused("other_currency", `Those goods were ordered in ${first!.currency}, so their bill is too. Enter the rest as its own bill.`, 400);
    const postedRates = [...receipts.values()].filter((r) => r.amount != null && r.fx_rate != null).map((r) => r.fx_rate!);
    const unposted = [...receipts.values()].some((r) => r.amount == null || r.fx_rate == null);
    const rate = unposted || !receipts.size ? input.rate ?? (await rateOn(who.orgId, currency, w.home, date)) : postedRates[0]!;
    if (new Set([...postedRates, rate]).size > 1) throw new LedgerRefused("mixed_rates", "Those arrivals were counted at different exchange rates. Enter a bill for each day they arrived.", 400);
    const twice = await trx.selectFrom("accounting_items").select(["id", "item_date"]).where("side", "=", "payable").where("kind", "=", "bill").where("void_entry_id", "is", null)
      .where((e) => e.fn("lower", ["number"]), "=", input.number.toLowerCase()).where(sql<boolean>`lower(btrim(party_name)) = ${party.name.trim().toLowerCase()}`).executeTakeFirst();
    if (twice) throw new LedgerRefused("bill_twice", `Bill ${input.number} from ${party.name} is already entered, dated ${twice.item_date}. Void that one first if it is wrong.`);

    const offsets: Offset[] = [];
    const rows: Array<{ account_id: string | null; description: string; qty: number | null; amount: number; receipt_id: string | null; cleared: number }> = [];
    const differences: Difference[] = [];
    const inventory = await accountOfRole(trx, "inventory_asset");
    for (const l of input.lines) {
      const amount = roundMoneyAmount(l.amount, currency);
      if (amount === 0) continue;
      const r = l.receipt ? receipts.get(l.receipt)! : null;
      if (r) {
        const qty = l.qty ?? r.left_qty;
        if (!(amount > 0) || !(qty > 0)) throw new LedgerRefused("not_an_amount", `${r.description || "An arrival"} needs a quantity and an amount above zero.`, 400);
        const m = matchLine(r, qty, amount);
        differences.push(...m.differences);
        const memo = l.description || r.description || null;
        // Goods the order gave no price for were never posted: the bill is their cost.
        if (r.amount == null) offsets.push({ account_id: inventory.id, amount, memo });
        else {
          if (m.cleared > 0) offsets.push({ role: "received_not_billed", amount: m.cleared, memo });
          const off = roundMoneyAmount(amount - m.cleared, currency);
          if (off !== 0) offsets.push({ role: "price_difference", amount: off, memo });
        }
        rows.push({ account_id: null, description: memo ?? "", qty, amount, receipt_id: r.id, cleared: m.cleared });
      } else {
        if (!l.account) throw new LedgerRefused("which_account", "Say which account each line goes on.", 400);
        const a = await findAccount(trx, l.account);
        if (a.role === "receivable" || a.role === "payable") throw new LedgerRefused("control_account", `${a.name} can't be a line on a bill.`, 400);
        offsets.push({ account_id: a.id, amount, memo: l.description ?? null });
        rows.push({ account_id: a.id, description: l.description ?? "", qty: l.qty ?? null, amount, receipt_id: null, cleared: 0 });
      }
    }
    if (differences.length && !input.accept_differences) {
      throw new LedgerRefused("differs", `${differences.map((d) => d.message).join(" ")} Check it with the vendor, or post it as it is.`);
    }
    const { item: bill } = await postItem(trx, log, w, {
      side: "payable", kind: "bill", party, number: input.number, date, due_on: input.due_on ?? null, currency, rate,
      memo: input.memo || undefined, order_ref: first?.order_ref ?? null, source: first ? { kind: "purchases:order", id: first.order_ref } : null, offsets,
    });
    await trx.insertInto("accounting_bill_lines").values(rows.map((r, i) => ({ ...r, item_id: bill.id, position: i + 1, qty: r.qty == null ? null : String(r.qty), amount: String(r.amount), cleared: String(r.cleared) }))).execute();
    return { bill, differences };
  });
}
