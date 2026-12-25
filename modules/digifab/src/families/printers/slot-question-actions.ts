// The "Not now" on a slot's question card (digifab:leave-slot-question), and what
// the inbox says once a question is answered or gone: the card's button is
// dropped and its row says how, whichever door answered it (the app's page, the
// Loaded panel, an assistant, the printer's tray reading empty).
import { platform, SYSTEM_VIEWER } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { SKIP_ACTION } from "./filament-follow.js";
import { registerReopenSlotQuestion } from "../../api/reopen-slot-question-action.js";

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const UUID = /^[0-9a-f-]{36}$/i;
/** The other questions a card for several slots asks, by id. */
export const idsIn = (v: unknown): string[] => text(v).split(",").filter((id) => UUID.test(id));

export function registerSlotQuestionActions(): void {
  platform().actions.registerHandler("digifab.leave-slot-question", async (ctx) => {
    const id = text(ctx.args?.question_id);
    if (!UUID.test(id)) return { ok: false, error: "That question is not here any more." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const row = await db.selectFrom("digifab_slot_questions").select(["closed_at", "closed_how"]).where("id", "=", id).executeTakeFirst();
    if (!row) return { ok: false, error: "That question is not here any more." };
    const left = await db.updateTable("digifab_slot_questions").set({ closed_at: new Date(), closed_how: "dismissed" }).where("id", "in", [id, ...idsIn(ctx.args?.more)]).where("closed_at", "is", null).returning("id").execute();
    if (!left.length) return { ok: true, summary: "That question was already answered." };
    const [first, ...more] = left.map((r) => r.id);
    return { ok: true, summary: "Left alone. Cobblr asks again only if the printer's reading changes.", data: { question_id: first, ...(more.length ? { more: more.join(",") } : {}), left: true } };
  });

  platform().actions.registerUndo("digifab.leave-slot-question", (result) => {
    const r = result as { ok?: unknown; data?: { question_id?: unknown; more?: unknown; left?: unknown } } | null;
    if (r?.ok !== true || r.data?.left !== true || typeof r.data.question_id !== "string") return null;
    return { action_id: "digifab:reopen-slot-question", args: { question_id: r.data.question_id, ...(typeof r.data.more === "string" ? { more: r.data.more } : {}) } };
  });

  registerReopenSlotQuestion();

  platform().notifications.registerActionSettlement([SKIP_ACTION], async (orgId, args) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    return Promise.all(args.map(async (a) => {
      const id = text(a.question_id);
      if (!UUID.test(id)) return null;
      const row = await db.selectFrom("digifab_slot_questions").select(["closed_at", "closed_how", "part_id"]).where("id", "=", id).executeTakeFirst();
      if (!row) return { label: "No longer asked", at: null };
      if (!row.closed_at) return null;
      const others = idsIn(a.more);
      if (others.length && (await db.selectFrom("digifab_slot_questions").select("id").where("id", "in", others).where("closed_at", "is", null).limit(1).execute()).length) return null;
      const at = row.closed_at.toISOString();
      if (others.length) return { label: "All settled", at };
      if (row.closed_how === "answered") {
        // SYSTEM-READ: who is reading the inbox does not change which spool was said.
        const spool = row.part_id ? await platform().entities.lookup(orgId, "inventory:part", row.part_id, SYSTEM_VIEWER).catch(() => null) : null;
        return { label: spool ? `Answered: ${spool.title}` : "Answered", at };
      }
      if (row.closed_how === "dismissed") return { label: "Left alone", at };
      if (row.closed_how === "cleared") return { label: "The slot reads empty now", at };
      return { label: "Cobblr found the spool", at };
    }));
  });
}
