import { readListPage, pagedAnswer, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
// /apps — WorkspaceApp CRUD + access. Authoring (create/update/delete)
// is admin/owner-only; reading is open to any member who can SEE the
// app (visible_capability). The app DEFINITION is structured data; the
// App Player (web) renders it by calling the existing view/action/
// entity endpoints, each of which independently enforces capability +
// field-read-scope. So this module never needs a privileged data path
// — it stores definitions and decides who may open which app.

import { Router, type Request } from "express";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { z } from "zod";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { screenOf } from "@cobblr/platform-contract/app-screen";
import { roleHoldsEveryCapability, roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { byName } from "@cobblr/platform-contract/name-order";
import { AppCreate, appReferentialErrors, type AppValidationError } from "./definition.js";
import {
  allowCode,
  authorWords,
  createApp,
  currentAuthor,
  deleteApp,
  hasCustomCode,
  otherMembers,
  updateApp,
  type AppRow,
  type Refusal,
} from "./app-store.js";
import { aRepeatRunsAgain } from "@cobblr/platform-contract/write-answers";

export const appsRouter = Router({ mergeParams: true });

/** May the caller open this app? owner/admin always; otherwise the
 *  app's visible_capability must be null (open to all members) or one
 *  the member holds. Mirrors the dashboard's capability checks so the
 *  worker surface and the management surface agree. */
async function canOpen(req: Parameters<typeof tenantContext>[0], app: { slug: string; visible_capability: string | null }): Promise<boolean> {
  const ctx = tenantContext(req);
  // A wall screen opens the one app its owner paired it to, whoever else may.
  const screen = screenOf(req);
  if (screen) return screen.app_slug === app.slug;
  if (roleHoldsEveryCapability(ctx.role)) return true;
  if (!app.visible_capability) return true;
  const user = sessionUser(req);
  if (!user) return false;
  return platform().auth.userHasCapability({
    orgId: ctx.org.id,
    userId: user.id,
    role: ctx.role,
    actionId: app.visible_capability,
  });
}

function toMeta(r: AppRow) {
  // `theme` rides along on the list so the member portal can resolve its
  // launcher skin (default-app's / sole-app's theme) without a second
  // round-trip per app. See web PortalLayout. Page bodies stay omitted.
  return { id: r.id, slug: r.slug, name: r.name, icon: r.icon, visible_capability: r.visible_capability, theme: r.theme ?? null };
}

/** Where an app's custom code stands for THIS viewer, and the app as that
 *  viewer may receive it. Held code runs for the owner alone: everyone else is
 *  sent no code at all (so there is nothing to run), and the block says it is
 *  waiting. A person who can author apps still reads the code, so editing an
 *  app never writes the stand-in back over it. */
async function shapeForViewer(req: Request, r: AppRow) {
  const ctx = tenantContext(req);
  const isOwner = ctx.role === "owner";
  const held = r.code_held && hasCustomCode(r.pages);
  const author = r.authored_by as { kind?: string } | null;
  const canRead = roleSatisfies(ctx.role, ["owner", "admin"]);
  // The owner's approval of a wall screen covers the code as it stood then.
  const runsHere = !held || isOwner || !!screenOf(req)?.code_runs;
  const others = held && isOwner ? await otherMembers(ctx.org.id) : 0;
  const pages = (Array.isArray(r.pages) ? r.pages : []).map((page) => ({
    ...(page as object),
    blocks: ((page as { blocks?: unknown[] }).blocks ?? []).map((b) => {
      const block = b as { type?: string; height?: number | "fill" };
      return !runsHere && !canRead && block.type === "custom" ? { type: "custom_waiting", ...(block.height ? { height: block.height } : {}) } : b;
    }),
  }));
  return {
    ...toMeta(r),
    pages,
    created_at: r.created_at,
    updated_at: r.updated_at,
    authored_by: author ?? null,
    authored_at: r.authored_at,
    authored_by_words: authorWords(author as never),
    code: {
      held,
      /** The custom code runs for this viewer. */
      runs_for_you: runsHere,
      /** This viewer is the owner and others are waiting on them: show the one tap. */
      can_allow: held && isOwner && others > 0,
      allowed_at: r.code_allowed_at,
    },
  };
}

// GET /apps — apps the caller can open. Members see only the ones
// their capabilities grant; owner/admin see all. Metadata only (the
// nav doesn't need page bodies), or with ?definitions=1 each app whole, which is
// how the assistant reads the workspace's setup (pages, blocks, theme, who
// wrote it) in one request.
appsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    if (tenantContext(req).role === "viewer") {
      const page = readListPage(req.query);
      const rows = await db.selectFrom("core_apps_apps").select(["id", "slug", "name", "icon", "theme"])
        .where("visible_capability", "is", null).select(sql<string>`count(*) over()`.as(TOTAL_COLUMN))
        .orderBy(byName("name")).orderBy("id").limit(page.limit).offset(page.offset).execute();
      res.json(pagedAnswer(rows, page));
      return;
    }
    const rows = (await db
      .selectFrom("core_apps_apps")
      .selectAll()
      .orderBy(byName("name"))
      .execute()) as unknown as AppRow[];
    const whole = req.query.definitions === "1";
    const visible: Array<ReturnType<typeof toMeta> | Awaited<ReturnType<typeof shapeForViewer>>> = [];
    for (const r of rows) {
      if (await canOpen(req, r)) visible.push(whole ? await shapeForViewer(req, r) : toMeta(r));
    }
    res.json({ items: visible });
  }),
);

