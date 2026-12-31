// Saving, changing and removing an app, and who wrote each version. The
// editor's routes and the assistant's actions both go through here, so an app
// means one thing and is held to one rule whichever door made it.
//
// The rule (#9920): an app whose definition includes custom code (a `custom`
// block, which runs with each viewer's rights) that an assistant created or
// changed is HELD. Its code runs only for the workspace owner until the owner
// allows it for everyone, in one tap on the app. An app made of configured
// blocks only has no such hold, and a person editing in the app editor writes
// code that is allowed as written.

import type { Kysely } from "kysely";
import { sql } from "kysely";
import type { z, ZodError } from "zod";
import { platform } from "@cobblr/platform-contract";
import { addedByFromRequest } from "@cobblr/platform-contract/scan-source";
import type { CoreAppsDB } from "../db.js";
import { AppCreate, AppUpdate, Pages, appReferentialErrors, viewRefs, type AppValidationError } from "./definition.js";
type PageList = z.infer<typeof Pages>;

/** Who wrote a version: a person, or the assistant connection that did. */
export interface Author {
  kind: "person" | "assistant" | "mcp" | "token";
  /** The connection's name (the API token's), when it has one. */
  name: string | null;
  user_id: string | null;
  /** The signed-in person it acted for. */
  user_name: string | null;
}

export interface AppRow {
  id: string;
  slug: string;
  name: string;
  icon: string | null;
  visible_capability: string | null;
  pages: unknown;
  theme: unknown;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  authored_by: unknown;
  authored_at: Date | null;
  code_held: boolean;
  code_allowed_by: string | null;
  code_allowed_at: Date | null;
}

/** A refused save: its status, its code, a sentence for whoever asked, and what
 *  was wrong where. `zod` is set when the body was not an app at all. */
export interface Refusal {
  ok: false;
  status: number;
  code: string;
  message: string;
  errors?: AppValidationError[];
  zod?: ZodError;
}
export type Saved = { ok: true; row: AppRow; before: AppRow | null } | Refusal;

/** Who is making this request, from how it was made. The connection name is
 *  the API token's, so the app says "written by Claude (laptop)", not "an
 *  assistant". `byAssistant` is what an action's context says when the door is
 *  the assistant but the request carries no name. */
export async function currentAuthor(userId: string | null, userName: string | null, byAssistant = false): Promise<Author> {
  const src = await platform().auth.requestSource();
  const added = addedByFromRequest(src);
  const base = { user_id: userId, user_name: userName };
  if (added) return { kind: added.kind === "email" ? "token" : added.kind, name: added.name, ...base };
  if (src?.assistant || byAssistant) return { kind: "assistant", name: null, ...base };
  return { kind: "person", name: null, ...base };
}

/** Said in a person's words: "Claude (laptop)", "the assistant", "Sam". */
export function authorWords(a: Author | null | undefined): string {
  if (!a || a.kind === "person") return a?.user_name || "a person";
  if (a.name) return a.name;
  return a.kind === "assistant" ? "the assistant" : "an API token";
}

export function hasCustomCode(pages: unknown): boolean {
  return customBlocks(pages).length > 0;
}

function customBlocks(pages: unknown): Array<{ html: string; height?: number | "fill" }> {
  const out: Array<{ html: string; height?: number | "fill" }> = [];
  for (const page of Array.isArray(pages) ? pages : []) {
    for (const b of Array.isArray((page as { blocks?: unknown })?.blocks) ? ((page as { blocks: unknown[] }).blocks) : []) {
      const block = b as { type?: unknown; html?: unknown; height?: unknown } | null;
      if (block?.type === "custom") out.push({ html: String(block.html ?? ""), ...(typeof block.height === "number" || block.height === "fill" ? { height: block.height } : {}) });
    }
  }
  return out;
}

/** The code an app runs, as one comparable string: a rename, a new markdown
 *  block or a different theme leave it unchanged, and so leave a hold as it was. */
export function codeSignature(pages: unknown): string {
  return JSON.stringify(customBlocks(pages));
}

/** Is the app's code held after this save? */
export function holdAfter(prev: { held: boolean; pages: unknown } | null, next: unknown | undefined, author: Author): boolean {
  if (next === undefined) return prev?.held ?? false;
  if (!hasCustomCode(next)) return false;
  if (prev && codeSignature(prev.pages) === codeSignature(next)) return prev.held;
  return author.kind !== "person";
}

