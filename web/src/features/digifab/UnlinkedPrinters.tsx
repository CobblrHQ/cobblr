// Printers a Bambu account lists that no machine record is linked to, and what
// the floor says about a connection whose sign-in Bambu no longer accepts. The
// same two actions (Link to a printer, Add as a new printer) are offered on the
// floor's "Unlinked printers" row and in Sign in again's result.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Link2, Plus, Printer } from "lucide-react";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { api, type DigifabFleetConnection } from "../../lib/api";
import { useRoleAtLeast } from "../../lib/can";
import { Combobox } from "../../components/Combobox";
import { BambuSignInAgainButton } from "../../components/BambuSignInAgain";
import { fetchAllMachines, machinesWithSerial } from "./all-machines";
import { bambuSignInExpired } from "../../lib/bambu-sign-in";

// vocab-lint-ok: what a Bambu account lists is a printer, whatever the workspace calls its machine collection
const PICK_RECORD = " - pick the printer record - ";

export interface UnlinkedPrinter { id: string; name: string; model?: string; serial?: string }

/** Link one printer a connection lists to a machine record, or make the record and link it. */
export function UnlinkedPrinterActions({ slug, connectionId, printer, onLinked }: { slug: string; connectionId: string; printer: UnlinkedPrinter; onLinked?: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [picking, setPicking] = useState(false);
  const machines = useQuery({ queryKey: ["digifab-all-machines", slug], queryFn: () => fetchAllMachines(slug), enabled: true });
  const done = () => {
    for (const key of [["digifab-links", slug], ["digifab-fleet", slug], ["fabrication-floor", slug], ["digifab-all-machines", slug], ["machines", slug]]) void qc.invalidateQueries({ queryKey: key });
    onLinked?.();
  };
  // GATED-BY: UnlinkedPrinterActions is drawn only where useRoleAtLeast(ADMIN_TIER) holds (the floor row, the sign-in result), as the link route requires
  const link = useMutation({
    mutationFn: async (m: { id: string; name: string }) => { await api.createDigifabLink(slug, { connection_id: connectionId, remote_device_id: printer.id, remote_device_name: printer.name, machine_id: m.id, machine_label: m.name }); return m; },
    onSuccess: (m) => { toast.success(`${printer.name} is linked to ${m.name}.`); setPicking(false); done(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't link.")),
  });
  const add = useMutation({
    mutationFn: async () => {
      const made = await api.createMachine(slug, { name: printer.name, manufacturer: "Bambu Lab", family: printer.model ?? null, serial_number: printer.id, metadata: { printer_kind: "bambu" } });
      await api.createDigifabLink(slug, { connection_id: connectionId, remote_device_id: printer.id, remote_device_name: printer.name, machine_id: made.id, machine_label: printer.name });
      return made;
    },
    onSuccess: () => { toast.success(`${printer.name} is added as a printer and linked.`); done(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't add the printer.")),
  });
  const matches = machinesWithSerial(machines.data?.items ?? [], printer.serial ?? printer.id);
  const btn = "min-h-11 inline-flex items-center gap-1.5 rounded border border-line px-3 text-sm text-accent hover:bg-subtle disabled:opacity-50 dark:border-slate-600";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={btn} disabled={link.isPending || add.isPending} onClick={() => setPicking((v) => !v)}><Link2 size={14} /> Link to a printer</button>
      <button type="button" className={btn} disabled={link.isPending || add.isPending} onClick={() => add.mutate()}><Plus size={14} /> Add as a new printer</button>
      {matches.length > 0 && <div className="basis-full space-y-2">
        <p className="text-sm">{matches.length === 1 ? "A printer record has this serial number:" : "Several printer records have this serial number. Choose which one:"}</p>
        {matches.map(m => <button key={m.id} type="button" className={btn} disabled={link.isPending || add.isPending} onClick={() => link.mutate(m)}>Link to {m.name}{m.instLabel ? ` · ${m.instLabel}` : ""}</button>)}
      </div>}
      {picking && (
        <div className="basis-full">
          <Combobox
            value=""
            placeholder={PICK_RECORD}
            options={(machines.data?.items ?? []).map((m) => ({ value: m.id, label: m.instLabel ? `${m.name} · ${m.instLabel}` : m.name }))}
            onChange={(id) => { const m = (machines.data?.items ?? []).find((x) => x.id === id); if (m) link.mutate(m); }}
          />
        </div>
      )}
    </div>
  );
}

/** What the floor says at each Bambu connection: an expired sign-in with its fix,
 *  and the printers its account lists that are linked to no record. */
export function BambuConnectionNotices({ slug, connections }: { slug: string; connections: DigifabFleetConnection[] }) {
  const setsUp = useRoleAtLeast(ADMIN_TIER);
  const expired = (c: DigifabFleetConnection) => c.sign_in_expired || bambuSignInExpired(c.error);
  const bambu = connections.filter((c) => c.type === "bambu" && (expired(c) || c.unlinked_devices?.length));
  if (!bambu.length) return null;
  return (
    <div className="space-y-3">
      {bambu.map((c) => (
        <div key={c.connection_id} className="space-y-2">
          {expired(c) && (
            <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-ember-500/40 bg-ember-500/10 p-3 text-sm text-content dark:text-mortar-100">
              <AlertTriangle size={16} className="shrink-0 text-ember-600 dark:text-ember-500" aria-hidden />
              <span className="min-w-0 flex-1 basis-24">Bambu sign-in for {c.account_email || c.label} has expired</span>
              {setsUp
                ? <BambuSignInAgainButton connectionId={c.connection_id} label={c.label} className="min-h-11 inline-flex items-center rounded bg-cobble-600 px-4 text-sm font-medium text-white hover:bg-cobble-700" />
                : <span className="text-xs text-muted dark:text-slate-400">An owner or admin signs in again.</span>}
            </div>
          )}
          {!!c.unlinked_devices?.length && (
            <section aria-label={`Unlinked printers on ${c.label}`} className="rounded-lg border border-line dark:border-slate-700 p-3 space-y-2">
              <h3 className="text-[10px] uppercase tracking-widest text-accent">Unlinked printers · {c.label}</h3>
              <p className="text-xs text-muted dark:text-slate-400">This account lists these printers, and no printer record is linked to them yet.</p>
              <ul className="space-y-2">
                {c.unlinked_devices.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-line dark:border-slate-700 p-2">
                    <Printer size={14} className="text-faint" aria-hidden />
                    <span className="min-w-0 flex-1 basis-24 truncate text-sm font-medium text-content dark:text-mortar-100">{p.name}</span>
                    {setsUp && <UnlinkedPrinterActions slug={slug} connectionId={c.connection_id} printer={p} />}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      ))}
    </div>
  );
}
