import { withArticle } from "@cobblr/platform-contract/plural";
import { deviceRefusal, editOf, errorSentence, productName, UploadError } from "@cobblr/platform-web";
import type { ScanPurpose } from "@cobblr/platform-contract/scan-triage";
import { useScanOrigins } from "../lib/useScanOrigins";
// /scan/camera — full-screen immersive scanner, production-grade.
//
// The SHELL is a body-portaled `fixed inset-0` overlay: one tap on the
// header camera icon lands here and the stream AUTO-STARTS on mount —
// no "Start camera" button, no inbox detour. The camera fills the
// viewport; chrome (torch / area chip / status / close, reticle, the
// Assign·shutter·Done bar, manual UPC) floats over the video. Portaled
// to <body> because the app header's backdrop-blur traps position:fixed
// descendants; z-40 sits over the header (z-30) while ScanResultModal
// and the assign sheet (both z-50 Modals) still stack above.
//
// ONE screen, BOTH intake paths (the combination):
//   · a barcode in view auto-detects → blocks into the result modal;
//   · the big SHUTTER photographs a no-barcode item — the frame uploads
//     through core-files, lands as a PHOTO inbox item, and the existing
//     vision-identify wire (core-scan.scan.received → identify-photo)
//     names it in the background. Fire-and-forget; scanning never stops.
// The "Assign" area chip stamps `scan_area` on everything saved this
// session (both paths), so triage knows where you were standing.
//
// Two things make the ENGINE feel fast on an iPhone (lib/barcodeScanner):
//   1. we lock to a *plain* wide rear lens (not the ultra-wide that can't
//      focus close, nor the virtual composite that switches mid-scan) and
//      apply continuous autofocus — so you don't move the phone in/out;
//   2. on a hit we BLOCK — stop reading, pop a result modal with the
//      instant catalog match + a quantity stepper + one-tap "add to a
//      table" — instead of silently re-scanning the same code forever.
//
// Native BarcodeDetector (Chromium / iOS 17+) drives the loop when present;
// ZXing (tuned, ~110ms cadence) is the fallback. Both run on the SAME
// lens-locked stream.

import { afterArmedShot, ignoresCodes, isEchoOfHandled, type ArmOrigin, type HandledCode } from "../lib/scanArmedLanding";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeftRight, ArrowRight, Camera, Check, Flashlight, ImagePlus, Loader2, MapPin, Plus, ScanLine, SkipForward, Undo2, X, Zap } from "lucide-react";
import { ScanAreaChip } from "../components/scan-camera/ScanAreaChip";
import { ScanModeButton } from "../components/scan-camera/ScanModeButton";
import { flagsFor, scanModeOf, scanPurposeOf, type ScanMode } from "../components/scan-camera/scanMode";
import { useLater, LiveSurfaceProvider, Modal, usePageTitle, useOverlayOpenFlag, useLockPageScroll, useLayerStack, useEscapeToClose, usePasteImage, registerBottomChrome } from "@cobblr/platform-web";
import { classifyScanPayload, scannerIgnores, typedVerdict } from "../lib/scanPayload";
import { doorPlan, frameFromImage, type DoorPlan } from "../lib/imageDoor";
import { captureRoute } from "../lib/captureRoute";
import { useDeployEnv } from "../lib/deploy-env";
import { ManualScanField } from "../components/ManualScanField";
import { NfcScanButton } from "../components/NfcScanButton";
import { ingestBarcode, scannedAgain } from "../lib/scanIngest";
import { ApiError, api, subscribeConnectivity, type LiveSortEntry, type ScanInboxItem, type ScanKnownCode, type ScanResolveCandidate, type TrackedMatch } from "../lib/api";
import { LOCATION_ENTITY_KIND, decideLocationScan, filingLabel } from "../lib/scanFiling";
import { freshDedupState, shouldFireScan, pickDetection, makeDetectionCollector, type DedupState } from "../lib/scanDedup";
import { PHOTO_WANTED_ARM_MODE, nextWanted, photoQueue, promptLabel } from "../lib/photoQueue";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { LocationChipPicker } from "../components/LocationChipPicker";
import {
  SCAN_ATTEMPT_DELAY_MS,
  numericOverride,
  NATIVE_FORMATS,
  acquireScannerStream,
  NoCameraHere,
  cameraHasTorch,
  captureFrame,
  setTorch,
} from "../lib/barcodeScanner";
import { createBarcodeReader, decodeCanvasSmart } from "../lib/barcodeDecode";
import { applyLight, readLightPrefs, writeLightPrefs } from "../lib/cameraLight";
import { armScanAudio, scanBeep } from "../lib/scanFeedback";
import {
  sampleVideoLuma,
  torchAutoInitial,
  torchAutoRelease,
  torchAutoSample,
} from "../lib/torchAuto";
import { frameClockInitial, noteFrame, noteResume, shouldReacquire } from "../lib/videoLiveness";
import { zoomInitial, zoomManual, zoomPlan, zoomRange } from "../lib/scanZoom";
import { ScanResultModal } from "./ScanResultModal";
import { ScanCaptureDrawer } from "./ScanCaptureDrawer";
import { InstallOfferAfterScan } from "../components/InstallWalk";
import { ScanDiagPanel } from "./ScanDiagPanel";
import { recordDecode, recordOrientation, recordStreamRecovery, recordTorchEvent, recordTorchSample, recordZoom, scanDiagEnabled } from "../lib/scanDiag";
import { BinAdjustModal } from "../components/BinAdjustModal";
import { ScanAmbiguityModal } from "../components/ScanAmbiguityModal";
import { ScanScopeChip } from "../components/ScanScopeChip";
import { setScanScope } from "../lib/scanScope";
import { scanInboxKeys } from "../lib/scan-inbox-keys";
import { clearScanSession, isSessionFresh, readScanSession, writeScanSession, type ScanSession } from "../lib/scanSession";
import { useOpenOwnRoute } from "../lib/openOwnRoute";
import { newCapture, saveCapture, type Capture, type CaptureStamps } from "../lib/scanCapture";
import { forgetShot, keepShot, keptShots } from "../lib/keptShots";

// BarcodeDetector type — not in lib.dom.d.ts as of TS 5.7. Local shim.
interface BarcodeDetectorCtor {
  new (opts?: { formats?: string[] }): {
    detect: (source: HTMLVideoElement | ImageBitmap | HTMLCanvasElement) => Promise<
      Array<{ rawValue: string; format?: string }>
    >;
  };
  getSupportedFormats(): Promise<string[]>;
}

// "resolving" = a QR label is being resolved server-side (or its modal is up):
// decoding pauses and the preview freezes, but the STREAM stays live — same
// trick as "result". "idle" (stream torn down) is only permission-denied /
// camera-error; routing a bin label through it re-acquired the lens on every
// scan (preview flicker, iOS black-stream failures, torch reset).
type Phase = "idle" | "scanning" | "resolving" | "result";

// Where a floating note (photo-saved, reading-label, resume) sits so it clears
// the top chrome on a notched phone. One constant, three overlays — they each
// carried their own copy of this magic number, so any change to the chrome's
// height had to be remembered in three places.
const UNDER_TOP_CHROME = "max(4.5rem, calc(var(--safe-top) + 3.5rem))";

// How long a code must be ABSENT from the frame before it counts as a new scan.
// The detect loop fires every animation frame, so a code held in view produces
// sightings tens of ms apart — far below this — and reads as one continuous scan.
// A deliberate re-scan means moving the code out of frame for about this long.
const REPEAT_GAP_MS = 1300;
// A GENERIC web link (a product's marketing QR, not a Cobblr label) is held this
// long before it fires, so a real product barcode beside it — a shoebox's UPC
// next to its qr.nike.com code — gets a chance to be read and win. A non-link
// code seen during the hold fires immediately and cancels it (the operator, 2026-07-24).
const LINK_HOLD_MS = 700;

// Scan-session persistence lives in lib/scanSession.ts (one rule for the
// camera and the wedge): a session ends on Done, or after SESSION_GAP_MS idle
// or a new day, and a new one starts with no area (#4933).

/** A save that failed for want of a connection (no answer, or a gateway or an
 *  offline worker standing in for the api), as opposed to a refusal. */
export function lostConnection(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  const status = e instanceof ApiError || e instanceof UploadError ? e.status : null;
  return status === 0 || status === 502 || status === 503 || status === 504;
}

