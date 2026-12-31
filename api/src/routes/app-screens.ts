// Wall screens paired to one app (#10295). The logic and the why are in
// platform/app-screens.ts; the code and the claim are the scan station's.
import { Router, type Request, type Response } from "express";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { screenOf, type AppScreenSelf, type RequestScreen } from "@cobblr/platform-contract/app-screen";
import { z } from "zod";
import { requireAuth } from "../auth/middleware.js";
import { requireRole } from "../auth/capability.js";
import { openWorkspaceSse, signStreamTicket, verifyStreamTicket } from "../lib/event-stream.js";
import { withTenant } from "../middleware/tenant.js";
import * as activity from "../platform/activity.js";
import { grantFrom, judgePress, makeConfirmation, screenChoices, spendConfirmation, type PressRefusal } from "../platform/screen-press.js";
import { GONE, giveAnswer, judgeAnswer, onQuestionsChanged, questionsForApp } from "../platform/screen-questions.js";
import { FrameDocTooLarge, putFrameDoc } from "../platform/frame-docs.js";
import { approveAppScreen, claimAppScreen, listAppScreens, lookupAppScreen, onScreenChanged, removeAppScreen, requestAppScreen, screenSeen, setScreenGrant, type ScreenLookup } from "../platform/app-screens.js";
import { makeIpLimiter, overLimit, rateLimited } from "../platform/ip-limiter.js";

/** The tablet's half: no session, so a per-IP limit stands in front of both. */
export const appScreenPublicRouter = Router();
const askLimiter = makeIpLimiter(60_000, 10);
const pollLimiter = makeIpLimiter(60_000, 40);

// AI-REACH: exempt, spoken by a tablet asking to show an app; its owner approves it on their own screen.
// UI-REACH: the screen's "Approve this screen" view (web/src/pages/AppScreenPage.tsx)
// REPLAY: a tablet asking to show an app, with no session to keep an answer under; its owner approves it on their own screen
appScreenPublicRouter.post("/requests", async (req, res, next) => {
  if (overLimit(askLimiter, req)) return void rateLimited(res);
  try {
    const body = (req.body ?? {}) as { slug?: unknown; app?: unknown };
    const r = await requestAppScreen({ slug: String(body.slug ?? ""), app: String(body.app ?? "") });
    if (!r) {
      res.status(400).json({ error: { code: "bad_app_address", message: "That is not an app's address." } });
      return;
    }
    res.status(201).json(r);
  } catch (e) {
    next(e);
  }
});

// The tablet's poll: pending until approved, then its token, once.
appScreenPublicRouter.get("/requests/:id", async (req, res, next) => {
  if (overLimit(pollLimiter, req)) return void rateLimited(res);
  try {
    res.setHeader("cache-control", "no-store");
    res.json(await claimAppScreen(req.params.id ?? "", req.query.key));
  } catch (e) {
    next(e);
  }
});

export const appScreensRouter = Router({ mergeParams: true });

const STREAM_AUD = "app-screen";
/** A stream asks whether its screen still stands before a send older than ten
 *  seconds, so a beat this often ends one removed through another server. */
const BEAT_MS = 12_000;
const SEEN_EVERY_BEATS = 5;

// AI-REACH: exempt: the stream behind the ticket below, for a paired screen only.
appScreensRouter.get("/stream", async (req, res, next) => {
  try {
    const ticket = typeof req.query.ticket === "string" ? req.query.ticket : "";
    const who = ticket ? await verifyStreamTicket(STREAM_AUD, ticket) : null;
    const screenId = who?.signIn.apiTokenId ?? null;
    if (!who || typeof who.org !== "string" || !screenId) {
      res.status(401).json({ error: { code: "bad_ticket", message: "A valid stream ticket is required." } });
      return;
    }
    // role-gate: exact — a screen stands while the owner who approved it owns the workspace.
    const stream = await openWorkspaceSse(res, { orgId: who.org, signIn: who.signIn }, "owner");
    if (!stream) return;
    const off = onScreenChanged(screenId, () => stream.send("changed", {}));
    // Only that something changed: what, the screen asks as itself, and its
    // app may be one that reads no questions.
    const offQuestions = onQuestionsChanged(who.org, () => stream.send("questions", {}));
    let beats = 0;
    // SINGLE-PROCESS-SAFE: a beat on one open response, not a background job.
    const beat = setInterval(() => {
      stream.send("beat", {});
      // DETACHED: "last seen" is a courtesy; a missed one is written on the next beat
      if (++beats % SEEN_EVERY_BEATS === 0) void screenSeen(screenId).catch(() => undefined);
    }, BEAT_MS);
    res.on("close", () => {
      clearInterval(beat);
      off();
      offQuestions();
      stream.stop();
    });
  } catch (err) {
    next(err);
  }
});

