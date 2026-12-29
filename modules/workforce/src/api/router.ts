// workforce router. Mounted at /api/v1/orgs/:slug/modules/workforce/.
import { Router, type Request, type Response } from "express";
import { sql } from "kysely";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { csvDownloadHeaders } from "@cobblr/platform-contract/csv";
import { byName } from "@cobblr/platform-contract/name-order";
import { readListPage, pagedAnswer, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { isCurrent } from "../skills.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { today, uuid, type Actor, type Db, type Outcome } from "./shared.js";
import {
  WorkerCreate, WorkerUpdate, createWorker, updateWorker, deleteWorker, publicWorker, setPin,
  identify, addSkill, removeSkill, checkSkill, skillsOf, syncWorkerNames,
} from "./workers.js";
import { clockIn, clockOut, correctClock, whoIsIn } from "./clock.js";
import { saveCrew, saveShift, savePayCode, removeCrew, removeShift, removePayCode, updateSettings, setupOf } from "./setup.js";
import { hoursReport, openEntriesHeader, payrollCsv } from "./report.js";

export const router = Router({ mergeParams: true });

const actorOf = (req: Request): Actor => ({ userId: sessionUser(req)?.id ?? null, admin: roleSatisfies(tenantContext(req).role, ["owner", "admin"]) });

function send(res: Response, out: Outcome<unknown>, status = 200): void {
  if (out.ok) return void res.status(status).json({ ok: true, data: out.data, summary: out.summary });
  res.status(out.status ?? 422).json({ error: { code: "refused", message: out.error } });
}

/** A path id that is not an id names nothing. */
function pathId(req: Request, res: Response): string | null {
  const parsed = uuid.safeParse(req.params.id);
  if (parsed.success) return parsed.data;
  res.status(404).json({ error: { code: "not_found", message: "Not found." } });
  return null;
}

/** One button, one operation: the capability of its action, then the caller's own body. */
async function gated(req: Request, res: Response, actionId: string): Promise<{ db: Db; actor: Actor; orgId: string } | null> {
  if (!(await requireCapability(req, res, actionId))) return null;
  return { db: tenantDb(req), actor: actorOf(req), orgId: tenantContext(req).org.id };
}
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

// ── workers ────────────────────────────────────────────────────────────────
router.get("/workers", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "member")) return;
  const page = readListPage(req.query);
  const actor = actorOf(req);
  await syncWorkerNames(tenantDb(req), tenantContext(req).org.id);
  let q = tenantDb(req).selectFrom("workforce_workers").selectAll().select(sql<string>`count(*) over()`.as(TOTAL_COLUMN));
  const words = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (words) q = q.where((eb) => textSearchWhere(eb, words, { unreadable: unreadableFieldsOf(req), text: ["name", "employee_no", "notes"] })!);
  const rows = await q.orderBy(byName("name")).orderBy("id").limit(page.limit).offset(page.offset).execute();
  const answer = pagedAnswer(rows, page);
  res.json({ ...answer, items: answer.items.map((r) => publicWorker(r, actor)) });
}));

router.get("/workers/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "member")) return;
  const id = pathId(req, res);
  if (!id) return;
  const db = tenantDb(req);
  const row = await db.selectFrom("workforce_workers").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row) return void res.status(404).json({ error: { code: "not_found", message: "Worker not found." } });
  const now = await today(tenantContext(req).org.id);
  const skills = (await skillsOf(db, id)).map((s) => ({ ...s, current: isCurrent(s, now) }));
  res.json({ ...publicWorker(row, actorOf(req)), skills });
}));

// AI-REACH: crud
router.post("/workers", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const parsed = WorkerCreate.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const out = await createWorker(tenantDb(req), tenantContext(req).org.id, parsed.data, actorOf(req));
  if (!out.ok) return send(res, out);
  res.status(201).json(out.data);
}));

// AI-REACH: crud
router.patch("/workers/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const id = pathId(req, res);
  if (!id) return;
  const parsed = WorkerUpdate.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  // An older form's save over a newer one is refused (#7925). Judged on the public
  // fields: workers have no history writer, so the PIN hash is never read into it.
  const actor = actorOf(req);
  const current = await tenantDb(req).selectFrom("workforce_workers").selectAll().where("id", "=", id).executeTakeFirst();
  if (current && (await platform().http.refuseStaleEdit(req, res, id, publicWorker(current, actor)))) return;
  const out = await updateWorker(tenantDb(req), tenantContext(req).org.id, id, parsed.data, actor);
  if (!out.ok) return send(res, out);
  res.json(out.data);
}));

// AI-REACH: crud
router.delete("/workers/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const id = pathId(req, res);
  if (!id) return;
  const out = await deleteWorker(tenantDb(req), tenantContext(req).org.id, id, actorOf(req));
  if (!out.ok) return send(res, out);
  if (out.data.deleted) return void res.status(204).end();
  res.json({ ...out.data, message: out.summary });
}));

/** The people the workspace already has, and which of them clock in: what turning workforce on offers. */
router.get("/people", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "member")) return;
  const orgId = tenantContext(req).org.id;
  const [people, workers] = await Promise.all([platform().accounts.listPeople(orgId), tenantDb(req).selectFrom("workforce_workers").select(["id", "person_id"]).where("person_id", "is not", null).execute()]);
  const by = new Map(workers.map((w) => [w.person_id!, w.id]));
  const items = people.map((p) => ({ person_id: p.id, name: p.name, member: p.member, worker_id: by.get(p.id) ?? null }));
  const open = items.filter((i) => !i.worker_id).length;
  res.json({ items, asks: open ? `${open === 1 ? "One person works" : `${open} people work`} here. Which of them clock in?` : null });
}));

