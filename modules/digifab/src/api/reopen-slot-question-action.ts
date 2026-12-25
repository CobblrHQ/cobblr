// digifab:reopen-slot-question: the Undo of digifab:leave-slot-question. It opens the question again only while
// the "Not now" is still what closed it: an answer given since stays answered.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const UUID = /^[0-9a-f-]{36}$/i;

export function registerReopenSlotQuestion(): void {
  platform().actions.registerHandler("digifab.reopen-slot-question", async (ctx) => {
    const id = text(ctx.args?.question_id);
    if (!UUID.test(id)) return { ok: false, error: "That question is not here any more." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const row = await db.selectFrom("digifab_slot_questions").select(["closed_at", "closed_how"]).where("id", "=", id).executeTakeFirst();
    if (!row) return { ok: false, error: "That question is not here any more." };
    if (!row.closed_at) return { ok: true, summary: "That question is open again." };
    if (row.closed_how !== "dismissed") return { ok: true, summary: "That question was answered since, so it stays closed." };
    await db.updateTable("digifab_slot_questions").set({ closed_at: null, closed_how: null }).where("id", "in", [id, ...text(ctx.args?.more).split(",").filter((m) => UUID.test(m))]).where("closed_how", "=", "dismissed").execute();
    return { ok: true, summary: "The question is open again." };
  });
}
