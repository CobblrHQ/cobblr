import { capturePublicFields } from "@cobblr/platform-contract/public-field-publication";
// /surfaces — authenticated CRUD for the surface configs. The
// public read path is the platform's /api/v1/public/:token, not
// this router (modules can't easily mount un-authenticated routes
// outside their /modules/<name>/ scope today — see
// api/src/routes/public.ts).

import { Router } from "express";
import { sql } from "kysely";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, mintToken, requireRole } from "./util.js";
import { instantFromInput } from "@cobblr/platform-contract/day";
import { answerIsNotKept } from "@cobblr/platform-contract/write-answers";

export const surfacesRouter = Router({ mergeParams: true });

const SurfaceCreate = z.object({
  name: z.string().min(1).max(160),
  // 'view'       — scope_id is a uuid of a core_views_views row
  // 'entity'     — scope_id is "<kind>:<entityId>"
  // 'collection' — scope_id is an entity_kind (e.g. "inventory:part");
  //                config.query is the EntityListQuery to apply.
  //                Lets a builder share an ad-hoc filter without first
  //                creating a saved view.
  // 'board'      — scope_id is a placeholder ("board"); config.sections
  //                is [{ title, view_id }] — a multi-column TV board
  //                (e.g. recently-done / in-progress / coming-up),
  //                each column resolved from a saved view.
  // 'app'        — scope_id is a core-apps app SLUG. Renders the whole
  //                composed app read-only + no-login (markdown / stat /
  //                view / custom blocks; write/member blocks dropped).
  // 'page'       — scope_id is a core_public_surfaces_pages id: one LINK
  //                to a public page, with its own label (name), expiry
  //                and config.visibility (pages.ts makes these).
  scope_type: z.enum(["view", "entity", "collection", "board", "app", "page"]),
  scope_id: z.string().min(1),
  config: z.record(z.unknown()).optional(),
  expires_at: z.string().datetime().nullable().optional(),
});

interface MetaDbLike {
  insertInto(t: string): {
    values(v: Record<string, unknown>): { execute(): Promise<unknown> };
  };
  updateTable(t: string): {
    set(v: Record<string, unknown>): {
      where(c: string, op: string, v: unknown): {
        execute(): Promise<unknown>;
      };
    };
  };
  deleteFrom(t: string): {
    where(c: string, op: string, v: unknown): { execute(): Promise<unknown> };
  };
  transaction(): { execute<T>(fn: (trx: MetaDbLike) => Promise<T>): Promise<T> };
}

export function metaDb(): MetaDbLike {
  return platform().db.meta as MetaDbLike;
}

// AI-REACH: exempt — publishes workspace data at a public link anyone on the
// internet can open; putting data in public is the owner's call, never a
// chat's
surfacesRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const parsed = SurfaceCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const row = await createSurface(tenantDb(req), tenantContext(req).org.id, sessionUser(req)?.id ?? null, parsed.data);
    res.status(201).json({ ...row, public_url: `/api/v1/public/${row.token}` });
  }),
);

/** Make a surface (a link): the tenant row, and the meta-side token index
 *  the public route reads, with the row committed only after the index is
 *  written. A refused index used to leave a link listed in Settings that
 *  answered 404 to everyone it was given to (#9071). An index a crash leaves
 *  behind names a row that is not there, and the public route re-reads it. */
