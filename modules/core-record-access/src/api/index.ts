// Mounted at /api/v1/orgs/:slug/modules/core-record-access/.
import { byName } from "@cobblr/platform-contract/name-order";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { sql } from "kysely";
import { tenant } from "../db.js";
import { AccessRefusal, accessOf, deleteLabel, label, mayManage, openUp, restrict, saveLabel, unlabel } from "../service.js";
import { stampPdf } from "../stamp.js";
import { registerLabelRecordAction } from "./label-record-action.js";
import { registerRestrictRecordAction } from "./restrict-record-action.js";

registerRestrictRecordAction();
registerLabelRecordAction();
platform().recordAccess.registerPdfStamper(stampPdf);

const router = Router({ mergeParams: true });
const run = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch((err) => {
    if (err instanceof AccessRefusal) return void res.status(err.status).json({ error: { code: err.code, message: err.message } });
    next(err);
  });
};
function body<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, req: Request, res: Response): T | null {
  const parsed = schema.safeParse(req.body ?? {});
  if (parsed.success) return parsed.data;
  res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(parsed.error.issues), details: parsed.error.issues } });
  return null;
}
const refOf = (req: Request) => ({ kind: req.params.kind!, id: req.params.id! });

router.get("/audience", run(async (req, res) => {
  res.json({ items: await platform().recordAccess.audienceChoices(tenant(req).orgId) });
}));

router.get("/labels", run(async (req, res) => {
  const { db, role } = tenant(req);
  // list-cap-ok: a workspace's own label set, a handful, read whole for the picker
  const items = await db.selectFrom("core_record_access_labels").selectAll().orderBy("position").orderBy(byName("name")).orderBy("id").execute();
  res.json({ items, can_manage: mayManage(role) });
}));

const Label = z.object({
  name: z.string().trim().min(1).max(60),
  banner: z.string().trim().min(1).max(120),
  handling: z.string().trim().max(2000).nullish(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  audience: z.array(z.string().max(200)).max(200).nullish(),
  allow_public: z.boolean().optional(),
  allow_ai: z.boolean().optional(),
});
// AI-REACH: exempt: what a label allows is the workspace's own security policy, set by a person; an assistant puts labels on records.
router.post("/labels", run(async (req, res) => {
  if (!(await requireAPerson(req, res))) return;
  const b = body(Label, req, res);
  if (!b) return;
  res.status(201).json(await saveLabel(tenant(req), null, b));
}));
// AI-REACH: exempt: as above, a person's own step.
router.put("/labels/:id", run(async (req, res) => {
  if (!(await requireAPerson(req, res))) return;
  const b = body(Label, req, res);
  if (!b) return;
  res.json(await saveLabel(tenant(req), req.params.id!, b));
}));
// AI-REACH: exempt: as above, a person's own step.
router.delete("/labels/:id", run(async (req, res) => {
  if (!(await requireAPerson(req, res))) return;
  await deleteLabel(tenant(req), req.params.id!);
  res.status(204).end();
}));

router.get("/exports", run(async (req, res) => {
  const { db, role } = tenant(req);
  if (!mayManage(role)) throw new AccessRefusal(403, "forbidden", "Only an owner, an admin or an editor of this workspace can read the export log.");
  const page = readListPage(req.query);
  const rows = await db
    .selectFrom("core_record_access_exports")
    .selectAll()
    .select(sql<string>`count(*) over()`.as(TOTAL_COLUMN))
    .orderBy("at", "desc")
    .orderBy("id")
    .limit(page.limit)
    .offset(page.offset)
    .execute();
  res.json(pagedAnswer(rows, page));
}));

router.get("/records/:kind/:id", run(async (req, res) => {
  res.json(await accessOf(tenant(req), refOf(req)));
}));

const Rule = z.object({ audience: z.array(z.string().max(200)).max(200), note: z.string().max(500).nullish() });
// AI-REACH: action core-record-access:restrict-record
router.put("/records/:kind/:id/rule", run(async (req, res) => {
  // ADMIN-ONLY: it takes a record away from everyone not named, so the service asks for an owner, admin or editor too (requireManager).
  if (!(await requireCapability(req, res, "core-record-access:restrict-record"))) return;
  const b = body(Rule, req, res);
  if (!b) return;
  res.json(await restrict(tenant(req), refOf(req), b.audience, b.note));
}));
// AI-REACH: exempt: an assistant may hold a record back, never open one up.
router.delete("/records/:kind/:id/rule", run(async (req, res) => {
  if (!(await requireAPerson(req, res))) return;
  await openUp(tenant(req), refOf(req));
  res.status(204).end();
}));

const Mark = z.object({ label: z.string().min(1).max(200), even_if_hidden: z.boolean().optional() });
// AI-REACH: action core-record-access:label-record
router.post("/records/:kind/:id/labels", run(async (req, res) => {
  if (!(await requireCapability(req, res, "core-record-access:label-record"))) return;
  const b = body(Mark, req, res);
  if (!b) return;
  res.status(201).json(await label(tenant(req), refOf(req), b.label, { evenIfHidden: b.even_if_hidden }));
}));

const Printed = z.object({ detail: z.string().max(200).optional() });
// A page printed from the browser is only known to the browser.
// AI-REACH: exempt: it says a person pressed print.
router.post("/records/:kind/:id/printed", run(async (req, res) => {
  const b = body(Printed, req, res);
  if (!b) return;
  const { orgId } = tenant(req);
  const { kind, id } = await accessOf(tenant(req), refOf(req));
  await platform().recordAccess.logExport(orgId, [{ kind, id }], { how: "Print", detail: b.detail });
  res.status(204).end();
}));

// AI-REACH: exempt: an assistant may put a label on, never take one off.
router.delete("/records/:kind/:id/labels/:labelId", run(async (req, res) => {
  if (!(await requireAPerson(req, res))) return;
  await unlabel(tenant(req), refOf(req), req.params.labelId!);
  res.status(204).end();
}));

export default router;
