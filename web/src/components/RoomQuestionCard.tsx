// One question for whoever stands at the machine (#10292), drawn the same on
// the wall, on a phone and on the machine's page: the machine, one sentence,
// and an answer to press. What it says comes from a machine, a module or an
// assistant, so it is only ever text and a picture: nothing in it is a link
// and nothing in it is markup.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Camera, X } from "lucide-react";
import { EntityPhoto, errorSentence, useLater } from "@cobblr/platform-web";
import { ROOM_LIMITS, ROOM_NOT_HERE, roomMayGive, type RoomMay } from "@cobblr/platform-contract/room-question-rules";
import type { RoomAnswerEffect, RoomQuestionUrgency } from "@cobblr/platform-contract/room-question";
import type { StationLens } from "@cobblr/platform-contract/station-screen";
import { api } from "../lib/api";
import { useBarcodeWedge } from "../lib/useBarcodeWedge";
import { stationScanOf } from "../lib/station-screen";
import { scanFileUrl } from "../lib/rowPictures";
import { StationCamera, deviceLens, rememberDeviceLens } from "../pages/StationCamera";
import { askedAgo, type RoomCard, type RoomReply } from "../lib/room-screen";

const URGENCY_WORDS: Record<RoomQuestionUrgency, string> = { now: "Needs you now", soon: "Needs you soon", whenever: "When you have a moment" };
const URGENCY_TONE: Record<RoomQuestionUrgency, string> = {
  now: "bg-red-700 text-white",
  soon: "bg-amber-300 text-amber-950 dark:bg-amber-300 dark:text-amber-950",
  whenever: "bg-black/10 text-content dark:bg-white/15 dark:text-mortar-100",
};

/** A question that takes another's place under a finger already on its way
 *  down is not answered by that press. */
export const ROOM_ARM_MS = 800;

function useArmed(key: string): boolean {
  const [armed, setArmed] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setArmed(key), ROOM_ARM_MS);
    return () => clearTimeout(t);
  }, [key]);
  return armed === key;
}

export interface RoomQuestionCardProps {
  slug: string;
  /** The station whose lookup says what a scanned code is. */
  address: string;
  card: RoomCard;
  may: RoomMay;
  serverNow: number;
  /** Drawn to be read from three metres. */
  wall?: boolean;
  /** The lens a camera opens first on this device. */
  lens?: StationLens;
  /** Hears a plugged-in scanner: one card on a page does, or one scan would answer several. */
  listens?: boolean;
  onReply: (card: RoomCard, reply: RoomReply) => Promise<void>;
}

