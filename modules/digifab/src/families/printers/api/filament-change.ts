// /api/v1/orgs/:slug/modules/digifab/filament-change: a printer's guided
// filament change (../filament-change-run.ts).
//
//   GET  /filament-change/:machineId          where it stands, and the question that waits
//   POST /filament-change/:machineId/start    { mode, part_id? } change, unload or load
//   POST /filament-change/:id/answer          { answer_id } | { scanned } | { part_id }   a person's, only
import { Router } from "express";
import { z } from "zod";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { optionalField, optionalUuid } from "@cobblr/platform-contract/optional-fields";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { asyncHandler, badBody, requireRole } from "../../../api/util.js";
import { sessionUser, tenantContext, tenantDb } from "../../../db.js";
import { answerChange, ChangeBusy, startChange, viewOfMachine } from "../filament-change-run.js";

export const filamentChangeRouter = Router({ mergeParams: true });

filamentChangeRouter.get(
  "/:machineId",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    res.json(await viewOfMachine(tenantContext(req).org.id, tenantDb(req), String(req.params.machineId)));
  }),
);

const StartBody = z.object({ mode: z.enum(["change", "unload", "load"]).default("change"), part_id: z.string().uuid().nullish() });

// AI-ACTION: digifab:change-material
filamentChangeRouter.post(
  "/:machineId/start",
  asyncHandler(async (req, res) => {
    if (!(await requireAPerson(req, res))) return;
    if (!(await requireCapability(req, res, "digifab:change-material"))) return;
    const p = StartBody.safeParse(req.body ?? {});
    if (!p.success) return void badBody(res, p.error);
    const orgId = tenantContext(req).org.id;
    const machineId = String(req.params.machineId);
    const started = await startChange(orgId, { machineId, mode: p.data.mode, partId: p.data.part_id ?? null }, sessionUser(req)?.id ?? null);
    if (!started.ok) { res.status(409).json({ error: { code: "not_started", message: started.error } }); return; }
    res.json(await viewOfMachine(orgId, tenantDb(req), machineId));
  }),
);

const AnswerBody = z.object({ answer_id: optionalField(z.string().min(1).max(200)), scanned: optionalField(z.string().min(1).max(2000)), part_id: optionalUuid() })
  .refine((b) => [b.answer_id, b.scanned, b.part_id].filter(Boolean).length === 1, { message: "Say one of answer_id, scanned or part_id." });

// AI-REACH: exempt (what a person sees and does at a hot printer: an assistant cannot see it, so it never answers; it reads the question with digifab:read-material-change)
filamentChangeRouter.post(
  "/:id/answer",
  asyncHandler(async (req, res) => {
    if (!(await requireAPerson(req, res))) return;
    if (!(await requireCapability(req, res, "digifab:change-material"))) return;
    const id = String(req.params.id);
    const p = AnswerBody.safeParse(req.body ?? {});
    if (!p.success || !z.string().uuid().safeParse(id).success) return void (p.success ? res.status(404).json({ error: { code: "no_change", message: "That change is not here." } }) : badBody(res, p.error));
    const orgId = tenantContext(req).org.id;
    try {
      const row = await answerChange(orgId, id, { answerId: p.data.answer_id, scanned: p.data.scanned, partId: p.data.part_id, userId: sessionUser(req)?.id ?? null });
      if (!row) { res.status(404).json({ error: { code: "no_change", message: "That change is not here." } }); return; }
      res.json(await viewOfMachine(orgId, tenantDb(req), row.machine_id));
    } catch (e) {
      if (!(e instanceof ChangeBusy)) throw e;
      res.status(409).json({ error: { code: "busy", message: e.message } });
    }
  }),
);
