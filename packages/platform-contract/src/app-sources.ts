// What an app may read beyond records: the app-readable data sources.
//
// An app (a Tier A block, or the sandboxed code of a Tier B `custom` block)
// reads as its viewer, through GET routes. The records and saved views are
// reachable by default. Anything else a module or the kernel owns (the
// fabrication floor, the activity feed, what needs the owner) is reachable
// only when its owner DECLARES it here: a name, the GET route it maps to, what
// it returns, and the block that shows it. The app token's path allowlist, the
// sources list the App Player and the editor read, the Tier B methods
// (`cobblr.floor()`, `cobblr.activity()`) and the block picker all derive from
// that one declaration, so a module that joins later touches no core-apps file.
//
// A source is a READ. A route declared here is GET-only for an app token, and
// nothing in a declaration can name a write, a control or a start.

import { z } from "zod";

/** A name kept by the SDK itself; a source's method may not shadow one. */
export const APP_SDK_RESERVED_METHODS = [
  "get", "viewData", "entity", "me", "can", "invoke", "action", "image", "appLoad", "appSave", "mount", "source", "sources", "page", "scan",
  "questions", "answer", "onQuestions",
] as const;

const SEGMENT = /^[A-Za-z0-9_-]+$/;

/** A route under the module's own API (or, for the kernel, the workspace's):
 *  literal segments and `:name` placeholders, nothing else. */
const AppSourceRoute = z
  .string()
  .regex(/^\/([A-Za-z0-9_-]+|:[a-z][a-z0-9_]*)(\/([A-Za-z0-9_-]+|:[a-z][a-z0-9_]*))*$/, "route must be /literal or /:param segments")
  .max(200);

export const AppSourceDecl = z
  .object({
    /** Module-local id, kebab-case. The source is named `<module>:<id>`; the kernel's are `platform:<id>`. */
    id: z.string().regex(/^[a-z][a-z0-9-]*$/, "source id must be kebab-case"),
    /** What a person calls it ("Printer farm"). */
    label: z.string().min(1).max(80),
    /** What it returns, in a sentence an app author and an assistant can read. */
    description: z.string().min(1).max(600),
    /** The GET route it maps to: under the module's API (`/fleet`), or the workspace's for the kernel (`/activity`). `:param` segments are filled from what the caller passes. */
    route: AppSourceRoute,
    /** The query parameters the route takes that an app may pass. Any other is dropped. */
    query: z.array(z.object({ name: z.string().regex(/^[a-z][a-z0-9_]*$/), description: z.string().min(1).max(300) }).strict()).max(12).default([]),
    /** `json` rows, or a picture the Player hands back as a data URL. */
    returns: z.enum(["json", "image"]).default("json"),
    /** The Tier B method this is called through (`floor` for `cobblr.floor()`). */
    method: z.string().regex(/^[a-z][A-Za-z0-9]*$/).refine((m) => !(APP_SDK_RESERVED_METHODS as readonly string[]).includes(m), "method is a name the SDK already uses").optional(),
    /** The Tier A block that shows it: which renderer draws it, and how the editor offers it. Absent: Tier B only. */
    block: z.object({ renderer: z.string().regex(/^[a-z][a-z0-9-]*$/), label: z.string().min(1).max(60), description: z.string().min(1).max(300) }).strict().optional(),
  })
  .strict();
export type AppSourceDecl = z.input<typeof AppSourceDecl>;
export type AppSourceParsed = z.output<typeof AppSourceDecl>;

/** A declared source, placed: its full name, where it is read from, and who declared it. */
export interface AppSource extends AppSourceParsed {
  /** `<module>:<id>`, or `platform:<id>` for the kernel's. */
  source: string;
  /** The declaring module; null for the kernel. */
  module: string | null;
  /** The workspace-relative path an app token reads: `/modules/digifab/fleet`, or `/activity`. */
  path: string;
}

/** What the sources list answers: a source, and whether its module is on here. */
export interface AppSourceListing extends AppSource {
  enabled: boolean;
}

export interface PlatformAppSources {
  /** Every source this workspace's app can be offered, with whether it is turned on. */
  list(orgId: string): Promise<AppSourceListing[]>;
}

/** A declaration placed under its owner: the module's mount, or the workspace for the kernel. */
export function placeAppSource(module: string | null, decl: AppSourceDecl): AppSource {
  const parsed = AppSourceDecl.parse(decl);
  return { ...parsed, source: `${module ?? "platform"}:${parsed.id}`, module, path: module ? `/modules/${module}${parsed.route}` : parsed.route };
}

/** The route's `:param` names, in order. */
export function appSourceParams(path: string): string[] {
  return path.split("/").filter((s) => s.startsWith(":")).map((s) => s.slice(1));
}

function patternOf(path: string): RegExp {
  const body = path.split("/").slice(1).map((s) => (s.startsWith(":") ? "[^/?#]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/");
  return new RegExp(`^/${body}$`);
}

/** Whether a workspace-relative GET path is one a declared source reads. The
 *  one test the server's app-token allowlist and the Player's bridge share. */
export function appSourceReads(sources: readonly Pick<AppSource, "path">[], rel: string): boolean {
  if (rel.includes("..")) return false;
  return sources.some((s) => patternOf(s.path).test(rel));
}

/** The values a `:param` may take: an id, never a path. */
const PARAM_VALUE = /^[A-Za-z0-9._:@-]{1,200}$/;

/** The path and query for one read of a source, from what the caller passed;
 *  or why it cannot be read. Path params come from `args` by name; only the
 *  declared query names go through. */
export function bindAppSource(source: Pick<AppSource, "path" | "query">, args: Record<string, unknown> | null | undefined): { ok: true; path: string; query: string } | { ok: false; error: string } {
  const a = args ?? {};
  const segs: string[] = [];
  for (const s of source.path.split("/").slice(1)) {
    if (!s.startsWith(":")) { segs.push(s); continue; }
    const v = a[s.slice(1)];
    if ((typeof v !== "string" && typeof v !== "number") || !PARAM_VALUE.test(String(v)) || String(v) === "." || String(v).includes("..")) {
      return { ok: false, error: `needs ${s.slice(1)}` };
    }
    segs.push(encodeURIComponent(String(v)));
  }
  const q: string[] = [];
  for (const { name } of source.query) {
    const v = a[name];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") q.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(v))}`);
  }
  return { ok: true, path: `/${segs.join("/")}`, query: q.length ? `?${q.join("&")}` : "" };
}

/** What is wrong with a set of declarations from one owner: a repeated id, a
 *  repeated Tier B method. The module loader and the manifest lint both ask. */
export function appSourceProblems(owner: string, decls: readonly AppSourceDecl[]): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  const methods = new Set<string>();
  for (const d of decls) {
    if (ids.has(d.id)) out.push(`${owner} declares the app source "${d.id}" twice`);
    ids.add(d.id);
    if (d.method) {
      if (methods.has(d.method)) out.push(`${owner} gives two app sources the Tier B method "${d.method}"`);
      methods.add(d.method);
    }
    for (const s of d.route.split("/").slice(1)) if (!s.startsWith(":") && !SEGMENT.test(s)) out.push(`${owner}: app source "${d.id}" route has a bad segment "${s}"`);
  }
  return out;
}
