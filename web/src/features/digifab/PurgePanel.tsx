// "Purge only when the filament changes", one switch per Bambu printer. Off until someone turns it on: an update never opts a printer in.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { errorSentence, productName, useToast } from "@cobblr/platform-web";
import { api } from "../../lib/api";
import { useCan } from "../../lib/can";

export function PurgePanel({ slug }: { slug: string }) {
  const [open, setOpen] = useState(false);
  const may = useCan("digifab:set-purge-on-change") === true;
  const fleet = useQuery({ queryKey: ["digifab-fleet", slug], queryFn: () => api.getDigifabFleet(slug), staleTime: 30_000 });
  const devices = (fleet.data?.connections ?? []).filter((c) => c.type === "bambu").flatMap((conn) => (conn.devices ?? []).map((d) => ({ conn: conn.connection_id, id: d.id, name: d.name })));
  if (!devices.length) return null;
  return (
    <div className="pt-2">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-sm font-semibold text-content dark:text-mortar-100">
        <ChevronRight size={15} className={"transition-transform " + (open ? "rotate-90" : "")} /> Purge only when the filament changes
      </button>
      {open && (
        <div className="mt-2 space-y-2 text-xs">
          <p className="text-faint leading-relaxed">For a print {productName()} sends to a Bambu P1P, the start purge is set from the filament last on the printer: none for the same type and colour, a short one for a darker colour of the same type, and Bambu's own for anything else or anything {productName()} cannot tell. This changes the print file it sends. It is off until you turn it on for a printer.</p>
          {devices.map((d) => <PrinterPurge key={`${d.conn}:${d.id}`} slug={slug} conn={d.conn} deviceId={d.id} name={d.name} may={may} />)}
        </div>
      )}
    </div>
  );
}

function PrinterPurge({ slug, conn, deviceId, name, may }: { slug: string; conn: string; deviceId: string; name: string; may: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["digifab-purge-on-change", slug, conn, deviceId], queryFn: () => api.getDigifabPurgeOnChange(slug, conn, deviceId) });
  const set = useMutation({
    mutationFn: (v: boolean) => api.setDigifabPurgeOnChange(slug, conn, deviceId, v),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["digifab-purge-on-change", slug, conn, deviceId] }); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save")),
  });
  return (
    <label className="flex min-h-[44px] items-center justify-between gap-2">
      <span className="min-w-0 [overflow-wrap:anywhere] text-content dark:text-mortar-100">{name}</span>
      <input type="checkbox" aria-label={`Purge only when the filament changes on ${name}`} disabled={!may || !q.data || set.isPending} checked={q.data?.on === true} onChange={(e) => set.mutate(e.target.checked)} />
    </label>
  );
}
