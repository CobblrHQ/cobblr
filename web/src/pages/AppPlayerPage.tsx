// App Player — renders a WorkspaceApp (H1, Tier A) for a worker in the
// member portal. The app is a structured composition: pages → blocks.
// Every block resolves through the kernel's capability + field-read-
// scope (H2) boundary — a `view` block shows only the fields the
// viewer's capabilities allow (parts, not prices), with zero per-app
// work. The player just orchestrates the existing view/entity/action
// endpoints; it has no privileged data path.
//
// This file ships the standalone blocks (view / stat / markdown). The
// interactive blocks (action / form / record / scan) land next; an
// unknown/not-yet-supported block renders a small placeholder rather
// than breaking the page.

import { productName } from "@cobblr/platform-web";
import { viewerMayReadSource } from "@cobblr/platform-contract/viewer-reads";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, LogOut, LayoutDashboard, LayoutGrid, ChevronDown, Maximize2 } from "lucide-react";
import { useAuth } from "../auth/AuthContext";
import { usePageTitle, OverlayLayer, AnchoredPopover } from "@cobblr/platform-web";
import { api, ApiError, type AppBlock, type AppTheme } from "../lib/api";
import { appPagePath, pageFacts, pageIndexOf } from "../lib/app-page";
import { displaySearch, isFullDisplay } from "../lib/full-display";
import { useWallContact } from "../lib/wall-contact";
import { keepStationScreenAwake } from "../lib/screen-awake";
import { passes } from "../lib/keep-trying";
import { AppCodeNotice, BlockRenderer, RecordView, type WallDraw } from "../features/apps/AppBlocks";
import { AppFullDisplay, type WallHandles } from "../components/AppFullDisplay";
// Per-surface theme → CSS variables. Shared with the member portal so the
// launcher can wear the same brand. See web/src/lib/appTheme.ts.
import { btnStyle, fontFaceCss, mutedStyle, textStyle, themeWrapperStyle } from "../lib/appTheme";
import { useCapabilitiesFor } from "../lib/can";

const noContactYet = () => `No contact with ${productName()} yet. Trying again.`;

