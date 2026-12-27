// /api/v1/orgs/:slug/modules/core-scan
//
// External QR resolver rules (the redirect table) + the synchronous resolve
// endpoint the camera calls on a foreign scan.
//
//   GET    /qr-rules            — list rules (member+; the camera reads this to
//                                 know whether to bother calling resolve-external)
//   POST   /qr-rules            — create a rule (admin+)
//   PATCH  /qr-rules/:id        — update a rule (admin+)
//   DELETE /qr-rules/:id        — delete a rule (admin+)
//   POST   /qr-rules/reorder    — set ordering (admin+)
//   POST   /resolve-external    — { value } → resolve outcome (member+)
//
// See docs/design-decisions/external-qr-resolver.md + services/qr-resolver.ts.

import { Router } from "express";
import { sql } from "kysely";
import { z } from "zod";
import { tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { resolveExternalScan, ruleTallies } from "../services/qr-resolver.js";
import { applyScanScope, withScopeOffers } from "../services/scan-scope.js";

export const qrRulesRouter = Router({ mergeParams: true });

// ───────────────────────────── validation ─────────────────────────────

const MatchSpec = z.discriminatedUnion("type", [
  z.object({ type: z.literal("url_prefix"), value: z.string().min(1).max(500) }),
  z.object({ type: z.literal("url_base"), value: z.string().min(1).max(500) }),
  z.object({ type: z.literal("regex"), value: z.string().min(1).max(500) }),
  z.object({ type: z.literal("bare"), value: z.string().max(500).optional() }),
]);

const ExtractSpec = z
  .object({
    source: z.enum(["path_segment_after_prefix", "capture_group", "whole_value"]).optional(),
    group: z.union([z.string().max(60), z.number().int().min(0).max(50)]).optional(),
    type_from: z.union([z.string().max(60), z.number().int().min(0).max(50)]).optional(),
    transform: z.array(z.enum(["trim", "strip_leading_zeros", "lowercase"])).max(5).optional(),
  })
  .default({});

const ResolveSpec = z
  .object({
    target_kind: z.string().max(80).optional(),
    type_map: z.record(z.string().max(80)).optional(),
    key_field: z.string().min(1).max(80),
  })
  .refine((d) => Boolean(d.target_kind) || Boolean(d.type_map), {
    message: "resolve: provide target_kind or type_map",
  });

const RuleBody = z.object({
  name: z.string().min(1).max(120),
  enabled: z.boolean().optional(),
  position: z.number().int().min(0).max(100_000).optional(), // none-refused-ok: a column that cannot hold null
  match: MatchSpec,
  extract: ExtractSpec,
  resolve: ResolveSpec,
});

const RulePatch = RuleBody.partial();

/** A scanned value, and the scope the person is scanning within, if any. */
const ResolveBody = z.object({
  value: z.string().min(1).max(2000),
  scope: z
    .object({
      kind: z.string().min(1).max(120).nullish(),
      within: z.object({ kind: z.string().min(1).max(120), id: z.string().uuid() }).nullish(),
    })
    .nullish(),
});

interface RuleRow {
  id: string;
  name: string;
  enabled: boolean;
  position: number;
  match_spec: unknown;
  extract_spec: unknown;
  resolve_spec: unknown;
  created_at: Date;
  updated_at: Date;
}

function serialize(row: RuleRow) {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    position: row.position,
    match: row.match_spec,
    extract: row.extract_spec,
    resolve: row.resolve_spec,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const jsonb = (v: unknown) => sql`${JSON.stringify(v)}::jsonb`;

// ────────────────────────────── routes ──────────────────────────────

qrRulesRouter.get(
  "/qr-rules",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const db = tenantDb(req);
    const rows = await db
      .selectFrom("core_scan_qr_rules")
      .selectAll()
      .orderBy("position", "asc")
      .orderBy("created_at", "asc")
      .execute();
    // Each rule's 30-day line on the rules page (#6892, D6).
    const tallies = await ruleTallies(db);
    res.json({ rules: rows.map((r) => ({ ...serialize(r as unknown as RuleRow), stats_30d: tallies.get(r.id) ?? { scans: 0, ambiguous: 0 } })) });
  }),
);

