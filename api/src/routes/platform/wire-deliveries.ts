import { Router } from "express";
import { requireAuth } from "../../auth/middleware.js";
import { withTenant } from "../../middleware/tenant.js";
import { requireRole } from "../../auth/capability.js";
import { listWireReceipts } from "../../platform/wire-receipts.js";

export const wireDeliveriesRouter = Router({ mergeParams: true });

// AI-ACTION: platform:list-wire-deliveries
wireDeliveriesRouter.get("/:slug/wire-deliveries", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    res.json({ items: await listWireReceipts(req.tenant!.org.id) });
  } catch (error) { next(error); }
});