appScreensRouter.use(requireAuth, withTenant);

/** The paired screen asking, or null once it has been refused. */
function ownScreen(req: Request, res: Response): RequestScreen | null {
  const screen = screenOf(req);
  if (screen) return screen;
  res.status(403).json({ error: { code: "app_screen_only", message: "Only a paired screen asks this about itself." } });
  return null;
}

export function selfOf(screen: RequestScreen): AppScreenSelf {
  return { id: screen.id, name: screen.name, app_slug: screen.app_slug, grant: screen.grant, held: screen.held };
}

appScreensRouter.get("/me", (req, res) => {
  const screen = ownScreen(req, res);
  if (!screen) return;
  res.json(selfOf(screen));
});

// AI-REACH: exempt: a paired screen's own live channel; an assistant has no wall to hang on.
// UI-REACH: opened by the screen itself (web/src/pages/AppScreenPage.tsx)
// ROLE: the screen's own token alone (it writes nothing: the ticket opens the screen's stream)
appScreensRouter.post("/me/stream-ticket", async (req, res, next) => {
  const screen = ownScreen(req, res);
  if (!screen) return;
  try {
    res.json({ ticket: await signStreamTicket(STREAM_AUD, { userId: screen.approved_by, issuedAt: null, apiTokenId: screen.id }, { org: req.tenant!.org.id }) });
  } catch (e) {
    next(e);
  }
});

// AI-REACH: exempt: a rendering detail of the frame the screen is already showing, as POST /frame-docs is.
// UI-REACH: the App Player's sandbox on a paired screen (web/src/pages/AppPlayerPage.tsx)
// ROLE: the screen's own token alone (a sixty-second render ticket; it writes no record)
appScreensRouter.post("/me/frame-docs", (req, res) => {
  if (!ownScreen(req, res)) return;
  const html = (req.body as { html?: unknown } | null)?.html;
  if (typeof html !== "string" || !html) {
    res.status(400).json({ error: { code: "invalid_body", message: "html is required." } });
    return;
  }
  try {
    res.status(201).json({ url: `/api/v1/frame-docs/${putFrameDoc(html, "app-block")}`, expires_in: 60 });
  } catch (e) {
    if (!(e instanceof FrameDocTooLarge)) throw e;
    res.status(413).json({ error: { code: "too_large", message: "That frame document is too large to render." } });
  }
});

const no = (res: Response, r: PressRefusal): void => void res.status(r.status).json({ error: { code: r.code, message: r.message } });

const AnswerBody = z.object({ answer_id: z.string().min(1).max(200), screen_confirmation: z.string().max(200).nullish() });

appScreensRouter.get("/me/questions", async (req, res, next) => {
  const screen = ownScreen(req, res);
  if (!screen) return;
  try {
    res.json({ items: await questionsForApp(req.tenant!.org.id, screen) });
  } catch (e) {
    next(e);
  }
});

// The same list for an app a person has open: to read, never to answer.
appScreensRouter.get("/questions", async (req, res, next) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  try {
    res.json({ items: await questionsForApp(req.tenant!.org.id, null) });
  } catch (e) {
    next(e);
  }
});

