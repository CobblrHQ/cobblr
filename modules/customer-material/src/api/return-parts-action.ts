import { platform, readJsonArg } from "@cobblr/platform-contract";
import { custodyHiddenFields } from "../read-permission.js";
import { packingListText } from "../packing-list.js";
import { ReturnInput, returnParts } from "../returns.js";
import { onAction, readArgs, receiptOf } from "./action.js";

export function registerReturnPartsAction(): void {
  onAction("return-parts", async (ctx, db, args) => {
    const r = await returnParts(db, ctx.orgId, ctx.userId, receiptOf(ctx, args), readArgs(ReturnInput, { ...args, lines: readJsonArg(args, "lines") }));
    return { return_id: r.id, return_number: r.return_number, packing_list: packingListText(r.packing_list, await custodyHiddenFields(ctx.orgId, ctx.userId, ctx.wire?.hiddenFields)), summary: "Sent customer parts back." };
  });
  platform().actions.registerUndo("customer-material.return-parts", (result) => {
    const r = result as { ok?: unknown; return_id?: unknown } | null;
    return r?.ok === true && typeof r.return_id === "string" ? { action_id: "customer-material:undo-work", args: { return_id: r.return_id } } : null;
  });
}
