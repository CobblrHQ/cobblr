// Shared nav-data hook. Reads the org's /modules + /bundles, groups
// enabled modules by their first dependency, and merges in lens
// bundles (manifests with `provides_lens`) as synthetic specialisation
// children. Both ModuleNav and MobileNav render from this so the two
// surfaces never drift.
//
// Lens bundles: a bundle with provides_lens.entity_kind = "X:Y"
// renders under the module that owns X (so "machines:machine" lens
// chips nest under the Machines top-level entry). This replaces the
// previous pattern of declaring a Pillar-E module with
// `dependencies: ["machines"]` — see web/src/lib/featured-bundles.ts
// for the 3D Printers / Laser Cutters / CNC Machines / Workshop Mods
// bundles that used to be modules.

import { holdsNothing } from "@cobblr/platform-contract/instances";
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { mayRead } from "../lib/acting-role";
import {
  api,
  type EntityKindOverride,
  type ModuleInstance,
  type OrgModuleListItem,
} from "../lib/api";
import { applyNavOrder, readNavHidden, readNavOrder, readNavOverflow, readNavPinned, readNavPlacement, readNavRows, reconcileNavRows, type NavSplitRow, type NavPlacement } from "../lib/nav-order";
import { productNavigation } from "../lib/product";
import { useFeaturedBundles } from "../lib/useFeaturedBundles";
import { inManagedAppSurface } from "../lib/managed-apps";
import { compareNames } from "@cobblr/platform-contract/name-compare";

/** Synthetic top-level name prefix for a user-defined heading group. */
export const HEADING_PREFIX = "__heading__";

/** Synthetic top-level name prefix for an instance NAV-GROUP — sibling
 *  instances a bundle joined under one `nav_group.key` (e.g. Filament Types +
 *  Spools). Rendered inline as a connected element (stem + segments), NOT a
 *  dropdown. */
export const NAVGROUP_PREFIX = "__navgroup__";

/** Synthetic instance-entry prefix (an instance rendered as a top-level nav
 *  item). The slug after the prefix is the instance_name. */
export const INSTANCE_PREFIX = "__instance__";

/** The tops a nav may OFFER. In a locked managed app, only entries whose door
 *  is inside the app's surface: the phone menu applied this from the start,
 *  the desktop navs did not, so a home app showed "Labels" on the top bar and
 *  every tap bounced back to the table (2026-09-02). One predicate, three navs.
 *  A nav-group's members are instance doors, always inside. */
export function surfaceTops<T extends { name: string }>(tops: readonly T[], appMode: boolean): T[] {
  if (!appMode) return [...tops];
  return tops.filter((t) => t.name.startsWith(NAVGROUP_PREFIX) || inManagedAppSurface(navTargetFor(t.name, true)));
}

/** Where a nav item goes.
 *
 *  An instance has two doors: `/<name>` is the primary route and the canonical
 *  `/instances/<name>` is kept for old links. Only the second is inside the
 *  managed-app surface, so a locked app's nav has to hand out that one - the
 *  first is caught by the guard and bounced to the app home, which is the same
 *  page, one visible flinch later. That flinch, on every tap, was the one known
 *  seam in the yarn app. Both navs route through here. */
export function navTargetFor(name: string, appMode: boolean): string {
  if (name.startsWith(INSTANCE_PREFIX)) {
    const instance = name.slice(INSTANCE_PREFIX.length);
    return appMode ? `/instances/${instance}` : `/${instance}`;
  }
  return `/${name}`;
}

/** Where a TOP entry opens, whatever kind of top it is, or null for one that
 *  is only a label (a user heading). A nav group is not a page of its own
 *  name: it opens its first member's page. A surface that built the link from
 *  the name itself sent "Filament" to /__navgroup__filament, a route that does
 *  not exist, so every door asks here. */
export function topDoor(
  name: string,
  groups: ReadonlyMap<string, { members: ReadonlyArray<{ name: string }> }>,
  appMode: boolean,
): string | null {
  if (name.startsWith(HEADING_PREFIX) || name.startsWith("__group__")) return null;
  if (name.startsWith(NAVGROUP_PREFIX)) {
    const first = groups.get(name)?.members[0];
    return first ? navTargetFor(first.name, appMode) : null;
  }
  return navTargetFor(name, appMode);
}

