// /orgs/:slug/room: the questions for whoever stands at a machine (#10292),
// for the paired screen in the room, the phone and the web, and the one door
// an assistant or a script asks through.
//
//   GET   /                         what is asked now, and what this screen may give
//   GET   /machines                  the machines on the wall
//   GET   /stream-ticket, /stream    "something changed", to an open screen
//   POST  /questions                 ask (a member's own session, or their token)
//   GET   /questions/:id             how one's own question stands
//   POST  /questions/:id/withdraw    take one's own question back
//   POST  /questions/:id/answer      answer: a person or a paired screen only
//   POST  /approvals/:id/answer      an approval request, by its own rules
//
// Who may answer: a person in their own signed-in session, or a paired
// station's token with what its owner allowed it. Nothing that stands in for
// a person ever answers: not an API token, not an assistant, not an app, not
// an operator viewing as somebody. An assistant that could answer would be
// answering itself.
import { randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import {
  ROOM_ASSISTANT_SOURCE,
  ROOM_LIMITS,
  ROOM_MAY_ALL,
  ROOM_STREAM_EVENT,
  readRoomOutcome,
  roomTextHasLink,
  type RoomApprovalView,
  type RoomNow,
} from "@cobblr/platform-contract/room-question-rules";
import { requireAuth } from "../auth/middleware.js";
import { requireRole } from "../auth/capability.js";
import { isOwnSignIn } from "../auth/person-only.js";
import { withTenant } from "../middleware/tenant.js";
import { currentActor } from "../lib/request-context.js";
import { openWorkspaceSse, signInOf, signStreamTicket, verifyStreamTicket } from "../lib/event-stream.js";
import { decideApprovalRequest, listApprovalRequests } from "../platform/approvals.js";
import { hiddenFrom } from "../platform/record-access.js";
import { answerRoomQuestion, askRoomQuestion, openOf, openRoomRows, outcomeOf, readRoomQuestion, RoomQuestionRefused, viewOf, withdrawRoomQuestion, type RoomAnswerer, type RoomQuestionRow } from "../platform/room-questions.js";
import { roomMachines, RoomMachinesUnread } from "../platform/room-machines.js";
import { announceRoomChange, onRoomChange } from "../platform/room-stream.js";
import { roomScreenOf } from "../platform/station-devices.js";

export const roomRouter = Router({ mergeParams: true });

const STREAM_AUD = "room-questions";
const ROOM_LEAST = "member" as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Who is at this screen, or null for one that may look and never answer. */
async function answererOf(req: Request): Promise<(RoomAnswerer & { screen: string | null }) | null> {
  const s = req.session!;
  if (s.token_scopes?.length) {
    const screen = await roomScreenOf(req.tenant!.org.id, s.api_token_id, s.token_scopes);
    if (!screen) return null;
    // A person picked their name on it: the answer is theirs. Nobody did: it
    // is the screen's, and never the owner's who once approved it.
    return { userId: screen.crew ? s.id : null, name: screen.crew ? s.display_name || "Someone" : screen.label, may: screen.may, screen: screen.label };
  }
  if (req.impersonation || !isOwnSignIn(s, currentActor()?.assistant)) return null;
  return { userId: s.id, name: s.display_name || "Someone", may: ROOM_MAY_ALL, screen: null };
}

const NOT_AN_ANSWERER = "Only a person in the app, or a paired screen, can answer this. An assistant asks and waits.";
function refuseAnswer(res: Response): void {
  res.status(403).json({ error: { code: "needs_a_person", message: NOT_AN_ANSWERER } });
}

/** The questions whose machine this viewer may open. */
async function visible(orgId: string, userId: string, rows: RoomQuestionRow[]): Promise<RoomQuestionRow[]> {
  const ids = [...new Set(rows.flatMap((r) => (r.subject ? [r.subject.id] : [])))];
  const hidden = ids.length ? await hiddenFrom(orgId, userId, ids) : new Set<string>();
  return rows.filter((r) => !r.subject || !hidden.has(r.subject.id));
}

async function approvalsFor(req: Request): Promise<RoomApprovalView[]> {
  const rows = await listApprovalRequests({ orgId: req.tenant!.org.id, viewerId: req.session!.id, viewerRole: req.tenant!.role, status: "pending" });
  return rows.filter((r) => r.can_decide).map((r) => ({
    id: r.id,
    who: r.requester.name,
    what: `${r.remedies.map((x) => x.label).join(" and ")}, to ${r.subject.charAt(0).toLowerCase()}${r.subject.slice(1)}`,
    note: r.note,
    askedAt: r.created_at,
  }));
}

// ── The stream ─────────────────────────────────────────────────────────────
// Ahead of the tenant routes: an EventSource sends no header, only its ticket.

roomRouter.get("/stream", async (req, res, next) => {
  try {
    const ticket = typeof req.query.ticket === "string" ? req.query.ticket : "";
    const who = ticket ? await verifyStreamTicket(STREAM_AUD, ticket) : null;
    if (!who || typeof who.org !== "string") {
      res.status(401).json({ error: { code: "bad_ticket", message: "A valid stream ticket is required." } });
      return;
    }
    const stream = await openWorkspaceSse(res, { orgId: who.org, signIn: who.signIn }, ROOM_LEAST);
    if (!stream) return;
    // Nothing of a question is in it: the screen reads what it may see.
    const off = onRoomChange(who.org, () => stream.send(ROOM_STREAM_EVENT, {}));
    req.on("close", () => {
      stream.stop();
      off();
    });
  } catch (err) {
    next(err);
  }
});

roomRouter.use(requireAuth, withTenant);

// A GET, so the tablet's own token gets one while nobody has picked their name.
roomRouter.get("/stream-ticket", async (req, res, next) => {
  if (!requireRole(req, res, ROOM_LEAST)) return;
  try {
    res.setHeader("cache-control", "no-store");
    res.json({ ticket: await signStreamTicket(STREAM_AUD, signInOf(req.session!), { org: req.tenant!.org.id }) });
  } catch (err) {
    next(err);
  }
});

// ── What the screens read ──────────────────────────────────────────────────

roomRouter.get("/", async (req, res, next) => {
  if (!requireRole(req, res, ROOM_LEAST)) return;
  try {
    const orgId = req.tenant!.org.id;
    const [who, rows] = await Promise.all([answererOf(req), openRoomRows(orgId)]);
    const may = who?.may ?? { heat: false, start: false, approvals: false };
    const out: RoomNow = {
      questions: (await visible(orgId, req.session!.id, rows)).map(viewOf),
      approvals: who && may.approvals ? await approvalsFor(req) : [],
      may,
      now: new Date().toISOString(),
    };
    res.setHeader("cache-control", "no-store");
    res.json(out);
  } catch (err) {
    next(err);
  }
});

roomRouter.get("/machines", async (req, res, next) => {
  if (!requireRole(req, res, ROOM_LEAST)) return;
  try {
    const r = await roomMachines({ orgId: req.tenant!.org.id, slug: req.tenant!.org.slug, userId: req.session!.id });
    res.setHeader("cache-control", "no-store");
    res.json({ ...r, now: new Date().toISOString() });
  } catch (err) {
    if (err instanceof RoomMachinesUnread) {
      res.status(503).json({ error: { code: "machines_unread", message: "The machines could not be read just now." } });
      return;
    }
    next(err);
  }
});

// ── Asking ─────────────────────────────────────────────────────────────────

const AnswerBody = z.union([
  z.string().min(1).max(200),
  z.object({
    id: optionalField(z.string().min(1).max(ROOM_LIMITS.answerId)),
    label: z.string().min(1).max(200),
    effect: z.enum(["say", "heat", "start"]).default("say"),
    swatch: z.string().max(20).nullable().optional(),
  }).strict(),
]);
const AskBody = z.object({
  subject: z.object({ kind: z.string().min(1).max(120), id: z.string().min(1).max(120) }).strict().nullable().optional(),
  sentence: z.string().min(1).max(1000),
  detail: z.string().max(1000).nullable().optional(),
  answers: z.array(AnswerBody).min(1).max(50),
  urgency: z.enum(["now", "soon", "whenever"]).default("soon"),
  expires_in_minutes: z.number().finite().min(ROOM_LIMITS.minMinutes).max(ROOM_LIMITS.maxMinutes).default(60),
  /** Ask again under the same key to change the words of the one that stands. */
  key: optionalField(z.string().regex(/^[A-Za-z0-9._:-]{1,60}$/)),
}).strict();

const mine = (req: Request, row: RoomQuestionRow | null): row is RoomQuestionRow =>
  !!row && row.source === ROOM_ASSISTANT_SOURCE && row.asked_by === req.session!.id;

// AI-TOOL: ask_the_room
// UI-REACH: only an assistant or a script asks through here; a person sees the question and answers it on the room's screens.
roomRouter.post("/questions", async (req, res, next) => {
  if (!requireRole(req, res, ROOM_LEAST)) return;
  const parsed = AskBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
    return;
  }
  try {
    const b = parsed.data;
    const orgId = req.tenant!.org.id;
    const userId = req.session!.id;
    const answers = b.answers.map((a, i) => (typeof a === "string" ? { id: `a${i + 1}`, label: a, effect: "say" as const, swatch: null } : { id: a.id ?? `a${i + 1}`, label: a.label, effect: a.effect, swatch: a.swatch ?? null }));
    if ([b.sentence, b.detail ?? "", ...answers.map((a) => a.label)].some(roomTextHasLink)) {
      res.status(400).json({ error: { code: "no_links", message: "A question is plain words: it can carry no link. Say it without the address." } });
      return;
    }
    // The machine's name comes from the record, never from the asker: large
    // letters on the wall must not name a machine it is not about.
    let subject: { kind: string; id: string; name: string } | null = null;
    if (b.subject) {
      const found = (await hiddenFrom(orgId, userId, [b.subject.id])).size > 0
        ? null
        : await platform().entities.lookup(orgId, b.subject.kind, b.subject.id, { userId, role: req.tenant!.role });
      if (!found) {
        res.status(404).json({ error: { code: "no_subject", message: "There is no such record to ask about." } });
        return;
      }
      subject = { kind: found.kind, id: found.id, name: found.title };
    }
    const row = await askRoomQuestion({
      orgId,
      key: `${ROOM_ASSISTANT_SOURCE}:${userId}:${b.key ?? randomUUID()}`,
      source: ROOM_ASSISTANT_SOURCE,
      subject,
      sentence: b.sentence,
      detail: b.detail ?? null,
      answers,
      urgency: b.urgency,
      expiresAt: new Date(Date.now() + b.expires_in_minutes * 60_000),
    }, userId);
    res.status(201).json(readRoomOutcome(openOf(row), outcomeOf(row)));
  } catch (err) {
    if (err instanceof RoomQuestionRefused) {
      res.status(err.code === "bad_question" ? 400 : err.code === "too_many_open" ? 429 : 409).json({ error: { code: err.code, message: err.message } });
      return;
    }
    next(err);
  }
});

