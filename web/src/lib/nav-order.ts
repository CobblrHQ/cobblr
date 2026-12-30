// Persisted ordering of top-level modules in the workspace navbar.
// Stored in localStorage as a JSON array of module names. Modules
// not in the saved order fall to the end (so newly enabled modules
// appear at the end of the nav, not at random positions). Modules
// in the saved order but missing from the input list are ignored.
//
// localStorage was chosen over server storage so the rename / nav
// order is a per-device personalisation rather than an org-wide
// edit — different team members can re-order their own view. If
// org-wide nav order becomes a requirement, promote this to a row
// on org_modules with a `position` column and a PATCH endpoint.

import { compareNames } from "@cobblr/platform-contract/name-compare";
import { productNavigation } from "./product";
const KEY = (slug: string) => `cobblr:nav-order:${slug}`;

export type NavSplitRow = { key: string; label: string; members: string[] };
type NavRows = { rows: NavSplitRow[]; separated: string[]; reconciled: string[] };
const ROWKEY = (slug: string) => `cobblr:nav-rows:${slug}`;
export function readNavRows(slug: string): NavRows {
  try {
    const value = JSON.parse(localStorage.getItem(ROWKEY(slug)) ?? "null");
    if (value && Array.isArray(value.rows) && Array.isArray(value.separated) && Array.isArray(value.reconciled)) {
      return { rows: value.rows.filter((r: NavSplitRow) => typeof r.key === "string" && typeof r.label === "string" && Array.isArray(r.members) && r.members.length >= 2 && r.members.length <= 3 && r.members.every((m) => typeof m === "string")), separated: value.separated.filter((m: unknown) => typeof m === "string"), reconciled: value.reconciled.filter((m: unknown) => typeof m === "string") };
    }
  } catch { /* A damaged preference must not hide a collection. */ }
  return { rows: [], separated: [], reconciled: [] };
}
function writeNavRows(slug: string, value: NavRows): void {
  if (!slug) return;
  try {
    localStorage.setItem(ROWKEY(slug), JSON.stringify(value));
    window.dispatchEvent(new CustomEvent("cobblr:nav-order-changed", { detail: { slug } }));
  } catch { /* Disabled storage keeps the default view. */ }
}
export function joinNavRow(slug: string, row: NavSplitRow): void {
  const members = [...new Set(row.members)];
  if (members.length < 2 || members.length > 3) throw new Error("A navigation row holds two or three collections.");
  const prefs = readNavRows(slug);
  const displaced = prefs.rows.filter((r) => r.members.some((m) => members.includes(m)));
  writeNavRows(slug, {
    ...prefs,
    rows: [...prefs.rows.filter((r) => !displaced.includes(r)), { ...row, members }],
    separated: [...new Set([...prefs.separated, ...displaced.flatMap((r) => r.members), ...members])],
  });
}
export function splitNavRow(slug: string, members: string[]): void {
  const prefs = readNavRows(slug);
  const removed = prefs.rows.filter((r) => r.members.some((m) => members.includes(m)));
  writeNavRows(slug, { ...prefs, rows: prefs.rows.filter((r) => !removed.includes(r)), separated: [...new Set([...prefs.separated, ...members, ...removed.flatMap((r) => r.members)])] });
}
export function reconcileNavRows(slug: string, offers: NavSplitRow[], available: string[], moved: string[]): void {
  const prefs = readNavRows(slug);
  let changed = false;
  for (const row of offers) {
    if (prefs.reconciled.includes(row.key) || row.members.length < 2 || row.members.length > 3 || !row.members.every((m) => available.includes(m))) continue;
    prefs.reconciled.push(row.key);
    changed = true;
    if (row.members.some((m) => moved.includes(m) || prefs.separated.includes(m) || prefs.rows.some((r) => r.members.includes(m)))) {
      prefs.separated = [...new Set([...prefs.separated, ...row.members])];
    } else prefs.rows.push(row);
  }
  if (changed) writeNavRows(slug, prefs);
}

