// /api/v1/orgs/:slug/modules/digifab/planned: the print tasks planned on the floor (planned-prints.ts).
// The page reads the one ranked list, drags it into the owner's order and presses Queue it; the same two
// writes are the assistant's digifab:order-planned-prints and digifab:queue-planned-print.
import { Router } from "express";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { tenantDb, tenantContext, sessionUser } from "../db.js";
import { asyncHandler, badBody } from "./util.js";
import { orderPlannedPrints, plannedPrints, queuePlannedPrint } from "../planned-prints.js";

export const plannedRouter = Router({ mergeParams: true });

const viewerOf = (req: Parameters<typeof tenantContext>[0]) => ({ userId: sessionUser(req)?.id, role: tenantContext(req).role });

plannedRouter.get(
  "/",
  // Up to five reads at once, asked beside every floor refresh: one share of the workspace's pool, as the floor has.
  asyncHandler((req, res) => platform().db.share(tenantContext(req).org.id, async () => {
    res.json({ planned: (await plannedPrints(tenantDb(req), tenantContext(req).org.id, viewerOf(req))).items });
  })),
);

const Order = z.object({ task_ids: z.array(z.string().min(1).max(200)).min(1).max(500) });

// AI-ACTION: digifab:order-planned-prints
plannedRouter.put(
  "/order",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:order-planned-prints"))) return;
    const parsed = Order.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const r = await orderPlannedPrints(tenantDb(req), tenantContext(req).org.id, viewerOf(req), parsed.data.task_ids);
    if (!r.ok) return void res.status(409).json({ error: { code: "not_planned", message: r.error } });
    res.json({ order: r.order });
  }),
);

const Queue = z.object({ task_id: z.string().min(1).max(200), printer: z.string().max(200).nullable().optional() });

// AI-ACTION: digifab:queue-planned-print
plannedRouter.post(
  "/queue",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:queue-planned-print"))) return;
    const parsed = Queue.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const r = await queuePlannedPrint(tenantDb(req), tenantContext(req).org.id, viewerOf(req), { task: parsed.data.task_id, printer: parsed.data.printer ?? null });
    if (!r.ok) return void res.status(409).json({ error: { code: "cannot_queue", message: r.error } });
    res.status(201).json({ job_id: r.job_id, task: r.task, file: r.file, printer: r.printer });
  }),
);
