import { CurrentListAccessSettings } from "../features/core-record-access/ListAccessSettings";
// Authed app chrome. Header + module-aware nav + outlet for the
// current route. Uses an overflow-clip / min-w-0 / shrink-0
// layout so long nav lists can't push the page wider than the
// viewport.
//
// Nav hierarchy: ModuleNav reads /orgs/:slug/modules and groups
// enabled modules by their first dependency, putting Pillar-E
// specialisations (3D Printers, Laser Cutters, etc.) into a hover
// popover under the parent rather than as broken top-level links.

import { productName } from "@cobblr/platform-web";
import { MAIN_ID, RouteAnnouncer, SkipToAdd, SkipToContent } from "./a11y/shell-landmarks";
import { JustFiledNotice } from "./JustFiledNotice";
import { Fragment, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { ViewerWorkspace } from "./ViewerWorkspaceLazy";
import { lazyShellHost } from "../lib/lazyShellHost";
import { Moon, PanelLeft, PanelTop, Pin, PinOff, Sliders, Sun } from "lucide-react";
import { ModuleOffGate } from "./ModuleOffGate";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import { CobblestoneMark } from "../CobblestoneMark";
import { BrandHomeLink } from "./BrandHomeLink";
import { DesktopDragStrip } from "./DesktopDragStrip";
import { NotificationsBell } from "./NotificationsBell";
import { PhoneHeaderShortcuts } from "./PhoneHeaderShortcuts";
import { DriveProvider } from "./DriveContext";
import { LiveBox } from "./LiveBox";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";
import { usePhoneNameRow } from "../hooks/usePhoneNameRow";
import { ModuleNav } from "./ModuleNav";
import { SidebarNav } from "./SidebarNav";
import { isFullSidebar } from "../lib/nav-layout";
import { useIsDesktopWidth } from "../lib/useIsDesktopWidth";
import { HeaderActions } from "./HeaderActions";
import { UserMenu } from "./UserMenu";
import { MobileNav } from "./MobileNav";
import { EmailVerifyBanner } from "./EmailVerifyBanner";
import { AddressQuestionBanner } from "./AddressQuestionBanner";
import { SimpleModeNotice } from "./SimpleModeNotice";
import { ChatLauncher } from "./ChatLauncher";
// Loaded with the shell so an Ask Cobb pressed before the panel arrives is kept.
import "../lib/open-chat-buffer";
// The conversation panels load after the page has drawn, not with it (#4945).
// Each stays mounted once loaded, so a conversation survives close and reopen.
const ChatPanel = lazyShellHost(() => import("./ChatWidget").then((m) => ({ default: m.ChatPanel })));
const DiscussionTab = lazyShellHost(() => import("./DiscussionTab").then((m) => ({ default: m.DiscussionTab })));
import { SideRail, useRailActiveTab } from "./SideRail";
import { PinnedTab } from "./PinnedTab";
import { GlobalScanWedge } from "./GlobalScanWedge";
import { SearchBar } from "./SearchBar";
import { SheetImportHost } from "./SheetImportHost";
import { NewVersionNudge } from "./NewVersionNudge";
import { QuickAccess } from "./QuickAccess";
import { ErrorBoundary } from "./ErrorBoundary";
import { LabelsBasket } from "./LabelsBasketLazy";
import { useNavHasRow } from "./useNavModules";
import { SearchButton } from "./FootSearch";
import { api, getToken, isFocused } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { useRecordStream } from "../hooks/useRecordStream";
import { configurationReachable } from "../lib/configuration-nav";
import { useAuth } from "../auth/AuthContext";
import { useWorkspaceContentProbe } from "../lib/workspaceContent";
import { getManagedAppMeta } from "../lib/managed-apps";
import { adminHtmlVars, fontFaceCss } from "../lib/appTheme";
import { useDeployEnv, DEFAULT_HEADER } from "../lib/deploy-env";
import { useNavMode, useNavAutoHide, useNavTopBar, setNavMode, setNavAutoHide, setNavTopBar } from "../lib/nav-mode";
import { SIDEBAR_FOOT_ORDER, type SidebarFootSlot } from "./sidebar-foot";
// The tour runs once in a while; its code loads when it starts.
// Hosts that wait for a shortcut or an event: they load just after the first
// paint instead of in it (the dashboard's first-load budget, #5971).
const FeedbackWidget = lazyShellHost(() => import("./FeedbackWidget").then((m) => ({ default: m.FeedbackWidget })));
const PhotoCaptureHost = lazyShellHost(() => import("./PhotoCaptureHost").then((m) => ({ default: m.PhotoCaptureHost })));
const CommandPalette = lazyShellHost(() => import("./CommandPalette").then((m) => ({ default: m.CommandPalette })));
const QuickAddSheet = lazyShellHost(() => import("./QuickAddSheet").then((m) => ({ default: m.QuickAddSheet })));
const GuidedTour = lazyShellHost(() => import("../tour/GuidedTour").then((m) => ({ default: m.GuidedTour })));
import { useTour } from "../tour/useTour";
import { DASHBOARD_TOUR } from "../tour/tour.config";
import { useTheme } from "../theme/ThemeContext";
import { FloatingChrome, PageHoldsStill, installFocusRescue, useScrollToHash, useToast } from "@cobblr/platform-web";
// Loaded with the shell: a ⌘K or an Add pressed before the palette or the
// sheet has arrived is held for it from the start.
import "./palette-events";
import { ShortcutsSheet } from "./ShortcutsSheet";
import { AiNoticeGiven, useAiStatus } from "./AiStatusNotice";
import { readOpenOn, readOpenTab, restoresOn, writeOpenOn, writeOpenTab } from "../lib/panel-memory";
import { useRoleAtLeast } from "../lib/can";
import { productFirstRun } from "../lib/product";
import { MANAGED_APP_REFRESHERS } from "@cobblr/platform-contract/org-roles";

/** Below `sm` the side rail is the full width of the screen (SideRail's
 *  `sm:w-[min(100vw,440px)]`): open, it hides the page. */
export function panelCoversThePage(): boolean {
  return typeof window !== "undefined" && !window.matchMedia?.("(min-width: 640px)").matches;
}

export function AppLayout({ activeSlug }: { activeSlug: string }) {
  const { activeOrg } = useActiveOrg();
  if (activeOrg?.role === "viewer") return <ViewerWorkspace activeSlug={activeSlug} />;
  return <EditableAppLayout activeSlug={activeSlug} />;
}

function EditableAppLayout({ activeSlug }: { activeSlug: string }) {
  const location = useLocation();
  // A link to a section (#who-answers) lands on it, once the page has drawn it.
  useScrollToHash();
  // Ask-Cobblr panel open state, lifted here so the main content shifts left
  // (into its centering margin) when the panel opens, instead of being overlaid.
  //
  // Restored across a refresh, but only on the page it was open on: a panel
  // that reappears everywhere is something you have to keep closing, which is
  // worse than losing it. location.pathname is the ROUTER path, so the
  // `/w/<handle>` basename is already gone and the same page in two workspaces
  // is one place. See lib/panel-memory.
  const [chatOpen, setChatOpen] = useState(() => restoresOn(readOpenOn(), location.pathname));
  // The side panel's tabs (Cobb, Discussion) load once the page has settled,
  // or at once when the panel is opened, so their code never competes with
  // the page's own first load (#4945). Once loaded they stay mounted, which is
  // what keeps a conversation alive across close and reopen.
  const [panelsWanted, setPanelsWanted] = useState(chatOpen);
  if (chatOpen && !panelsWanted) setPanelsWanted(true);
  // A focused control removed with its row hands focus to the row in its place (#4115).
  useEffect(() => installFocusRescue(), []);
  useEffect(() => {
    if (panelsWanted) return;
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    let idle: number | null = null;
    const t = window.setTimeout(() => {
      if (w.requestIdleCallback) idle = w.requestIdleCallback(() => setPanelsWanted(true), { timeout: 5000 });
      else setPanelsWanted(true);
    }, 2500);
    return () => {
      clearTimeout(t);
      if (idle !== null) w.cancelIdleCallback?.(idle);
    };
  }, [panelsWanted]);
  // Read ONCE, at mount: this is the tab from before the refresh. Re-reading it
  // later would fight the person's own clicks, since the same key is what those
  // clicks write.
  const [restoreTab] = useState(() => readOpenTab());
  // Remember which tab is showing, next to WHERE it is open. Only while open -
  // a closed panel has no tab, and writing one would restore a panel nobody
  // left open.
  const railTab = useRailActiveTab();
  const aiStatus = useAiStatus();
  useEffect(() => {
    if (chatOpen && railTab) writeOpenTab(railTab);
  }, [chatOpen, railTab]);
  // On a phone the panel is the whole screen, so going to another page with
  // it open (a link in Cobb's answer, a tap on a pinned entry) covered the
  // page you went to and every page after (#5994). There it closes on the
  // way; from a small tablet up it sits beside the page and stays, which is
  // what Pinned is for.
  const pathWas = useRef(location.pathname);
  useEffect(() => {
    if (pathWas.current === location.pathname) return;
    pathWas.current = location.pathname;
    if (chatOpen && panelCoversThePage()) setChatOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);
  useEffect(() => {
    writeOpenOn(chatOpen ? location.pathname : null);
  }, [chatOpen, location.pathname]);
  // Vivaldi-style nav placement: the module nav lives in the top bar (default)
  // or a skinny left sidebar; the tiny panel icon left of the wordmark flips
  // it, and the sidebar itself can be pinned or auto-hiding (its pin footer).
  // Per-device preferences, like the digifab tab memory.
  const navMode = useNavMode();
  const navAutoHide = useNavAutoHide();
  const navTopBar = useNavTopBar();
  const { theme, toggle: toggleTheme } = useTheme();
  // Nothing here ever writes a layout on its own. A never-chosen person is
  // OFFERED the sidebar at the first involuntary fold (ModuleNav); the only
  // writers are clicks. docs/design-decisions/nav-graduation.md.
  const flipNavMode = () => setNavMode(navMode === "top" ? "side" : "top");
  const flipAutoHide = () => setNavAutoHide(!navAutoHide);
  const flipTopBar = () => setNavTopBar(!navTopBar);
  // The auto-hiding panel must start BELOW the header (else sliding out covers
  // the nav toggle — and you can't reach the toggle without crossing the hover
  // strip that opens the panel). Header height varies (env chip, banners) and
  // it scrolls away, so track its live bottom edge instead of guessing.
  const headerRef = useRef<HTMLElement>(null);
  const [hideTop, setHideTop] = useState(56);
  // Tracked ALWAYS (not just in auto-hide mode) because it is also published as
  // --app-header-bottom, which every overlay that must sit under the navbar
  // reads — SidePanel's mobile sheet above all. Header height moves with the
  // env chip, banners and the safe-area inset, so measuring beats guessing.
  const trackHideTop = navMode === "side" && navAutoHide;

  // MOBILE: the top bar is the only navigation there — workspace switcher, scan,
  // Ask Cobb and the menu — and it used to scroll away, so on a long list all
  // four were unreachable without scrolling back to the top. It is now fixed and
  // hides on the way DOWN, returning on any upward flick: the standard phone
  // pattern, and the reason it is not simply pinned is that ~56px of permanent
  // chrome is a lot of a phone screen on the list views this app is mostly made
  // of.
  //
  // `fixed`, not `sticky`: this header sits in the grid's auto row, whose box is
  // only as tall as the header itself, so a sticky element would have no room to
  // stick within and would scroll away regardless.
  const [barHidden, setBarHidden] = useState(false);
  const barHiddenRef = useRef(false);
  const [barH, setBarH] = useState(56);
  const [barRow, setBarRow] = useState<HTMLDivElement | null>(null);
  const [nameBox, setNameBox] = useState<HTMLDivElement | null>(null);
  const nameOwnRow = usePhoneNameRow(barRow, nameBox);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    let queued = 0;
    const measure = () => {
      queued = 0;
      const bottom = Math.max(0, el.getBoundingClientRect().bottom);
      // Height, not bottom: the spacer that holds the fixed bar's place. Set
      // from here (rAF-coalesced, and only on a real change) rather than on
      // every scroll frame, which would re-render the whole app tree.
      setBarH((h) => (Math.abs(h - el.offsetHeight) > 1 ? el.offsetHeight : h));
      // A CSS var costs no render, so it updates for everyone. React state is
      // only for the auto-hide panel — setting it on every scroll frame would
      // re-render the whole app tree.
      // Never above the status bar: a phone's bar hidden on the way down
      // leaves 0 here, and a sticky heading then sat under the clock (#7827).
      document.documentElement.style.setProperty("--app-header-bottom", `max(var(--top-edge, 0px), ${bottom}px)`);
      // Its whole height, hidden or not: a control Tab moves focus to is
      // scrolled clear of it (index.css, scroll-padding-top). A phone's bar
      // hidden on the way down comes back on the way up, over what Tab just
      // brought to the top, so the hidden bar's 0 would not do (#9501).
      document.documentElement.style.setProperty("--app-header-height", `calc(var(--top-chrome-height, 0px) + ${el.offsetHeight}px)`);
      if (trackHideTop) setHideTop(bottom);
    };
    const update = () => { if (!queued) queued = requestAnimationFrame(measure); };
    // Direction, with a dead zone so a jittery finger does not flap the bar.
    let lastY = window.scrollY;
    const onScroll = () => {
      // PHONE ONLY. Above md the bar is simply pinned, and this must not run at
      // all there: it re-rendered the whole app tree on every scroll direction
      // change, and a transform on a fixed, backdrop-blurred, composited bar made
      // it visibly ride the page instead of sitting still. Desktop now carries no
      // transform and no transition (max-md: on both), so there is nothing left
      // to animate or to repaint.
      if (window.innerWidth >= 768) {
        if (barHiddenRef.current) { barHiddenRef.current = false; setBarHidden(false); }
        return;
      }
      const y = window.scrollY;
      const dy = y - lastY;
      if (Math.abs(dy) < 6) return;
      lastY = y;
      // Always present at the top of a page, and never hidden when there is not
      // enough scrolled past it to hide behind.
      const next = y > barH + 8 && dy > 0;
      // Only re-render on a real change: this fires on every scroll frame.
      if (next !== barHiddenRef.current) { barHiddenRef.current = next; setBarHidden(next); }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    measure();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("cobblr:top-chrome-change", update);
    // The bar slides over 200ms, and the scroll frame that started the slide
    // measured it where it WAS: the variable read 0 while the bar sat fully
    // in view after an upward flick, and 45 while it was hidden. Everything
    // sticky-under-header offsets by this number, so it is measured again
    // when the slide lands.
    el.addEventListener("transitionend", update);
    return () => {
      if (queued) cancelAnimationFrame(queued);
      ro.disconnect();
      window.removeEventListener("scroll", update);
      window.removeEventListener("cobblr:top-chrome-change", update);
      window.removeEventListener("scroll", onScroll);
      el.removeEventListener("transitionend", update);
      document.documentElement.style.removeProperty("--app-header-bottom");
      document.documentElement.style.removeProperty("--app-header-height");
    };
  }, [trackHideTop]);
  // And the destination is known the moment the bar is told to move: hidden
  // means 0, shown means its height. Set at once so a sticky bar under it
  // moves with it rather than 200ms behind.
  useEffect(() => {
    const el = headerRef.current;
    if (!el || window.innerWidth >= 768) return;
    document.documentElement.style.setProperty("--app-header-bottom", barHidden ? "var(--top-edge, 0px)" : `calc(var(--top-chrome-height, 0px) + ${el.offsetHeight}px)`);
  }, [barHidden]);
  const { activeOrg } = useActiveOrg();
  // A record written elsewhere (MCP, another device) shows here (#6337).
  useRecordStream(activeSlug, activeOrg?.slug === activeSlug ? activeOrg.role : null);
  const qc = useQueryClient();
  // Managed-app mode: no workspace switching, no platform nav — just the app.
  const appMode = activeOrg?.app_mode ?? null;
  // First-load guided tour: auto-opens once per USER, on the dashboard of a
  // still-EMPTY workspace only (the first-run hero state) - never over an
  // established one. Replays from the account menu. Steps: tour/tour.config.ts.
  const onDashboard = location.pathname === "/" && !appMode;
  const contentProbe = useWorkspaceContentProbe(onDashboard ? activeSlug : "");
  const { user } = useAuth();
  // Seen-state comes from the ACCOUNT, so a second device, a different origin
  // and a new workspace all agree. `undefined` while /me loads means "do not
  // decide yet" rather than "never" — see useTour.
  const markTourSeen = useMutation({ // MUTATION-ERROR: fired by closing the tour, not a press; the tour simply shows again next time
    mutationFn: () => api.setTourSeen(true),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["me"] }),
  });
  const tour = useTour(
    productFirstRun.tour && onDashboard && contentProbe.ready && !contentProbe.hasContent,
    user?.id ?? null,
    {
      seenAt: user ? (user.tour_seen_at ?? null) : undefined,
      markSeen: () => {
        if (!markTourSeen.isPending) markTourSeen.mutate();
      },
    },
  );

  // Is the labels module on? Gates the label-queue foot row below. Shares the
  // cached ["org-modules"] query the nav already fetches — no extra request.
  const orgModulesQ = useQuery({
    queryKey: ["org-modules", activeSlug],
    queryFn: () => api.orgModules(activeSlug),
    enabled: !!activeSlug,
    staleTime: 30_000,
  });
  const labelsEnabled = (orgModulesQ.data?.items ?? []).some((m) => m.name === "labels" && m.enabled);
  const labelsHasRow = useNavHasRow(activeSlug, "labels");

  // Auto-update on use: once per session, ask the server to re-apply the latest
  // bundle if this managed app is behind. No-op when current; if it updated,
  // refetch so the new fields/views appear. Fire-and-forget — never blocks.
  // Only for who the route lets refresh: a member's first page sent it and
  // met a 403 every session (#7552).
  const mayRefreshApp = useRoleAtLeast(MANAGED_APP_REFRESHERS);
  useEffect(() => {
    if (!appMode || !activeSlug || !mayRefreshApp) return;
    const key = `cobblr.appRefreshed.${activeSlug}`;
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, "1");
    void api.refreshApp(activeSlug).then((r) => { if (r.updated) void qc.invalidateQueries(); }).catch(() => {});
  }, [appMode, activeSlug, mayRefreshApp, qc]);

  // Workspace brand for the admin shell. The whole dashboard recolours to
  // `admin_theme` — page, header bar, every module page / card / table —
  // by overriding the semantic `--c-*` role tokens (the admin UI is built
  // on them). No remap, no !important. The Cobblr mark always stays;
  // button fills + form inputs keep their own non-semantic classes so
  // actions read on any palette.
  const config = useQuery({
    queryKey: ["portal-config", activeSlug],
    queryFn: () => api.getPortalConfig(activeSlug),
    enabled: !!activeSlug,
  });
  // A managed app wears its own author-defined palette (web-side registry) — it
  // takes precedence over (and managed apps never have) a workspace admin_theme.
  // Same `--c-*` override machinery below, so the whole locked shell recolours.
  const appMeta = appMode ? getManagedAppMeta(appMode.app) : null;
  const skin = appMeta?.theme ?? config.data?.config.admin_theme ?? null;
  // The header reads "[mark] cobblr <suffix>" (e.g. "for Yarn") — no repeated
  // "Cobblr". Prefer the registry's suffix; else strip a leading "Cobblr " off
  // the label as a fallback.
  const navSuffix = appMode ? appMeta?.navSuffix ?? (appMode.label ?? "").replace(/^cobblr\s+/i, "") : "";
  const wsLogo = config.data?.config.logo_path ?? null;
  const { badge: envBadge } = useDeployEnv();
  // Canary uses chrome: "mark" — real prod data, so it should READ as the
  // product: no tinted header, no chip, just a dot on the logo. Only banner
  // environments (fake data) get the loud treatment.
  const envBanner = envBadge?.chrome === "banner" ? envBadge : null;
  const envDot = envBadge?.chrome === "mark" ? envBadge.markDot : undefined;
  const fontFace = fontFaceCss(skin);

  // Publish the theme on <html> so the semantic tokens resolve to the
  // workspace palette AND modals/toasts that portal to <body> theme too.
  // Force light while themed — the tokens own the colours, so leaving the
  // user's `dark:` shade variants active would fight them. Everything is
  // restored on unmount (leaving for the portal/auth surface) or when the
  // theme is cleared, so nothing leaks onto another surface.
  useEffect(() => {
    const el = document.documentElement;
    const vars = adminHtmlVars(skin);
    if (!vars) return;
    const wasDark = el.classList.contains("dark");
    el.setAttribute("data-ws-themed", "");
    if (wasDark) el.classList.remove("dark");
    for (const [k, v] of Object.entries(vars)) el.style.setProperty(k, v);
    return () => {
      el.removeAttribute("data-ws-themed");
      if (wasDark) el.classList.add("dark");
      for (const k of Object.keys(vars)) el.style.removeProperty(k);
    };
  }, [skin]);

  // "Completely sidebar" (Notion/Linear shape): nav in the sidebar AND the top
  // bar hidden — brand/workspace move to the sidebar head, the quick-action
  // cluster to its foot. Desktop-only; below md the sidebar is hidden and the
  // phone shell takes over, so the foot's pieces (the verify card, Feedback,
  // the toast stack's home) must get their ordinary mounts back; the width is
  // part of the decision, not only the choice (#3326). A managed app keeps
  // its top bar (its chrome is deliberately minimal already).
  const desktopWidth = useIsDesktopWidth();
  const fullSide = isFullSidebar({ navMode, navTopBar, appMode: !!appMode, desktopWidth });
  // DEV-chip toast tester: each click on the env chip fires
  // the next toast kind, so toast styling/placement is one click to eyeball.
  // Inherently non-prod: the chip only renders when envBadge exists.
  const toast = useToast();
  const demoIdx = useRef(0);
  const demoToast = () => {
    const demos: Array<() => void> = [
      () => toast.success("Success toast - saved, enabled, done."),
      () => toast.info("Info toast - importing 12 parts…"),
      () => toast.error("Error toast - couldn't reach the printer."),
      () => toast.action("Action toast - sticky until dismissed.", { actionLabel: "Do it", onAction: () => { toast.success("Did it."); } }),
    ];
    demos[demoIdx.current % demos.length]!();
    demoIdx.current++;
  };
  // Toasts land in the sidebar's EMPTY MIDDLE in full-sidebar mode (the author):
  // publish the mode + the live foot-cluster height as CSS hooks; index.css
  // repositions the (body-portaled) toast stack over the rail, stacking
  // upward from just above the action cluster. Persistent notices stay
  // sidebar-docked cards (the verify-email pattern); this is ephemeral only.
  const footRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = document.documentElement;
    if (!fullSide) return;
    el.dataset.navFullside = "1";
    const f = footRef.current;
    const update = () => el.style.setProperty("--cobblr-foot-h", `${f?.getBoundingClientRect().height ?? 0}px`);
    update();
    const ro = f ? new ResizeObserver(update) : null;
    if (f && ro) ro.observe(f);
    return () => {
      ro?.disconnect();
      delete el.dataset.navFullside;
      el.style.removeProperty("--cobblr-foot-h");
    };
  }, [fullSide, navAutoHide]);
  // The sidebar's own controls, top-right (the author): pin ⇄ auto-hide and the
  // top-bar toggle as two small icon buttons — the whole footer options row
  // they replace is gone.
  const sidebarControls = (
    <div className="flex items-center gap-0.5">
      {!skin && (
        <button
          aria-label={theme === "dark" ? "Light mode" : "Dark mode"}
          type="button"
          onClick={toggleTheme}
          title={theme === "dark" ? "Light mode" : "Dark mode"}
          className="p-1 rounded text-faint dark:text-slate-500 hover:text-accent transition"
        >
          {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
        </button>
      )}
      <button
        aria-label={navAutoHide ? "Auto-hiding: click to pin the sidebar open" : "Pinned: click to auto-hide the sidebar"}
        type="button"
        onClick={flipAutoHide}
        title={navAutoHide ? "Auto-hiding: click to pin the sidebar open" : "Pinned: click to auto-hide the sidebar"}
        className="p-1 rounded text-faint dark:text-slate-500 hover:text-accent transition"
      >
        {navAutoHide ? <PinOff size={13} /> : <Pin size={13} />}
      </button>
      <button
        aria-label={navTopBar ? "Sidebar only: hide the top bar, everything moves into the sidebar" : "Show the top bar again"}
        type="button"
        onClick={flipTopBar}
        title={navTopBar ? "Sidebar only: hide the top bar, everything moves into the sidebar" : "Show the top bar again"}
        className={"p-1 rounded transition " + (navTopBar ? "text-faint dark:text-slate-500 hover:text-accent" : "text-accent")}
      >
        <PanelTop size={13} />
      </button>
    </div>
  );
  const sidebarHead = fullSide ? (
    <div className="desktop-titlebar-pad shrink-0 border-b border-line dark:border-slate-800 px-3 py-2.5 space-y-2 overflow-hidden">
      <div className="flex items-center gap-2 min-w-0">
        {/* The brand row is the wordmark + controls ONLY. The env chip lives on
            the workspace row below, so no badge (Staging/Dev/Test, any label
            length) can crowd "Cobblr" down to "Co..." — reported 2026-07-29. */}
        <BrandHomeLink className="flex items-center gap-1.5 min-w-0 shrink-0 hover:opacity-80 transition">
          <CobblestoneMark size={20} dot={envDot} />
          <span className="font-display font-extrabold text-content dark:text-mortar-100 text-[15px]">{productName()}</span>
        </BrandHomeLink>
        <span className="flex-1" />
        <span className="shrink-0">{sidebarControls}</span>
      </div>
      <div className="relative flex items-center gap-1.5 min-w-0">
        {wsLogo && <img src={wsLogo} alt="" className="w-5 h-5 rounded object-contain shrink-0 border border-line dark:border-slate-700" />}
        {/* z-10 so the inline workspace dropdown (which ACCORDIONS full-width
            under this row) renders OVER the env chip below. */}
        <div data-tour="workspace" className="relative z-10 min-w-0 flex-1">
          {/* inline → the workspace list ACCORDIONS under this row (no
              floating popover in the sidebar — the author's rule). */}
          <WorkspaceSwitcher inline />
        </div>
        {/* Env chip: absolute + anchored to the TOP of this row (not a flex
            sibling), so it neither steals width from the switcher nor floats to
            the vertical middle when the list expands. It sits to the right of the
            collapsed trigger; the full-width dropdown covers it when open. reported 2026-07-29 (a flex-sibling chip narrowed the dropdown + floated it). */}
        {envBanner && (
          <button
            type="button"
            onClick={demoToast}
            title="Fire a sample toast (dev chip tradition)"
            className={`absolute right-0 top-2 z-0 rounded px-1 py-0.5 text-[9px] font-bold uppercase tracking-widest ${envBanner.chip}`} // PHONE-MENU: one short word in the desk sidebar, which a phone never draws
          >
            {envBanner.label}
          </button>
        )}
      </div>
    </div>
  ) : undefined;
  // The foot's ORDER is data (sidebar-foot.ts): tools above the rule, capture
  // first; the person and the app below it. Each slot here is one row or
  // nothing; the list decides where it goes.
  const footRowCls = ({ isActive }: { isActive: boolean }) =>
    "w-full flex items-center gap-2.5 px-3 py-1.5 rounded text-[13px] transition " +
    (isActive
      ? "text-accent font-semibold bg-subtle/60 dark:bg-slate-800/40"
      : "text-muted dark:text-slate-400 hover:text-accent hover:bg-subtle/60 dark:hover:bg-slate-800/40");
  const footSlots: Record<SidebarFootSlot, ReactNode> = {
    // The verify-email nudge docks here (sidebar card), not as a thin bar over
    // the content. The simple-mode exit sits in the same slot (permanent while
    // simple mode is on: the always-visible way to turn it off).
    notices: (
      <>
        <SimpleModeNotice variant="sidebar" />
        <EmailVerifyBanner variant="sidebar" />
      </>
    ),
    // Module quick-actions, capture first. Scan and Build share one row, Scan
    // on the left (the camera is reached for many times a day, so it is the
    // first thing under the nav); any other action takes a row of its own.
    actions: (
      <div data-tour="actions" className="flex flex-col gap-0.5">
        {/* Search closes the first row as an icon: Scan | Build | 🔍. It opens
            the ⌘K palette, a centered overlay, which beats an input crammed
            into a 208px column; a full row of its own cost the foot a line. */}
        <HeaderActions asRows trailing={(alone) => <SearchButton alone={alone} />} />
      </div>
    ),
    notifications: <NotificationsBell panelOnly asRow />,
    // The label queue lives as a foot row here (not a floating pill) so it
    // reads as workspace chrome with its neighbours; renders nothing when the
    // queue is empty. The floating pill is suppressed in full-sidebar (App.tsx).
    // The queue's count is a badge on the Labels row (nav.count); this row
    // only stands in when the person took Labels out of their sidebar.
    labels: labelsEnabled && !labelsHasRow ? <LabelsBasket asRow orgSlug={activeSlug} getToken={getToken} /> : null,
    // Ongoing session modes (auto-print, …). Self-hides when the workspace has
    // no applicable live capability.
    live: <LiveBox mode="sidebar" slug={activeSlug} />,
    cobb: <ChatLauncher open={chatOpen} setOpen={setChatOpen} asRow />,
    divider: <div className="my-1 border-t border-line dark:border-slate-700" />,
    // Feedback is a "reach the makers" nudge, not a workspace tool, so it opens
    // the meta cluster under the rule rather than heading the foot. The
    // floating pill is suppressed in full-sidebar (App.tsx).
    feedback: <FeedbackWidget asRow />,
    // Configuration lives HERE, not behind the account menu: the menu detour
    // (open menu → Configuration → back into the sidebar) was the exact loop
    // the author flagged.
    configuration: !isFocused(activeOrg) && configurationReachable(activeOrg?.role) ? (
      <NavLink to="/configuration" className={footRowCls}>
        <Sliders size={16} className="shrink-0" />
        Configuration
      </NavLink>
    ) : null,
    // The person, on one row: the name opens Your account, the chevron beside
    // it opens the menu (a flyout to the right of the row).
    account: <UserMenu themed={!!skin} inline />,
  };
  const sidebarFoot = fullSide ? (
    <div ref={footRef} className="shrink-0 border-t-2 border-line dark:border-slate-700 px-1.5 py-1.5 flex flex-col">
      {SIDEBAR_FOOT_ORDER.map((slot) => (
        <Fragment key={slot}>{footSlots[slot]}</Fragment>
      ))}
    </div>
  ) : undefined;

  return (
    // grid-cols-1 pins the column to viewport width. We deliberately
    // do NOT set overflow-x on the outermost div — Chrome on macOS
    // suppresses the two-finger back/forward swipe gesture whenever
    // a page-level container clips horizontal overflow. The header
    // still clips its own nav (which scrolls horizontally), and
    // every page content is constrained by max-w-6xl + min-w-0 +
    // shrink-0 on flex children. If something does push wider than
    // viewport, that's a layout bug to fix locally rather than mask
    // here.
    <DriveProvider>
    <SkipToContent />
    {location.pathname === "/" && <SkipToAdd />}
    <RouteAnnouncer />
    {/* Only renders inside the desktop app, where the window has no title bar
        left to grab. A PINNED sidebar is sticky, so the band over it stays live
        while scrolled; everywhere else the band must yield once content can
        pass beneath it. */}
    <DesktopDragStrip pinned={navMode === "side" && !navAutoHide} topBar={!fullSide} />
    {tour.open && <GuidedTour steps={DASHBOARD_TOUR} onClose={tour.close} />}
    <div className="min-h-screen grid grid-rows-[auto_1fr] grid-cols-1">
      {/* capability-except html:raw: the workspace font's @font-face rule, CSS built by fontFaceCss from the skin, never a record's or an answer's words */}
      {fontFace && <style dangerouslySetInnerHTML={{ __html: fontFace }} />}
      {/* Header + the email-verify nudge share the grid's auto row, so the
          banner doesn't consume the 1fr content row. */}
      <div className="min-w-0">
      {/* The root is grid-rows-[auto_1fr] = exactly two row-children
          (header, main). The accent strip lives INSIDE the header as its
          top edge — a third grid child would steal the 1fr row and
          stretch the header. A thin branded edge over the (still neutral +
          readable) functional header; the Cobblr mark stays. */}
      {/* The status area, painted. On a phone the header collapses on scroll
          (intentional: the owner's word), and with it goes the only thing
          that stood between the page and the OS clock, so a card scrolled up
          under the status icons (#3069, IMG_0791). This strip is exactly the
          status-bar inset tall (env() is 0 in a plain browser tab, so it is
          nothing there), the page's own colour, under the header when the
          header is shown and alone when it is not: content scrolls under an
          opaque status area, the way a native screen does. Not a per-screen
          fix: every page under this shell gets it. */}
      <FloatingChrome
        anchor="top"
        yields={false}
        aria-hidden
        data-testid="status-area"
        className="z-20 md:hidden bg-canvas dark:bg-slate-800"
        style={{ height: "var(--inset-top)" }}
      />
      {/* The shell's own top chrome: in place (its spacer and its measurement
          live beside it in the grid) and it never yields, since every overlay
          sits above it anyway. In the full sidebar it is static at md+ (the
          md:static utility outranks the primitive's position, being later in
          the stylesheet). */}
      <FloatingChrome
        as="header"
        data-toolbar="bar"
        anchor="top"
        inPlace
        yields={false}
        ref={headerRef}
        className={`${fullSide ? "md:hidden md:static " : ""}z-30 border-b backdrop-blur overflow-x-clip max-md:transition-transform max-md:duration-200 motion-reduce:transition-none ${
          barHidden ? "max-md:-translate-y-full" : ""
        } ${envBanner ? envBanner.header : DEFAULT_HEADER}`}
        // paddingTop: the iOS status-bar safe area. In standalone (home-screen)
        // mode the webview is full-bleed, and without this the workspace name
        // renders UNDER the status-bar clock. env() is 0 in a normal browser
        // tab, so nothing changes there. e2e/mobile-overflow.mjs asserts it.
        style={{
          paddingTop: "var(--safe-top)",
          ...(skin ? { borderTop: "4px solid var(--app-accent)" } : {}),
        }}
      >
        {/* Header chrome spans the FULL window (no max-width cap) so the module
            nav gets the whole row; page content below stays centred at max-w-6xl. */}
        {/* pt-1 pb-3 on a phone, py-3 from md up.
            On a phone this row IS the whole navigation bar, and every point it
            spends comes out of the list underneath it. 16px around a ~28px row
            is 44px, the height iOS uses for a toolbar, and each control's own
            44px box (index.css, #6782) ends inside the bar, so it leaves with
            the bar when the bar hides; the wordmark stays clear of the status bar.

            Deliberately UNEVEN on a phone (pt-1 pb-3): the row rides high in
            the bar so it sits as close to the top of the screen as it can, which
            is the whole point of the bar there. Evening it out is the obvious
            tidy-up and would undo this.

            It reads the same in all three shells, which is the point. In the PWA
            and in a notched browser the webview is edge-to-edge, so
            `var(--safe-top)` on the header supplies the inset; in the
            native app iOS insets the WEBVIEW and env() is 0. Different routes,
            same final position, so this padding is the only knob and turning it
            moves all three together. */}
        {/* A phone on its side has the Dynamic Island or the notch at one side
            and rounded corners at both: the row keeps clear of them (#6782). */}
        {/* The row wraps ONLY when the name takes its own row (#9502). A row
            that may always wrap breaks a line before it shrinks anything, so a
            long name pushed the icons onto a second line under it instead of
            truncating: Scan sat on Home, and the bar grew 34 px once the name
            loaded, moving every control under a finger. */}
        <div ref={setBarRow} className={`desktop-topnav-pad pl-[max(20px,var(--inset-left))] pr-[max(20px,var(--inset-right))] pt-1 pb-3 md:py-3 flex ${nameOwnRow ? "max-md:flex-wrap" : ""} items-center gap-[6px] sm:gap-[12px] min-w-0`}>
          {/* Nav-placement flip (desktop): top bar ⇄ left sidebar. Sits LEFT
              of the wordmark, à la Vivaldi's panel toggle. Icon shows the
              layout you'd switch TO. */}
          <button
            type="button"
            onClick={flipNavMode}
            title={navMode === "top" ? "Switch navigation to a left sidebar" : "Switch navigation back to the top bar"}
            aria-label={navMode === "top" ? "Switch to sidebar navigation" : "Switch to top navigation"}
            className="hidden md:inline-flex shrink-0 p-1 rounded text-faint dark:text-slate-500 hover:text-accent transition"
          >
            {navMode === "top" ? <PanelLeft size={15} /> : <PanelTop size={15} />}
          </button>
          {/* Brand. On mobile the distinctive mark alone carries it and the
              "Cobblr" wordmark is dropped, so the WORKSPACE NAME (the real context)
              gets that ~100px instead of truncating. A wide desktop keeps the full
              mark + wordmark; below xl it is dropped too, with the env chip moved
              onto the mark: a phone on its side gets the desk header, and at 200%
              text the wordmark and chip ran the account menu 135 px off (#8423). */}
          <BrandHomeLink
            className={`relative flex items-center gap-2 hover:opacity-80 transition ${appMode && navSuffix ? "min-w-0" : "shrink-0"}`}
          >
            {/* The mark and the phone's env chip share one grid cell: the chip
                sits on the mark and adds no width while it fits, and the link
                is as wide as the chip when it does not, so the chip never
                spills out of its box to the left, under the screen's edge
                ("Test" ran 3 px past it, "Staging" ~30 px; #9153). */}
            <span className="grid items-center shrink-0">
              <span className="[grid-area:1/1] flex"><CobblestoneMark size={26} dot={envDot} /></span>
              {envBanner && (
                <span
                  className={`xl:hidden [grid-area:1/1] justify-self-end rounded px-[4px] py-[2px] text-[9px] font-bold uppercase tracking-widest ${envBanner.chip}`}
                >
                  {envBanner.label}
                </span>
              )}
            </span>
            <span className="hidden xl:inline font-display font-extrabold text-content dark:text-mortar-100">
              {productName()}
            </span>
            {/* Managed app: the wordmark IS the "Cobblr", so append the suffix
                here ("for Yarn") instead of a separate label that repeats it. */}
            {appMode && navSuffix && (
              <span className="min-w-0 font-display font-extrabold text-content dark:text-mortar-100 truncate" title={navSuffix}>
                {navSuffix}
              </span>
            )}
          </BrandHomeLink>
          {/* Desktop: the chip sits inline beside the wordmark (room to spare). */}
          {envBanner && (
            <button
              type="button"
              onClick={demoToast}
              className={`hidden xl:inline-block shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-widest ${envBanner.chip}`}
              title={`You are on the ${envBanner.label} environment, not production. Click: fire a sample toast.`}
            >
              {envBanner.label}
            </button>
          )}
          {/* Platform workspace: a "/" divider + the workspace logo + switcher.
              A managed app shows none of this — its name is already the
              wordmark suffix ("cobblr for Yarn"), and there's nothing to
              switch to. */}
          {!appMode && (
            <>
              {/* Not on a phone: the mark and the name read as two things without
                  it, and its 14 px are the name's (#9278). */}
              <span aria-hidden className="hidden md:inline text-faint dark:text-slate-500 shrink-0">/</span>
              {/* Workspace logo — the builder's brand, alongside the Cobblr mark. */}
              {wsLogo && (
                <img
                  src={wsLogo}
                  alt=""
                  className="w-6 h-6 rounded object-contain shrink-0 border border-line dark:border-slate-700"
                />
              )}
              {/* min-w-0 (not shrink-0): if the row is still too tight, the
                  workspace name truncates here FIRST, keeping the right-side menu
                  button on-screen instead of clipping it. On a phone where that
                  would leave it under six characters' room (text at 200%, a
                  320 px screen), it takes a row of its own under the bar
                  instead, and reads whole there (#9502), 14 px further
                  down so its 44 px target clears Home's (#9561). */}
              <div
                ref={setNameBox}
                data-tour="workspace"
                data-own-row={nameOwnRow ? "" : undefined}
                className={`min-w-0 ${nameOwnRow ? "max-md:order-last max-md:basis-full max-md:mt-[14px]" : ""}`}
              >
                <WorkspaceSwitcher />
              </div>
            </>
          )}

          {/* Center nav (desktop): a single non-wrapping row. ModuleNav
              measures its own width and folds any links that don't fit
              into a trailing "more ▾" dropdown — so it never wraps to a
              second line (the author's ask) and nothing past the fold is lost.
              Hidden on mobile — MobileNav takes over. ModuleNav itself drops
              its platform affordances (dashboard, Configuration gear) in
              app mode. */}
          {navMode === "top" ? (
            <ModuleNav quiet={tour.open} />
          ) : (
            <div className="hidden md:block flex-1 min-w-0" />
          )}

          {/* Right cluster (desktop) — never shrinks. The cryptic icon
              row (super-admin / calendar / configuration / profile /
              theme / sign-out) is folded into UserMenu; scan, search +
              notifications stay as their own affordances. */}
          <div data-tour="actions" className="hidden md:flex items-center gap-[4px] shrink-0">
            {/* Module-contributed critical quick-actions (e.g. scan). */}
            <HeaderActions />
            <SearchBar />
            <NotificationsBell />
            {/* Ask-Cobblr launcher — a header button, not a floating FAB. */}
            <ChatLauncher open={chatOpen} setOpen={setChatOpen} />
            <UserMenu themed={!!skin} />
          </div>

          {/* Mobile: the right cluster sits at the edge by its own ml-auto. The
              scan quick-action + AI launcher live here too (were desktop-only)
              so the phone navbar has the buttons, not just the hamburger. An
              empty spacer here cost the name a 6 px gap of its own, and
              "Sam's Workshop" came out 2 px short on an iPhone SE (#9561). */}
          {/* Each icon here is padded in px, as its icon is sized, and so are the
              bar's sides and gaps: in rem the six of them doubled with the
              phone's text at 200%, ran the menu 15 px off the screen (18 on a
              320 px phone) and left the workspace name no room (#8423). */}
          {/* No gap between them: each icon's own 6 px padding already keeps
              the glyphs 12 px apart, and the 8 px the gaps took are the name's.
              Only the capture actions sit here; the builder's (Build) are rows
              in the menu, so an owner's workspace name is whole beside the
              rest (#9278). */}
          <div className="shrink-0 md:hidden flex items-center ml-auto">
            <HeaderActions only="capture" />
            {/* An app-mode workspace keeps its menu to the app, the same way
                the menu leaves search out there. */}
            <PhoneHeaderShortcuts search={!appMode} />
            <ChatLauncher open={chatOpen} setOpen={setChatOpen} />
            <MobileNav />
          </div>
        </div>
      </FloatingChrome>
      {/* Holds the fixed bar's place on mobile, so the banners and the page do
          not start underneath it. Its height is MEASURED rather than assumed —
          the bar grows with the env chip, a skin's accent edge and the status-bar
          inset. Desktop needs none: the header is `md:static` and still in flow.
          It keeps its height while the bar is hidden, on purpose — reserving the
          space means an upward flick reveals the bar over the page instead of
          shoving the content down under your thumb. */}
      <div className={fullSide ? "md:hidden" : ""} aria-hidden style={{ height: barH }} />
      {/* THE right-hand rail, and the tabs that share it.
          Tabs are mounted HERE, not by the rail, and stay mounted while it is
          closed — that is what keeps Cobb's conversation alive across
          close/reopen. Each tab portals itself into the rail's chrome when it
          is the active one (docs/design-decisions/discussion-and-the-side-rail.md).
          Exactly one mount per tab: a second is a second conversation stacked
          over the first (ChatWidget.test.ts pins this). */}
      <SideRail open={chatOpen} setOpen={setChatOpen} initialTab={restoreTab}>
        {panelsWanted && <ChatPanel open={chatOpen} setOpen={setChatOpen} />}
        {panelsWanted && <DiscussionTab />}
        <PinnedTab />
      </SideRail>

        {!fullSide && <SimpleModeNotice />}
        <AddressQuestionBanner />
        {!fullSide && <EmailVerifyBanner />}
      </div>

      {/* Modals center within the CONTENT area: publish the reserved edges
          (pinned sidebar left, chat panel right) for platform-web's Modal.
          Auto-hide mode reserves nothing — the panel overlays content. */}
      <PublishModalInsets left={navMode === "side" && !navAutoHide ? "14rem" : "0px"} right={chatOpen ? "456px" : "0px"} />
      {/* When the Ask-Cobblr panel (fixed 440px right sidebar) is open, reserve
          its width on wide screens so the centered content shifts LEFT into its
          margin and the two coexist — no overlap, no compression (xl+ has room). */}
      <div className="min-w-0 flex items-stretch">
        {/* Pinned sidebar: an in-flow skinny column. Sticks under the fixed
            header as the page scrolls, owns its own scrollbar when the nav
            outgrows the screen. Desktop-only: mobile keeps the hamburger
            regardless of mode. */}
        {navMode === "side" && !navAutoHide && (
          <aside className="hidden md:block w-56 shrink-0 border-r border-line dark:border-slate-800 bg-surface/60 dark:bg-slate-900/60">
            {/* The sticky inner wrapper starts under the fixed header (the
                shell's --app-header-bottom, 0 in sidebar-only mode where there
                is no bar) and caps at the room left below it, scrolling
                internally. It used to start at the viewport top, so once the
                page scrolled the column's first rows sat under the bar. */}
            <div className={"sticky-under-header flex flex-col overflow-hidden " + (fullSide ? "h-dvh" : "fill-under-header")}>
              <SidebarNav head={sidebarHead} foot={sidebarFoot} controls={sidebarControls} />
            </div>
          </aside>
        )}
        {/* Auto-hiding sidebar: a 10px hover strip on the window's left edge
            slides the panel over the content (Vivaldi's auto-hide) — the page
            keeps its full width until you reach for it. */}
        {/* pointer-events-none on the container: its layout box is the full
            panel width even while the panel is translated off-screen, and it
            must never eat clicks meant for the header/content beneath it.
            The strip + panel re-enable their own pointer events. */}
        {navMode === "side" && navAutoHide && (
          <FloatingChrome anchor="top" inPlace yields={false} className="hidden md:block right-auto bottom-0 z-40 group/snav pointer-events-none" style={{ top: hideTop }}>
            <div className="pointer-events-auto absolute inset-y-0 left-0 w-2.5 border-l-2 border-line dark:border-slate-700 group-hover/snav:border-accent transition" />
            <aside className="pointer-events-auto h-full w-56 flex flex-col overflow-hidden -translate-x-full group-hover/snav:translate-x-0 focus-within:translate-x-0 transition-transform duration-150 border-r border-line dark:border-slate-700 bg-surface dark:bg-slate-900 group-hover/snav:shadow-xl focus-within:shadow-xl">
              <SidebarNav head={sidebarHead} foot={sidebarFoot} controls={sidebarControls} />
            </aside>
          </FloatingChrome>
        )}
      {/* The side insets of a phone on its side are the page's too (#6782). */}
      <main id={MAIN_ID} tabIndex={-1} className={`focus:outline-none flex-1 min-w-0 transition-[padding] duration-200 pl-[var(--inset-left)] pr-[var(--inset-right)] ${chatOpen ? "xl:pr-[456px]" : ""}`}>
        {/* pb clears the mobile bottom action bar; md+ has no bar. */}
        {/* `page-shell` carries the max-width in CSS so a page can widen it
            with usePageWidth("wide") — see index.css. A wide TABLE is
            unreadable in a 6xl column and fine at full width; prose is the
            other way round, which is why this is opt-in per page. */}
        {/* 8px of gutter on a phone, 20px from sm. No guidance asks for more:
            the platform margins (16pt, 16dp) are readability defaults for
            text, and the text keeps its inset inside each card; a card runs
            near the edge the way a plain list row does (the owner, #2982). */}
        <div className="page-shell w-full px-2 sm:px-5 py-6 pb-20 md:pb-6">
          {/* Per-page boundary: a crash in one page shows a fallback but
              keeps the nav/chrome, and keying on pathname resets it when
              you navigate away. Also catches lazy-chunk load errors that
              the Suspense fallback doesn't. */}
          {/* What a one-tap filing just did, on the record it opened, once. */}
          <JustFiledNotice />
          <ErrorBoundary key={location.pathname} scope="page">
            {/* A page for a module that is off offers only turning it on. */}
            <ModuleOffGate>
              <AiNoticeGiven when={chatOpen && railTab === "cobb" && (aiStatus?.reason === "not_entitled" || aiStatus?.reason === "not_shared")} reason={aiStatus?.reason}>
                {/* A page's code arriving waits here, in the page's own room:
                    with no boundary of its own, a lazy page reached the one
                    around the whole shell, and the header, the nav and every
                    bar went blank under "loading…" on every first load
                    (#6635). aria-busy: not settled (wait-settled.mjs). */}
                <Suspense fallback={<div aria-busy="true" data-page-code-arriving className="min-h-[60vh]" />}>
                  {/* Every page shows once its first reads have answered,
                      so none moves a control under a finger by default
                      (#8414); usePageShowsAtOnce opts out. */}
                  <PageHoldsStill>
                    <CurrentListAccessSettings />
                    <Outlet />
                  </PageHoldsStill>
                </Suspense>
              </AiNoticeGiven>
            </ModuleOffGate>
          </ErrorBoundary>
        </div>
      </main>
      </div>
      {/* App-wide hardware-scanner intake: a physical barcode scan registers
          from any screen (off the Scan tab) and always toasts — no silent drop.
          Stands down on the Scan page, which owns the wedge there. */}
      {activeSlug ? <GlobalScanWedge activeSlug={activeSlug} /> : null}
      <PhotoCaptureHost />
      {/* Quick Access — pinned Knowledge Base entries, one tap from any page
          (renders only when the knowledge module is enabled). */}
      {activeSlug ? <QuickAccess activeSlug={activeSlug} /> : null}
      {/* ⌘K — do or find anything (redesign B4). */}
      <CommandPalette />
      {/* The palette's "Add a thing": the dashboard's capture, from anywhere. */}
      {activeSlug ? <QuickAddSheet slug={activeSlug} /> : null}
      {/* ? — every key the app answers to, from the one registry. */}
      <ShortcutsSheet />
      {/* Bring your spreadsheet: one sheet, opened from any door (openSheetImport). */}
      {activeSlug ? <SheetImportHost /> : null}
      {/* Stale-tab nudge: deploys are frequent; open tabs must find out. */}
      <NewVersionNudge />
      {/* Feature 3 folds into the Live box now: the drive prompt + indicator are
          rendered by LiveBox; DriveProvider (wrapping the shell) is the headless
          SSE transport + presence overlay. Floating mount for non-full-sidebar
          layouts (mobile / top-bar); full-sidebar uses the sidebar-foot mount. */}
      {!fullSide && activeSlug && <LiveBox mode="floating" slug={activeSlug} />}
    </div>
    </DriveProvider>
  );
}


/** Publish the shell's reserved edges as CSS vars on <html> so overlays
 *  (platform-web Modal) can center within the content area. */
function PublishModalInsets({ left, right }: { left: string; right: string }) {
  useEffect(() => {
    const el = document.documentElement;
    el.style.setProperty("--modal-inset-left", left);
    el.style.setProperty("--modal-inset-right", right);
    return () => {
      el.style.removeProperty("--modal-inset-left");
      el.style.removeProperty("--modal-inset-right");
    };
  }, [left, right]);
  return null;
}

/** The sidebar's Search row. It is the second way to any app (the palette
 *  finds apps, things and settings by name), and the first few times it says
 *  so, since a bare "Search" reads as searching this page (#3883). */
