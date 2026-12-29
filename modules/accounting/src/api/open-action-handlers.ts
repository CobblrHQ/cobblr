// The actions on what is owed: the same service calls as the routes in open-items.ts.
import { platform, readJsonArg } from "@cobblr/platform-contract";
import type { Side } from "../db.js";
import { readItems } from "../items.js";
import { LedgerRefused } from "../ledger.js";
import { agingAt, CreditInput, figures, issueCredit, matchItems, PaymentInput, recordPayment, RefundInput, refundItem, statementFor, unmatch, voidOne } from "../open-service.js";
import { booksAction, given, idOf, readArgs, text } from "./action-kit.js";

export function sideOf(v: unknown): Side {
  if (v === "receivable" || v === "payable") return v;
  throw new LedgerRefused("which_side", "Say receivable (customers) or payable (vendors).", 400);
}
const undoWith = (handler: string, step: (r: Record<string, unknown>) => { action_id: string; args: Record<string, unknown> }) =>
  platform().actions.registerUndo(handler, (result) => {
    const r = result as Record<string, unknown> | null;
    return r?.ok === true ? step(r) : null;
  });

function readMatchIds(args: Record<string, unknown>): string[] {
  const ids = readJsonArg(args, "match_ids");
  if (!Array.isArray(ids) || ids.some((id: unknown) => typeof id !== "string")) throw new LedgerRefused("bad_matches", "The payment's saved matches could not be read. Review it before undoing it.", 400);
  return ids as string[];
}

export function registerOpenItemActions(): void {
  booksAction("accounting.record-payment", async (db, who, args) => {
    const items = readJsonArg(args, "items");
    const r = await recordPayment(db, who, readArgs(PaymentInput, { ...given(args, ["request_id", "side", "party", "amount", "oldest", "date", "method", "reference", "account", "currency", "rate"]), ...(items ? { items } : {}) }));
    return { item_id: r.payment.id, match_ids: r.match_ids, applied: r.applied, on_account: r.on_account, summary: `Payment of ${Number(r.payment.total)} ${r.payment.currency} recorded, ${r.payment.party_name}${r.on_account ? `; on account: ${r.on_account}` : ""}` };
  });
  undoWith("accounting.record-payment", (r) => ({ action_id: "accounting:void-item", args: { item: r.item_id, unapply: true, match_ids: r.match_ids ?? [] } }));

  booksAction("accounting.issue-credit", async (db, who, args) => {
    const r = await issueCredit(db, who, readArgs(CreditInput, given(args, ["item", "amount", "reason", "number", "date"])));
    return { item_id: r.credit.id, applied: r.applied, summary: `Credit ${r.credit.number} of ${Number(r.credit.total)} ${r.credit.currency}, ${r.credit.party_name}` };
  });
  undoWith("accounting.issue-credit", (r) => ({ action_id: "accounting:void-item", args: { item: r.item_id, unapply: true } }));

  booksAction("accounting.refund-credit", async (db, who, args) => {
    const { refund } = await refundItem(db, who, readArgs(RefundInput, given(args, ["item", "amount", "date", "method", "reference", "account"])));
    return { item_id: refund.id, summary: `Refund of ${Number(refund.total)} ${refund.currency} recorded, ${refund.party_name}` };
  });
  undoWith("accounting.refund-credit", (r) => ({ action_id: "accounting:void-item", args: { item: r.item_id, unapply: true } }));

  booksAction("accounting.match-items", async (db, who, args) => {
    const [owed, settles] = [idOf(args.owed), idOf(args.settles)];
    const r = await matchItems(db, who, { owed, settles, amount: args.amount == null ? null : Number(args.amount) });
    return { match_id: r.id, amount: r.amount, summary: `${r.amount} matched` };
  });
  undoWith("accounting.match-items", (r) => ({ action_id: "accounting:unmatch-items", args: { match: r.match_id } }));

  booksAction("accounting.unmatch-items", async (db, who, args) => ({ ...(await unmatch(db, who, idOf(args.match))), summary: "The match was taken back" }));
  undoWith("accounting.unmatch-items", (r) => ({ action_id: "accounting:match-items", args: { owed: r.owed_id, settles: r.settles_id, amount: r.amount } }));

  booksAction("accounting.void-item", async (db, who, args) => {
    const i = await voidOne(db, who, idOf(args.item), { bank_cancelled: args.bank_cancelled === true, unapply: args.unapply === true, reason: text(args.reason), ...(args.match_ids !== undefined ? { match_ids: readMatchIds(args) } : {}) });
    return { item_id: i.id, summary: `Voided: ${i.memo}` };
  });

  booksAction("accounting.read-open-items", async (db, who, args) => {
    const side = sideOf(args.side);
    const party = text(args.party);
    if (args.what === "aging") return { data: await agingAt(db, who, side, text(args.to)) };
    if (args.what === "statement") {
      if (!party) throw new LedgerRefused("which_party", "Say whose statement, by its key from the aging.", 400);
      return { data: await statementFor(db, who, side, party, { from: text(args.from), to: text(args.to) }) };
    }
    if (args.what !== "items") throw new LedgerRefused("which_read", "Read aging, items or statement.", 400);
    const found = await readItems(db, { unreadable: await platform().recordAccess.unreadableFields(who.orgId), side, openOnly: true, limit: 201, ...(party ? { party } : {}), ...(text(args.q) ? { q: text(args.q)! } : {}) });
    return { data: { items: found.slice(0, 200).map(figures), complete: found.length <= 200 } };
  });
}