// AI-TOOL: ask_the_room
roomRouter.get("/questions/:id", async (req, res, next) => {
  if (!requireRole(req, res, ROOM_LEAST)) return;
  try {
    const row = UUID.test(req.params.id ?? "") ? await readRoomQuestion(req.tenant!.org.id, req.params.id!) : null;
    if (!mine(req, row)) {
      res.status(404).json({ error: { code: "not_found", message: "You have no such question." } });
      return;
    }
    res.setHeader("cache-control", "no-store");
    res.json(readRoomOutcome(openOf(row), outcomeOf(row)));
  } catch (err) {
    next(err);
  }
});

// AI-TOOL: ask_the_room
// UI-REACH: an asker takes back its own question; a person at the screen answers it instead.
roomRouter.post("/questions/:id/withdraw", async (req, res, next) => {
  if (!requireRole(req, res, ROOM_LEAST)) return;
  try {
    const orgId = req.tenant!.org.id;
    const row = UUID.test(req.params.id ?? "") ? await readRoomQuestion(orgId, req.params.id!) : null;
    if (!mine(req, row)) {
      res.status(404).json({ error: { code: "not_found", message: "You have no such question." } });
      return;
    }
    if (!outcomeOf(row)) await withdrawRoomQuestion(orgId, row.key);
    // An answer that came first stands, and is what the asker reads.
    const now = (await readRoomQuestion(orgId, row.id)) ?? row;
    res.json(readRoomOutcome(openOf(now), outcomeOf(now)));
  } catch (err) {
    next(err);
  }
});

