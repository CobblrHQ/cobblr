import { mayCheckNumbers } from "../platform/number-check-access.js";
import { Router } from "express";
import type { Kysely } from "kysely";
import { requireAuth } from "../auth/middleware.js";
import { withTenant } from "../middleware/tenant.js";
import { meta } from "../db/meta.js";
import { registeredNumberChecks } from "@cobblr/platform-contract/number-checks";
import { automationNumberCheck, runNumberChecks } from "../platform/number-checks.js";

export const numberChecksRouter = Router({ mergeParams: true });
numberChecksRouter.use(requireAuth, withTenant, (req, res, next) => {
  if (!mayCheckNumbers(req.tenant!.role, req.session!)) {
    res.status(403).json({ error: { code: "forbidden", message: "Only workspace owners and admins can check the numbers." } });
    return;
  }
  next();
});
const running = new Set<string>();
// AI-REACH: cobblr_check_numbers (read-only, including its HTTP request).
numberChecksRouter.get("/run", async (req, res, next) => {
  const orgId = req.tenant!.org.id;
  if (running.has(orgId)) { res.status(409).json({ error: { code: "running", message: "A check is already running. Try again shortly." } }); return; }
  running.add(orgId);
  res.setHeader("Cache-Control", "no-store");
  try {
    const modules = await meta.selectFrom("org_modules").select("module_name").where("org_id", "=", orgId).execute();
    res.json(await runNumberChecks(req.tenant!.db as unknown as Kysely<unknown>, orgId, new Set(modules.map(m => m.module_name)), [...registeredNumberChecks(), automationNumberCheck], 5000, meta as unknown as Kysely<unknown>));
  } catch (error) { next(error); }
  finally { running.delete(orgId); }
});