export async function createSurface(
  db: ReturnType<typeof tenantDb>,
  orgId: string,
  userId: string | null,
  input: z.infer<typeof SurfaceCreate>,
) {
  const publishedFields = await capturePublicFields(orgId);
  const token = mintToken();
  const expiresAt = instantFromInput(input.expires_at, null, "end");
  const write = async (trx: typeof db) => {
    const made = await trx
      .insertInto("core_public_surfaces_surfaces")
      .values({
        published_fields: publishedFields,
        name: input.name,
        token,
        scope_type: input.scope_type,
        scope_id: input.scope_id,
        config: input.config ?? {},
        expires_at: expiresAt,
        created_by: userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await metaDb()
      .insertInto("public_surface_tokens")
      .values({ token, org_id: orgId, surface_id: made.id, enabled: true, expires_at: expiresAt })
      .execute();
    return made;
  };
  const row = db.isTransaction ? await write(db) : await db.transaction().execute((trx) => write(trx as unknown as typeof db));
  // event-loss-ok: Publication and revocation are enforced from saved state on every read; this optional surface notice is not the access decision.
  await platform().events.emit("core-public-surfaces.surface.created", {
    orgId,
    surfaceId: row.id,
    name: row.name,
    scope_type: row.scope_type,
  });
  return row;
}

// A new address for the same link: the old token stops working at once, the
// label, expiry and visibility stay. For a link that went somewhere it
// should not have.
// AI-REACH: exempt what is made public, and to whom, is a person's decision in Settings, Sharing; an assistant never publishes
surfacesRouter.post(
  "/:id/regenerate",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const old = await db.selectFrom("core_public_surfaces_surfaces").selectAll().where("id", "=", String(req.params.id)).where("revoked_at", "is", null).executeTakeFirst();
    if (!old) {
      res.status(404).json({ error: { code: "not_found", message: "surface not found" } });
      return;
    }
    const token = mintToken();
    // The old address goes and the new one comes in one commit on the
    // server, inside the row's own: a refusal between them used to leave the
    // link with no working address (#9071).
    const row = await db.transaction().execute(async (trx) => {
      const moved = await trx.updateTable("core_public_surfaces_surfaces").set({ token, updated_at: new Date() }).where("id", "=", old.id).returningAll().executeTakeFirstOrThrow();
      // SECOND-CONNECTION: The token lookup transaction uses the separate server pool, never this workspace pool; its atomic swap must precede the workspace commit.
      await metaDb().transaction().execute(async (m) => {
        await m.deleteFrom("public_surface_tokens").where("token", "=", old.token).execute();
        // check-then-insert: the key is a random public token minted here
        await m
          .insertInto("public_surface_tokens")
          .values({ token, org_id: ctx.org.id, surface_id: moved.id, enabled: moved.enabled, expires_at: moved.expires_at })
          .execute();
      });
      return moved;
    });
    answerIsNotKept(res);
    res.json({ ...row, public_url: `/api/v1/public/${token}` });
  }),
);

surfacesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const items = await db
      .selectFrom("core_public_surfaces_surfaces")
      .selectAll()
      .where("revoked_at", "is", null)
      .orderBy("created_at", "desc")
      .execute();
    res.json({
      items: items.map((r) => ({
        ...r,
        public_url: `/api/v1/public/${r.token}`,
      })),
    });
  }),
);

// M2 v0.2: per-surface analytics rollup. Returns:
//   - views_total              all-time
//   - views_24h / 7d / 30d     count in trailing window
//   - first_viewed / last_viewed   bookends for "is anyone using this"
//   - recent                   newest 50 hits, viewed_at + referer host
//
// The web shell renders this beside each surface row in
// /configuration/surfaces.
surfacesRouter.get(
  "/:id/stats",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    // Confirm the surface exists in this tenant before reporting
    // stats — avoids leaking that an id is valid in some other org.
    const surface = await db
      .selectFrom("core_public_surfaces_surfaces")
      .select(["id"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!surface) {
      res.status(404).json({ error: { code: "not_found", message: "surface not found" } });
      return;
    }
    const totals = await db
      .selectFrom("core_public_surfaces_views")
      .select([
        db.fn.count<number>("id").as("views_total"),
        sql<Date | null>`min(viewed_at)`.as("first_viewed"),
        sql<Date | null>`max(viewed_at)`.as("last_viewed"),
        sql<number>`count(*) filter (where viewed_at > now() - interval '24 hours')`.as(
          "views_24h",
        ),
        sql<number>`count(*) filter (where viewed_at > now() - interval '7 days')`.as(
          "views_7d",
        ),
        sql<number>`count(*) filter (where viewed_at > now() - interval '30 days')`.as(
          "views_30d",
        ),
      ])
      .where("surface_id", "=", id)
      .executeTakeFirstOrThrow();
    const recent = await db
      .selectFrom("core_public_surfaces_views")
      .select(["viewed_at", "referer", "ua_hint"])
      .where("surface_id", "=", id)
      .orderBy("viewed_at", "desc")
      .limit(50)
      .execute();

    // Lazy retention sweep: prune view-log rows older than 90 days.
    // Piggybacks on stats reads since they're the rare-but-explicit
    // moment we touch this table for analytics. No scheduler needed;
    // a tenant that never opens stats just keeps slightly more
    // history, which is fine. Best-effort — a failing DELETE here
    // shouldn't 500 the stats response.
    // DETACHED: pruning views older than 90 days; the next read tries again
    void db
      .deleteFrom("core_public_surfaces_views")
      .where(sql<boolean>`viewed_at < now() - interval '90 days'`)
      .execute()
      .catch((err) =>
        console.error(
          "[core-public-surfaces] retention sweep failed:",
          (err as Error).message,
        ),
      );

    res.json({
      views_total: Number(totals.views_total),
      views_24h: Number(totals.views_24h),
      views_7d: Number(totals.views_7d),
      views_30d: Number(totals.views_30d),
      first_viewed: totals.first_viewed,
      last_viewed: totals.last_viewed,
      recent,
    });
  }),
);

