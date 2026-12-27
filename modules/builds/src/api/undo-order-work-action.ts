import { undoOrderWork } from "../order-work-launch.js";
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "../db.js";

export function registerUndoOrderWorkAction(): void {
  platform().actions.registerHandler("builds.undo-order-work", async ctx => {
    const args = ctx.args ?? {};
    if (typeof args.source_kind !== "string" || typeof args.source_id !== "string" || typeof args.receipt !== "string") return { ok: false, error: "Use the Undo issued for this start." };
    return undoOrderWork(await platform().tenants.getDb(ctx.orgId) as Kysely<BuildsDB>, args.source_kind, args.source_id, args.receipt);
  });
}
