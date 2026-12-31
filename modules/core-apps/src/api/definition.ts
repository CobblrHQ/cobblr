// The shape of an app and what makes one valid: one place, read by the editor's
// routes and by the assistant's actions, so an app means one thing whoever wrote it.
import { z } from "zod";
import { platform, type EntityKindRecord } from "@cobblr/platform-contract";
import { isSafeFontUrl } from "@cobblr/platform-contract/safe-font-url";
import { optionalText } from "@cobblr/platform-contract/optional-fields";
import { listSavedViews } from "@cobblr/platform-contract/saved-view-reader";

// ── The structured app definition ────────────────────────────────
// Pages → blocks. Each block binds to an existing primitive (a saved
// view, an entity kind, an action). "Stay structured": blocks stack in
// a page; there is no freeform canvas. Validated on write so a
// hand- or AI-authored definition can't store garbage.
export const Block = z.discriminatedUnion("type", [
  z.object({ type: z.literal("view"), view_id: z.string().min(1), title: z.string().max(160).optional() }),
  z.object({ type: z.literal("record"), kind: z.string().min(1), id_from: z.string().min(1) }),
  z.object({
    type: z.literal("action"),
    action_id: z.string().min(1),
    label: z.string().max(160).optional(),
    kind: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("form"),
    kind: z.string().min(1),
    mode: z.enum(["create", "edit"]),
    fields: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("stat"),
    view_id: z.string().min(1),
    agg: z.enum(["count", "sum"]),
    field: z.string().optional(),
    /** Multiply each row's `field` by this field before summing (price x
     *  count), so a total counts units, not records. */
    times: z.string().optional(),
    label: z.string().max(160).optional(),
  }),
  z.object({ type: z.literal("markdown"), body: z.string().max(20_000) }),
  z.object({ type: z.literal("scan") }),
  // A block that shows something a module or the kernel declares an app may
  // read (the printer farm, the activity feed, what needs the owner): `source`
  // names it (`module:id`), `options` narrows it (`module`, `kind`, `limit`).
  // core-apps names no source: the list is whatever is declared
  // (platform().appSources), so a module that joins later needs no change here.
  z.object({
    type: z.literal("source"),
    source: z.string().regex(/^[a-z0-9][a-z0-9_-]*:[a-z][a-z0-9-]*$/, "a source is named module:id"),
    title: z.string().max(160).optional(),
    options: z.record(z.union([z.string().max(200), z.number(), z.boolean()])).refine((o) => Object.keys(o).length <= 12, "at most 12 options").optional(),
  }),
  // Tier B — a custom, author/AI-written frontend bundle (HTML+JS) the
  // App Player renders in a SANDBOXED iframe. The bundle never holds a
  // token nor calls the API directly: it requests reads via postMessage
  // and the Player mediates them with a short-lived capability-scoped
  // token, so the untrusted code can never exceed the member.
  z.object({
    type: z.literal("custom"),
    html: z.string().max(200_000),
    // Pixels, or "fill": all the room the screen has for it.
    height: z.union([z.number().int().min(80).max(2000), z.literal("fill")]).optional(),
  }),
]);
export const Page = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/, "page slug must be kebab-case"),
  title: z.string().min(1).max(160),
  blocks: z.array(Block).max(50),
});
export const Pages = z.array(Page).max(30);

