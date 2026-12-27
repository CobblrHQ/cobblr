// "Not on the floor yet": printer records that look networked and are linked to
// no device on the farm, each with Connect already filled in from the record.
// The same list is what GET /floor and the assistant's floor read answer with.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Wifi } from "lucide-react";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { api, type NotOnFloorPrinter } from "../../lib/api";
import { useRoleAtLeast } from "../../lib/can";
import { CreateConnectionModal } from "./fleet";

/** What Connect starts from: the record's own kind, name and address. */
export interface ConnectPreset {
  kind: string | null;
  name: string;
  host: string;
  machineId: string | null;
  /** The id its bridge gives the device, to link by when the bridge is not answering. */
  deviceId?: string | null;
  bridge?: string | null;
}

export function presetOf(p: NotOnFloorPrinter): ConnectPreset {
  return { kind: p.kind, name: p.name, host: p.host, machineId: p.machine_id, deviceId: p.device_id };
}

export const floorQueryKey = (slug: string) => ["fabrication-floor", slug] as const;

/** The floor's list, for the floor and for a printer's own page. */
export function useNotOnTheFloor(slug: string): NotOnFloorPrinter[] {
  const floor = useQuery({ queryKey: floorQueryKey(slug), queryFn: () => api.getFabricationFloor(slug), enabled: !!slug, refetchInterval: 15_000 });
  return floor.data?.not_on_floor ?? [];
}

/** Connect a printer to the farm through the bridge, then link the new device to
 *  the record it came from. The bridge says what the printer is called; when it
 *  cannot yet (it is down) the connection is still made and the record's page
 *  offers the link once it answers. */
export function ConnectPrinterModal({ slug, preset, onClose }: { slug: string; preset: ConnectPreset; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const conns = useQuery({ queryKey: ["digifab-connections", slug], queryFn: () => api.listDigifabConnections(slug), enabled: !!slug });
  const done = async (connectionId?: string) => {
    let linked = false;
    let bridgeSilent = false;
    if (connectionId && preset.machineId) {
      try {
        let devices: { id: string; name: string }[] | null = null;
        try { devices = (await api.listDigifabDevices(slug, connectionId)).items; } catch { bridgeSilent = true; }
        // A bridge that answers names the printer; one that does not still gets the id its driver gives it.
        const one = devices === null ? (preset.deviceId ? { id: preset.deviceId, name: preset.name } : undefined) : devices.length === 1 ? devices[0] : devices.find((d) => d.name.toLowerCase() === preset.name.toLowerCase());
        if (one) {
          // GATED-BY: ConnectPrinterModal is drawn only by NotOnTheFloor and the printer's page, both of which ask useRoleAtLeast(ADMIN_TIER)
          await api.createDigifabLink(slug, { connection_id: connectionId, remote_device_id: one.id, remote_device_name: one.name, machine_id: preset.machineId, machine_label: preset.name });
          linked = true;
        }
      } catch (e) {
        toast.error(`Connected, but linking ${preset.name} failed: ${errorSentence(e)}`);
      }
      if (!linked) toast.info(`Connected. ${preset.name} links to its record once the bridge answers: open its page to finish.`);
      else if (bridgeSilent) toast.info(`Connected and linked. ${preset.name} shows out of contact until the bridge answers.`);
    }
    void qc.invalidateQueries({ queryKey: ["digifab-connections", slug] });
    void qc.invalidateQueries({ queryKey: ["digifab-links", slug] });
    void qc.invalidateQueries({ queryKey: ["digifab-fleet", slug] });
    void qc.invalidateQueries({ queryKey: floorQueryKey(slug) });
    onClose();
  };
  if (conns.isLoading) return null;
  return (
    <CreateConnectionModal
      types={conns.data?.types ?? ["edge_adapter"]}
      typeNames={conns.data?.type_names}
      presetType="edge_adapter"
      presetName={preset.name}
      presetDriver={preset.kind ?? undefined}
      presetHost={preset.host || undefined}
      presetBridge={preset.bridge ?? null}
      onClose={onClose}
      onCreated={(id) => void done(id)}
    />
  );
}

export function NotOnTheFloor({ slug }: { slug: string }) {
  const items = useNotOnTheFloor(slug);
  const setsUp = useRoleAtLeast(ADMIN_TIER);
  const [connecting, setConnecting] = useState<NotOnFloorPrinter | null>(null);
  if (!items.length) return null;
  return (
    <section aria-label="Not on the floor yet" className="rounded-lg border border-line dark:border-slate-700 p-3 space-y-2">
      <h3 className="text-[10px] uppercase tracking-widest text-accent">Not on the floor yet</h3>
      <p className="text-xs text-muted dark:text-slate-400">These printers are in your records and look like they are on the network, but nothing connects them to the farm.</p>
      <ul className="divide-y divide-line dark:divide-slate-800">
        {items.map((p) => (
          <li key={p.machine_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
            <div className="min-w-0 flex-1 basis-20">
              <div className="text-sm font-medium text-content dark:text-mortar-100 truncate">{p.name}</div>
              <div className="text-xs text-muted dark:text-slate-400 truncate">{[p.kind_label, p.host].filter(Boolean).join(" at ") || "Address not on its record"}</div>
            </div>
            {setsUp && (
              <button type="button" onClick={() => setConnecting(p)} className="min-h-11 inline-flex items-center gap-1.5 rounded border border-line px-3 text-sm text-accent hover:bg-subtle dark:border-slate-600">
                <Wifi size={14} /> Connect
              </button>
            )}
          </li>
        ))}
      </ul>
      {connecting && <ConnectPrinterModal slug={slug} preset={presetOf(connecting)} onClose={() => setConnecting(null)} />}
    </section>
  );
}

/** Linked printers whose record keeps one address while their connection goes to
 *  another: one of the two is stale, and the farm says which two disagree. */
export function AtAnotherAddress({ slug }: { slug: string }) {
  const floor = useQuery({ queryKey: floorQueryKey(slug), queryFn: () => api.getFabricationFloor(slug), enabled: !!slug, refetchInterval: 15_000 });
  const items = floor.data?.address_drift ?? [];
  if (!items.length) return null;
  return (
    <section aria-label="At another address" data-testid="address-drift" className="rounded-lg border border-line dark:border-slate-700 p-3 space-y-2">
      <h3 className="text-[10px] uppercase tracking-widest text-accent">At another address</h3>
      <p className="text-xs text-muted dark:text-slate-400">The record and the connection of these printers name different addresses. Change the connection (Edit on its card) or the record, whichever is old.</p>
      <ul className="divide-y divide-line dark:divide-slate-800">
        {items.map((d) => (
          <li key={d.machine_id} className="py-1.5">
            <div className="text-sm font-medium text-content dark:text-mortar-100 truncate">{d.name}</div>
            <div className="text-xs text-muted dark:text-slate-400">Its record says {d.record_address}; {d.connection_label} goes to {d.connection_address}.</div>
          </li>
        ))}
      </ul>
    </section>
  );
}
