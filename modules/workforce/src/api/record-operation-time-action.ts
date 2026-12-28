// workforce:record-operation-time, the handler its manifest entry names. Fired
// by the builds.operation.time_logged event: everything it needs is on the event.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { WorkforceDB } from "../db.js";
import { recordOperationTime } from "./clock.js";

export function registerRecordOperationTimeAction(): void {
  platform().actions.registerHandler("workforce.record-operation-time", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<WorkforceDB>;
    const out = await recordOperationTime(db, ctx.event?.payload);
    return out.recorded ? { ok: true } : { ok: true, skipped: out.why };
  });
}
