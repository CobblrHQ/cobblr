// The assistant's hands on apps (#9920): create, change, read, check and remove
// an app, and the way back for the first two. Every one runs the same code the
// editor's routes run (app-store.ts, definition.ts), so what counts as a valid
// app, and the hold on an assistant's custom code, cannot differ by door.

import type { Kysely } from "kysely";
import { platform, readJsonArg, type ActionInvokeContext } from "@cobblr/platform-contract";
import type { CoreAppsDB } from "../db.js";
import { AppCreate, appReferentialErrors } from "./definition.js";
import {
  authorWords,
  createApp,
  currentAuthor,
  deleteApp,
  hasCustomCode,
  restoreApp,
  snapshotOf,
  updateApp,
  type AppRow,
  type AppSnapshot,
  type Refusal,
} from "./app-store.js";

type Args = Record<string, unknown>;
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** What a run hands back about an app: its definition and who wrote it. */
function described(row: AppRow) {
  const held = row.code_held && hasCustomCode(row.pages);
  return {
    slug: row.slug,
    name: row.name,
    icon: row.icon,
    visible_capability: row.visible_capability,
    pages: row.pages ?? [],
    theme: row.theme ?? null,
    authored_by: row.authored_by ?? null,
    written_by: authorWords(row.authored_by as never),
    updated_at: row.updated_at.toISOString(),
    custom_code: hasCustomCode(row.pages) ? (held ? "held: runs only for the owner until they allow it for everyone" : "allowed for everyone") : "none",
  };
}

function refused(r: Refusal): { ok: false; error: string; errors?: unknown } {
  if (r.zod) {
    return { ok: false, error: r.zod.issues.map((i) => `${i.path.join(".") || "app"}: ${i.message}`).join("; ") };
  }
  return { ok: false, error: r.message, ...(r.errors ? { errors: r.errors } : {}) };
}

async function dbFor(orgId: string): Promise<Kysely<CoreAppsDB>> {
  return (await platform().tenants.getDb(orgId)) as Kysely<CoreAppsDB>;
}

/** The app definition an action's arguments carry. `pages` and `theme` arrive as
 *  objects over invoke_action and as JSON text from a wire's field. */
function definitionFrom(args: Args, only: "all" | "given"): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const put = (key: string, value: unknown) => {
    if (value !== undefined) out[key] = value;
  };
  put("name", args.name === undefined ? undefined : text(args.name));
  if (args.icon !== undefined) put("icon", args.icon === null || text(args.icon) === "" ? null : text(args.icon));
  if (args.visible_capability !== undefined) put("visible_capability", args.visible_capability === null || text(args.visible_capability) === "" ? null : text(args.visible_capability));
  put("pages", readJsonArg(args, "pages"));
  if (args.theme !== undefined) put("theme", args.theme === null ? null : readJsonArg(args, "theme"));
  if (only === "all") put("slug", text(args.slug));
  return out;
}

const who = (ctx: ActionInvokeContext) => currentAuthor(ctx.userId, ctx.event.actor.display_name, ctx.byAssistant === true);

