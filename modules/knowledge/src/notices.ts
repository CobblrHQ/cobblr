// The two things a controlled document asks of somebody else: approve this, and
// read this. Each goes to the people it is for, never to the one who did it.

import { platform } from "@cobblr/platform-contract";
import type { Entry, Revision } from "./db.js";
import type { Db } from "./documents.js";
import { PERSON, readerStates } from "./readers.js";

export const REVIEW_ASKED = "knowledge.review-asked";
export const TO_READ = "knowledge.to-read";

const docName = (e: Entry, title = e.title) => (e.code ? `${e.code} ${title}` : title);

async function tell(orgId: string, userIds: readonly string[], notice: { eventType: string; message: string }, entry: Entry): Promise<void> {
  const link_url = await platform().entities.recordAddressForEntity(orgId, "knowledge:entry", entry.id).catch(() => undefined);
  for (const userId of new Set(userIds)) {
    await platform()
      // dispatch-per-row-ok: one message to each person it is for, about this one document.
      .notifications.dispatch({ orgId, userId, ...notice, module: "knowledge", entityType: "entry", entityId: entry.id, ...(link_url ? { link_url } : { no_link_reason: "the document was removed since" }) })
      .catch((err: unknown) => console.error("[knowledge] notice not sent:", (err as Error).message));
  }
}

/** Whoever was asked by name, else everyone this kind of notice is for. */
export async function askForReview(orgId: string, from: string | null, entry: Entry, r: Revision): Promise<void> {
  const asked = r.asked_person ? await platform().accounts.userForPerson(orgId, r.asked_person) : null;
  const to = asked ? [asked] : (await platform().notifications.audienceFor(orgId, REVIEW_ASKED)).filter((u) => u !== from);
  await tell(orgId, to, { eventType: REVIEW_ASKED, message: `Revision ${r.rev} of ${docName(entry, r.title)} is waiting for approval.` }, entry);
}

/** Everyone who has to read the revision just released and has a sign-in. */
export async function askToRead(db: Db, orgId: string, from: string | null, entry: Entry, revisions: readonly Revision[]): Promise<void> {
  if (entry.read_by === "nobody") return;
  const { required } = await readerStates(db, orgId, entry, revisions);
  const waiting = required.filter((r) => r.kind === PERSON && r.state !== "read");
  const users = await platform().db.fanOut(orgId, waiting, (r) => platform().accounts.userForPerson(orgId, r.id));
  await tell(orgId, users.filter((u): u is string => !!u && u !== from), { eventType: TO_READ, message: `Revision ${entry.rev} of ${docName(entry)} was released. Read it before you next use it.` }, entry);
}
