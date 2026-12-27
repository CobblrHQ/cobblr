import { undoStartedOrderWork } from "../start-order-work.js";
import { platform } from "@cobblr/platform-contract";

export function registerUndoStartOrderWorkAction(): void {
  platform().actions.registerHandler("sales.undo-start-order-work", async ctx => {
    const orderId = ctx.entity?.kind === "sales:order" ? ctx.entity.id : String(ctx.args?.order_id ?? "");
    const receipt = ctx.args?.receipt;
    if (!orderId || typeof receipt !== "string") return { ok: false, error: "Use the Undo from Start work." };
    return undoStartedOrderWork(ctx.orgId, ctx.userId, orderId, receipt);
  });
}
