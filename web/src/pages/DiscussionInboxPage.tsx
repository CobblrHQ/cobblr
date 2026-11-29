// One place to answer everything.
//
// A conversation per record is the right shape for reading a record, and the
// wrong shape for keeping up: it asks you to remember which printers to go back
// and reopen. This is the other half — everything with something new in it, in
// one list, sorted by what happened last.
//
// Three lanes, in the order attention is actually owed:
//   addressed to me  — somebody used my name. This is the one that cannot wait.
//   new              — unread on something I follow.
//   all              — everything I follow, including what I have read.
//
// Spec: docs/design-decisions/discussion-and-the-side-rail.md

import { errorSentence } from "@cobblr/platform-web";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AtSign, CheckCircle2, RotateCcw } from "lucide-react";
import { usePageTitle, useToast, relativeTime, SearchInput, walkPages, QueryError } from "@cobblr/platform-web";
import { api, type DiscussionInboxItem } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { canResolveConversation } from "../lib/discussionPermissions";
import { useDetailRoute } from "../lib/useDetailRoute";
import { isWorkspaceRoom } from "@cobblr/platform-contract/workspace-room";

type Lane = "me" | "new" | "all";

/** One row, named by the record rather than by its kind. */
function InboxRow({ item }: { item: DiscussionInboxItem }) {
  const { activeSlug, activeOrg } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const detailRoute = useDetailRoute(activeSlug ?? "");
  const canResolve = canResolveConversation(activeOrg?.role);
  const resolved = !!item.resolved_at;
  // Settle / reopen without leaving the list. Keyed by the conversation id the
  // row already carries, and invalidates the same inbox key the tab does, so a
  // change made in either place shows in both.
  const resolve = useMutation({
    mutationFn: (next: boolean) => api.resolveConversation(activeSlug, item.conversation_id, next),
    onSuccess: (_r, next) => {
      toast.success(next ? "Marked settled" : "Reopened");
      void qc.invalidateQueries({ queryKey: ["discussion-inbox", activeSlug] });
      void qc.invalidateQueries({ queryKey: ["discussion", activeSlug] });
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't change that.")),
  });
  const kind = `${item.source_module}:${item.source_type}`;
  // The room is not about a record, so there is nothing to look up. Asking
  // anyway returns nothing and renders as "(deleted)" — a workspace room that
  // says it was deleted is worse than no room at all.
  const room = isWorkspaceRoom(item);
  const q = useQuery({
    queryKey: ["entity", activeSlug, kind, item.source_id],
    queryFn: () => api.lookupEntity(activeSlug, kind, item.source_id),
    enabled: !!activeSlug && !room,
    staleTime: 60_000,
    retry: false,
  });
  const to = room ? "/discussion" : detailRoute(kind, item.source_id);
  const label = room
    ? `${activeOrg?.name ?? "Workspace"} · everyone`
    : q.isError
      ? "(deleted)"
      : (q.data?.title ?? "…");

  const body = (
    <div className="flex items-center gap-3 min-w-0">
      {/* Unread is a dot, not a bold row: a list where half the rows shout is
          one you stop reading. */}
      <span
        className={
          "shrink-0 w-2 h-2 rounded-full " +
          (item.unread ? "bg-amber-400" : "bg-transparent")
        }
        aria-label={item.unread ? "unread" : undefined}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-medium text-content dark:text-mortar-100 truncate">
            {label}
          </span>
          {item.addressed_to_me && (
            <span className="shrink-0 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] bg-amber-400 text-cobble-900">
              <AtSign size={9} /> you
            </span>
          )}
          {item.resolved_at && (
            <span className="shrink-0 text-[10px] uppercase tracking-widest text-faint">
              settled
            </span>
          )}
        </div>
        <div className="text-[10px] uppercase tracking-widest text-faint truncate">
          {room ? "the whole workspace" : kind} · {item.comments}{" "}
          {item.comments === 1 ? "comment" : "comments"} ·{" "}
          {relativeTime(item.latest_at)}
        </div>
      </div>
    </div>
  );

  const card =
    "block rounded-md border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-3";
  return (
    <li className="flex items-stretch gap-2">
      {to ? (
        <Link
          to={to}
          className={
            card +
            " flex-1 min-w-0 hover:border-cobble-300 dark:hover:border-cobble-700 transition"
          }
        >
          {body}
        </Link>
      ) : (
        <div className={card + " flex-1 min-w-0"}>{body}</div>
      )}
      {/* The settle / reopen toggle lives OUTSIDE the row's Link so tapping it
          acts on the conversation instead of opening the record. Member and up;
          a guest sees the "settled" badge but no way to flip it. */}
      {canResolve && (
        <button
          type="button"
          onClick={() => resolve.mutate(!resolved)}
          disabled={resolve.isPending}
          title={resolved ? "Settled. Click to reopen." : "Mark this conversation settled"}
          aria-pressed={resolved}
          aria-label={resolved ? "Reopen conversation" : "Mark settled"}
          className={
            "shrink-0 flex items-center justify-center w-10 rounded-md border transition " +
            (resolved
              ? "border-emerald-300 dark:border-emerald-800 text-emerald-500 hover:border-emerald-400"
              : "border-line dark:border-slate-700 text-faint hover:text-content dark:hover:text-mortar-200 hover:border-cobble-300 dark:hover:border-cobble-700")
          }
        >
          {resolved ? <RotateCcw size={15} /> : <CheckCircle2 size={15} />}
        </button>
      )}
    </li>
  );
}

export function DiscussionInboxPage() {
  const { activeSlug } = useActiveOrg();
  const [lane, setLane] = useState<Lane>("me");
  const [q, setQ] = useState("");
  usePageTitle("Discussion");

  const inbox = useQuery({
    queryKey: ["discussion-inbox", activeSlug, q],
    // Every page: the lanes and their counts are the whole inbox, never its
    // newest page.
    queryFn: () => walkPages((offset, limit) => api.discussionInbox(activeSlug, q || undefined, { offset, limit })),
    enabled: !!activeSlug,
    staleTime: 30_000,
  });

  const items = useMemo(() => inbox.data?.items ?? [], [inbox.data]);
  const lanes = useMemo(
    () => ({
      me: items.filter((i) => i.addressed_to_me),
      new: items.filter((i) => i.unread),
      all: items,
    }),
    [items],
  );
  const shown = lanes[lane];

  const tab = (id: Lane, label: string, n: number) => (
    <button
      key={id}
      type="button"
      onClick={() => setLane(id)}
      className={
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-sm transition " +
        (lane === id
          ? "bg-subtle dark:bg-slate-800 text-content dark:text-mortar-100 font-medium"
          : "text-muted hover:text-content dark:hover:text-mortar-200")
      }
    >
      {label}
      {n > 0 && (
        <span className="text-[10px] font-mono text-faint">{n > 99 ? "99+" : n}</span>
      )}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline gap-3 border-b border-line dark:border-slate-700 pb-3">
        <h1 className="text-2xl font-semibold text-content dark:text-mortar-100">Discussion</h1>
        <span className="text-sm text-muted dark:text-slate-400">
          what people are saying about your things
        </span>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <SearchInput value={q} onChange={setQ} placeholder="Search what was said…" aria-label="Search what was said" wrapperClassName="flex-1 min-w-[min(12rem,100%)]" />
      </div>

      {/* Wraps rather than squeezes: at 200% text the three tabs are wider
          than a phone, and "New" was pressed narrower than its word (#9498). */}
      <div className="flex flex-wrap items-center gap-1">
        {tab("me", "Addressed to me", lanes.me.length)}
        {tab("new", "New", lanes.new.length)}
        {tab("all", "All", lanes.all.length)}
      </div>

      {inbox.isLoading && <p className="text-xs text-faint">loading…</p>}

      {inbox.isError && <QueryError what="your discussions" onRetry={() => void inbox.refetch()} />}
      {inbox.isSuccess && shown.length === 0 && (
        <div className="border border-dashed border-line dark:border-slate-700 rounded-md p-6 text-center text-sm text-faint italic">
          {lane === "me"
            ? q
              ? "Nothing you were named in matches that."
              : "Nobody has named you in a discussion yet."
            : lane === "new"
              ? "Nothing new. Everything you follow is read."
              : "You are not following any discussions yet. Comment on a record and it starts following you back."}
        </div>
      )}

      {shown.length > 0 && (
        <ul className="space-y-2">
          {shown.map((i) => (
            <InboxRow key={i.conversation_id} item={i} />
          ))}
        </ul>
      )}
    </div>
  );
}
