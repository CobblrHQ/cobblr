import { readJsonArg } from "@cobblr/platform-contract";
import { Refused } from "../refused.js";
import { undoMoves } from "../work.js";
import { onAction } from "./action.js";

export function registerUndoWorkAction(): void {
  onAction("undo-work", async (ctx, db, args) => {
    if (typeof args.return_id === "string") return said(await undoMoves(db, ctx.orgId, ctx.userId, { return_id: args.return_id }));
    const ids = readJsonArg<string[]>(args, "move_ids");
    if (!Array.isArray(ids)) throw new Refused("which_count", "Say which counts to take back.", 400);
    return said(await undoMoves(db, ctx.orgId, ctx.userId, { move_ids: ids.map(String) }));
  });
}

const said = (r: { undone: number }) => ({ ...r, summary: r.undone === 1 ? "Took back one count." : `Took back ${r.undone} counts.` });