// AI-ACTION: workforce:set-pin
router.post("/workers/:id/pin", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:set-pin"); if (!gate) return; const { db, actor, orgId } = gate; send(res, await setPin(db, orgId, { ...body(req), worker_id: req.params.id }, actor)); }));
// AI-ACTION: workforce:add-skill
router.post("/workers/:id/skills", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:add-skill"); if (!gate) return; const { db } = gate; send(res, await addSkill(db, { ...body(req), worker_id: req.params.id })); }));
// AI-ACTION: workforce:remove-skill
router.delete("/skills/:id", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:remove-skill"); if (!gate) return; const { db } = gate; send(res, await removeSkill(db, { skill_id: req.params.id })); }));

// ── the floor ──────────────────────────────────────────────────────────────
router.get("/today", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "member")) return;
  res.json(await whoIsIn(tenantDb(req), tenantContext(req).org.id, { person_id: typeof req.query.person_id === "string" && uuid.safeParse(req.query.person_id).success ? req.query.person_id : null }));
}));
// AI-ACTION: workforce:identify
router.post("/identify", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:identify"); if (!gate) return; const { db, orgId } = gate; send(res, await identify(db, orgId, body(req), sessionUser(req)?.id ?? null)); }));
// AI-ACTION: workforce:check-skill
// UI-REACH: builds asks it when an operation is started
router.post("/check-skill", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:check-skill"); if (!gate) return; const { db, orgId } = gate; send(res, await checkSkill(db, orgId, body(req))); }));
// AI-ACTION: workforce:clock-in
router.post("/clock-in", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:clock-in"); if (!gate) return; const { db, actor, orgId } = gate; send(res, await clockIn(db, orgId, body(req), actor)); }));
// AI-ACTION: workforce:clock-out
router.post("/clock-out", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:clock-out"); if (!gate) return; const { db, orgId } = gate; send(res, await clockOut(db, orgId, body(req), actorOf(req))); }));
// AI-ACTION: workforce:correct-clock
router.patch("/clock-entries/:id", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:correct-clock"); if (!gate) return; const { db, actor, orgId } = gate; send(res, await correctClock(db, orgId, { ...body(req), entry_id: req.params.id }, actor)); }));

// ── hours ──────────────────────────────────────────────────────────────────
router.get("/hours", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:hours"); if (!gate) return; const { db, orgId } = gate; send(res, await hoursReport(db, orgId, req.query)); }));

router.get("/payroll.csv", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin")) return;
  const out = await hoursReport(tenantDb(req), tenantContext(req).org.id, req.query);
  if (!out.ok) return send(res, out);
  const headers = csvDownloadHeaders(`payroll-${out.data.from}-to-${out.data.to}.csv`);
  res.set({
    ...headers,
    "X-Open-Entries": openEntriesHeader(out.data.open_entries),
    "X-Open-Entries-Count": String(out.data.open_entries.length),
    "Access-Control-Expose-Headers": `${headers["Access-Control-Expose-Headers"]}, X-Open-Entries, X-Open-Entries-Count`,
  });
  res.send(payrollCsv(out.data));
}));

// ── setup ──────────────────────────────────────────────────────────────────
router.get("/setup", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:setup"); if (!gate) return; send(res, { ok: true, data: await setupOf(gate.db) }); }));

const withId = (req: Request) => ({ ...body(req), id: req.params.id });
const withoutId = (req: Request) => ({ ...body(req), id: undefined });

// AI-ACTION: workforce:save-crew
// UI-SCREEN: /workforce/setup (Add crew)
router.post("/crews", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:save-crew"); if (!gate) return; const { db } = gate; send(res, await saveCrew(db, withoutId(req))); }));
// AI-ACTION: workforce:save-crew
router.patch("/crews/:id", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:save-crew"); if (!gate) return; const { db } = gate; send(res, await saveCrew(db, withId(req))); }));
// AI-ACTION: workforce:remove-crew
// UI-SCREEN: /workforce/setup (Remove crew)
router.delete("/crews/:id", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:remove-crew"); if (!gate) return; const { db } = gate; send(res, await removeCrew(db, { id: req.params.id })); }));
// AI-ACTION: workforce:save-shift
// UI-SCREEN: /workforce/setup (Add shift)
router.post("/shifts", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:save-shift"); if (!gate) return; const { db } = gate; send(res, await saveShift(db, withoutId(req))); }));
// AI-ACTION: workforce:save-shift
router.patch("/shifts/:id", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:save-shift"); if (!gate) return; const { db } = gate; send(res, await saveShift(db, withId(req))); }));
// AI-ACTION: workforce:remove-shift
// UI-SCREEN: /workforce/setup (Remove shift)
router.delete("/shifts/:id", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:remove-shift"); if (!gate) return; const { db } = gate; send(res, await removeShift(db, { id: req.params.id })); }));
// AI-ACTION: workforce:save-pay-code
// UI-SCREEN: /workforce/setup (Add pay code)
router.post("/pay-codes", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:save-pay-code"); if (!gate) return; const { db } = gate; send(res, await savePayCode(db, withoutId(req))); }));
// AI-ACTION: workforce:save-pay-code
router.patch("/pay-codes/:id", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:save-pay-code"); if (!gate) return; const { db } = gate; send(res, await savePayCode(db, withId(req))); }));
// AI-ACTION: workforce:remove-pay-code
// UI-SCREEN: /workforce/setup (Retire pay code)
router.delete("/pay-codes/:id", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:remove-pay-code"); if (!gate) return; const { db } = gate; send(res, await removePayCode(db, { id: req.params.id })); }));
// AI-ACTION: workforce:update-settings
router.patch("/settings", asyncHandler(async (req, res) => { const gate = await gated(req, res, "workforce:update-settings"); if (!gate) return; const { db } = gate; send(res, await updateSettings(db, body(req))); }));
