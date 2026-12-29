// /modules/core-ai/plans: the plan an assistant's script asked for.
//
// POST /plans              → write a script's changes down as a plan
// POST /plans/:id/apply    → make them, once, for the assistant that asked
//
// Both outside doors (the hosted endpoint and the server a person runs) come
// here; the built-in chat makes its plan inside its own turn (chat.ts). A
// bridged chat's script comes here too, and its plan is a card on the turn its
// person is watching, which only the person answers.
//
// Every request made for a plan is an assistant's script's, whoever's token
// carries it, and says it is for a plan. So it reaches what that connection
// reaches by itself, and never what waits for a person (plan-door.ts).

import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { platform } from "@cobblr/platform-contract";
import { undoWrite } from "./chat-ledger.js";
import { undoPlanLines } from "./undo-plan.js";
import { Router, type Request } from "express";
import { z } from "zod";
import { codeDoorHeaders } from "@cobblr/code-mode";
import { fetchKinds, type KindRec } from "@cobblr/workspace-tools";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { planHeaders } from "@cobblr/platform-contract/plan-door";
import { isScriptPlan, outcomeText, PLAN_CHARS_MAX, PLAN_LINES_MAX, PLAN_KEPT_HOURS, scriptPlanText, type LineOutcome, type PlannedCall } from "@cobblr/platform-contract/script-plan";
import { sessionUserId, tenantContext, tenantDb } from "../db.js";
import { chatWorkspaceApi, ctxOf, planOfCalls, scriptPlanDeps, writeModeOf, type Ctx } from "./chat.js";
import { applyScriptPlan } from "./script-plan.js";
import { failPlan, answerOffer, claimPlan, keepPlan, planRefusedSentence, readOffers, listPlans } from "./offers.js";
import { emitTurnEvent, openTurnFor } from "./turns.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const plansRouter = Router({ mergeParams: true });

const LinesBody = z.object({
  lines: z
    .array(
      z.object({
        line: z.number().int().min(1).max(PLAN_LINES_MAX),
        tool: z.string().min(1).max(80),
        args: z.record(z.unknown()),
        heading: z.string().max(200).nullable(),
        // None when absent, never null: PlannedCall says "no batch" by leaving it out.
        batch: optionalField(z.number().int().min(1).max(PLAN_LINES_MAX)).transform((b) => b ?? undefined),
      }),
    )
    .min(1)
    .max(PLAN_LINES_MAX)
    .refine((l) => l.every((x, i) => x.line === i + 1), "The lines have to be numbered in order, from 1."),
});

const doorOf = (req: Request): string | null => (req as { session?: { ai_door?: string | null } }).session?.ai_door ?? null;

const assistantCtx = (req: Request, relayed: boolean): Ctx => ({
  ...ctxOf(req),
  marks: { ...(doorOf(req) ? { ...(relayed ? {} : { "x-cobblr-client": "mcp" }), ...codeDoorHeaders() } : {}) },
});

const planCtx = (req: Request, relayed: boolean): Ctx => {
  const c = assistantCtx(req, relayed);
  return { ...c, marks: { ...c.marks, ...planHeaders() } };
};

// AI-TOOL: run, code mode, sends its script's changes here
// UI-REACH: sent by an assistant's connection; a person agrees to it on a card or through that assistant
plansRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const body = LinesBody.safeParse(req.body);
    if (!body.success) return badBody(res, body.error);
    if (JSON.stringify(body.data.lines).length > PLAN_CHARS_MAX) {
      res.status(413).json({ error: { code: "too_large", message: "That is more than one plan can hold. Make the changes in smaller plans." } });
      return;
    }
    const db = tenantDb(req);
    const me = sessionUserId(req) ?? "";
    const relayed = doorOf(req) === "relay";
    if (relayed && (await writeModeOf(req)) === "off") {
      res.status(403).json({ error: { code: "writes_off", message: 'Changes are turned off for this chat. The person can allow them in the chat\'s settings ("Changes" to Ask or Auto).' } });
      return;
    }
    const turn = relayed ? await openTurnFor(db, me) : null;
    if (relayed && !turn) {
      res.status(409).json({ error: { code: "no_open_turn", message: "Nobody is waiting on this chat any more, so there is nowhere to show the plan." } });
      return;
    }
    const c = planCtx(req, relayed);
    const orgId = tenantContext(req).org.id;
    const kinds = await fetchKinds(chatWorkspaceApi(c)).catch(() => [] as KindRec[]);
    const deps = await scriptPlanDeps(c, orgId, kinds, turn?.prompt ?? "");
    const plan = await planOfCalls(body.data.lines as PlannedCall[], relayed ? "chat" : "outside", deps, kinds);
    // Nothing in it can be done: it is told why, and nothing is kept.
    const id = plan.steps.some((s) => s.check.state !== "refused") ? await keepPlan(db, me, turn?.id ?? null, plan, orgId) : null;
    if (turn && id) await emitTurnEvent(db, turn.id, "tool-result", { name: "cobblr_run", ok: true, summary: `Offered: ${plan.title}` }).catch(() => {});
    res.json({ plan_id: id, plan, text: scriptPlanText(plan, id) });
  }),
);

