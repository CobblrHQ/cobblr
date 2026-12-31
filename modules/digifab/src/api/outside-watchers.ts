import { Router } from "express";
import { z } from "zod";
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { answerIsNotKept } from "@cobblr/platform-contract/write-answers";
import { tenantDb, tenantContext, type DigifabDB } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { acceptOutsideEvents, createOutsideWatcher, listOutsidePrinters, listOutsideWatchers, matchOutsidePrinter, OutsideWatcherRefusal, removeOutsideWatcher, replaceOutsideKey } from "../families/printers/detectors/outside-watcher-store.js";
import { WATCHER_BODY_BYTES } from "../families/printers/detectors/outside-watcher.js";

export const outsideWatchersRouter = Router({ mergeParams: true });
export const OUTSIDE_WATCHER_SETUP = "Send an ok for each printer at least every 5 minutes while it prints. No pictures are accepted. Camera checks never confirm a bed clear.";

outsideWatchersRouter.get("/", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const db = tenantDb(req);
  const items = [];
  for (const watcher of await listOutsideWatchers(db)) items.push({ ...watcher, printers: (await listOutsidePrinters(db, watcher.id)).map(p => ({ ...p, matched: !!p.machine_id, status: p.machine_id ? "Matched" : "Not matched yet" })) });
  res.json({ items, setup: OUTSIDE_WATCHER_SETUP });
}));

// AI-REACH: exempt — a person alone mints this single-purpose secret; no assistant tool receives it.
// Undo: remove the connection; an issued secret cannot be recovered.
outsideWatchersRouter.post("/", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const parsed = z.object({ label: z.string().trim().min(1).max(160) }).strict().safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const made = await createOutsideWatcher(tenantDb(req), parsed.data.label);
  answerIsNotKept(res);
  res.status(201).json({ ...made, events_url: `/api/v1/hooks/outside-watcher?workspace=${encodeURIComponent(tenantContext(req).org.id)}&watcher=${made.id}`, setup: OUTSIDE_WATCHER_SETUP });
}));

// AI-REACH: exempt — replacing a secret is person-only. Undo is impossible: the old key dies immediately.
outsideWatchersRouter.post("/:id/replace-key", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const key = await replaceOutsideKey(tenantDb(req), req.params.id!);
  answerIsNotKept(res);
  res.status(key ? 200 : 404).json(key ?? { error: "Outside watcher not found" });
}));

// AI-REACH: exempt — deleting this credential is person-only. Undo: add a new connection and match it again.
outsideWatchersRouter.delete("/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  await removeOutsideWatcher(tenantDb(req), req.params.id!);
  res.status(204).end();
}));

// AI-REACH: exempt — a person matches the camera's physical printer; a mistaken automatic match could pause another printer.
// Undo: PUT the previous machine_id, or null to unmatch.
outsideWatchersRouter.put("/:id/printers/:printer", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const parsed = z.object({ machine_id: z.string().min(1).nullable() }).strict().safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  try {
    await matchOutsidePrinter(tenantDb(req), req.params.id!, req.params.printer!, parsed.data.machine_id);
    res.json({ ok: true });
  } catch { res.status(400).json({ error: "Choose an unmatched machine linked in this workspace and a known watcher printer" }); }
}));

export function registerOutsideWatcherReceiver(): void {
  platform().http.registerWebhook({ id: "outside-watcher", async handle(req) {
    const headers = { "Cache-Control": "no-store" };
    if (req.method !== "POST") return { status: 405, headers };
    if (Buffer.byteLength(req.rawBody ?? JSON.stringify(req.body) ?? "", "utf8") > WATCHER_BODY_BYTES) return { status: 413, headers, body: { error: "Watcher body exceeds 32768 bytes" } };
    const workspace = z.string().uuid().safeParse(req.query.workspace);
    const watcher = z.string().uuid().safeParse(req.query.watcher);
    const auth = req.headers.authorization;
    if (!workspace.success || !watcher.success || typeof auth !== "string" || !/^Bearer cbw_[A-Za-z0-9_-]{48}$/.test(auth)) return { status: 401, headers, body: { error: "Watcher key refused" } };
    try {
      const body = await platform().tenants.withDb(workspace.data, db => acceptOutsideEvents(db as Kysely<DigifabDB>, watcher.data, auth.slice(7), req.body, new Date(), workspace.data));
      return { status: 200, headers, body };
    } catch (error) {
      if (error instanceof OutsideWatcherRefusal) return { status: error.status, headers, body: { error: error.message } };
      if (error instanceof z.ZodError) return { status: 400, headers, body: { error: error.issues.map(i => i.message).join("; ") } };
      return { status: 400, headers, body: { error: "Watcher event refused. Check the connection, event format and picture time." } };
    }
  } });
}
