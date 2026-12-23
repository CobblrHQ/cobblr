// Every printer's camera, found and watched without setup (#9891): the question a workspace is asked once, and
// the line each printer's card carries (its camera, who is watching, and its own off switch).
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, ShieldCheck } from "lucide-react";
import { errorSentence, useToast } from "@cobblr/platform-web";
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
      <div className="flex items-start gap-2"><ShieldCheck size={16} className="mt-0.5 text-accent" /><div>
        <div className="text-sm font-medium">{standing.prompt.question}?</div>
        <p className="mt-1 text-xs text-muted">Each printer's camera is found when it joins the farm. While it prints, a picture is checked for spaghetti and a failing print is paused and reported. Each printer keeps its own off switch. Nothing changes until you answer.</p>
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
