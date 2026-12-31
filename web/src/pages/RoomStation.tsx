// A station in its "Printer room" mode (#10292): an old laptop on the wall
// that shows the machines, and fills with a question when one is asked.
//
// It holds the paired screen's own token and nobody's sign-in. What it may
// answer is its owner's choice, checked by the server on every press; what is
// greyed out here only saves a person the trip. When it has not heard from
// the server for a quarter of a minute it says since when, and shows nothing
// it last knew: a wall that says a nozzle is hot, or that it is not, has to
// be right.
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Volume2, VolumeX } from "lucide-react";
import { BackdropLayer, EntityPhoto, errorSentence, FloatingChrome, useLater } from "@cobblr/platform-web";
import { isDimHour, ROOM_MAY_NOTHING, ROOM_STREAM_EVENT, type RoomMachine } from "@cobblr/platform-contract/room-question-rules";
import type { StationCrewPick, StationSettings } from "@cobblr/platform-contract/station-screen";
import { api } from "../lib/api";
import { openLiveStream } from "../lib/live-stream";
import { useStayAwake } from "../lib/stay-awake";
import { readStationToken, setStationCrewToken, setStationTokenOverride } from "../lib/station-token";
import { answeredWithin, atClock, chime, clockOf, deviceSound, leftWords, LOST_AFTER_MS, rememberDeviceSound, roomCards, roomKey, type RoomCard, type RoomReply } from "../lib/room-screen";
import { replyWords, sendRoomReply } from "../lib/room-reply";
import { RoomButton, RoomQuestionCard } from "../components/RoomQuestionCard";
import { MAIN_ID, SkipToContent } from "../components/a11y/shell-landmarks";

const POLL_LIVE_MS = 5_000;
const POLL_ALONE_MS = 2_000;
const MACHINES_MS = 10_000;
/** The machines come from their own source, which can be slow while the
 *  questions still arrive: said on its own, later than a lost contact. */
const MACHINES_LOST_MS = 30_000;
const AWAKE_AFTER_TOUCH_MS = 60_000;
/** Nobody picked a name: the question comes back for the next person. */
const WHO_WAITS_MS = 60_000;
const MOST_MACHINES = 12;

export interface RoomStationProps {
  slug: string;
  address: string;
  label: string;
  settings: StationSettings;
  /** A paired screen, against a member who opened its address signed in. */
  device: boolean;
  onSettings?: () => void;
  /** Who's working?, for a screen a team shares: one answer, in one name. */
  whoIsWorking: (onPicked: (p: StationCrewPick) => void) => ReactNode;
}

