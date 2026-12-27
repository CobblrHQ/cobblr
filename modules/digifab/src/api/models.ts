// /api/v1/orgs/:slug/modules/digifab/models: what a Models record's files ask
// for against the stash, and what its prints on a Bambu add up to.
import { Router } from "express";
import { z } from "zod";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { tenantContext, tenantDb, sessionUser } from "../db.js";
import { asyncHandler } from "./util.js";
import { modelNeeds } from "../library/model-reader.js";
import { keepModel, printsOfModel } from "../library/keep-model.js";
import { addMissingFilament, tenantShoppingStore } from "../library/model-shopping.js";
import { modelName } from "./model-shopping-action.js";
import { printableFilesOf } from "../library/model-files.js";

export const modelsRouter = Router({ mergeParams: true });

modelsRouter.get(
  "/:recordId/needs",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    const user = sessionUser(req);
    const needs = await modelNeeds(ctx.org.id, req.params.recordId!, { userId: user?.id, role: (req as { tenant?: { role?: string } }).tenant?.role ?? "member" });
    res.json({ ...needs, files: await printableFilesOf(ctx.org.id, req.params.recordId!) });
  }),
);

modelsRouter.get(
  "/:recordId/prints",
  asyncHandler(async (req, res) => {
    res.json(await printsOfModel(tenantDb(req), req.params.recordId!));
  }),
);

const KeepBody = z.object({ connection_id: z.string().min(1).max(100), task_id: z.string().min(1).max(100) });

// AI-REACH: action digifab:keep-model
modelsRouter.post(
  "/keep",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:keep-model"))) return;
    const user = sessionUser(req);
    if (!user) { res.status(401).json({ error: { code: "unauthorized", message: "Sign in to keep a model." } }); return; }
    const parsed = KeepBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: { code: "invalid_body", message: "connection_id and task_id are required." } }); return; }
    const r = await keepModel(tenantDb(req), { orgId: tenantContext(req).org.id, userId: user.id, connectionId: parsed.data.connection_id, taskId: parsed.data.task_id });
    res.status(r.ok ? 200 : r.code === "no_task" ? 404 : 409).json(r.ok ? r : { error: { code: r.code, message: r.error } });
  }),
);

// AI-REACH: action digifab:model-shopping
modelsRouter.post(
  "/:recordId/shopping",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:model-shopping"))) return;
    const user = sessionUser(req);
    if (!user) { res.status(401).json({ error: { code: "unauthorized", message: "Sign in to use the shopping list." } }); return; }
    const ctx = tenantContext(req);
    const recordId = req.params.recordId!;
    const r = await addMissingFilament(tenantShoppingStore(tenantDb(req)), { orgId: ctx.org.id, userId: user.id, recordId, modelName: await modelName(ctx.org.id, recordId), viewer: { userId: user.id, role: (req as { tenant?: { role?: string } }).tenant?.role ?? "member" } });
    res.status(r.ok ? 200 : 409).json(r.ok ? r : { error: { code: "no_needs", message: r.error } });
  }),
);