// ── Per-app theme tokens ─────────────────────────────────────────
// The point of an App is that it can look like the BUILDER'S thing, not
// like Cobblr. The structured blocks render through CSS variables; this
// is the palette that drives them. We store TOKENS, never raw CSS:
// colors are validated hex, `font` is a vetted keyword the Player maps
// to a real family, `radius` is a number — so a hand-/AI-authored theme
// can restyle the app without being able to inject a stylesheet. Every
// field is optional; anything unset falls back to Cobblr's defaults, so
// existing (theme-less) apps are unchanged.
const hex = z.string().regex(/^#[0-9a-fA-F]{3,8}$/, "must be a hex color");
// A logo / font reference: either an http(s) URL or an inline `data:` URL
// (image/font/app). `data:` is how an in-app *upload* is stored — no
// auth-gated file fetch, no external CDN, fully self-hosted. Inert in
// <img src> / CSS url() (no script execution), and length-capped so the
// theme JSON stays bounded.
const assetRef = z
  .string()
  .regex(/^(https?:\/\/|data:(image|font|application)\/)/, "must be an http(s) or data: URL");
export const Theme = z
  .object({
    bg: hex.optional(),          // page background
    surface: hex.optional(),     // card / block background
    text: hex.optional(),        // primary text
    muted: hex.optional(),       // labels / secondary text
    accent: hex.optional(),      // buttons, active, big numbers
    accent_text: hex.optional(), // text ON the accent
    border: hex.optional(),      // card borders
    font: z.enum(["sans", "serif", "mono", "rounded", "slab"]).optional(),
    radius: z.number().int().min(0).max(36).optional(), // card corner px
    logo: assetRef.max(500_000).optional(),       // wordmark image in the app's top bar
    // A custom font (uploaded → data: URL, or a hosted URL). Fetched by every
    // visitor's browser via @font-face, so it must be same-origin / data: / an
    // allowlisted font host — never an arbitrary beacon origin. Same predicate
    // the render site (web appTheme) enforces.
    font_url: assetRef
      .max(1_200_000)
      .refine(isSafeFontUrl, "font_url must be a data: URL, a same-origin path, or an allowlisted font host")
      .optional(),
    font_name: z.string().max(60).optional(),     // family name for the custom font
  })
  .strict();

export const AppCreate = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/, "app slug must be kebab-case").max(80),
  name: z.string().min(1).max(160),
  icon: optionalText(80),
  visible_capability: z.string().min(1).max(120).nullable().optional(),
  pages: Pages.default([]),
  theme: Theme.nullable().optional(),
});
export const AppUpdate = z.object({
  name: z.string().min(1).max(160).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  icon: z.string().max(80).nullable().optional(),
  visible_capability: z.string().min(1).max(120).nullable().optional(),
  pages: Pages.optional(),
  theme: Theme.nullable().optional(),
});


export interface AppValidationError {
  path: string;
  code: string;
  message: string;
}

/** The view ids an app's stat and view blocks name, by where they sit. */
export function viewRefs(pages: z.infer<typeof Pages>): Array<{ at: string; viewId: string; block: z.infer<typeof Block> }> {
  const refs: Array<{ at: string; viewId: string; block: z.infer<typeof Block> }> = [];
  pages.forEach((page, p) =>
    page.blocks.forEach((block, b) => {
      if (block.type === "view" || block.type === "stat") refs.push({ at: `pages[${p}].blocks[${b}]`, viewId: block.view_id, block });
    }),
  );
  return refs;
}

/** What the author-time check finds that structure alone cannot: a record or
 *  form bound to a kind that does not exist, an action that does not apply to
 *  its kind, and (#9923) a view or stat block whose view the workspace cannot
 *  read, or a stat summing a field its view's kind does not have. Every one of
 *  them stores fine and then renders as "no data", which an author cannot tell
 *  from a workspace with nothing in it. `tolerate` is view ids the app already
 *  had: a block that was fine when it was saved is not an error in an edit that
 *  never touched it. */
