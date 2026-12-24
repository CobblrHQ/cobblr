// Every printer's camera, found and watched without setup (#9891): the question a workspace is asked once, and
// the line each printer's card carries (its camera, who is watching, and its own off switch).
import { productName } from "@cobblr/platform-web/product-name";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Camera, ShieldCheck } from "lucide-react";
import { Modal, SecretInput, errorSentence, useToast } from "@cobblr/platform-web";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { api, type DigifabFleetDevice } from "../../lib/api";
import { useRoleAtLeast } from "../../lib/can";
import { floorQueryKey } from "./NotOnTheFloor";

const refresh = (qc: ReturnType<typeof useQueryClient>, slug: string) => {
  for (const key of [["digifab-fleet", slug], floorQueryKey(slug)]) void qc.invalidateQueries({ queryKey: key });
};

/** Asked once of a workspace that never chose. Nothing is switched on until it is answered. */
export function CameraWatchPrompt({ slug, hasPrinters }: { slug: string; hasPrinters: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const admin = useRoleAtLeast(ADMIN_TIER);
  const floor = useQuery({ queryKey: floorQueryKey(slug), queryFn: () => api.getFabricationFloor(slug), enabled: !!slug, refetchInterval: 15_000 });
  // GATED-BY: the prompt is drawn only where useRoleAtLeast(ADMIN_TIER) holds, as PUT /failure/camera-watch requires
  const answer = useMutation({
    mutationFn: (watch: boolean) => api.answerCameraWatch(slug, watch),
    onSuccess: (_r, watch) => { toast.success(watch ? "Every printer with a camera is watched for failures." : "Printers are not watched unless a printer's own switch says so."); refresh(qc, slug); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save that.")),
  });
  const standing = floor.data?.camera_watch;
  if (!hasPrinters || !admin || !standing?.prompt.pending) return null;
  const btn = "min-h-11 inline-flex items-center gap-1.5 rounded border border-line px-3 text-sm disabled:opacity-50 dark:border-slate-600";
  return (
    <div role="group" aria-label={standing.prompt.question} className="mb-3 rounded border border-line bg-subtle p-3 dark:border-slate-600">
      <div className="flex items-start gap-2"><ShieldCheck size={16} className="mt-0.5 shrink-0 text-accent" /><div>
        <div className="text-sm font-medium">{standing.prompt.question}?</div>
        <p className="mt-1 text-xs text-muted">Each printer's camera is found when it joins the farm. While it prints, a picture is checked for spaghetti, and {productName()} may then pause a print that looks failed and tell you. To be told without pausing and keep the pictures, switch off Auto-pause under Setup, AI failure detection. Each printer keeps its own off switch. Nothing changes until you answer.</p>
      </div></div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={`${btn} text-accent`} disabled={answer.isPending} onClick={() => answer.mutate(true)}>Yes, watch them</button>
        <button type="button" className={btn} disabled={answer.isPending} onClick={() => answer.mutate(false)}>No, not unless I turn one on</button>
      </div>
    </div>
  );
}

/** One printer's camera and watch: what was found, who is watching, and the switch. */
export function CameraWatchLine({ slug, connId, d }: { slug: string; connId: string; d: DigifabFleetDevice }) {
  const qc = useQueryClient();
  const toast = useToast();
  const admin = useRoleAtLeast(ADMIN_TIER);
  // GATED-BY: the switch is drawn only where useRoleAtLeast(ADMIN_TIER) holds, as PUT /failure/:connectionId/:deviceId/camera-watch requires
  const set = useMutation({
    mutationFn: (watch: boolean | null) => api.setPrinterCameraWatch(slug, connId, d.id, watch),
    onSuccess: () => refresh(qc, slug),
    onError: (e) => toast.error(errorSentence(e, "Couldn't change the watch.")),
  });
  // GATED-BY: the look-again button is drawn only where useRoleAtLeast(ADMIN_TIER) holds
  const again = useMutation({
    mutationFn: () => api.findPrinterCamera(slug, connId, d.id),
    onSuccess: (f) => { toast.success(`${f.label}. ${f.note}`); refresh(qc, slug); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't look for the camera.")),
  });
  const cam = d.camera_finding;
  const watch = d.camera_watch;
  if (!cam || !watch || d.managed_by_detector) return null;
  // The camera is looked for after the card is up, so these two rows change
  // their words ("not looked for yet" becomes "no camera") and their buttons
  // (Look again, Switch on) come and go once the look lands, and everything
  // under them moved a finger's width at that moment (#9869). Each row keeps
  // the room of its button, drawn hidden when it does not apply.
  const row = admin ? "min-h-11 " : "";
  const room = (words: string) => admin && <button type="button" className="min-h-11 underline" style={{ visibility: "hidden" }} aria-hidden tabIndex={-1} disabled>{words}</button>;
  return (
    <div className="mt-1 text-[10px] text-faint">
      <div className={`${row}flex flex-wrap items-center gap-x-2`} title={cam.note}>
        <span className="inline-flex items-center gap-1"><Camera size={10} /> {cam.label}</span>
        {admin && cam.state !== "found" ? <button type="button" className="min-h-11 underline" disabled={again.isPending} onClick={() => again.mutate()}>Look again</button> : room("Look again")}
      </div>
      <div className={`${row}flex flex-wrap items-center gap-x-2`}>
        <span className={watch.watching ? "text-emerald-600 dark:text-emerald-500" : undefined} title={watch.watching ? `Watched by ${watch.detector.label}` : watch.label}>
          {watch.watching ? `Watching (${watch.detector.label})` : watch.label}
        </span>
        {admin && cam.state !== "none" ? (
          <button type="button" className="min-h-11 underline" disabled={set.isPending} onClick={() => set.mutate(!watch.watching)}>
            {watch.watching ? "Switch off" : "Switch on"}
          </button>
        ) : room("Switch off")}
      </div>
    </div>
  );
}

/** One request for every printer whose camera needs its owner: one form, a row per printer. A code is typed here, by a person. */
export function CameraAccessRequest({ slug }: { slug: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const admin = useRoleAtLeast(ADMIN_TIER);
  const floor = useQuery({ queryKey: floorQueryKey(slug), queryFn: () => api.getFabricationFloor(slug), enabled: !!slug, refetchInterval: 15_000 });
  const [open, setOpen] = useState(() => { try { return new URLSearchParams(window.location.search).has("camera-access"); } catch { return false; } });
  const [rows, setRows] = useState<Record<string, { host: string; code: string }>>({});
  const needed = floor.data?.camera_watch?.access_needed;
  // GATED-BY: the form is drawn only where useRoleAtLeast(ADMIN_TIER) holds, as PUT /fleet/:connectionId/:deviceId/lan requires
  const save = useMutation({
    mutationFn: async () => {
      let saved = 0;
      for (const p of needed?.printers ?? []) {
        const r = rows[`${p.connection_id}:${p.device_id}`];
        const need = p.lacks ?? "both";
        if (!r || (need === "both" ? !r.host.trim() || !r.code.trim() : need === "code" ? !r.code.trim() : !r.host.trim())) continue;
        await api.setBambuCameraAccess(slug, p.connection_id, p.device_id, { ...(r.host.trim() ? { host: r.host.trim() } : {}), ...(r.code.trim() ? { access_code: r.code.trim() } : {}) });
        saved++;
      }
      return saved;
    },
    onSuccess: (n) => { toast.success(n ? `${n} printer${n === 1 ? "" : "s"} can be watched now.` : "Nothing to save yet."); setRows({}); refresh(qc, slug); setOpen(false); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save the camera details.")),
  });
  if (!admin || !needed?.printers.length) return null;
  const address = needed.printers.some((p) => p.lacks !== "code");
  const code = needed.printers.some((p) => p.lacks !== "address");
  const enter = address && code ? "Enter the address and access code" : address ? "Enter the address" : "Enter the access code";
  const field = "px-2 py-1 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const set = (k: string, v: Partial<{ host: string; code: string }>) => setRows((cur) => ({ ...cur, [k]: { host: "", code: "", ...cur[k], ...v } }));
  return (
    <div role="group" aria-label="Printers that can't be watched yet" className="mb-3 rounded border border-line bg-subtle p-3 dark:border-slate-600">
      <div className="flex items-start gap-2"><Camera size={16} className="mt-0.5 text-accent" /><div className="text-sm font-medium">{needed.sentence}</div></div>
      <button type="button" className="mt-2 min-h-11 inline-flex items-center rounded border border-line px-3 text-sm text-accent dark:border-slate-600" onClick={() => setOpen(true)}>{enter}</button>
      <Modal open={open} onClose={() => setOpen(false)} title={enter} subtitle="on each printer: Settings, network" size="md">
        <div className="space-y-3">
          {needed.printers.map((p) => {
            const k = `${p.connection_id}:${p.device_id}`;
            return (
              <div key={k} className="space-y-1">
                <div className="text-sm font-medium">{p.name}</div>
                <div className="flex gap-1.5">
                  {p.lacks !== "code" && <SecretInput what="printer address" value={rows[k]?.host ?? ""} onChange={(e) => set(k, { host: e.target.value })} placeholder="Printer IP - 192.168.1.x" className={field + " flex-1"} />}
                  {p.lacks !== "address" && <SecretInput secret what="access code" wrapperClassName="w-32" value={rows[k]?.code ?? ""} onChange={(e) => set(k, { code: e.target.value })} placeholder="Access code" className={field + " w-full"} />}
                </div>
              </div>
            );
          })}
          <p className="text-[11px] text-faint">Needs your bridge online on the same network. A printer left empty stays unwatched and is asked about again only when you open this.</p>
          <button type="button" className="min-h-11 rounded bg-cobble-600 px-4 text-sm text-white disabled:opacity-50" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? "Saving..." : "Save"}</button>
        </div>
      </Modal>
    </div>
  );
}
