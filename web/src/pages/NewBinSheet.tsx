import { useCan } from "../lib/can";
// Register a bin the way you actually meet one: standing in front of it, phone
// in hand. Photograph it, say what is in it, done — the bin exists, with that
// photo, under that name.
//
// WHY THE NAME IS WHAT YOU SAID, VERBATIM. "toy guitars and nerf" is already
// the answer to "what is in this bin"; running it past a model to make it
// tidier would cost a round trip, a dependency on AI being configured, and the
// chance of coming back with something you did not say. Capitalisation is the
// only thing done for you.
//
// WHY THERE IS NO NEW PRINTING MACHINERY HERE. The label half was already
// built and is left exactly where it lives: a wire
// (core-locations.location.created → labels:print) queues a QR label for the
// new bin, and the queue's own auto-print policy decides what happens next —
// straight to a server printer, or through the Live box's client loop for a
// Bluetooth one. So the switch below CREATES THAT WIRE and nothing else; it is
// a connection, not a feature. Off until you turn it on, like every opt-in.
//
// One caveat worth knowing: labels:print refuses to queue when the workspace
// has no label base URL, because a QR printed by an automation with nowhere to
// point can never be fixed after printing. The sheet says so rather than
// leaving you to wonder why nothing printed.

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, Check, Printer, WifiOff, X } from "lucide-react";
import { errorSentence, forgetPhoto, keepPhoto, keeperKey, keeperOwner, keptPhotoDoor, keptPhotos, lostConnection, newKeptPhotoKey, useToast } from "@cobblr/platform-web";
import { api, ApiError, getToken, type Location, type PlatformBinding } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { CameraCaptureSheet } from "../components/CameraCaptureSheet";
import { coverWhere } from "../components/EntityImageEdit";
import { recordPhotoKeptKey } from "../components/RecordPhoto";
import { SidePanel } from "../components/SidePanel";

// WHY THE PHOTO WAITS ON THE PHONE UNTIL CREATE (#9804). The shot used to be
// uploaded the moment it was taken; offline, or on a signal that dropped, the
// upload failed with a toast and the photo was gone. Now the shot stays on the
// phone (kept-photos, IndexedDB) with the name typed so far, so a reload or a
// closed sheet brings both back. Create makes the bin, then sends the photo
// through the bin's own photo door: if the connection drops between the two,
// the photo waits at that door and the bin's page shows it and sends it when
// the connection is back. Offline, Create waits for the connection: a bin made
// later by the waiting store could not carry the photo, and pressing again
// would make a second one.

const BIN_KIND = "core-locations:location";
/** Where the sheet keeps the shot not yet made into a bin. */
const draftWhere = (slug: string) => `${slug}:new-bin`;
/** The name typed so far, kept for the signed-in person in this workspace
 *  only: another account on this phone is never offered it, and nobody
 *  signed in keeps nothing (#9823). */
const draftNameKey = (slug: string): string | null => {
  const owner = keeperOwner(getToken(), slug);
  return owner ? keeperKey(owner, "new-bin-name") : null;
};
/** The key the name was kept under before the device keeper (#9828): read
 *  once, moved to the keeper's key, then gone. */
const earlierNameKey = (slug: string): string | null => {
  const owner = keeperOwner(getToken(), slug);
  return owner ? `cobblr:new-bin-name:${owner.person}:${slug}` : null;
};
const readDraftName = (slug: string) => {
  const key = draftNameKey(slug);
  if (!key) return "";
  try {
    const kept = localStorage.getItem(key);
    if (kept !== null) return kept;
    const earlier = earlierNameKey(slug);
    const was = earlier ? localStorage.getItem(earlier) : null;
    if (earlier && was !== null) {
      localStorage.setItem(key, was);
      localStorage.removeItem(earlier);
    }
    return was ?? "";
  } catch {
    return "";
  }
};
const writeDraftName = (slug: string, name: string) => {
  const key = draftNameKey(slug);
  if (!key) return;
  try {
    if (name) localStorage.setItem(key, name);
    else localStorage.removeItem(key);
  } catch {
    // A phone that keeps nothing (a private window) still makes the bin.
  }
};

