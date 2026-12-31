// The same question on everybody's phone and in their notifications (#10292):
// a notice with one button per answer. `now` is urgent, so it reaches a phone
// at once and passes quiet hours; the others follow what each person set.
// When the question ends, every copy closes with it.
import type { Selectable } from "kysely";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import type { NotificationAction, NotificationPriority, RoomQuestionsTable } from "../db/schema.js";
import { meta } from "../db/meta.js";
import type { NotificationCard } from "./channels/types.js";
import { announceNotificationChange } from "./notification-stream.js";
import { ROOM_QUESTION_ENTITY } from "./room-question-subject.js";

type Row = Selectable<RoomQuestionsTable>;

export const ROOM_QUESTION_EVENT = "room.question";
export const ANSWER_ROOM_ACTION = "platform:answer-room-question";

const PRIORITY: Record<Row["urgency"], NotificationPriority> = { now: "urgent", soon: "high", whenever: "normal" };

/** What the notice says. Its buttons carry the revision they were drawn from,
 *  so one pressed after the words changed is refused, never misread. */
export function roomNotice(q: Row): { message: string; card: NotificationCard; actions: NotificationAction[] } {
  const about = q.subject?.name ? `${q.subject.name}: ` : "";
  return {
    message: `${about}${q.sentence}`,
    card: {
      heading: `${about}${q.sentence}`,
      ...(q.detail ? { body: q.detail } : {}),
      context: q.scan ? "Open it to scan the spool with your camera." : "Whoever answers first answers for everyone.",
    },
    actions: q.answers.map((a, i) => ({
      id: `answer-${i}`,
      label: a.label,
      action: ANSWER_ROOM_ACTION,
      args: { question_id: q.id, revision: q.revision, answer_id: a.id },
      style: i === 0 ? ("primary" as const) : ("secondary" as const),
    })),
  };
}

async function changeStanding(q: Row): Promise<void> {
  const n = roomNotice(q);
  const rows = await meta.updateTable("notifications")
    .set({
      message: n.message,
      // jsonb-object-ok: one small document, replaced whole.
      card: JSON.stringify(n.card) as never,
      actions: (n.actions.length ? JSON.stringify(n.actions) : null) as never,
    })
    .where("org_id", "=", q.org_id).where("entity_type", "=", ROOM_QUESTION_ENTITY).where("entity_id", "=", q.id)
    .returning(["id", "user_id"]).execute();
  for (const r of rows) announceNotificationChange(r.user_id, { kind: "changed", id: r.id });
}

/** The question as it stands now, or null once it has ended. */
async function stillOpen(q: Row): Promise<Row | null> {
  const now = await meta.selectFrom("room_questions").selectAll().where("org_id", "=", q.org_id).where("id", "=", q.id).executeTakeFirst();
  return now && now.state === "open" && now.expires_at.getTime() > Date.now() ? now : null;
}

/** Tell everyone who may answer. `changed` rewrites the notices they already
 *  have; `louder` sends again, because it now matters more than it did. */
export async function ringRoomQuestion(q: Row, why: "new" | "changed" | "louder"): Promise<void> {
  if (why !== "new") await changeStanding(q);
  if (why === "changed") return;
  const { dispatch } = await import("./notifications.js");
  const { hiddenFrom } = await import("./record-access.js");
  const people = await meta.selectFrom("org_memberships as m").innerJoin("users as u", "u.id", "m.user_id")
    .select(["m.user_id", "m.role"]).where("m.org_id", "=", q.org_id).where("u.active", "=", true).execute();
  for (const p of people) {
    if (!roleSatisfies(p.role, ["member"])) continue;
    try {
      // A machine this person may not open is not described to them either.
      if (q.subject && (await hiddenFrom(q.org_id, p.user_id, [q.subject.id])).size > 0) continue;
      // Telling a whole team takes a while: whoever is told late is told what
      // is asked by then, and nobody is told once somebody has answered.
      const now = await stillOpen(q);
      if (!now) break;
      const n = roomNotice(now);
      await dispatch({
        orgId: q.org_id,
        userId: p.user_id,
        eventType: ROOM_QUESTION_EVENT,
        message: n.message,
        priority: PRIORITY[now.urgency],
        // OUTSIDE-RECORD-ADDRESS: a question is not a registered record; its page shows every open one.
        link_url: `/room#question-${q.id}`,
        entityType: ROOM_QUESTION_ENTITY,
        entityId: q.id,
        idempotencyKey: `room-question:${q.id}:${now.urgency}`,
        card: n.card,
        ...(n.actions.length ? { actions: n.actions } : {}),
      });
    } catch (err) {
      console.error("[room] one person was not told of a question:", (err as Error).message);
    }
  }
  // It ended or changed while a notice was on its way: the round that closed
  // or rewrote the others came before that one was there.
  const now = await stillOpen(q);
  if (!now) await settleRoomBell(q.org_id, q.id);
  else if (now.revision !== q.revision) await changeStanding(now);
}

/** The question ended: nobody's bell keeps it as something to do. */
export async function settleRoomBell(orgId: string, questionId: string): Promise<void> {
  const rows = await meta.updateTable("notifications").set({ read_at: new Date() })
    .where("org_id", "=", orgId).where("entity_type", "=", ROOM_QUESTION_ENTITY).where("entity_id", "=", questionId)
    .where("read_at", "is", null).returning(["id", "user_id"]).execute();
  for (const r of rows) announceNotificationChange(r.user_id, { kind: "changed", id: r.id });
}
