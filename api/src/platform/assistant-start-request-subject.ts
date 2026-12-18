import { meta } from "../db/meta.js";
import { START_REQUEST_SUBJECT } from "@cobblr/platform-contract/assistant-start";
import { SETTING_REQUEST_SUBJECT } from "@cobblr/platform-contract/assistant-settings";
import { registerNotificationSubject, type Settled } from "./notification-subjects.js";

// A start request's card keeps its Start and Don't start buttons only while
// the request waits and its thirty minutes are not up: read from the row when
// the inbox is read, never from what a screen remembers pressing.
registerNotificationSubject(START_REQUEST_SUBJECT, async (orgId, ids) => {
  const rows = await meta
    .selectFrom("assistant_start_requests")
    .select(["id", "status", "outcome", "decided_at", "expires_at"])
    .where("org_id", "=", orgId)
    .where("id", "in", ids)
    .execute();
  const settled = new Map<string, Settled>();
  for (const row of rows) {
    const lapsed = row.status === "waiting" && Date.now() > new Date(row.expires_at).getTime();
    if (row.status === "waiting" && !lapsed) continue;
    const at = row.decided_at ? new Date(row.decided_at).toISOString() : lapsed ? new Date(row.expires_at).toISOString() : null;
    const label =
      row.status === "started" ? row.outcome || "Started."
      : row.status === "declined" ? "Not started. You said no."
      : row.status === "failed" ? row.outcome || "It is not known whether the start was sent. Look at the printer."
      : "Expired unanswered. Nothing was started.";
    settled.set(row.id, { label, at });
  }
  return settled;
});

// A setting request's card is the same: its buttons stay only while it waits.
registerNotificationSubject(SETTING_REQUEST_SUBJECT, async (orgId, ids) => {
  const rows = await meta
    .selectFrom("assistant_setting_requests")
    .select(["id", "status", "outcome", "decided_at", "expires_at"])
    .where("org_id", "=", orgId)
    .where("id", "in", ids)
    .execute();
  const settled = new Map<string, Settled>();
  for (const row of rows) {
    const lapsed = row.status === "waiting" && Date.now() > new Date(row.expires_at).getTime();
    if (row.status === "waiting" && !lapsed) continue;
    const at = row.decided_at ? new Date(row.decided_at).toISOString() : lapsed ? new Date(row.expires_at).toISOString() : null;
    const label =
      row.status === "approved" ? row.outcome || "Approved."
      : row.status === "declined" ? "Declined. Nothing changed."
      : row.status === "failed" ? row.outcome || "Approved, but the change could not be made."
      : "Expired unanswered. Nothing changed.";
    settled.set(row.id, { label, at });
  }
  return settled;
});