// GET /apps/:slug — full definition for the App Player. 404 if the
// caller can't open it (don't leak existence of restricted apps).
appsRouter.get(
  "/:slug",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const row = (await db
      .selectFrom("core_apps_apps")
      .selectAll()
      .where("slug", "=", req.params.slug!)
      .executeTakeFirst()) as unknown as AppRow | undefined;
    if (!row || !(await canOpen(req, row))) {
      res.status(404).json({ error: { code: "not_found", message: "App not found" } });
      return;
    }
    const shaped = await shapeForViewer(req, row);
    const versions = roleSatisfies(tenantContext(req).role, ["owner", "admin"])
      ? await db.selectFrom("core_apps_app_versions").selectAll().where("app_slug", "=", row.slug).orderBy("version", "desc").limit(20).execute()
      : [];
    res.json({ ...shaped, versions: versions.map((v) => ({ version: v.version, change: v.change, code_changed: v.code_changed, authored_at: v.authored_at, authored_by: v.authored_by })) });
  }),
);

// POST /apps/:slug/allow-code — the owner lets an assistant-written app's
// custom code run for everyone. One tap on the app; only the owner, and only
// a person: an assistant that could answer this would allow its own code.
// AI-REACH: exempt — the owner's own answer to "may this code run for everyone"; an assistant that could give it would allow what it wrote itself
appsRouter.post(
  "/:slug/allow-code",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner")) return;
    if (!(await requireAPerson(req, res))) return;
    const row = await allowCode(tenantDb(req), req.params.slug!, sessionUser(req)!.id);
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "App not found" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-apps.app.updated", { orgId: tenantContext(req).org.id, appSlug: row.slug, name: row.name, userId: sessionUser(req)?.id ?? null });
    res.json(await shapeForViewer(req, row));
  }),
);

/** The record kinds an app declares it edits: its edit forms' kinds. The app
 *  token carries them, and a kernel record verb runs on no other kind under
 *  it, whatever the member may change elsewhere (#7408). */
function appEditKinds(pages: unknown): string[] {
  const kinds = new Set<string>();
  for (const page of Array.isArray(pages) ? pages : []) {
    const blocks = (page as { blocks?: unknown } | null)?.blocks;
    for (const b of Array.isArray(blocks) ? blocks : []) {
      const block = b as { type?: unknown; mode?: unknown; kind?: unknown } | null;
      if (block?.type === "form" && block.mode === "edit" && typeof block.kind === "string" && block.kind) kinds.add(block.kind);
    }
  }
  return [...kinds];
}

