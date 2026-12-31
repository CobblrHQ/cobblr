import { z } from "zod";
import { webLink } from "@cobblr/platform-contract/web-link";
import { ORG_ROLES } from "@cobblr/platform-contract/org-roles";
import { ENGINE_SCREENS, rowNames } from "@cobblr/platform-contract/product-choices";

const text = z.string().trim().min(1);
const id = text.regex(/^[a-z][a-z0-9-]*$/);
const address = text.regex(/^\/(?!\/)[^?#]*$/);
// A screen may end in one part that can be left out (/app/:appSlug/:page?), as the router writes it.
const screenAddress = text.regex(/^\/(?!\/)[^?#]*(?:\/:[A-Za-z]+\?)?$/);
/** An address a browser can be sent to: nothing left to fill in. */
const destination = address.refine((path) => !/[:*]/.test(path), "must be an address a person can open, with nothing left to fill in");
const version = text.regex(/^\d+\.\d+\.\d+$/, "write a version as three numbers, such as 1.2.0");

/** The platform a product needs: this version or later and, when it says so, earlier than `before`. */
const Platform = z.object({ from: version, before: version.optional() }).strict();

/** A hand-written page of the product's own shell, a module's packaged screens, or a screen the engine draws from data. */
const Screen = z.union([
  z.object({ path: screenAddress, screen: z.literal("page"), page: text }).strict(),
  z.object({ path: screenAddress, screen: z.literal("module"), module: id }).strict(),
  z.object({ path: screenAddress, screen: z.enum(ENGINE_SCREENS) }).strict(),
], {
  errorMap: (_issue, ctx) => {
    const screen = (ctx.data as { screen?: unknown } | undefined)?.screen;
    if (screen === "page") return { message: "a hand-written page needs only its address and the page's name" };
    if (screen === "module") return { message: "a module's screens need only their address and the module's name" };
    if ((ENGINE_SCREENS as readonly unknown[]).includes(screen)) return { message: `the engine's ${String(screen)} screen needs only its address` };
    return { message: `${JSON.stringify(screen) ?? "nothing"} is not a screen; use "page" for a hand-written one, "module", or one of the engine's: ${ENGINE_SCREENS.join(", ")}` };
  },
});

/** Which rows start in a group, on top of what each module's manifest says. */
const NavGroup = z.object({ label: text, rows: z.array(id) }).strict();

export const ProductDefinitionSchema = z.object({
  schemaVersion: z.literal(1),
  platform: Platform,
  identity: z.object({ id, name: text, shortName: text, appId: text,
    look: z.object({ themeColor: text.regex(/^#[\da-fA-F]{6}$/), icon: address }).strict(),
  }).strict(),
  modules: z.object({ required: z.array(id), initiallyOn: z.array(id), optional: z.array(id) }).strict(),
  installation: z.object({ registry_url: webLink(), modules: z.array(z.object({ name: id, version: text, kind: z.enum(["module", "sandboxed"]), source: z.enum(["vendored", "registry"]) }).strict()) }).strict().optional(),
  words: z.object({
    /** What one workspace is called: "workspace", "studio", "shop". */
    workspace: text,
    /** Module name to the words this product uses for it. A module not listed keeps its own. */
    modules: z.record(id, text),
    /** Record kind (`<module>:<entity>`) to one and several of them, in lower case. */
    records: z.record(text.regex(/^[a-z][a-z0-9-]*:[a-z][a-z0-9_-]*$/, "name a kind as module:entity"), z.object({ one: text, many: text }).strict()),
  }).strict(),
  navigation: z.object({
    /** Rows every workspace has, above the ones its modules bring. */
    fixed: z.array(z.object({ id, label: text, path: destination, menus: z.array(z.enum(["desk", "phone"])).min(1) }).strict()).min(1),
    /** Rows that lead, in this order; the rest follow by name. */
    order: z.array(id),
    /** The menu splits into its two groups once it draws this many rows. */
    groupFrom: z.number().int().min(1),
    groups: z.object({ collections: NavGroup, tools: NavGroup }).strict(),
    /** Rows that start folded under "more". */
    folded: z.array(id),
    /** Rows that start out of the menu; All apps still lists them. */
    hidden: z.array(id),
  }).strict(),
  /** In order: a role lands in the first area that names it. Shows, never permits: the server's own gates decide. */
  workAreas: z.array(z.object({ id, label: text, shell: z.enum(["workspace", "portal"]), roles: z.array(z.enum(ORG_ROLES)).min(1), path: address }).strict()).min(1),
  firstRun: z.object({
    /** Where a new account opens. */
    path: destination,
    /** Whether the guided tour opens on a workspace that is still empty. */
    tour: z.boolean(),
    /** What a workspace nobody named is called; {person} is who made it. */
    workspaceName: text.refine((name) => name.includes("{person}"), "must say {person}, or every new workspace has the same name"),
  }).strict(),
  screens: z.array(Screen).min(1),
}).strict().superRefine((p, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  const seen = new Set<string>();
  for (const group of ["required", "initiallyOn", "optional"] as const) p.modules[group].forEach((name, i) => {
    if (seen.has(name)) issue(["modules", group, i], `module ${name} is listed more than once`);
    seen.add(name);
  });
  p.installation?.modules.forEach((m, i) => {
    if (!seen.has(m.name)) issue(["installation", "modules", i, "name"], `module ${m.name} is not declared`);
  });
  for (const name of Object.keys(p.words.modules)) if (!seen.has(name)) issue(["words", "modules", name], `module ${name} is not declared`);
  for (const kind of Object.keys(p.words.records)) {
    const owner = kind.split(":")[0]!;
    if (!seen.has(owner)) issue(["words", "records", kind], `module ${owner} is not declared`);
  }

  const paths = new Set<string>();
  p.screens.forEach((s, i) => {
    if (paths.has(s.path)) issue(["screens", i, "path"], `address ${s.path} has two screens`);
    paths.add(s.path);
    if (s.screen === "module" && !seen.has(s.module)) issue(["screens", i, "module"], `module ${s.module} is not declared`);
  });
  const unique = (group: string[], ids: readonly string[]) => ids.forEach((name, i) => {
    if (ids.indexOf(name) !== i) issue([...group, i], `${name} is listed more than once`);
  });
  const nav = p.navigation;
  unique(["navigation", "fixed"], nav.fixed.map((r) => r.id));
  nav.fixed.forEach((row, i) => { if (!paths.has(row.path)) issue(["navigation", "fixed", i, "path"], `address ${row.path} has no screen`); });
  const rows = rowNames(p);
  const lists: [string[], readonly string[]][] = [
    [["navigation", "order"], nav.order],
    [["navigation", "folded"], nav.folded],
    [["navigation", "hidden"], nav.hidden],
    [["navigation", "groups", "collections", "rows"], nav.groups.collections.rows],
    [["navigation", "groups", "tools", "rows"], nav.groups.tools.rows],
  ];
  for (const [path, names] of lists) {
    unique(path, names);
    names.forEach((name, i) => { if (!rows.has(name)) issue([...path, i], `no module or screen makes a row called ${name}`); });
  }
  nav.groups.tools.rows.forEach((name, i) => { if (nav.groups.collections.rows.includes(name)) issue(["navigation", "groups", "tools", "rows", i], `${name} is in both groups`); });
  nav.folded.forEach((name, i) => { if (nav.hidden.includes(name)) issue(["navigation", "folded", i], `${name} is both folded and hidden`); });

  unique(["workAreas"], p.workAreas.map((a) => a.id));
  p.workAreas.forEach((area, i) => { if (!paths.has(area.path)) issue(["workAreas", i, "path"], `address ${area.path} has no screen`); });
  const placed = new Set<string>(p.workAreas.flatMap((a) => a.roles));
  for (const role of ORG_ROLES) if (!placed.has(role)) issue(["workAreas"], `nobody with the role ${role} has a work area to land in`);
  if (!paths.has(p.firstRun.path)) issue(["firstRun", "path"], `address ${p.firstRun.path} has no screen`);
});

export type ProductDefinition = z.infer<typeof ProductDefinitionSchema>;

/** Negative when `a` is the earlier version. */
function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! - y![i]!;
  return 0;
}

/** Why this platform cannot run the product, in words, or null when it can. */
function platformRefusal(name: string, needs: z.infer<typeof Platform>, platform: string): string | null {
  if (compareVersions(platform, needs.from) < 0) return `${name} needs platform ${needs.from} or later, but this platform is ${platform}. Update the platform, or use an earlier version of ${name}.`;
  if (needs.before && compareVersions(platform, needs.before) >= 0) return `${name} was made for platforms before ${needs.before}, but this platform is ${platform}. Use a later version of ${name}, or an earlier platform.`;
  return null;
}

/** Read just enough to answer "does it fit": a definition written for another
 *  platform may hold parts this one has never heard of, and a list of unknown
 *  fields would hide the one thing to do about it. */
const Needs = z.object({ identity: z.object({ name: text }), platform: z.object({ from: version, before: version.optional() }) });

export function validateProductDefinition(input: unknown, platformVersion: string, file = "product definition"): ProductDefinition {
  const needs = Needs.safeParse(input);
  const refusal = needs.success ? platformRefusal(needs.data.identity.name, needs.data.platform, platformVersion) : null;
  if (refusal) throw new Error(`${file}.platform: ${refusal}`);
  const result = ProductDefinitionSchema.safeParse(input);
  if (!result.success) throw new Error(result.error.issues.map((i) => `${file}.${i.path.join(".")}: ${i.message}.`).join("\n"));
  return result.data;
}