export function RoomQuestionCard({ slug, address, card, may, serverNow, wall = false, lens = "rear", listens = false, onReply }: RoomQuestionCardProps) {
  const [busy, setBusy] = useState(false);
  const armed = useArmed(`${card.id}:${card.revision}`);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  const reply = async (r: RoomReply) => {
    if (busy || !armed) return;
    setBusy(true);
    try {
      await onReply(card, r);
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const off = busy || !armed;
  const q = card.type === "question" ? card.question : null;
  const a = card.type === "approval" ? card.approval : null;
  const refused = q ? [...new Set(q.answers.filter((x) => !roomMayGive(may, x.effect)).map((x) => x.effect as Exclude<RoomAnswerEffect, "say">))] : [];

  return (
    <article id={`question-${card.id}`} data-testid="room-question" data-urgency={card.urgency} className={wall ? "flex min-h-0 flex-1 flex-col gap-[2vh]" : "space-y-3 rounded-xl border border-line bg-surface p-4 dark:border-slate-700 dark:bg-slate-900"}>
      <div className={`flex flex-wrap items-center gap-[12px] ${wall ? "text-2xl" : "text-sm"}`}>
        <span className={`rounded-full px-[14px] py-[4px] font-semibold ${URGENCY_TONE[card.urgency]}`}>{a ? "Asks for your approval" : URGENCY_WORDS[card.urgency]}</span>
        <span className="text-muted">
          {q?.byAssistant ? "From an assistant. " : ""}
          {askedAgo(card.askedAt, serverNow)}
        </span>
      </div>
      <div className={`flex min-w-0 gap-[3vw] ${wall ? "items-center max-md:flex-col max-md:items-start" : "items-start"}`}>
        {q?.imageFileId && (
          <div className={wall ? "w-[24vw] shrink-0 max-md:w-[40vw]" : "w-24 shrink-0"}>
            <EntityPhoto src={scanFileUrl(slug, q.imageFileId)} alt="" aspect="square" fit="contain" eager className="rounded-2xl" />
          </div>
        )}
        <div className={`min-w-0 ${wall ? "space-y-[1.5vh]" : "space-y-1"}`}>
          {(q?.subject || a) && (
            <div className={`break-words font-bold leading-tight ${wall ? "text-[clamp(2.5rem,7vw,6rem)]" : "text-xl"}`} data-testid="room-question-machine">
              {q?.subject?.name ?? a!.who}
            </div>
          )}
          <h2 className={`break-words leading-snug ${wall ? "text-[clamp(1.75rem,4vw,3.5rem)] font-medium" : "text-base"}`}>{q ? q.sentence : `wants to: ${a!.what}`}</h2>
          {(q?.detail || a?.note) && <p className={`break-words text-muted ${wall ? "text-[clamp(1.25rem,2.2vw,2rem)]" : "text-sm"}`}>{q ? q.detail : a!.note}</p>}
        </div>
      </div>

      {q?.scan && <RoomScan key={`${q.id}:${q.revision}`} slug={slug} address={address} wall={wall} lens={lens} listens={listens} disabled={off} onUse={(scanned) => void reply({ answerId: null, scanned })} />}

      <div className={wall ? "grid grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-[16px]" : "flex flex-wrap gap-2"}>
        {q?.answers.map((x, i) => (
          <RoomButton key={x.id} wall={wall} primary={i === 0 && !q.scan} disabled={off || !roomMayGive(may, x.effect)} onClick={() => void reply({ answerId: x.id, scanned: null })}>
            {x.swatch && <span aria-hidden data-testid="room-swatch" className={`shrink-0 rounded-full border-2 border-white ring-1 ring-black/40 ${wall ? "h-12 w-12" : "h-6 w-6"}`} style={{ backgroundColor: x.swatch }} />}
            {x.label}
          </RoomButton>
        ))}
        {a && (
          <>
            <RoomButton wall={wall} primary disabled={off} onClick={() => void reply({ decision: "approve" })}>Approve</RoomButton>
            <RoomButton wall={wall} disabled={off} onClick={() => void reply({ decision: "deny" })}>Deny</RoomButton>
          </>
        )}
      </div>
      {refused.map((e) => (
        <p key={e} className={`text-muted ${wall ? "text-xl" : "text-sm"}`} data-testid="room-not-here">{ROOM_NOT_HERE[e]}</p>
      ))}
    </article>
  );
}

export function RoomButton({ children, onClick, disabled, wall, primary }: { children: ReactNode; onClick: () => void; disabled?: boolean; wall?: boolean; primary?: boolean }) {
  return (
    // COLOUR-NOT-STATE: the first answer against the others, not a pick.
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex min-w-0 max-w-full items-center justify-center gap-[12px] break-words font-semibold disabled:opacity-40 ${wall ? "min-h-[96px] rounded-3xl px-[24px] py-[12px] text-3xl" : "min-h-[44px] rounded-xl px-4 py-2 text-base"} ${
        primary ? "bg-cobble-600 text-white hover:bg-cobble-700" : "border border-line bg-surface text-content hover:border-cobble-400 dark:border-slate-600 dark:bg-slate-800 dark:text-mortar-100"
      }`}
    >
      {children}
    </button>
  );
}

// ── Showing it a spool ─────────────────────────────────────────────────────

interface Found {
  raw: string;
  title: string | null;
  image: string | null;
}

/** A camera nobody shows anything to goes off by itself. */
const CAMERA_OFF_AFTER_MS = 60_000;
const FURTHER_AFTER_MS = 4_000;
const GLARE_AFTER_MS = 12_000;

/** The camera, only while somebody holds something up to it, and a plugged-in
 *  scanner all along. It says what it read and what that is here before
 *  anything is sent. */
function RoomScan({ slug, address, wall, lens: first, listens, disabled, onUse }: { slug: string; address: string; wall: boolean; lens: StationLens; listens: boolean; disabled: boolean; onUse: (raw: string) => void }) {
  const [camera, setCamera] = useState(false);
  const [lens, setLens] = useState<StationLens>(() => deviceLens(slug, address) ?? first);
  const [looking, setLooking] = useState(false);
  const [found, setFound] = useState<Found | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const turn = useRef(0);
  useEffect(() => {
    turn.current = 0;
    return () => void (turn.current = -1);
  }, []);

  const read = useCallback(async (code: string) => {
    if (turn.current < 0) return;
    const mine = ++turn.current;
    const still = () => turn.current === mine;
    setCamera(false);
    setFound(null);
    setProblem(null);
    const raw = code.trim();
    const scan = stationScanOf(raw);
    if (scan.kind === "ignore" || raw.length > ROOM_LIMITS.scanned) {
      setProblem("That is not a spool's label or barcode. Scan another one.");
      return;
    }
    setLooking(true);
    try {
      let seen;
      if (scan.kind === "label") {
        const r = await api.resolveQrToken(scan.token);
        if (!still()) return;
        if (!r?.entity_kind || !r.entity_id || (r.org_slug && r.org_slug !== slug)) {
          setProblem("That label is not one of this workspace's, or it could not be read just now.");
          return;
        }
        seen = await api.stationLookup(slug, address, { record: { kind: r.entity_kind, id: r.entity_id } });
      } else {
        seen = await api.stationLookup(slug, address, { code: scan.code });
      }
      if (!still()) return;
      setFound(seen.found === "record" ? { raw, title: seen.record.title, image: seen.record.image_path } : { raw, title: seen.found === "outside" ? seen.title : null, image: null });
    } catch (e) {
      if (still()) setProblem(errorSentence(e));
    } finally {
      if (still()) setLooking(false);
    }
  }, [slug, address]);

  useBarcodeWedge({ enabled: listens && !disabled, onScan: (code) => void read(code) });

  const again = () => {
    turn.current++;
    setFound(null);
    setProblem(null);
    setLooking(false);
    setCamera(true);
  };
  const flip = () => {
    const next: StationLens = lens === "front" ? "rear" : "front";
    rememberDeviceLens(slug, address, next);
    setLens(next);
  };
  const text = wall ? "text-2xl" : "text-sm";

  if (found) {
    return (
      <div className="space-y-3" data-testid="room-scan-found">
        <div className="flex items-center gap-[16px]" role="status">
          {found.image && (
            <div className={wall ? "w-32 shrink-0" : "w-16 shrink-0"}>
              <EntityPhoto src={found.image} alt="" aspect="square" fit="contain" eager className="rounded-xl" />
            </div>
          )}
          <div className={`min-w-0 break-words ${text}`}>
            {found.title ? <>That is <b>{found.title}</b>.</> : <>Nothing here has that code yet: <b className="break-all">{found.raw.slice(0, 80)}</b></>}
          </div>
        </div>
        <div className="flex flex-wrap gap-[12px]">
          <RoomButton wall={wall} primary disabled={disabled} onClick={() => onUse(found.raw)}>{found.title ? "Yes, this one" : "Use it anyway"}</RoomButton>
          <RoomButton wall={wall} disabled={disabled} onClick={again}>Scan another</RoomButton>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-3" data-testid="room-scan">
      {camera ? (
        <RoomCamera lens={lens} text={text} onCode={(c) => void read(c)} onFlip={flip} onClose={(why) => { setCamera(false); setProblem(why); }} />
      ) : (
        <div className="flex flex-wrap items-center gap-[16px]">
          <RoomButton wall={wall} primary disabled={disabled || looking} onClick={again}><Camera size={wall ? 32 : 18} aria-hidden /> Show it to the camera</RoomButton>
          <span className={`text-muted ${text}`}>{looking ? "Looking it up…" : listens ? "Or scan its label with a scanner." : ""}</span>
        </div>
      )}
      {problem && <p role="alert" className={`text-red-700 dark:text-red-300 ${text}`}>{problem}</p>}
    </div>
  );
}

/** The reader the station has, with what a camera that cannot focus needs a
 *  person to do, said when it has read nothing for a while. */
function RoomCamera({ lens, text, onCode, onFlip, onClose }: { lens: StationLens; text: string; onCode: (code: string) => void; onFlip: () => void; onClose: (why: string | null) => void }) {
  const later = useLater();
  const [hint, setHint] = useState<string | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    setHint(null);
    later.after("further", FURTHER_AFTER_MS, () => setHint("A bit further away. This camera may not see sharply up close."));
    later.after("glare", GLARE_AFTER_MS, () => setHint("Still nothing. Hold it still, with no light shining on the label, and as large as it stays sharp."));
    later.after("off", CAMERA_OFF_AFTER_MS, () => close.current("Nothing was read, so the camera is off again."));
  }, [lens, later]);
  return (
    <div className="space-y-2" data-testid="room-camera">
      <StationCamera lens={lens} onCode={onCode} onFlip={onFlip} />
      <p role="status" className={`font-medium ${text}`}>{hint ?? " "}</p>
      <button type="button" onClick={() => onClose(null)} className="inline-flex min-h-[48px] items-center gap-2 rounded-xl border border-line px-4 text-lg dark:border-slate-600">
        <X size={18} aria-hidden /> Turn the camera off
      </button>
    </div>
  );
}