// AI-REACH: exempt — a rule decides where a scanned QR code sends whoever
// scans it; one written from a chat could send people to any site
qrRulesRouter.post(
  "/qr-rules",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = RuleBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const d = parsed.data;
    const db = tenantDb(req);
    const row = await db
      .insertInto("core_scan_qr_rules")
      .values({
        name: d.name,
        enabled: d.enabled ?? true,
        position: d.position ?? 0,
        match_spec: jsonb(d.match) as never,
        extract_spec: jsonb(d.extract) as never,
        resolve_spec: jsonb(d.resolve) as never,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    res.status(201).json({ rule: serialize(row as unknown as RuleRow) });
  }),
);

// AI-REACH: exempt — changes where a scanned code sends people; see POST above
qrRulesRouter.patch(
  "/qr-rules/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = RulePatch.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const d = parsed.data;
    const db = tenantDb(req);
    const patch: Record<string, unknown> = { updated_at: sql`now()` };
    if (d.name !== undefined) patch.name = d.name;
    if (d.enabled !== undefined) patch.enabled = d.enabled;
    if (d.position !== undefined) patch.position = d.position;
    if (d.match !== undefined) patch.match_spec = jsonb(d.match);
    if (d.extract !== undefined) patch.extract_spec = jsonb(d.extract);
    if (d.resolve !== undefined) patch.resolve_spec = jsonb(d.resolve);
    const row = await db
      .updateTable("core_scan_qr_rules")
      .set(patch as never)
      .where("id", "=", req.params.id as string)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "rule not found" } });
      return;
    }
    res.json({ rule: serialize(row as unknown as RuleRow) });
  }),
);

// AI-REACH: exempt — removes a redirect rule the owner wrote; codes that used
// it stop resolving, and only the owner can write it again
qrRulesRouter.delete(
  "/qr-rules/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const db = tenantDb(req);
    const row = await db
      .deleteFrom("core_scan_qr_rules")
      .where("id", "=", req.params.id as string)
      .returning("id")
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "rule not found" } });
      return;
    }
    res.status(204).end();
  }),
);

// AI-REACH: exempt — the order decides which rule wins, so it decides where a
// scanned code sends people; see POST above
qrRulesRouter.post(
  "/qr-rules/reorder",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = z.object({ ids: z.array(z.string().uuid()).max(500).refine((ids) => new Set(ids).size === ids.length, "A rule can only be in the order once.") }).safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const { ids } = parsed.data;
    const stray = await db.transaction().execute(async (tx) => {
      const here = new Set(ids.length ? (await tx.selectFrom("core_scan_qr_rules").select("id").where("id", "in", ids).forUpdate().execute()).map((r) => r.id) : []);
      const unknown = ids.filter((id) => !here.has(id));
      if (unknown.length > 0) return unknown;
      let pos = 0;
      for (const id of ids) {
        await tx
          .updateTable("core_scan_qr_rules")
          .set({ position: pos, updated_at: sql`now()` } as never)
          .where("id", "=", id)
          .execute();
        pos += 1;
      }
      return [];
    });
    if (stray.length > 0) {
      res.status(400).json({ error: { code: "unknown_rule", message: `Nothing was reordered: no rule here has the id ${stray.join(", ")}. Reload and try again.`, details: { stray } } });
      return;
    }
    res.json({ ok: true });
  }),
);

// AI-REACH: exempt — follows a foreign code's outside address from the
// server; a chat must not make the server fetch arbitrary addresses
qrRulesRouter.post(
  "/resolve-external",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const parsed = ResolveBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const outcome = await resolveExternalScan(db, ctx.org.id, parsed.data.value);
    // The person's scan scope, held by their session, decides among the
    // matches before the outcome is (scan-scope.ts, #6892).
    const scoped = await applyScanScope(ctx.org.id, outcome, parsed.data.scope);
    res.json(await withScopeOffers(ctx.org.id, scoped));
  }),
);
