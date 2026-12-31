// What one app reads, for a wall screen paired to it (#10295). The kernel
// holds a screen's token to exactly this, so it is worked out here, from the
// definition, by the module that knows what a block is.
//
// A configured block says what it reads. Custom code says it in its own text:
// a view's id or its quoted name, a record kind, a source's method. What the
// code does not name it cannot reach on a screen, and a name it only builds
// at run time is one it did not name.

import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { registerAppScreenReader, type AppForScreen, type AppScreenReads } from "@cobblr/platform-contract/app-screen";
import type { AppSource } from "@cobblr/platform-contract/app-sources";
import { listSavedViews, type SavedViewListing } from "@cobblr/platform-contract/saved-view-reader";
import type { CoreAppsDB } from "../db.js";

interface AnyBlock {
  type?: unknown;
  view_id?: unknown;
  kind?: unknown;
  source?: unknown;
  html?: unknown;
}

function blocksOf(pages: unknown): AnyBlock[] {
  return (Array.isArray(pages) ? pages : []).flatMap((p) => {
    const blocks = (p as { blocks?: unknown } | null)?.blocks;
    return Array.isArray(blocks) ? (blocks.filter((b) => !!b && typeof b === "object") as AnyBlock[]) : [];
  });
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** `name` stands in the code as a whole quoted string, however it is quoted. */
function quoted(html: string, name: string): boolean {
  return [`"${name}"`, `'${name}'`, `\`${name}\``, `&quot;${name}&quot;`].some((q) => html.includes(q));
}

function calls(html: string, method: string): boolean {
  return new RegExp(`\\.${method}\\s*\\(`).test(html);
}

/** The app's reads from its blocks and what this workspace has. Pure. */
export function readsOf(
  pages: unknown,
  has: { views: ReadonlyArray<Pick<SavedViewListing, "id" | "name" | "entityKind">>; kinds: readonly string[]; sources: ReadonlyArray<Pick<AppSource, "source" | "method">> },
  withCode: boolean,
): AppScreenReads {
  const views = new Set<string>();
  const kinds = new Set<string>();
  const sources = new Set<string>();
  let viewList = false;
  let kindList = false;
  let questions = false;
  for (const b of blocksOf(pages)) {
    if (b.type === "view" || b.type === "stat") {
      const id = str(b.view_id);
      if (id) views.add(id);
    } else if (b.type === "record") {
      const kind = str(b.kind);
      if (kind) kinds.add(kind);
    } else if (b.type === "source") {
      const source = str(b.source);
      if (source) sources.add(source);
    } else if (b.type === "custom" && withCode) {
      const html = str(b.html) ?? "";
      for (const v of has.views) if (html.includes(v.id) || quoted(html, v.name)) views.add(v.id);
      for (const k of has.kinds) if (quoted(html, k) || html.includes(`/entities/${k}/`) || html.includes(`/entities/${encodeURIComponent(k)}/`)) kinds.add(k);
      for (const s of has.sources) if (quoted(html, s.source) || (s.method && calls(html, s.method))) sources.add(s.source);
      if (/\/core-views\/views(?![\w/-])/.test(html)) viewList = true;
      if (/\/entity-kinds(?![\w/-])/.test(html)) kindList = true;
      if (calls(html, "questions") || calls(html, "onQuestions")) questions = true;
    }
  }
  for (const v of has.views) if (views.has(v.id)) kinds.add(v.entityKind);
  return { views: [...views], kinds: [...kinds], sources: [...sources], viewList, kindList, questions };
}

/** What the owner allows when they allow an app on a screen: its code and its
 *  buttons. A new note or a renamed page leaves it as it was. */
export function screenSignature(pages: unknown): string {
  const parts = blocksOf(pages).filter((b) => b.type === "custom" || b.type === "action");
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// SINGLE-PROCESS-SAFE: a short memory of what one version of an app reads; another process works it out for itself.
const kept = new Map<string, { until: number; reads: Pick<AppForScreen, "reads" | "blockReads"> }>();
const KEPT_MS = 30_000;

async function readsNow(orgId: string, pages: unknown): Promise<Pick<AppForScreen, "reads" | "blockReads">> {
  const coded = blocksOf(pages).some((b) => b.type === "custom");
  const views = (await listSavedViews(orgId)) ?? [];
  // Only shared views: a member's private one is no part of a shared screen.
  const shared = views.filter((v) => v.shared);
  const kinds = coded ? (await platform().entities.listKindsForOrg(orgId)).map((k) => k.id) : [];
  const sources = coded ? (await platform().appSources.list(orgId)).filter((s) => s.enabled) : [];
  const has = { views: shared, kinds, sources };
  return { reads: readsOf(pages, has, true), blockReads: readsOf(pages, has, false) };
}

export function registerScreenReader(): void {
  registerAppScreenReader(async (orgId, appSlug): Promise<AppForScreen | null> => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<CoreAppsDB>;
    const row = await db
      .selectFrom("core_apps_apps")
      .select(["slug", "name", "pages", "code_held", "updated_at"])
      .where("slug", "=", appSlug)
      .executeTakeFirst();
    if (!row) return null;
    const signature = screenSignature(row.pages);
    const key = `${orgId}:${row.slug}:${new Date(row.updated_at).getTime()}:${signature}`;
    let hit = kept.get(key);
    if (!hit || hit.until < Date.now()) {
      hit = { until: Date.now() + KEPT_MS, reads: await readsNow(orgId, row.pages) };
      if (kept.size > 500) kept.clear();
      kept.set(key, hit);
    }
    return { slug: row.slug, name: row.name, ...hit.reads, signature, codeHeld: row.code_held };
  });
}
