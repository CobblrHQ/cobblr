// The actions on bills and payment runs: the same service calls as the routes in payables.ts.
import { platform, readJsonArg } from "@cobblr/platform-contract";
import { BillInput, enterBill } from "../bills.js";
import { dueBills, listBanks, listChecks, listRuns, payRun, RunInput, voidCheck } from "../banks.js";
import { LedgerRefused } from "../ledger.js";
import { figures } from "../open-service.js";
import { waitingReceipts } from "../receipts.js";
import { booksAction, given, idOf, readArgs, text } from "./action-kit.js";

export function registerPayablesActions(): void {
  booksAction("accounting.enter-bill", async (db, who, args) => {
    const r = await enterBill(db, who, readArgs(BillInput, { ...given(args, ["vendor", "number", "date", "due_on", "currency", "rate", "memo", "accept_differences"]), lines: readJsonArg(args, "lines") }));
    return { item_id: r.bill.id, differences: r.differences, summary: `Bill ${r.bill.number} of ${Number(r.bill.total)} ${r.bill.currency} from ${r.bill.party_name}` };
  });
  // UNDO: a posted bill never changes, and voiding it is refused once a payment or a credit is matched with it.
  platform().actions.registerUndo("accounting.enter-bill", (result) => {
    const r = result as { ok?: unknown; item_id?: unknown } | null;
    return r?.ok === true ? { action_id: "accounting:void-item", args: { item: r.item_id } } : null;
  });

  booksAction("accounting.pay-bills", async (db, who, args) => {
    const r = await payRun(db, who, readArgs(RunInput, { ...given(args, ["bank", "method", "date"]), bills: readJsonArg(args, "bills") }));
    return { run_id: r.run.id, payments: r.payments, summary: `Payment run ${r.run.number}: ${r.payments.length} ${r.payments.length === 1 ? "vendor" : "vendors"}. ${r.run.method === "check" ? "Print the checks" : "Download the ACH file"} in Accounting, Vendors.` };
  });

  booksAction("accounting.void-check", async (db, who, args) => {
    const r = await voidCheck(db, who, idOf(args.check), { reprint: args.reprint === true, reason: text(args.reason) });
    return { check_id: r.check?.id ?? null, summary: r.check ? `Check ${r.voided} is void, and its payment is now check ${r.check.number}` : `Check ${r.voided} and its payment are void` };
  });

  booksAction("accounting.read-payables", async (db, who, args) => {
    const [from, to] = [text(args.from), text(args.to)];
    if (args.what === "due") return { data: (await dueBills(db, to ?? (await platform().accounts.dayFor(who.userId)))).map(figures) };
    if (args.what === "receipts") return { data: await waitingReceipts(db) };
    if (args.what === "banks") return { data: (await listBanks(db)).map((b) => ({ id: b.id, name: b.bank_name, ending: b.account_last4, account: `${b.account_no} ${b.account_name}`, next_check_no: b.next_check_no })) };
    if (args.what === "runs") return { data: await listRuns(db) };
    if (args.what === "checks") return { data: await listChecks(db, { from, to }) };
    throw new LedgerRefused("which_read", "Read due, receipts, banks, runs or checks.", 400);
  });
}