export interface NavModules {
  /** Top-level modules the user sees — ordered + with per-device hidden
   *  entries removed. */
  tops: OrgModuleListItem[];
  /** Every candidate top-level entry (ordered) INCLUDING ones the user
   *  has hidden — the navbar customize control needs the full set so it
   *  can offer to re-show them. */
  allTops: OrgModuleListItem[];
  /** Names the user has hidden from their nav (per-device). */
  hiddenNames: Set<string>;
  /** Entries the user pinned to the "more" overflow (always folded). */
  overflowNames: Set<string>;
  /** Rows the person moved to the other side of a grown sidebar: their
   *  choice over the manifest's default (nav-groups.ts). */
  placement: Readonly<Record<string, NavPlacement>>;
  /** parentModuleName → its enabled specialisation children
   *  (either real Pillar-E modules OR installed lens bundles
   *  rendered as synthetic module items), hidden ones removed. */
  childrenByParent: Map<string, OrgModuleListItem[]>;
  /** The same, INCLUDING hidden children: what a show/hide list offers. */
  allChildrenByParent: Map<string, OrgModuleListItem[]>;
  /** `__navgroup__<key>` → the joined sibling instances (and their shared
   *  stem label) that render as one connected navbar element. The members are
   *  pulled OUT of `tops`/`allTops` and replaced by the group entry, so the
   *  renderer special-cases the group name and reads its members here. */
  instanceGroups: Map<string, { label: string; members: OrgModuleListItem[] }>;
  /** The same, INCLUDING hidden members. */
  allInstanceGroups: Map<string, { label: string; members: OrgModuleListItem[] }>;
  /** Every enabled module name (including `core-*`). Lets the nav gate
   *  hardcoded affordances like the scan link on their module being on
   *  — a blank slate shows only what the user has turned on. */
  enabledNames: Set<string>;
  /** The row keys that are DOORS (navDoorsOf): Locations, the Scan Inbox.
   *  The grown sidebar files these under tools rather than collections. */
  doorNames: Set<string>;
  isLoading: boolean;
}

/** A nav entry a module declares (manifest `nav`), keyed by its route's first
 *  segment so per-device hide/reorder and the routers agree on the token. */
export interface NavDoor {
  key: string;
  label: string;
  icon: string | null;
  overrideKey: string | null;
  fromModule: string;
}

/** The rule that keeps a fresh workspace's nav to the places people go.
 *
 *  A module that declares `nav` is offering a DOOR (a browse page), not a
 *  collection the person chose to keep. Before 2026-09 every door rendered as
 *  a top-level peer of Inventory and Yarn, so a brand-new workspace showed
 *  seven rows leading to seven empty pages. For a day they folded under one
 *  "more" row; then the owner looked at the eight and named the two he opens:
 *  Locations and the Scan Inbox. So a door is a ROW only when its module says
 *  `primary: true`; every other declared door is search-only (routable,
 *  in the feature index, reached from inside records). The nav of a fresh
 *  workspace is Home, its collections, and those two. Pure, so the
 *  consequence can be tested without a navbar. */
