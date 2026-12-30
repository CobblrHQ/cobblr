import { fixedRows } from "@cobblr/platform-contract/product-choices";
import { productNavigation } from "../lib/product";
// Hierarchical module nav for the header. Reads the org's
// /modules endpoint and groups enabled modules by their first
// dependency:
//
//   machines    (base)
//     └ 3d-printers, laser-cutters, cnc-machines    (children)
//   projects    (base)
//     └ workshop-mods    (child)
//   inventory   (base)
//   labels      (base)
//   purchases   (base)
//   assets      (base)
//
// Parent rows are NavLinks. Children appear in a hover popover with
// a status dot + admin-only disable button + a footer that opens
// the ModulePicker modal for "manage specialisations…"
//
// Pillar-E modules with no api/UI route DON'T render as top-level
// links — they only appear in their parent's popover. Stops the
// nav from accumulating `/3d-printers` clutter that goes nowhere.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppsDoorChip } from "./MoreAppsDoor";
import { NavLink } from "react-router-dom";
import { ChevronDown, PanelLeft, Settings2, Sliders } from "lucide-react";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { useHoverAwareOpen } from "./hover-aware-open";
import { isFocused } from "../lib/api";
import { useAuth } from "../auth/AuthContext";
import { setNavLayout, useNavChoiceMade } from "../lib/nav-mode";
import { isInvoluntaryFold, layoutExpressed, shouldOfferSidebar } from "../lib/nav-graduation";
import { NavCountBadge } from "./NavCountBadge";
import { useNavBadges } from "./useNavBadges";
import { useNavModules, HEADING_PREFIX, NAVGROUP_PREFIX, navTargetFor, surfaceTops } from "./useNavModules";
import { FloatingChrome, PopoverLayer, lazyOverlay } from "@cobblr/platform-web";

const ModulePickerModal = lazyOverlay(() => import("./ModulePickerModal").then((m) => ({ default: m.ModulePickerModal })));
import { NavSplitRow, NavRowMenu } from "./NavSplitRow";

