import { changeLine, LinePatch } from "../receipts.js";
import { Refused } from "../refused.js";
import { onAction, readArgs } from "./action.js";

export function registerSetLineAction(): void {
  onAction("set-line", async (ctx, db, args) => {
    const { line_id: id, ...patch } = args;
    if (typeof id !== "string") throw new Refused("which_line", "Say which line.", 400);
    const row = await changeLine(db, ctx.orgId, ctx.userId, id, readArgs(LinePatch, patch));
    return { line_id: row.id, summary: "Changed the receipt line." };
  });
}
