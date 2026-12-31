// The camera over an app that asked for a scan (#10299). It is Cobblr's sheet, not the app's: the app's words are a
// quotation in it, and the app hears only what the thing was.
import { useEffect, useRef, useState } from "react";
import { Modal } from "@cobblr/platform-web";
import { Camera } from "lucide-react";
import { countOf } from "@cobblr/platform-contract/plural";
import type { StationLens } from "@cobblr/platform-contract/station-screen";
import { StationCamera, deviceLens, rememberDeviceLens } from "../pages/StationCamera";
import { matchScan, scanClosedByHand, type AppScanAnswer, type AppScanAsk, type ScanMatch } from "../lib/app-scan";
import { takeEveryScan } from "../lib/scanTarget";
import { useBarcodeWedge } from "../lib/useBarcodeWedge";
import { useKindLabels } from "../lib/useKindLabels";
import { useScanOrigins } from "../lib/useScanOrigins";

/** Nobody showed anything for this long: the camera goes off. */
const NOBODY_MS = 90_000;
/** Kept beside the stations' own lenses; a station's address has no colon. */
const LENS_AT = "app:player";

export default function AppScanSheet({ slug, ask, waitForTap, frontFirst, onDone }: {
  slug: string;
  ask: AppScanAsk;
  /** The camera waits for a press on this sheet. */
  waitForTap: boolean;
  /** A wall screen faces the person with its front camera. */
  frontFirst: boolean;
  onDone: (answer: AppScanAnswer) => void;
}) {
  const [on, setOn] = useState(!waitForTap);
  const [lens, setLens] = useState<StationLens>(() => deviceLens(slug, LENS_AT) ?? (frontFirst ? "front" : "rear"));
  const [said, setSaid] = useState<string | null>(null);
  const [several, setSeveral] = useState<Extract<ScanMatch, { is: "several" }> | null>(null);
  const [looking, setLooking] = useState(false);
  const busy = useRef(false);
  const gone = useRef(false);
  const held = useRef<string | null>(null);
  const done = useRef(onDone);
  done.current = onDone;
  const origins = useScanOrigins(slug);
  const labels = useKindLabels(slug);

  useEffect(() => {
    gone.current = false;
    const release = takeEveryScan();
    return () => { gone.current = true; release(); };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => done.current({ status: "cancelled" }), NOBODY_MS);
    return () => clearTimeout(timer);
  }, [on, lens, said, several]);

  async function settle(work: Promise<ScanMatch>) {
    if (busy.current) return;
    busy.current = true;
    setLooking(true);
    const match = await work.catch((): ScanMatch => ({ is: "not_this", sentence: "That could not be read. Show it again." }));
    busy.current = false;
    if (gone.current) return;
    setLooking(false);
    if (match.is === "answer") return done.current(match.answer);
    setSeveral(match.is === "several" ? match : null);
    if (match.is === "not_this") setSaid(match.sentence);
  }
  const read = (code: string) => {
    if (busy.current || several) return;
    void settle(matchScan(slug, code, ask.kinds, origins));
  };
  useBarcodeWedge({ onScan: read });

  const cancel = () => {
    scanClosedByHand();
    onDone({ status: "cancelled" });
  };

  return (
    <Modal open onClose={cancel} title={several ? `${countOf(several.choices.length, "match")} for this code` : "Show it to the camera"} size="md">
      <div className="space-y-3" data-testid="app-scan-sheet">
        {ask.prompt && !several && (
          <p className="text-sm text-muted dark:text-slate-400" data-testid="app-scan-prompt">
            This app asks: <q className="text-content dark:text-mortar-100">{ask.prompt}</q>
          </p>
        )}
        {several ? (
          <>
            <p className="text-sm text-muted dark:text-slate-400">Pick the one you are holding.{several.more ? " There are more than shown." : ""}</p>
            <ul className="space-y-2">
              {several.choices.map((c) => (
                <li key={`${c.kind}:${c.id}`}>
                  <button
                    type="button"
                    onClick={() => onDone({ status: "record", record: c })}
                    className="min-h-14 w-full rounded-lg border border-line dark:border-slate-700 px-3 py-2 text-left hover:border-accent"
                  >
                    <span className="block font-medium text-content dark:text-mortar-100">{c.title}</span>
                    <span className="block text-xs text-muted dark:text-slate-400">{labels.collection(c.kind)}</span>
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" onClick={() => setSeveral(null)} className="min-h-11 text-sm text-accent hover:underline">
              Show another
            </button>
          </>
        ) : on ? (
          <StationCamera
            lens={lens}
            held={held}
            onCode={read}
            onFlip={() => {
              const next = lens === "front" ? "rear" : "front";
              rememberDeviceLens(slug, LENS_AT, next);
              setLens(next);
            }}
          />
        ) : (
          <button type="button" onClick={() => setOn(true)} className="inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-xl bg-cobble-600 px-4 text-base font-semibold text-white hover:bg-cobble-700" data-testid="app-scan-open-camera">
            <Camera size={20} aria-hidden /> Open the camera
          </button>
        )}
        <p role="status" className="min-h-5 text-sm text-content dark:text-mortar-100">{looking ? "Looking it up…" : said}</p>
        {!several && (
          <p className="text-xs text-muted dark:text-slate-400">A plugged-in scanner works here too. The app is told what you showed; it never gets the picture.</p>
        )}
        <button type="button" onClick={cancel} className="min-h-11 w-full rounded-lg border border-line dark:border-slate-700 text-sm text-content dark:text-mortar-100">
          Cancel
        </button>
      </div>
    </Modal>
  );
}
