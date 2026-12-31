// A question for whoever is standing at the machine.
//
// A machine, a module or an assistant asks one sentence with a few answers.
// The same question shows on the kiosk, the phone and the web, is answered
// once, and closes everywhere. Its words and picture come from the caller and
// are only ever shown as text and as a picture.

/** How long it can wait: `now` is a hot nozzle, `soon` holds a machine up,
 *  `whenever` holds nobody up. */
export type RoomQuestionUrgency = "now" | "soon" | "whenever";

/** What an answer sets off, for the owner's choice of what a kiosk may give:
 *  `say` only reports what a person sees, `heat` warms or feeds, `start`
 *  begins a job. */
export type RoomAnswerEffect = "say" | "heat" | "start";

export interface RoomAnswer {
  /** Unique in its question; what the asker gets back. */
  id: string;
  label: string;
  effect: RoomAnswerEffect;
  /** A colour to show on the button, "#rrggbb". */
  swatch?: string | null;
}

export interface RoomQuestionInput {
  orgId: string;
  /** One open question per key: asking again with it replaces the words and
   *  answers of the one that stands, never adds a second. */
  key: string;
  /** Who asks: "digifab:filament-change", "assistant". */
  source: string;
  /** The record it is about, a machine as a rule. */
  subject?: { kind: string; id: string; name: string } | null;
  sentence: string;
  /** A second line, for what to do or what goes wrong if nobody answers. */
  detail?: string | null;
  answers: readonly RoomAnswer[];
  /** Offer the camera or a plugged-in scanner; what it reads comes back as
   *  `scanned`. */
  scan?: "filament-spool" | null;
  imageFileId?: string | null;
  urgency: RoomQuestionUrgency;
  /** When it stops being worth asking. */
  expiresAt: Date;
}

export type RoomQuestionOutcome =
  | { state: "answered"; answerId: string | null; scanned: string | null; by: { userId: string | null; name: string }; at: string }
  | { state: "expired" | "withdrawn"; at: string };

export interface OpenRoomQuestion extends Omit<RoomQuestionInput, "expiresAt"> {
  id: string;
  askedAt: string;
  expiresAt: string;
}

export interface PlatformRoomQuestions {
  ask(q: RoomQuestionInput): Promise<{ id: string }>;
  /** The machine no longer has the question. A key with none open is fine. */
  withdraw(orgId: string, key: string): Promise<void>;
  open(orgId: string): Promise<OpenRoomQuestion[]>;
  /** Heard once per question, whichever way it ended. Registered by source at
   *  module load; a handler that throws is tried again. */
  onOutcome(source: string, handler: (q: OpenRoomQuestion, outcome: RoomQuestionOutcome) => Promise<void>): void;
}
