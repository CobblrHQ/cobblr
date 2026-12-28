import { useQuery } from "@tanstack/react-query";
import { CollectionHeader, QueryError } from "@cobblr/platform-web";
import type { WorkforceApi } from "./api.js";
import { CARD, PRIMARY, SECONDARY, clockText, useWrite } from "./parts.js";

export function Today({ api, orgSlug, nav }: { api: WorkforceApi; orgSlug: string; nav: React.ReactNode }) {
  const today = useQuery({ queryKey: ["workforce", orgSlug, "today"], queryFn: () => api.today(), refetchInterval: 60_000 });
  const clock = useWrite<{ path: "/clock-in" | "/clock-out"; worker_id: string }>(orgSlug, (v) => api.operate("POST", v.path, { worker_id: v.worker_id }));
  const items = today.data?.items ?? [];
  const inNow = items.filter((w) => w.clocked_in_at);
  const out = items.filter((w) => !w.clocked_in_at);

  return (
    <div className="space-y-4">
      <CollectionHeader title="workforce" count={today.data ? `${inNow.length} in` : undefined} nav={nav} />
      {today.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {today.isError && <QueryError what="who is clocked in" onRetry={() => void today.refetch()} />}
      {today.data && items.length === 0 && <div className="text-sm text-muted italic">No workers yet. Add them on the Workers tab.</div>}
      {[{ title: "Clocked in", list: inNow }, { title: "Not clocked in", list: out }].map(
        (group) =>
          group.list.length > 0 && (
            <section key={group.title} className="space-y-2">
              <h2 className="text-sm font-semibold text-content dark:text-mortar-100">{group.title}</h2>
              <ul className="space-y-2">
                {group.list.map((w) => (
                  <li key={w.worker_id} className={`${CARD} flex items-center justify-between gap-3`}>
                    <div className="min-w-0">
                      <div className="font-medium text-content dark:text-mortar-100 truncate">{w.worker}</div>
                      <div className="text-xs text-muted">
                        {[w.crew, w.clocked_in_at ? `since ${clockText(w.clocked_in_at)}` : null, w.on ? `on ${w.on}` : null].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={w.clocked_in_at ? SECONDARY : PRIMARY}
                      disabled={clock.isPending}
                      onClick={() => clock.mutate({ path: w.clocked_in_at ? "/clock-out" : "/clock-in", worker_id: w.worker_id })}
                    >
                      {w.clocked_in_at ? "Clock out" : "Clock in"}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
    </div>
  );
}
