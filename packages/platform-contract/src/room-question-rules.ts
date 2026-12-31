// The rules around a question for whoever stands at the machine
// (room-question.ts holds its shape, which askers build against): how long
// its words may be, which question a screen shows first, what a paired screen
// may answer, and what each screen is told. One copy for the api, the web and
// the assistant's tool, so a screen never offers what the server refuses.
import type { OpenRoomQuestion, RoomAnswer, RoomAnswerEffect, RoomQuestionInput, RoomQuestionOutcome, RoomQuestionUrgency } from "./room-question.js";

export const ROOM_LIMITS = {
  sentence: 200,
  detail: 300,
  label: 40,
  answers: 8,
  answerId: 60,
  key: 160,
  source: 80,
  scanned: 512,
  /** Questions one assistant or script may have open in a workspace. */
  openPerAsker: 3,
  /** Every open question in a workspace, whoever asks. */
  openPerOrg: 100,
  minMinutes: 1,
  maxMinutes: 24 * 60,
} as const;

/** The source of a question an assistant or a script asked. It has no handler:
 *  the asker reads the outcome by the question's id. */
export const ROOM_ASSISTANT_SOURCE = "assistant";

/** The event a room screen's live stream carries, and nothing else in it. */
export const ROOM_STREAM_EVENT = "room";
/** The kind the workspace's own record stream uses for the same news. */
export const ROOM_QUESTION_KIND = "platform:room-question";

export const ROOM_URGENCIES: readonly RoomQuestionUrgency[] = ["now", "soon", "whenever"];
export const ROOM_EFFECTS: readonly RoomAnswerEffect[] = ["say", "heat", "start"];

/** Which question a screen shows first: the most urgent, then the oldest. */
export function byRoomUrgency(a: Pick<OpenRoomQuestion, "id" | "urgency" | "askedAt">, b: Pick<OpenRoomQuestion, "id" | "urgency" | "askedAt">): number {
  return ROOM_URGENCIES.indexOf(a.urgency) - ROOM_URGENCIES.indexOf(b.urgency)
    || Date.parse(a.askedAt) - Date.parse(b.askedAt)
    || a.id.localeCompare(b.id);
}

/** Words as plain text on one line: no control characters, no marks that turn
 *  the reading direction around, no runs of space. */