export function RoomStation({ slug, address, label, settings, device, onSettings, whoIsWorking }: RoomStationProps) {
  const qc = useQueryClient();
  const later = useLater();
  const opened = useRef(Date.now());
  const touched = useRef(0);
  const [tick, setTick] = useState(() => Date.now());
  const [live, setLive] = useState(false);
  const [sound, setSound] = useState(() => deviceSound(slug, address, settings.sound));
  const [said, setSaid] = useState<{ ok: boolean; words: string } | null>(null);
  const [who, setWho] = useState<{ send: () => Promise<unknown>; words: string; sending?: boolean } | null>(null);
  const awake = useStayAwake();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);

  useEffect(() => {
    const t = window.setInterval(() => setTick(Date.now()), 1_000);
    const touch = () => void (touched.current = Date.now());
    window.addEventListener("pointerdown", touch, true);
    window.addEventListener("keydown", touch, true);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("pointerdown", touch, true);
      window.removeEventListener("keydown", touch, true);
    };
  }, []);

  // Asked even while the browser says it is offline: it is often wrong about
  // a local network, and the first answer is what ends "No contact".
  const room = useQuery({
    queryKey: roomKey(slug),
    queryFn: () => answeredWithin(api.roomNow(slug)),
    refetchInterval: live ? POLL_LIVE_MS : POLL_ALONE_MS,
    refetchIntervalInBackground: true,
    networkMode: "always",
    retry: false,
  });
  const machines = useQuery({
    queryKey: ["room-machines", slug],
    queryFn: () => answeredWithin(api.roomMachines(slug)),
    refetchInterval: MACHINES_MS,
    refetchIntervalInBackground: true,
    networkMode: "always",
    retry: false,
  });

  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const again = () => void qc.invalidateQueries({ queryKey: roomKey(slug) });
    return openLiveStream({
      ticket: () => api.roomStreamTicket(slug),
      url: (ticket) => `/api/v1/orgs/${encodeURIComponent(slug)}/room/stream?ticket=${encodeURIComponent(ticket)}`,
      on: { [ROOM_STREAM_EVENT]: again },
      back: again,
      live: setLive,
    });
  }, [slug, qc]);

  // Heard from means the server's own clock moved on: an answer handed over a
  // second time, by whatever stands between, is not contact.
  const contact = useRef({ now: "", at: 0 });
  if (room.data && room.data.now !== contact.current.now) contact.current = { now: room.data.now, at: room.dataUpdatedAt };
  const heard = contact.current.at;
  const lost = tick - (heard || opened.current) > LOST_AFTER_MS;
  const serverNow = room.data ? tick + (Date.parse(room.data.now) - heard) : tick;
  const cards = lost ? [] : roomCards(room.data, serverNow);
  const top = cards[0] ?? null;
  const may = room.data?.may ?? ROOM_MAY_NOTHING;
  const dimHour = isDimHour(clockOf(tick), settings.dim_from, settings.dim_to);
  const dim = dimHour && top?.urgency !== "now" && tick - touched.current > AWAKE_AFTER_TOUCH_MS;

  // Back in contact: the machines too are read again, not shown as they were.
  const { refetch: readMachines } = machines;
  const wasLost = useRef(false);
  useEffect(() => {
    if (wasLost.current && !lost) void readMachines();
    wasLost.current = lost;
  }, [lost, readMachines]);

  // One sound for each new question. What already waited when the screen came
  // back is on it, and at night only what cannot wait makes a noise.
  const known = useRef<Set<string> | null>(null);
  const ids = cards.map((c) => c.id).join(" ");
  const answered = !!room.data && !lost;
  useEffect(() => {
    if (!answered) return;
    const now = new Set(ids ? ids.split(" ") : []);
    const before = known.current;
    known.current = now;
    if (!before || !sound) return;
    const fresh = cards.filter((c) => !before.has(c.id));
    if (fresh.some((c) => !dimHour || c.urgency === "now")) chime();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new question makes the sound, not a new minute or a switch
  }, [ids, answered]);

  const tell = useCallback((ok: boolean, words: string) => {
    if (!alive.current) return;
    setSaid({ ok, words });
    later.after("said", ok ? 3_000 : 7_000, () => setSaid(null));
  }, [later]);

  const reply = async (card: RoomCard, r: RoomReply) => {
    const send = () => sendRoomReply(slug, card, r);
    const words = replyWords(card, r);
    try {
      await send();
      tell(true, words);
    } catch (e) {
      if (device && (e as { code?: unknown } | null)?.code === "station_who_first") setWho({ send, words });
      else tell(false, errorSentence(e));
    } finally {
      await qc.invalidateQueries({ queryKey: roomKey(slug) });
    }
  };

  // A shared screen borrows a name for one answer and gives it straight back.
  const picked = async (p: StationCrewPick) => {
    if (!who || who.sending) return;
    setWho({ ...who, sending: true });
    setStationTokenOverride(p.token);
    setStationCrewToken(p.token);
    try {
      await who.send();
      tell(true, `${who.words} Recorded to ${p.name}.`);
    } catch (e) {
      tell(false, errorSentence(e));
    } finally {
      await api.endStationPick(slug, address).catch(() => undefined);
      setStationCrewToken(null);
      if (alive.current) {
        setStationTokenOverride(readStationToken(slug, address));
        setWho(null);
        void qc.invalidateQueries({ queryKey: roomKey(slug) });
      }
    }
  };
  useEffect(() => {
    if (!who || who.sending) return;
    const t = setTimeout(() => setWho(null), WHO_WAITS_MS);
    return () => clearTimeout(t);
  }, [who]);

  if (who?.sending && !lost) return <div className="flex h-screen flex-col bg-canvas text-content dark:bg-slate-950 dark:text-mortar-100"><Wide title="Sending your answer…" /></div>;
  if (who && !lost) {
    return (
      <>
        {whoIsWorking((p) => void picked(p))}
        <FloatingChrome anchor="top" yields={false} className="left-[max(16px,var(--inset-left))] right-auto top-[calc(var(--top-edge)+16px)] z-10">
          <RoomButton onClick={() => setWho(null)}>Back to the question</RoomButton>
        </FloatingChrome>
      </>
    );
  }

  return (
    <div className={`flex h-screen flex-col supports-[height:100dvh]:h-[100dvh] overflow-hidden bg-canvas text-content dark:bg-slate-950 dark:text-mortar-100 ${settings.large_text ? "text-[118%]" : ""}`} data-testid="room-station">
      <SkipToContent />
      <header className="flex flex-wrap items-center justify-between gap-x-[16px] pl-[max(2vw,var(--inset-left))] pr-[max(2vw,var(--inset-right))] pb-[8px] pt-[calc(var(--top-edge)+12px)] text-2xl">
        <h1 className="min-w-0 truncate font-semibold">{label}</h1>
        <div className="ml-auto flex shrink-0 items-center gap-[8px]">
          {cards.length > 1 && <span className="rounded-full bg-cobble-600 px-[16px] py-[4px] font-semibold text-white" data-testid="room-waiting">{cards.length - 1} more waiting</span>}
          <time className="px-[8px] tabular-nums">{atClock(tick, tick)}</time>
          <button
            type="button"
            onClick={() => {
              const on = !sound;
              setSound(on);
              rememberDeviceSound(slug, address, on);
              if (on) chime();
            }}
            className="inline-flex h-[48px] w-[48px] items-center justify-center rounded-full text-muted hover:bg-black/5 dark:hover:bg-white/10"
            aria-label={sound ? "Turn the sound off" : "Turn the sound on"}
            title={sound ? "Turn the sound off" : "Turn the sound on"}
          >
            {sound ? <Volume2 size={24} /> : <VolumeX size={24} />}
          </button>
          {onSettings && (
            <button type="button" onClick={onSettings} className="inline-flex h-[48px] w-[48px] items-center justify-center rounded-full text-muted hover:bg-black/5 dark:hover:bg-white/10" aria-label="Station settings" title="Station settings">
              <MoreHorizontal size={24} />
            </button>
          )}
        </div>
      </header>

      <div role="status" aria-live="polite">
        {said && <p data-testid="room-said" className={`mx-[2vw] mb-[8px] rounded-2xl px-[20px] py-[12px] text-2xl font-medium ${said.ok ? "bg-moss-100 text-moss-900 dark:bg-moss-900/40 dark:text-moss-100" : "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-100"}`}>{said.words}</p>}
      </div>

      <main id={MAIN_ID} tabIndex={-1} className="flex min-h-0 flex-1 flex-col overflow-y-auto pl-[max(2vw,var(--inset-left))] pr-[max(2vw,var(--inset-right))] pb-[calc(var(--inset-bottom)+12px)] outline-none">
        {lost ? (
          <Wide testId="room-lost" title={heard ? `No contact since ${atClock(heard, tick)}` : "No contact yet"} body="What the machines are doing now is not known here. This screen keeps trying and comes back by itself." />
        ) : !room.data ? (
          <Wide title="Opening…" />
        ) : top ? (
          <RoomQuestionCard key={`${top.id}:${top.revision}`} wall listens slug={slug} address={address} card={top} may={may} serverNow={serverNow} lens={settings.camera === "rear" ? "rear" : "front"} onReply={reply} />
        ) : machines.data?.source === false ? (
          <Wide title="Nothing is being asked" body="No machine reports to this workspace yet. A question still shows here when one comes." />
        ) : machines.data && tick - machines.dataUpdatedAt <= MACHINES_LOST_MS ? (
          <MachineWall machines={machines.data.machines} minute={Math.floor(tick / 60_000)} />
        ) : machines.data || machines.isError ? (
          <Wide testId="room-machines-lost" title={machines.data ? `The machines have not answered since ${atClock(machines.dataUpdatedAt, tick)}` : "The machines do not answer"} body="Questions still arrive here. It keeps asking." />
        ) : (
          <Wide title="Looking at the machines…" />
        )}
      </main>

      {(awake === false || !device) && (
        <footer className="space-y-1 pl-[max(2vw,var(--inset-left))] pr-[max(2vw,var(--inset-right))] pb-[calc(var(--inset-bottom)+8px)] text-base text-muted">
          {awake === false && <p>This device may switch its screen off. In its own settings, set sleep and the screen's timeout to Never.</p>}
          {!device && <p>You opened this as yourself, so an answer here is yours. For a screen on the wall, open this address where nobody is signed in and approve it.</p>}
        </footer>
      )}
      {dim && <BackdropLayer aria-hidden data-testid="room-dim" className="pointer-events-none bg-black/75" />}
    </div>
  );
}

