// /api/v1/orgs/:slug/modules/digifab/purge-on-change: a printer's "Purge only when the filament changes" switch.
import { Router } from "express";
import { z } from "zod";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { tenantDb } from "../../../db.js";
import { asyncHandler, badBody, requireRole } from "../../../api/util.js";
import { printerPurgesOnChange, setPrinterPurgesOnChange } from "../bambu/purge-setting.js";

export const purgeOnChangeRouter = Router({ mergeParams: true });

purgeOnChangeRouter.get(
  "/printers/:connectionId/:deviceId",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    res.json({ on: await printerPurgesOnChange(tenantDb(req), req.params.connectionId!, req.params.deviceId!) });
  }),
);

// AI-ACTION: digifab:set-purge-on-change
purgeOnChangeRouter.put(
  "/printers/:connectionId/:deviceId",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:set-purge-on-change"))) return;
    const p = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    const db = tenantDb(req);
    await setPrinterPurgesOnChange(db, req.params.connectionId!, req.params.deviceId!, p.data.enabled);
    res.json({ on: await printerPurgesOnChange(db, req.params.connectionId!, req.params.deviceId!) });
  }),
);
