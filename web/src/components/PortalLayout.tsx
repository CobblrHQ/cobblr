// Member portal shell — the slimmed-down front-end for non-admin
// users. Same auth + data layer as the admin shell; different chrome.
//
// What it strips out vs AppLayout: module nav, configuration link,
// search (for now), notifications bell.
//
// What it adds: a BRANDED shell. The per-workspace portal is the
// builder's, not Cobblr's (worker-navigation-and-identity.md §4), so it
// wears a full token theme — an explicit `portal_config.theme_tokens`
// override if set, otherwise INHERITED from the workspace's default-app
// (or sole-app) theme. Unthemed workspaces render in Cobblr chrome
// exactly as before. Header from portal_config (display_name, logo),
// curated nav from pinned_views, optional welcome markdown on the root.
//
// See docs/modules/member-portal-and-permissions.md +
// worker-navigation-and-identity.md.

import { MAIN_ID, RouteAnnouncer, SkipToContent } from "./a11y/shell-landmarks";
import { Link, Outlet, useLocation, useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { DoorOpen, LogOut, Moon, Settings, Sun } from "lucide-react";
import { useState } from "react";
import { LeaveWorkspaceModal } from "./LeaveWorkspaceModal";
import { api, type AppTheme, type PortalConfig } from "../lib/api";
import { shellForRole } from "@cobblr/platform-contract/org-roles";
import { productWorkAreas } from "../lib/product";
import { useAuth } from "../auth/AuthContext";
import { useTheme } from "../theme/ThemeContext";
import { fontFaceCss, mutedStyle, textStyle, themeWrapperStyle } from "../lib/appTheme";
import { useCapabilitiesFor } from "../lib/can";
import { isFullDisplay } from "../lib/full-display";

export function PortalLayout() {
  const { slug } = useParams<{ slug: string }>();
  const { user, logout } = useAuth();
  const [leaving, setLeaving] = useState(false);
  const { theme, toggle } = useTheme();
  const navigate = useNavigate();
  const wall = isFullDisplay(useLocation());

  const config = useQuery({
    queryKey: ["portal-config", slug],
    queryFn: () => api.getPortalConfig(slug!),
    enabled: !!slug,
  });

  const caps = useCapabilitiesFor(slug);

  // Apps the caller can open — used both to inherit the launcher skin and
  // (in PortalHomePage) to render the launcher tiles.
  const apps = useQuery({
    queryKey: ["portal-apps", slug],
    queryFn: () => api.listApps(slug!),
    enabled: !!slug,
  });

  // The admin tier sees a "Back to admin" link so they can hop between
  // shells without typing the URL. `all` is the server's answer to which
  // roles that is. A member's shell is the workspace too (#3122); their
  // link says so, and a guest, whose shell is this, gets none.
  const isAdmin = caps?.all === true;
  const hasWorkspace = !!caps && shellForRole(caps.role, productWorkAreas) === "workspace";

  const portalConfig: PortalConfig = config.data?.config ?? { pinned_views: [] };
  const headerName = portalConfig.display_name || config.data?.org_name || "Portal";

  // ── Effective launcher theme ──────────────────────────────────────
  // Override wins; else inherit the default-app's (or the sole app's)
  // theme so the portal feels like the product, not Cobblr. null →
  // unchanged Cobblr chrome.
  const appItems = apps.data?.items ?? [];
  const inheritSlug =
    portalConfig.default_app && appItems.some((a) => a.slug === portalConfig.default_app)
      ? portalConfig.default_app
      : appItems.length === 1
        ? appItems[0]!.slug
        : null;
  const inherited = appItems.find((a) => a.slug === inheritSlug)?.theme ?? null;
  const skin: AppTheme | null = portalConfig.theme_tokens ?? inherited ?? null;
  const fontFace = fontFaceCss(skin);
  const headerLogo = portalConfig.logo_path || skin?.logo || null;

  return (
    <div
      className="min-h-screen grid grid-rows-[auto_1fr] grid-cols-1"
      style={themeWrapperStyle(skin)}
    >
      <SkipToContent />
      <RouteAnnouncer />
      {/* capability-except html:raw: the workspace font's @font-face rule, CSS built by fontFaceCss from the skin, never a record's or an answer's words */}
      {fontFace && <style dangerouslySetInnerHTML={{ __html: fontFace }} />}
      {!wall && <header
        className="border-b border-line dark:border-slate-700 bg-surface dark:bg-slate-900/80 backdrop-blur"
        style={skin ? { background: "var(--app-surface)", borderColor: "var(--app-border)" } : undefined}
      >
        <div className="max-w-5xl mx-auto pl-[max(1.25rem,var(--inset-left))] pr-[max(1.25rem,var(--inset-right))] py-3 flex items-center gap-3 min-w-0">
          <Link
            to={`/portal/${slug}`}
            className="flex items-center gap-2 hover:opacity-80 transition min-w-0"
          >
            {headerLogo && (
              <img
                src={headerLogo}
                alt=""
                className="w-7 h-7 shrink-0 rounded object-cover border border-line dark:border-slate-700"
                style={skin ? { borderColor: "var(--app-border)" } : undefined}
              />
            )}
            <span
              className="min-w-0 font-display font-extrabold text-content dark:text-mortar-100 truncate"
              style={textStyle(skin)}
              title={headerName}
            >
              {headerName}
            </span>
          </Link>

          <div className="flex-1" />

          <div className="flex items-center gap-1 shrink-0">
            {hasWorkspace && (
              <button
                onClick={() => navigate("/")}
                className="text-[11px] uppercase tracking-widest text-faint dark:text-slate-500 hover:text-accent transition px-2 py-1"
                style={mutedStyle(skin)}
                title={isAdmin ? "Switch to the admin shell" : "Open the workspace"}
              >
                <Settings size={11} className="inline -mt-0.5 mr-1" />
                {isAdmin ? "admin" : "workspace"}
              </button>
            )}
            <span
              className="text-xs text-muted dark:text-slate-400 hidden md:inline"
              style={mutedStyle(skin)}
            >
              {user?.display_name}
            </span>
            {/* A full skin owns the colours, so the per-user light/dark
                toggle would just fight it — hide it when themed. */}
            {!skin && (
              <button
                aria-label={theme === "dark" ? "Switch to light" : "Switch to dark"}
                onClick={toggle}
                className="text-faint dark:text-slate-500 hover:text-content dark:hover:text-mortar-100 transition p-1.5"
                title={theme === "dark" ? "Switch to light" : "Switch to dark"}
              >
                {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
              </button>
            )}
            {/* A guest lands here and nowhere else, so leaving has to be here:
                the switcher that offers it in the workspace is not. The api
                refuses the last owner in words. */}
            {slug && (
              <button
                onClick={() => setLeaving(true)}
                className="text-faint dark:text-slate-500 hover:text-ember-500 transition p-1.5"
                style={mutedStyle(skin)}
                title={`Leave ${headerName}`}
                aria-label={`Leave ${headerName}`}
              >
                <DoorOpen size={14} />
              </button>
            )}
            <button
              aria-label="Sign out"
              onClick={logout}
              className="text-faint dark:text-slate-500 hover:text-ember-500 transition p-1.5"
              style={mutedStyle(skin)}
              title="Sign out"
            >
              <LogOut size={14} />
            </button>
          </div>
        </div>
      </header>}

      <LeaveWorkspaceModal
        workspace={leaving && slug ? { slug, name: config.data?.org_name ?? headerName } : null}
        isActive
        onClose={() => setLeaving(false)}
      />
      <main id={MAIN_ID} tabIndex={-1} className="focus:outline-none min-w-0 pl-[var(--inset-left)] pr-[var(--inset-right)]">
        <div className="max-w-5xl mx-auto w-full px-5 py-6">
          <Outlet context={{ portalConfig, activeSlug: slug ?? null, skin }} />
        </div>
      </main>
    </div>
  );
}
