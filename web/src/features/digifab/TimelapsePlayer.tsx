// A print's timelapse on its history entry: the thumbnail (the last layer), the pictures played in
// order while they are kept, and the video to download. The pictures are fetched with the session,
// a few ahead of the one showing, so a long print never loads all of its frames at once.
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Pause, Play, Trash2 } from "lucide-react";
import { DragInput, errorSentence, useConfirm, useLater, useToast } from "@cobblr/platform-web";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { api, fetchAuthBlobUrl, type DigifabTimelapse, type DigifabTimelapseFrame } from "../../lib/api";
import { useRoleAtLeast } from "../../lib/can";

const AHEAD = 8;
const KEEP_BEHIND = 12;

/** How fast the pictures play: a long print is many pictures, so it plays faster (the video does the same). */
export function playFps(count: number): number {
  return count >= 120 ? 30 : count >= 40 ? 15 : 6;
}

/** What the person who said the bed was clear is called: their name from the members, else what was said. */
function who(f: DigifabTimelapseFrame, names: Map<string, string>): string {
  return (f.confirmed_by_user && names.get(f.confirmed_by_user)) || "someone";
}

function useBlob(path: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    let made: string | null = null;
    void fetchAuthBlobUrl(path).then((u) => {
      if (!alive) { if (u) URL.revokeObjectURL(u); return; }
      made = u;
      setUrl(u);
    });
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [path]);
  return url;
}