export function ModuleNav({ quiet = false }: {
  /** Another surface is already asking the layout question (the tour's
   *  welcome step), so the fold offer must not: two cards asking one thing
   *  at once is worse than either. The fold itself still counts; the card
   *  waits for the tour to close. */
  quiet?: boolean;
} = {}) {
  const { activeSlug, activeOrg } = useActiveOrg();
  // Managed app: no Dashboard (it redirects to the app home anyway) — the nav
  // is just the app's own tables + Scan.
  const appMode = !!activeOrg?.app_mode;
  // Focused mode: keep the domains, but hide the "manage specialisations" /
  // add-instance affordance (builder chrome).
  const focused = isFocused(activeOrg);
  const { tops: allVisibleTops, overflowNames, childrenByParent: children, instanceGroups } = useNavModules(activeSlug);
  const tops = surfaceTops(allVisibleTops, appMode);
  const rowCandidates = tops.flatMap((t) => instanceGroups.get(t.name)?.members ?? (t.name.startsWith("__instance__") ? [t] : []));
  const badges = useNavBadges(activeSlug);
  // A count appearing widens its chip, so the fit is re-measured when one
  // changes; the cache below is refilled from the DOM on every recompute.
  const badgesKey = [...badges].map(([k, n]) => `${k}=${n}`).join("|");
  // The one-time sidebar offer needs to know whether this person has EVER
  // chosen a layout. Until the account has loaded, assume they have: an offer
  // shown to someone whose choice is still on its way is the nag it exists
  // to avoid.
  const { user } = useAuth();
  const localChoice = useNavChoiceMade();
  const layoutChosen = !user || layoutExpressed(user.nav_pref, localChoice);
  // Entries the user pinned to "more" never compete for row space — they're
  // always folded. The rest flow through the responsive measurement below.
  const pinned = tops.filter((t) => overflowNames.has(t.name));
  const rowEligible = tops.filter((t) => !overflowNames.has(t.name));
  const [pickerScope, setPickerScope] = useState<string | null>(null);
  // Scan moved to the right cluster as a module-declared headerAction
  // (an icon-only quick-action) — see HeaderActions. It's no longer a
  // hardcoded left-nav text link.

  // ── Single-row overflow ─────────────────────────────────────────────
  // The nav must never wrap to a second line. We render every top link,
  // measure how many fit on one row, and fold the rest into a trailing
  // "more ▾" dropdown. Item widths are stable (label-driven), so we cache
  // each one the first time it's in the DOM and recompute on resize —
  // shrinking the visible set as the window narrows, growing it back as
  // it widens. Nothing past the fold is lost; it's in "more".
  const rowRef = useRef<HTMLElement>(null);
  const widthCache = useRef<Map<string, number>>(new Map());
  const [visibleCount, setVisibleCount] = useState(Number.MAX_SAFE_INTEGER);
  // The row's width as last measured. Zero means the desktop nav is not on
  // screen (a phone, where it is display:none), and a zero-width "fold" is
  // not a fold: it offered the sidebar on a phone on the first rig run.
  const [rowWidth, setRowWidth] = useState(0);
  // The narrowest the row may get: its fixed entries and the "more" chip,
  // measured. Below it the workspace name beside it truncates instead, where
  // before a phone on its side cut "Home" in half and hid the apps door (#6782).
  const [minRow, setMinRow] = useState(0);
  const topsKey = rowEligible.map((t) => t.name).join("|") + "::" + pinned.map((t) => t.name).join("|");

  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const recompute = () => {
      // Cache the rendered width (+ the 2px gap) of every top in the DOM.
      el.querySelectorAll<HTMLElement>("[data-top]").forEach((n) => {
        widthCache.current.set(n.dataset.top!, n.getBoundingClientRect().width + 2);
      });
      // Reserve the fixed entries (dashboard + the customize gear).
      let reserved = 0;
      el.querySelectorAll<HTMLElement>("[data-navfixed]").forEach((n) => {
        reserved += n.getBoundingClientRect().width + 2;
      });
      const avail = el.clientWidth - reserved;
      setRowWidth(el.clientWidth);
      // The "more ▾" chip, reserved only when it shows, as drawn: a count on it
      // makes it wider, and the row's last entry, the apps door, paid for the
      // difference by being cut (#9315). The figure is only for before it draws.
      const MORE_W = 64;
      const drawnMore = el.querySelector<HTMLElement>("[data-navmore]");
      const moreW = drawnMore ? drawnMore.getBoundingClientRect().width + 2 : MORE_W;
      const fitWithin = (budget: number) => {
        let used = 0;
        let n = 0;
        for (const m of rowEligible) {
          const w = widthCache.current.get(m.name) ?? 110;
          if (used + w > budget) break;
          used += w;
          n++;
        }
        return n;
      };
      let n = fitWithin(avail);
      // "more ▾" shows when row items overflow OR anything is pinned to it.
      const folds = n < rowEligible.length || pinned.length > 0;
      if (folds) n = fitWithin(avail - moreW);
      setVisibleCount(n);
      // What never folds, as drawn: Home, the apps door, and the "more" chip
      // once it shows (MORE_W only until it has been drawn).
      let fixed = 0;
      let moreDrawn = false;
      for (const c of Array.from(el.children) as HTMLElement[]) {
        if (c.matches("[data-top]")) continue;
        if (!c.matches("[data-navfixed]")) moreDrawn = true;
        fixed += c.getBoundingClientRect().width + 2;
      }
      setMinRow(Math.ceil(fixed + (folds && !moreDrawn ? MORE_W : 0)));
    };
    recompute();
    const ro = new ResizeObserver(recompute);
    ro.observe(el);
    // A fixed entry arriving or changing width after the first measure (the
    // apps door mounts once its count is in) changes the row's minimum: the
    // row itself does not resize for it, so watch the entries too (#6782), and
    // the "more" chip, whose count changes as its text with no node added.
    const watchFixed = () => el.querySelectorAll<HTMLElement>("[data-navfixed],[data-navmore]").forEach((n) => ro.observe(n));
    watchFixed();
    const mo = new MutationObserver(() => {
      watchFixed();
      recompute();
    });
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
    // topsKey (not `tops`, a fresh array each render) keeps this stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topsKey, badgesKey]);

  const visible = rowEligible.slice(0, visibleCount);
  // Folded = whatever didn't fit, then the pinned entries (always last in More).
  const overflow = [...rowEligible.slice(visibleCount), ...pinned];

  const renderTop = (m: (typeof tops)[number]) => {
    // Instance nav-group → one connected element (stem + segments).
    if (m.name.startsWith(NAVGROUP_PREFIX)) {
      const g = instanceGroups.get(m.name);
      if (g) return <NavGroupSegments key={m.name} name={m.name} group={g} />;
    }
    const kids = children.get(m.name) ?? [];
    if (kids.length === 0 && m.name.startsWith("__instance__")) return <div key={m.name} data-top={m.name} className="flex shrink-0 items-center"><ModuleTopLink name={m.name} label={m.displayName} badge={badges.get(m.name)} measured={false} /><NavRowMenu slug={activeSlug} label={m.displayName} members={[m]} candidates={rowCandidates} /></div>;
    return kids.length === 0 ? (
      <ModuleTopLink key={m.name} name={m.name} label={m.displayName} badge={badges.get(m.name)} />
    ) : (
      <ModuleGroupChip
        key={m.name}
        parent={m}
        children={kids}
        onInstallMore={focused ? undefined : () => setPickerScope(m.name)}
      />
    );
  };

  return (
    <>
      <nav
        data-tour="nav"
        ref={rowRef}
        // Clipped sideways only, so a link's finger room above and below is
        // not cut (touch-targets.css, #6782).
        className="hidden md:flex items-center gap-0.5 flex-1 min-w-0 overflow-x-clip"
        style={{ minWidth: minRow }}
      >
        {!appMode && fixedRows(productNavigation, "desk").map((r) => (
          <NavLink
            key={r.id}
            to={r.path}
            end
            data-navfixed
            className={({ isActive }) =>
              "px-2 py-1 rounded transition text-sm whitespace-nowrap shrink-0 " +
              (isActive
                ? "text-accent font-semibold"
                : "text-muted dark:text-slate-400 hover:text-accent")
            }
          >
            {r.label}
          </NavLink>
        ))}
        {visible.map(renderTop)}
        {overflow.length > 0 && (
          <MoreMenu
            items={overflow.map((m) => ({
              top: m,
              // A folded nav-group lists its member instances as children
              // (full labels — there's room in the dropdown).
              kids: m.name.startsWith(NAVGROUP_PREFIX)
                ? instanceGroups.get(m.name)?.members ?? []
                : children.get(m.name) ?? [],
              badge: badges.get(m.name),
            }))}
            // The fold itself carries the sum, so a folded door's count is not
            // lost behind the word "more".
            badgeTotal={overflow.reduce((sum, m) => sum + (badges.get(m.name) ?? 0), 0)}
            // Offered once, at the first fold the bar made on its own (a
            // pinned entry is the person's doing and never counts), and only
            // to someone who has never picked a layout. Either answer writes
            // one, so the offer cannot come back.
            offerSidebar={shouldOfferSidebar({
              expressed: layoutChosen,
              involuntaryFold: isInvoluntaryFold(visibleCount, rowEligible.length, rowWidth),
              otherSurfaceAsking: quiet,
            })}
          />
        )}
        <AppsDoorChip />
        {/* The nav-customize control was moved out of the navbar into
            Configuration → "Customize navigation" (it's settings, not a
            nav heading). */}
      </nav>

      <ModulePickerModal
        open={pickerScope !== null}
        onClose={() => setPickerScope(null)}
        scopeToParent={pickerScope ?? undefined}
      />
    </>
  );
}