function Wide({ title, body, testId }: { title: string; body?: string; testId?: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-[2vh] text-center" data-testid={testId}>
      <h2 className="font-display text-2xl font-semibold leading-tight"><span className="text-[clamp(2rem,5vw,4.5rem)]">{title}</span></h2>
      {body && <p className="max-w-4xl text-[clamp(1.125rem,2vw,1.75rem)] text-muted">{body}</p>}
    </div>
  );
}

// ── At rest ────────────────────────────────────────────────────────────────

const COLUMNS = (n: number) => (n <= 1 ? "" : n <= 4 ? "md:grid-cols-2" : n <= 9 ? "md:grid-cols-2 lg:grid-cols-3" : "md:grid-cols-3 lg:grid-cols-4");

/** Drawn again only when a machine changed or the minute did: nothing on it moves. */
const MachineWall = memo(function MachineWall({ machines, minute }: { machines: RoomMachine[]; minute: number }) {
  if (machines.length === 0) return <Wide title="Nothing is being asked" body="No machine is on the wall yet." />;
  const shown = machines.slice(0, MOST_MACHINES);
  const rest = machines.length - shown.length;
  return (
    <>
      <ul className={`grid flex-1 auto-rows-fr grid-cols-1 gap-[1.5vh] ${COLUMNS(shown.length)}`} data-testid="room-machines">
        {shown.map((m) => <MachineTile key={m.id} m={m} now={minute * 60_000} />)}
      </ul>
      {rest > 0 && <p className="pt-[8px] text-xl text-muted">And {rest} more.</p>}
    </>
  );
});