// POST /apps/:slug/token — mint a short-lived, capability-scoped token
// (Tier B) for the App Player to mediate a sandboxed custom frontend's
// reads. Only if the caller can open the app. The token acts AS the
// member, so it's bounded by their capabilities + field-read-scope; it
// can never exceed them.
// AI-REACH: exempt — mints a token that acts as the member for the App Player's
// sandbox; the assistant never mints or holds a credential
// UI-REACH: sandbox handshake performed by the App Player, not a credential a person creates or copies.
appsRouter.post(
  "/:slug/token",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const row = (await db
      .selectFrom("core_apps_apps")
      .selectAll()
      .where("slug", "=", req.params.slug!)
      .executeTakeFirst()) as unknown as AppRow | undefined;
    if (!row || !(await canOpen(req, row))) {
      res.status(404).json({ error: { code: "not_found", message: "App not found" } });
      return;
    }
    const user = sessionUser(req);
    if (!user) {
      res.status(401).json({ error: { code: "unauthenticated", message: "Auth required" } });
      return;
    }
    // Held code runs for the owner alone: nobody else is handed a token to run
    // it with, whatever page they opened it from.
    if (row.code_held && hasCustomCode(row.pages) && tenantContext(req).role !== "owner") {
      res.status(403).json({ error: { code: "code_held", message: "Waiting for the owner to allow this app's custom code." } });
      return;
    }
    const minted = await platform().auth.mintAppToken({ userId: user.id, appSlug: row.slug, editKinds: appEditKinds(row.pages) });
    // A page with two custom blocks asks twice at the same moment, with one
    // key: told "already done", the second block never started.
    aRepeatRunsAgain(res);
    res.json(minted);
  }),
);

// ── Per-app key/value store (Tier-B scratchpad) ──────────────────
// A custom app persists its OWN data here (e.g. the Outfit Planner's saved
// looks) via the bridge's cobblr.appLoad/appSave. Gated by canOpen — only a
// member who can open the app can read/write its bag — and scoped to the app's
// own slug, so it can never touch your real entities. The app token (acting AS
// the member) authenticates these, same as the read/invoke bridge calls.
const AppDataKey = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,80}$/);

async function loadAppForData(
  req: Parameters<typeof tenantDb>[0],
  res: import("express").Response,
  slug: string,
): Promise<boolean> {
  const db = tenantDb(req);
  const app = (await db
    .selectFrom("core_apps_apps")
    .select(["slug", "visible_capability"])
    .where("slug", "=", slug)
    .executeTakeFirst()) as { slug: string; visible_capability: string | null } | undefined;
  if (!app || !(await canOpen(req, app))) {
    res.status(404).json({ error: { code: "not_found", message: "App not found" } });
    return false;
  }
  return true;
}

appsRouter.get(
  "/:slug/data/:key",
  asyncHandler(async (req, res) => {
    if (!AppDataKey.safeParse(req.params.key).success) {
      res.status(400).json({ error: { code: "bad_key", message: "invalid data key" } });
      return;
    }
    if (!(await loadAppForData(req, res, req.params.slug!))) return;
    const db = tenantDb(req);
    const row = await db
      .selectFrom("core_apps_app_data")
      .select("value")
      .where("app_slug", "=", req.params.slug!)
      .where("key", "=", req.params.key!)
      .executeTakeFirst();
    res.json({ key: req.params.key, value: row?.value ?? null });
  }),
);

// AI-REACH: exempt — an app's own saved state, written by that app's page as
// it runs; a second writer would hand the app values its own code never
// wrote. What an app shows from the workspace is reachable as records
appsRouter.put(
  "/:slug/data/:key",
  asyncHandler(async (req, res) => {
    if (!AppDataKey.safeParse(req.params.key).success) {
      res.status(400).json({ error: { code: "bad_key", message: "invalid data key" } });
      return;
    }
    if (!(await loadAppForData(req, res, req.params.slug!))) return;
    const parsed = z.object({ value: z.unknown(), opened: z.unknown().optional() }).safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const json = JSON.stringify(parsed.data.value ?? null);
    if (json.length > 400_000) {
      res.status(413).json({ error: { code: "too_large", message: "app data exceeds 400 KB" } });
      return;
    }
    const db = tenantDb(req);
    const guarded = Object.hasOwn(parsed.data, "opened");
    const opened = JSON.stringify(parsed.data.opened ?? null);
    // Judge the opened value in the write itself, including two first saves
    // racing to create the same key. A separate read would let both pass.
    const saved = guarded && parsed.data.opened !== null
      ? await db.updateTable("core_apps_app_data")
        .set({ value: sql`${json}::jsonb` as never, updated_at: new Date() })
        .where("app_slug", "=", req.params.slug!)
        .where("key", "=", req.params.key!)
        .where(sql<boolean>`value = ${opened}::jsonb`)
        .returning("key").executeTakeFirst()
      : await db.insertInto("core_apps_app_data")
        .values({ app_slug: req.params.slug!, key: req.params.key!, value: sql`${json}::jsonb` as never })
        .onConflict((c) => {
          const update = c.columns(["app_slug", "key"])
            .doUpdateSet({ value: sql`${json}::jsonb` as never, updated_at: new Date() });
          return guarded ? update.where(sql<boolean>`core_apps_app_data.value = ${opened}::jsonb`) : update;
        })
        .returning("key").executeTakeFirst();
    if (!saved) {
      res.status(409).json({ error: { code: "changed_since", message: "Saved app data changed in another window. Reload before saving again." } });
      return;
    }
    res.json({ ok: true });
  }),
);