export function ScanCameraPage() {
  const later = useLater();
  usePageTitle("Scan");
  // This page IS an overlay — a body-portaled fixed inset-0 surface over the
  // whole app — so it raises the same flag every Modal and SidePanel raises.
  // Without it, floating chrome that yields to overlays (the Live pill, Quick
  // access, the feedback bubble) had no idea the scanner was up and floated
  // over the viewfinder (the operator: "it def does not belong anywhere in the camera
  // scanner").
  // Its own controls run to the bottom edge: no strip under the toasts there.
  useOverlayOpenFlag(true, "covering", { ownsBottom: true });
  // Preserve the instance-scan target (?into=…) so the modal + return keep it.
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const openOwnRoute = useOpenOwnRoute();
  const location = useLocation();
  const backToScan = `/scan${params.toString() ? `?${params}` : ""}`;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const deviceIdRef = useRef<string | null>(null);
  const detectorRef = useRef<InstanceType<BarcodeDetectorCtor> | null>(null);
  // Scanner dedup state (agreement gate + continuous-presence). The yes/no logic
  // is a pure, tested reducer (lib/scanDedup); this ref is just where its mutable
  // state lives across frames.
  const dedupRef = useRef<DedupState>(freshDedupState());
  // Deferral state for a generic web link (see LINK_HOLD_MS): the link value +
  // when its hold started. Cleared the moment a non-link code is seen.
  const linkHoldRef = useRef<{ value: string; heldAt: number } | null>(null);
  // phaseRef mirrors `phase` so the decode callbacks (set up once) read the
  // live value — once we're in the result modal, decodes are ignored. That
  // guard IS the "stop scanning the same thing over and over" fix.
  const phaseRef = useRef<Phase>("scanning");
  // Scan-serials-into-a-model: ?unitOf=<modelId> means each decoded code is a
  // SERIAL of that model, minted as a unit and the camera stays live for the
  // next — the dealership scanning 40 VINs into a lot. A ref so onDetect's deps
  // don't churn. See docs/design-decisions/within-instance-units.md.
  const unitOfRef = useRef<string | null>(params.get("unitOf"));
  useEffect(() => { unitOfRef.current = params.get("unitOf"); }, [params]);

  // Auto-start: mount straight into "scanning" so the lens turns on with no
  // extra tap. "idle" is now only the permission-denied / camera-error state.
  const [phase, setPhaseState] = useState<Phase>("scanning");
  const setPhase = useCallback((p: Phase) => {
    phaseRef.current = p;
    setPhaseState(p);
  }, []);
  const filingNoteTimerRef = useRef<number | null>(null);
  /** The scanner's ONLY way of saying something.
   *
   *  A toast renders at the bottom of the viewport, which in a full-screen
   *  camera is exactly where the shutter is: it covers the control you are
   *  about to press and eats the next touch. That was already known here for
   *  the filing confirmation and the save note, and every other message went on
   *  using toasts anyway (reported 2026-08-14: "still get toasts in camera
   *  scanner, should never happen").
   *
   *  `warn` exists so errors could come along rather than being left behind as
   *  the one thing still allowed to obstruct the shutter. They dwell longer and
   *  wrap instead of truncating, because an error you cannot finish reading is
   *  barely better than no error at all. */
  const showFilingNote = useCallback((text: string, tone: "ok" | "warn" = "ok", action?: { label: string; onClick: () => void }) => {
    setFilingNote({ text, tone, ...(action ? { action } : {}) });
    if (filingNoteTimerRef.current) window.clearTimeout(filingNoteTimerRef.current);
    // A note with a way back stays long enough to reach it (#6554).
    filingNoteTimerRef.current = window.setTimeout(
      () => setFilingNote(null),
      action ? 8000 : tone === "warn" ? 4500 : 2200,
    );
  }, []);
  /** Whatever the API threw, in a sentence. */
  const noteError = useCallback(
    (e: unknown) => showFilingNote(errorSentence(e), "warn"),
    [showFilingNote],
  );

  // ?diag=1 — measure this device instead of guessing at it (bug-queue 3/4/5).
  const [diagOpen, setDiagOpen] = useState(scanDiagEnabled);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noCamera, setNoCamera] = useState(false);
  // The camera could not be acquired (no device, permission refused). A
  // result that arrives another way (the typed field, the image door, the
  // wedge) still moves the phase to "result", and until this flag existed
  // that flip re-ran the acquisition, which failed again and put the phase
  // back to idle a frame later: the row landed in the inbox, the result sheet
  // never showed, and a browser with no camera could not see what a scan
  // does (#2891). While dead, a phase change is not a reason to retry;
  // "Try again" is.
  const [cameraDead, setCameraDead] = useState(false);
  const cameraDeadRef = useRef(false);
  const [pendingBarcode, setPendingBarcode] = useState<string | null>(null);
  const pendingPurposeRef = useRef<ScanPurpose | null>(null);
  const purposeRef = useRef<ScanPurpose>("arrival");
  // While armed for ＋Photo/Retake the scanner must not auto-detect: the label
  // you're photographing usually HAS a barcode on it, and a detection would
  // create a separate item mid-append (the orphan case).
  const armedRef = useRef(false);
  const diagRef = useRef(false);
  const zxingMarkRef = useRef<number | null>(null);
  // The viewfinder frame captured at the instant of the last barcode hit.
  // A PROMISE: canvas.toBlob is async, and the result modal fires its scan
  // within milliseconds of the hit — reading a plain ref lost the race and
  // items landed photo-less. The modal awaits this instead.
  const frameBlobRef = useRef<Promise<Blob | null> | null>(null);
  const [hasTorch, setHasTorch] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  // Auto light: "you're trying to scan and it's dark, so let me help." The
  // top-left button is the MODE switch, OFF until the person turns it on and
  // remembered on this device (cameraLight.ts, #3933: it used to start ON on
  // every open, so the light kept coming on by itself). The small button by
  // the shutter is the manual flashlight. All the strobe-avoidance lives in
  // the pure torchAuto machine; this page only applies its intents, through
  // applyLight, and turns the torch off on lifecycle events (sheet up, close).
  const [autoTorch, setAutoTorch] = useState(() => readLightPrefs().autoLight);
  const autoTorchRef = useRef(readLightPrefs().autoLight);
  const torchAutoRef = useRef(torchAutoInitial());
  /** Who lit the torch. Lifecycle offs only touch "auto"; a manual torch
   *  stays lit until the user (or the stream dying) says otherwise. */
  const torchOwnerRef = useRef<"auto" | "manual" | null>(null);
  /** The user turned an auto-lit torch OFF by hand — don't fight them again
   *  this session (flipping the mode switch clears it). */
  const autoSuppressedRef = useRef(false);
  const hasTorchRef = useRef(false);
  const lumaCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastLumaAtRef = useRef(0);
  const prevLumaFrameRef = useRef<Uint8ClampedArray | null>(null);
  /** The estimator's verdict from the LAST decode attempt: "a code is in
   *  view", the only thing that may light the torch (torchAuto.ts). */
  const lastStructureRef = useRef<boolean | undefined>(undefined);
  // Frame-liveness watchdog. iOS hands back a track that CLAIMS live+unmuted
  // after backgrounding while delivering no frames, so every track-state
  // check passes on a dead stream and the old recovery never fired (the
  // long-standing frozen-viewfinder-after-app-switch bug). The only honest
  // signal is frames actually rendering — requestVideoFrameCallback feeds
  // this clock, the decode loops ask it, and a stall bumps streamEpoch.
  const frameClockRef = useRef(frameClockInitial(Date.now()));
  const rvfcArmedRef = useRef(false);
  // Auto-zoom: the estimator locates the code on every missed frame, so "it is
  // too small to read" is a free measurement. A manual ?zoom=N turns this off —
  // an experiment you set by hand must not be steered from underneath.
  const zoomRef = useRef(zoomInitial());
  const zoomRangeRef = useRef<{ min: number; max: number } | null>(null);
  /** What the zoom chip shows: the camera's range (null = this browser cannot
   *  zoom the camera) and the level the lens is at now. */
  const [zoomUi, setZoomUi] = useState<{ range: { min: number; max: number } | null; level: number }>({ range: null, level: 1 });
  const autoZoomOffRef = useRef(false);

  // Scan area — stamped as `scan_area` (free text, the location's name) on
  // every item saved this session, barcode and photo alike. Picked via the
  // Assign sheet (LocationChipPicker over core-locations).
  const { activeSlug } = useActiveOrg();
  const scanOrigins = useScanOrigins(activeSlug);
  const scanOriginsRef = useRef(scanOrigins);
  scanOriginsRef.current = scanOrigins;
  const qc = useQueryClient();
  const [areaId, setAreaId] = useState<string | null>(null);
  // Scan-into-container: the active bin can be a container ENTITY (a server
  // asset, a machine) instead of a location. Mutually exclusive with areaId.
  const [containerBin, setContainerBin] = useState<{ kind: string; id: string } | null>(null);
  const containerBinRef = useRef<{ kind: string; id: string } | null>(null);
  const [assignOpen, setAssignOpen] = useState(false);
  // Per-ITEM location override. Deliberately its own layer, not inline in the
  // sheet: a full picker can't fit in the height above the shutter, and the
  // session chip must keep meaning "where I'm standing" for the fast path.
  const [placingItem, setPlacingItem] = useState<ScanInboxItem | null>(null);
  const [shutterBusy, setShutterBusy] = useState(false);
  const [flash, setFlash] = useState(false);
  // A shutter capture whose SAVE failed — the framed photo survives for a
  // retry tap instead of vanishing into an error toast (garage corners and
  // elevators drop POSTs; the item was already put back on the shelf).
  // The capture itself is kept, not its picture: a retry is the same capture,
  // so its writes carry the same keys and a try that had landed is not made
  // again (lib/scanCapture.ts).
  // `lost`: its save failed for want of a connection, so it is sent again by
  // itself when the connection is back; a refusal waits for the person.
  const [failedShot, setFailedShot] = useState<{ capture: Capture; lost?: boolean; stored?: boolean } | null>(null);
  /** The restored shot owed its one try (offerNextKept). */
  const sendRestored = useRef<string | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  // ＋Photo: the next shutter press APPENDS to this item instead of creating a
  // new one (the label shot then the display shot, on one record). Held in a
  // ref too because the shutter reads it from a callback.
  // THE ARM — "the next shutter press attaches to THIS item instead of making
  // a new one", which is what the paperclip on the shutter means. One state
  // with a mode, not a parallel useState per mode: a third one (catalog) as
  // its own flag would have meant three refs, three clears and three places to
  // forget. The mode only decides where the shot LANDS.
  //   append  — another shot on the record (the label, then the display shot)
  //   retake  — replace the shot the name came from, and read it again
  //   catalog — this shot becomes the item's display photo (the "nice photo",
  //             ADDED alongside the catalog art rather than replacing anything
  //             about the identification)
  type ArmMode = "append" | "retake" | "catalog";
  // `fromSheet` is where the shot should land you BACK. Without it an armed
  // capture always ended in the mini drawer, because that is what the arm
  // opened on its way out — so ＋ on the Scanned sheet felt like being dumped
  // into a different scan (reported 2026-08-17).
  type Arm = { id: string; name: string; mode: ArmMode; origin: ArmOrigin };
  const [arm, setArm] = useState<Arm | null>(null);
  const armRef = useRef<Arm | null>(null);
  armRef.current = arm;
  armedRef.current = !!arm;
  diagRef.current = diagOpen;
  // An arm taken FROM a sheet must also surface the mini drawer: the armed
  // strip ("taking another photo…") lives there, and the sheet is about to
  // close without restoring it.
  const armFromSheet = (it: ScanInboxItem, mode: ArmMode, origin: "result" | "review") => {
    armFor(it, mode, origin);
    setDrawerItem(it);
    setDrawerDismissed(false);
  };
  const armFor = useCallback(
    (it: ScanInboxItem, mode: ArmMode, origin: ArmOrigin = "shutter") =>
      setArm({
        id: it.id,
        name: it.suggested_candidates?.[0]?.name ?? it.suggested_name ?? "this item",
        mode,
        origin,
      }),
    [],
  );
  // ── "I'll photograph this", arriving from somewhere else ──────────────
  //
  // Items a person marked at a desk. The whole point is that you never hunt for
  // them: the scanner opens already knowing. Polled rather than fetched once,
  // because the mark is routinely set on ANOTHER device seconds before you pick
  // this one up.
  const wantedQ = useQuery({
    queryKey: ["scan-photo-wanted", activeSlug],
    // A FACET, not a page of the inbox: the server answers "which ones want a
    // photo" in one capped read and says so if it had to cap. Fetching the
    // whole pending queue to filter it here would grow with the inbox and pull
    // hundreds of rows onto a phone to find the two that matter.
    // paginate-ok: a triage facet is a bounded single-read answer, not a list anyone pages through.
    queryFn: () => api.listScanInbox(activeSlug, { triage: "photo_wanted", limit: 50 }),
    enabled: !!activeSlug,
    staleTime: 20_000,
    refetchInterval: 60_000,
  });
  const wantedQueue = useMemo(() => photoQueue(wantedQ.data?.items ?? []), [wantedQ.data]);
  // "Not now" — session-scoped, because it means not now rather than never.
  // Never is clearing the mark, which has its own button on the card.
  const [promptWavedOff, setPromptWavedOff] = useState<Set<string>>(new Set());
  const wantedNext = nextWanted(wantedQueue, promptWavedOff);

  // ?want=<id> — a link that arrives already pointed at one item (the dashboard
  // row, a notification). Consume-once like this page's other deep links: the
  // param seeds the arm and is then stripped, or a refresh would re-point the
  // camera at something already dealt with.
  const wantParam = params.get("want");
  useEffect(() => {
    if (!wantParam) return;
    const target = (wantedQ.data?.items ?? []).find((i) => i.id === wantParam);
    if (!target) return; // still loading, or someone else already photographed it
    armFor(target, PHOTO_WANTED_ARM_MODE);
    const next = new URLSearchParams(params);
    next.delete("want");
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantParam, wantedQ.data]);

  // Dismissed = "I've dealt with this one, hide it". Cleared on the next save
  // so the drawer comes back for the next capture.
  const [drawerDismissed, setDrawerDismissed] = useState(false);
  const [drawerItem, setDrawerItem] = useState<ScanInboxItem | null>(null);
  // The drawer's full sheet is open: dim the viewfinder behind it and PAUSE
  // barcode detection — a code drifting into frame mid-edit would flip to the
  // result phase and unmount the sheet under the user's fingers. A ref twin
  // because the decode callbacks are bound once.
  const [sheetOpen, setSheetOpen] = useState(false);
  const sheetOpenRef = useRef(false);
  const handleSheetExpanded = useCallback((open: boolean) => {
    sheetOpenRef.current = open;
    setSheetOpen(open);
  }, []);
  // A barcode item being REVIEWED: the drawer's swipe-up reopens the same
  // "Scanned" sheet it was born in (ScanResultModal in existingItem mode)
  // instead of the photo sheet - one item, one sheet. Blocks detection and
  // dims the viewfinder exactly like an open drawer sheet.
  const [reviewItem, setReviewItem] = useState<ScanInboxItem | null>(null);
  const reviewItemRef = useRef<ScanInboxItem | null>(null);
  reviewItemRef.current = reviewItem;
  // The live Scanned sheet's row. The PAGE owns the barcode ingest (below) so
  // the sheet can close the instant an action is taken — an intent pressed
  // before the row lands is queued in earlyIntentRef and runs on arrival
  // (the operator: "if I'm moving fast… I should be able to do that").
  const [resultItem, setResultItem] = useState<ScanInboxItem | null>(null);
  const [ingestBusy, setIngestBusy] = useState(false);
  // What the decoded code already is here, from the workspace's own records
  // (#6436): asked before the photo is even sent, shown the moment it answers.
  const [knownCode, setKnownCode] = useState<{ code: string; known: ScanKnownCode } | null>(null);
  const ingestKeyRef = useRef<string | null>(null);
  const earlyIntentRef = useRef<"discard" | "retake" | "photo" | null>(null);
  const resultItemRef = useRef<ScanInboxItem | null>(null);
  // Bumped to ask the drawer to collapse its expanded sheet (the + shutter
  // path for a photo item); the drawer owns the state, the page only asks.
  const [collapseNonce, setCollapseNonce] = useState(0);
  // A camera-LOCAL "photo saved" note (the author): the global toast landed at the
  // bottom and covered the shutter / UPC field, blocking rapid back-to-back
  // captures. This shows briefly at the TOP over the dark preview instead.
  // The last shutter frame as an object URL — the drawer's thumbnail, shown
  // the instant it's captured (before the upload finishes, offline included).
  // itemId is attached once the save lands so the drawer knows whose it is.
  const [lastFrame, setLastFrame] = useState<{ url: string; itemId: string | null } | null>(null);
  const setFrame = useCallback((blob: Blob) => {
    setLastFrame((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return { url: URL.createObjectURL(blob), itemId: null };
    });
  }, []);
  useEffect(() => () => setLastFrame((prev) => { if (prev) URL.revokeObjectURL(prev.url); return null; }), []);
  // Filing feedback ("Filing into Guest Bedroom") shows HERE, at the top over the
  // dark preview — not through the global toast, which renders at the bottom and
  // sat directly on top of the shutter (the exact obstruction the author already
  // worked around for the photo-saved note). Same top slot, tap-through, auto-hide.
  const [filingNote, setFilingNote] = useState<{ text: string; tone: "ok" | "warn"; action?: { label: string; onClick: () => void } } | null>(null);
  // Reading a QR label pauses the camera (the preview freezes) while we ask the
  // server what it points at. THAT is the moment worth narrating — the old
  // always-on "scanning" chip said "scanning" when the reticle already showed it
  // and went silent right here, so the freeze read as a hang.
  const [resolvingNote, setResolvingNote] = useState(false);
  // A scanned key that named several entities — the person picks, we never do.
  const [ambiguous, setAmbiguous] = useState<{
    key: string;
    candidates: ScanResolveCandidate[];
    truncated: boolean;
  } | null>(null);
  // Single-SKU bin (scanned its QR): direct qty-adjust modal for the one SKU
  // that lives there — the "bin of M3 screws" flow.
  const [binAdjust, setBinAdjust] = useState<{
    locationId: string;
    locationName: string;
    item: import("../lib/api").TrackedMatch;
  } | null>(null);
  // Move mode: scanning something already tracked (single exact
  // barcode match) auto-moves it into the active bin instead of triaging.
  const [moveMode, setMoveMode] = useState(() => localStorage.getItem("cobblr-scan-move-mode") === "1" && localStorage.getItem("cobblr-scan-count-mode") !== "1" && localStorage.getItem("cobblr-scan-sort-mode") !== "1" && params.get("sort") !== "1");
  const toggleMoveMode = useCallback(() => {
    setMoveMode((v) => {
      localStorage.setItem("cobblr-scan-move-mode", v ? "0" : "1");
      return !v;
    });
  }, []);
  // Count mode (a stocktake at a shelf): a scan of something you already have
  // opens its count in Set total, so the number you type is the number on
  // the shelf, filed as a correction. Everywhere else a scan starts in Change
  // by, what is in your hands (#3884). Remembered like Move and Sort.
  const [countMode, setCountMode] = useState(() => localStorage.getItem("cobblr-scan-count-mode") === "1" && params.get("sort") !== "1");
  // In-session MOVE HISTORY ("↶ Undo last N"): every auto/manual move
  // pushes here; each undo pops the most recent and re-files the entity where
  // it was — repeated taps walk back through the whole run. Only moves with a
  // known previous location are undoable (the endpoint needs a target).
  type MoveRec = { itemId: string; match: TrackedMatch; prevLocationId: string | null; title: string };
  const [moveStack, setMoveStack] = useState<MoveRec[]>([]);
  const undoableMoves = moveStack.filter((m) => m.prevLocationId);
  const undoMove = useMutation({
    mutationFn: (mv: MoveRec) =>
      api.scanAttach(activeSlug, mv.itemId, {
        kind: mv.match.kind,
        entity_id: mv.match.id,
        instance: mv.match.instance ?? undefined,
        mode: "move",
        location_id: mv.prevLocationId ?? undefined,
      }),
    onSuccess: (_r, mv) => {
      showFilingNote(`Moved ${mv.title} back`);
      setMoveStack((s) => s.filter((x) => x !== mv));
    },
    onError: (e) => noteError(e),
  });
  const locations = useQuery({
    queryKey: ["core-locations", activeSlug],
    queryFn: () => api.listLocations(activeSlug),
    enabled: !!activeSlug,
    staleTime: 60_000,
  });

  // Which QR'd kinds act as a CONTAINER bin ("scan into this")? Derived from the
  // entity-kind registry's declared traits — physical + unique (a server, a
  // machine, a tool chest), never a hardcoded module list. Locations are handled
  // by their own earlier branch; fungible kinds keep the normal scan behavior.
  const kindsQ = useQuery({
    queryKey: ["entity-kinds", activeSlug],
    queryFn: () => api.listEntityKinds(activeSlug),
    enabled: !!activeSlug,
    staleTime: 300_000,
  });
  const containerKindsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const axis = (t: unknown): string | null => {
      if (t == null) return null;
      if (typeof t === "string") return t;
      const v = (t as { trait?: unknown }).trait;
      return typeof v === "string" ? v : null;
    };
    containerKindsRef.current = new Set(
      (kindsQ.data?.items ?? [])
        .filter(
          (k) =>
            k.id !== "core-locations:location" &&
            axis(k.traits?.tangibility) === "physical" &&
            axis(k.traits?.identity) === "unique",
        )
        .map((k) => k.id),
    );
  }, [kindsQ.data]);

  // External QR resolver opt-in: only consult the redirect table on a scan if
  // the workspace actually has enabled rules — a workspace without rules pays no
  // round-trip and sees zero change. See docs/design-decisions/external-qr-resolver.md.
  const hasQrRulesRef = useRef(false);
  useEffect(() => {
    if (!activeSlug) return;
    let live = true;
    api
      .scanQrRules(activeSlug)
      .then((r) => {
        if (live) hasQrRulesRef.current = r.rules.some((rule) => rule.enabled);
      })
      .catch(() => {
        /* no rules / not reachable → resolver stays off */
      });
    return () => {
      live = false;
    };
  }, [activeSlug]);
  const areaName = useMemo(() => {
    if (!areaId) return null;
    const loc = (locations.data?.items ?? []).find((l) => l.id === areaId);
    return loc ? (loc.short_name ?? loc.name) : null;
  }, [areaId, locations.data]);
  // Refs so the memoised detect callback reads live values without re-binding
  // (re-binding would restart the camera). Scan-to-set reads these.
  const areaIdRef = useRef(areaId);
  areaIdRef.current = areaId;
  const locsRef = useRef(locations.data?.items);
  locsRef.current = locations.data?.items;
  containerBinRef.current = containerBin; // keep the scan-callback ref live

  // Tap-to-arm from the floor plan: /scan/camera?bin=<location-id> opens the
  // camera with that location already the active filing bin — "I'm standing
  // at the workbench." One-shot: only when no bin is set yet, once the
  // locations list can name it.
  const binParam = params.get("bin");
  useEffect(() => {
    if (!binParam || areaIdRef.current) return;
    const b = locations.data?.items?.find((l) => l.id === binParam);
    if (b) {
      setAreaId(b.id);
      showFilingNote(`Filing into ${filingLabel(b)}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [binParam, locations.data]);
  // "Turn into a bin" on the sheet made a new bin from this scan (#6891): it
  // becomes where the next scans land, and the note under the top chrome
  // carries the way back (the bin goes, the scan returns, the area too).
  const armNewBin = useCallback((bin: { id: string; name: string }, made: ScanInboxItem) => {
    const prevArea = areaIdRef.current;
    const prevContainer = containerBinRef.current;
    setContainerBin(null);
    setAreaId(bin.id);
    showFilingNote(`${bin.name} made: scans go into it`, "ok", {
      label: "Undo",
      onClick: () => {
        void api
          .unconfirmScanItem(activeSlug, made.id)
          .then(() => {
            setAreaId(prevArea);
            setContainerBin(prevContainer);
            void qc.invalidateQueries({ queryKey: ["core-locations", activeSlug] });
            void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
            showFilingNote(`${bin.name} is gone`);
          })
          .catch((e: unknown) => showFilingNote(errorSentence(e), "warn"));
      },
    });
  }, [activeSlug, qc, showFilingNote]);
  // "Scan within this" from a record or a table (#6892): ?within=<kind>:<id>
  // or ?scopeKind=<kind>, named by &scopeLabel. Held for the session, so the
  // camera's next opening in this tab keeps it until the chip clears it.
  const withinParam = params.get("within");
  const scopeKindParam = params.get("scopeKind");
  const scopeLabelParam = params.get("scopeLabel");
  useEffect(() => {
    if (!activeSlug || (!withinParam && !scopeKindParam)) return;
    const cut = withinParam ? withinParam.lastIndexOf(":") : -1;
    const within = withinParam && cut > 0 ? { kind: withinParam.slice(0, cut), id: withinParam.slice(cut + 1) } : null;
    setScanScope(activeSlug, { ...(within ? { within } : {}), ...(scopeKindParam ? { kind: scopeKindParam } : {}), label: scopeLabelParam || "this" });
  }, [activeSlug, withinParam, scopeKindParam, scopeLabelParam]);
  // Name of the active container bin, for the chip.
  const containerName = useQuery({
    queryKey: ["container-bin-name", activeSlug, containerBin?.kind, containerBin?.id],
    queryFn: () => api.lookupEntity(activeSlug, containerBin!.kind, containerBin!.id),
    enabled: !!containerBin && !!activeSlug,
    staleTime: 60_000,
  }).data?.title;

  // ── Scan session: batch + resume ─────────────────────────────────────
  // Every save this session shares one scan_batch_id (minted lazily on the
  // FIRST save — no empty batch rows), so "Done" can open the inbox scoped
  // to exactly what you just walked around scanning. The session (batch +
  // area + count) persists in localStorage so a phone that killed the tab
  // mid-shelf can RESUME the same batch instead of fragmenting it.
  const batchIdRef = useRef<string | null>(null);
  const batchMintRef = useRef<Promise<string | null> | null>(null);
  const [savedCount, setSavedCount] = useState(0);
  const [resumable, setResumable] = useState<ScanSession | null>(null);

  const persistSession = useCallback(
    (patch: Partial<ScanSession>) => {
      writeScanSession(activeSlug, {
        batchId: batchIdRef.current,
        areaId,
        count: savedCount,
        at: Date.now(),
        ...patch,
      });
    },
    [activeSlug, areaId, savedCount],
  );

  // Mint the batch once per session; single-flight so a barcode hit and a
  // shutter press racing each other still share one batch.
  const ensureBatchId = useCallback(async (): Promise<string | null> => {
    if (batchIdRef.current) return batchIdRef.current;
    if (!batchMintRef.current) {
      batchMintRef.current = api
        .createScanBatch(activeSlug)
        .then((b) => {
          batchIdRef.current = b.id;
          return b.id;
        })
        .catch(() => {
          // A failed mint never blocks the scan itself — just un-batched.
          batchMintRef.current = null;
          return null;
        });
    }
    return batchMintRef.current;
  }, [activeSlug]);

  // SORT MODE (Live Sort, phone rig — docs/product/put-away.md §3.1): scanning
  // a product barcode routes it to a destination directive ("→ Bin 1 ·
  // Fasteners") rendered as an overlay ON the live viewfinder — the camera
  // never unmounts, no result modal. One big "Done, next" confirms; a scanned
  // bin QR while a directive shows confirms INTO that bin (retarget).
  // ?sort=1 (the homepage "Start a Live Sort" link on touch devices) arms
  // Sort mode on arrival; the preference then persists like the manual toggle.
  const [sortMode, setSortMode] = useState(() => {
    if (new URLSearchParams(window.location.search).get("sort") === "1") {
      localStorage.setItem("cobblr-scan-sort-mode", "1");
      return true;
    }
    return !countMode && localStorage.getItem("cobblr-scan-sort-mode") === "1";
  });
  purposeRef.current = scanPurposeOf({ moveMode, countMode, sortMode });
  useEffect(() => {
    localStorage.setItem("cobblr-scan-count-mode", countMode ? "1" : "0");
    localStorage.setItem("cobblr-scan-sort-mode", sortMode ? "1" : "0");
    localStorage.setItem("cobblr-scan-move-mode", moveMode ? "1" : "0");
  }, [countMode, sortMode, moveMode]);
  // Consume-once: ?sort=1 armed Sort mode above (into state + localStorage), so
  // strip it from the URL. Otherwise it persisted and re-armed Sort mode on every
  // refresh, overriding the user later toggling it OFF (the same class of bug as
  // scan?organize=pending; the operator, 2026-07-10).
  useEffect(() => {
    if (!params.has("sort")) return;
    const next = new URLSearchParams(params);
    next.delete("sort");
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // ?container_kind=&container_id= arms a SPECIFIC container as the active bin —
  // the "Scan items into this" deep-link from a container's Contents panel. Unlike
  // scanning a container's QR (gated to physical+unique kinds), an explicit link
  // arms any container the user chose, including a fungible-kind part used as a
  // one-off box (a "box of mugs"). Consume-once, like ?sort=1.
  useEffect(() => {
    const ck = params.get("container_kind");
    const ci = params.get("container_id");
    if (!ck || !ci) return;
    const cb = { kind: ck, id: ci };
    setContainerBin(cb);
    containerBinRef.current = cb;
    setAreaId(null);
    const next = new URLSearchParams(params);
    next.delete("container_kind");
    next.delete("container_id");
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const sortModeRef = useRef(sortMode);
  sortModeRef.current = sortMode;
  // Phase 3 experiment: scanning the NEXT item commits the previous directive
  // (undo chip still covers mistakes). Opt-in, persisted.
  const [sortImplicit, setSortImplicit] = useState(
    () => localStorage.getItem("cobblr-scan-sort-implicit") === "1",
  );
  const sortImplicitRef = useRef(sortImplicit);
  sortImplicitRef.current = sortImplicit;
  const toggleSortImplicit = useCallback(() => {
    setSortImplicit((v) => {
      localStorage.setItem("cobblr-scan-sort-implicit", v ? "0" : "1");
      return !v;
    });
  }, []);
  const [sortEntry, setSortEntry] = useState<LiveSortEntry | null>(null);
  const sortEntryRef = useRef<LiveSortEntry | null>(null);
  sortEntryRef.current = sortEntry;
  const [sortBusy, setSortBusy] = useState(false);
  const sortBusyRef = useRef(false);
  const [sortLast, setSortLast] = useState<LiveSortEntry | null>(null);
  const [sortCount, setSortCount] = useState(0);
  const sortSessionRef = useRef<string | null>(null);
  const sortRerouteTimer = useRef<number | null>(null);
  const toggleCountMode = useCallback(() => {
    setCountMode((v) => {
      localStorage.setItem("cobblr-scan-count-mode", v ? "0" : "1");
      return !v;
    });
  }, []);
  const toggleSortMode = useCallback(() => {
    setSortMode((v) => {
      localStorage.setItem("cobblr-scan-sort-mode", v ? "0" : "1");
      if (v) {
        // Toggling OFF pauses, never ends — the session resumes (here or on
        // the Scan page's Live Sort) and one summary covers the whole run.
        setSortEntry(null);
        setSortBusy(false);
        sortBusyRef.current = false;
      }
      return !v;
    });
  }, []);
  // One setting with four values: choosing one turns the others off.
  const scanMode = scanModeOf({ moveMode, countMode, sortMode });
  const chooseMode = useCallback(
    (m: ScanMode) => {
      const want = flagsFor(m);
      if (countMode !== want.countMode) toggleCountMode();
      if (sortMode !== want.sortMode) toggleSortMode();
      if (moveMode !== want.moveMode) toggleMoveMode();
    },
    [countMode, sortMode, moveMode, toggleCountMode, toggleSortMode, toggleMoveMode],
  );
  // Sort mode on → start/resume the caller's live put-away session.
  useEffect(() => {
    if (!sortMode) return;
    let cancelled = false;
    void api
      .startPutaway(activeSlug, {})
      .then((r) => {
        if (cancelled) return;
        sortSessionRef.current = r.session_id;
        const confirmed = (r.entries ?? []).filter((e) => e.status === "confirmed").length;
        setSortCount(confirmed);
        if (r.resumed && confirmed > 0) showFilingNote(`Sort session resumed: ${confirmed} sorted so far.`);
      })
      .catch(() => {
        // failure-copy: the sort-session request just failed (this is its catch).
        showFilingNote("Couldn't start the sort session.", "warn");
        setSortMode(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortMode, activeSlug]);

  const routeSortItem = useCallback(
    async (inboxItemId: string) => {
      const sid = sortSessionRef.current;
      if (!sid) return;
      const r = await api.putawayScan(activeSlug, sid, { inbox_item_id: inboxItemId });
      if (r.already_placed) {
        showFilingNote(`Already lives in ${r.already_placed.location_name ?? "a bin"}: re-find, not a re-sort.`);
        return;
      }
      if (!r.entry) return;
      setSortEntry(r.entry);
      // A bare item often gets its name a beat later — one silent re-route
      // upgrades "Unsorted" into a real bin in place.
      if (!r.entry.name && r.entry.status === "proposed") {
        const itemId = r.entry.inbox_item_id;
        if (sortRerouteTimer.current) window.clearTimeout(sortRerouteTimer.current);
        sortRerouteTimer.current = window.setTimeout(() => {
          void api
            .putawayScan(activeSlug, sid, { inbox_item_id: itemId })
            .then((again) => {
              if (again.entry) {
                setSortEntry((cur) => (cur && cur.inbox_item_id === itemId ? again.entry! : cur));
              }
            })
            .catch(() => {});
        }, 2_500);
      }
    },
    [activeSlug, noteError],
  );

  const handleSortScan = useCallback(
    (raw: string) => {
      if (sortBusyRef.current) return;
      const pending = sortEntryRef.current;
      if (pending) {
        if (sortImplicitRef.current && pending.status === "proposed") {
          // Implicit commit: the next scan IS the confirm gesture for the
          // previous directive (undo chip covers mistakes).
          confirmSortRef.current();
        } else {
          return; // one directive at a time
        }
      }
      sortBusyRef.current = true;
      setSortBusy(true);
      void (async () => {
        try {
          // The scan-moment frame rides along as the item's photo (best-effort).
          const blob = await (frameBlobRef.current ?? Promise.resolve(null)).catch(() => null);
          let imageFileId: string | undefined;
          if (blob) {
            const file = new File([blob], `sort-${Date.now()}.jpg`, { type: "image/jpeg" });
            imageFileId = await api
              .uploadFile(activeSlug, file)
              .then((rec) => rec.id)
              .catch(() => undefined);
          }
          const batchId = await ensureBatchId();
          // NOTE: no target_location_id — sort mode ROUTES; the active-bin
          // stamp would make every scan read as already-placed.
          const item = await api.scanBarcode(activeSlug, {
            purpose: "sort",
            barcode: raw,
            source_kind: "barcode",
            image_file_id: imageFileId,
            scan_area: areaName ?? undefined,
            scan_batch_id: batchId ?? undefined,
            enrich_ms: 3_000,
          });
          void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
          await routeSortItem(item.id);
        } catch (e) {
          noteError(e);
        } finally {
          sortBusyRef.current = false;
          setSortBusy(false);
        }
      })();
    },
    [activeSlug, areaName, ensureBatchId, qc, routeSortItem, noteError],
  );

  const confirmSort = useCallback(
    (overrideLocationId?: string) => {
      const sid = sortSessionRef.current;
      const entry = sortEntryRef.current;
      if (!sid || !entry || entry.status !== "proposed") return;
      if (!overrideLocationId && !entry.directive.location_id) {
        showFilingNote("No bin suggested - scan the bin's QR label to file it there.");
        return;
      }
      void api
        .putawayConfirm(activeSlug, sid, {
          entry_id: entry.id,
          ...(overrideLocationId ? { location_id: overrideLocationId } : {}),
        })
        .then((r) => {
          if (typeof navigator.vibrate === "function") navigator.vibrate(40);
          scanBeep("confirm");
          setSortLast(r.entry);
          // Only clear if the banner still shows THIS entry — under implicit
          // commit the next scan's directive may already be up.
          setSortEntry((cur) => (cur && cur.id === r.entry.id ? null : cur));
          setSortCount((n) => n + 1);
        })
        .catch((e) => noteError(e));
    },
    [activeSlug, noteError],
  );
  const confirmSortRef = useRef(confirmSort);
  confirmSortRef.current = confirmSort;

  // ── what a resolved QR DOES ──────────────────────────────────────────────
  // One handler for every label that resolves to an entity in this workspace,
  // whether it was printed by Cobblr (/qr/<token>) or by another system the
  // workspace taught Cobblr to read (the external QR resolver). The ACTION is a
  // property of what the label points AT, never of who printed it:
  //
  //   location  → set the filing bin (keep scanning INTO it), never navigate
  //   container → set the container bin
  //   anything else → open its detail page
  //
  // Foreign labels used to skip all of this and navigate straight to
  // detail_path, so scanning a linked companion-app room label opened the room's
  // page instead of pointing the scanner at that room.
  type ResolvedQr = {
    entity_kind: string;
    entity_id: string;
    org_slug?: string | undefined;
  };
  const routeResolved = useCallback(
    async (r: ResolvedQr | null, fallbackPath: string) => {
      const mine = !!r?.entity_id && (!r.org_slug || r.org_slug === activeSlug);
      const isLocation = mine && r!.entity_kind === LOCATION_ENTITY_KIND;

      // Sort mode with a directive on screen: a BIN label is the "put it there
      // instead" gesture. The camera never pauses for this.
      if (sortModeRef.current && sortEntryRef.current) {
        if (isLocation) confirmSortRef.current(r!.entity_id);
        else showFilingNote("That QR isn't a bin label.", "warn");
        return;
      }

      if (isLocation) {
        const locId = r!.entity_id;
        // Single-SKU bin? Then the bin's QR IS the item's label (loose M3 screws
        // carry no codes) — go straight to adjusting ITS count in THIS bin.
        // Multi-SKU / empty bins keep the filing flow below.
        try {
          const contents = await api.binContents(activeSlug, locId);
          if (contents.single && contents.items[0]) {
            const items0 = locsRef.current ?? [];
            const loc = items0.find((l) => l.id === locId);
            setBinAdjust({
              locationId: locId,
              locationName: loc ? filingLabel(loc) : "this bin",
              item: contents.items[0],
            });
            return; // stay in "resolving" — the modal owns the screen, the stream stays warm
          }
        } catch {
          /* quiet: contents unavailable, so the normal filing flow */
        }
        const items = locsRef.current ?? [];
        const byId = new Map(
          items.map((l) => [
            l.id,
            { id: l.id, name: l.name, short_name: l.short_name, parent_id: l.parent_id, kind: l.kind },
          ]),
        );
        const decision = decideLocationScan(locId, areaIdRef.current, byId);
        // Already filing here and nothing to reparent → a no-op. Re-announcing
        // "Filing into Guest Bedroom" when it's already the active bin is noise;
        // the continuous-presence dedup should stop the re-scan before this, but
        // this makes it correct even if a code briefly leaves and returns.
        if (!decision.reparent && decision.bin === areaIdRef.current) {
          setPhase("scanning");
          return;
        }
        // Nesting it is the scanner's idea, not a must: when it cannot (a
        // cycle, no permission) filing still goes on, and the note says the
        // nesting did not happen instead of claiming it did.
        let nestFailed: string | null = null;
        if (decision.reparent) {
          try {
            await api.updateLocation(activeSlug, decision.reparent.child, editOf(byId.get(decision.reparent.child), {
              parent_id: decision.reparent.parent,
            }));
            await locations.refetch();
          } catch (e) {
            nestFailed = errorSentence(e, "");
          }
        }
        setAreaId(decision.bin);
        setContainerBin(null); // location + container bins are exclusive
        containerBinRef.current = null;
        const b = byId.get(decision.bin);
        const nm = b ? filingLabel(b) : "location";
        const p = decision.reparent ? byId.get(decision.reparent.parent) : null;
        showFilingNote(
          p && nestFailed !== null
          // failure-copy: nestFailed is the reparent request's own refusal, returned a line above.
            ? `Could not put ${nm} in ${filingLabel(p)}${nestFailed ? `: ${nestFailed}` : ""}. Filing into ${nm}`
            : p ? `Filed ${nm} in ${filingLabel(p)}. Filing into ${nm}` : `Filing into ${nm}`,
        );
        setPhase("scanning");
        return;
      }

      // A container-capable entity's QR (a machine, a server asset, any
      // physical+unique kind per its declared traits) becomes the active
      // CONTAINER bin — every barcode you scan then files INTO it (a
      // placement), like a location bin. Mutually exclusive with the location
      // bin. Kinds come from the registry, never a hardcoded list.
      if (mine && containerKindsRef.current.has(r!.entity_kind)) {
        const cb = { kind: r!.entity_kind, id: r!.entity_id };
        setContainerBin(cb);
        containerBinRef.current = cb;
        setAreaId(null);
        areaIdRef.current = null;
        showFilingNote("Filing into this. Scan components to add them inside.");
        setPhase("scanning");
        return;
      }

      navigate(fallbackPath);
    },
    [activeSlug, locations, navigate, setPhase, noteError],
  );
  const routeResolvedRef = useRef(routeResolved);
  routeResolvedRef.current = routeResolved;

  const undoSort = useCallback(() => {
    const sid = sortSessionRef.current;
    const last = sortLast;
    if (!sid || !last) return;
    void api
      .putawayUndo(activeSlug, sid, { entry_id: last.id })
      .then(() => {
        setSortLast(null);
        setSortCount((n) => Math.max(0, n - 1));
        showFilingNote("Undone - back to unsorted.");
      })
      .catch((e) => noteError(e));
  }, [activeSlug, sortLast, noteError]);


  // Offer to resume a session that has not ended (lib/scanSession.ts: Done,
  // or SESSION_GAP_MS idle, or a new day ends it). A new one has no area.
  useEffect(() => {
    const s = readScanSession(activeSlug);
    if (s && s.count > 0 && isSessionFresh(s)) setResumable(s);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSlug]);
  const resume = useCallback(() => {
    if (!resumable) return;
    batchIdRef.current = resumable.batchId;
    setSavedCount(resumable.count);
    if (resumable.areaId) setAreaId(resumable.areaId);
    setResumable(null);
  }, [resumable]);

  // Keep the persisted session's area current once a session is real
  // (a batch exists or something was saved) — resume restores it.
  useEffect(() => {
    if (savedCount > 0 || batchIdRef.current) persistSession({ areaId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [areaId]);

  useEffect(() => {
    const Detector = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor })
      .BarcodeDetector;
    setSupported(!!Detector);
  }, []);

  // Close → back to wherever the scanner was opened from. A direct URL load
  // (location.key === "default") has no in-app history, so land on the scan
  // inbox instead of leaving the app.
  const close = useCallback(() => {
    if (location.key !== "default") navigate(-1);
    else navigate(backToScan);
  }, [location.key, navigate, backToScan]);

  // The overlay covers the page — stop the page behind it from scrolling.
  useLockPageScroll();

  // Beep support: create the audio context now, unlock it on the first tap
  // (iOS requires a gesture), so scan blips are audible by the first hit.
  useEffect(() => armScanAudio(), []);

  // A surface of its own, so what opens over the camera goes above it.
  const shellRef = useRef<HTMLDivElement | null>(null);
  useLayerStack(shellRef);
  // Escape closes the scanner (desktop nicety; the X is the touch path).
  // The result modal and the assign sheet own Escape while they're open.
  useEscapeToClose(phase !== "result" && !assignOpen, shellRef, close);

  // A decoded value → block into the result modal (dedup a stale repeat first).
  // EXCEPT Cobblr QR labels: a printed label encodes <host>/qr/<token>
  // (parsed by the shared qrTokenFromUrl — do NOT hand-roll a length here,
  // the token got shorter once already and the local copy went quietly dead),
  // and that's a
  // navigation, not a product — route it to the /qr resolver, which lands
  // on the labeled entity. Without this, scanning your own label staged a
  // junk "no catalog match" inbox item.
  //
  // Routed through a ref (onDetectRef) by the camera effect: onDetect's identity
  // flips whenever a toast mounts/unmounts (toast is in its deps), and the
  // camera effect stops+restarts the stream on any dep change — so a "Photo
  // saved" toast used to RESTART the camera (the flicker/reset the author saw). The
  // ref lets that effect depend only on `running`.
  const onDetectRef = useRef<(raw: string) => void>(() => {});
  /** A Cobblr label, from the lens or the typed field: resolve the token and
   *  go where it points (routeResolved), the token as the fallback target.
   *  `freeze` pauses decode and the preview while the answer is fetched;
   *  Sort mode with a directive on screen keeps the camera live instead. */
  const routeQr = useCallback(
    (token: string, opts: { freeze: boolean }) => {
      if (opts.freeze) {
        setPhase("resolving"); // freeze decode + preview; the stream stays live
        setResolvingNote(true);
      }
      void (async () => {
        const resolved = await api.resolveQrToken(token).catch(() => null);
        setResolvingNote(false);
        await routeResolvedRef.current(
          resolved?.entity_kind && resolved.entity_id
            ? {
                entity_kind: resolved.entity_kind,
                entity_id: resolved.entity_id,
                org_slug: resolved.org_slug,
              }
            : null,
          `/qr/${token}`,
        );
      })();
    },
    [setPhase],
  );
  /** The code the last armed shot landed on - see isEchoOfHandled. */
  const handledCodeRef = useRef<HandledCode | null>(null);
  const onDetect = useCallback(
    (rawIn: string) => {
      if (phaseRef.current !== "scanning") return;
      // Armed for ＋Photo / Retake - or ABOUT to be (a photo queued before the
      // row landed): ignore codes entirely. You are pointing at a label to
      // photograph it, and that label usually carries a barcode - a detection
      // here would mint a separate item mid-append. The queued case was the
      // hole: the early tap closed the sheet, the arm did not exist yet, and
      // reframing the item re-fired its code. A sheet up means editing, not
      // scanning. One tested rule: scanArmedLanding.ignoresCodes.
      if (
        ignoresCodes({
          armed: armedRef.current,
          earlyIntent: earlyIntentRef.current,
          sheetOpen: sheetOpenRef.current,
          reviewOpen: !!reviewItemRef.current,
        })
      )
        return;
      const raw = rawIn.trim();
      if (!raw) return;
      // ONE classification for the value, the same rule the typed field
      // applies (lib/scanPayload.ts): what it is decides where it goes.
      const payload = classifyScanPayload(raw, scanOriginsRef.current);
      // A link to Cobblr itself (a booth display's own QR behind the item):
      // never filed, never held, no toast. Scanning simply goes on.
      if (payload.kind === "own-link") return;
      if (isEchoOfHandled(raw, handledCodeRef.current, Date.now())) {
        // SLIDES. The decoder reads a label in view about ten times a second;
        // a fixed window expired with the can still in front of the lens and
        // the repeat gap then let a re-scan through every 1.3s - quantity
        // reached 11 in one fake-feed run. The code stops being an echo only
        // once it has been OUT of the frame for the window.
        handledCodeRef.current = { raw: handledCodeRef.current!.raw, at: Date.now() };
        return;
      }
      // HOLD a generic web link (a product's marketing QR — NOT a Cobblr label,
      // those parse via qrTokenFromUrl and route to a bin/entity). pickDetection
      // already ranks a link below every barcode WITHIN a frame, but the native
      // iOS detector reads a 2D QR every frame while the 1D UPC lands only
      // intermittently, so the link cleared the 2-sighting gate before the barcode
      // was ever co-seen — it "grabbed the QR every time, ignoring the UPC" (the operator,
      // 2026-07-24). Give the barcode a window: hold the link, and a non-link code
      // seen meanwhile fires and cancels the hold; only a link still alone after
      // LINK_HOLD_MS falls through to fire.
      if (payload.kind === "link") {
        const now = Date.now();
        const h = linkHoldRef.current;
        if (!h || h.value !== raw || now - h.heldAt > REPEAT_GAP_MS + LINK_HOLD_MS) {
          linkHoldRef.current = { value: raw, heldAt: now };
          return; // start of a fresh hold — wait for a barcode
        }
        if (now - h.heldAt < LINK_HOLD_MS) return; // still holding
        // grace elapsed and no barcode won → let the link through the gate below.
      } else {
        linkHoldRef.current = null; // a real code showed up: it wins, drop the hold
      }
      // Agreement gate + continuous-presence dedup, in one tested reducer. A code
      // held steady in the frame is ONE scan; it only re-fires after leaving the
      // frame and coming back. This is the fix for a location QR spamming a new
      // "Filing into…" toast every couple of seconds.
      if (!shouldFireScan(dedupRef.current, raw, Date.now(), REPEAT_GAP_MS)) return;
      if (typeof navigator.vibrate === "function") navigator.vibrate(70);
      scanBeep("scan");

      // ?unitOf: this code is a SERIAL, not an entity to identify. File it as a
      // unit of the target model and stay scanning — no result modal, no
      // identify pipeline. Everything below is untouched when unitOf is absent.
      if (unitOfRef.current) {
        const modelId = unitOfRef.current;
        void (async () => {
          try {
            const u = await api.mintScannedUnit(activeSlug, {
              modelId,
              instance: params.get("into"),
              serial: raw,
            });
            showFilingNote(`Filed ${u.serial_number ?? "a unit"}`);
          } catch (e) {
            // Name the code that failed — in a 40-serial run "that serial" is
            // unfindable; this one can be retyped into the manual field.
            showFilingNote(
            // failure-copy: the file request this code was sent with just threw; its message rides along.
              `Couldn't file ${raw}${e instanceof ApiError ? `: ${errorSentence(e)}` : ". Scan it again."}`,
              "warn",
            );
          }
        })();
        return;
      }

      // Sort mode with a directive on screen keeps the camera LIVE while we
      // resolve — a bin label there is the retarget gesture, not a navigation.
      const detectedPurpose = purposeRef.current;
      const sortRetarget = sortModeRef.current && !!sortEntryRef.current;

      // A native Cobblr label. What it points at decides what happens
      // (routeResolved); the token is only the fallback nav target. The typed
      // field reaches the same routeQr, so a pasted label goes where a read
      // one goes.
      if (payload.kind === "cobblr-qr") {
        routeQr(payload.token, { freeze: !sortRetarget });
        return;
      }

      // A link to a page of this instance (a record, a pairing or invite
      // link): open it, as the phone's own camera would. Only a link that is
      // not a page here (the site, the sandbox, the API) is ignored above.
      if (payload.kind === "own-route") {
        openOwnRoute(payload.route);
        return;
      }

      // Capture the frame AT the scan moment — it rides the inbox item as YOUR
      // photo next to the catalog image. Done HERE, past the Cobblr-QR path above:
      // a location / bin QR sets a filing target and makes NO inbox item, so it
      // has no use for a frame — and the synchronous full-res drawImage stutters
      // the live preview. Grabbing it only on the paths that keep it is what keeps
      // the camera smooth while you hold a location label. The video pauses on the
      // result modal, so this exact frame is also what stays on screen.
      const video = videoRef.current;
      if (video) frameBlobRef.current = captureFrame(video);

      // External QR resolver (the redirect table): a foreign label the workspace
      // has taught Cobblr to read resolves to a native entity and then behaves
      // EXACTLY like a native scan — same routeResolved, so a linked system's
      // room label sets the filing bin rather than opening the room.
      // Opt-in — only consulted when rules exist. A plain product barcode can't
      // be a foreign QR label, so it skips the round trip and Sort mode's hot
      // loop stays as fast as it was.
      // See docs/design-decisions/external-qr-resolver.md.
      if (hasQrRulesRef.current && payload.kind !== "product-code") {
        if (!sortRetarget) {
          setPhase("resolving"); // freeze decode + preview; the stream stays live
          setResolvingNote(true);
        }
        void (async () => {
          try {
            const out = await api.scanResolveExternal(activeSlug, raw);
            setResolvingNote(false);
            if (out.outcome === "resolved") {
              await routeResolvedRef.current(
                { entity_kind: out.entity_kind, entity_id: out.entity_id },
                out.detail_path,
              );
              return;
            }
            if (out.outcome === "ambiguous") {
              // Several entities carry this key. Hold the camera frozen and ask
              // rather than opening one of them: picking here is exactly the bug
              // this outcome exists to remove.
              setAmbiguous({
                key: out.key,
                candidates: out.candidates,
                truncated: out.truncated,
              });
              return;
            }
            if (out.outcome === "recognized_no_match") {
              // The format is a known rule (intent declared) but nothing here
              // matches — a calm, specific note, NOT an error, and we do NOT fall
              // through to web search. Re-arm the camera.
              showFilingNote(
                `Recognized this as “${out.rule_name}” (${out.key}), but nothing here matches it yet.`,
              );
              setPhase("scanning");
              return;
            }
            // "no_rule" → not a resolver scan: the normal routine for this mode.
            if (sortModeRef.current) {
              setPhase("scanning");
              handleSortScan(raw);
              return;
            }
            pendingPurposeRef.current = detectedPurpose;
            setPendingBarcode(raw);
            setPhase("result");
          } catch {
            // A resolver hiccup must never swallow the scan — fall through.
            setResolvingNote(false);
            if (sortModeRef.current) {
              setPhase("scanning");
              handleSortScan(raw);
              return;
            }
            pendingPurposeRef.current = detectedPurpose;
            setPendingBarcode(raw);
            setPhase("result");
          }
        })();
        return;
      }

      // SORT MODE: a product barcode routes to a directive inline — the camera
      // never pauses and the result modal never opens.
      if (sortModeRef.current) {
        handleSortScan(raw);
        return;
      }
      pendingPurposeRef.current = detectedPurpose;
      setPendingBarcode(raw);
      setPhase("result");
    },
    [setPhase, activeSlug, handleSortScan, noteError, routeQr],
  );
  useEffect(() => {
    onDetectRef.current = onDetect;
  }, [onDetect]);

  // Start / stop the camera. Acquire ONE lens-locked stream and keep it alive
  // for the whole session; the phase guard pauses/resumes decoding so re-arm
  // after a scan is instant and the lens never switches.
  const running = phase !== "idle";
  // Bumped when the tab returns from the background to a DEAD stream — phones
  // revoke the camera on lock/app-switch, and without this the preview came
  // back as a frozen black frame until the user left and re-entered the page.
  const [streamEpoch, setStreamEpoch] = useState(0);
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState !== "visible" || phaseRef.current === "idle") return;
      // Returning to the tab: no frames arrived while hidden, so the liveness
      // clock is stale by construction — grace-reset it and let the watchdog
      // judge the stream on what it delivers from HERE.
      frameClockRef.current = noteResume(frameClockRef.current, Date.now());
      const track = streamRef.current?.getVideoTracks()[0] ?? null;
      if (!track || track.readyState === "ended") {
        setStreamEpoch((e) => e + 1);
        return;
      }
      // iOS sometimes keeps the track but returns it muted; nudge playback,
      // give it a beat to self-resume, then re-acquire if it stays dark.
      void videoRef.current?.play().catch(() => {});
      later.after("resume-check", 800, () => {
        const t = streamRef.current?.getVideoTracks()[0] ?? null;
        if (
          document.visibilityState === "visible" &&
          t &&
          (t.muted || t.readyState === "ended")
        ) {
          setStreamEpoch((e) => e + 1);
        }
      });
    }
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
  // Leaving the page with the lamp lit: put it out. Unlike the other lifecycle
  // offs this one does not spare a MANUAL torch - those exist because the user
  // is looking at the app, and a phone that just went dark and into a pocket is
  // the opposite of that. Returning re-arms the auto machine from cold (with
  // the release cooldown), so nothing relights behind the unlock either.
  useEffect(() => {
    function onHidden() {
      if (document.visibilityState !== "hidden") return;
      torchAutoRef.current = torchAutoRelease(torchAutoRef.current, Date.now());
      if (!torchOwnerRef.current) return;
      const track = streamRef.current?.getVideoTracks()[0] ?? null;
      void setTorch(track, false);
      recordTorchEvent(torchOwnerRef.current === "auto" ? "auto-off" : "manual-off");
      torchOwnerRef.current = null;
      setTorchOn(false);
    }
    document.addEventListener("visibilitychange", onHidden);
    return () => document.removeEventListener("visibilitychange", onHidden);
  }, []);
  useEffect(() => {
    if (!running) return;
    if (cameraDeadRef.current) return; // a result on a dead camera is not a retry
    let cancelled = false;
    let raf: number | null = null;
    let zxingControls: { stop: () => void } | null = null;
    const useNative = !!(window as unknown as { BarcodeDetector?: BarcodeDetectorCtor })
      .BarcodeDetector;

    function afterStream(stream: MediaStream) {
      streamRef.current = stream;
      const track = stream.getVideoTracks()[0] ?? null;
      hasTorchRef.current = cameraHasTorch(track);
      setHasTorch(hasTorchRef.current);
      // The person left the flashlight on last time: that is asking.
      if (hasTorchRef.current && readLightPrefs().torch) {
        void applyLight(track, "remembered", true).then((ok) => {
          if (!ok) return;
          torchOwnerRef.current = "manual";
          setTorchOn(true);
        });
      }
      zoomRangeRef.current = zoomRange(track);
      autoZoomOffRef.current = numericOverride("zoom", 0, 10) > 0;
      zoomRef.current = zoomInitial();
      setZoomUi({ range: zoomRangeRef.current, level: 1 });
    }

    async function start() {
      try {
        const { stream, deviceId } = await acquireScannerStream(deviceIdRef.current);
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        deviceIdRef.current = deviceId;
        afterStream(stream);

        if (useNative) {
          if (videoRef.current) {
            videoRef.current.srcObject = stream;
            armFrameClock(videoRef.current);
            await videoRef.current.play();
            // Re-acquired mid-modal (visibility recovery): keep the preview
            // frozen — the freeze effect only reacts to phase CHANGES.
            if (phaseRef.current === "result" || phaseRef.current === "resolving") {
              videoRef.current.pause();
            }
          }
          const Detector = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor })
            .BarcodeDetector!;
          detectorRef.current = new Detector({ formats: NATIVE_FORMATS });
          loop();
        } else {
          // OUR OWN decode loop, not reader.decodeFromStream.
          //
          // ZXing's built-in loop retries rotated when TRY_HARDER is set, and
          // that retry is broken: HTMLCanvasElementLuminanceSource.rotate()
          // swaps the pixels but never updates its width/height, so the
          // rotated buffer is read with the original stride and can never
          // decode on a non-square frame. Perpendicular barcodes therefore
          // NEVER scanned, whatever the light or attempt rate (the operator,
          // 2026-08-05). Owning the loop lets us rotate into our own correctly
          // sized canvas — and costs nothing else, since the loop is a few
          // lines and we already control cadence, pausing and instrumentation.
          const reader = createBarcodeReader();
          zxingMarkRef.current = null;
          const collect = makeDetectionCollector(400);
          const frame = document.createElement("canvas");
          const rotated = document.createElement("canvas");
          const video = videoRef.current!;
          video.srcObject = stream; // decodeFromStream used to do this for us
          armFrameClock(video);
          await video.play().catch(() => {});
          if (phaseRef.current === "result" || phaseRef.current === "resolving") video.pause();

          const attempt = (): { text: string | null; rotatedHit: boolean; didRotate: boolean; regionWidth: number | null } => {
            if (video.readyState < 2 || !video.videoWidth) {
              return { text: null, rotatedHit: false, didRotate: false, regionWidth: null };
            }
            frame.width = video.videoWidth;
            frame.height = video.videoHeight;
            const fctx = frame.getContext("2d", { willReadFrequently: true });
            if (!fctx) return { text: null, rotatedHit: false, didRotate: false, regionWidth: null };
            fctx.drawImage(video, 0, 0);
            // Upright, then ONE aimed rotate by the MEASURED axis (see
            // decodeCanvasSmart) — never a blind guess.
            const r = decodeCanvasSmart(reader, frame, rotated);
            if (diagRef.current) recordOrientation(r.angle);
            return {
              text: r.text,
              rotatedHit: !!r.text && r.via === "aimed",
              didRotate: r.via === "aimed",
              regionWidth: r.regionWidth,
            };
          };

          let timer: number | null = null;
          const tick = () => {
            if (cancelled) return;
            checkStreamAlive(video);
            // Same gating the native loop uses: never decode behind a sheet,
            // while armed, or once a result is up - plus HIDDEN, which the
            // native loop gets for free and this one does not. requestAnimation
            // Frame stops on a backgrounded page; setTimeout keeps firing, so
            // without this the whole tick ran against a locked phone's black
            // frames. That is not a wasted-cycles nit: the luma sampler reads
            // black as the darkest room it has ever seen and lights the torch
            // in the user's pocket.
            const idle =
              document.visibilityState !== "visible" ||
              phaseRef.current !== "scanning" || armedRef.current || sheetOpenRef.current || reviewItemRef.current;
            if (!idle) {
              // Last attempt's verdict — this tick runs before the next one.
              autoTorchTick(video, lastStructureRef.current);
              const t0 = performance.now();
              const { text, rotatedHit, didRotate, regionWidth } = attempt();
              // A decoded frame trivially contained a code; otherwise the
              // estimator's located-region verdict stands in.
              lastStructureRef.current = !!text || regionWidth !== null;
              autoZoomTick(regionWidth, !!text);
              if (diagRef.current) recordDecode(performance.now() - t0, !!text, didRotate);
              // A link to Cobblr itself never enters the window, so it cannot
              // outvote the item's barcode (lib/scanPayload.ts scannerIgnores).
              if (text && !scannerIgnores(text, scanOriginsRef.current)) {
                const picked = collect(text, Date.now());
                if (picked) onDetectRef.current(picked);
              }
              if (rotatedHit) {
                // Worth knowing in the field: a read that only came back after
                // the quarter turn is the case that used to be impossible.
                console.debug("[scan] decoded a rotated barcode");
              }
            }
            timer = window.setTimeout(tick, SCAN_ATTEMPT_DELAY_MS);
          };
          tick();
          zxingControls = {
            stop: () => {
              if (timer !== null) window.clearTimeout(timer);
              timer = null;
            },
          };
        }
      } catch (err) {
        // The browser's own camera error, said by the one device reader (#9795).
        setError(deviceRefusal(err, "camera") ?? "");
        setNoCamera(err instanceof NoCameraHere);
        cameraDeadRef.current = true;
        setCameraDead(true);
        setPhase("idle");
      }
    }

    function loop() {
      if (cancelled) return;
      const video = videoRef.current;
      const detector = detectorRef.current;
      if (video) checkStreamAlive(video);
      if (!video || !detector || video.readyState < 2 || phaseRef.current !== "scanning" || armedRef.current || sheetOpenRef.current || reviewItemRef.current) {
        raf = requestAnimationFrame(loop);
        return;
      }
      // The native detector answers "did you decode", never "is there a code
      // here I can't read" — it exposes geometry only for symbols it already
      // read. So there is no honest structure verdict on this path, and
      // reporting the decode as one would conflate "nothing to scan" with
      // "haven't managed it yet". Undefined means auto never lights the torch
      // on this path: it only may for a code in view that will not read
      // (torchAuto.ts), and this path cannot see one. The button still can.
      autoTorchTick(video, undefined);
      const t0 = performance.now();
      detector
        .detect(video)
        .then((results) => {
          if (diagRef.current) recordDecode(performance.now() - t0, results.length > 0);
          if (cancelled || results.length === 0) return;
          // A frame can hold several symbols (a book's main code + its price
          // supplement). Taking results[0] made detection ORDER pick the
          // candidate, and an order that flips frame-to-frame starves the
          // two-in-a-row agreement gate — books never scanned. Pick ONE
          // deterministically (retail codes first, then longest) instead.
          const picked = pickDetection(results.map((r) => r.rawValue).filter((v) => !scannerIgnores(v, scanOriginsRef.current)));
          if (picked) onDetectRef.current(picked);
        })
        .catch(() => {
          // detect() can throw transiently; just keep looping.
        })
        .finally(() => {
          if (!cancelled) raf = requestAnimationFrame(loop);
        });
    }

    void start();

    return () => {
      cancelled = true;
      if (raf !== null) cancelAnimationFrame(raf);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      zxingControls?.stop();
      setTorchOn(false);
      setHasTorch(false);
      hasTorchRef.current = false;
      torchOwnerRef.current = null;
      torchAutoRef.current = torchAutoInitial();
    };
    // Acquire once per session (running 0→1), plus once per streamEpoch bump
    // (visibility recovery of a dead stream). Phase flips within a session
    // are handled by phaseRef, not by re-running this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // onDetect is called via onDetectRef so a toast-driven identity change
    // never re-runs this effect (which would restart the camera stream).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, streamEpoch]);

  /** Count rendered frames into the liveness clock. Registered ONCE per video
   *  element (rVFC survives srcObject swaps; re-registering would stack
   *  callbacks). Browsers without rVFC fall back to the currentTime check in
   *  checkStreamAlive. */
  const armFrameClock = useCallback((video: HTMLVideoElement) => {
    frameClockRef.current = frameClockInitial(Date.now());
    if (rvfcArmedRef.current) return;
    const v = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };
    if (!v.requestVideoFrameCallback) return;
    rvfcArmedRef.current = true;
    const onFrame = () => {
      frameClockRef.current = noteFrame(frameClockRef.current, Date.now());
      v.requestVideoFrameCallback!(onFrame);
    };
    v.requestVideoFrameCallback(onFrame);
  }, []);

  const lastVideoTimeRef = useRef(-1);
  /** Feed the auto-zoom planner one frame's outcome and apply what it asks
   *  for. Off entirely when the URL carries a manual ?zoom, or when the camera
   *  reports no zoom capability. */
  const autoZoomTick = useCallback((regionWidth: number | null, decoded: boolean) => {
    const range = zoomRangeRef.current;
    if (autoZoomOffRef.current || !range) return;
    const now = Date.now();
    const { state, target } = zoomPlan(zoomRef.current, { regionWidth, decoded }, now);
    zoomRef.current = state;
    if (target === null) return;
    const clamped = Math.min(range.max, Math.max(range.min, target));
    const track = streamRef.current?.getVideoTracks()[0] ?? null;
    void track
      ?.applyConstraints({ advanced: [{ zoom: clamped }] } as unknown as MediaTrackConstraints)
      .then(() => {
        recordZoom(clamped);
        setZoomUi((z) => ({ ...z, level: clamped }));
      })
      .catch(() => {
        // Refused → stop trying, and SAY so in ?diag=1 rather than silently
        // pretending the lens moved (the swallow class that has bitten this
        // file three times).
        autoZoomOffRef.current = true;
        recordZoom(null);
      });
  }, []);

  /** The zoom chip: the person picks a zoom, the lens goes there, and nothing
   *  automatic moves it again this session (#3933: auto-zoom fought a person
   *  bringing the phone closer, with no way back out). */
  const pickZoom = useCallback((level: number) => {
    const range = zoomRangeRef.current;
    if (!range) return;
    const clamped = Math.min(range.max, Math.max(range.min, level));
    zoomRef.current = zoomManual(zoomRef.current, clamped);
    const track = streamRef.current?.getVideoTracks()[0] ?? null;
    void track
      ?.applyConstraints({ advanced: [{ zoom: clamped }] } as unknown as MediaTrackConstraints)
      .then(() => {
        recordZoom(clamped);
        setZoomUi((z) => ({ ...z, level: clamped }));
      })
      .catch(() => recordZoom(null));
  }, []);

  /** The watchdog. Called from both decode loops every tick; only judges while
   *  the video is SUPPOSED to be rendering (visible, playing, ready). A stall
   *  re-acquires the stream via streamEpoch — same path the visibility handler
   *  uses, but driven by frames, which cannot lie. */
  const checkStreamAlive = useCallback((video: HTMLVideoElement) => {
    if (document.visibilityState !== "visible") return;
    // Skip only DELIBERATE freezes (result/review sheet pauses the video on
    // purpose). Gating on video.paused instead would blind the watchdog: a
    // dying stream can flip the element to paused/ended all by itself.
    if (phaseRef.current !== "scanning" || sheetOpenRef.current || reviewItemRef.current) return;
    const v = video as HTMLVideoElement & { requestVideoFrameCallback?: unknown };
    if (!v.requestVideoFrameCallback && video.currentTime !== lastVideoTimeRef.current) {
      // No rVFC on this browser: advancing currentTime is the frame signal.
      lastVideoTimeRef.current = video.currentTime;
      frameClockRef.current = noteFrame(frameClockRef.current, Date.now());
    }
    const { fire, clock } = shouldReacquire(frameClockRef.current, Date.now());
    frameClockRef.current = clock;
    if (fire) {
      console.warn("[scan] camera stream frozen (no frames) — re-acquiring");
      recordStreamRecovery();
      setStreamEpoch((e) => e + 1);
    }
  }, []);

  /** One throttled luma sample + whatever the machine says to do. Called from
   *  inside both decode loops, only while actively scanning.
   *
   *  `structure` is REQUIRED rather than read off a shared ref on purpose: it
   *  drives both when the torch fires and when a pointless burn ends, and a
   *  decode loop that never reports it silently disables both halves. Passing
   *  it makes each loop state what it can actually see — including `undefined`
   *  for "this decoder has no region signal", which is a real answer. */
  const autoTorchTick = useCallback((video: HTMLVideoElement, structure: boolean | undefined) => {
    // Same first line as checkStreamAlive, and for the same reason: a hidden
    // page delivers no frames, so anything measured off the video here is a
    // black frame rather than a dark room.
    if (document.visibilityState !== "visible") return;
    if (!autoTorchRef.current || autoSuppressedRef.current || !hasTorchRef.current) return;
    if (torchOwnerRef.current === "manual") return;
    const now = Date.now();
    if (now - lastLumaAtRef.current < 500) return;
    lastLumaAtRef.current = now;
    lumaCanvasRef.current ??= document.createElement("canvas");
    const sample = sampleVideoLuma(video, lumaCanvasRef.current, prevLumaFrameRef.current);
    if (sample === null) return;
    prevLumaFrameRef.current = sample.raw;
    recordTorchSample(sample.mean, sample.falloff);
    const { state, turn } = torchAutoSample(torchAutoRef.current, { ...sample, structure }, now);
    torchAutoRef.current = state;
    if (!turn) return;
    const track = streamRef.current?.getVideoTracks()[0] ?? null;
    void applyLight(track, "auto", turn === "on").then((ok) => {
      if (!ok) {
        // Never swallow the failure silently — and stop retrying every tick.
        recordTorchEvent("apply-failed");
        autoSuppressedRef.current = true;
        torchAutoRef.current = torchAutoInitial();
        return;
      }
      recordTorchEvent(turn === "on" ? "auto-on" : "auto-off");
      torchOwnerRef.current = turn === "on" ? "auto" : null;
      setTorchOn(turn === "on");
    });
  }, []);

  /** The top-left mode switch: auto-flash on/off. Turning it off also puts
   *  out an auto-lit torch; turning it on forgives a manual override. */
  const toggleAutoTorch = useCallback(() => {
    setAutoTorch((prev) => {
      const next = !prev;
      autoTorchRef.current = next;
      writeLightPrefs({ autoLight: next });
      autoSuppressedRef.current = false;
      torchAutoRef.current = torchAutoInitial();
      if (!next && torchOwnerRef.current === "auto") {
        const track = streamRef.current?.getVideoTracks()[0] ?? null;
        void setTorch(track, false);
        torchOwnerRef.current = null;
        setTorchOn(false);
      }
      return next;
    });
  }, []);

  /** The manual button by the shutter: a plain torch toggle. Turning OFF a
   *  torch that auto lit means "not now" — auto stays quiet for the session. */
  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0] ?? null;
    const next = !torchOn;
    const ok = await applyLight(track, "manual", next);
    if (!ok) return;
    // Remembered on this device: left on, it comes back on at the next open.
    writeLightPrefs({ torch: next });
    recordTorchEvent(next ? "manual-on" : "manual-off");
    if (next) {
      torchOwnerRef.current = "manual";
    } else {
      if (torchOwnerRef.current === "auto") autoSuppressedRef.current = true;
      torchOwnerRef.current = null;
      torchAutoRef.current = torchAutoRelease(torchAutoRef.current, Date.now());
    }
    setTorchOn(next);
  }, [torchOn]);

  // FREEZE the viewfinder while the result modal is up or a QR label is being
  // resolved — pausing the <video> element holds the frame you scanned (the
  // stream + lens lock stay live underneath, so re-arm is still instant). A
  // live feed wiggling behind the modal read as "it's still scanning"; the
  // freeze says "got it".
  // "The camera should still be active, but the background frame should be
  // frozen" (the operator) — for EVERY blocking sheet, not just the result phase. The
  // review sheet and the expanded photo sheet used to leave the video running
  // behind themselves, which is the flicker the operator saw while resizing the drawer.
  const sheetBlocking = sheetOpen || !!reviewItem || phase === "result" || phase === "resolving";

  // The reticle and its caption live in the space the chrome leaves: below
  // the top strip, above whatever the bottom stack holds right now (the
  // capture drawer, the Sort card, the typed-code field, the action bar).
  // They were centred on the whole screen, so a drawer with its quantity and
  // photo buttons drew over the instructions (#4035). Measured, so a taller
  // drawer or a bigger text size moves them too; with too little room the
  // caption goes first, then the reticle.
  const topChromeRef = useRef<HTMLDivElement>(null);
  const bottomChromeRef = useRef<HTMLDivElement>(null);
  const [chrome, setChrome] = useState<{ top: number; bottom: number }>({ top: 72, bottom: 200 });
  useLayoutEffect(() => {
    const top = topChromeRef.current;
    const bottom = bottomChromeRef.current;
    if (!top || !bottom || typeof ResizeObserver === "undefined") return;
    const measure = () => setChrome({ top: top.offsetHeight, bottom: bottom.offsetHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(top);
    ro.observe(bottom);
    return () => ro.disconnect();
  }, []);
  // The bottom controls (the barcode field and Scan, Assign, the shutter,
  // Done) join the page's bottom dock, so every toast, from this page or
  // from a card inside it, sits above them rather than on them (#6003: "Took
  // 1 from ..." covered the strip under the field). The camera's own words go
  // through showFilingNote (lint:camera-no-toast); this holds for the rest.
  // Walk: e2e/walks/a-toast-never-covers-the-scanners-controls.json.
  useEffect(() => {
    const el = bottomChromeRef.current;
    return el ? registerBottomChrome(el) : undefined;
  }, []);
  const [viewH, setViewH] = useState(() => (typeof window === "undefined" ? 800 : window.innerHeight));
  useEffect(() => {
    const onResize = () => setViewH(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const aimRoom = viewH - chrome.top - chrome.bottom;
  const showReticle = aimRoom >= 176;
  const showCaption = aimRoom >= 250;
  // A sheet means the scan landed (or review is up) — an AUTO torch has done
  // its job and goes out. A manual torch is the user's call and stays.
  useEffect(() => {
    if (!sheetBlocking || torchOwnerRef.current !== "auto") return;
    torchAutoRef.current = torchAutoRelease(torchAutoRef.current, Date.now());
    const track = streamRef.current?.getVideoTracks()[0] ?? null;
    void setTorch(track, false);
    recordTorchEvent("auto-off");
    torchOwnerRef.current = null;
    setTorchOn(false);
  }, [sheetBlocking]);
  // The + repurpose applies only when an actual SHEET holds the slot — a QR
  // label being resolved ("Reading label…") also freezes, but it is a sub-
  // second wait with no item, so the shutter stays a disabled camera there.
  const plusMode = sheetOpen || !!reviewItem || (phase === "result" && !!pendingBarcode);
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (sheetBlocking) {
      v.pause();
    } else if (phase === "scanning" && v.paused && v.srcObject) {
      // Reset the liveness clock's grace window: it went stale while DELIBERATELY
      // paused, and must not instantly restart a healthy stream on resume.
      frameClockRef.current = noteResume(frameClockRef.current, Date.now());
      void v.play().catch(() => {
        // Autoplay refusal here is transient; the stream effect owns recovery.
      });
    }
  }, [phase, sheetBlocking]);

  // Modal closed → re-arm the scanner (or back to idle if the camera stopped).
  const rearm = useCallback(() => {
    pendingPurposeRef.current = null;
    setPendingBarcode(null);
    setResultItem(null);
    setIngestBusy(false);
    setKnownCode(null);
    ingestKeyRef.current = null;
    resultItemRef.current = null;
    setPhase(streamRef.current ? "scanning" : "idle");
  }, [setPhase]);

  /** A save happened — count it and re-arm the drawer. WHICH item the drawer
   *  shows is set separately by the shutter path (see drawerItem): a barcode
   *  result belongs to ScanResultModal and must not be re-presented here. */
  const onSaved = useCallback(
    (_item: ScanInboxItem) => {
      setDrawerDismissed(false);
      setSavedCount((n) => {
        persistSession({ count: n + 1 });
        return n + 1;
      });
    },
    [persistSession],
  );

  // The SHUTTER — photograph a no-barcode item. Grab the current frame off
  // the (already live, lens-locked) stream, upload through core-files, and
  // stage a PHOTO inbox item; the vision-identify wire names it detached.
  // Fire-and-forget: scanning never pauses, so the rhythm is
  // shoot → toast → keep walking.
  const saveShot = useCallback(
    async (capture: Capture) => {
      const item = await saveCapture(capture, {
        uploadFile: (file, opts) => api.uploadFile(activeSlug, file, opts),
        ensureBatchId,
        scanBarcode: (body, opts) => api.scanBarcode(activeSlug, body, opts),
      });
      onSaved(item);
      setDrawerItem(item);
      void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
      // The drawer is the confirmation now — it shows the frame itself, which
      // answers "did that come out?" better than a green note ever did.
      setLastFrame((prev) => (prev ? { ...prev, itemId: item.id } : prev));
    },
    [activeSlug, ensureBatchId, onSaved, qc],
  );

  // THE one place a capture lands, whichever door it came through (#3629):
  // the live shutter and the image door alike. An armed "+Photo" attaches the
  // image to the armed item whatever it holds; unarmed, a decoded QR routes,
  // a decoded code is looked up, anything else is a new shot
  // (lib/captureRoute.ts). The image door used to save its own shot here and
  // made a second draft while the camera was armed.
  const landCapture = useCallback(
    async (blob: Blob, stamps: CaptureStamps, plan: DoorPlan | null) => {
      const armed = armRef.current;
      const route = captureRoute(!!armed, plan);
      if (route.kind === "route-qr") {
        routeQr(route.token, { freeze: phaseRef.current === "scanning" });
        return;
      }
      if (route.kind === "lookup") {
        // The image is the frame the code was read off: it rides the inbox
        // row as the person's photo, the way a live frame does.
        frameBlobRef.current = Promise.resolve(blob);
        pendingPurposeRef.current = stamps.purpose;
        setPendingBarcode(route.code);
        setPhase("result");
        showFilingNote(`Read ${route.code} off the image`);
        return;
      }
      setFrame(blob);
      // A new shot is a capture from now on: its id is what keys every try.
      const capture = armed ? null : newCapture(blob, stamps);
      try {
        if (armed) {
          // Every arm uploads the frame and attaches it to an EXISTING item;
          // the mode only decides where it lands.
          const file = new File([blob], `scan-${Date.now()}.jpg`, { type: "image/jpeg" });
          const rec = await api.uploadFile(activeSlug, file);
          const targetId = armed.id;
          const updated =
            armed.mode === "retake"
              ? // A RETAKE replaces the shot the name was derived from, so the
                // name has to be derived again — rerun-ai with the new image is
                // the existing "photograph it again" path, not a new endpoint.
                await api.rerunScanAi(activeSlug, targetId, { imageFileId: rec.id, wrong: true })
              : armed.mode === "catalog"
                ? // The display photo. Identification is untouched — this is an
                  // ADDITION (your shot of the thing) over the stock catalog art.
                  await api.setScanCatalogFile(activeSlug, targetId, rec.id)
                : await api.addScanPhoto(activeSlug, targetId, rec.id);
          onSaved(updated);
          // Decided NOW, not when the arm was made: the upload took seconds and
          // the person has usually scanned the next item by the time it lands.
          // The old "arm came from a sheet, reopen the sheet" raised the
          // PREVIOUS item's review sheet over the new scan - and a review sheet
          // silences the detector, so they were stuck on a card they had
          // already dealt with (reported 2026-08-30). See scanArmedLanding.
          const landing = afterArmedShot({
            origin: armed.origin,
            phase: phaseRef.current,
            reviewOpenId: reviewItemRef.current?.id ?? null,
            targetId,
          });
          if (landing.showDrawer) setDrawerItem(updated);
          // The decoder reads reviewItemRef between renders, and setReviewItem
          // reaches it one render late. In that gap the label still in front
          // of the lens was read again as a NEW scan, and a "Looking up…" for
          // the same code replaced the review sheet (fake-feed e2e, 2026-09-01).
          // So the ref is set NOW, and the code is remembered as handled so a
          // re-read a moment later is an echo. Both, deliberately.
          if (landing.reopenReview) {
            reviewItemRef.current = updated;
            setReviewItem(updated);
          }
          if (updated.barcode_text) handledCodeRef.current = { raw: updated.barcode_text, at: Date.now() };
          setLastFrame((prev) => (prev ? { ...prev, itemId: targetId } : prev));
          void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
          // The drawer reads its item from this key too. Without invalidating
          // it, an append/retake renders against a CACHED pre-change copy — the
          // new photo simply doesn't appear in the gallery.
          void qc.invalidateQueries({ queryKey: ["scan-item-live", activeSlug, targetId] });
          // The photo they said they would take has arrived, so the queue that
          // was asking for it has to stop. The server already dropped the mark;
          // this is the copy the prompt is reading.
          void qc.invalidateQueries({ queryKey: ["scan-photo-wanted", activeSlug] });
          // TOP-of-frame note, NOT a bottom toast: a toast here lands exactly
          // on the drawer/shutter and eats the next touch — the same
          // obstruction the filing note was moved to the top for. (Found by
          // the e2e: a swipe right after an armed snap hit the toast, not the
          // drawer.)
          showFilingNote(
            armed.mode === "retake"
              ? "Retaken - reading it again…"
              : armed.mode === "catalog"
                ? "That's the photo for it now."
                : `Added to ${armed.name}.`,
          );
          setArm(null);
          setFailedShot(null);
        } else if (capture) {
          await saveShot(capture);
          setFailedShot(null);
        }
      } catch (e) {
        // Only a NEW capture can be retried from the drawer; an arm's target
        // may be gone by then, so those surface as a frame note and keep the arm.
        // Kept on the device too, so a reload or a second failed shot does not
        // lose it (lib/keptShots.ts).
        if (capture) {
          setFailedShot({ capture, lost: lostConnection(e) });
          // A phone that would not keep it says so, never "still here".
          void keepShot(activeSlug, capture, lostConnection(e)).then((stored) => {
            if (!stored) setFailedShot((f) => (f?.capture.id === capture.id ? { ...f, stored: false } : f));
          });
        }
        noteError(e);
      }
    },
    [activeSlug, onSaved, qc, routeQr, saveShot, setFrame, showFilingNote, noteError],
  );

  /** A captured still, read for a code the way the image door reads a file.
   *  A still that does not decode (or a decoder that throws) is a photo, as
   *  it was before. */
  const planFromStill = useCallback(async (blob: Blob): Promise<DoorPlan | null> => {
    try {
      const { canvas } = await frameFromImage(blob);
      const r = decodeCanvasSmart(createBarcodeReader(), canvas, document.createElement("canvas"));
      return r.text ? doorPlan(typedVerdict(r.text, scanOriginsRef.current)) : null;
    } catch {
      return null;
    }
  }, []);

  const takePhoto = useCallback(async () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || shutterBusy) return;
    if (typeof navigator.vibrate === "function") navigator.vibrate(30);
    scanBeep("shutter");
    setFlash(true);
    later.after("shutter-flash", 160, () => setFlash(false));
    setShutterBusy(true);
    // Stamps freeze at capture time — a retry minutes later must file the shot
    // where you STOOD when you took it, not where you've wandered since. Read
    // through the refs: the areaName memo can lag areaId (two areas sharing a
    // name never rebind it), and the ref is always the live binding.
    const areaIdNow = areaIdRef.current;
    const loc = (locsRef.current ?? []).find((l) => l.id === areaIdNow);
    const stamps: CaptureStamps = {
      purpose: countMode ? "count" : sortMode ? "sort" : moveMode ? "move" : "arrival",
      areaName: loc ? (loc.short_name ?? loc.name) : null,
      areaId: areaIdNow,
      container: containerBinRef.current,
    };
    try {
      const blob = await captureFrame(video);
      if (!blob) throw new Error("could not capture a frame");
      // The still is read for a code first, with the decoder the live loop and
      // the image door run: a label with a printed barcode is a lookup, the
      // heuristic answer, before any vision guess from the label's words (the
      // owner, 2026-09-24: a label photo with a clear barcode came back as
      // "Women's Flats, Brown"). The live loop only sees frames it happened
      // to catch; the still is the one the person chose. Armed, the shot
      // joins the item whatever it holds (captureRoute).
      await landCapture(blob, stamps, await planFromStill(blob));
    } catch (e) {
      noteError(e);
    } finally {
      setShutterBusy(false);
    }
  }, [landCapture, shutterBusy, noteError, planFromStill, countMode, moveMode, sortMode]);

  // THE IMAGE DOOR (a test door, #2891): an image file stands in for a live
  // frame, for a reviewer with no camera. The same decoder the live loop
  // runs, the same typed verdict the manual field applies, the same shot path
  // the shutter takes; the door only makes the frame (lib/imageDoor.ts). It
  // renders only where /healthz says test_doors (never production/canary).
  const { testDoors } = useDeployEnv();
  const doorInputRef = useRef<HTMLInputElement>(null);
  // The image door takes a pasted picture too (usePasteImage).
  usePasteImage(() => doorInputRef.current?.parentElement ?? null, { onFiles: ([f]) => f && void scanImageFile(f) });
  const scanImageFile = useCallback(
    async (file: File) => {
      if (shutterBusy) return;
      setShutterBusy(true);
      try {
        const { canvas, blob } = await frameFromImage(file);
        const r = decodeCanvasSmart(createBarcodeReader(), canvas, document.createElement("canvas"));
        const plan = doorPlan(r.text ? typedVerdict(r.text, scanOriginsRef.current) : null);
        const areaIdNow = areaIdRef.current;
        const loc = (locsRef.current ?? []).find((l) => l.id === areaIdNow);
        const wasArmed = !!armRef.current;
        await landCapture(blob, { purpose: countMode ? "count" : sortMode ? "sort" : moveMode ? "move" : "arrival", areaName: loc ? (loc.short_name ?? loc.name) : null, areaId: areaIdNow, container: containerBinRef.current }, plan);
        if (!wasArmed && plan.kind === "photo") showFilingNote("Taken from the image; identifying it…");
      } catch (e) {
        noteError(e);
      } finally {
        setShutterBusy(false);
      }
    },
    [landCapture, noteError, showFilingNote, shutterBusy, countMode, moveMode, sortMode],
  );

  // The + shutter: while a sheet blocks the viewfinder the shutter can't
  // photograph anything, so it becomes "add a photo to THIS item" — it puts
  // the sheet away (the mini drawer's armed strip takes over as the "still on
  // this scan" indicator), unfreezes the camera, and arms the next shot to
  // attach (the operator's design, 2026-08-03).
  const addPhotoFromSheet = useCallback(() => {
    const it = reviewItemRef.current ?? resultItemRef.current ?? drawerItem;
    if (!it) {
      // Lookup still running — queue the arm and close the sheet NOW.
      //
      // "resolving" belongs here as much as "result" does, and leaving it out
      // is what made this button dead exactly when someone reaches for it: the
      // sheet is up, the name has not landed yet, so you photograph the thing
      // to help — and the tap did nothing at all, silently (reported
      // 2026-08-14). Every other phase has genuinely nothing to attach to, so
      // it says that rather than also saying nothing.
      if (phaseRef.current === "result" || phaseRef.current === "resolving") {
        earlyIntentRef.current = "photo";
        showFilingNote("One sec - the shutter arms when the scan lands…");
        rearm();
      } else {
        showFilingNote("Scan or photograph something first, then + adds another shot to it.");
      }
      return;
    }
    // Where the shot lands is the item's business, not a button choice: a
    // barcode item's next shot becomes its DISPLAY photo (the "nice photo" —
    // the catalog render isn't yours), a photo item's next shot joins the
    // record. This is what made the Nice photo button unnecessary.
    armFor(it, it.source_kind === "photo" ? "append" : "catalog");
    setDrawerItem(it);
    setDrawerDismissed(false);
    if (reviewItemRef.current) setReviewItem(null);
    else if (phaseRef.current === "result") rearm();
    else setCollapseNonce((n) => n + 1); // the expanded photo sheet
  }, [armFor, drawerItem, rearm, showFilingNote]);
  // The barcode INGEST — page-owned so the sheet is presentation only. The
  // sheet used to run this itself, which forced its buttons to wait for the
  // row and meant closing it early could orphan the bookkeeping.
  useEffect(() => {
    if (phase !== "result" || !pendingBarcode || ingestKeyRef.current) return;
    const key = `${pendingBarcode}:${Date.now()}`;
    ingestKeyRef.current = key;
    setIngestBusy(true);
    const barcode = pendingBarcode;
    const purpose = pendingPurposeRef.current ?? purposeRef.current;
    // Your own records first, on their own (scanIngest.ts): a code you already
    // have is named before the photo is uploaded (the owner's tea sat on
    // "Looking up…" for the seconds the camera frame took to send).
    // A code still in the inbox is that row (#6554): it shows at once, and
    // the scan below lands on it (+1 for an arrival, the dedupe in POST /scan).
    void ingestBarcode({
      code: barcode,
      known: (c) => api.scanKnown(activeSlug, c, purpose),
      onKnown: (known) => {
        if (ingestKeyRef.current === key) setKnownCode({ code: barcode, known });
      },
      onInboxRow: (row) => {
        if (ingestKeyRef.current === key) {
          resultItemRef.current = row;
          setResultItem(row);
        }
      },
      send: async () => {
      try {
        const frame = await (frameBlobRef.current ?? Promise.resolve(null)).catch(() => null);
        const [batchId, frameFileId] = await Promise.all([
          ensureBatchId(),
          frame
            ? api
                .uploadFile(activeSlug, new File([frame], `scan-${barcode}.jpg`, { type: "image/jpeg" }))
                .then((f) => f.id)
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        const it = await api.scanBarcode(activeSlug, {
          purpose,
          barcode,
          scan_area: areaIdRef.current
            ? ((locsRef.current ?? []).find((l) => l.id === areaIdRef.current)?.short_name ??
               (locsRef.current ?? []).find((l) => l.id === areaIdRef.current)?.name)
            : undefined,
          target_location_id: areaIdRef.current ?? undefined,
          target_container_kind: containerBinRef.current?.kind,
          target_container_id: containerBinRef.current?.id,
          scan_batch_id: batchId ?? undefined,
          image_file_id: frameFileId ?? undefined,
        });
        onSaved(it);
        void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
        // The same row, one more: said with its way back (#6554). A count
        // scan settles its own total and adds nothing.
        const again = scannedAgain(it, purpose);
        if (again) {
          const { now, back } = again;
          // The scanner's own note, under the top chrome (never a toast over
          // the shutter, lint:camera-no-toast), with its way back.
          showFilingNote(`Already in your inbox: ${now} now`, "ok", {
            label: "Undo",
            onClick: () => {
              void api
                .updateScanItem(activeSlug, it.id, { quantity: back })
                .then((restored) => {
                  void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
                  if (resultItemRef.current?.id === it.id) {
                    resultItemRef.current = restored;
                    setResultItem(restored);
                  }
                  showFilingNote(`Back to ${back}`);
                })
                .catch(noteError);
            },
          });
        }
        if (ingestKeyRef.current === key) {
          // Only while the sheet is still on THIS scan: a late-landing ingest
          // must not blank a drawer the user has since filled with a photo.
          setDrawerItem(null); // the sheet owns the slot while it's up
          resultItemRef.current = it;
          setResultItem(it);
        }
        // A queued early intent runs the moment the row exists — the user
        // already moved on; the system catches up.
        const intent = earlyIntentRef.current;
        if (intent) {
          earlyIntentRef.current = null;
          if (intent === "discard") {
            try {
              await api.discardScanItem(activeSlug, it.id);
              showFilingNote("Discarded.");
            } catch (e) {
              noteError(e); // still in the inbox: say so, never "Discarded."
            }
            void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
          } else {
            armFor(it, intent === "photo" ? (it.source_kind === "photo" ? "append" : "catalog") : "retake");
            setDrawerItem(it);
            setDrawerDismissed(false);
          }
        }
      } catch (e) {
        earlyIntentRef.current = null;
        noteError(e);
        if (phaseRef.current === "result") rearm();
      } finally {
        if (ingestKeyRef.current === key) setIngestBusy(false);
      }
      },
    });
  }, [phase, pendingBarcode, activeSlug, armFor, ensureBatchId, onSaved, qc, rearm, showFilingNote, noteError]);

  // An action taken while the lookup is still running: the sheet closes NOW,
  // the intent executes when the row lands.
  const handleEarly = useCallback(
    (intent: "discard" | "retake" | "photo") => {
      earlyIntentRef.current = intent;
      showFilingNote(
        intent === "discard"
          ? "Discarding as soon as the scan lands…"
          : "One sec - the shutter arms when the scan lands…",
      );
      rearm();
    },
    [rearm, showFilingNote],
  );

  // The oldest shot still kept on this device, offered for its retry: on
  // opening the camera (a reload lost the page, not the shot), and after one
  // lands or is let go (a second failed shot waited behind the first).
  const offerNextKept = useCallback(async () => {
    const [next] = await keptShots(activeSlug);
    if (!next) return setFailedShot(null);
    // A shot that failed offline, restored while the phone is already back
    // online, hears no online event: it gets one try of its own once it is on
    // offer. One per restore: a shot that fails again waits for the next
    // reconnect, never looping while the api is out of reach.
    sendRestored.current = next.lost && typeof navigator !== "undefined" && navigator.onLine !== false ? next.capture.id : null;
    setFailedShot(next);
    setFrame(next.capture.file);
  }, [activeSlug, setFrame]);
  useEffect(() => {
    void offerNextKept();
  }, [offerNextKept]);

  // The shot on offer as of now, and whether a try of it is running: read at
  // the moment a try starts, so the online event and a Retry press never run
  // two tries of one capture, and a shot discarded meanwhile is never sent.
  const failedShotNow = useRef(failedShot);
  failedShotNow.current = failedShot;
  const trying = useRef(false);
  const retryShot = useCallback(async () => {
    const shot = failedShotNow.current;
    if (!shot || trying.current) return;
    trying.current = true;
    setRetryBusy(true);
    try {
      await saveShot(shot.capture);
      await forgetShot(activeSlug, shot.capture.id);
      await offerNextKept();
    } catch (e) {
      // What the try settled is kept with it, so the next try sends the same.
      const stored = await keepShot(activeSlug, shot.capture, lostConnection(e));
      if (failedShotNow.current?.capture.id === shot.capture.id) setFailedShot({ capture: shot.capture, lost: lostConnection(e), stored });
      noteError(e);
    } finally {
      trying.current = false;
      setRetryBusy(false);
    }
  }, [activeSlug, saveShot, noteError, offerNextKept]);
  // A shot kept while the signal was gone sends itself when the signal is back,
  // as the offline banner promises ("Changes wait until you're back"): the
  // person who took it offline should not have to come back and press Retry
  // (#4115). It is the same capture, so it is still filed once. A shot kept
  // from before a reload remembers why it failed (keptShots.ts), so one taken
  // offline still sends itself; Retry stays for a refusal and to send sooner.
  // Only a shot that failed for want of a connection: a refusal is the person's
  // to retry or discard, never sent again on every reconnect.
  const retryWhenBack = useRef(retryShot);
  retryWhenBack.current = retryShot;
  useEffect(() => {
    if (!failedShot || sendRestored.current !== failedShot.capture.id) return;
    sendRestored.current = null;
    void retryWhenBack.current();
  }, [failedShot]);
  useEffect(() => {
    let down = typeof navigator !== "undefined" && navigator.onLine === false;
    const back = () => {
      if (failedShotNow.current?.lost) void retryWhenBack.current();
    };
    const offConn = subscribeConnectivity((isDown) => {
      if (down && !isDown) back();
      down = isDown;
    });
    const online = () => back();
    window.addEventListener("online", online);
    return () => {
      offConn();
      window.removeEventListener("online", online);
    };
  }, []);
  const discardShot = useCallback(async () => {
    if (!failedShot || trying.current) return;
    await forgetShot(activeSlug, failedShot.capture.id);
    await offerNextKept();
  }, [activeSlug, failedShot, offerNextKept]);

  // What the DRAWER is showing. Deliberately NOT recent[0]: a barcode result is
  // owned by ScanResultModal, which calls the same onSaved, so the drawer used
  // to re-present an item you had just dealt with in the modal - a blocking
  // modal followed by a redundant drawer (the operator, on a real shelf, 2026-08-02).
  // The drawer owns the SHUTTER path only; the modal clears it so a stale photo
  // can't linger behind a barcode either. recent/savedCount still count both.
  const lastSaved = drawerItem;

  // The drawer unmounts whenever sort mode takes the bottom, a barcode result
  // takes the slot, or it was dismissed — its sheet can't report "closed" from
  // inside an unmounted component, so clear the flag here or the scrim sticks
  // and detection stays paused.
  const drawerVisible = !sortMode && phase !== "result" && !drawerDismissed && !reviewItem;
  useEffect(() => {
    if (!drawerVisible && !reviewItemRef.current && sheetOpenRef.current) handleSheetExpanded(false);
  }, [drawerVisible, handleSheetExpanded]);
  return createPortal(
    // The viewfinder keeps running behind every modal this page opens, so they
    // must stay CARDS on a phone rather than claiming the screen - declared
    // once here instead of per modal (see platform-web/live-surface.tsx).
    <LiveSurfaceProvider>
    {/* From under the bars that reserve the top (a new version, offline, an
        operator viewing as you), never over them: one laid over the mode strip
        took its presses (#6247). */}
    <div ref={shellRef} className="fixed inset-x-0 bottom-0 z-40 bg-black" style={{ top: "var(--top-chrome-height, 0px)" }}>
      <video
        ref={videoRef}
        playsInline
        muted
        className="absolute inset-0 w-full h-full object-cover"
      />

      {/* Shutter flash — a quick white blink confirming the capture. */}
      {flash && <div className="absolute inset-0 bg-white/80 pointer-events-none" />}

      {/* Scrim while a sheet is open (the drawer's full sheet, or a barcode
          result): the mock's rule — blocking comes from the scrim + the paused
          scanner, not from a different component. The positioned chrome
          (top bar, bottom stack) paints above it; the shutter stays visible. */}
      {(sheetOpen || !!reviewItem || (phase === "result" && !!pendingBarcode)) && (
        <div className="absolute inset-0 bg-black/45 pointer-events-none" />
      )}

      {/* "Photo saved" — top of frame, over the dark preview, tap-through.
          Doesn't touch the bottom controls (the author: the toast there blocked
          rapid capture). */}
      {/* Filing feedback — top of frame, over the dark preview, tap-through. The
          global toast rendered at the BOTTOM, directly over the shutter (see the
          savedNote comment). Same slot, same reason. */}
      {filingNote && (
        <div
          className="absolute inset-x-0 z-30 flex justify-center pointer-events-none px-4"
          style={{ top: UNDER_TOP_CHROME }}
        >
          <div
            className={`inline-flex items-center gap-2 rounded-2xl text-white text-xs font-medium px-3 py-1.5 shadow-lg backdrop-blur-sm max-w-[92%] ${
              filingNote.tone === "warn" ? "bg-amber-600/95" : "bg-emerald-600/90"
            }`}
          >
            {filingNote.tone === "warn" ? (
              <AlertTriangle size={13} className="shrink-0" />
            ) : (
              <MapPin size={13} className="shrink-0" />
            )}
            {/* A warning wraps; a confirmation is short enough to stay on one line. */}
            <span className={filingNote.tone === "warn" ? "" : "truncate"}>{filingNote.text}</span>
            {filingNote.action && (
              <button
                type="button"
                onClick={() => {
                  const act = filingNote.action!;
                  setFilingNote(null);
                  act.onClick();
                }}
                className="pointer-events-auto -my-1 inline-flex min-h-11 shrink-0 items-center rounded-full bg-white/20 px-3 font-semibold hover:bg-white/30 dark:bg-white/20 dark:hover:bg-white/30"
              >
                {filingNote.action.label}
              </button>
            )}
          </div>
        </div>
      )}

      {/* "You said you'd photograph this." The pile you marked at a desk,
          offered where you can actually act on it.

          ONE LINE, in the same slot and shape as the notes above, because it
          sits over the viewfinder and every pixel it takes is a pixel of the
          thing you are trying to photograph. A first draft drew a card with a
          heading, the name and two buttons; it ate a third of the frame for
          something you answer in one tap ("way too big" - reported 2026-08-15).

          The whole pill is the affirmative button, so the common answer costs
          one tap anywhere along it. ✕ is "not now": it moves to the next one
          and the mark STAYS - clearing the mark is a different verb and lives
          on the card. Only shown while genuinely scanning: mid-result or
          already pointed somewhere, it would be offering a second job during
          the first. */}
      {wantedNext && !arm && !sheetOpen && !reviewItem && phase === "scanning" && (
        <div
          className="absolute inset-x-0 z-30 flex justify-center px-4"
          style={{ top: UNDER_TOP_CHROME }}
        >
          <div className="inline-flex max-w-[92%] items-center gap-1.5 rounded-full bg-cobble-700/90 text-white shadow-lg backdrop-blur-sm">
            <button
              type="button"
              onClick={() => armFor(wantedNext, PHOTO_WANTED_ARM_MODE)}
              title="Point the camera at this - your next shot becomes its photo"
              className="inline-flex min-w-0 items-center gap-1.5 py-1.5 pl-3 pr-1 text-xs font-medium"
            >
              <Camera size={13} className="shrink-0" />
              <span className="truncate">{promptLabel(wantedNext, wantedQueue.length)}</span>
            </button>
            <button
              type="button"
              onClick={() => setPromptWavedOff((s) => new Set(s).add(wantedNext.id))}
              aria-label="Not now"
              title="Not now - stays marked, asks again next time"
              className="shrink-0 py-1.5 pl-1 pr-2.5 text-white/60 hover:text-white"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* Reading a label — the preview is frozen while the server tells us what
          this QR points at. Says so, exactly when it's true. */}
      {resolvingNote && (
        <div
          className="absolute inset-x-0 z-30 flex justify-center pointer-events-none px-4"
          style={{ top: UNDER_TOP_CHROME }}
        >
          <div className="inline-flex items-center gap-2 rounded-full bg-black/70 text-white text-xs font-medium px-3 py-1.5 shadow-lg backdrop-blur-sm">
            <Loader2 size={13} className="shrink-0 animate-spin text-cobble-300" /> Reading label…
          </div>
        </div>
      )}

      {/* ── top chrome: torch · where-you're-filing · modes · close ─────
          The filing chip is the only thing here that carries a NAME, so it's the
          only thing that gets to grow: it's flex-1 and everything else is
          shrink-0. It used to be squeezed to its padding by a row of fixed-width
          buttons plus a "scanning" chip that only ever restated the reticle.
      */}
      <div
        ref={topChromeRef}
        data-testid="camera-top-chrome"
        className="absolute top-0 inset-x-0 flex items-center gap-1.5 p-4"
        style={{ paddingTop: "max(1rem, var(--safe-top))", paddingLeft: "max(1rem, var(--inset-left))", paddingRight: "max(1rem, var(--inset-right))" }}
      >
        {running && hasTorch ? (
          <button
            type="button"
            onClick={toggleAutoTorch}
            aria-label="Auto light"
            aria-pressed={autoTorch}
            title={
              autoTorch
                ? "Auto light is ON - the light may come on when a code in view won't read in the dark. Tap to turn it off."
                : "Auto light is OFF - the light only comes on when you press the flashlight. Tap to let it help in the dark."
            }
            className={`relative rounded-full p-2.5 shrink-0 ${
              torchOn && autoTorch
                ? "bg-amber-400 text-slate-900"
                : autoTorch
                  ? "bg-black/50 text-white hover:bg-black/70"
                  : "bg-black/50 text-white/35 hover:bg-black/70"
            }`}
          >
            <Flashlight size={18} />
            <span
              className={`absolute -bottom-0.5 -right-0.5 rounded-full px-1 text-[8px] font-bold leading-[13px] ${
                autoTorch ? "bg-cobble-500 text-white" : "bg-white/25 text-white/60"
              }`}
            >
              A
            </span>
          </button>
        ) : null}
        {/* No slot is kept for a light the camera does not have: at 390px the
            empty 40px clipped Count to its icon (#4146). Where you are, then
            what a scan does: one Mode button where Move, Sort and Count were
            three pills, so the area takes the rest of the bar and nothing
            scrolls sideways at 320 (#4033, #6438). Each is a component that
            moves to the bottom-left slot with one line. */}
        <div className="flex flex-1 min-w-0 items-center gap-1.5" data-testid="camera-mode-strip">
        <ScanAreaChip
          areaName={areaName}
          containerName={containerBin ? (containerName ?? null) : false}
          onSetArea={() => setAssignOpen(true)}
          onClearContainer={() => {
            setContainerBin(null);
            containerBinRef.current = null;
          }}
        />
        <ScanModeButton mode={scanMode} onChoose={chooseMode} />
        </div>
        <button
          type="button"
          onClick={close}
          aria-label="Close scanner"
          title="Close"
          className="bg-black/50 rounded-full p-2.5 text-white hover:bg-black/70 shrink-0"
        >
          <X size={18} />
        </button>
      </div>

      {/* Resume — a recent session (same workspace, < 4h) can continue its
          batch + area instead of fragmenting the walk-around. */}
      {resumable && savedCount === 0 && (
        <div
          className="absolute inset-x-0 flex justify-center"
          style={{ top: UNDER_TOP_CHROME }}
        >
          <div className="flex items-center gap-1 bg-black/55 rounded-full pl-3 pr-1 py-1 text-white text-xs">
            <button type="button" onClick={resume} className="inline-flex items-center gap-1.5 py-1">
              <ScanLine size={13} className="text-emerald-400" />
              Resume session ({resumable.count} {resumable.count === 1 ? "item" : "items"})
            </button>
            <button
              title="Dismiss resume"
              type="button"
              onClick={() => {
                setResumable(null);
                try {
                  clearScanSession(activeSlug);
                } catch {
                  /* ignore */
                }
              }}
              aria-label="Dismiss resume"
              className="p-1.5 rounded-full hover:bg-black/40 text-white/70"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* ── reticle + caption ────────────────────────────────────────── */}
      {phase === "scanning" && !sheetOpen && !reviewItem && showReticle && (
        <div
          className="absolute inset-x-0 flex flex-col justify-center pointer-events-none"
          style={{ top: chrome.top, bottom: chrome.bottom }}
          data-testid="camera-aim"
        >
          <div className="mx-8 border-2 border-accent/80 rounded-xl h-40 shrink-0" />
          {showCaption && (
            <div className="mt-4 text-center text-white/85 text-sm px-8 [text-shadow:0_1px_2px_rgba(0,0,0,0.7)]" data-testid="camera-instructions">
              {supported === false
                ? "Hold a barcode steady, snap a photo, or type the barcode number below."
                : `Point at a barcode or ${withArticle(productName())} QR label, or hit the shutter to photograph it.`}
            </div>
          )}
        </div>
      )}

      {/* ── permission / error state ─────────────────────────────────── */}
      {/* Shown while idle, and while a dead camera is back on the scanning
          phase after a result was dealt with; never over a result sheet or a
          review sheet, which a camera-less browser reaches through the typed
          field, the wedge and the image door. */}
      {/* It sits between the top and bottom chrome, never over them: the
          place, the mode, the typed field and the image door all still work
          when the camera does not (#5818). */}
      {(!running || (cameraDead && !sheetBlocking)) && (
        <div
          data-testid="camera-unavailable"
          className="absolute inset-x-0 flex flex-col items-center justify-center gap-3 overflow-y-auto bg-slate-900/90 text-white p-6 text-center"
          style={{ top: chrome.top, bottom: chrome.bottom }}
        >
          <Camera size={28} className="opacity-80" />
          <div className="text-sm font-medium">Camera unavailable</div>
          {error && (
            <div className="text-xs text-white/70 max-w-xs">
              {noCamera ? error : <>{error} - check the browser&apos;s camera permission for this site.</>}
            </div>
          )}
          <button
            type="button"
            onClick={() => {
              setError(null);
              cameraDeadRef.current = false;
              setCameraDead(false);
              setPhase("idle");
              // idle → scanning is the 0→1 the acquisition effect runs on.
              later.after("rescan", 0, () => setPhase("scanning"));
            }}
            className="inline-flex items-center gap-2 rounded-full bg-cobble-600 hover:bg-cobble-700 px-4 py-2 text-sm font-medium"
          >
            <Camera size={16} /> Try again
          </button>
          <button type="button" onClick={close} className="text-xs text-white/70 underline">
            Close
          </button>
        </div>
      )}

      {/* ── bottom chrome: session chip + manual UPC + action bar ────── */}
      <div
        ref={bottomChromeRef}
        data-testid="camera-bottom-chrome"
        className="absolute bottom-0 inset-x-0 p-4 space-y-3"
        style={{ paddingBottom: "max(1rem, var(--inset-bottom))" }}
      >
        {/* SORT MODE banner — the directive lives ON the viewfinder; the
            camera never pauses and no modal opens. */}
        {sortMode && (sortEntry || sortBusy || sortLast) && (
          <div className="max-w-md mx-auto rounded-2xl bg-black/70 backdrop-blur-sm px-4 py-3 text-white space-y-2">
            {sortEntry ? (
              <>
                <div className="text-xs text-white/70 truncate">
                  {sortEntry.name ?? "Unidentified item"}
                  {sortEntry.quantity > 1 && ` ×${sortEntry.quantity}`}
                </div>
                {sortEntry.directive.kind === "bin" ? (
                  <>
                    <div className="flex items-center gap-2 text-2xl font-bold">
                      <ArrowRight size={24} className="text-cobble-300 shrink-0" />
                      <MapPin size={22} className="text-cobble-300 shrink-0" />
                      <span className="truncate">{sortEntry.directive.location_name}</span>
                    </div>
                    <div className="text-xs text-white/70">
                      {sortEntry.directive.via === "sticky"
                        ? "Same as the last one."
                        : `${sortEntry.directive.sibling_count} similar item${
                            sortEntry.directive.sibling_count === 1 ? "" : "s"
                          } already here`}
                    </div>
                  </>
                ) : sortEntry.directive.kind === "bind-offer" ? (
                  <>
                    <div className="flex items-center gap-2 text-2xl font-bold">
                      <ArrowRight size={24} className="text-cobble-300 shrink-0" />
                      <MapPin size={22} className="text-cobble-300 shrink-0" />
                      <span className="truncate">{sortEntry.directive.location_name}</span>
                    </div>
                    <div className="text-xs text-white/70">
                      Starts your <span className="text-white font-medium">{sortEntry.directive.proposed_name}</span>{" "}
                      bin - Done names it "{sortEntry.directive.location_name} · {sortEntry.directive.proposed_name}".
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex items-center gap-2 text-xl font-bold text-amber-300">
                      <ArrowRight size={22} className="shrink-0" />
                      <span className="truncate">
                        {sortEntry.directive.location_name ?? "Unsorted bin"}
                      </span>
                    </div>
                    <div className="text-xs text-white/70">
                      No confident match - park it, it stays findable in the inbox.
                    </div>
                  </>
                )}
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => confirmSort()}
                    className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-cobble-600 hover:bg-cobble-700 text-white text-base font-semibold px-4 py-3"
                    data-testid="camera-sort-confirm"
                  >
                    <Check size={18} /> Done, next
                  </button>
                  <button
                    aria-label="Skip - leave it unsorted for now"
                    type="button"
                    onClick={() => setSortEntry(null)}
                    title="Skip - leave it unsorted for now"
                    className="rounded-xl bg-white/10 hover:bg-white/20 px-3 py-3"
                  >
                    <SkipForward size={18} />
                  </button>
                </div>
                <div className="text-[10px] text-white/50 text-center">
                  scan a bin's QR label to file it somewhere else
                </div>
              </>
            ) : sortBusy ? (
              <div className="flex items-center gap-2 text-sm">
                <Loader2 size={16} className="animate-spin text-cobble-300" /> Finding it a home…
              </div>
            ) : (
              <div className="flex items-center gap-2 text-xs">
                <Zap size={14} className="text-cobble-300 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  Sorted {sortCount}  - scan the next item
                </span>
                <label
                  className="inline-flex items-center gap-1 text-white/70 shrink-0"
                  title="The next scan confirms the current directive - zero taps in steady state; Undo covers mistakes"
                >
                  <input type="checkbox" checked={sortImplicit} onChange={toggleSortImplicit} />
                  auto-Done
                </label>
                {sortLast && (
                  <button
                    type="button"
                    onClick={undoSort}
                    className="inline-flex items-center gap-1 text-cobble-200 hover:text-white shrink-0"
                  >
                    <Undo2 size={13} /> Undo {sortLast.name ?? "last"}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {undoableMoves.length > 0 && (
          <div className="flex items-center gap-2 bg-black/55 rounded-full px-3 py-2 text-white text-xs max-w-md mx-auto">
            <ArrowLeftRight size={14} className="text-emerald-400 shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              Moved {undoableMoves[undoableMoves.length - 1]!.title}
              {undoableMoves.length > 1 && ` (+${undoableMoves.length - 1} more)`}
            </span>
            <button
              type="button"
              disabled={undoMove.isPending}
              onClick={() => undoMove.mutate(undoableMoves[undoableMoves.length - 1]!)}
              className="inline-flex items-center gap-1 text-emerald-300 hover:text-emerald-200 shrink-0 disabled:opacity-50"
            >
              <Undo2 size={13} /> Undo last {undoableMoves.length > 1 ? undoableMoves.length : ""}
            </button>
          </div>
        )}
        {/* The capture drawer — the one "what just happened" surface. Replaces
            the last-saved pill, the failed-shot pill and the top-of-frame saved
            note. Suppressed in sort mode (the directive card owns the bottom
            there) and behind the result modal. */}
        {/* A barcode result renders HERE, in the same slot as the capture
            drawer, so the camera has ONE surface whatever you pointed it at
            (the operator, 2026-08-03). It is the same content as before - all the
            enrichment, tracked-match and destination behaviour is untouched -
            just no longer inside a centred dialog over the viewfinder. */}
        {phase === "result" && pendingBarcode && (
            <ScanResultModal
            barcode={pendingBarcode}
            item={resultItem}
            pending={ingestBusy}
            known={knownCode && knownCode.code === pendingBarcode ? knownCode.known : null}
            scanArea={areaName}
            scanAreaId={areaId}
            getFrameBlob={() => frameBlobRef.current}
            scanTarget={{
              into: params.get("into"),
              module: params.get("module"),
              kind: params.get("kind"),
              label: params.get("label"),
            }}
            onRetake={(it) => armFromSheet(it, "retake", "result")}
            onAddPhoto={(it) =>
              // `catalog` for anything that is not already a photo scan, and
              // that is SETTLED, not a guess: scan-photo-wanted.md records that
              // "display image, or another angle?" was answered by the evidence
              // model, and that re-posing it was itself the mistake. A photo you
              // add becomes what you see; whether it may touch the NAME depends
              // on the evidence basis, not on the gesture.
              //
              // Briefly changed to always-append here (2026-08-17) on a hand
              // report that the shot "went to a different drawer". It does not
              // belong to this decision — the photo is not lost, it becomes the
              // lead image — and the change contradicted the spec.
              armFromSheet(it, it.source_kind === "photo" ? "append" : "catalog", "result")
            }
            onEarly={handleEarly}
            onClose={(_outcome, _current) => {
              // Save & next / Discard / an arm are the only exits, and none of
              // them warrants a mini-drawer echo: the item is in the inbox
              // (the sheet says so) and "I don't see the point of a small
              // drawer" for a barcode (the operator). The drawer still appears for the
              // + flow, where it is the armed working surface.
              rearm();
            }}
            onBinMade={armNewBin}
            moveMode={moveMode}
            countMode={countMode}
            sessionMode={params.get("mode") === "use" ? "use" : params.get("mode") === "kitchen" ? "kitchen" : undefined}
            onAttached={(r, m, mode) => {
              if (mode === "move") {
                setMoveStack((s) => [
                  ...s,
                  { itemId: r.itemId, match: m, prevLocationId: r.prevLocationId, title: r.entityTitle },
                ]);
              }
            }}
          />
        )}
        {/* Review mode: the same Scanned sheet, reopened on an existing item.
            No ingest, no qty bump - edits land straight on the drawer item. */}
        {reviewItem && phase !== "result" && (
          <ScanResultModal
            key={reviewItem.id}
            barcode={reviewItem.barcode_text ?? ""}
            item={reviewItem}
            scanArea={areaName}
            scanAreaId={areaId}
            scanTarget={{
              into: params.get("into"),
              module: params.get("module"),
              kind: params.get("kind"),
              label: params.get("label"),
            }}
            onRetake={(it) => armFromSheet(it, "retake", "review")}
            onAddPhoto={(it) =>
              // `catalog` for anything that is not already a photo scan, and
              // that is SETTLED, not a guess: scan-photo-wanted.md records that
              // "display image, or another angle?" was answered by the evidence
              // model, and that re-posing it was itself the mistake. A photo you
              // add becomes what you see; whether it may touch the NAME depends
              // on the evidence basis, not on the gesture.
              //
              // Briefly changed to always-append here (2026-08-17) on a hand
              // report that the shot "went to a different drawer". It does not
              // belong to this decision — the photo is not lost, it becomes the
              // lead image — and the change contradicted the spec.
              armFromSheet(it, it.source_kind === "photo" ? "append" : "catalog", "review")
            }
            onClose={(outcome, current) => {
              setReviewItem(null);
              if (outcome === "handled") {
                setDrawerItem(null);
                setDrawerDismissed(true);
              } else if (current) {
                setDrawerItem(current);
              }
            }}
            onBinMade={armNewBin}
            moveMode={moveMode}
            countMode={countMode}
            sessionMode={params.get("mode") === "use" ? "use" : params.get("mode") === "kitchen" ? "kitchen" : undefined}
            onAttached={(r, m, mode) => {
              if (mode === "move") {
                setMoveStack((s) => [
                  ...s,
                  { itemId: r.itemId, match: m, prevLocationId: r.prevLocationId, title: r.entityTitle },
                ]);
              }
            }}
          />
        )}
        {diagOpen && (
          <ScanDiagPanel
            getTrack={() => streamRef.current?.getVideoTracks()[0] ?? null}
            onClose={() => setDiagOpen(false)}
          />
        )}
        <InstallOfferAfterScan landed={savedCount > 0} />
        {drawerVisible && (
          <ScanCaptureDrawer
            slug={activeSlug}
            item={lastSaved}
            localFrameUrl={lastFrame?.url ?? null}
            localFrameItemId={lastFrame?.itemId ?? null}
            sessionCount={savedCount}
            batchId={batchIdRef.current}
            failed={
              failedShot
                ? { retry: () => void retryShot(), discard: () => void discardShot(), busy: retryBusy, stored: failedShot.stored !== false }
                : null
            }
            undoBusy={undoBusy}
            armed={arm?.mode ?? null}
            onCancelArm={() => setArm(null)}
            onAddPhoto={(it) => armFor(it, "append")}
            onRetake={(it) => armFor(it, "retake")}
            onPickLocation={(it) => setPlacingItem(it)}
            sessionLocationLabel={areaName ?? null}
            containerLabel={containerBin ? (containerName ?? "this container") : null}
            onDismiss={() => setDrawerDismissed(true)}
            onExpandedChange={handleSheetExpanded}
            collapseNonce={collapseNonce}
            onExpandBarcode={(it) => setReviewItem(it)}
            onConfirm={() => {
              // THE SCANNER NEVER FILES (the operator, ruling 2026-08-05, restating
              // 2026-08-03). This used to POST confirmScanItem with the
              // matchmaker's first candidate — the same act as the ADD TO chips
              // that were removed for exactly this reason, just wearing a
              // different label. Filing is a decision made in the inbox, where
              // you can see everything at once; the camera's job ends at
              // capture. So this is an affirmative dismiss: the edits
              // (quantity, name, location) already saved as they were made, and
              // the item stays in the inbox.
              setDrawerItem(null);
              setDrawerDismissed(true);
              showFilingNote("Kept in your scan inbox.");
            }}
            onUndo={(it) => {
              setUndoBusy(true);
              void api
                .discardScanItem(activeSlug, it.id)
                .then(() => {
                  setDrawerItem((prev) => (prev?.id === it.id ? null : prev));
                  setLastFrame((prev) => (prev?.itemId === it.id ? (URL.revokeObjectURL(prev.url), null) : prev));
                  void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
                  showFilingNote("Undone - removed from the inbox");
                })
                .catch((e) => noteError(e))
                .finally(() => setUndoBusy(false));
            }}
          />
        )}
        {/* Hidden while a sheet is open: you already scanned/opened something,
            so the typed field is dead weight under the sheet - the row (and
            its height) comes back the moment the sheet closes. The field goes
            where the camera would: a Cobblr label routes, a code looks up,
            words are refused there and never reach the inbox (#2850). */}
        {testDoors && !(sheetOpen || !!reviewItem || (phase === "result" && !!pendingBarcode)) && (
          <div className="max-w-md mx-auto px-2 mb-1.5 flex justify-end">
            <input
              ref={doorInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              data-testid="image-door-input"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void scanImageFile(f);
              }}
            />
            <button
              type="button"
              onClick={() => doorInputRef.current?.click()}
              disabled={shutterBusy}
              data-testid="image-door"
              title="Test door: an image file is scanned the way a live frame is (a barcode is read and looked up; anything else is photographed)"
              className="inline-flex items-center gap-1.5 rounded-full bg-amber-400/90 dark:bg-amber-400/90 text-amber-950 dark:text-amber-950 px-3 py-1.5 text-xs font-medium hover:bg-amber-300 disabled:opacity-50"
            >
              <ImagePlus size={13} /> Scan an image file
              <span className="text-[10px] font-normal opacity-80">test door</span>
            </button>
          </div>
        )}
        {/* Over the viewfinder, centred above the shutter, where a phone's own
            camera keeps its zoom: the bottom bar has no room at 390px. */}
        {running && !(sheetOpen || !!reviewItem || (phase === "result" && !!pendingBarcode)) && (
          <div className="flex justify-center">
            <ZoomChip range={zoomUi.range} level={zoomUi.level} onPick={pickZoom} />
          </div>
        )}
        {!(sheetOpen || !!reviewItem || (phase === "result" && !!pendingBarcode)) && (
          <NfcScanButton
            ownOrigins={scanOrigins}
            onCobblrQr={(token) => routeQr(token, { freeze: phaseRef.current === "scanning" })}
            onOpenRoute={openOwnRoute}
          />
        )}
        {!(sheetOpen || !!reviewItem || (phase === "result" && !!pendingBarcode)) && (
          <ManualScanField
            ownOrigins={scanOrigins}
            onLookup={(code) => {
              pendingPurposeRef.current = purposeRef.current;
              setPendingBarcode(code);
              setPhase("result");
            }}
            onCobblrQr={(token) => routeQr(token, { freeze: phaseRef.current === "scanning" })}
            onOpenRoute={openOwnRoute}
          />
        )}

        {/* The scope this pass scans within, one tap to clear (#6892). */}
        <div className="flex justify-center px-2 empty:hidden">
          <ScanScopeChip slug={activeSlug} tone="camera" />
        </div>

        {/* Assign · SHUTTER · Done — the bottom bar. The shutter is the
            photo path for items with no barcode; barcodes never need it. */}
        <div className="flex items-center justify-between max-w-md mx-auto px-2">
          <button
            type="button"
            onClick={() => setAssignOpen(true)}
            className="inline-flex items-center gap-1.5 bg-black/55 hover:bg-black/70 rounded-full px-4 py-2.5 text-white text-sm font-medium w-24 justify-center"
          >
            <MapPin size={15} /> Assign
          </button>
          {running && hasTorch && (
            <button
              type="button"
              onClick={() => void toggleTorch()}
              aria-label="Flashlight"
              aria-pressed={torchOn}
              title="Flashlight"
              className={`rounded-full p-2 shrink-0 ${
                torchOn ? "bg-amber-400 text-slate-900" : "bg-black/55 text-white hover:bg-black/70"
              }`}
            >
              <Flashlight size={16} />
            </button>
          )}
          {/* Three shutter states, and never a dead one:
                camera — photograph a NEW item;
                +      — a sheet is blocking the viewfinder, so a real capture
                         is impossible; the press puts the sheet away, unfreezes
                         the camera and arms the next shot to ATTACH to that
                         sheet's item (the operator's design, 2026-08-03);
                armed  — gold ring, camera icon: the next press attaches. The
                         words live in the drawer's strip — the paperclip icon
                         is gone ("I have literally no idea what the paperclip
                         icon means"). */}
          <button
            type="button"
            onClick={() => (plusMode ? addPhotoFromSheet() : void takePhoto())}
            disabled={
              !running ||
              shutterBusy ||
              (plusMode ? false : phase !== "scanning")
            }
            aria-label={plusMode ? "Add a photo to this item" : "Take a photo of the item"}
            title={
              plusMode
                ? "Add a photo to this item - the sheet gets out of the way and the next shot attaches"
                : "Take a photo of the item (no barcode needed)"
            }
            className={
              "w-[72px] h-[72px] rounded-full disabled:opacity-40 flex items-center justify-center shadow-lg " +
              (armedRef.current ? "bg-slate-900 ring-4 ring-cobble-400" : "bg-white/95 hover:bg-white")
            }
          >
            <span
              className={
                "w-[60px] h-[60px] rounded-full border-[3px] flex items-center justify-center " +
                (armedRef.current ? "border-cobble-400" : "border-slate-900/80")
              }
            >
              {shutterBusy ? (
                <Loader2 size={24} className="text-slate-900 animate-spin" />
              ) : plusMode ? (
                <Plus size={28} className="text-slate-900" data-testid="shutter-plus" />
              ) : (
                <Camera size={26} className={armedRef.current ? "text-cobble-300" : "text-slate-900"} />
              )}
            </span>
          </button>
          {running && hasTorch && <span className="w-8 shrink-0" />}
          <button
            type="button"
            onClick={() => {
              // Done → the FULL grouped inbox (all sessions as sections),
              // scrolled to the one just scanned — not scoped to it, which hid
              // earlier sessions (the author). Nothing saved → just close.
              // Done ends the session: the next scan is a new one, with
              // no area carried over (#4933).
              clearScanSession(activeSlug);
              if (savedCount > 0 && batchIdRef.current) {
                navigate(`/scan#s-${batchIdRef.current}`);
              } else {
                close();
              }
            }}
            className="inline-flex items-center gap-1.5 bg-black/55 hover:bg-black/70 rounded-full px-4 py-2.5 text-white text-sm font-medium w-24 justify-center"
          >
            <Check size={15} /> Done
          </button>
        </div>
      </div>

      {/* Assign sheet — pick the scan area. A z-50 Modal, so it stacks over
          the z-40 scanner overlay like the result modal does. */}
      {/* Per-item location override — the same LocationChipPicker the Assign
          sheet uses, writing to THIS item instead of the session. */}
      {placingItem && (
        <div className="absolute inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-end" onClick={() => setPlacingItem(null)}>
          <div
            className="w-full max-h-[75dvh] overflow-y-auto rounded-t-2xl bg-surface dark:bg-slate-900 p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 mb-3">
              <div className="text-sm font-semibold text-content dark:text-mortar-100 flex-1 min-w-0 truncate">
                Where does this one go?
              </div>
              <button type="button" onClick={() => setPlacingItem(null)} aria-label="Close" title="Close" className="text-faint hover:text-content dark:hover:text-mortar-100">
                <X size={16} />
              </button>
            </div>
            <LocationChipPicker
              value={placingItem.target_location_id ?? null}
              onChange={(id) => {
                const it = placingItem;
                setPlacingItem(null);
                void api
                  .updateScanItem(activeSlug, it.id, { target_location_id: id })
                  .then((updated) => {
                    onSaved(updated);
                    setDrawerItem(updated);
                    void qc.invalidateQueries({ queryKey: scanInboxKeys.all(activeSlug) });
                    void qc.invalidateQueries({ queryKey: ["scan-item-live", activeSlug, it.id] });
                  })
                  .catch((e) => noteError(e));
              }}
            />
          </div>
        </div>
      )}

      {assignOpen && (
        <Modal open onClose={() => setAssignOpen(false)} title="Scan area" size="sm">
          <div className="space-y-3">
            <p className="text-xs text-muted dark:text-slate-400">
              Stamped on everything you scan or photograph this session, so triage
              knows where it lives.
            </p>
            <LocationChipPicker value={areaId} onChange={setAreaId} />
            <div className="flex justify-end gap-2 pt-1">
              {areaId && (
                <button
                  type="button"
                  onClick={() => setAreaId(null)}
                  className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={() => setAssignOpen(false)}
                className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 text-white"
              >
                Done
              </button>
            </div>
          </div>
        </Modal>
      )}

      {binAdjust && (
        <BinAdjustModal
          locationId={binAdjust.locationId}
          locationName={binAdjust.locationName}
          item={binAdjust.item}
          onClose={() => {
            setBinAdjust(null);
            setPhase("scanning");
          }}
          onAddSomethingElse={() => {
            // The bin is gaining a second SKU — flip to the filing flow: set it
            // as the active bin and keep scanning into it.
            setAreaId(binAdjust.locationId);
            showFilingNote(`Filing into ${binAdjust.locationName}. Scan the new item`);
            setBinAdjust(null);
            setPhase("scanning");
          }}
        />
      )}
      {ambiguous && (
        <ScanAmbiguityModal
          scanKey={ambiguous.key}
          candidates={ambiguous.candidates}
          truncated={ambiguous.truncated}
          onPick={(c) => {
            setAmbiguous(null);
            void routeResolvedRef.current(
              { entity_kind: c.entity_kind, entity_id: c.entity_id },
              c.detail_path,
            );
          }}
          onClose={() => {
            setAmbiguous(null);
            setPhase("scanning");   // dismissing re-arms rather than stranding the camera
          }}
        />
      )}
    </div>
    </LiveSurfaceProvider>,
    document.body,
  );
}


/** 1× / 2× beside the shutter. On a camera that reports no zoom (iOS Safari
 *  does not let a page zoom the camera) it says so rather than offer buttons
 *  that would do nothing. */
function ZoomChip({ range, level, onPick }: { range: { min: number; max: number } | null; level: number; onPick: (z: number) => void }) {
  if (!range) {
    return (
      <span
        className="rounded-full bg-black/40 px-2.5 py-1.5 text-[11px] font-medium text-white/60"
        title={`This browser doesn't let ${productName()} zoom the camera. Move the phone closer or further away instead.`}
        aria-label="Zoom isn't available in this browser"
        data-testid="zoom-unavailable"
      >
        1×
      </span>
    );
  }
  const stops = [1, 2].filter((z) => z >= range.min && z <= range.max);
  return (
    <span className="inline-flex rounded-full bg-black/55 p-0.5" role="group" aria-label="Zoom" data-testid="zoom-chip">
      {stops.map((z) => (
        <button
          key={z}
          type="button"
          onClick={() => onPick(z)}
          aria-pressed={Math.abs(level - z) < 0.25}
          className={`min-w-[40px] rounded-full px-2 py-1.5 text-xs font-semibold ${
            Math.abs(level - z) < 0.25 ? "bg-white dark:bg-white text-slate-900 dark:text-slate-900" : "text-white"
          }`}
        >
          {z}×
        </button>
      ))}
    </span>
  );
}