const ApplyBody = z.object({ leave_out: z.array(z.number().int().min(1)).max(PLAN_LINES_MAX).default([]) });

// AI-TOOL: apply_plan
// UI-REACH: an outside assistant applies its own plan; a person answers the chat's plan on its card (POST /chat/execute)
plansRouter.post(
  "/:id/apply",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const body = ApplyBody.safeParse(req.body ?? {});
    if (!body.success) return badBody(res, body.error);
    const db = tenantDb(req);
    const me = sessionUserId(req) ?? "";
    const id = String(req.params.id ?? "");
    // Another person's plan, another workspace's and none at all are one answer.
    const [kept] = await readOffers(db, me, [id]);
    if (!kept || !isScriptPlan(kept.proposal)) {
      res.status(404).json({ error: { code: "no_such_plan", message: "There is no plan with that id here. Run the script again to make one." } });
      return;
    }
    const plan = kept.proposal;
    if ((plan.door !== "outside" && doorOf(req)) || doorOf(req) === "relay") {
      res.status(403).json({ error: { code: "needs_a_person", message: "The person agrees to that plan on its card in the chat. It cannot be applied for them." } });
      return;
    }
    if (plan.door === "chat" && !(await requireAPerson(req, res))) return;
    const claimed = await claimPlan(db, me, id);
    if (!claimed) {
      const [was] = await readOffers(db, me, [id]);
      const before = (was?.outcome as { text?: unknown } | null)?.text;
      // Asked again after a lost answer: what it did the first time, not a
      // second go.
      const message = `${was?.status === "open" && was.made_at && new Date(was.made_at).getTime() + PLAN_KEPT_HOURS * 3_600_000 > Date.now() && Date.parse(plan.expires_at) > Date.now() ? "Another plan is running in this workspace. Try again when it stops." : planRefusedSentence(was?.status ?? "cancelled")} Nothing was done now.${typeof before === "string" ? `\nWhat it did then:\n${before}` : ""}`;
      res.status(409).json({ error: { code: "plan_used", message } });
      return;
    }
    try {
      const c = planCtx(req, false);
      const deps = await scriptPlanDeps(c, tenantContext(req).org.id, []);
      const lines = await applyScriptPlan(plan, new Set(body.data.leave_out), deps.apply({ auto: true, userId: me, db, offerId: id }));
      const ok = lines.some((l) => l.state === "done" || l.state === "waiting");
      const text = outcomeText(lines, true);
      await answerOffer(db, me, id, ok ? "confirmed" : "failed", { ok, message: text.split("\n")[0], text, lines }).catch(() => undefined);
      res.json({ ok, text, lines });
    } catch (err) {
      await failPlan(db, me, id).catch(() => undefined);
      throw err;
    }
  }),
);

// AI-TOOL: list_script_plans
plansRouter.get("/", asyncHandler(async (req, res) => {
  res.json({ items: await listPlans(tenantDb(req), sessionUserId(req) ?? "") });
}));

// AI-TOOL: get_script_plan
plansRouter.get("/:id", asyncHandler(async (req, res) => {
  const [offer] = await readOffers(tenantDb(req), sessionUserId(req) ?? "", [String(req.params.id)]);
  if (!offer || !isScriptPlan(offer.proposal)) { res.status(404).json({ error: { message: "There is no plan here." } }); return; }
  res.json(offer);
}));

// AI-TOOL: undo_script_plan
plansRouter.post("/:id/undo", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  const db = tenantDb(req);
  const me = sessionUserId(req) ?? "";
  const [offer] = await readOffers(db, me, [String(req.params.id)]);
  if (!offer || !isScriptPlan(offer.proposal)) { res.status(404).json({ error: { message: "There is no plan here." } }); return; }
  if (offer.proposal.door === "chat" && !(await requireAPerson(req, res))) return;
  if (offer.status === "open" || offer.status === "confirming") { res.status(409).json({ error: { message: "This plan has not stopped yet." } }); return; }
  const outcome = offer.outcome as { lines?: LineOutcome[] } | null;
  const orgId = tenantContext(req).org.id;
  const result = await undoPlanLines(outcome?.lines ?? [], {
    async isUndone(id) {
      const tx = await platform().tenants.getDb(orgId) as typeof db;
      const row = await tx.selectFrom("core_ai_chat_writes").select(["undone_at"]).where("id", "=", id).where("user_id", "=", me).executeTakeFirst();
      return !!row?.undone_at;
    },
    async undo(id) {
      const tx = await platform().tenants.getDb(orgId) as typeof db;
      const claimed = await tx.updateTable("core_ai_chat_writes").set({ plan_undo_state: "started" })
        .where("id", "=", id).where("user_id", "=", me).where("plan_undo_state", "is", null).returning("id").executeTakeFirst();
      if (!claimed) return { ok: false, message: "This Undo is already running, or its result is not known. Review the record before deciding." };
      const result = await undoWrite(chatWorkspaceApi(assistantCtx(req, !!doorOf(req))), tx, me, id, orgId);
      await tx.updateTable("core_ai_chat_writes").set({ plan_undo_state: result.ok ? "done" : null }).where("id", "=", id).execute();
      return result;
    },
  });
  res.json(result);
}));