// ── Answering ──────────────────────────────────────────────────────────────

const GiveBody = z.object({
  revision: z.number().int().min(1),
  answer_id: z.string().min(1).max(ROOM_LIMITS.answerId).nullable().default(null),
  scanned: z.string().trim().min(1).max(ROOM_LIMITS.scanned).nullable().default(null),
}).strict();

// AI-REACH: exempt, a person at the machine answers; an assistant that could answer would be answering itself, so it asks (ask_the_room) and waits.
roomRouter.post("/questions/:id/answer", async (req, res, next) => {
  if (!requireRole(req, res, ROOM_LEAST)) return;
  const parsed = GiveBody.safeParse(req.body);
  if (!parsed.success || !UUID.test(req.params.id ?? "")) {
    res.status(400).json({ error: { code: "invalid_body", message: parsed.success ? "That is not a question." : invalidBodyMessage(parsed.error.issues) } });
    return;
  }
  try {
    const who = await answererOf(req);
    if (!who) return refuseAnswer(res);
    const orgId = req.tenant!.org.id;
    const row = await readRoomQuestion(orgId, req.params.id!);
    if (!row || (await visible(orgId, req.session!.id, [row])).length === 0) {
      res.status(404).json({ error: { code: "not_found", message: "No such question." } });
      return;
    }
    const r = await answerRoomQuestion({ orgId, id: row.id, revision: parsed.data.revision, answerId: parsed.data.answer_id, scanned: parsed.data.scanned, by: who });
    if (!r.ok) {
      res.status(r.status).json({ error: { code: r.code, message: r.message } });
      return;
    }
    res.json({ ok: true, outcome: outcomeOf(r.row) });
  } catch (err) {
    next(err);
  }
});