export async function appReferentialErrors(orgId: string, pages: z.infer<typeof Pages>, tolerate: ReadonlySet<string> = new Set()): Promise<AppValidationError[]> {
  const errors: AppValidationError[] = [];
  // Per-ORG, so synthesized `<instance>:item` kinds count as known. "Generate
  // your app" builds its pages on exactly those, and validating against the
  // bare module registry rejected the platform's own output as unknown_kind.
  const kinds = await platform().entities.listKindsForOrg(orgId);
  const kindIds = new Set(kinds.map((k) => k.id));
  const declared = pages.some((pg) => pg.blocks.some((b) => b.type === "source")) ? new Set((await platform().appSources.list(orgId)).filter((s) => s.block).map((s) => s.source)) : new Set<string>();
  // Cache applicable-action ids per kind so we don't re-resolve per block.
  const actionsByKind = new Map<string, Set<string>>();
  const actionsFor = async (kind: string): Promise<Set<string>> => {
    let s = actionsByKind.get(kind);
    if (!s) {
      s = new Set((await platform().actions.listApplicable(kind, orgId)).map((a) => a.id));
      actionsByKind.set(kind, s);
    }
    return s;
  };
  for (let p = 0; p < pages.length; p++) {
    const blocks = pages[p]!.blocks;
    for (let b = 0; b < blocks.length; b++) {
      const block = blocks[b]!;
      const at = `pages[${p}].blocks[${b}]`;
      if (block.type === "source" && !declared.has(block.source)) {
        errors.push({ path: `${at}.source`, code: "unknown_source", message: `"${block.source}" is not a source an app can show. Use one listed by GET /modules/core-apps/sources that has a block.` });
      }
      if ((block.type === "record" || block.type === "form") && !kindIds.has(block.kind)) {
        errors.push({ path: `${at}.kind`, code: "unknown_kind", message: `Entity kind "${block.kind}" doesn't exist. Use one of the kinds listed in the context.` });
      }
      if (block.type === "form" && block.mode === "edit" && kindIds.has(block.kind) && !(await platform().entities.isUpdatable(orgId, block.kind))) {
        errors.push({
          path: `${at}.mode`,
          code: "kind_not_updatable",
          message: `${block.kind} cannot be edited from an app. Edit mode works for ${platform().entities.updatableKinds().join(", ")}; use mode "create" or another kind.`,
        });
      }
      if (block.type === "action" && block.kind) {
        if (!kindIds.has(block.kind)) {
          errors.push({ path: `${at}.kind`, code: "unknown_kind", message: `Entity kind "${block.kind}" doesn't exist.` });
        } else if (!(await actionsFor(block.kind)).has(block.action_id)) {
          errors.push({ path: `${at}.action_id`, code: "unknown_action", message: `Action "${block.action_id}" doesn't apply to ${block.kind}. Use an action listed for that kind.` });
        }
      }
    }
  }
  errors.push(...(await viewReferenceErrors(orgId, pages, kinds, tolerate)));
  return errors;
}

async function viewReferenceErrors(
  orgId: string,
  pages: z.infer<typeof Pages>,
  kinds: EntityKindRecord[],
  tolerate: ReadonlySet<string>,
): Promise<AppValidationError[]> {
  const refs = viewRefs(pages);
  if (!refs.length) return [];
  // No views module, no way to say a view is missing: the check is skipped, and
  // the Player says so at the block.
  const views = await listSavedViews(orgId);
  if (!views) return [];
  const byId = new Map(views.map((v) => [v.id, v]));
  const shared = views.filter((v) => v.shared);
  const available = shared.length ? shared.map((v) => `"${v.name}" (${v.id})`).join(", ") : "there are none yet; save one first";
  const errors: AppValidationError[] = [];
  const fieldCache = new Map<string, Set<string>>();
  const fieldsOf = async (kindId: string): Promise<Set<string>> => {
    let set = fieldCache.get(kindId);
    if (!set) {
      set = new Set((kinds.find((k) => k.id === kindId)?.fields ?? []).map((f) => f.name));
      for (const f of await platform().entities.fieldsFor(orgId, kindId).catch(() => [])) set.add(f.name);
      fieldCache.set(kindId, set);
    }
    return set;
  };
  for (const { at, viewId, block } of refs) {
    const view = byId.get(viewId);
    if (!view || !view.shared) {
      if (tolerate.has(viewId)) continue;
      errors.push({
        path: `${at}.view_id`,
        code: "unknown_view",
        message: !view
          ? `This workspace has no view with the id "${viewId}". Views you can use: ${available}.`
          : `The view "${view.name}" is private to the person who saved it, so everyone else would see nothing. Save it as shared, or use one of: ${available}.`,
      });
      continue;
    }
    if (block.type !== "stat" || block.agg !== "sum") continue;
    const fields = await fieldsOf(view.entityKind);
    for (const [key, name] of [["field", block.field], ["times", block.times]] as const) {
      if (name && !fields.has(name)) {
        errors.push({
          path: `${at}.${key}`,
          code: "unknown_field",
          message: `"${name}" is not a field of ${view.name}'s records (${view.entityKind}). Fields it has: ${[...fields].sort().join(", ") || "none"}.`,
        });
      }
    }
  }
  return errors;
}
