// "Change filament", as rules (#10291).
//
// One change is one stored state. `step` takes that state, what the printer
// reads now and what a person (or a command's result) just said, and gives the
// next state, at most one command, and the question that stands. Nothing here
// talks to a printer, a database or a clock: filament-change-run.ts does.
//
// The reading decides. Time only ever says "this has stood long enough to
// believe" or "nothing happened after the command", and then a person is asked.

/** Pull it out now: the nozzle is hot and the filament is loose. */
export const PULL_NOW = 0x07ffc003;
/** The printer stopped waiting and cooled down. */
export const GAVE_UP = 0x07ff8003;
/** "Is it coming out of the nozzle?": Done or Retry on the printer's screen. */
const LOAD_QUESTION = { attr: 0x07ff7000, code: 0x00020003 };
/** The HMS that stands beside GAVE_UP. */
const GAVE_UP_HMS = { attr: 0x07ff2000, code: 0x00020004 };

const HOT_C = 150;
const COLD_C = 100;
/** A reading that ends a step has to stand this long: one report can carry the
 *  new target before the new code. */
export const SETTLE_MS = 6_000;
/** A command with no heat after it this long did not take. */
export const NO_HEAT_MS = 3 * 60_000;
/** A change the printer keeps open this long after it was told to end. */
export const STUCK_OPEN_MS = 60_000;

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** `record`: filament went in that Cobblr did not start, so only the spool is asked for and written down. */
export type Mode = "change" | "unload" | "load" | "record";
export type Step =
  | "old-material" | "mismatch" | "unloading" | "pull" | "gave-up" | "clearing" | "spool" | "new-material"
  | "insert" | "feeding" | "confirm" | "recording" | "recorded" | "cancelled" | "refused";
export const FINAL_STEPS: readonly Step[] = ["recorded", "cancelled", "refused"];

/** A spool as the record has it; `id` is null for one that is not in Cobblr. */
export interface SpoolFacts {
  id: string | null;
  name: string;
  material: string | null;
  color: string | null;
  /** The printing range the spool or its type records, degrees C. */
  range?: [number, number] | null;
  gramsLeft?: number | null;
  where?: string | null;
}

export type Command =
  | { kind: "unload"; temperature: number }
  | { kind: "load"; temperature: number; from: number }
  /** The printer's own Retry: heats again when filament is in, ends the change when the head is empty. */
  | { kind: "retry" }
  | { kind: "done" }
  | { kind: "cool" }
  | { kind: "record"; what: "new" | "out"; onPrinter: boolean };

export interface ChangeState {
  mode: Mode;
  step: Step;
  /** Goes up at every step and command, so an answer to an older question does nothing. */
  round: number;
  printer: { name: string; nozzleMax: number };
  slot: string;
  old: SpoolFacts | null;
  next: SpoolFacts | null;
  /** The material of the oldest print waiting for this printer. */
  waiting: string | null;
  mismatchOk: boolean;
  /** A temperature a person named for the new filament, whichever spool it turns out to be. */
  loadAt: number | null;
  /** The old filament is out of the head. */
  out: boolean;
  during: "unload" | "feed" | "confirm" | null;
  /** Handed over and not answered yet. */
  sending: Command | null;
  enteredAt: number;
  sentAt: number | null;
  sawHeat: boolean;
  /** Since when the reading has said what it says (see `standing`). */
  held: { what: string; since: number } | null;
  /** The code or question already showing when a command went out: old news until it changes. */
  staleCode: number | null;
  staleQuestion: boolean;
  /** A code with no rule that already stood when the change began: it is about something else. */
  priorCode: string | null;
  questionSeen: boolean;
  clearSent: boolean;
  /** Said beside the question: a refusal, an answer Cobblr gave by itself. */
  note: string | null;
  /** The question of this round went unanswered: it waits on the printer's page. */
  quiet: boolean;
  /** Spools to offer, the likely ones or what a barcode fits. */
  offers: SpoolFacts[];
  offersNote: string | null;
  /** What is being written down, and which part failed. */
  recording: { what: "new" | "out"; printerDone: boolean; failed: "printer" | "record" | null; words: string | null } | null;
  /** What Cobblr answered on the owner's standing word, kept for the last sentence. */
  answeredItself: string | null;
  /** The last sentence, once it is over. */
  said: string | null;
}

export interface Reading {
  now: number;
  /** A report came in recently enough to act on. */
  live: boolean;
  /** gcode_state, upper case. */
  state: string;
  printError: number;
  hms: ReadonlyArray<{ attr: number; code: number }>;
  /** hw_switch_state: 1 with filament in the head, 0 without, null when not said. */
  inHead: 0 | 1 | null;
  amsStatus: number | null;
  nozzle: number | null;
  target: number | null;
  /** What the printer's own setting for this holder says. */
  tray: { type: string | null; color: string | null } | null;
  /** The owner lets Cobblr answer "is it coming out?" itself. */
  autoConfirm: boolean;
}

