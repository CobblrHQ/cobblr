import { Router, type Request } from "express";
import { platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { sessionUser, tenantContext } from "../db.js";
import { asyncHandler } from "./util.js";

export function invokeCostAction(req: Request, action: string, args: Record<string, unknown>, entity?: { kind: string; id: string }): Promise<unknown> {
  const userId = sessionUser(req)?.id ?? null;
  const ctx: ActionInvokeContext = {
    orgId: tenantContext(req).org.id, userId, scope: entity ? "entity" : "workspace", ...(entity ? { entity } : {}), args,
    event: { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
  };
  return platform().actions.invoke(action, ctx);
}

export const costsRouter = Router({ mergeParams: true });
// AI-ACTION: builds:cost-rates
costsRouter.get("/cost-rates", asyncHandler(async (req, res) => {
  res.json(await invokeCostAction(req, "builds:cost-rates", { work_centre: req.query.work_centre }));
}));
// UI-SCREEN: /estimates/work-centres, DatedRates saves through useRunAction.
// AI-ACTION: builds:set-cost-rate
costsRouter.post("/cost-rates", asyncHandler(async (req, res) => {
  if (!await requireCapability(req, res, "builds:set-cost-rate")) return;
  res.json(await invokeCostAction(req, "builds:set-cost-rate", req.body));
}));
// UI-SCREEN: /estimates/work-centres, DatedRates takes back a saved rate through useRunAction.
// AI-ACTION: builds:undo-cost-rate
// GATE: taking back a rate requires the same capability as setting it.
costsRouter.post("/cost-rates/:id/undo", asyncHandler(async (req, res) => {
  if (!await requireCapability(req, res, "builds:set-cost-rate")) return;
  res.json(await invokeCostAction(req, "builds:undo-cost-rate", { rate: req.params.id }));
}));

// UI-SCREEN: /builds/jobs/:id, JobCost saves through useRunAction.
// AI-ACTION: builds:set-job-outside-cost
costsRouter.post("/jobs/:id/outside-cost", asyncHandler(async (req, res) => {
  if (!await requireCapability(req, res, "builds:set-job-outside-cost")) return;
  res.json(await invokeCostAction(req, "builds:set-job-outside-cost", req.body, { kind: "builds:job", id: req.params.id! }));
}));
