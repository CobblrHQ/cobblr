// /activity — full audit feed for the active workspace, with
// filters by auth method (session / api_token / system), by entity
// type, and by token. Pollable every 10s.

import { productName } from "@cobblr/platform-web";
import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Filter, KeyRound, ShieldCheck, Wrench } from "lucide-react";
import { api, type ActivityEntry } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { usePageTitle, relativeTime } from "@cobblr/platform-web";
import { QueryError } from "../components/QueryError";
import { FEED_SCROLL_PAGE } from "../lib/feed";
import { ActorVia } from "../components/ActorVia";
import { RunSteps } from "../components/RunSteps";
import { ActivitySentence, ActivityThumbnail, ACTIVITY_FEED_LAYOUT, type KindLabels } from "../components/ActivitySentence";
import { SaidList } from "../features/core-activity-log/history";
import { activityKind } from "../lib/activityKind";
import { useKindLabels } from "../lib/useKindLabels";
import type { RunRecord } from "@cobblr/platform-contract/run-record";

type AuthMethod = "session" | "api_token" | "system";

/** How each way a change was made reads to a person. */
const MADE_BY: Record<AuthMethod | "all", string> = {
  all: "any way",
  session: "in the app",
  api_token: "with a token",
  system: `by ${productName()}`,
};

export function ActivityPage() {
  usePageTitle("Activity");
  const { activeSlug } = useActiveOrg();
  const labels = useKindLabels(activeSlug);
  const [authFilter, setAuthFilter] = useState<AuthMethod | "all">("all");
  const [entityFilter, setEntityFilter] = useState<string>("");

  const activity = useInfiniteQuery({
    queryKey: ["activity", activeSlug, authFilter, entityFilter],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) =>
      api.listActivity(activeSlug, {
        limit: 100,
        authMethods: authFilter === "all" ? undefined : [authFilter],
        entityType: entityFilter || undefined,
        before: pageParam,
      }),
    getNextPageParam: (last) => last.next_before ?? undefined,
    enabled: !!activeSlug,
    refetchInterval: 10_000,
  });

  const items = activity.data?.pages.flatMap((p) => p.items) ?? [];
  const total = activity.data?.pages[0]?.total ?? items.length;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-4 flex-wrap text-xs">
        <div className="flex items-center gap-1.5">
          <Filter size={11} className="text-faint" />
          <span className="uppercase tracking-widest text-[10px] text-muted">made</span>
          {(["all", "session", "api_token", "system"] as const).map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setAuthFilter(f)}
              className={
                "px-1.5 py-0.5 rounded font-mono text-[10px] transition " +
                (authFilter === f
                  ? "bg-cobble-100 text-accent dark:bg-cobble-700 dark:text-mortar-100"
                  : "text-faint hover:text-accent")
              }
            >
              {MADE_BY[f]}
            </button>
          ))}
        </div>
        <label className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          <span className="uppercase tracking-widest text-[10px] text-muted">about</span>
          <input
            value={entityFilter}
            onChange={(e) => setEntityFilter(e.target.value)}
            placeholder="what it was about"
            className="input !w-44 min-w-0 max-w-full !py-1 text-xs"
          />
        </label>
      </div>

      {activity.isLoading && (
        <div className="text-xs text-faint">loading…</div>
      )}
      {activity.isError && (
        <QueryError what="activity" onRetry={() => activity.refetch()} />
      )}
      {!activity.isLoading && !activity.isError && items.length === 0 && (
        <div className="text-xs text-faint italic">No activity matches these filters.</div>
      )}

      {items.length > 0 && (
        <div className="text-[10px] font-mono text-faint">{items.length} of {total}</div>
      )}
      <ul className={"space-y-1.5 " + FEED_SCROLL_PAGE}>
        {items.map((it) => (
          <ActivityRow key={it.id} entry={it} labels={labels} />
        ))}
      </ul>
      {activity.hasNextPage && (
        <button
          type="button"
          onClick={() => void activity.fetchNextPage()}
          disabled={activity.isFetchingNextPage}
          className="text-xs px-3 py-1.5 rounded border border-line dark:border-slate-600 hover:border-cobble-400 disabled:opacity-50"
        >
          {activity.isFetchingNextPage ? "Loading…" : "Show older"}
        </button>
      )}
    </div>
  );
}

function ActivityRow({ entry, labels }: { entry: ActivityEntry; labels: KindLabels }) {
  const tone = entry.action.includes("failed")
    ? "border-ember-200 bg-ember-50/40 dark:bg-slate-900 dark:border-ember-700/40"
    : entry.auth_method === "system"
    ? "border-line bg-subtle/40 dark:bg-slate-900 dark:border-slate-700"
    : "border-line bg-surface dark:bg-slate-900 dark:border-slate-700";
  return (
    <li className={"rounded-md border p-2.5 text-sm " + tone}>
      <div className={ACTIVITY_FEED_LAYOUT}>
        <ActivityThumbnail entry={entry} labels={labels} />
        <ActivitySentence entry={entry} labels={labels} />
        {/* The same "3 min ago" the dashboard says; the exact moment on hover. */}
        <time dateTime={entry.occurred_at} title={new Date(entry.occurred_at).toLocaleString()} className="tabular-nums text-[10px] text-faint shrink-0">
          {relativeTime(entry.occurred_at)}
        </time>
      </div>
      {/* What an admin needs to trace it, a tap down, in words: how it was
          made, which record, and what it changed or recorded, said the way
          the record's History says it. Never the raw diff, ids or keys. */}
      <details className="mt-1">
        <summary className="text-[10px] font-mono text-faint cursor-pointer hover:text-accent">details</summary>
        <div className="flex items-baseline gap-2 flex-wrap mt-1 text-[11px] text-muted dark:text-slate-400">
          <AuthBadge method={entry.auth_method} />
          <ActorVia entry={entry} />
          {entry.entity_title && <span>· {entry.entity_title}</span>}
        </div>
        {entry.entity_type === "assistant_run" ? (
          <div className="mt-1">
            <RunSteps steps={(entry.diff as Partial<RunRecord> | null)?.steps ?? []} />
          </div>
        ) : (
          <SaidList entry={entry} name={entry.entity_title || labels.noun(activityKind(entry))} />
        )}
      </details>
    </li>
  );
}

function AuthBadge({ method }: { method: AuthMethod }) {
  const cfg =
    method === "api_token"
      ? { label: "api", icon: KeyRound, cls: "bg-cobble-100 text-accent dark:bg-cobble-700/40 dark:text-cobble-200" }
      : method === "system"
      ? { label: "sys", icon: Wrench, cls: "bg-subtle text-content dark:bg-slate-700 dark:text-slate-300" }
      : { label: "ui", icon: ShieldCheck, cls: "bg-moss-100 text-moss-700 dark:bg-moss-700/40 dark:text-moss-200" };
  const Icon = cfg.icon;
  return (
    <span
      className={
        "inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded uppercase tracking-widest text-[9px] " +
        cfg.cls
      }
    >
      <Icon size={9} />
      {cfg.label}
    </span>
  );
}