export type Answer =
  | { kind: "pressed"; id: string }
  | { kind: "spool"; spool: SpoolFacts }
  | { kind: "offers"; spools: SpoolFacts[]; words: string }
  | { kind: "sent"; ok: boolean; noAnswer: boolean; detail: string | null }
  /** `printerDone`: the printer took its setting before the record failed. */
  | { kind: "recorded"; ok: boolean; failed?: "printer" | "record"; printerDone?: boolean; words: string }
  /** The question of this round ran out. */
  | { kind: "expired"; id: string };

export interface QuestionAnswer { id: string; label: string; effect: "say" | "heat"; swatch?: string | null }
export interface Question {
  sentence: string;
  detail: string | null;
  answers: QuestionAnswer[];
  scan: boolean;
  urgency: "now" | "soon" | "whenever";
  /** How long it is worth asking. */
  seconds: number;
}

export interface Stepped {
  state: ChangeState;
  command: Command | null;
  question: Question | null;
}

// ── Materials and their heat ────────────────────────────────────────────

/** What to heat to when the spool records no range of its own, degrees C. */
export const MATERIAL_TEMPS: Readonly<Record<string, number>> = {
  PLA: 220, PETG: 250, ABS: 260, ASA: 260, TPU: 230, PC: 270, PA: 270, PVA: 220, HIPS: 240,
};
/** The ones a person is offered when nobody knows. */
export const ASKED_MATERIALS = ["PLA", "PETG", "ABS", "ASA", "TPU", "PC", "PA"] as const;

/** The plastic in a material's name ("PLA+", "Silk PLA", "PA6-CF", "PETG HF"), or null. */
export function materialFamily(material: string | null | undefined): string | null {
  for (const word of (material ?? "").toUpperCase().split(/[^A-Z0-9]+/)) {
    const m = /^(PETG|PLA|ABS|ASA|TPU|PC|PA|NYLON|PVA|HIPS)(?![A-Z])/.exec(word);
    if (m) return m[1] === "NYLON" ? "PA" : m[1]!;
  }
  return null;
}

export type Heat = { ok: true; temperature: number } | { ok: false; why: "unknown" } | { ok: false; why: "too-hot"; words: string };

/** What a filament change heats this spool to. Its own range first, then its
 *  material; never a number for a material nobody named. */
export function heatFor(spool: SpoolFacts | null, printer: ChangeState["printer"]): Heat {
  const range = spool?.range;
  if (range && range[1] >= HOT_C) {
    if (range[0] > printer.nozzleMax) return { ok: false, why: "too-hot", words: `${spool!.name} needs at least ${range[0]} °C, and ${printer.name} goes to ${printer.nozzleMax} °C.` };
    return { ok: true, temperature: Math.round(Math.min(range[1], printer.nozzleMax)) };
  }
  const family = materialFamily(spool?.material);
  const t = family ? MATERIAL_TEMPS[family] : undefined;
  if (!t) return { ok: false, why: "unknown" };
  if (t > printer.nozzleMax) return { ok: false, why: "too-hot", words: `${family} needs ${t} °C, and ${printer.name} goes to ${printer.nozzleMax} °C.` };
  return { ok: true, temperature: t };
}

// ── What a reading says ─────────────────────────────────────────────────