export function navDoorsOf(
  enabled: ReadonlyArray<{ name: string; nav?: { label: string; route: string; icon?: string | null; overrideKey?: string | null; primary?: boolean | null } | null }>,
  /** Doors this person pinned to their sidebar (setInSidebar): a row too. */
  pinned: ReadonlySet<string> = new Set(),
): NavDoor[] {
  const doors: NavDoor[] = [];
  for (const m of enabled) {
    const nav = m.nav;
    if (!nav) continue;
    const key = nav.route.replace(/^\//, "").split("/")[0] || m.name;
    if (!nav.primary && !pinned.has(key) && !pinned.has(m.name)) continue;
    if (doors.some((d) => d.key === key)) continue;
    doors.push({ key, label: nav.label, icon: nav.icon ?? null, overrideKey: nav.overrideKey ?? null, fromModule: m.name });
  }
  return doors;
}

/** A multi-instance module's auto-created default instance is the module's own
 *  top-level nav entry. Once the workspace has NAMED instances, an EMPTY default
 *  is clutter the user never created — so hide the module's entry when it has a
 *  named instance AND its default holds 0 items. count === null (module reports
 *  no count) or > 0 → keep it (never hide live data). Pure for testability.
 *
 *  `nestedUnder` names the modules a named instance has opted to nest under
 *  (presents_as_top_level:false). That entry is the instance's only door in
 *  the nav, so it stays however empty its default is: hiding it took the
 *  nested instance out of the nav altogether. */
export function defaultModuleEntriesToHide(
  instances: ModuleInstance[],
  nestedUnder: ReadonlySet<string> = new Set(),
): Set<string> {
  const byModule = new Map<string, ModuleInstance[]>();
  for (const inst of instances) {
    const arr = byModule.get(inst.module_name) ?? [];
    arr.push(inst);
    byModule.set(inst.module_name, arr);
  }
  const hide = new Set<string>();
  for (const [moduleName, insts] of byModule) {
    const def = insts.find((i) => i.is_default);
    const hasNamed = insts.some((i) => !i.is_default);
    if (hasNamed && def && holdsNothing(def) && !nestedUnder.has(moduleName)) hide.add(moduleName);
  }
  return hide;
}

/** The module a row nests under: its first dependency, when that one can have a
 *  row here. A module that needs a platform module (the activity log, files)
 *  has nothing to nest under, and nested anyway it was in no menu at all: that
 *  is how Purchases and Sales left every nav. */
export function navParentOf(m: { dependencies: readonly string[] }, withRow: ReadonlySet<string>): string | null {
  const first = m.dependencies[0];
  return first && withRow.has(first) ? first : null;
}

/** Order the top-level nav rows.
 *
 *  Precedence: (1) the per-device reorder (localStorage), then (2) the org-wide
 *  `nav_order` from Configuration → Presentation, then (3) the order the
 *  product starts with, then (4) alphabetical.
 *
 *  A user-defined HEADING has none of those: it did not exist when the device
 *  order was saved, so it lost every comparison and landed at the very bottom —
 *  ask Cobb to put Spices and Tea under Kitchen and both sections vanish from
 *  where you were looking and reappear at the end of the navbar. So a heading
 *  borrows the slot of the member that sorted FIRST, which is the same rule
 *  instance groups already follow (collapseNavGroups: "the group lands at its
 *  first member's slot"). Pure, so the rule can be tested without a navbar.
 */
export function orderTops<T extends { name: string; navOrder?: number | null }>(
  rawTops: readonly T[],
  deviceOrder: readonly string[],
  headingMembers: ReadonlyMap<string, string[]>,
  productOrder: readonly string[] = productNavigation.order,
): T[] {
  const started = new Map(productOrder.map((n, i) => [n, i] as const));
  const pos = new Map(deviceOrder.map((n, i) => [n, i] as const));
  const byName = new Map(rawTops.map((t) => [t.name, t] as const));
  /** (device slot, org nav_order, product slot, name) — compared in that order. */
  type Key = [number | null, number | null, number | null, string];
  const keyOf = (name: string, navOrder: number | null): Key => [
    pos.has(name) ? pos.get(name)! : null,
    navOrder,
    started.get(name) ?? null,
    name,
  ];
  const cmp = (a: Key, b: Key): number => {
    if (a[0] !== null && b[0] !== null && a[0] !== b[0]) return a[0] - b[0];
    if (a[0] !== null && b[0] === null) return -1;
    if (b[0] !== null && a[0] === null) return 1;
    if (a[1] !== null && b[1] !== null && a[1] !== b[1]) return a[1] - b[1];
    if (a[1] !== null && b[1] === null) return -1;
    if (b[1] !== null && a[1] === null) return 1;
    if (a[2] !== null && b[2] !== null && a[2] !== b[2]) return a[2] - b[2];
    if (a[2] !== null && b[2] === null) return -1;
    if (b[2] !== null && a[2] === null) return 1;
    return compareNames(a[3], b[3]);
  };
  const keys = new Map<string, Key>();
  for (const t of rawTops) {
    const members = headingMembers.get(t.name);
    if (members?.length) {
      // The heading sorts where its best-placed member would have.
      let best: Key | null = null;
      for (const m of members) {
        const k = keyOf(m, byName.get(m)?.navOrder ?? null);
        if (!best || cmp(k, best) < 0) best = k;
      }
      // Keep the heading's own name as the last tiebreak so two headings whose
      // members tie are still ordered deterministically.
      keys.set(t.name, best ? [...best] : keyOf(t.name, t.navOrder ?? null));
      continue;
    }
    keys.set(t.name, keyOf(t.name, t.navOrder ?? null));
  }
  return [...rawTops].sort((a, b) => cmp(keys.get(a.name)!, keys.get(b.name)!));
}

/** A nav group made of a type collection and the collection of its things
 *  (a child whose `parent` is the other member) is one entry: the type
 *  collection, relabelled with the group's name, and the child drops out of
 *  the nav. A parent stays grouped when another sibling collection remains
 *  (such as vendors); a family alone becomes a direct entry. Returns a copy. */
export function foldTypeFamilies(
  rawTops: OrgModuleListItem[],
  groupOf: Map<string, { key: string; label: string }>,
  parentOf: ReadonlyMap<string, string>,
): OrgModuleListItem[] {
  const present = new Set(rawTops.map((t) => t.name));
  const drop = new Set<string>();
  const relabel = new Map<string, string>();
  for (const [child, parent] of parentOf) {
    const cg = groupOf.get(child);
    const pg = groupOf.get(parent);
    if (!present.has(child) || !present.has(parent) || !cg || !pg || cg.key !== pg.key) continue;
    drop.add(child);
    relabel.set(parent, pg.label);
  }
  for (const n of drop) groupOf.delete(n);
  for (const n of relabel.keys()) {
    const key = groupOf.get(n)!.key;
    if (![...groupOf].some(([other, g]) => other !== n && present.has(other) && !drop.has(other) && g.key === key)) groupOf.delete(n);
  }
  return rawTops.filter((t) => !drop.has(t.name)).map((t) => (relabel.has(t.name) ? { ...t, displayName: relabel.get(t.name)! } : t));
}

/** Collapse sibling instance tops that share a `nav_group` key into one
 *  synthetic `__navgroup__<key>` entry (the connected stem+segments element),
 *  preserving order — the group lands at its FIRST member's slot. Only groups
 *  with ≥2 present members collapse; a lone member stays a normal top (nothing
 *  to connect it to). `groupOf` maps a top's `name` → its `{key,label}`. Pure
 *  for testability. */
export function collapseNavGroups(
  rawTops: OrgModuleListItem[],
  groupOf: Map<string, { key: string; label: string }>,
): { tops: OrgModuleListItem[]; groups: Map<string, { label: string; members: OrgModuleListItem[] }> } {
  const groups = new Map<string, { label: string; members: OrgModuleListItem[] }>();
  // Return a COPY, never the input array by reference: the caller does
  // `rawTops.length = 0; rawTops.push(...groupedTops)` to refill the const
  // `rawTops` in place. If we returned `rawTops` itself, `groupedTops` would
  // alias it, the `.length = 0` would empty the very array being spread back,
  // and the nav would silently go EMPTY for every workspace whose instances
  // carry no `nav_group` (managed apps, fresh workspaces) — the grouped path
  // below already builds a fresh `collapsed` array, which is why this only bit
  // the un-grouped case.
  if (groupOf.size === 0) return { tops: [...rawTops], groups };
  const membersByKey = new Map<string, OrgModuleListItem[]>();
  const labelByKey = new Map<string, string>();
  for (const t of rawTops) {
    const g = groupOf.get(t.name);
    if (!g) continue;
    if (!membersByKey.has(g.key)) membersByKey.set(g.key, []);
    membersByKey.get(g.key)!.push(t);
    labelByKey.set(g.key, g.label);
  }
  const collapsed: OrgModuleListItem[] = [];
  const insertedKey = new Set<string>();
  for (const t of rawTops) {
    const g = groupOf.get(t.name);
    const members = g ? membersByKey.get(g.key) ?? [] : [];
    if (g && members.length >= 2 && members.length <= 3) {
      if (!insertedKey.has(g.key)) {
        insertedKey.add(g.key);
        const groupName = `${NAVGROUP_PREFIX}${g.key}`;
        groups.set(groupName, { label: labelByKey.get(g.key)!, members });
        collapsed.push({
          name: groupName,
          version: "0.1.0",
          displayName: labelByKey.get(g.key)!,
          description: "Instance group",
          icon: null,
          headerAction: null,
          dependencies: [],
          contributes: { fieldDefs: 0, wires: 0 },
          enabled: true,
          enabled_version: "0.1.0",
          enabled_at: "",
        });
      }
      // individual member folded into the group — dropped from tops
    } else {
      collapsed.push(t);
    }
  }
  return { tops: collapsed, groups };
}

/** Drop a group's stem from a member label so its segment reads short:
 *  ("Filament", "Filament Types") → "Types"; ("Filament", "Spools") → "Spools".
 *  Case-insensitive prefix match on a word boundary; no match → full label. */
export function stripNavStem(label: string, stem: string): string {
  if (label.toLowerCase().startsWith(stem.toLowerCase() + " ")) {
    return label.slice(stem.length).trimStart();
  }
  return label;
}

export function useNavModules(activeSlug: string): NavModules {
  const modules = useQuery({
    queryKey: ["org-modules", activeSlug],
    queryFn: () => api.orgModules(activeSlug),
    enabled: !!activeSlug,
    staleTime: 30_000,
  });
  // Installed bundles with provides_lens contribute lens children
  // alongside real Pillar-E modules. Cheap because the existing
  // /bundles GET already returns the manifest blob.
  const featured = useFeaturedBundles({ when: "idle" });
  const bundles = useQuery({
    queryKey: ["bundles", activeSlug],
    queryFn: () => api.listBundles(activeSlug),
    enabled: !!activeSlug && mayRead(`/orgs/${activeSlug}/bundles`),
    staleTime: 30_000,
  });
  // Workspace presentation overrides + non-default instances. The
  // overrides change how each nav row renders (label / icon / hidden
  // / order); non-default instances add new top-level entries.
  const overrides = useQuery({
    queryKey: ["entity-kind-overrides", activeSlug],
    queryFn: () => api.listOverrides(activeSlug),
    enabled: !!activeSlug,
    staleTime: 30_000,
  });
  const instances = useQuery({
    queryKey: ["instances", activeSlug],
    queryFn: () => api.listInstances(activeSlug),
    enabled: !!activeSlug,
    staleTime: 30_000,
  });
  // User-defined headings (#2b) — group nav entries under custom
  // dropdowns. Org-wide; folded into childrenByParent below.
  const headings = useQuery({
    queryKey: ["nav-headings", activeSlug],
    queryFn: () => api.listNavHeadings(activeSlug),
    enabled: !!activeSlug,
    staleTime: 30_000,
  });

  // Re-read persisted nav order + hidden set whenever they change.
  const [navOrder, setNavOrder] = useState<string[]>(() => readNavOrder(activeSlug));
  const [navHidden, setNavHidden] = useState<string[]>(() => readNavHidden(activeSlug));
  const [navOverflow, setNavOverflow] = useState<string[]>(() => readNavOverflow(activeSlug));
  const [navPinned, setNavPinned] = useState<string[]>(() => readNavPinned(activeSlug));
  const [placement, setPlacement] = useState<Record<string, NavPlacement>>(() => readNavPlacement(activeSlug));
  const [rowPrefs, setRowPrefs] = useState(() => readNavRows(activeSlug));
  useEffect(() => {
    function reload() {
      setNavOrder(readNavOrder(activeSlug));
      setNavHidden(readNavHidden(activeSlug));
      setNavOverflow(readNavOverflow(activeSlug));
      setNavPinned(readNavPinned(activeSlug));
      setPlacement(readNavPlacement(activeSlug));
      setRowPrefs(readNavRows(activeSlug));
    }
    reload();
    window.addEventListener("cobblr:nav-order-changed", reload);
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener("cobblr:nav-order-changed", reload);
      window.removeEventListener("storage", reload);
    };
  }, [activeSlug]);

  const items = modules.data?.items ?? [];
  const enabled = items.filter((m) => m.enabled);
  const enabledNames = new Set(enabled.map((m) => m.name));

  // Build a lookup of overrides keyed by `<target_kind>:<target_id>`
  // so apply-overrides below is O(1) per entry.
  const overridesByKey = new Map<string, EntityKindOverride>();
  for (const o of overrides.data?.items ?? []) {
    overridesByKey.set(`${o.target_kind}:${o.target_id}`, o);
  }
  function applyEntityKindOverride<T extends { name: string; displayName: string }>(m: T): T & { hidden: boolean; navOrder: number | null; groupLabel: string | null } {
    // Apply override for the module's default entity kind (e.g.,
    // assets:asset for assets module). Entity-kind override applies
    // to the kind ID; the module name -> kind ID mapping is one-of
    // (`<module>:<entity>`) but we don't know the entity name here,
    // so fall back to overriding by instance:<module>:<module> for
    // default instances.
    const o = overridesByKey.get(`instance:${m.name}:${m.name}`);
    const privateDefault = instances.data?.items.some((instance) => instance.module_name === m.name && instance.is_default && instance.is_private);
    const displayName = `${o?.display_label ?? m.displayName}${privateDefault ? " · 🔒 Private" : ""}`;
    if (!o) return { ...m, displayName, hidden: false, navOrder: null, groupLabel: null };
    return {
      ...m,
      displayName,
      hidden: o.hidden,
      navOrder: o.nav_order,
      // Custom heading for this module's specialisations/instances
      // dropdown (ModuleGroupChip reads it; falls back to the default
      // "<module> specialisations").
      groupLabel: (o.config?.group_label as string | undefined) ?? null,
    };
  }
  // Hide platform-utility modules from the top-level nav. They have
  // routes + pages, but those live under /configuration (and as
  // inline UI like EntityAttachments / SearchBar) — not as peer-
  // level entries alongside "machines" or "inventory". A name
  // starting with `core-` is by convention a foundational /
  // utility module; user-facing modules don't use that prefix. We also exclude
  // band:"foundational" by manifest — operator plumbing like a hosted cloud
  // overlay isn't core-prefixed but is still not a user-facing nav noun.
  const userFacing = enabled.filter(
    (m) => !m.name.startsWith("core-") && m.band !== "foundational" && !m.integration,
  );
  // Hide a multi-instance module's own entry when its auto-created default
  // instance is empty and the workspace has named instances (see helper).
  const nestedUnder = new Set(
    // registry-filter-ok: names the modules a named instance nests under, only to KEEP their entries; nothing is dropped from the list
    (instances.data?.items ?? [])
      .filter((i) => !i.is_default && overridesByKey.get(`instance:${i.module_name}:${i.instance_name}`)?.config?.presents_as_top_level === false)
      .map((i) => i.module_name),
  );
  const pinned = new Set(navPinned);
  // A module this person pinned keeps its own row even when its named
  // collections would otherwise stand in for it.
  const hideDefaultModules = new Set([...defaultModuleEntriesToHide(instances.data?.items ?? [], nestedUnder)].filter((n) => !pinned.has(n)));
  // A row the workspace hid still takes what nests under it with it.
  const withRow = new Set(userFacing.map((m) => m.name).filter((n) => !hideDefaultModules.has(n)));
  const childrenByParent = new Map<string, OrgModuleListItem[]>();
  const rawTops: OrgModuleListItem[] = [];
  for (const m of userFacing) {
    if (hideDefaultModules.has(m.name)) continue;
    const withOverride = applyEntityKindOverride(m);
    if (withOverride.hidden) continue;
    const parent = navParentOf(m, withRow);
    if (parent) {
      const arr = childrenByParent.get(parent) ?? [];
      arr.push(withOverride);
      childrenByParent.set(parent, arr);
    } else {
      rawTops.push(withOverride);
    }
  }

  // DECLARED nav entries (manifest `nav`). A module can be foundational — or
  // `core-`-prefixed — AND still be something you browse daily: locations,
  // files, tags, saved views, the scan inbox, the maintenance log. The core-*
  // rule above hides all of them, so such a module had nowhere to go except
  // /configuration. That is how the settings area became the dumping ground for
  // data browsers, and how Locations ended up reachable at two URLs with the
  // settings shell wrapped around one of them.
  //
  // This used to be two hardcoded blocks right here (core-scan, core-locations),
  // so the NEXT such module needed a change in the host to be reachable at all.
  // It is a manifest field now: a module declares its own nav noun and route.
  // See docs/design-decisions/configuration-revamp.md.
  //
  // Only a PRIMARY door becomes a row (navDoorsOf); the rest are search-only.
  // docs/design-decisions/nav-collapse.md.
  //
  // displayName honours the ORG-WIDE Presentation rename when the manifest names
  // an `overrideKey`, so a workspace calling locations "Rooms" gets that on every
  // device rather than as a per-browser tweak.
  const displayNameOf = new Map(enabled.map((m) => [m.name, m.displayName] as const));
  for (const door of navDoorsOf(enabled, pinned)) {
    const key = door.key;
    if (rawTops.some((t) => t.name === key)) continue;
    const o = overridesByKey.get(`instance:${key}:${key}`);
    if (o?.hidden) continue;
    const renamed = door.overrideKey
      ? overridesByKey.get(door.overrideKey)?.display_label
      : undefined;
    rawTops.push({
      name: key,
      version: "0.1.0",
      displayName: renamed ?? o?.display_label ?? door.label,
      description: door.fromModule ? `${door.label}, from ${displayNameOf.get(door.fromModule) ?? door.fromModule}` : door.label,
      icon: o?.icon ?? door.icon ?? null,
      headerAction: null,
      dependencies: [],
      contributes: { fieldDefs: 0, wires: 0 },
      enabled: true,
      enabled_version: "0.1.0",
      enabled_at: "",
    });
  }

  // A non-default instance is a SEPARATE TOP-LEVEL domain by default — per
  // instances.md it's "a new top-level thing to the user, never mixed." So it
  // gets its OWN top-level nav heading ("Pantry"), no dropdown, no trace of the
  // source module's name. The workshop "inventory → types of parts" shape
  // (Screws / Printer-parts nested under inventory, from c050605) is now an
  // OPT-IN per-instance choice: set `config.presents_as_top_level = false` on
  // the instance's presentation override and it nests as a dropdown child of its
  // module instead. (Lenses — sub-categories within a domain — always nest.)
  // The default instance (instance_name == module_name) is the module's own
  // entry, so it's skipped here.
  for (const inst of instances.data?.items ?? []) {
    if (inst.is_default) continue;
    const key = `instance:${inst.module_name}:${inst.instance_name}`;
    const o = overridesByKey.get(key);
    if (o?.hidden) continue;
    const display = o?.display_label ?? inst.display_name;
    const synth: OrgModuleListItem & { _instance?: ModuleInstance; navOrder?: number | null } = {
      name: `__instance__${inst.instance_name}`,
      version: "0.1.0",
      displayName: inst.is_private ? `${display} · 🔒 Private` : display,
      description: `Instance of ${inst.module_name}`,
      icon: o?.icon ?? null,
      headerAction: null,
      dependencies: [],
      contributes: { fieldDefs: 0, wires: 0 },
      enabled: true,
      enabled_version: "0.1.0",
      enabled_at: inst.created_at,
      _instance: inst,
      // Honour the override's nav_order so an app (or the user) can order
      // instance tops — module tops already pick this up via
      // applyEntityKindOverride; instance synths were missing it, so they only
      // ever sorted alphabetically (Designs before Yarn). The allTops sort
      // reads `.navOrder`.
      navOrder: o?.nav_order ?? null,
    };
    // Top-level unless the override explicitly opts into nesting.
    const nestUnderModule =
      o?.config?.presents_as_top_level === false &&
      enabledNames.has(inst.module_name) &&
      !inst.module_name.startsWith("core-");
    if (nestUnderModule) {
      const arr = childrenByParent.get(inst.module_name) ?? [];
      arr.push(synth);
      childrenByParent.set(inst.module_name, arr);
    } else {
      rawTops.push(synth);
    }
  }
  // Lens bundles → synthetic OrgModuleListItem entries under the
  // module that owns their entity_kind. entity_kind "machines:machine"
  // → parent module "machines"; the part before ':' is the module
  // name by convention.
  for (const b of bundles.data?.items ?? []) {
    const lens = b.manifest?.provides_lens;
    if (!lens) continue;
    const parent = lens.entity_kind.split(":")[0];
    if (!parent || !enabledNames.has(parent)) continue;
    const synth: OrgModuleListItem = {
      name: lens.name,
      version: b.version,
      displayName: lens.display_name,
      description: b.description ?? "",
      icon: null,
      headerAction: null,
      dependencies: [parent],
      contributes: { fieldDefs: b.manifest?.field_defs?.length ?? 0, wires: 0 },
      enabled: true,
      enabled_version: b.version,
      enabled_at: b.installed_at,
    };
    const arr = childrenByParent.get(parent) ?? [];
    arr.push(synth);
    childrenByParent.set(parent, arr);
  }

  // Instance NAV-GROUPS: instances a bundle joined under one `nav_group.key`
  // (e.g. Filament Types + Spools) collapse into ONE connected navbar element
  // — a quiet stem + each member as a segment. Generic + presentational: read
  // the group off each instance's presentation override (`config.nav_group`),
  // gather the synthetic instance tops that share a key, and replace them in
  // rawTops with a single `__navgroup__<key>` entry at the first member's slot.
  // Only groups with ≥2 present members collapse; a lone member stays a normal
  // top (nothing to connect it to).
  const groupOf = new Map<string, { key: string; label: string }>(); // topName → group
  for (const inst of instances.data?.items ?? []) {
    if (inst.is_default) continue;
    const o = overridesByKey.get(`instance:${inst.module_name}:${inst.instance_name}`);
    const ng = o?.config?.nav_group as { key?: string; label?: string } | undefined;
    if (ng?.key && ng?.label) {
      groupOf.set(`${INSTANCE_PREFIX}${inst.instance_name}`, { key: ng.key, label: ng.label });
    }
  }
  // A type collection and the collection of things of that type (Filament
  // Types + Spools) are ONE entry, named for the group and opening the type
  // collection's page, where each type shows its things as rows. The child
  // collection stays reachable from that page, not the nav.
  const parentOf = new Map<string, string>();
  for (const inst of instances.data?.items ?? []) {
    const p = overridesByKey.get(`instance:${inst.module_name}:${inst.instance_name}`)?.config?.parent as { instance?: string } | undefined;
    if (p?.instance) parentOf.set(`${INSTANCE_PREFIX}${inst.instance_name}`, `${INSTANCE_PREFIX}${p.instance}`);
  }
  const folded = foldTypeFamilies(rawTops, groupOf, parentOf);
  rawTops.length = 0;
  rawTops.push(...folded);
  const offers = new Map<string, NavSplitRow>();
  for (const b of bundles.data?.items ?? []) {
    const embedded = featured?.find((f) => f.manifest.id === b.external_id)?.manifest;
    const manifest = b.manifest;
    const declarations = [...(manifest?.provides_instances ?? []), ...(manifest?.features ?? []).flatMap((f) => f.provides_instances ?? []), ...(embedded?.provides_instances ?? []), ...(embedded?.features ?? []).flatMap((f) => f.provides_instances ?? [])];
    for (const inst of declarations) {
      if (!inst.nav_group) continue;
      const { key, label } = inst.nav_group;
      const row = offers.get(key) ?? { key, label, members: [] };
      const name = `${INSTANCE_PREFIX}${inst.instance_name}`;
      if (!row.members.includes(name)) row.members.push(name);
      offers.set(key, row);
    }
  }
  const available = rawTops.map((t) => t.name);
  const moved = [...navOrder, ...Object.keys(placement), ...rawTops.filter((t) => (t as { navOrder?: number | null }).navOrder != null).map((t) => t.name), ...(headings.data?.items ?? []).flatMap((h) => h.members.map((m) => m.target_kind === "instance" ? `${INSTANCE_PREFIX}${m.target_id}` : m.target_id))];
  const offerKey = JSON.stringify([...offers.values()]);
  const availableKey = JSON.stringify(available);
  const movedKey = JSON.stringify(moved);
  useEffect(() => {
    // A bundle installed without a manifest of its own is read from the
    // featured table, which loads after the page settles: wait for it then,
    // or the reconcile would act on a partial list. A bundle that carries its
    // manifest needs nothing more.
    const needsFeatured = (bundles.data?.items ?? []).some((b) => !b.manifest);
    if (!instances.data || !overrides.data || !headings.data || !bundles.data || (needsFeatured && !featured)) return;
    reconcileNavRows(activeSlug, JSON.parse(offerKey), JSON.parse(availableKey), JSON.parse(movedKey));
  }, [activeSlug, offerKey, availableKey, movedKey, instances.data, overrides.data, headings.data, bundles.data, featured]);
  for (const name of rowPrefs.separated) groupOf.delete(name);
  for (const row of rowPrefs.rows) for (const name of row.members) groupOf.set(name, { key: row.key, label: row.label });
  const { tops: groupedTops, groups: instanceGroups } = collapseNavGroups(rawTops, groupOf);
  rawTops.length = 0;
  rawTops.push(...groupedTops);

  // Fold user-defined headings (#2b): each heading becomes a synthetic
  // top-level GROUP; its members move out of their default position
  // (top row / under-module) into the heading's dropdown. Instance
  // members move from their module's children; module members move from
  // the top row (their own instance-children flatten in alongside, so
  // nothing is orphaned). The HEADING_PREFIX marks a label-only group
  // (no page of its own).
  // A heading's member names, so the sort can give it their slot rather than
  // dropping it at the end of the navbar.
  const headingMembers = new Map<string, string[]>();
  for (const h of headings.data?.items ?? []) {
    const hkey = `${HEADING_PREFIX}${h.id}`;
    const hkids: OrgModuleListItem[] = [];
    for (const mem of h.members) {
      if (mem.target_kind === "instance") {
        const childName = `__instance__${mem.target_id}`;
        // Instances are top-level rows now — pull from rawTops first; fall back
        // to a parent's children for any legacy still-nested instance.
        const ti = rawTops.findIndex((t) => t.name === childName);
        if (ti >= 0) {
          hkids.push(rawTops[ti]!);
          rawTops.splice(ti, 1);
        } else {
          for (const [parent, arr] of childrenByParent) {
            const idx = arr.findIndex((c) => c.name === childName);
            if (idx >= 0) {
              hkids.push(arr[idx]!);
              arr.splice(idx, 1);
              childrenByParent.set(parent, arr);
              break;
            }
          }
        }
      } else {
        const idx = rawTops.findIndex((t) => t.name === mem.target_id);
        if (idx >= 0) {
          hkids.push(rawTops[idx]!);
          rawTops.splice(idx, 1);
          const sub = childrenByParent.get(mem.target_id);
          if (sub && sub.length) {
            hkids.push(...sub);
            childrenByParent.delete(mem.target_id);
          }
        }
      }
    }
    if (hkids.length > 0) {
      childrenByParent.set(hkey, hkids);
      headingMembers.set(hkey, hkids.map((k) => k.name));
      rawTops.push({
        name: hkey,
        version: "0.1.0",
        displayName: h.name,
        description: "Heading",
        icon: h.icon,
        headerAction: null,
        dependencies: [],
        contributes: { fieldDefs: 0, wires: 0 },
        enabled: true,
        enabled_version: "0.1.0",
        enabled_at: "",
      });
    }
  }

  // A GROUP'S CHILDREN ARE ORDERED TOO, by the same saved per-device order the
  // tops use. They were pushed in discovery order and never sorted, so dragging
  // one within its parent had nothing to write to: the order was not a fact the
  // nav read (reported 2026-09-04, "I just wanted to rearrange Groceries within
  // the parent block"). applyNavOrder leaves anything unnamed where it was, so a
  // workspace that never dragged sees exactly what it saw before.
  //
  // THIS MUST RUN LAST, after the heading pass above. A heading's children are
  // not assembled until then - they are moved OUT of rawTops and their module's
  // children into `childrenByParent[__heading__…]` - so sorting any earlier
  // sorts the lists a heading is about to replace and leaves the heading's own
  // in discovery order. Which is precisely the case that was reported.
  for (const [parent, arr] of childrenByParent) {
    childrenByParent.set(parent, applyNavOrder(arr, navOrder));
  }
  // And the THIRD kind of child: a bundle nav-group's members (Kitchen: Spices,
  // Tea, Groceries). collapseNavGroups gathers them in discovery order and
  // nothing above touches them, so the sort that fixed headings and module
  // children left this list exactly as it was. The drop wrote the new order;
  // the render never read it ("I can hold down to start the drag, but then it
  // never lands in the new position", 2026-09-08). Same rule, same function.
  orderGroupMembers(instanceGroups, navOrder);

  // The memo key must include the override-mutable presentation fields —
  // display label, icon, and the specialisations group label — not just
  // the names. Overrides resolve asynchronously; keying on names alone
  // returns the stale pre-override array when they arrive after the first
  // render (a rename / re-icon / heading edit then silently no-ops until
  // a name changes). Including the content makes it deterministic.
  const rawTopsKey = rawTops
    .map((t) => {
      const x = t as OrgModuleListItem & { groupLabel?: string | null; navOrder?: number | null };
      return `${x.name}\x01${x.displayName}\x01${x.icon ?? ""}\x01${x.groupLabel ?? ""}${x.navOrder ?? ""}`;
    })
    .join("|");
  // Order + heading placement live in orderTops (pure, tested).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const allTops = useMemo(
    () => orderTops(rawTops, navOrder, headingMembers),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawTopsKey, navOrder.join("|"), [...headingMembers.keys()].join("|")],
  );
  const hiddenNames = new Set(navHidden);
  const overflowNames = new Set(navOverflow);
  const shown = withoutHidden(allTops, childrenByParent, instanceGroups, hiddenNames);
  // The doors the manifests make rows of: the default tools. A door this
  // person pinned is a row they chose, and sits with the collections unless
  // they move it.
  const doorNames = new Set(navDoorsOf(enabled).map((d) => d.key));

  return {
    tops: shown.tops,
    allTops,
    hiddenNames,
    overflowNames,
    placement,
    childrenByParent: shown.childrenByParent,
    allChildrenByParent: childrenByParent,
    instanceGroups: shown.instanceGroups,
    allInstanceGroups: instanceGroups,
    enabledNames,
    doorNames,
    isLoading: modules.isLoading || bundles.isLoading,
  };
}

