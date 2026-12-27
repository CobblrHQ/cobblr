// What to print next: the print tasks of the projects, planned on printers and pools, in the one order to do them.
// Drag a row (or press up and down) to put them in your own order; Queue it makes the queued job, and sends nothing.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, GripVertical } from "lucide-react";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { api, type DigifabPlannedPrint } from "../../lib/api";
import { useCan } from "../../lib/can";
import { movedTo, plannedFacts, queueRefusal } from "./plannedLine";

export function PlannedPrintsPanel({ slug }: { slug: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const orders = useCan("digifab:order-planned-prints") === true;
  const queues = useCan("digifab:queue-planned-print") === true;
  const [drag, setDrag] = useState<number | null>(null);
  const planned = useQuery({ queryKey: ["digifab-planned", slug], queryFn: () => api.getDigifabPlanned(slug), enabled: !!slug, refetchInterval: 12_000 });
  const items = planned.data?.planned ?? [];
  const refresh = () => { void qc.invalidateQueries({ queryKey: ["digifab-planned", slug] }); void qc.invalidateQueries({ queryKey: ["digifab-fleet", slug] }); };
  const order = useMutation({
    mutationFn: (ids: string[]) => api.orderDigifabPlanned(slug, ids),
    onSuccess: refresh,
    onError: (e) => toast.error(errorSentence(e, "Couldn't change the order.")),
  });
  const queue = useMutation({
    mutationFn: (p: DigifabPlannedPrint) => api.queueDigifabPlanned(slug, p.task_id, p.printers.length === 1 ? p.printers[0]!.name : undefined),
    onSuccess: (r) => { toast.success(`${r.file} is queued for ${r.printer}. Start it from the queue.`); refresh(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't queue it.")),
  });
  if (!items.length) return null;
  const ids = items.map((p) => p.task_id);
  const move = (from: number, to: number) => order.mutate(movedTo(ids, from, to));
  return (
    <section aria-label="What to print next" className="rounded-lg border border-line p-3 space-y-2">
      <div className="text-[11px] uppercase tracking-wider text-faint">Print next{orders ? " · drag to reorder" : ""}</div>
      <ol className="space-y-1.5">
        {items.map((p, i) => {
          const why = queueRefusal(p);
          const facts = plannedFacts(p);
          return (
            <li
              key={p.task_id}
              draggable={orders && !order.isPending}
              onDragStart={() => setDrag(i)}
              onDragOver={(e) => { if (drag !== null) e.preventDefault(); }}
              onDrop={() => { if (drag !== null && drag !== i) move(drag, i); setDrag(null); }}
              onDragEnd={() => setDrag(null)}
              className="flex flex-wrap items-center gap-2 rounded-md border border-line px-2 py-1.5 text-sm"
            >
              {orders && <GripVertical size={14} className="shrink-0 text-faint cursor-grab" aria-hidden />}
              <span className="w-5 shrink-0 text-xs text-faint">{i + 1}</span>
              <div className="min-w-0 flex-1 basis-20">
                <div className="truncate font-medium">{p.title}{p.project?.name ? <span className="text-faint font-normal"> · {p.project.name}</span> : null}</div>
                <div className="truncate text-[11px] text-faint">
                  {p.pool ? `Pool ${p.pool.name}` : p.printers.map((x) => x.name).join(", ")}
                  {p.file ? ` · ${p.file.name}` : " · no file yet"}
                  {facts ? ` · ${facts}` : ""}
                  {p.ready ? "" : ` · waiting on ${p.waiting_on.join(", ")}`}
                </div>
              </div>
              {orders && (
                <span className="ml-auto flex shrink-0">
                  <button type="button" aria-label={`Move ${p.title} up`} title="Move up" disabled={i === 0 || order.isPending} onClick={() => move(i, i - 1)} className="p-1 disabled:opacity-30"><ArrowUp size={14} /></button>
                  <button type="button" aria-label={`Move ${p.title} down`} title="Move down" disabled={i === items.length - 1 || order.isPending} onClick={() => move(i, i + 1)} className="p-1 disabled:opacity-30"><ArrowDown size={14} /></button>
                </span>
              )}
              {queues && (
                <button type="button" disabled={!!why || queue.isPending} title={why ?? "Queue it for the printer. Nothing starts until you start it."} onClick={() => queue.mutate(p)} className="shrink-0 rounded-md border border-line px-2 py-1 text-xs disabled:opacity-40">
                  Queue it
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