export function plainRoomText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .normalize("NFC")
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** An address or a link in words that are only ever shown as words. */
export function roomTextHasLink(text: string): boolean {
  return /[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\]\(/i.test(text);
}

export const isRoomSwatch = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

/** The question with its words cleaned, or the one sentence that says what is
 *  wrong with it. Nothing is cut short: half a warning is worse than none. */
export function cleanRoomQuestion(q: RoomQuestionInput, now = Date.now()): { ok: true; question: RoomQuestionInput } | { ok: false; message: string } {
  const no = (message: string) => ({ ok: false as const, message });
  const sentence = plainRoomText(q.sentence);
  const detail = plainRoomText(q.detail) || null;
  if (!q.key || q.key.length > ROOM_LIMITS.key) return no(`A question needs a key of 1 to ${ROOM_LIMITS.key} characters.`);
  if (!q.source || q.source.length > ROOM_LIMITS.source) return no(`A question needs a source of 1 to ${ROOM_LIMITS.source} characters.`);
  if (!sentence) return no("A question needs a sentence.");
  if (sentence.length > ROOM_LIMITS.sentence) return no(`Keep the sentence to ${ROOM_LIMITS.sentence} characters: it is read from across a room.`);
  if (detail && detail.length > ROOM_LIMITS.detail) return no(`Keep the second line to ${ROOM_LIMITS.detail} characters.`);
  if (!ROOM_URGENCIES.includes(q.urgency)) return no("The urgency is now, soon or whenever.");
  if (!Array.isArray(q.answers)) return no("A question's answers are a list.");
  if (q.answers.length === 0 && !q.scan) return no("A question needs at least one answer.");
  if (q.answers.length > ROOM_LIMITS.answers) return no(`A question has at most ${ROOM_LIMITS.answers} answers.`);
  const seen = new Set<string>();
  const answers: RoomAnswer[] = [];
  for (const a of q.answers) {
    const label = plainRoomText(a?.label);
    if (typeof a?.id !== "string" || !a.id || a.id.length > ROOM_LIMITS.answerId) return no(`Each answer needs an id of 1 to ${ROOM_LIMITS.answerId} characters.`);
    if (seen.has(a.id)) return no(`Two answers have the id "${a.id}".`);
    seen.add(a.id);
    if (!label || label.length > ROOM_LIMITS.label) return no(`Each answer needs a label of 1 to ${ROOM_LIMITS.label} characters.`);
    if (!ROOM_EFFECTS.includes(a.effect)) return no("An answer's effect is say, heat or start.");
    if (a.swatch != null && !isRoomSwatch(a.swatch)) return no("A swatch is a colour like #1f6feb.");
    answers.push({ id: a.id, label, effect: a.effect, swatch: a.swatch?.toLowerCase() ?? null });
  }
  if (q.scan != null && q.scan !== "filament-spool") return no("A question can ask for a filament spool to be scanned, and nothing else.");
  if (!(q.expiresAt instanceof Date) || !Number.isFinite(q.expiresAt.getTime())) return no("A question needs a time it stops being worth asking.");
  if (q.expiresAt.getTime() <= now) return no("That time has already passed.");
  const subject = q.subject ? { kind: q.subject.kind, id: q.subject.id, name: plainRoomText(q.subject.name).slice(0, 120) } : null;
  return { ok: true, question: { ...q, sentence, detail, answers, subject, scan: q.scan ?? null, imageFileId: q.imageFileId ?? null } };
}

// ── What a paired screen may give ──────────────────────────────────────────

/** The owner's choice for one paired screen. `say` is always allowed. */
export interface RoomMay {
  heat: boolean;
  start: boolean;
  /** Answer an approval request, with the rights of whoever answers. */
  approvals: boolean;
}

export const ROOM_MAY_NOTHING: RoomMay = { heat: false, start: false, approvals: false };
/** A person signed in as themselves is not held by a screen's settings. */
export const ROOM_MAY_ALL: RoomMay = { heat: true, start: true, approvals: true };

/** A stored choice, read back: anything that is not plainly yes is no. */
export function roomMayOf(raw: unknown): RoomMay {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { heat: r.heat === true, start: r.start === true, approvals: r.approvals === true };
}

export function roomMayGive(may: Pick<RoomMay, "heat" | "start">, effect: RoomAnswerEffect): boolean {
  return effect === "say" || (effect === "heat" && may.heat) || (effect === "start" && may.start);
}

/** What a screen says beside an answer it may not give. */
export const ROOM_NOT_HERE: Readonly<Record<Exclude<RoomAnswerEffect, "say">, string>> = {
  heat: "This screen may not heat or feed a machine. Answer from your phone.",
  start: "This screen may not start a print. Answer from your phone.",
};

// ── What the screens are told ──────────────────────────────────────────────

/** A question as a screen shows it. `revision` goes back with the answer, so
 *  a press on words that have since changed is refused. */
export interface RoomQuestionView {
  id: string;
  revision: number;
  /** An assistant or a script asked it; a machine or a module otherwise. */
  byAssistant: boolean;
  subject: { kind: string; id: string; name: string } | null;
  sentence: string;
  detail: string | null;
  answers: RoomAnswer[];
  scan: "filament-spool" | null;
  imageFileId: string | null;
  urgency: RoomQuestionUrgency;
  askedAt: string;
  expiresAt: string;
}

/** An approval request a screen may answer. Its rules and its store are the
 *  approvals' own; only what the card shows is here. */
export interface RoomApprovalView {
  id: string;
  who: string;
  what: string;
  note: string | null;
  askedAt: string;
}

export interface RoomNow {
  questions: RoomQuestionView[];
  approvals: RoomApprovalView[];
  may: RoomMay;
  /** The server's clock, so a tablet with a wrong one still counts right. */
  now: string;
}

/** One machine at rest: what a person can read from three metres. */
export interface RoomMachine {
  id: string;
  name: string;
  imagePath: string | null;
  state: "printing" | "paused" | "idle" | "trouble" | "unreachable";
  /** What it prints, or null. */
  job: string | null;
  /** 0 to 1, or null when it does not say. */
  progress: number | null;
  minutesLeft: number | null;
  /** The colours loaded, first slot first; at most four are shown. */
  colours: Array<{ hex: string | null; label: string }>;
  /** The one thing it needs from a person, or null. */
  needs: string | null;
  /** When it last answered, for a machine that is out of reach. */
  lastContact: string | null;
}

export interface RoomMachines {
  machines: RoomMachine[];
  /** False when nothing in this workspace reports machines. */
  source: boolean;
  now: string;
}

/** Where a question stands, as its asker reads it. */
export type RoomQuestionReading =
  | { id: string; state: "waiting"; expires_at: string; summary: string }
  | { id: string; state: "answered"; answer: { id: string; label: string } | null; scanned: string | null; answered_by: string; at: string; summary: string }
  | { id: string; state: "nobody_answered" | "withdrawn"; at: string; summary: string };

export function readRoomOutcome(q: Pick<OpenRoomQuestion, "id" | "answers" | "expiresAt">, outcome: RoomQuestionOutcome | null): RoomQuestionReading {
  if (!outcome) return { id: q.id, state: "waiting", expires_at: q.expiresAt, summary: "Nobody has answered yet." };
  if (outcome.state === "answered") {
    const a = q.answers.find((x) => x.id === outcome.answerId) ?? null;
    const said = a ? `"${a.label}"` : outcome.scanned ? "a scanned code" : "an answer";
    return { id: q.id, state: "answered", answer: a ? { id: a.id, label: a.label } : null, scanned: outcome.scanned, answered_by: outcome.by.name, at: outcome.at, summary: `${outcome.by.name} answered ${said}.` };
  }
  return outcome.state === "expired"
    ? { id: q.id, state: "nobody_answered", at: outcome.at, summary: "Nobody answered in time." }
    : { id: q.id, state: "withdrawn", at: outcome.at, summary: "The question was withdrawn before anyone answered." };
}

// ── The screen at night ────────────────────────────────────────────────────

export const isClockTime = (v: unknown): v is string => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

/** Whether `at` ("HH:MM") falls in the dim hours, which may cross midnight. */
export function isDimHour(at: string, from: string | null, to: string | null): boolean {
  if (!isClockTime(at) || !isClockTime(from) || !isClockTime(to) || from === to) return false;
  return from < to ? at >= from && at < to : at >= from || at < to;
}
