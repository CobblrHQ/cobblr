// How old the Spoolman weights on the list are, and whether they can be
// trusted. Never a silent stale number: a server that cannot be reached, or one
// that has not been read lately, says so.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCan, useToast, errorSentence } from "@cobblr/platform-web";
import { useInventory } from "./context";
import { spoolmanLine } from "./spoolman-line";

export function SpoolmanStatus({ instance }: { instance?: string }) {
  const { api } = useInventory();
  const qc = useQueryClient();
  const toast = useToast();
  const maySync = useCan("inventory:pull-connected-stock");
  const conns = useQuery({ queryKey: ["spoolman-connections"], queryFn: () => api.listSpoolman(), refetchInterval: 15_000 });
  const items = conns.data?.items ?? [];
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  // The weights on the page move when Spoolman has been read again.
  const readAt = items.map((c) => c.reading?.read_at ?? "").join("|");
  useEffect(() => {
    if (readAt) void qc.invalidateQueries({ queryKey: ["inventory-parts"] });
  }, [readAt, qc]);
  const retry = useMutation({
    mutationFn: (id: string) => api.syncSpoolman(id, instance),
    onError: (e) => toast.error(errorSentence(e)),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["spoolman-connections"] }),
  });
  return (
    <>
      {items.map((c) => {
        const line = spoolmanLine(c, now, items.length > 1);
        if (!line) return null;
        return (
          <div
            key={c.id}
            role={line.stale ? "alert" : "status"}
            data-testid="spoolman-status"
            className={`flex flex-wrap items-center gap-2 text-sm ${line.stale ? "rounded-md border border-ember-500 px-3 py-2 text-content dark:text-mortar-100" : "text-muted dark:text-slate-400"}`}
          >
            <span className="min-w-0 break-words">{line.text}</span>
            {line.stale && maySync && (
              <button type="button" disabled={retry.isPending} onClick={() => retry.mutate(c.id)} className="min-h-11 rounded-md border border-line px-3 py-2 text-sm disabled:opacity-50">
                {retry.isPending ? "Trying…" : "Try now"}
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}
