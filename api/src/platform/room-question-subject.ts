// A question for the machine room, as the subject of the notices people were
// sent: settled the moment it is answered, runs out or is taken back, so its
// buttons go everywhere at once (notification-subjects.ts). Its own file with
// no import of the service, so the inbox loads it without a cycle.
import { meta } from "../db/meta.js";
import { registerNotificationSubject, type Settled } from "./notification-subjects.js";

export const ROOM_QUESTION_ENTITY = "room_question";

registerNotificationSubject(ROOM_QUESTION_ENTITY, async (orgId, ids) => {
  const rows = await meta.selectFrom("room_questions")
    .select(["id", "state", "answers", "answer_id", "answered_name", "closed_at", "expires_at"])
    .where("org_id", "=", orgId).where("id", "in", ids).execute();
  const out = new Map<string, Settled>();
  const known = new Set(rows.map((r) => r.id));
  for (const r of rows) {
    const at = (r.closed_at ?? r.expires_at).toISOString();
    if (r.state === "answered") {
      const label = r.answers.find((a) => a.id === r.answer_id)?.label;
      out.set(r.id, { label: `${r.answered_name ?? "Someone"} answered${label ? `: ${label}` : ""}`, at });
    } else if (r.state === "withdrawn") out.set(r.id, { label: "No longer needed", at });
    else if (r.state === "expired" || r.expires_at.getTime() <= Date.now()) out.set(r.id, { label: "Nobody answered in time", at });
  }
  // An old one that was cleared away is over too.
  for (const id of ids) if (!known.has(id)) out.set(id, { label: "No longer needed", at: null });
  return out;
});