const SurfaceUpdate = z.object({
  name: z.string().min(1).max(160).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  config: z.record(z.unknown()).optional(),
  // Pause/resume without revoking the token — the URL stays valid but
  // /public/:token 404s while disabled, then resumes when re-enabled.
  enabled: z.boolean().optional(),
  // null clears the expiry (never expires); a datetime sets it.
  expires_at: z.string().datetime().nullable().optional(),
});

// Edit a live surface in place — rename, pause/resume, change the
// expiry, or tweak config — without delete-and-recreate (which would
// mint a new token and break any printed/shared URL).
// AI-REACH: exempt — changes what a public link shows and for how long; see
// POST above
surfacesRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const parsed = SurfaceUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);

    const expiresProvided = parsed.data.expires_at !== undefined;
    const expiresAt = expiresProvided
      ? instantFromInput(parsed.data.expires_at, null, "end")
      : undefined;

    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (parsed.data.name !== undefined) patch.name = parsed.data.name;
    if (parsed.data.config !== undefined) {
      patch.config = sql`${JSON.stringify(parsed.data.config)}::jsonb` as never;
    }
    if (parsed.data.enabled !== undefined) patch.enabled = parsed.data.enabled;
    if (expiresProvided) patch.expires_at = expiresAt;

    const row = await db
      .updateTable("core_public_surfaces_surfaces")
      .set(patch as never)
      .where("id", "=", id)
      .where("revoked_at", "is", null)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "surface not found" } });
      return;
    }

    // Mirror enabled / expires_at to the meta-side token row — the
    // public /api/v1/public/:token route checks the meta copy, so a
    // pause or expiry change has to land there to take effect at once.
    if (parsed.data.enabled !== undefined || expiresProvided) {
      const metaSet: Record<string, unknown> = {};
      if (parsed.data.enabled !== undefined) metaSet.enabled = parsed.data.enabled;
      if (expiresProvided) metaSet.expires_at = expiresAt;
      await metaDb()
        .updateTable("public_surface_tokens")
        .set(metaSet)
        .where("token", "=", row.token)
        .execute();
    }

    // event-loss-ok: Publication and revocation are enforced from saved state on every read; this optional surface notice is not the access decision.
    await platform().events.emit("core-public-surfaces.surface.updated", {
      orgId: ctx.org.id,
      surfaceId: row.id,
      name: row.name,
    });
    res.json({ ...row, public_url: `/api/v1/public/${row.token}` });
  }),
);

// AI-REACH: exempt — kills a public link that may be printed or shared, and
// its address can never be made again; the owner's call
surfacesRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const row = await db
      .updateTable("core_public_surfaces_surfaces")
      .set({ revoked_at: new Date(), updated_at: new Date() })
      .where("id", "=", id)
      .where("revoked_at", "is", null)
      .returning(["id", "token", "name"])
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "surface not found" } });
      return;
    }
    // Remove the meta-side lookup so /public/:token starts 404'ing
    // immediately. Belt + suspenders since the platform route also
    // checks the tenant-side revoked_at.
    await metaDb()
      .deleteFrom("public_surface_tokens")
      .where("token", "=", row.token)
      .execute();
    // event-loss-ok: Publication and revocation are enforced from saved state on every read; this optional surface notice is not the access decision.
    await platform().events.emit("core-public-surfaces.surface.revoked", {
      orgId: ctx.org.id,
      surfaceId: row.id,
      name: row.name,
    });
    res.status(204).end();
  }),
);