export function TimelapsePlayer({ slug, timelapse }: { slug: string; timelapse: DigifabTimelapse }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const later = useLater();
  const mayRemove = useRoleAtLeast(ADMIN_TIER);
  const detail = useQuery({ queryKey: ["digifab-timelapse", slug, timelapse.id], queryFn: () => api.getDigifabTimelapse(slug, timelapse.id) });
  const members = useQuery({ queryKey: ["members", slug], queryFn: () => api.listMembers(slug), staleTime: 5 * 60_000 });
  const names = useMemo(() => new Map((members.data?.items ?? []).map((m) => [m.user_id, m.display_name || m.email])), [members.data]);
  const layerFrames = useMemo(() => (detail.data?.frames ?? []).filter((f) => f.kind === "layer"), [detail.data]);
  const clearFrames = useMemo(() => (detail.data?.frames ?? []).filter((f) => f.kind === "bed-clear"), [detail.data]);
  const thumb = useBlob(timelapse.has_thumb ? api.digifabTimelapseThumbPath(slug, timelapse.id) : null);

  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const cache = useRef(new Map<string, string>());
  const [, bump] = useState(0);

  // Keep the frame showing and a few ahead; let go of what is well behind.
  useEffect(() => {
    let alive = true;
    for (let i = index; i <= Math.min(layerFrames.length - 1, index + AHEAD); i++) {
      const f = layerFrames[i]!;
      if (cache.current.has(f.id)) continue;
      cache.current.set(f.id, "");
      void fetchAuthBlobUrl(api.digifabTimelapseFramePath(slug, timelapse.id, f.id)).then((u) => {
        if (!alive) { if (u) URL.revokeObjectURL(u); cache.current.delete(f.id); return; }
        if (u) cache.current.set(f.id, u); else cache.current.delete(f.id);
        bump((n) => n + 1);
      });
    }
    for (let i = 0; i < index - KEEP_BEHIND; i++) {
      const f = layerFrames[i];
      const u = f && cache.current.get(f.id);
      if (u) { URL.revokeObjectURL(u); cache.current.delete(f.id); }
    }
    return () => { alive = false; };
  }, [index, layerFrames, slug, timelapse.id]);
  useEffect(() => () => { for (const u of cache.current.values()) if (u) URL.revokeObjectURL(u); cache.current.clear(); }, []);

  useEffect(() => {
    if (!playing || layerFrames.length < 2) return;
    const id = setInterval(() => setIndex((i) => {
      const next = i + 1;
      if (next >= layerFrames.length) { setPlaying(false); return i; }
      return cache.current.get(layerFrames[next]!.id) ? next : i; // wait for the next picture rather than skip it
    }), 1000 / playFps(layerFrames.length));
    return () => clearInterval(id);
  }, [playing, layerFrames]);

  const current = layerFrames[index];
  const showing = (current && cache.current.get(current.id)) || thumb;
  const videoWords = timelapse.video === "ready" ? null : timelapse.video === "building" ? "The video is being made." : timelapse.video === "failed" ? "The video could not be made; the pictures are kept." : timelapse.video === "expired" ? "The video was removed to keep within the space set for timelapses." : null;

  async function download() {
    const u = await fetchAuthBlobUrl(api.digifabTimelapseVideoPath(slug, timelapse.id));
    if (!u) { toast.error("The video could not be fetched. Try again."); return; }
    const a = document.createElement("a");
    a.href = u;
    a.download = `timelapse-${timelapse.started_at.slice(0, 10)}.avi`;
    a.click();
    later.after("revoke-video-link", 10_000, () => URL.revokeObjectURL(u));
  }
  async function remove() {
    if (!(await confirm({ title: "Delete this timelapse?", message: "Its pictures and video are deleted for good.", confirmLabel: "Delete", destructive: true }))) return;
    try {
      await api.deleteDigifabTimelapse(slug, timelapse.id);
      void qc.invalidateQueries({ queryKey: ["digifab-history"] });
      toast.success("Timelapse deleted.");
    } catch (e) {
      toast.error(errorSentence(e, "Couldn't delete the timelapse."));
    }
  }

  return (
    <section aria-label="Timelapse" className="space-y-2 rounded border border-line dark:border-slate-700 p-2">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-semibold text-content dark:text-mortar-100">Timelapse</span>
        <span className="text-faint">{timelapse.pictures} pictures{timelapse.end_state && timelapse.end_state !== "completed" ? `, print ${timelapse.end_state}` : ""}</span>
      </div>
      {showing ? (
        // photo-frame: one picture of the print from the printer's camera, shown whole in a viewer
        // EXTERNAL-IMAGE-OK: a blob: object URL this component built from an authenticated fetch (revoked on unmount)
        <img src={showing} alt={current ? `Layer ${current.layer ?? ""} of the print` : "The last layer of the print"} className="w-full max-h-72 object-contain rounded bg-black/40" />
      ) : (
        <div className="w-full h-40 rounded bg-subtle dark:bg-slate-800 flex items-center justify-center text-xs text-faint">{layerFrames.length ? "Loading…" : "The pictures are no longer kept."}</div>
      )}
      {layerFrames.length > 1 && (
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => { if (index >= layerFrames.length - 1) setIndex(0); setPlaying((p) => !p); }} aria-label={playing ? "Pause" : "Play"} title={playing ? "Pause" : "Play"} className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded border border-line dark:border-slate-700">
            {playing ? <Pause size={16} /> : <Play size={16} />}
          </button>
          <DragInput control="range" min={0} max={layerFrames.length - 1} value={index} onPreview={(v) => { setPlaying(false); setIndex(Number(v)); }} onCommit={(v) => setIndex(Number(v))} aria-label="Scrub the timelapse" className="flex-1 accent-cobble-600" />
          <span className="text-[11px] text-faint tabular-nums">{current?.layer != null ? `Layer ${current.layer}${current.total_layers ? ` of ${current.total_layers}` : ""}` : `${index + 1} of ${layerFrames.length}`}</span>
        </div>
      )}
      {current && (
        <div className="text-[11px] text-faint flex flex-wrap gap-x-3">
          <span>{new Date(current.taken_at).toLocaleTimeString()}</span>
          {current.nozzle_c != null && <span>Nozzle {Math.round(current.nozzle_c)}°</span>}
          {current.bed_c != null && <span>Bed {Math.round(current.bed_c)}°</span>}
          {current.light != null && <span>Light {current.light ? "on" : "off"}</span>}
        </div>
      )}
      {videoWords && <div className="text-xs text-muted">{videoWords}</div>}
      <div className="flex flex-wrap items-center gap-2">
        {timelapse.video === "ready" && (
          <button type="button" onClick={() => void download()} className="inline-flex items-center gap-1.5 min-h-[44px] rounded bg-cobble-600 hover:bg-cobble-700 text-white px-3 text-sm">
            <Download size={14} /> Download video
          </button>
        )}
        {mayRemove && (
          <button type="button" onClick={() => void remove()} className="inline-flex items-center gap-1.5 min-h-[44px] rounded border border-line dark:border-slate-700 px-3 text-sm text-ember-600 dark:text-ember-400">
            <Trash2 size={14} /> Delete
          </button>
        )}
      </div>
      {clearFrames.length > 0 && (
        <ul className="text-[11px] text-faint space-y-0.5">
          {clearFrames.map((f) => (
            <li key={f.id}>The bed was said to be clear by {who(f, names)} at {new Date(f.taken_at).toLocaleString()}; a picture was kept. It is their word, not a check.</li>
          ))}
        </ul>
      )}
    </section>
  );
}