// AI-REACH: exempt: the answer of whoever stands at the machine; an assistant is not in the room.
// UI-REACH: an app on a paired screen, through the Player (web/src/lib/screen-press.ts)
// ROLE: the screen's own token alone, for the answers its owner allowed (judgeAnswer)
appScreensRouter.post("/me/questions/:id/answer", async (req, res, next) => {
  const screen = ownScreen(req, res);
  if (!screen) return;
  try {
    const body = AnswerBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "Say which answer." } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const given = { orgId, screen, questionId: req.params.id ?? "", answerId: body.data.answer_id };
    const judged = await judgeAnswer({ ...given, byAssistant: !!req.session!.ai_door });
    if ("refusal" in judged) return no(res, judged.refusal);
    const unconfirmed = judged.press ? await spendConfirmation(screen, judged.press, body.data.screen_confirmation) : null;
    if (unconfirmed) return no(res, unconfirmed);
    const r = await giveAnswer(given);
    if ("refusal" in r) return no(res, r.refusal);
    await activity
      .log({ orgId, action: "app_screen_answered", ref: { module: null, entityType: "app_screen", entityId: screen.id }, diff: { name: `“${judged.question.sentence}” with ${judged.answer.label}`, question_id: judged.question.id, answer_id: judged.answer.id, app: screen.app_slug } })
      .catch((err: unknown) => console.error("[app-screens] an answer was not written down:", err));
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/** What the Player is about to ask about: an action, or an answer that heats
 *  or starts. */
const QuestionBody = z.object({ question_id: z.string().uuid(), answer_id: z.string().min(1).max(200) });
const PressBody = z.object({
  actionId: z.string().min(1).max(200),
  entityKind: z.string().max(200).nullish(),
  entityId: z.string().max(200).nullish(),
  args: z.record(z.unknown()).nullish(),
});

// AI-REACH: exempt: the App Player asks before a press on a machine; an assistant can never give that yes.
// UI-REACH: the dialog a paired screen draws outside the app (web/src/components/ScreenPressDialog.tsx)
// ROLE: the screen's own token alone, for what its owner ticked (judgePress); it runs nothing
appScreensRouter.post("/me/confirmations", async (req, res, next) => {
  const screen = ownScreen(req, res);
  if (!screen) return;
  try {
    const asked = QuestionBody.safeParse(req.body);
    if (asked.success) {
      const judged = await judgeAnswer({ orgId: req.tenant!.org.id, screen, byAssistant: !!req.session!.ai_door, questionId: asked.data.question_id, answerId: asked.data.answer_id });
      if ("refusal" in judged) return no(res, judged.refusal);
      // Late: nothing is asked. The answer itself then hears who was first.
      if (!judged.open && judged.press) return no(res, { status: 410, code: "question_over", message: GONE });
      res.status(201).json({ confirm: judged.press ? await makeConfirmation(screen, judged.press) : null });
      return;
    }
    const body = PressBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "Say what is being pressed." } });
      return;
    }
    const { actionId, entityKind, entityId, args } = body.data;
    const judged = await judgePress({ orgId: req.tenant!.org.id, screen, byAssistant: !!req.session!.ai_door, actionId, target: { entity: entityKind && entityId ? { kind: entityKind, id: entityId } : null, args: args ?? {} } });
    if ("refusal" in judged) return no(res, judged.refusal);
    // A stop is never made to wait for a question.
    res.status(201).json({ confirm: judged.asks ? await makeConfirmation(screen, judged) : null });
  } catch (e) {
    next(e);
  }
});

function refuseLookup(res: Response, r: Exclude<ScreenLookup, { ok: true }>): void {
  if (r.reason === "too_many") return void rateLimited(res);
  const said = {
    unknown: [404, "screen_code_unusable", "That code is wrong, expired or already used. The screen shows a new one when it reloads."],
    other_workspace: [409, "screen_other_workspace", "That screen is asking for an app in another workspace. Open this workspace's address on it instead."],
    no_app: [404, "app_not_found", "The app that screen asks for is not in this workspace."],
  }[r.reason] as [number, string, string];
  res.status(said[0]).json({ error: { code: said[1], message: said[2] } });
}

