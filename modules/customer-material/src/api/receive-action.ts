import { readJsonArg } from "@cobblr/platform-contract";
import { ReceiptInput, receiveParts } from "../receipts.js";
import { onAction, readArgs } from "./action.js";

export function registerReceiveAction(): void {
  onAction("receive", async (ctx, db, args) => {
    const made = await receiveParts(db, ctx.orgId, ctx.userId, readArgs(ReceiptInput, { ...args, customer: readJsonArg(args, "customer"), lines: readJsonArg(args, "lines"), metadata: readJsonArg(args, "metadata") }));
    return { receipt_id: made.id, receipt_number: made.receipt_number, summary: "Received customer parts." };
  });
}
