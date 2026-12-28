// A result, a hold and a signed certificate are written by their actions and
// never edited, but a workspace may add its own fields to any of them ("Audit
// reference"). This is the one thing an edit can change there: those fields.
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

const OwnFields = z.object({ metadata: z.record(z.unknown()) }).strict();
const TABLES = { inspection: "quality_inspections", hold: "quality_holds", certificate: "quality_certificates" } as const;

export function saveOwnFields(what: keyof typeof TABLES) {
  // The three tables share the columns this touches; kysely's types follow one.
  const table = TABLES[what] as "quality_holds";
  return asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = OwnFields.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const orgId = tenantContext(req).org.id;
    const row = await platform().activity.transaction(orgId, tenantDb(req), async (trx, log) => {
      const before = await trx.selectFrom(table).selectAll().where("id", "=", req.params.id!).forUpdate().executeTakeFirst();
      if (!before) return null;
      const row = await trx.updateTable(table).set(withMetadataMerged({ metadata: parsed.data.metadata, updated_at: new Date() }) as never).where("id", "=", before.id).returning(["id", "metadata"]).executeTakeFirstOrThrow();
      await log({ orgId, userId: sessionUser(req)?.id ?? null, action: what === "inspection" ? "inspection_updated" : what === "hold" ? "hold_updated" : "certificate_updated", ref: { module: "quality", entityType: what, entityId: row.id }, diff: { metadata: parsed.data.metadata }, before });
      return row;
    });
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: `That ${what} is not here any more.` } });
    res.json(row);
  });
}
