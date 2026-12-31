// /screen/:slug/:appSlug: a wall screen that shows one app and nothing else
// (#10295, docs/modules/app-screens.md).
//
// Opening the address is the setup, as a station's is: a tablet that has never
// been here shows a code, the workspace's owner approves it on their phone,
// and the tablet keeps a token that reads only what this app reads. There is
// no shell, no menu and no link out: a link in the app goes nowhere here, for
// there is nowhere this screen may go.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { errorSentence, usePageTitle } from "@cobblr/platform-web";
import type { AppScreenSelf } from "@cobblr/platform-contract/app-screen";
import { api, ApiError } from "../lib/api";
import { AppScreenContext, readAppScreenToken, saveAppScreenToken, type AppScreen } from "../lib/app-screen";
import { btnStyle, fontFaceCss, mutedStyle, textStyle, themeWrapperStyle } from "../lib/appTheme";
import { useCapabilitiesFor } from "../lib/can";
import { openLiveStream } from "../lib/live-stream";
import { setStationTokenOverride, subscribeStationTokenRefused } from "../lib/station-token";
import { FixedActiveOrgProvider } from "../auth/ActiveOrgContext";
import { WorkspacePlatformWeb } from "../WorkspacePlatformWeb";
import { ScreenApproval } from "../components/ScreenApproval";
import { useScreenQuestion } from "../components/ScreenPressDialog";
import { answerOnScreen, pressOnScreen, screenRefusal } from "../lib/screen-press";
import { MAIN_ID, SkipToContent } from "../components/a11y/shell-landmarks";
import { useWakeLock } from "../hooks/useWakeLock";
import { pageFacts } from "../lib/app-page";
import { BlockRenderer } from "../features/apps/AppBlocks";

/** How often an open screen reads its app again: a wall is never reloaded by hand. */
const APP_AGAIN_MS = 60_000;

export function AppScreenPage() {
  const { slug = "", appSlug = "" } = useParams();
  const [token, setToken] = useState(() => readAppScreenToken(slug, appSlug));
  const [removed, setRemoved] = useState(false);
  const ask = useCallback(() => api.appScreenRequest(slug, appSlug), [slug, appSlug]);
  const approved = useCallback((t: string) => {
    saveAppScreenToken(slug, appSlug, t);
    setRemoved(false);
    setToken(t);
  }, [slug, appSlug]);
  const gone = useCallback(() => {
    saveAppScreenToken(slug, appSlug, null);
    setToken(null);
    setRemoved(true);
  }, [slug, appSlug]);

  if (removed) {
    return (
      <Wall>
        <Said title="This screen was removed" body="Its owner took it away. To show the app here again, pair this screen again." action={<button type="button" className="min-h-11 rounded-lg bg-cobble-600 px-5 py-2 font-medium text-white" onClick={() => setRemoved(false)}>Pair this screen again</button>} />
      </Wall>
    );
  }
  if (!token) {
    return (
      <Wall>
        <ScreenApproval ask={ask} poll={api.appScreenPoll} approvePath={(code) => `/w/${slug}/configuration/devices?tab=screens&approve=${code}`} onApproved={approved}>
          <p className="max-w-xl text-lg text-muted">
            To show the app <b className="text-content dark:text-mortar-100">{appSlug}</b> on this screen, the workspace's owner approves it from their own phone: scan the code, or open Configuration → Devices → App screens and type it.
          </p>
        </ScreenApproval>
      </Wall>
    );
  }
  return <Paired key={token} slug={slug} appSlug={appSlug} token={token} onGone={gone} />;
}

/** The screen's token is the tab's token while this page is open. */
function Paired({ slug, appSlug, token, onGone }: { slug: string; appSlug: string; token: string; onGone: () => void }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setStationTokenOverride(token);
    const off = subscribeStationTokenRefused(onGone);
    setReady(true);
    return () => {
      off();
      setStationTokenOverride(null);
    };
  }, [token, onGone]);
  if (!ready) return <Wall><Said title="Opening…" /></Wall>;
  return (
    <FixedActiveOrgProvider org={{ id: "", name: appSlug, slug, role: "member" }}>
      <WorkspacePlatformWeb orgSlug={slug} role="member" appMode={false}>
        <ScreenLoader slug={slug} appSlug={appSlug} token={token} />
      </WorkspacePlatformWeb>
    </FixedActiveOrgProvider>
  );
}

const selfKey = (slug: string) => ["app-screen-self", slug] as const;

function ScreenLoader({ slug, appSlug, token }: { slug: string; appSlug: string; token: string }) {
  const qc = useQueryClient();
  const self = useQuery({ queryKey: selfKey(slug), queryFn: () => api.appScreenMe(slug), refetchInterval: APP_AGAIN_MS });
  // The app in the frame hears of a question at once: the stream tells whoever is here.
  const told = useRef(new Set<() => void>());
  useWakeLock();
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const again = () => void qc.invalidateQueries({ queryKey: selfKey(slug) });
    const listeners = told.current;
    const questions = () => { for (const fn of listeners) fn(); };
    return openLiveStream({
      ticket: () => api.appScreenStreamTicket(slug),
      url: (ticket) => `/api/v1/orgs/${slug}/app-screens/stream?ticket=${encodeURIComponent(ticket)}`,
      on: { changed: () => { again(); questions(); }, questions },
      back: () => { void qc.invalidateQueries(); questions(); },
      // Down can mean removed. Asked at once: a refused token says so to the page.
      live: (up) => { if (!up) again(); },
    });
  }, [qc, slug]);
  if (!self.data) return <Wall><Said title={self.error ? "Can't open this screen" : "Opening…"} body={self.error ? errorSentence(self.error) : undefined} /></Wall>;
  return <ScreenApp slug={slug} appSlug={appSlug} token={token} self={self.data} told={told.current} />;
}