/** "07FF-8003", as the printer's own screen writes it. */
export function codeText(n: number): string {
  const h = (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
  return `${h.slice(0, 4)}-${h.slice(4)}`;
}
const isHms = (h: { attr: number; code: number }, k: { attr: number; code: number }) => h.attr === k.attr && h.code === k.code;
export const asksIfOut = (r: Reading) => r.hms.some((h) => isHms(h, LOAD_QUESTION));
/** The printer still has a filament change open, and ignores the next one while it does. */
export const changeOpen = (r: Reading) => (r.amsStatus !== null && r.amsStatus >> 8 === 1) || r.printError === GAVE_UP;
const isHot = (r: Reading) => r.target !== null && r.target >= HOT_C;
const isCold = (r: Reading) => r.target !== null && r.target < COLD_C;
export const isPrinting = (r: Reading) => ["RUNNING", "PAUSE", "PREPARE", "SLICING"].includes(r.state);

/** A code this file has no rule for, as the printer writes it. It is shown and moves nothing. */
export function unknownCode(r: Reading): string | null {
  if (r.printError && r.printError !== PULL_NOW && r.printError !== GAVE_UP) return codeText(r.printError);
  const hms = r.hms.find((h) => h.attr >>> 24 === 0x07 && !isHms(h, LOAD_QUESTION) && !isHms(h, GAVE_UP_HMS));
  return hms ? `${codeText(hms.attr)}-${codeText(hms.code)}` : null;
}

const strangeCode = (s: ChangeState, r: Reading): string | null => {
  const code = unknownCode(r);
  return code === s.priorCode ? null : code;
};

// ── Moving ──────────────────────────────────────────────────────────────

const ACTIVE: readonly Step[] = ["unloading", "pull", "feeding", "confirm"];
export const isFinal = (s: ChangeState) => FINAL_STEPS.includes(s.step);

function to(s: ChangeState, now: number, step: Step, patch: Partial<ChangeState> = {}): ChangeState {
  return { ...s, step, round: s.round + 1, enteredAt: now, held: null, quiet: false, note: null, ...patch };
}

/** Hand a command over. Its round moves, so a second tap on the same button finds an older one. */
function send(s: ChangeState, command: Command): { state: ChangeState; command: Command } {
  return { state: { ...s, round: s.round + 1, sending: command }, command };
}

const only = (state: ChangeState): { state: ChangeState; command: Command | null } => ({ state, command: null });
type Moved = { state: ChangeState; command: Command | null };

const heating = (s: ChangeState, r: Reading, step: "unloading" | "feeding"): ChangeState =>
  to(s, r.now, step, { during: null, sentAt: null, sawHeat: false, staleCode: r.printError || null, staleQuestion: asksIfOut(r), questionSeen: false });

/** Everything known so far decides where the change stands while nothing is hot. */
function settle(s: ChangeState, r: Reading): Moved {
  const now = r.now;
  if (s.mode === "record") {
    if (!s.next) return only(s.step === "spool" ? s : to(s, now, "spool"));
    return record(s, r, "new");
  }
  if (s.next && s.waiting && !s.mismatchOk) {
    const has = materialFamily(s.next.material);
    const wants = materialFamily(s.waiting);
    if (has && wants && has !== wants) return only(to(s, now, "mismatch"));
  }
  if (s.next && s.mode !== "unload") {
    const heat = heatFor(s.next, s.printer);
    if (!heat.ok && heat.why === "too-hot") return only(to({ ...s, next: null }, now, "spool", { note: `${heat.words} Pick another spool.` }));
  }
  if (!s.out && r.live && r.inHead === 0) s = { ...s, out: true };
  if (!s.out) {
    if (!r.live) return only({ ...s, round: s.round + 1, note: `Cobblr cannot reach ${s.printer.name} right now, so nothing was sent.` });
    if (isPrinting(r)) return only(s);
    const heat = heatFor(s.old, s.printer);
    if (heat.ok) return send(heating(s, r, "unloading"), { kind: "unload", temperature: heat.temperature });
    if (heat.why === "too-hot") return only(finish(s, now, "refused", `${heat.words} Take it out at the printer.`));
    return only(to(s, now, "old-material"));
  }
  if (s.mode === "unload") return record(s, r, "out");
  if (!s.next) return only(to(s, now, "spool"));
  if (heatFor(s.next, s.printer).ok === false) return only(to(s, now, "new-material"));
  if (changeOpen(r)) return only(to(s, now, "clearing", { clearSent: false }));
  return only(to(s, now, "insert"));
}

/** Is the printer told what is on it? Filament a person put in themselves can be printing by now, and a printing
 *  printer takes no setting. */
const tellsPrinter = (s: ChangeState, r: Reading, what: "new" | "out") => what === "new" && !(s.mode === "record" && isPrinting(r));

function record(s: ChangeState, r: Reading, what: "new" | "out", words: string | null = null): Moved {
  const rec = { what, printerDone: false, failed: null, words };
  return send(to(s, r.now, "recording", { recording: rec }), { kind: "record", what, onPrinter: tellsPrinter(s, r, what) });
}

function finish(s: ChangeState, now: number, step: "recorded" | "cancelled" | "refused", said: string): ChangeState {
  return to(s, now, step, { said });
}

function gaveUp(s: ChangeState, r: Reading, during: "unload" | "feed" | "confirm", note: string | null = null): Moved {
  return only(to(s, r.now, "gave-up", { during, note }));
}

/** Stop asked, or a print took the printer: cool what is hot, and write down the spool that is already out. */
function end(s: ChangeState, r: Reading, why: string): Moved {
  const filamentIn = r.live && r.inHead === 1;
  const outNow = s.mode !== "record" && (s.mode === "load" ? filamentIn : s.out || (r.live && r.inHead === 0 && ACTIVE.includes(s.step)));
  // Filament that went in without Cobblr was not heated by Cobblr: whoever heats that nozzle keeps it.
  const cool = s.mode !== "record" && !isPrinting(r) && (isHot(r) || ACTIVE.includes(s.step));
  if (outNow && (s.old || filamentIn)) {
    const state = to(s, r.now, "recording", { out: true, recording: { what: "out", printerDone: true, failed: null, words: why } });
    return cool ? send(state, { kind: "cool" }) : send(state, { kind: "record", what: "out", onPrinter: false });
  }
  const over = finish(s, r.now, "cancelled", why);
  return cool ? send(over, { kind: "cool" }) : only(over);
}

/** How long the reading has said `what`, keeping count in the state. */
function standing(s: ChangeState, now: number, what: string): { s: ChangeState; ms: number } {
  if (s.held?.what === what) return { s, ms: now - s.held.since };
  return { s: { ...s, held: { what, since: now } }, ms: 0 };
}
const drop = (s: ChangeState): ChangeState => (s.held ? { ...s, held: null } : s);

/** What the printer's reading alone changes. */
function read(given: ChangeState, r: Reading): Moved {
  let s = given;
  if (!r.live || isFinal(s)) return only(s);
  if (isPrinting(r)) {
    // A record is only written down, so a print does not end it. A running step is left as it is: nothing is sent.
    if (s.mode === "record" || ACTIVE.includes(s.step) || s.step === "recording") return only(s);
    return end(s, r, `A print started on ${s.printer.name}, so the change of filament ended. Nothing more was heated.`);
  }
  if (s.staleCode !== null && r.printError !== s.staleCode) s = { ...s, staleCode: null };
  // The printer can ask again before a report shows its question gone: after a minute it counts as asked again.
  if (s.staleQuestion && (!asksIfOut(r) || (s.sentAt !== null && r.now - s.sentAt > STUCK_OPEN_MS))) s = { ...s, staleQuestion: false };
  if ((s.step === "unloading" || s.step === "feeding") && !s.sawHeat && isHot(r)) s = { ...s, sawHeat: true };
  const unknown = strangeCode(s, r);
  const code = r.printError === s.staleCode ? 0 : r.printError;

  switch (s.step) {
    case "unloading": {
      if (code === PULL_NOW) return only(to(s, r.now, "pull", { sawHeat: true }));
      if (code === GAVE_UP) return gaveUp(s, r, "unload");
      if (unknown) return only(drop(s));
      if (s.sawHeat && isCold(r)) {
        const h = standing(s, r.now, `cold:${r.inHead}:${r.printError}`);
        if (h.ms < SETTLE_MS) return only(h.s);
        return r.inHead === 0 && r.printError !== GAVE_UP ? settle({ ...s, out: true }, r) : gaveUp(s, r, "unload");
      }
      if (!s.sawHeat && s.sentAt !== null && isCold(r) && r.now - s.sentAt > NO_HEAT_MS) return gaveUp(s, r, "unload", `${s.printer.name} did not start heating.`);
      return only(drop(s));
    }
    case "pull": {
      if (r.printError === GAVE_UP) return gaveUp(s, r, "unload");
      if (r.printError === PULL_NOW || unknown) return only(drop(s));
      if (r.inHead === 0) return settle({ ...s, out: true }, r);
      if (!isCold(r)) return only(drop(s));
      const h = standing(s, r.now, "still-in");
      return h.ms < SETTLE_MS ? only(h.s) : gaveUp(s, r, "unload");
    }
    case "clearing": {
      if (unknown) return only(drop(s));
      if (!changeOpen(r)) return settle(s, r);
      if (r.inHead !== 0) return only(drop(s.clearSent ? { ...s, clearSent: false } : s));
      const h = standing(s, r.now, "open");
      if (!s.clearSent && h.ms >= SETTLE_MS) return send({ ...h.s, clearSent: true }, { kind: "retry" });
      return only(h.s);
    }
    case "insert": {
      if (r.inHead !== 1 || unknown) return only(s);
      if (changeOpen(r)) return only(to(s, r.now, "clearing", { clearSent: false }));
      return feed(s, r);
    }
    case "feeding": {
      if (asksIfOut(r) && !s.staleQuestion) {
        const asked = to(s, r.now, "confirm", { questionSeen: true });
        if (!r.autoConfirm || r.inHead !== 1) return only(asked);
        return send({ ...asked, answeredItself: "Cobblr answered “It came out” by itself, because the printer feels filament in the head and you allowed it." }, { kind: "done" });
      }
      if (code === GAVE_UP) return gaveUp(s, r, "feed");
      if (unknown) return only(drop(s));
      if (s.sawHeat && isCold(r)) {
        const h = standing(s, r.now, `cold:${r.inHead}:${r.printError}`);
        if (h.ms < SETTLE_MS) return only(h.s);
        return r.inHead === 1 && r.printError !== GAVE_UP ? only(to(s, r.now, "confirm")) : gaveUp(s, r, "feed");
      }
      if (!s.sawHeat && s.sentAt !== null && isCold(r) && r.now - s.sentAt > NO_HEAT_MS) return gaveUp(s, r, "feed", `${s.printer.name} did not start heating.`);
      return only(drop(s));
    }
    case "confirm": {
      if (r.printError === GAVE_UP) return gaveUp(s, r, "feed");
      if (asksIfOut(r)) return only(drop(s.questionSeen ? s : { ...s, questionSeen: true }));
      // Answered on the printer's own screen: its question went away and it cooled down with the filament in.
      if (!s.questionSeen || unknown || r.inHead !== 1 || !isCold(r)) return only(drop(s));
      const h = standing(s, r.now, "answered-there");
      return h.ms < SETTLE_MS ? only(h.s) : record(s, r, "new");
    }
    case "spool": {
      if (s.mode !== "record" || r.inHead !== 0) return only(drop(s));
      const h = standing(s, r.now, "gone");
      return h.ms < SETTLE_MS ? only(h.s) : only(finish(s, r.now, "cancelled", `The filament was taken out of ${s.printer.name} again before anybody said which spool it was.`));
    }
    case "recording": {
      // The set went unanswered or was refused, and the printer reads what it was told all the same.
      if (s.recording?.failed === "printer" && s.next && r.tray && trayIs(r.tray, s.next)) return again(s, r, true);
      return only(s);
    }
    default:
      return only(s);
  }
}

const hex = (c: string | null | undefined) => (c ?? "").trim().replace(/^#/, "").slice(0, 6).toUpperCase();
function trayIs(tray: { type: string | null; color: string | null }, spool: SpoolFacts): boolean {
  const family = materialFamily(spool.material);
  return !!family && materialFamily(tray.type) === family && hex(spool.color).length === 6 && hex(tray.color) === hex(spool.color);
}

function feed(s: ChangeState, r: Reading): Moved {
  const heat = heatFor(s.next, s.printer);
  if (!heat.ok) return settle(s, r);
  // The rest of the old filament is still in the nozzle, so the printer hears its heat too.
  const old = heatFor(s.old, s.printer);
  return send(heating(s, r, "feeding"), { kind: "load", temperature: heat.temperature, from: s.old && old.ok ? old.temperature : heat.temperature });
}

function again(s: ChangeState, r: Reading, printerDone: boolean): Moved {
  const rec = s.recording!;
  const state = { ...s, note: null, quiet: false, recording: { ...rec, failed: null, printerDone } };
  return send(state, { kind: "record", what: rec.what, onPrinter: !printerDone && tellsPrinter(s, r, rec.what) });
}

/** What came back from the command that was handed over. */
function heard(s: ChangeState, r: Reading, a: Extract<Answer, { kind: "sent" | "recorded" }>): Moved {
  const was = s.sending;
  if (!was) return only(s);
  s = { ...s, sending: null };
  if (was.kind === "record") {
    const rec = s.recording ?? { what: was.what, printerDone: false, failed: null, words: null };
    if (a.kind === "recorded" && a.ok) return only(finish(s, r.now, rec.words ? "cancelled" : "recorded", [rec.words, a.words, s.answeredItself].filter(Boolean).join(" ")));
    const failed = a.kind === "recorded" ? a.failed ?? "record" : "record";
    const words = a.kind === "recorded" ? a.words : a.detail;
    return only({ ...s, round: s.round + 1, enteredAt: r.now, note: words, recording: { ...rec, failed, printerDone: rec.printerDone || (a.kind === "recorded" && a.printerDone === true) } });
  }
  const sent = a.kind === "sent" ? a : { ok: a.ok, noAnswer: false, detail: a.words };
  if (was.kind === "cool") {
    const slip = sent.ok ? null : `Cobblr could not turn the nozzle off: ${sent.detail ?? "the printer did not answer."} Check it at the printer.`;
    if (s.step === "recording") {
      const rec = s.recording!;
      return send({ ...s, recording: { ...rec, words: [rec.words, slip].filter(Boolean).join(" ") } }, { kind: "record", what: rec.what, onPrinter: false });
    }
    if (isFinal(s)) return only(slip ? { ...s, said: [s.said, slip].filter(Boolean).join(" ") } : s);
    return only(slip ? { ...s, note: slip } : s);
  }
  switch (s.step) {
    case "unloading":
    case "feeding":
      // No answer is not a no: the printer may be heating, and its reading says which.
      if (sent.ok || sent.noAnswer) return only({ ...s, sentAt: r.now });
      return gaveUp(s, r, s.step === "unloading" ? "unload" : "feed", sent.detail);
    case "clearing":
      return only(sent.ok || sent.noAnswer ? { ...s, held: { what: "open", since: r.now } } : { ...s, note: sent.detail });
    case "confirm":
      if (sent.ok) return record(s, r, "new");
      return only({ ...s, round: s.round + 1, answeredItself: null, note: sent.detail });
    default:
      return only(s);
  }
}

const TAKES_A_SPOOL: readonly Step[] = ["old-material", "mismatch", "unloading", "pull", "gave-up", "clearing", "spool", "new-material", "insert"];
/** Can the new spool still be said or changed? */
export const takesASpool = (s: ChangeState) => s.mode !== "unload" && !s.sending && TAKES_A_SPOOL.includes(s.step) && !(s.step === "gave-up" && s.during !== "unload");
/** Nothing hot depends on the spool yet, so naming it moves the change on. */
const RESTING: readonly Step[] = ["mismatch", "spool", "new-material", "insert", "clearing"];

function takeSpool(s: ChangeState, r: Reading, said: SpoolFacts): Moved {
  if (!takesASpool(s)) return only(s);
  const spool: SpoolFacts = s.loadAt === null ? said : { ...said, range: [s.loadAt, s.loadAt] };
  const next = { ...s, next: spool, mismatchOk: false, offers: [], offersNote: null, note: null, round: s.round + 1 };
  if (RESTING.includes(s.step)) return settle(next, r);
  const heat = heatFor(spool, s.printer);
  if (!heat.ok && heat.why === "too-hot") return only({ ...s, round: s.round + 1, quiet: false, offersNote: `${heat.words} Pick another spool.` });
  return only(next);
}

const NOT_HERE: SpoolFacts = { id: null, name: "the new spool", material: null, color: null };

function pressed(s: ChangeState, r: Reading, id: string): Moved {
  if (s.sending || isFinal(s)) return only(s);
  const [step, round, ...rest] = id.split(":");
  const what = rest.join(":");
  if (step !== s.step || Number(round) !== s.round || !what) return only(s);
  if (what === "stop" && s.step === "recording") return only(finish(s, r.now, "cancelled", `Stopped before it was written down. Say which spool is on ${s.printer.name} on its page.`));
  if (what === "stop") return end(s, r, `The change of filament on ${s.printer.name} was stopped.`);
  if (what.startsWith("spool-")) {
    const spool = s.offers.find((o) => o.id === what.slice("spool-".length));
    return spool ? takeSpool(s, r, spool) : only(s);
  }
  if (what === "not-here") return takeSpool(s, r, NOT_HERE);
  if (what.startsWith("material-")) {
    const material = what.slice("material-".length);
    if (!(ASKED_MATERIALS as readonly string[]).includes(material)) return only(s);
    if (s.step === "old-material") return settle({ ...s, old: { ...(s.old ?? { id: null, name: material, color: null }), material, range: null } as SpoolFacts }, r);
    if (s.step === "new-material" && s.next) return settle({ ...s, next: { ...s.next, material, range: null } }, r);
    return only(s);
  }
  if (what === "load-anyway") return settle({ ...s, mismatchOk: true }, r);
  if (what === "another-spool") return settle({ ...s, next: null, mismatchOk: false }, r);
  if (what === "set-by-hand" && s.step === "recording") return again(s, r, true);
  if (what === "again" && s.step === "recording") return again(s, r, s.recording?.printerDone === true);

  // Everything below acts on the printer, so it needs to be heard from first.
  if (!r.live) return only({ ...s, round: s.round + 1, note: `Cobblr cannot reach ${s.printer.name} right now, so nothing was sent.` });
  if (isPrinting(r)) return only({ ...s, round: s.round + 1, note: `${s.printer.name} is printing, so nothing was sent.` });
  if (what === "it-is-out") {
    if (r.inHead === 1) return only({ ...s, round: s.round + 1, quiet: false, note: `${s.printer.name} still feels filament in the head. Pull it all the way out, or heat it again.` });
    return settle({ ...s, out: true }, r);
  }
  if (what === "end-it") return send({ ...s, clearSent: true, note: null, held: { what: "open", since: r.now } }, { kind: "retry" });
  if (what === "came-out") {
    return asksIfOut(r) ? send({ ...s, step: "confirm", questionSeen: true, note: null }, { kind: "done" }) : record(s, r, "new");
  }
  if (what === "heat-again") {
    const loading = s.step === "confirm" || s.during === "feed" || s.during === "confirm";
    if (!loading) {
      if (r.inHead === 0) return settle({ ...s, out: true }, r);
      const heat = heatFor(s.old, s.printer);
      if (!heat.ok) return settle(s, r);
      return send(heating(s, r, "unloading"), changeOpen(r) ? { kind: "retry" } : { kind: "unload", temperature: heat.temperature });
    }
    if (asksIfOut(r) || changeOpen(r)) return send(heating(s, r, "feeding"), { kind: "retry" });
    return feed(s, r);
  }
  return only(s);
}

function expired(s: ChangeState, r: Reading, id: string): Moved {
  const [step, round] = id.split(":");
  if (s.sending || step !== s.step || Number(round) !== s.round) return only(s);
  if (s.step === "confirm") {
    const over = to(s, r.now, "gave-up", { during: "confirm", note: "Nobody said whether it came out, so Cobblr turned the nozzle off." });
    return r.live && !isPrinting(r) ? send(over, { kind: "cool" }) : only({ ...over, note: "Nobody said whether it came out." });
  }
  return only({ ...s, quiet: true });
}

/** Every rule of a change: what is known now, and what was just said. */
export function step(state: ChangeState, reading: Reading, answer: Answer | null = null): Stepped {
  let moved: Moved = only(state);
  if (answer?.kind === "sent" || answer?.kind === "recorded") moved = heard(state, reading, answer);
  else if (state.sending) moved = only(state);
  else if (answer?.kind === "pressed") moved = pressed(state, reading, answer.id);
  else if (answer?.kind === "spool") moved = takeSpool(state, reading, answer.spool);
  else if (answer?.kind === "offers") moved = takesASpool(state) ? only({ ...state, round: state.round + 1, quiet: false, offers: answer.spools, offersNote: answer.words }) : only(state);
  else if (answer?.kind === "expired") moved = expired(state, reading, answer.id);
  if (!moved.command && !moved.state.sending) moved = read(moved.state, reading);
  return { ...moved, question: questionFor(moved.state, reading) };
}

export interface Start {
  mode: Mode;
  slot: string;
  printer: ChangeState["printer"];
  old: SpoolFacts | null;
  next: SpoolFacts | null;
  waiting: string | null;
  loadAt?: number | null;
  offers: SpoolFacts[];
}

/** Why a change cannot begin now, in words, or null. */
export function cannotStart(i: Pick<Start, "mode" | "printer" | "old">, r: Reading): string | null {
  const p = i.printer.name;
  if (!r.live) return `Cobblr has not heard from ${p} in the last minute and a half, so it cannot see what is in it. Check that it is on and online, then try again.`;
  if (r.state === "PAUSE") return `${p} has a paused print. Finish or stop it first; nothing was heated.`;
  if (isPrinting(r)) return `${p} is printing. Change the filament when it is done; nothing was heated.`;
  if (!["IDLE", "FINISH", "FAILED"].includes(r.state)) return `${p} has not said what it is doing, so nothing was heated.`;
  if (r.inHead === null) return `${p} does not say whether filament is in its head, so Cobblr cannot guide this one.`;
  if (i.mode === "load" && r.inHead === 1) return `There is already filament in ${p}. Use Change filament, which takes it out first.`;
  if (i.mode === "unload" && r.inHead === 0 && !i.old) return `There is no filament in ${p}, and Cobblr has no spool recorded on it.`;
  return null;
}

export function begin(i: Start, r: Reading): Stepped {
  const state: ChangeState = {
    mode: i.mode, step: "spool", round: 1, printer: i.printer, slot: i.slot, old: i.old, next: i.next, waiting: i.mode === "unload" ? null : i.waiting, mismatchOk: false, loadAt: i.loadAt ?? null,
    out: i.mode === "load" || i.mode === "record", during: null, sending: null, enteredAt: r.now, sentAt: null, sawHeat: false, held: null, staleCode: null, staleQuestion: false, priorCode: unknownCode(r),
    questionSeen: false, clearSent: false, note: null, quiet: false, offers: i.offers, offersNote: null, recording: null, answeredItself: null, said: null,
  };
  const why = i.mode === "record" ? null : cannotStart(i, r);
  if (why) return { state: finish(state, r.now, "refused", why), command: null, question: null };
  const moved = settle(state, r);
  return { ...moved, question: questionFor(moved.state, r) };
}

// ── The question that stands ────────────────────────────────────────────

/** A button is read at arm's length and a sentence from across the room, and a spool can carry a shop's whole
 *  product title: a screen in the room refuses a question that is longer than this. */
const LABEL_MAX = 40;
const NAME_MAX = 60;
const MATERIAL_MAX = 30;
export const short = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);
const nameOf = (s: SpoolFacts | null, other: string) => short(s?.name ?? other, NAME_MAX);
/** A spool on a button: its grams always, where it is when that fits. */
export function spoolLabel(s: SpoolFacts): string {
  const grams = s.gramsLeft != null ? `, ${Math.round(s.gramsLeft)} g` : "";
  const label = `${short(s.name, LABEL_MAX - grams.length)}${grams}`;
  return s.where && label.length + s.where.length + 2 <= LABEL_MAX ? `${label}, ${s.where}` : label;
}

export function questionFor(s: ChangeState, r: Reading): Question | null {
  if (isFinal(s) || s.sending) return null;
  const p = short(s.printer.name, NAME_MAX);
  const a = (id: string, label: string, effect: "say" | "heat" = "say", swatch?: string | null): QuestionAnswer => ({ id: `${s.step}:${s.round}:${id}`, label, effect, ...(swatch ? { swatch } : {}) });
  const stop = a("stop", "Stop");
  const joined = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join(" ") || null;
  const strange = r.live ? strangeCode(s, r) : null;
  const says = strange ? `${p} says ${strange}. Cobblr does not know that one, so it does nothing until it is gone. Look at the printer.` : null;
  const materials = ASKED_MATERIALS.map((m) => a(`material-${m}`, m, "heat"));
  const whichSpool = (): Question => ({
    sentence: s.mode === "record" ? `Filament went into ${p}. Which spool is it? Scan it.` : `What are you loading into ${p}? Scan the spool.`,
    detail: joined(s.note, s.offersNote, says),
    answers: [...s.offers.slice(0, 4).filter((o) => o.id).map((o) => a(`spool-${o.id}`, spoolLabel(o), "say", o.color)), a("not-here", "It is not in Cobblr yet"), stop],
    scan: true, urgency: "whenever", seconds: 12 * HOUR,
  });
  switch (s.step) {
    case "old-material":
      return {
        sentence: `What material is in ${p} now?`,
        detail: joined(s.note, "It decides how hot the nozzle gets before you pull it out.", r.tray?.type ? `The printer is set to ${r.tray.type}, which is a setting and not something it sees.` : null),
        answers: [...materials, stop], scan: false, urgency: "whenever", seconds: 2 * HOUR,
      };
    case "new-material":
      return { sentence: `What material is ${nameOf(s.next, "the new spool")}?`, detail: joined(s.note, "It decides how hot the nozzle gets."), answers: [...materials, stop], scan: false, urgency: "whenever", seconds: 2 * HOUR };
    case "mismatch":
      return {
        sentence: `The next print for ${p} wants ${short(s.waiting ?? "", MATERIAL_MAX)}, and this spool is ${short(s.next?.material ?? "", MATERIAL_MAX)}. Load it anyway?`, detail: joined(s.note, "Nothing has been heated for it."),
        answers: [a("load-anyway", short(`Load ${s.next?.material}`, LABEL_MAX), "heat"), a("another-spool", "Pick another spool", s.out ? "say" : "heat"), stop], scan: false, urgency: "whenever", seconds: 2 * HOUR,
      };
    case "unloading":
      if (says) return { sentence: `${p} shows a code while it unloads.`, detail: says, answers: [stop], scan: false, urgency: "soon", seconds: HOUR };
      return s.next || s.mode !== "change" ? null : whichSpool();
    case "pull":
      return { sentence: `Pull ${nameOf(s.old, "the filament")} out of ${p} now.`, detail: joined(s.note, says, "The nozzle is hot. If nobody pulls it out, the printer cools down and the filament stays in."), answers: [stop], scan: false, urgency: "now", seconds: 10 * MINUTE };
    case "gave-up": {
      if (s.during === "unload") {
        const lead = r.live && r.inHead === 0 ? `${p} stopped waiting. Is the old filament out?` : `${nameOf(s.old, "The old filament")} is still in ${p}. The printer stopped waiting for it.`;
        return { sentence: lead, detail: joined(s.note, says), answers: [a("heat-again", "Heat it and try again", "heat"), a("it-is-out", "It is out"), stop], scan: false, urgency: "soon", seconds: 12 * HOUR };
      }
      return {
        sentence: s.during === "confirm" ? `Did ${nameOf(s.next, "the new filament")} come out of ${p}'s nozzle?` : `${nameOf(s.next, "The new filament")} did not go into ${p}.`,
        detail: joined(s.note, says),
        answers: [...(s.during === "confirm" ? [a("came-out", "It came out")] : []), a("heat-again", "Heat it and try again", "heat"), stop], scan: false, urgency: "soon", seconds: 12 * HOUR,
      };
    }
    case "clearing": {
      if (says) return { sentence: `${p} shows a code.`, detail: says, answers: [stop], scan: false, urgency: "soon", seconds: HOUR };
      if (r.live && r.inHead === 1) return { sentence: `Take the filament out of ${p} again first.`, detail: "The printer still has the last change open, and ends it only while its head is empty. Cobblr says when to push the new one in.", answers: [stop], scan: false, urgency: "soon", seconds: 2 * HOUR };
      if (!s.note && !(s.clearSent && s.held && r.now - s.held.since >= STUCK_OPEN_MS)) return null;
      return { sentence: `${p} still has the last filament change open.`, detail: joined(s.note, "It ignores a new filament until that one ends."), answers: [a("end-it", "Try again"), stop], scan: false, urgency: "soon", seconds: 2 * HOUR };
    }
    case "spool":
      return whichSpool();
    case "insert":
      return { sentence: `Push ${nameOf(s.next, "the new filament")} into ${p} until it stops.`, detail: joined(s.note, says, "The printer feels it, heats up and pulls it in by itself."), answers: [stop], scan: false, urgency: "soon", seconds: 2 * HOUR };
    case "feeding":
      return says ? { sentence: `${p} shows a code while it feeds.`, detail: says, answers: [stop], scan: false, urgency: "soon", seconds: HOUR } : null;
    case "confirm":
      return {
        sentence: `Is ${nameOf(s.next, "the new filament")} coming out of ${p}'s nozzle?`, detail: joined(s.note, says, s.questionSeen ? "The nozzle stays hot until this is answered, for ten minutes at most." : null),
        answers: [a("came-out", "Yes, it comes out"), a("heat-again", "No, feed more", "heat"), stop], scan: false, urgency: "now", seconds: 10 * MINUTE,
      };
    case "recording": {
      if (!s.recording?.failed) return null;
      const printer = s.recording.failed === "printer";
      return {
        sentence: printer ? `${p} did not take the new colour and material.` : `The spools were not written down for ${p}.`,
        detail: joined(s.note, printer ? "The record still shows the old spool." : s.recording.printerDone ? "What is set on the printer is right; the record is not." : null),
        answers: [a("again", "Try again"), ...(printer ? [a("set-by-hand", "I set it on the printer")] : []), stop], scan: false, urgency: "soon", seconds: 12 * HOUR,
      };
    }
    default:
      return null;
  }
}

// ── What the page shows ─────────────────────────────────────────────────

export interface ProgressLine { id: string; label: string; state: "done" | "now" | "next" }

const LINES: ReadonlyArray<{ id: string; label: string; steps: readonly Step[]; modes: readonly Mode[] }> = [
  { id: "check", label: "Check the material", steps: ["old-material", "mismatch"], modes: ["change", "unload"] },
  { id: "unload", label: "Heat up and let go of the old one", steps: ["unloading"], modes: ["change", "unload"] },
  { id: "pull", label: "Pull the old one out", steps: ["pull"], modes: ["change", "unload"] },
  { id: "spool", label: "Say which spool goes in", steps: ["spool", "new-material"], modes: ["change", "load", "record"] },
  { id: "insert", label: "Push the new one in", steps: ["clearing", "insert"], modes: ["change", "load"] },
  { id: "feed", label: "Heat up and pull it in", steps: ["feeding"], modes: ["change", "load"] },
  { id: "confirm", label: "See it come out", steps: ["confirm"], modes: ["change", "load"] },
  { id: "record", label: "Write it down", steps: ["recording"], modes: ["change", "unload", "load", "record"] },
];

/** The steps in order, with the one that stands. */
export function progress(s: ChangeState): ProgressLine[] {
  const lines = LINES.filter((l) => l.modes.includes(s.mode));
  const step: Step = s.step === "gave-up" ? (s.during === "unload" ? "pull" : s.during === "confirm" ? "confirm" : "feeding") : s.step === "mismatch" && s.out ? "spool" : s.step;
  const at = s.step === "recorded" ? lines.length : lines.findIndex((l) => l.steps.includes(step));
  return lines.map((l, i) => ({ id: l.id, label: l.label, state: i < at ? "done" as const : i === at ? "now" as const : "next" as const }));
}
