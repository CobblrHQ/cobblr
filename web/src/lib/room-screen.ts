// The printer room's rules that are not drawing (#10292): what is shown first,
// what is no longer worth showing, and when an answer from the server is too
// old to be called the present. Pure, so the tests read the rule.
import { relativeTime } from "@cobblr/platform-web";
import { byRoomUrgency, ROOM_QUESTION_KIND, type RoomApprovalView, type RoomNow, type RoomQuestionView } from "@cobblr/platform-contract/room-question-rules";
import type { RoomQuestionUrgency } from "@cobblr/platform-contract/room-question";

/** The kind is in the key, so the workspace's own record stream refreshes it. */
export const roomKey = (slug: string) => ["room", slug, ROOM_QUESTION_KIND] as const;

/** A question or an approval request, in one order on one card. */
export type RoomCard =
  | { type: "question"; id: string; revision: number; urgency: RoomQuestionUrgency; askedAt: string; question: RoomQuestionView }
  | { type: "approval"; id: string; revision: number; urgency: RoomQuestionUrgency; askedAt: string; approval: RoomApprovalView };

export type RoomReply = { answerId: string | null; scanned: string | null } | { decision: "approve" | "deny" };

/** What waits, the first to answer first. A question past its time is gone
 *  here at once, whether or not the server has been heard since. */
export function roomCards(now: RoomNow | undefined, serverNow: number): RoomCard[] {
  if (!now) return [];
  // An answer without its lists (an older server, half an update) asks nothing.
  // It must not take the machine's own page down with it.
  const { questions = [], approvals = [] } = now as Partial<RoomNow>;
  const cards: RoomCard[] = [
    ...questions
      .filter((q) => Date.parse(q.expiresAt) > serverNow)
      .map((q) => ({ type: "question" as const, id: q.id, revision: q.revision, urgency: q.urgency, askedAt: q.askedAt, question: q })),
    // Somebody waits for it, and no machine does.
    ...approvals.map((a) => ({ type: "approval" as const, id: a.id, revision: 0, urgency: "soon" as const, askedAt: a.askedAt, approval: a })),
  ];
  return cards.sort(byRoomUrgency);
}

/** Longer than two polls and a slow answer; short enough that nobody acts on
 *  a machine as it was a minute ago. */
export const LOST_AFTER_MS = 15_000;

/** A read that hangs on a dead network never ends by itself, and the next
 *  poll waits for it: this one ends, so the screen asks again. */
export function answeredWithin<T>(work: Promise<T>, ms = 10_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("No answer in time.")), ms);
    work.then(resolve, reject).finally(() => clearTimeout(t));
  });
}

/** "14:32", with its day when that is not today. */
export function atClock(at: number, now: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

/** The device's own clock as "HH:MM", whatever way it writes time. */
export function clockOf(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Counted by the server's clock: a wall laptop's own is often wrong. */
export function askedAgo(askedAt: string, serverNow: number): string {
  return `Asked ${relativeTime(new Date(Date.now() - (serverNow - Date.parse(askedAt))))}`;
}

export function leftWords(minutes: number): string {
  const total = Math.max(1, Math.round(minutes));
  if (total < 60) return `${total} min left`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m ? `${h} h ${m} min left` : `${h} h left`;
}

// ── This device's own sound ────────────────────────────────────────────────

const soundKey = (slug: string, address: string) => `cobblr.room.sound.${slug}.${address}`;

/** Whether this device makes a sound: its own switch, else the station's. */
export function deviceSound(slug: string, address: string, station: boolean): boolean {
  try {
    const v = localStorage.getItem(soundKey(slug, address));
    return v === "on" ? true : v === "off" ? false : station;
  } catch {
    return station;
  }
}

export function rememberDeviceSound(slug: string, address: string, on: boolean): void {
  try {
    localStorage.setItem(soundKey(slug, address), on ? "on" : "off");
  } catch {
    // Nothing kept: the station's own setting stands after a reload.
  }
}

let audio: AudioContext | null = null;
/** Two short notes. A browser that wants a tap before any sound stays quiet. */
export function chime(): void {
  try {
    audio ??= new AudioContext();
    void audio.resume?.();
    for (const [i, hz] of [660, 880].entries()) {
      const o = audio.createOscillator();
      const g = audio.createGain();
      const at = audio.currentTime + i * 0.16;
      o.frequency.value = hz;
      g.gain.value = 0.1;
      o.connect(g).connect(audio.destination);
      o.start(at);
      o.stop(at + 0.13);
    }
  } catch {
    // No sound on this device.
  }
}