export function registerAppActions(): void {
  platform().actions.registerHandler("core-apps.create-app", async (ctx) => {
    const args = (ctx.args ?? {}) as Args;
    const db = await dbFor(ctx.orgId);
    const saved = await createApp(db, ctx.orgId, definitionFrom(args, "all"), await who(ctx), ctx.userId);
    if (!saved.ok) return refused(saved);
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-apps.app.created", { orgId: ctx.orgId, appSlug: saved.row.slug, name: saved.row.name, userId: ctx.userId });
    const held = saved.row.code_held && hasCustomCode(saved.row.pages);
    return {
      ok: true,
      summary: `Built the ${saved.row.name} app${held ? ". Its custom code runs only for the owner until they allow it for everyone" : ""}.`,
      data: { app: described(saved.row) },
    };
  });

  // UNJUDGED-SAVE: the assistant writes a definition it just read; the way back is judged exactly (restore-app refuses once anyone has changed the app since)
  platform().actions.registerHandler("core-apps.update-app", async (ctx) => {
    const args = (ctx.args ?? {}) as Args;
    const slug = text(args.app);
    if (!slug) return { ok: false, error: "Say which app (its slug)." };
    const db = await dbFor(ctx.orgId);
    const saved = await updateApp(db, ctx.orgId, slug, definitionFrom(args, "given"), await who(ctx));
    if (!saved.ok) return saved.code === "not_found" ? { ok: false, error: `No app "${slug}".` } : refused(saved);
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-apps.app.updated", { orgId: ctx.orgId, appSlug: saved.row.slug, name: saved.row.name, userId: ctx.userId });
    const held = saved.row.code_held && hasCustomCode(saved.row.pages);
    return {
      ok: true,
      summary: `Changed the ${saved.row.name} app${held ? ". Its custom code runs only for the owner until they allow it for everyone" : ""}.`,
      data: { app: described(saved.row), previous: snapshotOf(saved.before!) },
    };
  });

  platform().actions.registerHandler("core-apps.read-app", async (ctx) => {
    const args = (ctx.args ?? {}) as Args;
    const slug = text(args.app);
    const db = await dbFor(ctx.orgId);
    const rows = (await db.selectFrom("core_apps_apps").selectAll().execute()) as unknown as AppRow[];
    rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    if (!slug) return { ok: true, summary: rows.length ? `Read the workspace's apps (${rows.length}).` : "There are no apps yet.", data: { apps: rows.map(described) } };
    const row = rows.find((r) => r.slug === slug);
    if (!row) return { ok: false, error: rows.length ? `No app "${slug}". There is ${rows.map((r) => r.slug).join(", ")}.` : "There are no apps yet." };
    const problems = await appReferentialErrors(ctx.orgId, (Array.isArray(row.pages) ? row.pages : []) as never);
    return { ok: true, summary: `The ${row.name} app${problems.length ? `, with ${problems.length} thing${problems.length === 1 ? "" : "s"} to fix` : ""}.`, data: { app: described(row), problems } };
  });

  platform().actions.registerHandler("core-apps.validate-app", async (ctx) => {
    const args = (ctx.args ?? {}) as Args;
    const parsed = AppCreate.safeParse({ slug: text(args.slug) || "check", ...definitionFrom(args, "given"), name: text(args.name) || "check" });
    if (!parsed.success) {
      const errors = parsed.error.issues.map((i) => ({ path: i.path.join("."), code: i.code, message: i.message }));
      return { ok: true, summary: `Not valid: ${errors[0]!.path || "app"}: ${errors[0]!.message}`, data: { valid: false, errors } };
    }
    const errors = await appReferentialErrors(ctx.orgId, parsed.data.pages);
    return { ok: true, summary: errors.length ? `Not valid: ${errors[0]!.path}: ${errors[0]!.message}` : "Valid.", data: { valid: errors.length === 0, errors } };
  });

  platform().actions.registerHandler("core-apps.delete-app", async (ctx) => {
    const slug = text((ctx.args ?? {}).app);
    if (!slug) return { ok: false, error: "Say which app (its slug)." };
    const removed = await deleteApp(await dbFor(ctx.orgId), slug);
    if (!removed) return { ok: false, error: `No app "${slug}".` };
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-apps.app.deleted", { orgId: ctx.orgId, appSlug: slug, userId: ctx.userId });
    return { ok: true, summary: `Removed the ${removed.name} app.`, data: { slug } };
  });

  // The way back for create-app (snapshot null: the app goes) and update-app
  // (the app as it was). Exact or it says no: an app changed since keeps its changes.
  platform().actions.registerHandler("core-apps.restore-app", async (ctx) => {
    const args = (ctx.args ?? {}) as Args;
    const slug = text(args.app);
    const snapshot = (args.snapshot ?? null) as AppSnapshot | null;
    const done = await restoreApp(await dbFor(ctx.orgId), slug, snapshot, text(args.expect_updated_at), await who(ctx));
    if (!done.ok) return { ok: false, error: done.message };
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit(done.row ? "core-apps.app.updated" : "core-apps.app.deleted", { orgId: ctx.orgId, appSlug: slug, name: done.row?.name ?? slug, userId: ctx.userId });
    return { ok: true, summary: done.row ? `Put the ${done.row.name} app back as it was.` : "Took the app away again.", data: { slug } };
  });

  // UNDO: removes the app this run made, only while nobody has changed it since
  platform().actions.registerUndo("core-apps.create-app", (result) => {
    const r = result as { ok?: unknown; data?: { app?: { slug?: string; updated_at?: string } } } | null;
    const app = r?.data?.app;
    if (r?.ok !== true || !app?.slug || !app.updated_at) return null;
    return { action_id: "core-apps:restore-app", args: { app: app.slug, snapshot: null, expect_updated_at: app.updated_at } };
  });
  // UNDO: puts the app back as it was before this run, only while nobody has changed it since
  platform().actions.registerUndo("core-apps.update-app", (result) => {
    const r = result as { ok?: unknown; data?: { app?: { slug?: string; updated_at?: string }; previous?: AppSnapshot } } | null;
    const app = r?.data?.app;
    if (r?.ok !== true || !app?.slug || !app.updated_at || !r.data?.previous) return null;
    return { action_id: "core-apps:restore-app", args: { app: app.slug, snapshot: r.data.previous, expect_updated_at: app.updated_at } };
  });
}