const INSTANCE_PREFIX = "__instance__";

/** The one route rule, app-mode aware, for every link in this file. Five
 *  places used to spell `/${name.slice(prefix)}` by hand; in a locked app that
 *  door is outside the surface and every tap bounced through the guard. */
function useNavTarget(): (name: string) => string {
  const { activeOrg } = useActiveOrg();
  const appMode = !!activeOrg?.app_mode;
  return (name) => navTargetFor(name, appMode);
}

function ModuleTopLink({ name, label, badge, measured = true }: { name: string; label: string; badge?: number; measured?: boolean }) {
  const to = useNavTarget()(name);
  return (
    <NavLink
      to={to}
      data-top={measured ? name : undefined}
      className={({ isActive }) =>
        "px-2 py-1 rounded transition text-sm whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 " +
        (isActive
          ? "text-accent font-semibold"
          : "text-muted dark:text-slate-400 hover:text-accent")
      }
    >
      {label}
      <NavCountBadge count={badge} label={label} />
    </NavLink>
  );
}

/** A connected navbar element for sibling instances a bundle joined under one
 *  `nav_group` — a quiet stem label followed by each member as a segment with
 *  a divider between (e.g. `Filament  Types │ Spools`). Each segment links to
 *  its instance page. Matches the "shared stem + segments" treatment. */
