import { useImpersonation } from "../lib/impersonation";
// Bell icon in the header — badge with unread count, click opens the inbox.
// Cross-workspace inbox: every notification for the user is visible regardless
// of which workspace they're currently viewing. Each row shows the workspace
// name and clicking switches the active workspace + navigates to link_url so
// accept/revoke flows still land on the right page.
//
// The inbox renders in one of two modes, toggleable + remembered (per request
// from feedback — the small dropdown felt cramped): a compact DROPDOWN popover,
// or a full-height right SIDEBAR (same shape as the AI chat / ChatWidget). The
// sidebar portals to <body> so the header's backdrop-blur can't trap its
// position:fixed (CLAUDE.md modal note).

import { setHomeScreenBadge } from "../lib/home-screen-badge";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, Check, PanelRight, PanelRightClose, X } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { notificationRoute } from "../lib/deep-path";
import { inviteTokenFrom, notificationAction } from "../lib/notification-action";
import { NOTIFICATION_SETTINGS_PATH } from "../lib/notification-settings-path";
import { deferredPiece } from "../lib/lazy-preload";
// Drawn only in the open bell (#4945).
const Why = deferredPiece(() => import("../features/core-activity-log/what-happened").then((m) => ({ default: m.Why })));
const NotificationActionButtons = deferredPiece(() => import("./NotificationActionButtons").then((m) => ({ default: m.NotificationActionButtons })));
const BellPushRow = deferredPiece(() => import("./BellPushRow").then((m) => ({ default: m.BellPushRow })));
import { MarkdownText } from "@cobblr/platform-web";
import { api, type CrossOrgNotificationEntry } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { SidePanel } from "./SidePanel";
import { notificationKeys } from "../lib/notification-keys";
import { repeatsMessage } from "../lib/notification-lines";
import { useNotificationStream } from "../hooks/useNotificationStream";
import { NotificationPicture } from "./NotificationPicture";
import { MutationError } from "@cobblr/platform-web";
import { errorSentence } from "@cobblr/platform-web";

type Mode = "dropdown" | "sidebar";
const MODE_KEY = "cobblr.notif.mode";

/** Notifications whose MESSAGE is the whole point — clicking marks them read
 *  and stays put. A reply to your feedback reads like a conversation, not a
 *  link (reported 2026-08-01). */
const NO_NAVIGATE = new Set(["platform.feedback.replied"]);

export function NotificationsBell(props: { panelOnly?: boolean; asRow?: boolean } = {}) {
  const imp = useImpersonation();
  return imp ? null : <PersonalNotificationsBell {...props} />;
}

