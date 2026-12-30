// "Add running-low items to a list automatically?" Off until someone says so.
//
// Without a bundle, a thing running low never reached a list: the wire that
// does it came only with Groceries. A module never turns that on by itself (an
// update never opts anyone in), so the Lists page asks, once, and saying yes
// makes the same wire a bundle makes, pointed at the list the person picks. It
// shows only where something can run low (the event exists here), and says
// plainly when it is on and where things go, with the way to stop it.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ShoppingCart } from "lucide-react";
import { useStillAsking, usePlatformWeb, useToast, type PlatformWire } from "@cobblr/platform-web";
import type { ListSummary } from "./api.js";
import { errorSentence } from "@cobblr/platform-web";

export const RUNNING_LOW_EVENT = "inventory.stock.low";
const ADD_ITEM = "lists:add-item";
const EVERY_ITEM = "inventory:part";

const sendsRunningLow = (w: PlatformWire) => w.enabled && w.trigger_event === RUNNING_LOW_EVENT && w.action_id === ADD_ITEM;

/** The wire that already sends everything running low to a list, if any. One
 *  on a collection (Groceries, Wine) is for that collection's things only. */
export function runningLowWire(wires: PlatformWire[]): PlatformWire | undefined {
  return wires.find((w) => sendsRunningLow(w) && w.source_kind === EVERY_ITEM);
}

/** A wire that does it for one collection, when there is one. */
export function collectionLowWire(wires: PlatformWire[]): PlatformWire | undefined {
  return wires.find((w) => sendsRunningLow(w) && w.source_kind !== EVERY_ITEM);
}

function wireListName(w: PlatformWire, lists: ListSummary[]): string {
  const args = (w.args ?? {}) as { listId?: string; listTitle?: string };
  return lists.find((l) => l.id === args.listId)?.title ?? args.listTitle ?? "Shopping list";
}

/** The list a wire puts things on, when it exists already. */
function wireList(w: PlatformWire, lists: ListSummary[]): ListSummary | undefined {
  const name = wireListName(w, lists).trim().toLowerCase();
  return lists.find((l) => l.title.trim().toLowerCase() === name);
}

/** Whether the offer's own reads have answered, so the page around it can draw
 *  once instead of moving when the offer arrives (#7788). The same reads as
 *  the offer's, so they are asked once. */
export function useRunningLowKnown(): boolean {
  const { api, orgSlug } = usePlatformWeb();
  const can = !!api.listWires && !!api.createWire && !!api.deleteWire && !!api.listWireEvents;
  const events = useQuery({ queryKey: ["wire-events", orgSlug], queryFn: () => api.listWireEvents!(orgSlug), enabled: can, staleTime: 60_000 });
  const wires = useQuery({ queryKey: ["wires", orgSlug], queryFn: () => api.listWires!(orgSlug), enabled: can });
  const asking = useStillAsking(events, wires);
  return !can || !asking;
}

export function RunningLowOffer({ lists }: { lists: ListSummary[] }) {
  const { api, orgSlug } = usePlatformWeb();
  const qc = useQueryClient();
  const toast = useToast();
  const [pick, setPick] = useState("");
  const can = !!api.listWires && !!api.createWire && !!api.deleteWire && !!api.listWireEvents;
  const events = useQuery({ queryKey: ["wire-events", orgSlug], queryFn: () => api.listWireEvents!(orgSlug), enabled: can, staleTime: 60_000 });
  const wires = useQuery({ queryKey: ["wires", orgSlug], queryFn: () => api.listWires!(orgSlug), enabled: can });
  const turnOn = useMutation({
    mutationFn: (listId: string) =>
      api.createWire!(orgSlug, { source_kind: EVERY_ITEM, action_id: ADD_ITEM, trigger_type: "event", trigger_event: RUNNING_LOW_EVENT, args: { listId } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["wires", orgSlug] });
      toast.success("Things running low will go on that list.");
    },
    onError: (e: unknown) => toast.error(errorSentence(e)),
  });
  const turnOff = useMutation({
    mutationFn: (id: string) => api.deleteWire!(orgSlug, id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["wires", orgSlug] }),
    onError: (e: unknown) => toast.error(errorSentence(e)),
  });

  if (!can || !events.data?.items.some((e) => e.event === RUNNING_LOW_EVENT) || !wires.data) return null;
  const on = runningLowWire(wires.data.items);
  const some = on ? undefined : collectionLowWire(wires.data.items);
  // The list a collection already fills comes first: one thing on two lists is bought twice.
  const listId = pick || (some && wireList(some, lists)?.id) || lists[0]?.id || "";

  return (
    <div className="rounded-lg border border-line dark:border-slate-700 px-3 py-2.5 flex flex-wrap items-center gap-2 text-sm" data-testid="running-low-offer">
      <ShoppingCart size={15} className="text-accent shrink-0" aria-hidden />
      {/* The sentence's floor is 12rem or the room beside the cart, whichever
          is less: at 200% text 12rem is 384 px, wider than a phone (#8432). */}
      {on ? (
        <>
          <span className="flex-1 min-w-[min(12rem,calc(100%_-_23px))] text-content dark:text-mortar-100">
            Things running low go on <strong>{wireListName(on, lists)}</strong> by themselves.
          </span>
          {!on.bundle_id && (
            <button type="button" onClick={() => turnOff.mutate(on.id)} disabled={turnOff.isPending} className="text-xs text-muted hover:text-accent">
              Stop
            </button>
          )}
        </>
      ) : lists.length === 0 ? (
        <span className="flex-1 text-muted">Make a list, and things running low can go on it by themselves.</span>
      ) : (
        <>
          <span className="flex-1 min-w-[min(12rem,calc(100%_-_23px))] text-content dark:text-mortar-100">
            {some ? "Some collections put what runs low on a list by themselves. Add everything else too?" : "Add running-low items to a list automatically?"}
          </span>
          <select aria-label="Which list" value={listId} onChange={(e) => setPick(e.target.value)} className="input !w-auto text-xs">
            {lists.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => listId && turnOn.mutate(listId)} disabled={!listId || turnOn.isPending} className="px-3 py-1.5 text-xs rounded bg-cobble-600 text-white disabled:opacity-50">
            Turn on
          </button>
        </>
      )}
    </div>
  );
}