/** How many people are in the workspace besides its owner(s): the ones the hold is for. */
export async function otherMembers(orgId: string): Promise<number> {
  const meta = platform().db.meta as unknown as Kysely<{ org_memberships: { org_id: string; role: string } }>;
  const row = await meta
    .selectFrom("org_memberships")
    .select(sql<number>`count(*)::int`.as("n"))
    .where("org_id", "=", orgId)
    .where("role", "!=", "owner")
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}

const viewOnly = (errors: AppValidationError[]) => errors.filter((e) => e.code === "unknown_view" || e.code === "unknown_field" || e.code === "unknown_source");

function viewRefusal(errors: AppValidationError[]): Refusal {
  const first = errors[0]!;
  return {
    ok: false,
    status: 400,
    code: first.code,
    message: `${first.path}: ${first.message}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ""}`,
    errors,
  };
}

async function nextVersion(db: Kysely<CoreAppsDB>, slug: string): Promise<number> {
  const top = await db.selectFrom("core_apps_app_versions").select(sql<number>`coalesce(max(version), 0)::int`.as("v")).where("app_slug", "=", slug).executeTakeFirst();
  return Number(top?.v ?? 0) + 1;
}

async function recordVersion(db: Kysely<CoreAppsDB>, slug: string, author: Author, change: "created" | "updated" | "restored", codeChanged: boolean): Promise<void> {
  await db
    .insertInto("core_apps_app_versions")
    .values({ app_slug: slug, version: await nextVersion(db, slug), authored_by: JSON.stringify(author) as never, change, code_changed: codeChanged })
    .execute();
}

export async function createApp(db: Kysely<CoreAppsDB>, orgId: string, body: unknown, author: Author, userId: string | null): Promise<Saved> {
  const parsed = AppCreate.safeParse(body);
  if (!parsed.success) return { ok: false, status: 400, code: "invalid_body", message: "", zod: parsed.error };
  const errors = viewOnly(await appReferentialErrors(orgId, parsed.data.pages));
  if (errors.length) return viewRefusal(errors);
  const slugTaken: Refusal = { ok: false, status: 409, code: "slug_taken", message: `An app with slug "${parsed.data.slug}" already exists.` };
  const dupe = await db.selectFrom("core_apps_apps").select("id").where("slug", "=", parsed.data.slug).executeTakeFirst();
  if (dupe) return slugTaken;
  const created = (await db
    .insertInto("core_apps_apps")
    .values({
      slug: parsed.data.slug,
      name: parsed.data.name,
      icon: parsed.data.icon ?? null,
      visible_capability: parsed.data.visible_capability ?? null,
      pages: JSON.stringify(parsed.data.pages) as unknown as object,
      theme: parsed.data.theme ? (JSON.stringify(parsed.data.theme) as unknown as object) : null,
      created_by: userId,
      authored_by: JSON.stringify(author) as never,
      authored_at: new Date(),
      code_held: holdAfter(null, parsed.data.pages, author),
    })
    // Two creates of one slug at once: the second is refused like the check above.
    .onConflict((oc) => oc.column("slug").doNothing())
    .returningAll()
    .executeTakeFirst()) as unknown as AppRow | undefined;
  if (!created) return slugTaken;
  await recordVersion(db, created.slug, author, "created", hasCustomCode(parsed.data.pages));
  return { ok: true, row: created, before: null };
}

export async function updateApp(db: Kysely<CoreAppsDB>, orgId: string, slug: string, body: unknown, author: Author): Promise<Saved> {
  const parsed = AppUpdate.safeParse(body);
  if (!parsed.success) return { ok: false, status: 400, code: "invalid_body", message: "", zod: parsed.error };
  const before = (await db.selectFrom("core_apps_apps").selectAll().where("slug", "=", slug).executeTakeFirst()) as unknown as AppRow | undefined;
  if (!before) return { ok: false, status: 404, code: "not_found", message: "App not found" };
  if (parsed.data.pages !== undefined) {
    // A block that named its view when it was saved is not an error in an edit
    // that never touched it; only a reference this save adds is refused.
    const had = new Set(viewRefs((Array.isArray(before.pages) ? before.pages : []) as PageList).map((r) => r.viewId));
    const errors = viewOnly(await appReferentialErrors(orgId, parsed.data.pages, had));
    if (errors.length) return viewRefusal(errors);
  }
  const patch: Record<string, unknown> = { updated_at: new Date(), authored_by: JSON.stringify(author), authored_at: new Date() };
  if (parsed.data.name !== undefined) patch.name = parsed.data.name;
  if (parsed.data.icon !== undefined) patch.icon = parsed.data.icon;
  if (parsed.data.visible_capability !== undefined) patch.visible_capability = parsed.data.visible_capability;
  if (parsed.data.pages !== undefined) patch.pages = JSON.stringify(parsed.data.pages);
  if (parsed.data.theme !== undefined) patch.theme = parsed.data.theme ? JSON.stringify(parsed.data.theme) : null;
  const held = holdAfter({ held: before.code_held, pages: before.pages }, parsed.data.pages, author);
  patch.code_held = held;
  if (!held && before.code_held) {
    patch.code_allowed_by = null;
    patch.code_allowed_at = null;
  }
  const row = (await db.updateTable("core_apps_apps").set(patch).where("slug", "=", slug).returningAll().executeTakeFirst()) as unknown as AppRow | undefined;
  if (!row) return { ok: false, status: 404, code: "not_found", message: "App not found" };
  await recordVersion(db, slug, author, "updated", parsed.data.pages !== undefined && codeSignature(before.pages) !== codeSignature(parsed.data.pages));
  return { ok: true, row, before };
}