function PersonalNotificationsBell({ panelOnly = false, asRow = false }: { panelOnly?: boolean; asRow?: boolean } = {}) {
  const [open, setOpen] = useState(false);
  const [storedMode, setMode] = useState<Mode>(() =>
    (typeof localStorage !== "undefined" && localStorage.getItem(MODE_KEY)) === "sidebar" ? "sidebar" : "dropdown",
  );
  // Full-sidebar foot: the anchored dropdown would clip against the nav
  // column / open off the bottom of the screen — always use the full-height
  // right panel there. The user's dropdown/sidebar preference still applies
  // in the top bar.
  const mode: Mode = panelOnly ? "sidebar" : storedMode;
  const wrapperRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { activeSlug, setActiveSlug } = useActiveOrg();

  function chooseMode(m: Mode) {
    setMode(m);
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {
      /* private mode — fine, just won't persist */
    }
  }

  // Live: a new notification (or one read in another tab) refreshes the
  // count and the open list at once. The polls are the fallback, slower
  // while the stream is up.
  const live = useNotificationStream();
  const poll = live ? 60_000 : 15_000;
  const unread = useQuery({
    queryKey: notificationKeys.unread(),
    queryFn: () => api.meNotificationsUnreadCount(),
    refetchInterval: poll,
  });
  // The Home Screen icon's badge follows the same count, cleared as things
  // are read here (#5267). A push sets it while the app is closed.
  const unreadTotal = unread.data?.count;
  useEffect(() => {
    if (typeof unreadTotal === "number") setHomeScreenBadge(unreadTotal);
  }, [unreadTotal]);
  // Unread in the CURRENT workspace, so the badge can distinguish "you
  // have something here" (ember red) from "the count is all in another
  // workspace" (sky blue — cool vs warm so they're distinct at a glance)
  // — a workspace-A alert shouldn't read as urgent while you're in B.
  const unreadHere = useQuery({
    queryKey: notificationKeys.workspaceUnread(activeSlug),
    queryFn: () => api.notificationsUnreadCount(activeSlug),
    enabled: !!activeSlug,
    refetchInterval: poll,
  });
  // Open, the list keeps itself current: it never refreshed while open.
  const list = useQuery({
    queryKey: notificationKeys.bell(),
    queryFn: () => api.meNotifications(),
    enabled: open,
    refetchInterval: open ? poll : false,
  });

  const markRead = useMutation({
    mutationFn: (id: string) => api.meMarkNotificationRead(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: notificationKeys.all() });
    },
  });
  const markAll = useMutation({
    mutationFn: () => api.meMarkAllNotificationsRead(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: notificationKeys.all() });
    },
  });

  // Close on outside click — both modes (reported: clicking outside the sidebar
  // should dismiss it, not persist). The sidebar portals to <body>, so its panel
  // isn't inside wrapperRef; check sidebarRef too so a click INSIDE the panel
  // (mark-read, toggle) doesn't close it.
  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      const t = e.target as Node;
      if (wrapperRef.current?.contains(t)) return;
      if (sidebarRef.current?.contains(t)) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const count = unread.data?.count ?? 0;
  const here = unreadHere.data?.count ?? 0;
  // Every unread is in OTHER workspaces → sky blue (heads-up, not here).
  const otherOnly = count > 0 && here === 0;
  const other = Math.max(0, count - here);

  /** A stored link_url as something React Router can route.
   *
   *  `navigate()` takes a PATH. An ABSOLUTE url ("https://cobblr.example.com/w/x/scan")
   *  matches no route, so it fell through to the catch-all and dumped you on
   *  the dashboard — which is what every emailed-receipt notification did
   *  (reported 2026-08-01). Producers now store relative paths, but notification
   *  rows are IMMUTABLE (only read_at / delivered_via are ever updated), so
   *  every row written before that fix still carries an absolute url forever.
   *  Hence: strip our own origin here rather than only fixing it upstream.
   *  A link to some OTHER origin is not ours to route — open it in a new tab. */


  /** An invite can be ANSWERED from the row. Accepting joins the workspace and
   *  takes you there, because the next thing anyone wants after saying yes is
   *  to be in it; declining records the no and leaves you where you are.
   *
   *  Both mark the row read: the question has been answered, so it is not still
   *  waiting for you. Errors surface as a toast rather than a silent no-op -
   *  an invite that has expired or been revoked has to SAY so, which is the
   *  whole complaint this fixes. */
  const [answerError, setAnswerError] = useState<string | null>(null);
  /** Invites answered in this session, by notification id.
   *
   *  The buttons used to stay after answering, so a second click answered
   *  AGAIN - and because accept and decline are different endpoints, one invite
   *  came back from a browser run marked BOTH accepted and declined. A question
   *  that has been answered stops asking. */
  const [answered, setAnswered] = useState<Record<string, "joined" | "declined">>({});
  const answerInvite = useMutation({
    mutationFn: async (
      v: { n: CrossOrgNotificationEntry; token: string; accept: boolean },
    ): Promise<{ joined: { name: string; slug: string } } | { joined: null }> =>
      v.accept
        ? { joined: (await api.acceptInvite(v.token)).org }
        : (await api.declineInvite(v.token), { joined: null }),
    onSuccess: (r, v) => {
      setAnswerError(null);
      setAnswered((a) => ({ ...a, [v.n.id]: r.joined ? "joined" : "declined" }));
      if (!v.n.read_at) markRead.mutate(v.n.id);
      void qc.invalidateQueries({ queryKey: notificationKeys.all() });
      if (r.joined) {
        void qc.invalidateQueries({ queryKey: ["orgs"] });
        setOpen(false);
        // A FULL navigation, not setActiveSlug: that resolves the slug against
        // the org list already in hand, and the workspace you just joined is by
        // definition not in it yet, so it returned false and left you where you
        // were (seen in a browser run - "joined" with the url unchanged). The
        // load also gives the new tenant clean state, which is what switching
        // workspace does anyway.
        window.location.assign(`/w/${encodeURIComponent(r.joined.slug)}/`);
      }
    },
    onError: (e) => {
      // An expired or revoked invite has to SAY so. Silence here would be the
      // same complaint this fixes, one layer down.
      setAnswerError(errorSentence(e));
    },
  });

  function handleItemClick(n: CrossOrgNotificationEntry) {
    if (!n.read_at) markRead.mutate(n.id);
    const act = notificationAction(n);
    // A click with nowhere to go marks the row read and stops. It does not
    // move you, and it does not close the panel out from under you: nobody
    // reads one notification at a time.
    if (!act.goesSomewhere) return;
    if (act.documentPath) {
      window.location.assign(act.documentPath);
      return;
    }
    if (act.switchTo && setActiveSlug(act.switchTo, act.path)) return;
    if (act.path) navigate(act.path);
    else if (act.external) window.open(act.external, "_blank", "noopener");
    if (act.close) setOpen(false);
  }


  // Shared inbox body (header actions + the list + "see all"). Rendered inside
  // both the dropdown popover and the sidebar so the two modes never drift.
  const body = (
    <>
      <div className="flex items-center justify-between px-3 py-2 border-b border-line dark:border-slate-700 shrink-0">
        <div className="text-[10px] uppercase tracking-widest text-muted dark:text-slate-400">notifications</div>
        <div className="flex items-center gap-2">
          {count > 0 && (
            <button
              onClick={() => markAll.mutate()}
              disabled={markAll.isPending}
              className="text-[10px] font-mono text-accent hover:text-accent transition"
            >
              mark all read
            </button>
          )}
          {mode === "dropdown" ? (
            <button
              onClick={() => chooseMode("sidebar")}
              title="Dock as a side panel"
              aria-label="Dock notifications as a side panel"
              className="text-faint hover:text-accent dark:text-slate-500 dark:hover:text-cobble-300 transition"
            >
              <PanelRight size={14} />
            </button>
          ) : (
            <>
              {/* Only where the choice takes effect: at the sidebar's foot
                  (how a phone opens it) the panel is the only shape, and a
                  collapse that stored a preference and changed nothing was
                  the owner's "this arrow button does nothing" (#5774). */}
              {!panelOnly && (
                <button
                  onClick={() => chooseMode("dropdown")}
                  title="Collapse to a dropdown"
                  aria-label="Collapse notifications to a dropdown"
                  className="text-faint hover:text-accent dark:text-slate-500 dark:hover:text-cobble-300 transition"
                >
                  <PanelRightClose size={16} />
                </button>
              )}
              <button
                onClick={() => setOpen(false)}
                title="Close"
                aria-label="Close notifications"
                className="text-faint hover:text-content dark:text-slate-500 dark:hover:text-mortar-200 transition"
              >
                <X size={16} />
              </button>
            </>
          )}
        </div>
      </div>
      <MutationError mutation={markAll} className="block px-3 pt-2">Couldn't mark them read:</MutationError>
      <MutationError mutation={markRead} className="block px-3 pt-2">Couldn't mark that read:</MutationError>
      <div className={mode === "sidebar" ? "flex-1 overflow-y-auto" : ""}>
        {/* Notifications on this device, offered where people look for them (#5565). */}
        <BellPushRow onNavigate={() => setOpen(false)} />
        {list.isLoading && <div className="px-3 py-4 text-[11px] text-faint">loading…</div>}
        {list.data && list.data.items.length === 0 && (
          <div className="px-3 py-4 text-[11px] text-faint italic">No notifications yet.</div>
        )}
        {/* Each notification is its own rounded "bubble" card with breathing room
            between them (space-y), not a border-divided wall of text — the
            reported gripe was that runs of notifications blur into one block.
            Unread cards get an accent tint + left rail and a heavier line;
            that is ALL reading one changes. Fading the whole read card faded
            its buttons with it, so a "Used up" that still worked looked
            disabled (#7077). */}
        <ul className="px-2 py-2 space-y-2">
          {list.data?.items.map((n) => {
            const isUnread = !n.read_at;
            return (
              <li
                key={n.id}
                className={
                  "group flex items-stretch gap-1 rounded-xl border overflow-hidden transition " +
                  (isUnread
                    ? "border-l-2 border-cobble-200 border-l-accent dark:border-slate-700 dark:border-l-cobble-400 bg-cobble-50/50 dark:bg-cobble-900/15 hover:bg-cobble-50 dark:hover:bg-cobble-900/25"
                    : "border-line dark:border-slate-800 bg-subtle/40 dark:bg-slate-800/30 hover:bg-subtle dark:hover:bg-slate-800/50")
                }
              >
                {/* Body click = open it (navigate + mark read). A clickable div, not
                    a <button>, so the markdown body can use block elements
                    (blockquote/p) — those are invalid nested inside a button. */}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => handleItemClick(n)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleItemClick(n);
                    }
                  }}
                  // A row that goes nowhere still marks itself read on click,
                  // so it stays a button. What changes is the PROMISE: the
                  // pointer cursor says "this takes you somewhere", and when
                  // that is not true the click reads as broken rather than as
                  // deliberate.
                  className={
                    "flex-1 min-w-0 text-left px-3 py-2.5 " +
                    (notificationAction(n).goesSomewhere ? "cursor-pointer" : "cursor-default")
                  }
                  title={
                    notificationAction(n).goesSomewhere ? undefined : "Marks as read"
                  }
                >
                  {/* Message "header": who + when up top, like a chat bubble's
                      sender/timestamp line — visually separates it from the body.
                      flex-wrap so the timestamp wraps instead of clipping "PM". */}
                  <div className="text-[10px] font-mono text-faint dark:text-slate-500 mb-1.5 flex items-center gap-1.5 flex-wrap">
                    <span className="px-1.5 py-0.5 rounded-full bg-cobble-100 dark:bg-cobble-900/40 text-accent dark:text-cobble-300 font-semibold uppercase tracking-wider">
                      {n.event_type === "workspace.invited" ? "invite" : n.org_name}
                    </span>
                    <span>{new Date(n.created_at).toLocaleString()}</span>
                  </div>
                  {/* Render the message as markdown so a quoted report (Discord-style
                      "> …") shows as a block quote instead of a literal ">". */}
                  <div className={"prose prose-sm dark:prose-invert max-w-none text-sm text-content dark:text-mortar-100 prose-p:my-1 prose-blockquote:my-1 break-words " + (isUnread ? "font-semibold" : "font-normal")}>
                    <MarkdownText>{n.message}</MarkdownText>
                  </div>
                  <NotificationPicture slug={n.org_slug} picture={n.picture} />
                  {/* The substance, when the notification carries any: the
                      comment you were mentioned in, not just the fact of it.
                      The DM got this first, and the bell saying less than a
                      chat app about the app's own conversation was backwards. */}
                  {n.card?.body && !(n.card.rows?.length && n.actions?.length) && !repeatsMessage(n.card.body, n.message) && (
                    <div className="mt-1 border-l-2 border-line dark:border-slate-700 pl-2 text-[13px] text-muted dark:text-slate-400 line-clamp-3 break-words">
                      {n.card.body}
                    </div>
                  )}
                  {/* AN INVITE IS ANSWERED HERE. It used to be a sentence with
                      nothing on it: the row navigated, but nothing said so, so
                      the only obvious way in was the emailed link (reported
                      2026-09-06). Yes and no both live where the question is. */}
                  {(() => {
                    const token = inviteTokenFrom(n);
                    if (!token) return null;
                    const done = answered[n.id];
                    if (done) {
                      return (
                        <div className="mt-2 text-[11px] text-muted dark:text-slate-400">
                          {done === "joined" ? "Joined this workspace." : "You declined this invite."}
                        </div>
                      );
                    }
                    const busy = answerInvite.isPending;
                    return (
                      <div className="mt-2 flex items-center gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            answerInvite.mutate({ n, token, accept: true });
                          }}
                          className="rounded border border-cobble-500 bg-cobble-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-cobble-700 disabled:opacity-50"
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            answerInvite.mutate({ n, token, accept: false });
                          }}
                          className="rounded border border-line dark:border-slate-600 px-2.5 py-1 text-[11px] font-medium text-muted hover:text-content disabled:opacity-50"
                        >
                          Decline
                        </button>
                        {answerError && (
                          <span className="text-[11px] text-ember-500">{answerError}</span>
                        )}
                      </div>
                    );
                  })()}
                  {/* Whatever this notification says it can do — shared with
                      the full inbox page so the two cannot drift. */}
                  <NotificationActionButtons n={n} />
                  {n.chain_id && <Why slug={n.org_slug} chain={n.chain_id} />}
                  {/* A no-navigate notification still has somewhere to go for
                      anyone who wants it — just not by hijacking the click. */}
                  {NO_NAVIGATE.has(n.event_type) && n.link_url && (
                    <button disabled={markRead.isPending}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!n.read_at) markRead.mutate(n.id);
                        // Same two rules as the row click: resolve the stored
                        // link into a router path, and hand it to the switch
                        // rather than navigating after a full page load.
                        // The row deliberately stays put for these; this
                        // button is the explicit way through, so it resolves
                        // the link itself rather than asking for the row's
                        // decision.
                        const { path } = notificationRoute(n.link_url);
                        if (!path) return;
                        if (setActiveSlug(n.org_slug, path)) return;
                        navigate(path);
                        setOpen(false);
                      }}
                      className="mt-1.5 text-[11px] text-faint dark:text-slate-500 hover:text-accent transition"
                    >
                      view thread →
                    </button>
                  )}
                </div>
                {/* Mark read WITHOUT navigating — a checkmark (not an ×) so it reads
                    as "acknowledge", not "delete" (reported). */}
                {isUnread && (
                  <button
                    onClick={() => markRead.mutate(n.id)}
                    disabled={markRead.isPending}
                    title="Mark as read"
                    aria-label="Mark notification as read"
                    className="shrink-0 px-2 text-faint hover:text-accent dark:text-slate-500 dark:hover:text-cobble-300 transition"
                  >
                    <Check size={14} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      {/* Two doors at the foot: everything sent, and how it reaches you, so the
          settings are one tap from the bell and never a hunt through Account (#5565). */}
      <div className="flex items-stretch border-t border-line dark:border-slate-700 shrink-0">
        <Link
          to="/me/notifications"
          onClick={() => setOpen(false)}
          className="flex-1 px-3 py-2 text-[11px] uppercase tracking-widest text-accent hover:text-accent transition text-center"
        >
          see all →
        </Link>
        <Link
          to={NOTIFICATION_SETTINGS_PATH}
          onClick={() => setOpen(false)}
          data-testid="bell-notification-settings"
          className="flex-1 px-3 py-2 border-l border-line dark:border-slate-700 text-[11px] uppercase tracking-widest text-accent hover:text-accent transition text-center"
        >
          Notification settings
        </Link>
      </div>
    </>
  );

  const bellSaid =
    count === 0
      ? "Notifications"
      : otherOnly
        ? `${count} unread notification${count === 1 ? "" : "s"} in other workspaces`
        : other > 0
          ? `Notifications: ${here} unread here, ${other} in other workspaces`
          : `${here} unread notification${here === 1 ? "" : "s"}`;

  return (
    <div className="relative" ref={wrapperRef}>
      <button
        onClick={() => setOpen((o) => !o)}
        className={asRow ? "relative " + "w-full flex items-center gap-2.5 px-3 py-1.5 rounded text-[13px] text-muted dark:text-slate-400 hover:text-accent hover:bg-subtle/60 dark:hover:bg-slate-800/40 transition" : "text-faint dark:text-slate-500 hover:text-content dark:hover:text-mortar-100 transition p-[6px] relative"}
        title={bellSaid}
        // The whole sentence is the button's name: the badge's number alone
        // read "1 unread, button" and never said what was unread (#8643).
        aria-label={asRow ? undefined : bellSaid}
      >
        {/* Always a normal bell — a struck-through (BellOff) icon reads as
            "notifications muted", which is wrong; zero unread is just an empty
            badge, not a disabled state. */}
        {/* The badge rides the bell, not the button: on a phone the button is a
            44 px box from the status bar's edge, and a badge on its corner sat
            under the status bar, away from the icon (#6876). */}
        <span className="relative inline-flex shrink-0">
          <Bell size={14} className="shrink-0" />
          {count > 0 && !asRow && (
            <span
              className={`absolute -top-2 -right-2.5 text-[9px] font-bold rounded-full min-w-[14px] h-[14px] flex items-center justify-center px-1 leading-none ${
                otherOnly ? "bg-sky-600 text-white" : "bg-ember-500 text-mortar-50"
              }`}
              aria-hidden="true"
            >
              {count > 99 ? "99+" : count}
            </span>
          )}
        </span>
        {asRow && <span>Notifications{count > 0 ? ` (${count})` : ""}</span>}
      </button>

      {/* DROPDOWN mode — compact popover anchored under the bell. */}
      {open && mode === "dropdown" && (
        <div className="absolute right-0 top-9 w-80 max-w-[calc(100vw-2rem)] max-h-96 overflow-y-auto rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 shadow-lg z-50 flex flex-col">
          {body}
        </div>
      )}

      {/* SIDEBAR mode — the shared right panel (same one Ask Cobb uses): a
          full-width sheet under the navbar on a phone, a right drawer on
          desktop. */}
      {open && mode === "sidebar" && (
        <SidePanel width="sm:w-[min(100vw,420px)]" panelRef={sidebarRef}>
          {body}
        </SidePanel>
      )}
    </div>
  );
}