// ── POST /apps/validate — dry-run gate for AI / hand authoring ───
// Same single source of validation truth as create (the AppCreate schema), with
// no write. Returns { valid, errors:[{path,code,message}] } — the SHAPE the
// core-authoring repair loop already speaks, so an AI-authored app definition
// can be validated → repaired → applied exactly like a bundle. On top of the
// structural Zod, a referential pass catches the author-time mistakes the App
// Player can't (a record/form bound to a non-existent kind, an action block
// naming an action that doesn't apply to its kind, and a view or stat block
// whose view the workspace cannot read or whose summed field its kind lacks:
// unknown_view, unknown_field). Create and update refuse the last two.
// AI-ACTION: core-apps:validate-app
// UI-REACH: a dry run for the assistant; the editor checks a definition as it saves it
appsRouter.post(
  "/validate",
  asyncHandler(async (req, res) => {
    // ADMIN-ONLY: a dry run for the assistant that writes nothing; no page offers it, so no grant is owed and the admin tier holds it
    if (!(await requireCapability(req, res, "core-apps:validate-app"))) return;
    const parsed = AppCreate.safeParse(req.body);
    if (!parsed.success) {
      const errors: AppValidationError[] = parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        code: i.code,
        message: i.message,
      }));
      res.json({ valid: false, errors });
      return;
    }
    const refErrors = await appReferentialErrors(tenantContext(req).org.id, parsed.data.pages);
    res.json({ valid: refErrors.length === 0, errors: refErrors });
  }),
);

// POST /apps — author a new app (admin/owner only). An assistant reaches the
// same save through core-apps:create-app; the app's custom code, if an
// assistant wrote it, is held for the owner (app-store.ts).
// AI-ACTION: core-apps:create-app
appsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-apps:create-app"))) return;
    const user = sessionUser(req);
    const ctx = tenantContext(req);
    const saved = await createApp(tenantDb(req), ctx.org.id, req.body, await currentAuthor(user?.id ?? null, user?.display_name ?? null), user?.id ?? null);
    if (!saved.ok) return refuse(res, saved);
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-apps.app.created", { orgId: ctx.org.id, appSlug: saved.row.slug, name: saved.row.name, userId: user?.id ?? null });
    res.status(201).json(await shapeForViewer(req, saved.row));
  }),
);

function refuse(res: import("express").Response, r: Refusal): void {
  if (r.zod) return badBody(res, r.zod);
  res.status(r.status).json({ error: { code: r.code, message: r.message, ...(r.errors ? { details: r.errors } : {}) } });
}

// PATCH /apps/:slug — edit (admin/owner only). Same save as core-apps:update-app.
// AI-ACTION: core-apps:update-app
appsRouter.patch(
  "/:slug",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-apps:update-app"))) return;
    const user = sessionUser(req);
    const ctx = tenantContext(req);
    const saved = await updateApp(tenantDb(req), ctx.org.id, req.params.slug!, req.body, await currentAuthor(user?.id ?? null, user?.display_name ?? null));
    if (!saved.ok) return refuse(res, saved);
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-apps.app.updated", { orgId: ctx.org.id, appSlug: saved.row.slug, name: saved.row.name, userId: user?.id ?? null });
    res.json(await shapeForViewer(req, saved.row));
  }),
);

// DELETE /apps/:slug — remove (admin/owner only). An assistant reaches the
// same removal through core-apps:delete-app, which is not undoable, so it waits
// for a person's confirm like every other assistant delete.
// AI-ACTION: core-apps:delete-app
appsRouter.delete(
  "/:slug",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-apps:delete-app"))) return;
    const removed = await deleteApp(tenantDb(req), req.params.slug!);
    if (!removed) {
      res.status(404).json({ error: { code: "not_found", message: "App not found" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-apps.app.deleted", { orgId: tenantContext(req).org.id, appSlug: req.params.slug!, userId: sessionUser(req)?.id ?? null });
    res.status(204).end();
  }),
);