const DecideBody = z.object({ decision: z.enum(["approve", "deny"]) }).strict();

// AI-REACH: exempt, deciding what another person may do is a person's own step (human-only.ts, platform:approve-request).
roomRouter.post("/approvals/:id/answer", async (req, res, next) => {
  if (!requireRole(req, res, ROOM_LEAST)) return;
  const parsed = DecideBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues) } });
    return;
  }
  try {
    const who = await answererOf(req);
    if (!who) return refuseAnswer(res);
    if (!who.may.approvals) {
      res.status(403).json({ error: { code: "not_here", message: "This screen may not answer approvals. Answer from your phone." } });
      return;
    }
    // Only one this viewer may decide in this workspace; the decision itself
    // asks its own rules again.
    const asked = (await approvalsFor(req)).find((a) => a.id === req.params.id);
    if (!asked) {
      res.status(404).json({ error: { code: "not_found", message: "That request is no longer waiting." } });
      return;
    }
    const r = await decideApprovalRequest({
      requestId: asked.id,
      deciderId: req.session!.id,
      decision: parsed.data.decision,
      note: who.screen ? `Answered at the ${who.screen} screen.` : null,
    });
    announceRoomChange(req.tenant!.org.id, asked.id);
    if (!r.ok) {
      res.status(r.status).json({ error: { code: r.code, message: r.message } });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
