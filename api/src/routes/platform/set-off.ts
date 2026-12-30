import { Router } from "express";
import { requireAuth } from "../../auth/middleware.js";
import { withTenant } from "../../middleware/tenant.js";
import { wiresToSayFirst } from "../../platform/wires-set-off.js";

export const setOffRouter = Router({ mergeParams: true });

// What a change to a record of this kind would set off that a person should
// see first: automations that reach outside the workspace or cannot be undone.
// No ?kind= is a new thing whose list is not decided yet; ?fields= are the
// names an update changes, ?ids= the records it changes.
// AI-REACH: reads
setOffRouter.get("/:slug/bindings/set-off", requireAuth, withTenant, async (req, res, next) => {
  try {
    // ROLE: any member (they are told what their own change would start)
    const change = req.query.change;
    if (change !== "create" && change !== "update" && change !== "delete") {
      res.status(400).json({ error: { code: "bad_change", message: "change is create, update or delete" } });
      return;
    }
    const kind = typeof req.query.kind === "string" && req.query.kind ? req.query.kind : null;
    const names = typeof req.query.fields === "string" ? req.query.fields.split(",").filter(Boolean) : [];
    const ids = typeof req.query.ids === "string" ? req.query.ids.split(",").filter(Boolean) : [];
    res.json({ items: await wiresToSayFirst(req.tenant!.org.id, kind, change, names, ids) });
  } catch (err) {
    next(err);
  }
});
