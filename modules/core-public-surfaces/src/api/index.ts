import { registerReviewFieldsAction, publicationChoiceDefinitions, publicationChoices } from "./review-fields-action.js";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { PublishedFields } from "@cobblr/platform-contract/public-field-publication";
import { registerPublicationAction, publishFields } from "./publish-fields-action.js";
import { tenantDb, tenantContext } from "../db.js";
import { asyncHandler, badBody } from "./util.js";
import { z } from "zod";
// Default-exported Router. Mounted at
//   /api/v1/orgs/:slug/modules/core-public-surfaces/
// with requireAuth + withTenant. The PUBLIC read path
// /api/v1/public/:token is platform-mounted (see
// api/src/routes/public.ts) since it can't be slug-scoped.

import { Router } from "express";
import { surfacesRouter } from "./surfaces.js";
import { pagesRouter } from "./pages.js";

const router = Router({ mergeParams: true });
registerPublicationAction();
registerReviewFieldsAction();
const PublishBody = z.object({ kind: z.string().min(1), fields: z.array(z.string().min(1)).min(1) });
// UI-REACH: Sharing, a public page's fields, Publish
// AI-REACH: action core-public-surfaces:publish-fields
router.post("/:target/:id/publish-fields", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "core-public-surfaces:publish-fields"))) return;
  if (req.params.target !== "pages" && req.params.target !== "surfaces" && req.params.target !== "portal" && req.params.target !== "calendar") {
    res.status(404).json({ error: { code: "not_found", message: "No such public page." } });
    return;
  }
  const parsed = PublishBody.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  await publishFields(tenantDb(req), tenantContext(req).org.id, req.params.target, String(req.params.id), parsed.data.kind, parsed.data.fields);
  res.json({ ok: true });
}));

// UI-REACH: Sharing, a shared surface's settings, Fields
// AI-REACH: action core-public-surfaces:review-fields
router.get("/surfaces/:id/fields", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "core-public-surfaces:review-fields"))) return;
  const row = await tenantDb(req).selectFrom("core_public_surfaces_surfaces").select("published_fields").where("id", "=", String(req.params.id)).executeTakeFirst();
  if (!row) { res.status(404).json({ error: { code: "not_found", message: "No such public page." } }); return; }
  res.json({ fields: publicationChoices(row.published_fields, await publicationChoiceDefinitions(tenantContext(req).org.id)) });
}));

// UI-REACH: Portal configuration and Calendar, unpublished fields
// AI-REACH: action core-public-surfaces:review-fields
router.get("/publication/:target/fields", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "core-public-surfaces:review-fields"))) return;
  const orgId = tenantContext(req).org.id;
  const meta = platform().db.meta as Kysely<{ orgs: { id: string; portal_published_fields: PublishedFields | null }; calendar_feeds: { org_id: string; published_fields: PublishedFields | null } }>;
  let snapshot: PublishedFields | null = null;
  if (req.params.target === "portal") snapshot = (await meta.selectFrom("orgs").select("portal_published_fields").where("id", "=", orgId).executeTakeFirst())?.portal_published_fields ?? null;
  else if (req.params.target === "calendar") snapshot = (await meta.selectFrom("calendar_feeds").select("published_fields").where("org_id", "=", orgId).executeTakeFirst())?.published_fields ?? null;
  else { res.status(404).json({ error: { code: "not_found", message: "No such public page." } }); return; }
  res.json({ exists: snapshot !== null, fields: publicationChoices(snapshot, await publicationChoiceDefinitions(orgId)) });
}));

router.use("/surfaces", surfacesRouter);
router.use("/pages", pagesRouter);

export default router;