/** What the navs draw once the per-device hidden set is applied, at EVERY
 *  level: a hidden top goes, and so does a hidden app under a heading, under
 *  its module, or inside a bundle's group. A heading or group left with no
 *  member goes too, rather than drawing an empty label. Hiding used to reach
 *  the top row only, so an app under a bundle's heading could never be hidden
 *  (#4143). Pure, so the rule is tested without rendering the hook. */
export function withoutHidden<T extends { name: string }>(
  allTops: T[],
  childrenByParent: Map<string, T[]>,
  instanceGroups: Map<string, { label: string; members: T[] }>,
  hidden: Set<string>,
): { tops: T[]; childrenByParent: Map<string, T[]>; instanceGroups: Map<string, { label: string; members: T[] }> } {
  const kids = new Map<string, T[]>();
  for (const [parent, arr] of childrenByParent) kids.set(parent, arr.filter((c) => !hidden.has(c.name)));
  const groups = new Map<string, { label: string; members: T[] }>();
  for (const [key, g] of instanceGroups) groups.set(key, { ...g, members: g.members.filter((m) => !hidden.has(m.name)) });
  const tops = allTops.filter((t) => {
    if (hidden.has(t.name)) return false;
    if (t.name.startsWith(HEADING_PREFIX)) return (kids.get(t.name)?.length ?? 0) > 0;
    if (t.name.startsWith(NAVGROUP_PREFIX)) return (groups.get(t.name)?.members.length ?? 0) > 0;
    return true;
  });
  return { tops, childrenByParent: kids, instanceGroups: groups };
}

/** A saved nav order reaches a bundle nav-group's members, in place.
 *
 *  Exported so the rule is testable without rendering the hook: the class of
 *  bug here is a sort that exists and is never applied to one of the three
 *  kinds of child, and a test of applyNavOrder alone cannot see which lists
 *  it was wired to. */
export function orderGroupMembers<T extends { name: string }>(
  groups: Map<string, { label: string; members: T[] }>,
  navOrder: string[],
): void {
  for (const [name, g] of groups) {
    groups.set(name, { ...g, members: applyNavOrder(g.members, navOrder) });
  }
}

/** Whether a module's row is in this person's nav right now, as a top or
 *  under one. A count that rides on the row (Labels' queue, nav.count) needs
 *  no second row of its own while the row is there; when the person took the
 *  row out, the second row is the only place the count is. */
export function useNavHasRow(slug: string, name: string): boolean {
  const { tops, childrenByParent } = useNavModules(slug);
  return tops.some((t) => t.name === name) || [...childrenByParent.values()].some((kids) => kids.some((k) => k.name === name));
}