export async function deleteApp(db: Kysely<CoreAppsDB>, slug: string): Promise<AppRow | null> {
  const row = (await db.selectFrom("core_apps_apps").selectAll().where("slug", "=", slug).executeTakeFirst()) as unknown as AppRow | undefined;
  if (!row) return null;
  await db.deleteFrom("core_apps_apps").where("slug", "=", slug).execute();
  await db.deleteFrom("core_apps_app_versions").where("app_slug", "=", slug).execute();
  return row;
}

/** The definition an Undo puts back: what an app was, held state and author included. */
export interface AppSnapshot {
  name: string;
  icon: string | null;
  visible_capability: string | null;
  pages: unknown;
  theme: unknown;
  code_held: boolean;
  authored_by: unknown;
  authored_at: string | null;
}

export function snapshotOf(row: AppRow): AppSnapshot {
  return {
    name: row.name,
    icon: row.icon,
    visible_capability: row.visible_capability,
    pages: row.pages ?? [],
    theme: row.theme ?? null,
    code_held: row.code_held,
    authored_by: row.authored_by ?? null,
    authored_at: row.authored_at ? row.authored_at.toISOString() : null,
  };
}

/** Undo: put the app back as it was (`snapshot`), or take away an app a run
 *  made (`snapshot` null). Exact or it says no: an app changed since by anyone
 *  keeps its changes. */
export async function restoreApp(
  db: Kysely<CoreAppsDB>,
  slug: string,
  snapshot: AppSnapshot | null,
  expectUpdatedAt: string,
  author: Author,
): Promise<{ ok: true; row: AppRow | null } | Refusal> {
  const row = (await db.selectFrom("core_apps_apps").selectAll().where("slug", "=", slug).executeTakeFirst()) as unknown as AppRow | undefined;
  if (!row) return { ok: false, status: 404, code: "not_found", message: "That app is already gone." };
  if (row.updated_at.getTime() !== Date.parse(expectUpdatedAt)) {
    return { ok: false, status: 409, code: "changed_since", message: `The ${row.name} app was changed after this, so it was left as it is.` };
  }
  if (!snapshot) {
    await deleteApp(db, slug);
    return { ok: true, row: null };
  }
  const restored = (await db
    .updateTable("core_apps_apps")
    .set({
      name: snapshot.name,
      icon: snapshot.icon,
      visible_capability: snapshot.visible_capability,
      pages: JSON.stringify(snapshot.pages) as never,
      theme: snapshot.theme ? (JSON.stringify(snapshot.theme) as never) : null,
      code_held: snapshot.code_held,
      authored_by: snapshot.authored_by === null ? null : (JSON.stringify(snapshot.authored_by) as never),
      authored_at: snapshot.authored_at ? new Date(snapshot.authored_at) : null,
      updated_at: new Date(),
    })
    .where("slug", "=", slug)
    .returningAll()
    .executeTakeFirst()) as unknown as AppRow;
  await recordVersion(db, slug, author, "restored", codeSignature(row.pages) !== codeSignature(snapshot.pages));
  return { ok: true, row: restored };
}

/** The owner's tap: this app's custom code may run for everyone. */
export async function allowCode(db: Kysely<CoreAppsDB>, slug: string, userId: string): Promise<AppRow | null> {
  return ((await db
    .updateTable("core_apps_apps")
    .set({ code_held: false, code_allowed_by: userId, code_allowed_at: new Date() })
    .where("slug", "=", slug)
    .returningAll()
    .executeTakeFirst()) as unknown as AppRow | undefined) ?? null;
}