export function readNavOrder(slug: string): string[] {
  if (!slug) return [];
  try {
    const raw = localStorage.getItem(KEY(slug));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function writeNavOrder(slug: string, order: string[]) {
  if (!slug) return;
  try {
    localStorage.setItem(KEY(slug), JSON.stringify(order));
    // Same-tab listeners (the storage event only fires for *other*
    // tabs, so we emit our own bus event for the active tab too).
    window.dispatchEvent(new CustomEvent("cobblr:nav-order-changed", { detail: { slug } }));
  } catch {
    /* quota or disabled — silently keep default order */
  }
}

/** Apply saved order to a list, with unknown modules appended. */
export function applyNavOrder<T extends { name: string }>(items: T[], order: string[]): T[] {
  if (order.length === 0) return items;
  const pos = new Map<string, number>();
  order.forEach((name, i) => pos.set(name, i));
  return [...items].sort((a, b) => {
    const ai = pos.has(a.name) ? pos.get(a.name)! : Number.MAX_SAFE_INTEGER;
    const bi = pos.has(b.name) ? pos.get(b.name)! : Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return compareNames(a.name, b.name);
  });
}

// ── per-device hidden nav entries (the "enable flag") ────────────────
// A user hides nav entries they don't want cluttering their header
// (e.g. dev/sample modules) without disabling the module. Per-device
// like nav-order — a personal preference, not an org-wide edit. Layers
// on top of the org-wide `entity_kind_overrides.hidden` an admin can set.
// Until the first choice, the rows the product starts hidden.
const HKEY = (slug: string) => `cobblr:nav-hidden:${slug}`;

export function readNavHidden(slug: string): string[] {
  if (!slug) return [];
  try {
    const raw = localStorage.getItem(HKEY(slug));
    if (raw == null) return [...productNavigation.hidden];
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/** Private: every write goes through setInSidebar, so "in your sidebar" has
 *  one meaning (#4374). */
function writeNavHidden(slug: string, hidden: string[]) {
  if (!slug) return;
  try {
    localStorage.setItem(HKEY(slug), JSON.stringify(hidden));
    window.dispatchEvent(
      new CustomEvent("cobblr:nav-order-changed", { detail: { slug } }),
    );
  } catch {
    /* quota or disabled — silently keep all visible */
  }
}

// ── per-device PINNED entries ────────────────────────────────────────
// The rows a person ADDED: an app that is on but has no row of its own (a
// door like Files or Tags, a module whose own row gave way to its named
// collections). Without this the All apps page could take a row out of the
// sidebar and never put one in (#4374).
const PKEY = (slug: string) => `cobblr:nav-pinned:${slug}`;

export function readNavPinned(slug: string): string[] {
  if (!slug) return [];
  try {
    const raw = localStorage.getItem(PKEY(slug));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeNavPinned(slug: string, pinned: string[]) {
  if (!slug) return;
  try {
    localStorage.setItem(PKEY(slug), JSON.stringify(pinned));
    window.dispatchEvent(new CustomEvent("cobblr:nav-order-changed", { detail: { slug } }));
  } catch {
    /* quota or disabled — the row keeps its default */
  }
}

/** THE one way an entry goes into or out of this sidebar, whichever surface
 *  asks: the All apps page's pin, the sidebar's own customise list, "put it
 *  back". `names` are every name the row answers to (its nav key and its
 *  module's name); the first is the one written. In: no longer hidden, and
 *  pinned, so an app with no row by default gets one. Out: no longer pinned,
 *  and hidden, so a row it has by default goes too. Two copies of this rule
 *  would disagree about what "in your sidebar" means. */
export function setInSidebar(slug: string, names: readonly string[], inSidebar: boolean): void {
  const first = names[0];
  if (!slug || !first) return;
  const others = (list: string[]) => list.filter((n) => !names.includes(n));
  if (inSidebar) {
    writeNavHidden(slug, others(readNavHidden(slug)));
    writeNavPinned(slug, [...others(readNavPinned(slug)), first]);
  } else {
    writeNavPinned(slug, others(readNavPinned(slug)));
    writeNavHidden(slug, [...others(readNavHidden(slug)), first]);
  }
}

/** What this sidebar holds and leaves out, to put back exactly (an Undo). */
export function sidebarSnapshot(slug: string): { hidden: string[]; pinned: string[] } {
  return { hidden: readNavHidden(slug), pinned: readNavPinned(slug) };
}
export function restoreSidebar(slug: string, snap: { hidden: string[]; pinned: string[] }): void {
  writeNavHidden(slug, snap.hidden);
  writeNavPinned(slug, snap.pinned);
}

/** Hide or show one entry; true when it is hidden now. Surfaces call it
 *  through useToggleNavHidden (lib/moreApps.ts), which says where it went. */
export function toggleNavHidden(slug: string, name: string): boolean {
  const hide = !readNavHidden(slug).includes(name);
  setInSidebar(slug, [name], !hide);
  return hide;
}

// ── per-device GROUP placement ───────────────────────────────────────
// Which side of a grown sidebar a row sits on, when the person moved it. The
// manifest only decides the default (nav-groups.ts isNavTool): a person who
// keeps Inventory with their collections drags it there and it stays (#4374).
const GKEY = (slug: string) => `cobblr:nav-placement:${slug}`;
export type NavPlacement = "collections" | "tools";

export function readNavPlacement(slug: string): Record<string, NavPlacement> {
  if (!slug) return {};
  try {
    const parsed = JSON.parse(localStorage.getItem(GKEY(slug)) ?? "{}");
    const out: Record<string, NavPlacement> = {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) if (v === "collections" || v === "tools") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeNavPlacement(slug: string, name: string, group: NavPlacement): void {
  if (!slug) return;
  try {
    localStorage.setItem(GKEY(slug), JSON.stringify({ ...readNavPlacement(slug), [name]: group }));
    window.dispatchEvent(new CustomEvent("cobblr:nav-order-changed", { detail: { slug } }));
  } catch {
    /* quota or disabled — the row keeps its default side */
  }
}

// ── per-device "always in More" nav entries ─────────────────────────
// A user pins entries to the "more ▾" overflow so they never sit in the
// row even when there's space — keeping the bar to the few they use most.
// Distinct from hidden (still reachable, just folded) and per-device like
// the rest of these prefs. The responsive overflow folds the REST as the
// window narrows; these are folded unconditionally.
const OKEY = (slug: string) => `cobblr:nav-overflow:${slug}`;

/** Folded into "more ▾" BY DEFAULT (the product's `folded` list), until the
 *  user first customizes the set.
 *  These are always-on companions that are rarely the destination — the bar
 *  (and the dashboard's Jump-to tiles) should lead with the workhorses:
 *  Inventory, Machines, Locations, the named instances. The user's first
 *  toggle REPLACES the default wholesale (toggleNavOverflow reads-then-writes
 *  the full list), so un-folding any of these sticks. */
export function readNavOverflow(slug: string): string[] {
  if (!slug) return [];
  try {
    const raw = localStorage.getItem(OKEY(slug));
    if (raw == null) return [...productNavigation.folded];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function writeNavOverflow(slug: string, names: string[]) {
  if (!slug) return;
  try {
    localStorage.setItem(OKEY(slug), JSON.stringify(names));
    window.dispatchEvent(new CustomEvent("cobblr:nav-order-changed", { detail: { slug } }));
  } catch {
    /* quota or disabled — keep everything in the row */
  }
}

export function toggleNavOverflow(slug: string, name: string) {
  const cur = readNavOverflow(slug);
  writeNavOverflow(slug, cur.includes(name) ? cur.filter((n) => n !== name) : [...cur, name]);
}

// ── per-device hidden header quick-actions (the right-cluster icons) ──
// Separate from nav-hidden so a module that contributes BOTH a left-nav
// entry and a right-cluster icon can have each toggled independently.
// Keyed by module name (a module contributes at most one header action).
const AKEY = (slug: string) => `cobblr:nav-actions-hidden:${slug}`;

export function readNavActionsHidden(slug: string): string[] {
  if (!slug) return [];
  try {
    const raw = localStorage.getItem(AKEY(slug));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

export function toggleNavActionHidden(slug: string, name: string) {
  const cur = readNavActionsHidden(slug);
  const next = cur.includes(name)
    ? cur.filter((n) => n !== name)
    : [...cur, name];
  try {
    localStorage.setItem(AKEY(slug), JSON.stringify(next));
    window.dispatchEvent(
      new CustomEvent("cobblr:nav-order-changed", { detail: { slug } }),
    );
  } catch {
    /* quota or disabled — keep all visible */
  }
}

/** Move `name` one slot up (dir=-1) or down (dir=+1) within `names`,
 *  returning the new order. Powers the navbar customize control's
 *  reorder arrows. */
export function moveInOrder(names: string[], name: string, dir: -1 | 1): string[] {
  const i = names.indexOf(name);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= names.length) return names;
  const next = [...names];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}
