import { useMutation, useQuery } from "@tanstack/react-query";
import { errorSentence, useRunAction, useToast } from "@cobblr/platform-web";
import { api } from "../lib/api";
import { SettingsSection } from "./SettingsSection";

export function WireDeliveryFailures({ slug }: { slug: string }) {
  // PRESS-ARGS: each button supplies the listed delivery id and its explicit Retry or Dismiss decision; no inputs remain to ask for.
  const run = useRunAction();
  const toast = useToast();
  const failures = useQuery({ queryKey: ["wire-deliveries", slug], queryFn: () => api.listWireDeliveries(slug), enabled: !!slug, refetchInterval: 60_000 });
  const resolve = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: "retry" | "dismiss" }) => run({
      actionId: "platform:resolve-wire-delivery", args: { delivery_id: id, decision },
    }),
    onSuccess: (_result, request) => {
      toast.success(request.decision === "retry" ? "Delivery queued for retry." : "Delivery dismissed.");
    },
    onError: (error: unknown) => toast.error(errorSentence(error)),
  });
  return <SettingsSection title="Deliveries needing attention">
    <div className="space-y-3">
      {failures.isError && <p role="alert">{errorSentence(failures.error)}</p>}
      {failures.data?.items.map(row => <div key={row.id} className="min-w-0 rounded border p-3 space-y-2 [overflow-wrap:anywhere]">
        <p>{row.status === "may_have_run" ? "May have run" : "Failed"}</p>
        <p>{row.error}</p>
        <p>{row.automations.map(wire => wire.label).join(", ")}</p>
        <p className="text-sm">Check the result before Retry: an interrupted action may already have happened. Dismiss stops delivery without undoing anything.</p>
        {/* AI-ACTION: platform:resolve-wire-delivery */}
        <div className="flex flex-wrap gap-2">
          <button className="min-h-11 rounded border px-3 py-2 text-sm disabled:opacity-50" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: row.id, decision: "retry" })}>Retry</button>
          <button className="min-h-11 rounded border px-3 py-2 text-sm disabled:opacity-50" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: row.id, decision: "dismiss" })}>Dismiss delivery</button>
        </div>
      </div>)}
      {failures.data?.items.length === 0 && <p>No deliveries need attention.</p>}
    </div>
  </SettingsSection>;
}
