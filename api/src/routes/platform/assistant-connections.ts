import { Router } from "express";
import { requireAuth } from "../../auth/middleware.js";
import { requireRole } from "../../auth/capability.js";
import { withTenant } from "../../middleware/tenant.js";
import { answerSetStartSwitch, connectionsWithSwitch } from "../../platform/assistant-start.js";

export const assistantConnectionsRouter = Router({ mergeParams: true });

// The person's own connections that reach this workspace, each with its switch.
assistantConnectionsRouter.get(
  "/:slug/assistant-connections",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      // ROLE: owner only (the switch is the owner's)
      if (!requireRole(req, res, "owner")) return;
      res.json({ items: await connectionsWithSwitch(req.tenant!.org.id, req.session!.id) });
    } catch (err) {
      next(err);
    }
  },
);

// AI-REACH: exempt: the owner's own switch, never an assistant's. An assistant that could turn it on would unlock itself, so this answers only a person's own signed-in session (requireAPerson) and no tool sets it (assistant-start.ts).
assistantConnectionsRouter.put(
  "/:slug/assistant-connections/:kind/:id/may-start-prints",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      // ROLE: owner only (the switch is the owner's), in their own session, for their own connection
      await answerSetStartSwitch(req, res);
    } catch (err) {
      next(err);
    }
  },
);
