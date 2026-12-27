import { Router } from "express";
import { platform } from "@cobblr/platform-contract";
import { isActionRefusal } from "@cobblr/platform-contract/action-refusal";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { ORDER_INTAKE } from "@cobblr/platform-contract/order-intake";
import { instanceOf, sessionUser, tenantContext, tenantDb } from "../db.js";
import { IntakeConfig, configureIntake, intakeRound, readIntake } from "../intake.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { SetAsideIntakeOrder } from "./set-aside-intake-order-action.js";

export const intakeRouter = Router({ mergeParams: true });
intakeRouter.get("/", asyncHandler(async (req, res) => {
  const connections = (await platform().services.connectionsFor(tenantContext(req).org.id, ORDER_INTAKE)).filter((c) => c.shared);
  res.json({ setting: await readIntake(tenantDb(req), instanceOf(req)), connections: connections.map((c) => ({ id: c.credentialId, label: c.label })) });
}));
// AI-REACH: exempt — a workspace administrator opts in to automatic order intake
intakeRouter.put("/", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const body = IntakeConfig.safeParse(req.body);
  if (!body.success) return badBody(res, body.error);
  const user = sessionUser(req);
  if (!user) { res.status(401).json({ error: { code: "session_required", message: "Sign in to configure intake." } }); return; }
  try {
    const setting = await configureIntake(tenantDb(req), tenantContext(req).org.id, instanceOf(req), user.id, body.data);
    res.json(setting);
  } catch (e) { res.status(400).json({ error: { code: "intake_configuration", message: e instanceof Error ? e.message : "Intake could not be configured." } }); }
}));
// AI-REACH: exempt — the administrator checks a configured source or retries its failed page
intakeRouter.post("/check", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  res.json(await intakeRound(tenantDb(req), tenantContext(req).org.id, instanceOf(req), true));
}));

// AI-ACTION: sales:set-aside-intake-order
intakeRouter.post("/held/set-aside", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "sales:set-aside-intake-order"))) return;
  const parsed = SetAsideIntakeOrder.safeParse({ ...req.body, instance: instanceOf(req) });
  if (!parsed.success) return badBody(res, parsed.error);
  const user = sessionUser(req);
  if (!user) { res.status(401).json({ error: { code: "session_required", message: "Sign in to set an order aside." } }); return; }
  const orgId = tenantContext(req).org.id;
  try {
    const result = await platform().actions.invoke("sales:set-aside-intake-order", { orgId, userId: user.id, scope: "workspace", args: parsed.data,
      event: { name: null, payload: {}, timestamp: new Date().toISOString(), trigger_type: "user-invoked", actor: { user_id: user.id, display_name: null, auth_method: "session" } } });
    const steps = await platform().actions.undoFor("sales:set-aside-intake-order", result, { orgId });
    const undo = steps?.length ? await platform().actions.issueUndos(orgId, user.id, steps) : [];
    res.json({ result, undo });
  } catch (error) {
    if (!isActionRefusal(error)) throw error;
    res.status(409).json({ error: { code: "intake_order_changed", message: error.message } });
  }
}));