function ScreenApp({ slug, appSlug, token, self, told }: { slug: string; appSlug: string; token: string; self: AppScreenSelf; told: Set<() => void> }) {
  const caps = useCapabilitiesFor(slug);
  const [pageIdx, setPageIdx] = useState(0);
  const app = useQuery({ queryKey: ["app", slug, appSlug], queryFn: () => api.getApp(slug, appSlug), refetchInterval: APP_AGAIN_MS });
  usePageTitle(app.data?.name ?? self.name);
  const { ask, dialog } = useScreenQuestion();
  const screen = useMemo<AppScreen>(() => ({
    token,
    self,
    frameDoc: async (html) => (await api.appScreenFrameDoc(slug, html)).url,
    press: (body) => pressOnScreen(slug, body, ask),
    questions: () => api.appScreenQuestions(slug).then((r) => ({ ok: true as const, data: r.items }), screenRefusal),
    answer: (questionId, answerId) => answerOnScreen(slug, questionId, answerId, ask),
    onQuestions: (fn) => {
      told.add(fn);
      return () => { told.delete(fn); };
    },
  }), [slug, token, self, ask, told]);

  if (!app.data) {
    const gone = app.error instanceof ApiError && [403, 404].includes(app.error.status);
    return <Wall><Said title={gone ? "This app is gone" : app.error ? "Can't open this app" : "Opening…"} body={gone ? "The workspace no longer has the app this screen showed. Its owner can pair the screen to another." : app.error ? errorSentence(app.error) : undefined} /></Wall>;
  }
  const theme = app.data.theme ?? null;
  const pages = app.data.pages ?? [];
  const page = pages[pageIdx] ?? pages[0];
  const fontFace = fontFaceCss(theme);
  // Nothing here leads anywhere: the token opens this app and no other page.
  const stayHere = (e: MouseEvent) => {
    if ((e.target as Element | null)?.closest?.("a[href]:not([href^='#'])")) e.preventDefault();
  };
  return (
    <AppScreenContext.Provider value={screen}>
      <Wall style={theme ? themeWrapperStyle(theme) : undefined} onClickCapture={stayHere}>
        {fontFace && <style>{fontFace}</style>}
        <main id={MAIN_ID} tabIndex={-1} className="mx-auto max-w-6xl space-y-5 py-5 pl-[max(1rem,var(--inset-left))] pr-[max(1rem,var(--inset-right))]" data-testid="app-screen">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="min-w-0 truncate text-2xl font-bold" style={textStyle(theme)}>{app.data.name}</h1>
            <span className="text-sm text-muted" style={mutedStyle(theme)}>{self.name}</span>
          </header>
          {pages.length > 1 && (
            <div role="tablist" aria-label="Pages" className="flex flex-wrap gap-1">
              {pages.map((p, i) => (
                <button
                  key={p.slug}
                  type="button"
                  role="tab"
                  aria-selected={p === page}
                  onClick={() => setPageIdx(i)}
                  className={"inline-flex min-h-11 items-center gap-1 rounded-md px-4 " + (p === page ? "bg-cobble-600 text-white" : "text-muted")}
                  style={p === page ? btnStyle(theme) : mutedStyle(theme)}
                >
                  {p === page && <Check size={14} strokeWidth={2.5} aria-hidden data-picked-mark />}
                  {p.title}
                </button>
              ))}
            </div>
          )}
          {app.error && <p role="status" className="text-sm" style={mutedStyle(theme)}>Could not refresh. Showing the last answer.</p>}
          {(page?.blocks ?? []).map((block, i) => (
            <BlockRenderer key={`${page!.slug}:${i}`} page={pageFacts(pages, Math.max(0, pages.indexOf(page!)))} wall={null} slug={slug} appSlug={appSlug} block={block} caps={caps ?? undefined} theme={theme} codeRuns={app.data.code?.runs_for_you !== false} />
          ))}
        </main>
      </Wall>
      {dialog}
    </AppScreenContext.Provider>
  );
}

function Wall({ children, style, onClickCapture }: { children: ReactNode; style?: React.CSSProperties; onClickCapture?: (e: MouseEvent) => void }) {
  return (
    <div className="min-h-screen bg-canvas text-content dark:bg-slate-950 dark:text-mortar-100" style={style} onClickCapture={onClickCapture}>
      <SkipToContent />
      {children}
    </div>
  );
}

function Said({ title, body, action }: { title: string; body?: string; action?: ReactNode }) {
  return (
    <main id={MAIN_ID} tabIndex={-1} className="mx-auto flex min-h-screen max-w-xl flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-3xl font-semibold">{title}</h1>
      {body && <p className="text-lg text-muted">{body}</p>}
      {action}
    </main>
  );
}
