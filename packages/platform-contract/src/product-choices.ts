// What a product's definition decides, read. Pure, and free of the validator
// (product-definition.ts, zod), so a browser can ask without carrying it.
import type { ProductDefinition } from "@cobblr/platform-contract/product-definition";
import type { ModuleManifest } from "@cobblr/platform-contract/module-manifest";

/** Screens the engine draws from data, with no page of the product's own:
 *  a collection's list and records, any record by kind and id, a saved view,
 *  and an app built in the workspace. */
export const ENGINE_SCREENS = ["collection", "record", "view", "app"] as const;

type Navigation = ProductDefinition["navigation"];
type Words = ProductDefinition["words"];
type WorkArea = ProductDefinition["workAreas"][number];
export type NavGroupId = keyof Navigation["groups"];

/** Every name a menu row can answer to: a module's, or the first part of an
 *  address a screen answers ("locations" for /locations/:id). */
export function rowNames(p: { modules: Record<"required" | "initiallyOn" | "optional", readonly string[]>; screens: readonly { path: string }[] }): Set<string> {
  const names = new Set([...p.modules.required, ...p.modules.initiallyOn, ...p.modules.optional]);
  for (const s of p.screens) {
    const first = s.path.split("/")[1];
    if (first && !/[:*]/.test(first)) names.add(first);
  }
  return names;
}

/** The rows this menu always draws. */
export function fixedRows(nav: Pick<Navigation, "fixed">, menu: "desk" | "phone"): Navigation["fixed"] {
  return nav.fixed.filter((row) => row.menus.includes(menu));
}

/** The group the product starts a row in, or null when the module's own manifest decides. */
export function productGroupOf(nav: Pick<Navigation, "groups">, name: string): NavGroupId | null {
  if (nav.groups.tools.rows.includes(name)) return "tools";
  return nav.groups.collections.rows.includes(name) ? "collections" : null;
}

/** Whether people with this role are shown a work area. Showing is not
 *  permitting: every route keeps its own gate. */
export function seesWorkArea(areas: readonly Pick<WorkArea, "id" | "roles">[], id: string, role: string | null | undefined): boolean {
  return areas.some((a) => a.id === id && (a.roles as readonly string[]).includes(role ?? ""));
}

/** The name of a workspace nobody named. */
export function workspaceNameFor(firstRun: Pick<ProductDefinition["firstRun"], "workspaceName">, person: string): string {
  return firstRun.workspaceName.split("{person}").join(person);
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** What the product calls a module, or the name the module gives itself. */
export function moduleWord(words: Pick<Words, "modules">, name: string, own: string): string {
  return words.modules[name] ?? own;
}

/** A manifest in the product's words: its name, its menu row and its records.
 *  Ids, routes and everything else are untouched, and a module the product has
 *  no words for comes back as it was. */
export function inProductWords(manifest: ModuleManifest, words: Pick<Words, "modules" | "records">): ModuleManifest {
  const called = words.modules[manifest.name];
  const kinds = manifest.provides?.entityKinds ?? [];
  if (called === undefined && !kinds.some((k) => words.records[k.id])) return manifest;
  return {
    ...manifest,
    ...(called === undefined ? {} : { displayName: called, ...(manifest.nav ? { nav: { ...manifest.nav, label: called } } : {}) }),
    provides: {
      ...manifest.provides,
      entityKinds: kinds.map((k) => {
        const word = words.records[k.id];
        return word ? { ...k, displayName: capital(word.one), displayNamePlural: capital(word.many) } : k;
      }),
    },
  };
}
