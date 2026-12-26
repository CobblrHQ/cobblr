// A view as a report: the .xlsx file, who it is for, and having it sent.

import { Router, type Request, type Response } from "express";
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { toXlsx, XLSX_MIME } from "@cobblr/platform-contract/spreadsheet";
import { sessionUser, tenantContext, tenantDb, type CoreViewsDB } from "../db.js";
import { curatesViews, visibleTo } from "../visibility.js";
import { reportSheet } from "../report-file.js";
import { audienceOf, readAudience, readSchedule, readSend, setAudience, setSend } from "../report-settings.js";
import { sendReportTo } from "../send-report.js";
import { asyncHandler } from "./util.js";

export const reportRouter = Router({ mergeParams: true });

/** The view this request may open, or a 404 written. */
async function openView(req: Request, res: Response) {
  const reader = { userId: sessionUser(req)?.id ?? null, role: tenantContext(req).role };
  const view = /^[0-9a-f-]{36}$/i.test(req.params.id ?? "")
    ? await tenantDb(req).selectFrom("core_views_views").selectAll().where("id", "=", req.params.id!).where(visibleTo(reader)).executeTakeFirst()
    : undefined;
  if (!view) {
    res.status(404).json({ error: { code: "not_found", message: "view not found" } });
    return null;
  }
  return view;
}

const refuse = (res: Response, message: string, status = 400) => {
  res.status(status).json({ error: { code: status === 403 ? "forbidden" : "invalid_body", message } });
};

const db = (req: Request) => tenantDb(req) as Kysely<CoreViewsDB>;

// AI-REACH: exempt (a file download for a person; the assistant reads the same rows through /data)
reportRouter.get(
  "/:id/export.xlsx",
  asyncHandler(async (req, res) => {
    const view = await openView(req, res);
    if (!view) return;
    const today = await platform().accounts.dayFor(sessionUser(req)?.id ?? null, { said: typeof req.query.today === "string" ? req.query.today : undefined });
    const sheet = await reportSheet(tenantContext(req).org.id, view, { userId: sessionUser(req)?.id, role: tenantContext(req).role }, today);
    if (!sheet) return refuse(res, "That view's records are not in this workspace any more.", 404);
    const named = view.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "report";
    res.set({
      "Content-Type": XLSX_MIME,
      "Content-Disposition": `attachment; filename="${named}-${today}.xlsx"`,
      "X-Export-Complete": sheet.complete ? "true" : "false",
      "Access-Control-Expose-Headers": "Content-Disposition, X-Export-Complete",
      "Cache-Control": "no-store",
    });
    res.send(toXlsx(sheet.header, sheet.rows, view.name));
  }),
);

// AI-ACTION: core-views:share-view
reportRouter.put(
  "/:id/share",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-views:share-view"))) return;
    const view = await openView(req, res);
    if (!view) return;
    if (!curatesViews(tenantContext(req).role)) return refuse(res, "Only an owner or admin chooses who a view is for.", 403);
    const audience = readAudience((req.body as { with?: unknown } | undefined)?.with);
    if (typeof audience === "object" && !Array.isArray(audience)) return refuse(res, audience.error);
    const row = await setAudience(db(req), tenantContext(req).org.id, req.params.id!, sessionUser(req)!.id, audience);
    res.json({ with: audienceOf(row) });
  }),
);

// AI-REACH: a read of the person's own schedule; setting it is core-views:schedule-view
reportRouter.get(
  "/:id/send",
  asyncHandler(async (req, res) => {
    const view = await openView(req, res);
    if (!view) return;
    res.json({ send: await readSend(db(req), req.params.id!, sessionUser(req)!.id) });
  }),
);

// AI-ACTION: core-views:schedule-view
reportRouter.put(
  "/:id/send",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-views:schedule-view"))) return;
    const view = await openView(req, res);
    if (!view) return;
    const schedule = readSchedule((req.body ?? {}) as Record<string, unknown>);
    if (schedule && "error" in schedule) return refuse(res, schedule.error);
    res.json({ send: await setSend(db(req), req.params.id!, sessionUser(req)!.id, schedule) });
  }),
);

// AI-ACTION: core-views:send-view
reportRouter.post(
  "/:id/send-now",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-views:send-view"))) return;
    const view = await openView(req, res);
    if (!view) return;
    const out = await sendReportTo(tenantContext(req).org.id, req.params.id!, sessionUser(req)!.id);
    if (!out.ok) return refuse(res, out.error);
    res.json({ sent: true, rows: out.rows });
  }),
);