/** Whether the browser says it is online, kept current. */
function useBrowserOnline(): boolean {
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine !== false);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/** The wire that turns "a bin was created" into "a label is queued for it". */
export const BIN_LABEL_WIRE = {
  source_kind: "core-locations:location",
  action_id: "labels:print",
  trigger_type: "event" as const,
  trigger_event: "core-locations.location.created",
};

/** Find the auto-label wire among a workspace's bindings, if it has one. */
export function findBinLabelWire(bindings: PlatformBinding[]): PlatformBinding | null {
  return (
    bindings.find(
      (b) =>
        b.action_id === BIN_LABEL_WIRE.action_id &&
        b.trigger_event === BIN_LABEL_WIRE.trigger_event &&
        b.source_kind === BIN_LABEL_WIRE.source_kind,
    ) ?? null
  );
}

/** The name a phrase becomes. Verbatim, minus the things a phone adds: stray
 *  spaces, and a lowercase first letter from dictation. */
export function binNameFrom(caption: string): string {
  const t = caption.replace(/\s+/g, " ").trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : "";
}

export function NewBinSheet({
  open,
  onClose,
  parentId = null,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  /** Where the bin lives, when the caller knows (a room's page). */
  parentId?: string | null;
  onCreated?: (bin: Location) => void;
}) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const [shooting, setShooting] = useState(false);
  /** The shot, on this phone until the bin is made: its key is the upload's Idempotency-Key. */
  const [photo, setPhoto] = useState<{ file: File; key: string; preview: string } | null>(null);
  const [caption, setCaption] = useState("");
  const online = useBrowserOnline();
  const token = getToken();
  const draftDoor = useMemo(() => keptPhotoDoor(draftWhere(activeSlug), token), [activeSlug, token]);
  const captionRef = useRef<HTMLInputElement>(null);

  const bindings = useQuery({
    queryKey: ["bindings", activeSlug],
    queryFn: () => api.listBindings(activeSlug),
    enabled: !!activeSlug && open,
  });
  const wire = findBinLabelWire(bindings.data?.items ?? []);
  // Turning the automatic label on or off is a workspace automation.
  const mayWire = useCan("platform:add-wire");
  const mayUnwire = useCan("platform:remove-wire");

  // Opening the sheet goes straight to the camera: the photo is the reason you
  // are here, and a sheet that opens on an empty form makes you press twice.
  // A shot and name kept from before (a reload, a closed sheet) come back:
  // the sheet opens on them, not on the camera.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setRestored(false);
    void (draftDoor ? keptPhotos(draftDoor) : Promise.resolve([])).then((kept) => {
      if (!live) return;
      const last = kept[kept.length - 1];
      if (last) setPhoto({ file: last.file, key: last.key, preview: URL.createObjectURL(last.file) });
      setCaption((c) => c || readDraftName(activeSlug));
      setRestored(true);
    });
    return () => {
      live = false;
    };
  }, [open, draftDoor, activeSlug]);

  // Opening the sheet goes straight to the camera: the photo is the reason you
  // are here, and a sheet that opens on an empty form makes you press twice.
  useEffect(() => {
    if (open && restored && !photo) setShooting(true);
  }, [open, restored, photo]);

  useEffect(() => {
    if (!open) {
      setPhoto(null);
      setCaption("");
      setShooting(false);
    }
  }, [open]);

  /** Forget the draft: the bin was made, or the person closed the sheet on purpose. */
  const forgetDraft = async () => {
    if (photo && draftDoor) await forgetPhoto(draftDoor, photo.key);
    writeDraftName(activeSlug, "");
  };

  const takeShot = async (blob: Blob) => {
    const file = new File([blob], `bin-${Date.now()}.jpg`, { type: blob.type || "image/jpeg" });
    const key = newKeptPhotoKey();
    if (photo && draftDoor) await forgetPhoto(draftDoor, photo.key);
    // Kept as it is taken, before anything is sent: a reload, a dead battery
    // or a dropped signal never takes it.
    if (draftDoor) await keepPhoto(draftDoor, key, file, true);
    setPhoto({ file, key, preview: URL.createObjectURL(blob) });
    setShooting(false);
    // The phrase is the next thing you do, so put the cursor there. On a
    // phone that also puts the keyboard's mic one tap away, which is as
    // close to "just say it" as a browser gets on iOS.
    requestAnimationFrame(() => captionRef.current?.focus());
  };

  const create = useMutation({
    mutationFn: async () => {
      const name = binNameFrom(caption);
      // Pressed, the name is no longer a draft: a create whose answer never
      // came is sent again by the waiting store after a reload, and a name
      // still kept here would invite a second bin. It comes back only for a
      // create the phone never sent (onError).
      writeDraftName(activeSlug, "");
      const bin = await api.createLocation(activeSlug, { name, kind: "container", parent_id: parentId });
      if (!photo) return { bin, photo: "none" as const };
      // The bin exists: its photo now waits at the bin's own door, which the
      // bin's page sends from, under the key it was taken with (one file).
      const binDoor = keptPhotoDoor(coverWhere(activeSlug, recordPhotoKeptKey(BIN_KIND, bin.id)), getToken());
      if (binDoor) await keepPhoto(binDoor, photo.key, photo.file, true);
      try {
        const stored = await api.uploadFile(activeSlug, photo.file, { idempotencyKey: photo.key });
        await api.setMainPhoto(activeSlug, { entity_kind: BIN_KIND, entity_id: bin.id, image_path: api.fileRawUrl(activeSlug, stored.id, "medium") });
        if (draftDoor) await forgetPhoto(draftDoor, photo.key);
        return { bin, photo: "set" as const };
      } catch (e) {
        if (lostConnection(e)) return { bin, photo: "waiting" as const };
        if (draftDoor) await forgetPhoto(draftDoor, photo.key);
        return { bin, photo: errorSentence(e) };
      }
    },
    onSuccess: ({ bin, photo: sent }) => {
      writeDraftName(activeSlug, "");
      void qc.invalidateQueries({ queryKey: ["locations", activeSlug] });
      void qc.invalidateQueries({ queryKey: ["labels-queue", activeSlug] });
      const made = wire ? `${bin.name} created. Its label is queued.` : `${bin.name} created.`;
      if (sent === "waiting") toast.info(`${made} Its photo is kept on this phone and sent from the bin's page when you're back.`);
      else if (sent !== "set" && sent !== "none") toast.error(`${made} Its photo was not added: ${sent}`);
      else toast.success(made);
      onCreated?.(bin);
      onClose();
    },
    // Never sent (offline): the name is a draft again, kept with the shot for
    // the next try. Sent with no answer, the waiting store sends it again,
    // and the shot stays for the bin's photo.
    onError: (e) => {
      if (e instanceof ApiError && e.code === "offline") writeDraftName(activeSlug, caption);
      toast.error(errorSentence(e, "Couldn't create that bin."));
    },
  });

  // The name typed so far is kept with the shot, except while Create is on its way.
  useEffect(() => {
    if (open && restored && !create.isPending) writeDraftName(activeSlug, caption);
  }, [open, restored, activeSlug, caption, create.isPending]);

  const toggleWire = useMutation({
    mutationFn: async () => {
      if (wire) return api.deleteBinding(activeSlug, wire.id);
      return api.createBinding(activeSlug, BIN_LABEL_WIRE);
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["bindings", activeSlug] }),
    onError: (e) => toast.error(errorSentence(e, "Couldn't change that setting.")),
  });

  if (!open) return null;
  const name = binNameFrom(caption);

  return (
    <>
      <CameraCaptureSheet
        open={shooting}
        title="Photograph the bin"
        onCapture={(blob) => void takeShot(blob)}
        onClose={() => {
          setShooting(false);
          if (!photo) onClose();
        }}
      />
      {!shooting && (
        <SidePanel width="sm:w-[min(100vw,440px)]">
          <header className="flex items-center justify-between px-4 py-3 border-b border-line dark:border-slate-700 shrink-0">
            <div className="text-sm font-semibold text-content dark:text-mortar-100">New bin</div>
            <button
              title="Close"
              type="button"
              onClick={() => {
                // Closed on purpose: nothing is left waiting for a bin never made.
                void forgetDraft();
                onClose();
              }}
              className="text-faint hover:text-content"
              aria-label="Close"
            >
              <X size={18} />
            </button>
          </header>
          <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
            {photo && (
              <button
                type="button"
                onClick={() => setShooting(true)}
                className="block w-full rounded-lg overflow-hidden border border-line dark:border-slate-700"
                title="Take it again"
              >
                {/* EXTERNAL-IMAGE-OK: a local object URL from the camera capture. */}
                <img src={photo.preview} alt="the bin" className="w-full max-h-56 object-cover" />
              </button>
            )}
            <label className="block">
              <span className="text-[10px] uppercase tracking-widest text-accent block mb-1">
                what is in it
              </span>
              <input
                ref={captionRef}
                value={caption}
                onChange={(e) => setCaption(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && name && !create.isPending && (!photo || online)) create.mutate();
                }}
                placeholder="toy guitars and nerf"
                enterKeyHint="done"
                data-testid="new-bin-caption"
                className="w-full rounded-lg border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-base sm:text-sm"
              />
              <span className="mt-1 block text-[11px] text-faint dark:text-slate-500">
                This is the bin's name, exactly as you say it.
              </span>
            </label>

            {(wire ? mayUnwire : mayWire) && (
            <button
              type="button"
              onClick={() => toggleWire.mutate()}
              disabled={toggleWire.isPending || bindings.isLoading}
              data-testid="new-bin-autolabel"
              aria-pressed={!!wire}
              className="w-full flex items-start gap-3 rounded-lg border border-line dark:border-slate-700 px-3 py-2.5 text-left hover:border-cobble-300 transition disabled:opacity-50"
            >
              <span
                className={
                  "mt-0.5 h-4 w-4 shrink-0 rounded border flex items-center justify-center " +
                  (wire ? "bg-cobble-600 border-cobble-600 text-white" : "border-line dark:border-slate-600")
                }
              >
                {wire && <Check size={12} />}
              </span>
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-sm text-content dark:text-mortar-100">
                  <Printer size={13} className="text-accent" /> Print a label for every new bin
                </span>
                <span className="block text-[11px] text-muted dark:text-slate-400 mt-0.5">
                  Queues a QR label as soon as a bin is created. Your label queue's auto-print
                  setting decides whether it prints straight away.
                </span>
              </span>
            </button>
            )}
          </div>
          <div className="border-t border-line dark:border-slate-700 p-3 shrink-0 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShooting(true)}
              className="inline-flex items-center gap-1.5 text-xs text-accent hover:text-content transition"
            >
              <Camera size={13} /> {photo ? "retake" : "photo"}
            </button>
            {photo && !online && (
              <span data-testid="new-bin-waits" role="status" className="flex items-center gap-1 text-[11px] text-muted dark:text-slate-400">
                <WifiOff size={12} /> Offline. The photo and name are kept; create it when you're back.
              </span>
            )}
            <button
              type="button"
              onClick={() => create.mutate()}
              disabled={!name || create.isPending || (!!photo && !online)}
              data-testid="new-bin-create"
              className="ml-auto rounded-md bg-cobble-600 hover:bg-cobble-700 text-white px-4 py-2 text-sm transition disabled:opacity-50"
            >
              {create.isPending ? "creating…" : "Create bin"}
            </button>
          </div>
        </SidePanel>
      )}
    </>
  );
}
