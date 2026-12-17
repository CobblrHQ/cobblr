// An update that changes an identity field says so in its answer.
//
// The page asks first (a locked field, a confirm that names what depends on
// the old value); the API and the assistant edit deliberately, so they are not
// blocked, but the result tells them the field is one other things find the
// record by and names any link that no longer matches
// (@cobblr/platform-contract/identity-fields). The one seam every module's
// record route passes through is the history capture (history-http.ts), so
// no module repeats this.

import { identityChangesOf, identityFieldsOf } from "@cobblr/platform-contract/identity-fields";
import type { HistoryWrite } from "./record-history.js";

export async function withIdentityChanges(write: HistoryWrite, body: unknown): Promise<unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body) || !identityFieldsOf(write.kind).length) return body;
  try {
    const after = await write.readAfter();
    if (!after) return body;
    const changes = await identityChangesOf({ orgId: write.orgId, kind: write.kind, recordId: write.id, before: write.before, after });
    if (!changes.length) return body;
    return { ...(body as Record<string, unknown>), identity_changes: changes, identity_notice: changes.map((c) => c.sentence).join(" ") };
  } catch {
    // Saying so is a courtesy to the reader: it never fails a save that landed.
    return body;
  }
}