function stateWords(m: RoomMachine, now: number): string {
  if (m.state === "unreachable") {
    const at = m.lastContact ? Date.parse(m.lastContact) : NaN;
    return Number.isFinite(at) ? `No answer since ${atClock(at, now)}` : "No answer";
  }
  if (m.state === "printing") return m.minutesLeft !== null ? leftWords(m.minutesLeft) : m.progress !== null ? `${Math.round(m.progress * 100)}% done` : "Printing";
  if (m.state === "paused") return "Paused";
  return m.state === "trouble" ? "Stopped with a problem" : "Free";
}

function MachineTile({ m, now }: { m: RoomMachine; now: number }) {
  return (
    <li className={`flex min-h-0 min-w-0 items-center gap-[1.5vw] overflow-hidden rounded-3xl border-4 bg-surface p-[1.2vw] dark:bg-slate-900 ${m.needs ? "border-amber-400" : "border-line dark:border-slate-700"}`} data-testid="room-machine" data-state={m.state}>
      <div className="w-[clamp(72px,9vw,180px)] shrink-0">
        <EntityPhoto src={m.imagePath} alt={m.name} aspect="square" fit="contain" eager className="rounded-2xl" />
      </div>
      <div className="min-w-0 flex-1 space-y-[0.5vh]">
        <h2 className="truncate font-display text-2xl font-bold leading-tight"><span className="text-[clamp(1.75rem,3vw,3.25rem)]">{m.name}</span></h2>
        <p className={`text-[clamp(1.375rem,2.2vw,2.5rem)] font-medium leading-tight ${m.state === "unreachable" ? "text-muted" : ""}`}>{stateWords(m, now)}</p>
        {m.job && <p className="truncate text-[clamp(1.125rem,1.6vw,1.75rem)] text-muted">{m.job}</p>}
        {m.progress !== null && (
          <div role="progressbar" aria-label={`${m.name} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(m.progress * 100)} className="h-[14px] overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
            <div className="h-full bg-cobble-600" style={{ width: `${Math.round(m.progress * 100)}%` }} />
          </div>
        )}
        {m.colours.length > 0 && m.state !== "unreachable" && (
          <ul className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px] text-[clamp(1rem,1.4vw,1.5rem)]" aria-label="Loaded">
            {m.colours.map((c, i) => (
              <li key={i} className="flex min-w-0 items-center gap-[8px]">
                <span aria-hidden className={`h-[1.6em] w-[1.6em] shrink-0 rounded-full ring-1 ring-black/40 dark:ring-white/60 ${c.hex ? "" : "border-2 border-dashed border-line"}`} style={c.hex ? { backgroundColor: c.hex } : undefined} />
                <span className="truncate">{c.label}</span>
              </li>
            ))}
          </ul>
        )}
        {m.needs && <p className="rounded-xl bg-amber-300 dark:bg-amber-300 px-[12px] py-[4px] text-[clamp(1.25rem,2vw,2.25rem)] font-bold leading-tight text-amber-950 dark:text-amber-950" data-testid="room-machine-needs">{m.needs}</p>}
      </div>
    </li>
  );
}
