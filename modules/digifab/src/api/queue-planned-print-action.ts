// Queue a planned print (digifab:queue-planned-print): the handler its manifest entry names. Wired in ./index.ts.
// It makes a queued job for one connected printer and sends nothing to a machine; a start is the job's own send.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { queuePlannedPrint } from "../planned-prints.js";

export function registerQueuePlannedPrintAction(): void {
  platform().actions.registerHandler("digifab.queue-planned-print", async (ctx) => {
    const a = (ctx.args ?? {}) as Record<string, unknown>;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const r = await queuePlannedPrint(db, ctx.orgId, { userId: ctx.userId ?? undefined }, { task: String(a.task ?? ""), printer: a.printer ? String(a.printer) : null });
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, summary: `${r.file} is queued for ${r.printer}. Nothing is sent to the printer until someone starts it.`, data: { job_id: r.job_id } };
  });
}