export function AppPlayerPage({ viewerSlug, viewerAppSlug }: { viewerSlug?: string; viewerAppSlug?: string } = {}) {
  const params = useParams<{ slug: string; appSlug: string; page?: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const slug = viewerSlug ?? params.slug;
  const appSlug = viewerAppSlug ?? params.appSlug;
  const caps = useCapabilitiesFor(slug);
  const viewer = !!viewerSlug || caps?.role === "viewer";
  const { user, logout } = useAuth();
  const full = isFullDisplay(location);
  const contact = useWallContact(full);
  const leaveFull = () => navigate({ pathname: location.pathname, search: displaySearch(location.search, false) }, { replace: true });

  const sources = useQuery({ queryKey: ["app-sources", slug], queryFn: () => api.listAppSources(slug!), enabled: viewer && !!slug, staleTime: 60_000, refetchInterval: viewer ? 30_000 : false });
  const app = useQuery({
    queryKey: ["app", slug, appSlug],
    queryFn: () => api.getApp(slug!, appSlug!),
    enabled: !!slug && !!appSlug,
    // Nobody reloads a wall screen: it hears of a change to the app, and of Cobblr being back, by asking.
    refetchInterval: (q) => (passes(q.state.error) ? 10_000 : full ? 60_000 : viewer ? 30_000 : false),
  });
  usePageTitle(app.data?.name ?? "App");

  if (!slug || !appSlug) return null;
  const starting = app.isLoading || (viewer && sources.isLoading);
  if (starting || (!app.data && passes(app.error))) {
    const words = (
      <div role="status" className="text-xs text-faint italic p-6" data-testid="app-starting">
        {starting ? "Loading…" : noContactYet()}
      </div>
    );
    return full ? (
      <AppFullDisplay name="App" theme={null} silentSince={contact.silentSince} onLeave={leaveFull}>{words}</AppFullDisplay>
    ) : words;
  }
  if (!app.data || (app.error instanceof ApiError && [401, 403, 404].includes(app.error.status))) {
    return (
      <div className="space-y-4">
        {/* The launcher, never the portal root: a portal with one app (or a
            default one) lands straight back in it, so Back looped (#6044). */}
        <Link
          to={viewer ? "/apps" : `/portal/${slug}?all=1`}
          className="inline-flex items-center gap-1.5 text-xs text-muted hover:text-accent"
          data-testid="app-back"
        >
          <ArrowLeft size={12} /> All apps
        </Link>
        <div className="text-sm text-muted py-8 text-center" data-testid="app-unavailable">
          <p className="italic">This app isn't available to you.</p>
          <p className="mt-1">Ask whoever runs this workspace to share it with you, or open another app from All apps.</p>
        </div>
      </div>
    );
  }

  const drawable = (block: AppBlock) => block.type === "source" && viewerMayReadSource(sources.data?.items.find(source => source.source === block.source), block.options);
  const pages = (app.data.pages ?? []).map(page => viewer ? { ...page, blocks: page.blocks.filter(drawable) } : page);
  // The page is the address's, so a reload and a bookmark come back to it. A shop viewer's address has no room
  // for one after the app (viewerPageAt), so theirs is a query parameter.
  const named = viewerSlug ? new URLSearchParams(location.search).get("page") : params.page;
  const pageIdx = pageIndexOf(pages, named);
  const page = pages[pageIdx];
  const facts = pageFacts(pages, pageIdx);
  function openPage(i: number) {
    const to = pages[i];
    if (!to || i === pageIdx) return;
    const search = new URLSearchParams(location.search);
    if (viewerSlug) search.set("page", to.slug);
    const query = search.toString();
    navigate({ pathname: viewerSlug ? location.pathname : `/portal/${slug}${appPagePath(appSlug!, to.slug)}`, search: query ? `?${query}` : "" });
  }
  const theme = app.data.theme ?? null;

  // Page-tabs (only when >1 page) + the block stack — shared between the
  // in-portal (unthemed) and full-bleed (themed) shells.
  const tabsEl = pages.length > 1 && (
    <div role="tablist" aria-label="Pages" className="flex flex-wrap gap-1 mt-2">
      {pages.map((p, i) => (
        <button
          key={p.slug}
          type="button"
          role="tab"
          aria-selected={i === pageIdx}
          onClick={() => openPage(i)}
          className={
            "min-h-11 inline-flex items-center gap-1 px-3 rounded-md text-sm transition " +
            (i === pageIdx
              ? "bg-cobble-600 text-white"
              : "text-muted dark:text-slate-400 hover:bg-subtle dark:hover:bg-slate-800")
          }
          style={i === pageIdx ? btnStyle(theme) : mutedStyle(theme)}
        >
          {i === pageIdx && <Check size={14} strokeWidth={2.5} aria-hidden data-picked-mark />}
          {p.title}
        </button>
      ))}
    </div>
  );
  const block = (b: AppBlock, i: number, wall: WallDraw | null) => (
    <BlockRenderer key={`${page!.slug}:${i}:${contact.returns}`} page={facts} slug={slug} appSlug={appSlug} block={b} caps={caps ?? undefined} theme={theme} codeRuns={app.data!.code?.runs_for_you !== false} wall={wall} />
  );
  const noticeEl = viewer ? null : <AppCodeNotice slug={slug} appSlug={appSlug} app={app.data} theme={theme} />;
  const blocksEl =
    !page || page.blocks.length === 0 ? (
      <div className="text-xs text-faint italic py-8 text-center" style={mutedStyle(theme)}>
        {viewer ? "This app cannot be drawn for a shop viewer." : "This page has no blocks yet."}
      </div>
    ) : (
      <div className="space-y-5">
        {page.blocks.map((b, i) => block(b, i, null))}
      </div>
    );

  // ── Full screen → the app alone, for a screen nobody stands at ──
  if (full) {
    const handles: WallHandles = { touched: contact.touched };
    const blocks = page?.blocks ?? [];
    const alone = blocks.length === 1 && blocks[0]!.type === "custom";
    return (
      <AppFullDisplay name={app.data.name} theme={theme} silentSince={contact.silentSince} onLeave={leaveFull}>
        {alone ? (
          block(blocks[0]!, 0, { ...handles, fills: "alone" })
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto flex flex-col gap-4 p-4">
            {blocks.length === 0
              ? blocksEl
              : blocks.map((b, i) =>
                  b.type === "custom" && b.height === "fill" ? (
                    <div key={i} className="flex-1 min-h-[320px] flex flex-col">{block(b, i, { ...handles, fills: "beside" })}</div>
                  ) : (
                    <div key={i} className="shrink-0">{block(b, i, { ...handles, fills: null })}</div>
                  ),
                )}
          </div>
        )}
      </AppFullDisplay>
    );
  }
  const fullLink = (
    <Link to={{ pathname: location.pathname, search: displaySearch(location.search, true) }} className="inline-flex items-center gap-1 hover:opacity-80 transition" aria-label="Full screen" title="Full screen: only the app, for a screen on a wall" data-testid="app-full-link">
      <Maximize2 size={13} /> <span className="hidden sm:inline">Full screen</span>
    </Link>
  );

  // ── Themed → full-bleed standalone app ──
  // A theme means "this should look like the builder's app, not Cobblr."
  // So it OWNS the viewport: a fixed, theme-coloured surface portaled to
  // <body> (escaping the portal shell's backdrop-blur trap) covers the
  // Cobblr header + background entirely. The themed top bar carries the
  // app's own logo/name AND the identity controls the Cobblr header would
  // have had — who you are, Log out (everyone), and a Dashboard hop for
  // dual-access (owner/admin) users. App-only users just get Exit + Log
  // out; the standalone look never strands anyone without a way out.
  if (theme) {
    const isAdmin = caps?.all === true;
    const ff = fontFaceCss(theme);
    return createPortal(
      <OverlayLayer className="z-50 overflow-y-auto" style={themeWrapperStyle(theme)}>
        {ff && <style>{ff}</style>}
        <div className="min-h-full max-w-3xl mx-auto px-5 py-7 sm:py-9 space-y-6">
          <div className="flex items-start justify-between gap-4 border-b pb-3" style={{ borderColor: "var(--app-border)" }}>
            <div className="min-w-0 flex items-center gap-3">
              {theme.logo && (
                // EXTERNAL-IMAGE-OK: an app theme assetRef (data: URL or hosted URL).
                <img src={theme.logo} alt="" className="w-9 h-9 rounded object-contain shrink-0" />
              )}
              <div className="min-w-0">
                <h1 className="text-2xl font-bold truncate leading-tight" style={textStyle(theme)}>
                  {app.data.name}
                </h1>
                {tabsEl}
              </div>
            </div>
            <div className="flex items-center gap-3 shrink-0 text-xs" style={mutedStyle(theme)}>
              {user?.display_name && <span className="hidden sm:inline">{user.display_name}</span>}
              {!viewer && <AppSwitcher slug={slug} currentSlug={appSlug} theme={theme} />}
              {fullLink}
              {isAdmin && (
                <Link to="/" className="inline-flex items-center gap-1 hover:opacity-80 transition" aria-label="Dashboard" title="Dashboard: switch to the admin view">
                  <LayoutDashboard size={13} /> <span className="hidden sm:inline">Dashboard</span>
                </Link>
              )}
              <Link to={viewer ? "/apps" : `/portal/${slug}`} className="inline-flex items-center gap-1 hover:opacity-80 transition" title="Back to the portal">
                <ArrowLeft size={13} /> Exit
              </Link>
              <button type="button" onClick={logout} className="inline-flex items-center gap-1 hover:opacity-80 transition" aria-label="Log out" title="Log out">
                <LogOut size={13} /> <span className="hidden sm:inline">Log out</span>
              </button>
            </div>
          </div>
          {(app.error || (viewer && sources.isError)) && <p role="status">Could not refresh. Showing the last answer.</p>}
          {noticeEl}
          {blocksEl}
        </div>
      </OverlayLayer>,
      document.body,
    );
  }

  // ── Unthemed → renders inside the Cobblr portal shell, as before ──
  return (
    <div className="space-y-5">
      <Link
        to={viewer ? "/apps" : `/portal/${slug}?all=1`}
        className="inline-flex items-center gap-1.5 text-xs text-muted dark:text-slate-400 hover:text-accent"
        data-testid="app-back"
      >
        <ArrowLeft size={12} /> All apps
      </Link>

      <div className="border-b border-line dark:border-slate-700 pb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-content dark:text-mortar-100">
            {app.data.name}
          </h1>
          {tabsEl}
        </div>
        <div className="flex items-center gap-3 text-xs text-muted dark:text-slate-400 shrink-0 pt-1">
          {!viewer && <AppSwitcher slug={slug} currentSlug={appSlug} theme={null} />}
          {fullLink}
        </div>
      </div>

      {(app.error || (viewer && sources.isError)) && <p role="status">Could not refresh. Showing the last answer.</p>}
      {noticeEl}
      {blocksEl}
    </div>
  );
}

/** In-app switcher (worker-navigation-and-identity.md, Phase 2): flip to
 *  another app you can open without bouncing to the portal. Renders only
 *  when there's somewhere to go (≥1 OTHER openable app). The portal stays
 *  reachable as the fallback via "All apps" (?all=1, which suppresses the
 *  auto-land). Styles to the app's theme when one is set. */
function AppSwitcher({ slug, currentSlug, theme }: { slug: string; currentSlug: string; theme?: AppTheme | null }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const apps = useQuery({ queryKey: ["portal-apps", slug], queryFn: () => api.listApps(slug) });
  const others = (apps.data?.items ?? []).filter((a) => a.slug !== currentSlug);
  if (others.length === 0) return null;
  const menuStyle: React.CSSProperties | undefined = theme
    ? // The menu is drawn at the end of the page, outside the app's own wrapper, so it carries the theme's colours and font itself.
      { ...themeWrapperStyle(theme), background: "var(--app-surface)", borderColor: "var(--app-border)", color: "var(--app-text)", borderRadius: "var(--app-radius)" }
    : undefined;
  const menuClass = theme
    ? "w-max min-w-[11rem] border py-1 text-sm shadow-lg"
    : "w-max min-w-[11rem] rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 py-1 text-sm shadow-lg";
  return (
    <div>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1 hover:opacity-80 transition"
        style={mutedStyle(theme)}
        aria-label="Apps"
        title="Apps: switch app"
      >
        <LayoutGrid size={13} /> <span className="hidden sm:inline">Apps</span> <ChevronDown size={11} />
      </button>
      {open && (
          <AnchoredPopover anchor={trigger} align="right" onClose={() => setOpen(false)} aria-label="Apps" className={menuClass} style={menuStyle}>
            {others.map((a) => (
              <Link
                key={a.slug}
                to={`/portal/${slug}/app/${a.slug}`}
                onClick={() => setOpen(false)}
                className="block px-3 py-1.5 hover:opacity-80 truncate"
              >
                {a.name}
              </Link>
            ))}
            <Link
              to={`/portal/${slug}?all=1`}
              onClick={() => setOpen(false)}
              className="block px-3 py-1.5 hover:opacity-80 border-t"
              style={{ ...mutedStyle(theme), borderColor: theme ? "var(--app-border)" : undefined }}
            >
              All apps…
            </Link>
          </AnchoredPopover>
      )}
    </div>
  );
}

/** A record opened on a wall screen and not touched for this long. */
const LEFT_ALONE_MS = 3 * 60_000;

/** Record route within an app: /portal/:slug/app/:appSlug/r/:kind/:id.
 *  Where a clicked view row lands — the record + its actions. */
export function AppRecordPage() {
  const { slug, appSlug, kind, id } = useParams<{
    slug: string;
    appSlug: string;
    kind: string;
    id: string;
  }>();
  usePageTitle("Record");
  // The page the record was opened from; a record opened by its own address goes back to the app's first.
  const { pathname, state } = useLocation();
  const navigate = useNavigate();
  const from = state as { appPage?: unknown; appSearch?: unknown } | null;
  const appSearch = typeof from?.appSearch === "string" ? from.appSearch : "";
  const appPath = `/portal/${slug}${appPagePath(appSlug ?? "", typeof from?.appPage === "string" ? from.appPage : null)}`;
  // Opened from a wall screen by somebody who then walked away: the wall goes back to its app.
  const fromWall = isFullDisplay({ pathname, search: appSearch });
  const goBack = useRef(() => {});
  goBack.current = () => navigate({ pathname: appPath, search: appSearch }, { replace: true });
  useEffect(() => {
    if (!fromWall) return;
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => { clearTimeout(timer); timer = setTimeout(() => goBack.current(), LEFT_ALONE_MS); };
    wait();
    const seen = ["pointerdown", "keydown", "scroll"] as const;
    for (const kind of seen) window.addEventListener(kind, wait, true);
    const sleep = keepStationScreenAwake(document, navigator.wakeLock);
    return () => {
      clearTimeout(timer);
      for (const kind of seen) window.removeEventListener(kind, wait, true);
      sleep();
    };
  }, [fromWall]);
  if (!slug || !appSlug || !kind || !id) return null;
  return (
    <div className="space-y-5">
      <Link
        to={{ pathname: appPath, search: appSearch }}
        className="inline-flex items-center gap-1.5 text-xs text-muted dark:text-slate-400 hover:text-accent"
      >
        <ArrowLeft size={12} /> back
      </Link>
      <RecordView
        slug={slug}
        appSlug={appSlug}
        kind={decodeURIComponent(kind)}
        id={decodeURIComponent(id)}
      />
    </div>
  );
}
