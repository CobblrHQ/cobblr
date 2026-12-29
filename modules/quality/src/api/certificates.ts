// Certificates and their templates. Issuing and voiding are actions
// (quality:issue-certificate, quality:void-certificate); this reads them, draws
// the PDF and keeps the templates.
import { Router } from "express";
import { sql } from "kysely";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { byName } from "@cobblr/platform-contract/name-order";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { certificatePdf } from "../certificate-pdf.js";
import { certificateDraft, TemplateCreate, TemplateUpdate } from "../certificates.js";
import { sessionUser, tenantContext, tenantDb, type Certificate } from "../db.js";
import { certificateNumber } from "../rules.js";
import { CERTIFICATE_SEARCH, TEMPLATE_SEARCH } from "../search-columns.js";
import { saveOwnFields } from "./fields-route.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const certificatesRouter = Router({ mergeParams: true });
export const templatesRouter = Router({ mergeParams: true });
const missing = (what: string) => ({ error: { code: "not_found", message: `That ${what} is not here any more.` } });
const say = (c: Certificate) => ({ ...c, name: certificateNumber(c.number) });

certificatesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const page = readListPage(req.query);
    let q = tenantDb(req).selectFrom("quality_certificates").selectAll();
    if (typeof req.query.order_id === "string" && req.query.order_id) q = q.where("order_id", "=", req.query.order_id);
    const term = typeof req.query.q === "string" ? req.query.q : "";
    if (term.trim()) q = q.where((eb) => textSearchWhere(eb, term, { ...CERTIFICATE_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("number", "desc").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    res.json({ ...answer, items: await platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:certificate", (answer.items as Certificate[]).map(say)) });
  }),
);

/** What a certificate for this order would say now, before anybody signs it. */
certificatesRouter.get(
  "/draft/:orderId",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    res.json(await certificateDraft(tenantDb(req), tenantContext(req).org.id, String(req.params.orderId)));
  }),
);

certificatesRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const row = await tenantDb(req).selectFrom("quality_certificates").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("certificate"));
    res.json((await platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:certificate", [say(row)]))[0]);
  }),
);

certificatesRouter.get(
  "/:id/pdf",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const row = await tenantDb(req).selectFrom("quality_certificates").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("certificate"));
    const about = [{ kind: "quality:certificate", id: row.id }, { kind: "sales:order", id: row.order_id }];
    const pdf = await platform().recordAccess.pdfLeaves(tenantContext(req).org.id, about, await certificatePdf(row, tenantContext(req).org.id), { how: "Download", detail: certificateNumber(row.number) });
    res.type("application/pdf").attachment(`${certificateNumber(row.number)}.pdf`).send(Buffer.from(pdf));
  }),
);

// AI-REACH: crud
certificatesRouter.patch("/:id", saveOwnFields("certificate"));

templatesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const page = readListPage(req.query);
    let q = tenantDb(req).selectFrom("quality_certificate_templates").selectAll();
    const term = typeof req.query.q === "string" ? req.query.q : "";
    if (term.trim()) q = q.where((eb) => textSearchWhere(eb, term, { ...TEMPLATE_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy(byName("name")).orderBy("id").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    res.json({ ...answer, items: await platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:certificate-template", answer.items) });
  }),
);

templatesRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const row = await tenantDb(req).selectFrom("quality_certificate_templates").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("template"));
    res.json((await platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:certificate-template", [row]))[0]);
  }),
);

// AI-REACH: crud
templatesRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "admin")) return;
    const parsed = TemplateCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const orgId = tenantContext(req).org.id;
    const { metadata, ...rest } = parsed.data;
    const row = await platform().activity.transaction(orgId, tenantDb(req), async (trx, log) => {
      const row = await trx.insertInto("quality_certificate_templates").values({ ...rest, customer: rest.customer || null, spec: rest.spec || null, signer_title: rest.signer_title || null, metadata: JSON.stringify(metadata ?? {}) as never }).returningAll().executeTakeFirstOrThrow();
      await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "certificate-template_created", ref: { module: "quality", entityType: "certificate-template", entityId: row.id }, diff: { name: row.name } });
      return row;
    });
    res.status(201).json(row);
  }),
);

// AI-REACH: crud
templatesRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "admin")) return;
    const parsed = TemplateUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const orgId = tenantContext(req).org.id;
    const { metadata, ...rest } = parsed.data;
    const patch = { ...rest, ...(rest.customer !== undefined ? { customer: rest.customer || null } : {}), ...(metadata ? { metadata: platform().db.mergeJsonb("metadata", metadata) as never } : {}), updated_at: new Date() };
    const row = await platform().activity.transaction(orgId, tenantDb(req), async (trx, log) => {
      const before = await trx.selectFrom("quality_certificate_templates").selectAll().where("id", "=", req.params.id!).forUpdate().executeTakeFirst();
      if (!before) return null;
      const row = await trx.updateTable("quality_certificate_templates").set(patch).where("id", "=", before.id).returningAll().executeTakeFirstOrThrow();
      await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "certificate-template_updated", ref: { module: "quality", entityType: "certificate-template", entityId: row.id }, diff: parsed.data as Record<string, unknown>, before });
      return row;
    });
    if (!row) return void res.status(404).json(missing("template"));
    res.json(row);
  }),
);

// AI-REACH: crud
templatesRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "admin")) return;
    const orgId = tenantContext(req).org.id;
    // Certificates already issued keep every word they were issued with.
    const row = await platform().activity.transaction(orgId, tenantDb(req), async (trx, log) => {
      const row = await trx.deleteFrom("quality_certificate_templates").where("id", "=", req.params.id!).returning(["id", "name"]).executeTakeFirst();
      if (row) await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "certificate-template_deleted", ref: { module: "quality", entityType: "certificate-template", entityId: row.id }, diff: { name: row.name } });
      return row;
    });
    if (!row) return void res.status(404).json(missing("template"));
    res.status(204).end();
  }),
);
