// /reports — the reports a shop runs weekly, as rows, and as a CSV file.

import { fieldCurrency } from "@cobblr/platform-contract/money";
import { platform } from "@cobblr/platform-contract";
import { csvDownloadHeaders } from "@cobblr/platform-contract/csv";
import { arrivedEverywhere } from "@cobblr/platform-contract/day";
import { Router } from "express";
import { instanceOf, sessionUser, tenantContext, tenantDb } from "../db.js";
import { buildReport, isOnTimeBy, isReportKind, loadReportOrders, reportCsv, REPORT_KINDS, type Report } from "../reports.js";
import { asyncHandler } from "./util.js";

export const reportsRouter = Router({ mergeParams: true });

/** What each part costs, as this person may read it: a person without the cost capability reads nothing, and the report says so. */
export async function costsReadableBy(orgId: string, viewer: { userId?: string; role?: string }) {
  return async (ids: string[]): Promise<Map<string, { amount: number; currency: string }>> => {
    const out = new Map<string, { amount: number; currency: string }>();
    if (!ids.length) return out;
    const home = await platform().money.currency(orgId);
    const found = await platform().entities.lookupMany(orgId, ids.map((id) => ({ kind: "inventory:part", id })), viewer).catch(() => []);
    for (const e of found) {
      const c = Number((e.fields as Record<string, unknown> | undefined)?.cost);
      if (Number.isFinite(c) && (e.fields as Record<string, unknown>).cost !== null && (e.fields as Record<string, unknown>).cost !== "") out.set(e.id, { amount: c, currency: fieldCurrency((e.fields as Record<string, unknown>).metadata, "cost", home) });
    }
    return out;
  };
}

export async function runReportFor(req: Parameters<typeof tenantDb>[0], kind: Parameters<typeof buildReport>[0], by: Parameters<typeof buildReport>[3] = "month"): Promise<Report> {
  const ctx = tenantContext(req);
  const today = arrivedEverywhere(new Date());
  const orders = await loadReportOrders(tenantDb(req), await platform().money.currency(ctx.org.id), instanceOf(req), await costsReadableBy(ctx.org.id, { userId: sessionUser(req)?.id, role: ctx.role }), { kind, today }, ctx.org.id);
  return buildReport(kind, orders, today, by);
}

// AI-REACH: a read; the assistant reaches it with sales:run-report
reportsRouter.get("/", asyncHandler(async (_req, res) => {
  res.json({ items: REPORT_KINDS.map((kind) => ({ kind })) });
}));

// AI-REACH: a file of what the report page shows, for the person to download
reportsRouter.get("/:kind.csv", asyncHandler(async (req, res) => {
  const kind = req.params.kind;
  if (!isReportKind(kind)) { res.status(404).json({ error: { code: "not_found", message: "There is no such report." } }); return; }
  const report = await runReportFor(req, kind, isOnTimeBy(req.query.by) ? req.query.by : "month");
  const headers = csvDownloadHeaders(`${kind}-${arrivedEverywhere(new Date())}.csv`);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.send(reportCsv(report));
}));

// AI-REACH: a read; the assistant reaches it with sales:run-report
reportsRouter.get("/:kind", asyncHandler(async (req, res) => {
  const kind = req.params.kind;
  if (!isReportKind(kind)) { res.status(404).json({ error: { code: "not_found", message: "There is no such report." } }); return; }
  res.json(await runReportFor(req, kind, isOnTimeBy(req.query.by) ? req.query.by : "month"));
}));