function NavGroupSegments({
  name,
  group,
}: {
  name: string;
  group: { label: string; members: { name: string; displayName: string }[] };
}) {
  const { activeSlug, activeOrg } = useActiveOrg();
  const { tops, instanceGroups } = useNavModules(activeSlug);
  const candidates = tops.flatMap((t) => instanceGroups.get(t.name)?.members ?? (t.name.startsWith("__instance__") ? [t] : []));
  return <div data-top={name} className="shrink-0"><NavSplitRow slug={activeSlug} group={group} candidates={candidates} appMode={!!activeOrg?.app_mode} /></div>;
}

/** Trailing "more ▾" dropdown holding the top links that didn't fit on
 *  the row. Each overflow top is a link (or a label, for a heading) with
 *  its lens/instance children nested beneath — so nothing is lost when
 *  the nav is wider than the window. Portaled to body (the header's
 *  backdrop-blur traps position:fixed descendants). */
export function MoreMenu({
  items,
  badgeTotal = 0,
  offerSidebar = false,
}: {
  items: { top: OrgModule; kids: { name: string; displayName: string }[]; badge?: number }[];
  /** Every folded row's count, summed, shown on the trigger. */
  badgeTotal?: number;
  /** Show the one-time "switch to the sidebar?" card under the trigger. */
  offerSidebar?: boolean;
}) {
  const target = useNavTarget();
  // Hover opens, click opens-or-toggles (hover-aware-open.ts), pointer over
  // the popover keeps it, leaving closes after the intent delay.
  const { open, setOpen, hoverOpen, hoverClose, clickTrigger, stayOpen, cancelClose } = useHoverAwareOpen();
  const triggerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    function reposition() {
      const r = triggerRef.current!.getBoundingClientRect();
      // Right-align the 256px panel to the trigger so it never runs off
      // the right edge.
      setPos({ left: r.right - 256, top: r.bottom });
    }
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      const t = e.target as Node;
      if (
        !(triggerRef.current?.contains(t) ?? false) &&
        !(popoverRef.current?.contains(t) ?? false)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  const childTo = (parentName: string, k: { name: string }) =>
    k.name.startsWith(INSTANCE_PREFIX)
      ? target(k.name)
      : parentName.startsWith(HEADING_PREFIX)
        ? `/${k.name}`
        : `/${parentName}?lens=${k.name}`;
  const topTo = (m: OrgModule) =>
    m.name.startsWith(HEADING_PREFIX) || m.name.startsWith(NAVGROUP_PREFIX)
      ? null
      : target(m.name);

  return (
    <>
      <div
        className="relative shrink-0 flex items-center"
        ref={triggerRef}
        data-navmore
        onMouseEnter={hoverOpen}
        onMouseLeave={hoverClose}
      >
        <button
          type="button"
          onClick={clickTrigger}
          aria-label="More navigation links"
          // The tour reads this to know the row folded, so a step can say where
          // the rest of the places went instead of naming rows nobody can see
          // (#3256). A word match on "more" would be prose, not a contract.
          data-tour-fold
          className="px-1.5 py-1 rounded text-sm whitespace-nowrap text-muted dark:text-slate-400 hover:text-accent transition flex items-center gap-0.5"
        >
          more
          <NavCountBadge count={badgeTotal} label="folded navigation" className="ml-0.5" />
          <ChevronDown
            size={12}
            className={open ? "rotate-180 transition-transform" : "transition-transform"}
          />
        </button>
        {open && pos && createPortal(
          <PopoverLayer
            ref={popoverRef}
            onMouseEnter={stayOpen}
            onMouseLeave={hoverClose}
            style={{ left: Math.max(8, pos.left), top: pos.top }}
            className="w-64 rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 shadow-lg z-[60] max-h-[70vh] overflow-y-auto"
          >
            <ul className="py-1">
              {items.map(({ top, kids, badge }) => {
                const to = topTo(top);
                return (
                  <li key={top.name}>
                    {to ? (
                      <NavLink
                        to={to}
                        onClick={() => setOpen(false)}
                        className="flex items-center gap-2 px-3 py-2 text-sm text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 transition"
                      >
                        <span className="truncate">{top.displayName}</span>
                        <NavCountBadge count={badge} label={top.displayName} className="ml-auto" />
                      </NavLink>
                    ) : (
                      <div className="px-3 py-2 text-[10px] uppercase tracking-widest text-muted dark:text-slate-400">
                        {top.displayName}
                      </div>
                    )}
                    {kids.length > 0 && (
                      <ul className="pb-1">
                        {kids.map((k) => (
                          <li key={k.name}>
                            <NavLink
                              to={childTo(top.name, k)}
                              onClick={() => setOpen(false)}
                              className="flex items-center gap-2 pl-7 pr-3 py-1.5 text-sm text-content dark:text-mortar-200 hover:bg-subtle dark:hover:bg-slate-800 transition"
                            >
                              <span className="w-1.5 h-1.5 rounded-full bg-moss-500 shrink-0" />
                              {k.displayName}
                            </NavLink>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
              <li className="mt-1 border-t border-line dark:border-slate-700 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    setNavLayout("side");
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-muted dark:text-slate-400 hover:text-accent hover:bg-subtle dark:hover:bg-slate-800 transition"
                >
                  <PanelLeft size={14} className="shrink-0" />
                  Switch to the sidebar
                </button>
              </li>
            </ul>
          </PopoverLayer>,
          document.body,
        )}
      </div>
      {/* The one-time offer: a bar, not a modal. A card over the page
          covered what was under it (a metric's name, a tag's Edit) until it
          was answered (#6499), so it takes its own room. At the foot, in the
          bottom dock: it can only be decided once the nav has drawn and been
          measured, after the page is up, and a bar arriving at the top then
          pushed the whole page down under the reader on every load (#6635).
          Both answers write a layout to the account, so the dismissal is the
          record and nothing new is stored. It yields to an open sheet or modal
          (the default): held over one it sat across the foot of a phone held
          sideways and hid the sheet's Keep button (#7289). Beside the trigger,
          never inside it: React carries a pointer over a portal to the parent
          that drew it, so a pointer resting on this bar opened "more" over the
          page (#6881). */}
      {offerSidebar && (
        <FloatingChrome
          anchor="bottom"
          role="region"
          aria-label="Switch to the sidebar?"
          data-nav-graduation-offer
          className="z-[59] flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-t border-cobble-300 dark:border-cobble-700 bg-surface dark:bg-slate-900 px-4 py-2 text-center shadow-sm"
        >
          <span className="text-[13px] text-content dark:text-mortar-100">Your workspace outgrew the top bar. Switch to the sidebar?</span>
          {/* Both buttons write a permanent preference, so neither may promise
              a trial: "Try it" did, and was not one. */}
          <button
            type="button"
            onClick={() => setNavLayout("side")}
            className="px-2.5 py-1 rounded-md bg-cobble-600 hover:bg-cobble-700 text-white text-xs font-medium whitespace-nowrap transition"
          >
            Use the sidebar
          </button>
          <button
            type="button"
            onClick={() => setNavLayout("top")}
            className="px-2.5 py-1 rounded-md border border-line dark:border-slate-600 text-xs text-muted dark:text-slate-400 hover:text-content dark:hover:text-mortar-100 whitespace-nowrap transition"
          >
            Keep the top bar
          </button>
          <span className="text-[11px] text-faint dark:text-slate-500">Change it anytime in Your account → Appearance.</span>
        </FloatingChrome>
      )}
    </>
  );
}

interface OrgModule {
  name: string;
  displayName: string;
  dependencies: string[];
  enabled: boolean;
  /** Workspace-customised heading for this module's specialisations /
   *  instances dropdown. Overrides the default "<module> specialisations".
   *  Set on /configuration/presentation. */
  groupLabel?: string | null;
}

function ModuleGroupChip({
  parent,
  children: kids,
  onInstallMore,
}: {
  parent: OrgModule;
  children: OrgModule[];
  /** Omitted in focused mode → the "manage specialisations" footer is hidden. */
  onInstallMore?: () => void;
}) {
  const target = useNavTarget();
  // Hover opens, click opens-or-toggles, leaving closes after the 120ms
  // hover-intent delay (the cursor crossing the 0px gap between trigger and
  // popover briefly hovers document.body; without the grace period the
  // popover snaps shut before an entry can be clicked). hover-aware-open.ts.
  const { open, setOpen, hoverOpen, hoverClose, clickTrigger, stayOpen, cancelClose } = useHoverAwareOpen();
  const triggerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  // Viewport-absolute position for the portaled popover (in viewport
  // coords because we render via createPortal(document.body) to
  // escape ancestor clipping like the header's overflow-x-clip).
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // Recompute position whenever the popover opens or the window resizes.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    function reposition() {
      const r = triggerRef.current!.getBoundingClientRect();
      // top = r.bottom (no gap) — the popover sits flush against the
      // trigger so the cursor never crosses empty space.
      setPos({ left: r.left, top: r.bottom });
    }
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  // Click-outside closes (covers tap-to-dismiss + non-hover devices).
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      const t = e.target as Node;
      if (
        !(triggerRef.current?.contains(t) ?? false) &&
        !(popoverRef.current?.contains(t) ?? false)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Cleanup timer on unmount.
  useEffect(() => () => cancelClose(), [cancelClose]);

  return (
    <div
      className="relative shrink-0 flex items-center"
      ref={triggerRef}
      data-top={parent.name}
      onMouseEnter={hoverOpen}
      onMouseLeave={hoverClose}
    >
      {/* The parent name links to the module's page; the chevron opens
          the popover. A user-defined HEADING has no page of its own — it's
          a pure label that just opens its dropdown. Hovering the row opens
          it either way. */}
      {parent.name.startsWith(HEADING_PREFIX) ? (
        <button
          type="button"
          onClick={clickTrigger}
          className="pl-2 pr-1 py-1 rounded-l transition text-sm whitespace-nowrap text-muted dark:text-slate-400 hover:text-accent"
        >
          {parent.displayName}
        </button>
      ) : (
        <NavLink
          to={`/${parent.name}`}
          className={({ isActive }) =>
            "pl-2 pr-1 py-1 rounded-l transition text-sm whitespace-nowrap " +
            (isActive
              ? "text-accent font-semibold"
              : "text-muted dark:text-slate-400 hover:text-accent")
          }
        >
          {parent.displayName}
        </NavLink>
      )}
      <button
        title={parent.groupLabel || `${parent.displayName} categories`}
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          clickTrigger();
        }}
        aria-label={parent.groupLabel || `${parent.displayName} categories`}
        className="pl-0.5 pr-1.5 py-1 rounded-r text-faint dark:text-slate-500 hover:text-accent transition"
      >
        <ChevronDown
          size={12}
          className={
            open ? "rotate-180 transition-transform" : "transition-transform"
          }
        />
      </button>
      {open && pos && createPortal(
        <PopoverLayer
          ref={popoverRef}
          onMouseEnter={stayOpen}
          onMouseLeave={hoverClose}
          style={{ left: pos.left, top: pos.top }}
          className="w-64 rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 shadow-lg z-[60]"
        >
          <div className="px-3 py-2 border-b border-line dark:border-slate-700 text-[10px] uppercase tracking-widest text-muted dark:text-slate-400">
            {parent.name.startsWith(HEADING_PREFIX)
              ? parent.displayName.toLowerCase()
              : (parent.groupLabel?.toLowerCase()
                ?? `${parent.displayName.toLowerCase()} categories`)}
          </div>
          <ul>
            {kids.map((k) => {
              // Three child kinds:
              //  - instance (#1): links to its own /instances/<name>.
              //  - module member under a HEADING (#2): links to /<module>.
              //  - lens child: applies a ?lens= filter to the parent module.
              const isInstance = k.name.startsWith(INSTANCE_PREFIX);
              const parentIsHeading = parent.name.startsWith(HEADING_PREFIX);
              const to = isInstance
                ? target(k.name)
                : parentIsHeading
                  ? `/${k.name}`
                  : `/${parent.name}?lens=${k.name}`;
              const badge = isInstance ? "instance" : parentIsHeading ? "" : "lens";
              return (
                <li key={k.name}>
                  <NavLink
                    to={to}
                    onClick={() => setOpen(false)}
                    className="px-3 py-2 text-sm text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 transition flex items-center gap-2"
                  >
                    <span
                      className={
                        "w-1.5 h-1.5 rounded-full shrink-0 " +
                        (isInstance ? "bg-cobble-500" : "bg-moss-500")
                      }
                    />
                    <span className="flex-1">{k.displayName}</span>
                    {badge && (
                      <span className="text-[10px] font-mono text-faint">
                        {badge}
                      </span>
                    )}
                  </NavLink>
                </li>
              );
            })}
            {kids.length === 0 && (
              <li className="px-3 py-2 text-xs text-faint italic">
                No categories enabled yet.
              </li>
            )}
          </ul>
          {/* The "manage specialisations" affordance is module-specific;
              headings are managed in the nav builder, not here. Hidden in
              focused mode (onInstallMore omitted). */}
          {onInstallMore && !parent.name.startsWith(HEADING_PREFIX) && (
          <button
            onClick={() => {
              setOpen(false);
              onInstallMore();
            }}
            className="w-full text-left px-3 py-2 border-t border-line dark:border-slate-700 hover:bg-subtle dark:hover:bg-slate-800 transition flex items-center gap-2 text-sm text-accent dark:text-cobble-300"
          >
            <Settings2 size={13} />
            Manage categories…
          </button>
          )}
        </PopoverLayer>,
        document.body,
      )}
    </div>
  );
}

/** A single labeled link to the workspace configuration room.
 *  Replaces the earlier cryptic `⋯` overflow menu — that was
 *  hiding modules / bundles / wires / fields / activity / tokens
 *  behind an icon nobody found. They all live as tiles on
 *  /configuration now.
 *
 *  Distinct from a future /settings (user-level preferences like
 *  dark mode). Configuration changes how the workspace operates;
 *  settings change how the user personally sees it. */
export function ConfigurationLink() {
  return (
    <NavLink
      aria-label="Workspace configuration"
      to="/configuration"
      className={({ isActive }) =>
        "rounded transition p-1.5 shrink-0 " +
        (isActive
          ? "text-accent"
          : "text-faint dark:text-slate-500 hover:text-content dark:hover:text-mortar-100")
      }
      title="Workspace configuration"
    >
      <Sliders size={14} />
    </NavLink>
  );
}