// AI-REACH: exempt, a person reads the code off the screen in front of them; the assistant cannot see it.
appScreensRouter.post("/lookup", async (req, res, next) => {
  // role-gate: exact — what hangs on the wall with no sign-in is the owner's to allow.
  if (!requireRole(req, res, "owner")) return;
  try {
    if (!(await requireAPerson(req, res))) return;
    const r = await lookupAppScreen({ orgId: req.tenant!.org.id, orgSlug: req.tenant!.org.slug, userId: req.session!.id, code: (req.body as { code?: unknown } | null)?.code });
    if (!r.ok) return refuseLookup(res, r);
    res.json({ app_slug: r.app.slug, app_name: r.app.name, reads: r.app.reads });
  } catch (e) {
    next(e);
  }
});

// AI-REACH: exempt, approving a screen is done by its owner reading the code; an assistant can never grant what a screen may do.
appScreensRouter.post("/approve", async (req, res, next) => {
  // role-gate: exact — what hangs on the wall with no sign-in is the owner's to allow.
  if (!requireRole(req, res, "owner")) return;
  try {
    if (!(await requireAPerson(req, res))) return;
    const body = (req.body ?? {}) as { code?: unknown; name?: unknown };
    const r = await approveAppScreen({ orgId: req.tenant!.org.id, orgSlug: req.tenant!.org.slug, userId: req.session!.id, code: body.code, name: body.name });
    if (!r.ok) return refuseLookup(res, r);
    await activity.log({ orgId: req.tenant!.org.id, action: "app_screen_approved", ref: { module: null, entityType: "app_screen", entityId: r.request_id }, diff: { name: r.name, app: r.app_slug } });
    res.json({ ok: true, app_slug: r.app_slug, name: r.name });
  } catch (e) {
    next(e);
  }
});

appScreensRouter.get("/", async (req, res, next) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  try {
    res.json({ items: await listAppScreens(req.tenant!.org.id) });
  } catch (e) {
    next(e);
  }
});

const Permissions = z.object({
  signature: z.string().min(1).max(128),
  answer: z.boolean(),
  actions: z.array(z.object({ action_id: z.string().min(1).max(200), machines: z.array(z.object({ id: z.string().min(1).max(400) })).min(1).max(200) })).max(50),
});

// What there is to tick: each action that reaches a machine, and the machines.
appScreensRouter.get("/choices", async (req, res, next) => {
  // role-gate: exact: what a wall may do to a machine is the owner's to allow.
  if (!requireRole(req, res, "owner")) return;
  try {
    res.json({ items: await screenChoices(req.tenant!.org.id) });
  } catch (e) {
    next(e);
  }
});

// AI-REACH: exempt, an assistant can never grant what a screen may do to a machine; the owner ticks it, signed in.
appScreensRouter.put("/:id/permissions", async (req, res, next) => {
  // role-gate: exact: what a wall may do to a machine is the owner's to allow.
  if (!requireRole(req, res, "owner")) return;
  try {
    if (!(await requireAPerson(req, res))) return;
    const body = Permissions.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "Say which actions, for which machines." } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const asked = { answer: body.data.answer, actions: body.data.actions.map((a) => ({ action_id: a.action_id, machines: a.machines.map((m) => ({ id: m.id, name: m.id })) })) };
    const r = await setScreenGrant({ orgId, id: req.params.id ?? "", seen: body.data.signature, decide: (was) => grantFrom(orgId, asked, was) });
    if (!r.ok) return no(res, r.refusal);
    await activity.log({ orgId, action: "app_screen_permissions_set", ref: { module: null, entityType: "app_screen", entityId: req.params.id! }, diff: { name: r.name, allowed: r.grant } });
    res.json({ grant: r.grant });
  } catch (e) {
    next(e);
  }
});

// AI-REACH: exempt, stopping a screen is a security step a person takes, as stopping a station is.
appScreensRouter.delete("/:id", async (req, res, next) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  try {
    if (!(await requireAPerson(req, res))) return;
    const removed = await removeAppScreen(req.tenant!.org.id, req.params.id ?? "");
    if (!removed) {
      res.status(404).json({ error: { code: "not_found", message: "No such screen." } });
      return;
    }
    await activity.log({ orgId: req.tenant!.org.id, action: "app_screen_removed", ref: { module: null, entityType: "app_screen", entityId: req.params.id! }, diff: { name: removed.name } });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});
