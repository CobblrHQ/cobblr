// Timelapse settings on the digifab page: whether printers with a camera make one, how much space and
// how long they are kept, a switch per printer, and the one-time question a workspace that never
// chose is asked. An update never turns it on: it asks.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { errorSentence, useToast } from "@cobblr/platform-web";
import { api, type DigifabTimelapseSettings } from "../../lib/api";
import { useCan } from "../../lib/can";

const SPACE = [1024, 2048, 4096, 8192, 16384, 32768];
const PICTURE_DAYS = [7, 14, 30, 90];
const VIDEO_DAYS = [90, 180, 365, 730, 1825];
const gb = (mb: number) => `${mb / 1024} GB`;
const days = (d: number) => (d >= 365 ? `${Math.round(d / 365)} year${d >= 730 ? "s" : ""}` : `${d} days`);
const mb = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);

export const TIMELAPSE_QUERY = (slug: string) => ({ queryKey: ["digifab-timelapse-settings", slug], queryFn: () => api.getDigifabTimelapseSettings(slug) });

export function TimelapsePanel({ slug }: { slug: string }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const may = useCan("digifab:set-timelapse") === true;
  const settings = useQuery(TIMELAPSE_QUERY(slug));
  const save = useMutation({
    mutationFn: (patch: Partial<Pick<DigifabTimelapseSettings, "enabled" | "max_mb" | "picture_days" | "video_days">>) => api.setDigifabTimelapseSettings(slug, patch),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["digifab-timelapse-settings", slug] }); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save")),
  });
  const decline = useMutation({
    mutationFn: () => api.declineDigifabTimelapsePrompt(slug),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["digifab-timelapse-settings", slug] }); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save")),
  });
  const c = settings.data;
  const lbl = "text-[10px] uppercase tracking-widest text-faint";
  const asking = !!c && !c.chosen && may;
  return (
    <div className="pt-2">
      {asking && (
        <div role="region" aria-label="Timelapses" className="mb-2 rounded border border-line dark:border-slate-700 p-3 text-xs space-y-2">
          <div className="font-semibold text-content dark:text-mortar-100">Save a timelapse of every print?</div>
          <p className="text-faint leading-relaxed">Printers with a camera can keep a picture of each new layer as they print, and make a video at the end. The pictures show your workshop, so they stay private to this workspace, within a space limit you set. It is off until you say.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={save.isPending} onClick={() => save.mutate({ enabled: true })} className="min-h-[44px] rounded bg-cobble-600 hover:bg-cobble-700 text-white px-3 text-sm">Turn on</button>
            <button type="button" disabled={decline.isPending} onClick={() => decline.mutate()} className="min-h-[44px] rounded border border-line dark:border-slate-700 px-3 text-sm">Not now</button>
          </div>
        </div>
      )}
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-sm font-semibold text-content dark:text-mortar-100">
        <ChevronRight size={15} className={"transition-transform " + (open ? "rotate-90" : "")} /> Timelapses
      </button>
      {open && (
        <div className="mt-2 space-y-3 text-xs">
          {!c ? <div className="text-muted">Loading…</div> : (
            <>
              <p className="text-faint leading-relaxed">A picture of each new layer (never closer than 15 seconds, never further than a minute apart, every 5 seconds on the last layer) from each printer with a camera, whoever started the print. Nothing is sent to the printer and the head is never moved. At the end, a video lands on the print in its history.</p>
              <label className="flex items-center gap-2">
                <input type="checkbox" disabled={!may} checked={c.enabled} onChange={(e) => save.mutate({ enabled: e.target.checked })} />
                <span className="text-content dark:text-mortar-100 font-medium">Make a timelapse of each print</span>
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <label className="flex flex-col gap-1"><span className={lbl}>Most space</span>
                  <select aria-label="Most space for timelapses" disabled={!may} value={c.max_mb} onChange={(e) => save.mutate({ max_mb: Number(e.target.value) })} className="input !py-0.5 text-xs">
                    {[...new Set([...SPACE, c.max_mb])].sort((a, b) => a - b).map((v) => <option key={v} value={v}>{gb(v)}</option>)}
                  </select></label>
                <label className="flex flex-col gap-1"><span className={lbl}>Keep single pictures</span>
                  <select aria-label="Keep single pictures" disabled={!may} value={c.picture_days} onChange={(e) => save.mutate({ picture_days: Number(e.target.value) })} className="input !py-0.5 text-xs">
                    {[...new Set([...PICTURE_DAYS, c.picture_days])].sort((a, b) => a - b).map((v) => <option key={v} value={v}>{days(v)}</option>)}
                  </select></label>
                <label className="flex flex-col gap-1"><span className={lbl}>Keep videos</span>
                  <select aria-label="Keep videos" disabled={!may} value={c.video_days} onChange={(e) => save.mutate({ video_days: Number(e.target.value) })} className="input !py-0.5 text-xs">
                    {[...new Set([...VIDEO_DAYS, c.video_days])].sort((a, b) => a - b).map((v) => <option key={v} value={v}>{days(v)}</option>)}
                  </select></label>
              </div>
              <p className="text-faint">When the space is full the oldest pictures go first; videos are kept longer than the pictures they were made from. {c.used ? `Using ${mb(c.used.bytes)}: ${c.used.pictures} pictures and ${c.used.videos} videos.` : ""}</p>
              <PrinterSwitches slug={slug} may={may} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PrinterSwitches({ slug, may }: { slug: string; may: boolean }) {
  const fleet = useQuery({ queryKey: ["digifab-fleet", slug], queryFn: () => api.getDigifabFleet(slug), staleTime: 30_000 });
  const devices = (fleet.data?.connections ?? []).flatMap((conn) => (conn.devices ?? []).map((d) => ({ conn: conn.connection_id, id: d.id, name: d.name })));
  if (!devices.length) return null;
  return (
    <div className="space-y-1.5">
      <div className="text-[10px] uppercase tracking-widest text-faint">Printers</div>
      {devices.map((d) => <PrinterSwitch key={`${d.conn}:${d.id}`} slug={slug} conn={d.conn} deviceId={d.id} name={d.name} may={may} />)}
    </div>
  );
}

function PrinterSwitch({ slug, conn, deviceId, name, may }: { slug: string; conn: string; deviceId: string; name: string; may: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["digifab-printer-timelapse", slug, conn, deviceId], queryFn: () => api.getDigifabPrinterTimelapse(slug, conn, deviceId) });
  const set = useMutation({
    mutationFn: (v: boolean | null) => api.setDigifabPrinterTimelapse(slug, conn, deviceId, v),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["digifab-printer-timelapse", slug, conn, deviceId] }); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save")),
  });
  const value = q.data?.own === null || q.data?.own === undefined ? "workspace" : q.data.own ? "on" : "off";
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="min-w-0 [overflow-wrap:anywhere] text-content dark:text-mortar-100">{name}</span>
      <select aria-label={`Timelapse for ${name}`} disabled={!may || !q.data} value={value} onChange={(e) => set.mutate(e.target.value === "workspace" ? null : e.target.value === "on")} className="input !py-0.5 text-xs !w-auto">
        <option value="workspace">Follow the workspace{q.data ? (q.data.on ? " (on)" : " (off)") : ""}</option>
        <option value="on">On</option>
        <option value="off">Off</option>
      </select>
    </label>
  );
}
