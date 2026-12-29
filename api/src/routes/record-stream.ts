// The workspace's record stream: an open page hears that a record it shows was
// written elsewhere and reads it again (#6337). A ticket, minted by a member
// through the ordinary authed door, names the workspace; the stream itself
// carries only which record changed, never its contents, so a tab still reads
// the record through the routes that check what this person may see.

import { Router } from "express";
import { requireAuth } from "../auth/middleware.js";
import { withTenant } from "../middleware/tenant.js";
import { openWorkspaceSse, signInOf, signStreamTicket, verifyStreamTicket } from "../lib/event-stream.js";
import { onRecordChange } from "../platform/record-stream.js";
import { hiddenFrom } from "../platform/record-access.js";
import { RECORD_STREAM_EVENT } from "@cobblr/platform-contract/record-stream";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";

export const recordStreamRouter = Router({ mergeParams: true });

const STREAM_AUD = "record-changes";
/** A guest is told no record's changes: they see the portal (#4115). */
const RECORD_STREAM_LEAST = "member" as const;

// AI-REACH: exempt: a browser tab's live refresh channel; an assistant reads
// records directly and has no open page to keep fresh.
// ROLE: member and above, never a guest (it writes nothing: the ticket opens a stream that says only
// which record changed, and every read after it checks what this person may see)
recordStreamRouter.post("/:slug/records/stream-ticket", requireAuth, withTenant, async (req, res, next) => {
  try {
    // A guest sees the portal, never which records changed (#4115); their
    // tab does not ask (useRecordStream), and the server does not answer.
    if (!roleSatisfies(req.tenant!.role, [RECORD_STREAM_LEAST])) {
      res.status(403).json({ error: { code: "role_too_low", message: "Live record updates are for members and above; a guest reads what the portal shares." } });
      return;
    }
    res.json({ ticket: await signStreamTicket(STREAM_AUD, signInOf(req.session!), { org: req.tenant!.org.id }) });
  } catch (err) {
    next(err);
  }
});

// AI-REACH: exempt: the stream behind the ticket above, for an open tab only.
recordStreamRouter.get("/:slug/records/stream", async (req, res, next) => {
  try {
    const ticket = typeof req.query.ticket === "string" ? req.query.ticket : "";
    const who = ticket ? await verifyStreamTicket(STREAM_AUD, ticket) : null;
    if (!who || typeof who.org !== "string") {
      res.status(401).json({ error: { code: "bad_ticket", message: "A valid stream ticket is required." } });
      return;
    }
    // Only while they are a member and above: a removed member's open tab,
    // and one made a guest, heard which records changed after (#4115).
    const stream = await openWorkspaceSse(res, { orgId: who.org, signIn: who.signIn }, RECORD_STREAM_LEAST);
    if (!stream) return;
    const { send, stop } = stream;
    // Which record changed is itself something a person who may not open it is not told.
    const org = who.org;
    const off = onRecordChange(org, (change) => {
      // DETACHED: one event on a stream already answered; a check that fails sends nothing
      void hiddenFrom(org, who.signIn.userId, [change.id])
        .then((hidden) => {
          if (hidden.size === 0) send(RECORD_STREAM_EVENT, change);
        })
        .catch((err) => console.error("[record-stream] could not check who may hear a change:", (err as Error).message));
    });
    req.on("close", () => {
      stop();
      off();
    });
  } catch (err) {
    next(err);
  }
});
