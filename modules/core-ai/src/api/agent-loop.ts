// The chat agent loop — PURE. The model is injected as `callModel`, tool
// execution as `executeRead` / optional `executeWrite`, so the loop's real
// behavior is unit-tested without a provider.
//
// One user turn runs ONE loop:
//   call the model with tools →
//     no tool_calls → final reply (the legacy JSON-move parse happens upstream)
//     read calls    → execute NOW (caller's permissions), append results, loop
//     write calls   → two modes:
//       ASK  (no executeWrite): STOP; hand the write calls back as proposals
//            for the user-confirm gate. Writes NEVER run inside the loop.
//       AUTO (executeWrite provided): each write is offered to executeWrite —
//            applied (ledgered + undoable upstream) → its result feeds back and
//            the loop CONTINUES (true multi-step); returns null → that call
//            still must propose (e.g. actions — irreversible side effects — or
//            the per-turn write cap), and the loop stops with the remainder.
//
// Applied writes are reported on the outcome either way, so the UI can render
// "✓ done — Undo" cards. Read results are clamped so a big list can't blow the
// prompt; the round cap keeps a confused model from ping-ponging forever.

import { claimedAfterHandBack, endsHonestly, leftOffTheCard, claimedWhilePlanned, claimedWithNoWrite, namedInside } from "./reported-truthfully.js";
import { relayedReply, type RelayedWrites } from "./relayed-writes.js";
import { yesNoAgrees } from "./yes-no-agrees.js";
import { figureHandBack, figuresIn, scriptGrounds } from "./figures-from-tools.js";
import { resultBudgetFor } from "@cobblr/workspace-tools";
import type { ToolCall, ChatTurn } from "../providers/tool-wire.js";
import { scrubIds, namesFromToolResults } from "./scrub-ids.js";
import { stripStageDirections } from "./stage-directions.js";
import { actionToolCall } from "./action-tool-call.js";

import { countOf } from "@cobblr/platform-contract/plural";
import type { RunRecord } from "@cobblr/platform-contract/run-record";
import { saidWithChanges } from "./what-changed.js";
export interface LoopModelResult {
  content: string;
  tool_calls?: ToolCall[];
}

export interface AppliedWrite {
  call: ToolCall;
  /** What executeWrite returned (the ledger row summary — id, label, undo). */
  result: unknown;
}

/** A write of this turn that did not happen: refused by the workspace,
 *  thrown, or handed back as written. Kept until the same write succeeds
 *  later in the turn, so the answer can never claim it (#5067). */
export interface FailedWrite {
  call: ToolCall;
  error: string;
}

/** Two writes are the same step when the same tool did the same kind of
 *  thing: an action is told apart by its id, everything else by its name. */
export function writeKey(call: ToolCall): string {
  const action = (call.args as { action_id?: unknown }).action_id;
  return typeof action === "string" ? `${call.name}:${action}` : call.name;
}

/** What a script does while it runs (code-mode's RunEvent). `result` is the
 *  tool's own answer, as the script was given it. */
export type ScriptEvent =
  | { t: "step"; heading: string | null }
  | { t: "call"; id: number; tool: string; args: Record<string, unknown>; text: string }
  | { t: "result"; id: number; tool: string; args: Record<string, unknown>; text: string; ok: boolean; planned?: true; why?: string; result: unknown };

/** A code-mode tool's answer: text the model reads as it is, and for a script
 *  that ran, the record of what it did. */
export interface ScriptAnswer {
  text: string;
  isError: boolean;
  record?: RunRecord;
  /** The script asked for changes, and they wait on a card. */
  planned?: boolean;
  /** The changes it asked for that Auto has already made. */
  applied?: AppliedWrite[];
}

export interface ScriptInside {
  callsLeft: number;
  tell(ev: ScriptEvent): void;
  mayApplyWrites(calls: ToolCall[]): boolean;
}

export interface AgentLoopDeps {
  actionIds?: readonly string[];
  /** One model call over the CURRENT transcript (system+tools ride outside). */
  callModel(turns: ChatTurn[]): Promise<LoopModelResult>;
  /** Execute one READ tool; returns a JSON-stringifiable result. */
  executeRead(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** Code mode, where this chat has it: cobblr_run and cobblr_types. A call a
   *  script makes counts as a read the turn made, in the budget and in every
   *  guard on the reply. */
  codeMode?: {
    has(name: string): boolean;
    run(name: string, args: Record<string, unknown>, inside: ScriptInside): Promise<ScriptAnswer>;
  };
  /** Is this tool a write (proposal/auto-apply) rather than an auto-run read? */
  isWrite(name: string): boolean;
  /** AUTO mode only: apply one write NOW (ledgered upstream) and return its
   *  result, or null when this call must still be proposed (actions, caps). */
  executeWrite?(call: ToolCall): Promise<unknown | null>;
  maxRounds?: number;
  /** Per-result clamp, chars of JSON. */
  maxResultChars?: number;
  /** A write call that cannot be proposed as written - an action invoked
   *  without the arguments it takes - is bounced back to the model as a tool
   *  error and the loop continues, instead of ending the turn with a
   *  proposal that would run on nothing. Return the message to bounce with,
   *  or null to let the call through. The nightly bench found the model
   *  picking the right action and dropping its arguments four times in one
   *  run (2026-09-03); this is the platform's answer, not a longer prompt. */
  validateWrite?(call: ToolCall, seenNames: ReadonlyMap<string, string>): Promise<string | null> | string | null;
  /** The turn applied writes and the answer describes them. Return a message
   *  to hand back when the description does not match what actually ran - a
   *  turn that only created things cannot say it moved them. Given the tool
   *  names that were applied, in order. See reported-truthfully.ts. */
  reportCheck?(userText: string, reply: string, appliedTools: string[]): string | null;
  /** A plain answer, given without a single read, to a question that named
   *  something this workspace could hold. Return the message to hand back;
   *  the model then either looks it up or says what it is basing the answer
   *  on. Fires at most once a turn, and only while nothing has been read - a
   *  model that looked and then answered has grounded itself. See
   *  groundless-answer.ts for why this is a guard and not a prompt line. */
  groundingNudge?(userText: string, reply: string): string | null;
  /** The mirror of it: an INSTRUCTION answered in prose after the model went
   *  looking, naming the very action that would have done it. Handed back once
   *  so it can run the thing it found. See act-dont-describe.ts. */
  actNudge?(userText: string, reply: string, reads: string[]): Promise<string | null> | string | null;
  /** A QUESTION answered "none" after reads that never looked across every
   *  kind. Handed back once naming the cross-kind search, so a no about a
   *  person's own things is never given from one list. See
   *  none-from-one-list.ts. */
  absenceNudge?(userText: string, reply: string, reads: string[]): string | null;
  /** What the model was told outside the turns (the system prompt): a figure
   *  in it (today's date, a page's count) is one the model was given. Every
   *  figure in an answer must be in this, the turns or a tool result, or the
   *  answer is handed back once. See figures-from-tools.ts. */
  figuresKnown?: string;
  /** Whether this chat has read tools to count with; the hand-back for a
   *  figure nothing gave says to read it, or to leave it out. Default true. */
  canRead?: boolean;
  /** The writes of one round, in the order they can run: a step that makes
   *  something (a list) before a step that names it. Optional; the model's
   *  order otherwise (#5067). */
  orderWrites?(calls: ToolCall[]): ToolCall[];
  /** After a write succeeds: should this earlier failed write run again now?
   *  "no list called Mugs" is worth one more go once Mugs is made (#5067). */
  retryAfter?(failed: FailedWrite, made: AppliedWrite): boolean;
  /** What an assistant on the relay offered or applied during this turn. Its
   *  writes never come back as tool calls, so without this the loop takes a
   *  turn that made its change for one that made none, and asks for it again.
   *  See relayed-writes.ts. */
  relayedWrites?(): Promise<RelayedWrites>;
  /** Progress, as it happens. Optional so every existing caller and test is
   *  unchanged; the chat route passes one to feed the persisted turn log, which
   *  is what lets a widget show "reading your locations…" instead of nothing
   *  for the whole turn. Never awaited on the hot path for the model. */
  onEvent?(ev: AgentLoopEvent): void | Promise<void>;
}

export type AgentLoopEvent =
  | { kind: "thinking"; round: number }
  | { kind: "tool"; name: string; args: Record<string, unknown>; write: boolean }
  /** `handed_back`: a write sent back to the model to settle before any
   *  card (a missing argument, a value its field cannot take). Its summary is
   *  written for the model, and nothing failed: the person is shown neither
   *  (#9516). */
  | { kind: "tool-result"; name: string; ok: boolean; summary: string; handed_back?: true; run?: RunRecord }
  /** Inside a script: a heading for the calls after it, and each call by its
   *  number in the run. Its arguments stay out of the log: the script itself
   *  is there to open. */
  | { kind: "step"; name: string; heading: string | null }
  | { kind: "tool"; name: string; call: number; text: string; write: false }
  | { kind: "tool-result"; name: string; call: number; text: string; ok: boolean; summary: string; planned?: true; handed_back?: undefined }
  | { kind: "applied"; name: string; summary: string }
  | { kind: "text-delta"; text: string };

/** What the loop says when the rounds run out: one final call, no tools. */
export const ROUND_CAP_NUDGE = "(You've used the maximum number of tool rounds. Answer the user now with what you've learned: no more tool calls.)";

export type AgentLoopOutcome =
  /** `stopped`: the model call that failed after this turn had already
   *  changed something. The changes are kept and reported, never lost with
   *  the error (stopped-part-way.ts). */
  | { kind: "reply"; text: string; applied: AppliedWrite[]; failed?: FailedWrite[]; stopped?: unknown }
  | { kind: "writes"; calls: ToolCall[]; text: string; applied: AppliedWrite[]; failed?: FailedWrite[] };

/** Exported for the bench: it runs the same loop shape against the same
 *  reads, so its cap and clamp are these and not a copy. */
export const DEFAULT_MAX_ROUNDS = 5;

// A turn can never run away (#4115). A model answered "done" by the write it
// just made can make it again, round after round, and at Auto each one
// applied: "add 5 runaway bolts" made five. One that asks for sixty reads in
// a breath, every round, ran three hundred. So a call the turn already made
// is answered with what it got the first time and not run again, reads have
// a budget per turn, and a turn stopped by either ends on words the code
// writes, with what it changed (what-changed.ts).
export const MAX_READS_PER_TURN = 40;
const STOPPED = {
  repeat: "I stopped there: the next step was one I had already taken, and taking it again would only have repeated it.",
} as const;

function canonicalArgs(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalArgs);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, canonicalArgs((v as Record<string, unknown>)[k])]));
  return v;
}
const COUNT_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12, twenty: 20 };

function valuesIn(v: unknown, out = new Set<number>()): Set<number> {
  // "Take 12 off" is one change of -12, not twelve of them.
  if (typeof v === "number") out.add(Math.abs(v));
  else if (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v.trim())) out.add(Math.abs(Number(v)));
  else if (Array.isArray(v)) for (const x of v) valuesIn(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) valuesIn(x, out);
  return out;
}

/** How many of one change, alike in every argument, the person asked for in
 *  one go: "three brackets called Bracket" is three. A number the change
 *  itself carries ("2 doubled washers" with qty 2) is how many of the thing,
 *  not how many records, and does not count. One when nothing says more. */
export function alikeAskedFor(message: string, call: ToolCall): number {
  const own = valuesIn(call.args ?? {});
  let most = 1;
  for (const m of message.toLowerCase().matchAll(/\b(\d+|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|twenty)\b/g)) {
    const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : COUNT_WORDS[m[1]!]!;
    if (!own.has(n) && n > most && n <= 50) most = n;
  }
  return most;
}

/** The same tool with the same arguments is the same call. */
export const callKey = (call: ToolCall): string => `${call.name}\u0000${JSON.stringify(canonicalArgs(call.args ?? {}))}`;
// 4000 held about nine of fourteen seeded machines; a real record carries
// more text than a seed. 12000 chars is roughly 3k tokens against a system
// prompt that already costs ~15k, and a list is trimmed by whole records
// with the truth first either way (clampJson).
export const DEFAULT_MAX_RESULT_CHARS = 12000;

/**
 * Fit a tool result into the model's budget WITHOUT lying about what it holds.
 *
 * The old clamp cut the JSON string at maxChars, mid-array, and appended
 * "…[truncated]". For a list, that put the truncation notice at the END —
 * the one place the model does not read carefully — and it put any `note`
 * ("showing the first 20, there may be more") after the cut, so it was gone.
 * Asked which printer model she had the most of, a workspace with eight
 * RailCores and three Cubes was told "Cube": the model saw the handful of
 * records that fit in 4000 chars and answered as if they were the whole set.
 * "How many Bambus?" — "None." (2026-08-27, reproduced).
 *
 * So a result with an `items` array is trimmed by WHOLE items, and the truth
 * about the trim goes FIRST: how many are shown of how many there are, and
 * that counting or concluding "none" from this is not allowed. Anything else
 * falls back to the string cut, but with the notice at the front.
 */
export function clampJson(value: unknown, maxChars: number): string {
  const str = (v: unknown): string => {
    try {
      return JSON.stringify(v) ?? "null";
    } catch {
      return String(v);
    }
  };
  const whole = str(value);
  if (whole.length <= maxChars) return whole;

  const data = (value as { data?: unknown } | null)?.data;
  const holder = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const items = holder && Array.isArray(holder.items) ? (holder.items as unknown[]) : null;
  if (holder && items && items.length > 0) {
    const total = typeof holder.total === "number" ? holder.total : items.length;
    // Keep dropping whole items from the end until it fits, then say so at
    // the top, where the model reads first.
    let keep = items.length;
    let out = "";
    while (keep > 0) {
      const partial = {
        ok: (value as { ok?: unknown }).ok,
        PARTIAL: `showing ${keep} of ${countOf(total, "record")}. This is NOT the whole set: do not count, rank, or say "none" from it. Narrow with q, or use count_records for totals by field.`,
        data: { ...holder, items: items.slice(0, keep), shown: keep, total },
      };
      out = str(partial);
      if (out.length <= maxChars) return out;
      keep = Math.floor(keep * 0.7);
    }
  }
  // Not a list (or a list too big for even one record): a string cut, with
  // the truncated notice FIRST and the budget honoured whatever it is.
  const head = `{"PARTIAL":"truncated ${whole.length} to ${maxChars} chars; incomplete, do not count from it","cut":`;
  // The cut is a JSON string, so every quote and backslash in it costs a
  // second character. Shrink until the whole line fits the budget; comparing
  // the escaped cut to the raw room instead shrank it by a fifth a round
  // for as long as the text held quotes, which for a tool result is always,
  // down to nothing: list_actions and list_record_kinds reached the model as
  // an empty string in any workspace big enough to matter.
  let room = Math.max(0, maxChars - head.length - 1);
  let cut = JSON.stringify(whole.slice(0, room));
  while (head.length + cut.length + 1 > maxChars && room > 0) {
    room = Math.floor(room * 0.9);
    cut = JSON.stringify(whole.slice(0, room));
  }
  return `${head}${cut}}`;
}

/** executeWrite's contract is "the ledger row summary, or null to propose";
 *  a refusal from the workspace rides the same channel as `ok: false` with
 *  the handler's sentence in `message` (chat-ledger.performWrite). */
function refused(result: unknown): boolean {
  return !!result && typeof result === "object" && (result as { ok?: unknown }).ok === false;
}
function refusalOf(result: unknown): string {
  const r = result as { message?: unknown; error?: unknown };
  const said = typeof r.message === "string" ? r.message : typeof r.error === "string" ? r.error : "";
  return said.trim() || "the workspace declined that write";
}

export async function runAgentLoop(turns: ChatTurn[], deps: AgentLoopDeps): Promise<AgentLoopOutcome> {
  const maxRounds = deps.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const maxChars = deps.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  const transcript: ChatTurn[] = [...turns];
  const applied: AppliedWrite[] = [];
  let failed: FailedWrite[] = [];
  const fail = (call: ToolCall, error: string): void => {
    failed.push({ call, error });
  };
  // Only when there is one: an outcome with nothing failed reads as it always did.
  const withFailed = (): { failed?: FailedWrite[] } => (failed.length ? { failed } : {});
  const succeeded = (call: ToolCall): void => {
    const key = writeKey(call);
    failed = failed.filter((f) => writeKey(f.call) !== key);
  };

  const emit = (ev: AgentLoopEvent): void => {
    if (!deps.onEvent) return;
    // Fire-and-forget: a slow event sink must never slow the turn, and a
    // failing one must never fail it. Both a synchronous throw and a rejected
    // promise are swallowed - `Promise.resolve(fn())` alone lets a sync throw
    // escape, because it happens before there is a promise to catch it on.
    try {
      void Promise.resolve(deps.onEvent(ev)).catch(() => {});
    } catch {
      /* a broken sink is the sink's problem */
    }
  };

  let nudgedForSilence = false;
  // ONE hand-back per turn between the two reply guards. They cannot both
  // apply (one wants nothing read, the other wants something read), but a turn
  // bounced twice for its prose is a turn that argues with the user.
  let nudgedForReply = false;
  // Checked once, and separately from the reply guards above: whether the
  // answer DESCRIBES the writes correctly is a different question from whether
  // it should have written at all.
  let nudgedForReport = false;
  // Its own once: a count nobody read is a different untruth from a write
  // described wrongly, and a turn can hold both.
  let nudgedForFigures = false;
  // A write handed back this turn already told the model what to do, and
  // the words it says next are its answer to the door: "Bin 4 doesn't exist
  // yet. Would you like me to create it and move the Multimeter there?" is
  // the question the door asked for, not a description instead of acting.
  // Nudged to act, the model re-proposed the create the door had refused
  // and ran out of rounds (2026-09-21, #3255); the ambiguity guard's
  // question met the same nudge the day before (#3154). So after a
  // hand-back the reply guards that want a write stand down.
  let handedBack = false;
  // A script's changes are on a card for the person: asked for, not made. The
  // guards that want a write stand down, and one that says it happened is
  // told what is true.
  let planWaits = false;
  // Every write handed back or held this turn, to say which never reached
  // the card (#9514).
  const notProposed: ToolCall[] = [];
  let readsDone = 0;
  /** What the turn has used of its reads: each read, and each script with
   *  every call it made. */
  let readsSpent = 0;
  /** A script's answer, and the part of it that says something about the
   *  workspace. By its text: call ids repeat across rounds at some providers. */
  const scriptGrounded = new Map<string, string>();
  const groundedTurns = (): ChatTurn[] =>
    scriptGrounded.size === 0
      ? transcript
      : transcript.map((t) => {
          if (t.role === "tool") return scriptGrounded.has(t.content) ? { ...t, content: scriptGrounded.get(t.content)! } : t;
          if (!t.tool_calls?.some((c) => deps.codeMode?.has(c.name))) return t;
          return { ...t, tool_calls: t.tool_calls.map((c) => (deps.codeMode?.has(c.name) ? { ...c, args: {} } : c)) };
        });
  /** One code-mode call, run, shown and counted. */
  const runCodeMode = async (call: ToolCall, alikeThisRound: Map<string, number>): Promise<string> => {
    const read = new Set<number>();
    let made = 0;
    let answer: ScriptAnswer;
    try {
      answer = await deps.codeMode!.run(call.name, call.args ?? {}, {
        callsLeft: Math.max(0, MAX_READS_PER_TURN - readsSpent),
        mayApplyWrites(calls) {
          const counts = new Map(alikeThisRound);
          return calls.every((write) => {
            const key = callKey(write);
            const n = (counts.get(key) ?? 0) + 1;
            counts.set(key, n);
            return !madeEarlier.has(key) && n <= alikeAskedFor(lastUserSaid, write);
          });
        },
        tell(ev) {
          if (ev.t === "step") {
            emit({ kind: "step", name: call.name, heading: ev.heading });
            return;
          }
          const name = ev.tool || "unknown";
          if (ev.t === "call") {
            made++;
            readsSpent++;
            // A change it asks for is a call of the turn, and reads nothing.
            if (!deps.isWrite(name)) {
              readsDone++;
              readNames.push(name);
            }
            emit({ kind: "tool", name, call: ev.id, text: ev.text, write: false });
            return;
          }
          emit({ kind: "tool-result", name, call: ev.id, text: ev.text, ok: ev.ok, summary: (ev.why ?? "").slice(0, 160), ...(ev.planned ? { planned: true as const } : {}) });
          if (ev.planned) return;
          for (const [id, label] of namesFromToolResults([ev.result])) seenNames.set(id, label);
          for (const n of figuresIn(JSON.stringify(ev.result) ?? "")) read.add(n);
        },
      });
    } catch (err) {
      answer = { text: (err as Error)?.message ?? "The script could not run.", isError: true };
    }
    if (!answer.record && !answer.isError) {
      // cobblr_types: a read of its own.
      readsDone++;
      readNames.push(call.name);
    } else {
      const script = typeof call.args?.script === "string" ? call.args.script : "";
      // Two scripts can answer in the same words; what either grounds stays.
      scriptGrounded.set(answer.text, `${scriptGrounded.get(answer.text) ?? ""} ${scriptGrounds(script, answer.text, made, read)}`);
    }
    if (answer.planned) planWaits = true;
    // The run's own result first: it closes the script's step with its record,
    // which an "applied" ahead of it would have closed without.
    emit({ kind: "tool-result", name: call.name, ok: !answer.isError, summary: answer.isError ? answer.text.slice(0, 160) : "", ...(answer.record ? { run: answer.record } : {}) });
    for (const w of answer.applied ?? []) {
      applied.push(w);
      const key = callKey(w.call);
      alikeThisRound.set(key, (alikeThisRound.get(key) ?? 0) + 1);
      succeeded(w.call);
      emit({ kind: "applied", name: w.call.name, summary: clampJson(w.result, 160) });
    }
    return answer.text;
  };
  /** Which read tools ran this turn - the act guard treats "asked what it
   *  could do, then described it" as the same evidence as naming the action. */
  const readNames: string[] = [];
  const lastUserSaid = [...turns].reverse().find((t) => t.role === "user")?.content ?? "";
  // Every id the tools handed back, with what it is called. The answer is
  // scrubbed of ids before it reaches a person (scrub-ids.ts); knowing the
  // names is what lets "(67377d87-…)" become "(Den)" instead of vanishing.
  const seenNames = new Map<string, string>();
  // Every call an EARLIER round made, with what it got. Calls alike in one
  // round still each run: "three shelves called Shelf" is three creates.
  const madeEarlier = new Map<string, string>();
  let stoppedFor: keyof typeof STOPPED | null = null;
  for (let round = 0; round < maxRounds; round++) {
    emit({ kind: "thinking", round });
    let r: LoopModelResult;
    try {
      r = await deps.callModel(transcript);
    } catch (err) {
      // Nothing done yet: the failure is the whole answer. Something done:
      // the failure must not take the record of it along (#4115).
      if (applied.length === 0) throw err;
      return { kind: "reply", text: "", applied, stopped: err, ...withFailed() };
    }
    const calls = (r.tool_calls ?? []).map((call) => actionToolCall(call, deps.actionIds ?? []));

    if (calls.length === 0) {
      // What the person would actually see. A reply that is nothing but a
      // stage direction is empty once the direction is stripped, and an empty
      // reply is handled below, not passed through as a blank bubble.
      const spoken = stripStageDirections(scrubIds(r.content, seenNames));
      // Every hand-back below asks the model again, and an assistant on the
      // relay asked again makes its change again.
      const relayed = await deps.relayedWrites?.();
      if (relayed && relayed.offered + relayed.applied > 0) {
        return { kind: "reply", text: relayedReply(spoken, relayed), applied, ...withFailed() };
      }
      if (spoken.trim()) {
        if (!nudgedForReport && applied.length === 0 && handedBack) {
          const claimed = claimedAfterHandBack(r.content);
          if (claimed) {
            nudgedForReport = true;
            transcript.push({ role: "assistant", content: r.content });
            transcript.push({ role: "user", content: claimed });
            continue;
          }
        }
        if (!nudgedForReport && applied.length === 0 && !handedBack) {
          // No write ran and none was proposed: a tick or an "I've added"
          // is a card the model drew itself (#9508).
          const claimed = planWaits ? claimedWhilePlanned(r.content) : claimedWithNoWrite(r.content);
          if (claimed) {
            nudgedForReport = true;
            transcript.push({ role: "assistant", content: r.content });
            transcript.push({ role: "user", content: claimed });
            continue;
          }
        }
        if (!nudgedForReport && applied.length > 0 && deps.reportCheck) {
          const wrong = deps.reportCheck(lastUserSaid, r.content, applied.map((a) => a.call.name));
          if (wrong) {
            nudgedForReport = true;
            transcript.push({ role: "assistant", content: r.content });
            transcript.push({ role: "user", content: wrong });
            continue;
          }
        }
        if (!nudgedForReply) {
          // Nothing read yet: a question about records is grounded first, and
          // an instruction answered with "that can't be done" is sent to look
          // at what the workspace can do before saying so (#5067).
          const nudge =
            readsDone === 0
              ? (deps.groundingNudge?.(lastUserSaid, r.content) ?? (handedBack || planWaits ? null : ((await deps.actNudge?.(lastUserSaid, r.content, readNames)) ?? null)))
              : handedBack || planWaits
                ? null
                : ((await deps.actNudge?.(lastUserSaid, r.content, readNames)) ??
                  deps.absenceNudge?.(lastUserSaid, r.content, readNames) ??
                  null);
          if (nudge) {
            nudgedForReply = true;
            transcript.push({ role: "assistant", content: r.content });
            transcript.push({ role: "user", content: nudge });
            continue;
          }
        }
        if (!nudgedForFigures) {
          // A count, total or amount the answer gives has to be one the turn
          // was given: by a tool, by the person, or by the prompt (#4115).
          const figure = figureHandBack({ answer: spoken, question: lastUserSaid, turns: groundedTurns(), reads: readsDone, applied: applied.length, known: deps.figuresKnown, canRead: deps.canRead });
          if (figure) {
            nudgedForFigures = true;
            transcript.push({ role: "assistant", content: r.content });
            transcript.push({ role: "user", content: figure });
            continue;
          }
        }
        return { kind: "reply", text: endsHonestly(yesNoAgrees(lastUserSaid, spoken), handedBack, applied.length), applied, ...withFailed() };
      }
      // No tool calls AND no words. Two different models arrive here for two
      // opposite reasons, and the nudge has to serve both:
      //
      //   a broken CALL — the model tried to call a tool, malformed it, and the
      //   provider stripped it (gemini-3.1-flash-lite returns finish_reason
      //   "MALFORMED_FUNCTION_CALL" this way on 3 of 9 runs);
      //
      //   a silent THINK — a local reasoning model spends its turn reasoning and
      //   emits an empty final message with done_reason "stop" (qwen3:14b, on a
      //   request to run an action, measured 2026-08-25: 900 chars of thinking,
      //   zero content, no call).
      //
      // Either way the user sees a blank bubble. The nudge used to say "Do not
      // call a tool this time", which is right for the first and exactly wrong
      // for the second: it tells a model that went quiet mid-action to describe
      // the action instead of doing it. So it asks for either, and names both.
      if (!nudgedForSilence) {
        nudgedForSilence = true;
        transcript.push({
          role: "user",
          content:
            "(Your last message arrived empty — the user saw nothing. If you were part-way through " +
            "running something, call the tool now. Otherwise answer in plain words.)",
        });
        continue;
      }
      return {
        kind: "reply",
        text: "Sorry, I couldn't get that answer out. Try asking me again, or in a different way.",
        applied,
        ...withFailed(),
      };
    }

    const pendingProposals: ToolCall[] = [];
    const turnResults: Array<{ call: ToolCall; text: string }> = [];
    // A write of this round that was handed back or refused. The model
    // planned the round as one thing; if part of it was refused, the rest is
    // not the plan it made and is not shown as if it were.
    let writeFailedThisRound = false;
    const ordered = deps.orderWrites ? deps.orderWrites(calls) : calls;

    let repeats = 0;
    let repeatedAWrite = false;
    const alikeThisRound = new Map<string, number>();
    let outOfReads = false;
    for (const call of ordered) {
      // A change alike in every argument, more times in this round than the
      // person asked for: the rest are the first one again (#4115).
      const key = callKey(call);
      if (deps.isWrite(call.name)) {
        const n = (alikeThisRound.get(key) ?? 0) + 1;
        alikeThisRound.set(key, n);
        const first = turnResults.find((tr) => callKey(tr.call) === key) ?? applied.find((w) => callKey(w.call) === key);
        if (n > alikeAskedFor(lastUserSaid, call) && first) {
          repeats++;
          repeatedAWrite = true;
          emit({ kind: "tool-result", name: call.name, ok: true, summary: "the same change, already made in this step", handed_back: true });
          turnResults.push({ call, text: clampJson({ ok: true, already_done: true, note: "This exact change was already made in this same step, so it was not made again. Make a change once unless the person asked for that many.", earlier: "text" in first ? first.text : first.result }, maxChars) });
          continue;
        }
      }
      const before = madeEarlier.get(key);
      if (before !== undefined) {
        // Made already this turn: what it got then, never run again.
        repeats++;
        if (deps.isWrite(call.name)) repeatedAWrite = true;
        const note = deps.isWrite(call.name)
          ? "This exact change was already made earlier in this turn, so it was not made again. Do not repeat it; answer the person now."
          : "You already read exactly this earlier in this turn; its result is below. Do not ask for it again; answer the person now.";
        let earlier: unknown = before;
        try {
          earlier = JSON.parse(before);
        } catch {
          /* a clamped result stays text */
        }
        emit({ kind: "tool-result", name: call.name, ok: true, summary: "already done earlier in this turn", handed_back: true });
        const text = clampJson({ ok: true, already_done: true, note, earlier }, maxChars);
        if (scriptGrounded.has(before)) scriptGrounded.set(text, "");
        turnResults.push({ call, text });
        continue;
      }
      if (!deps.isWrite(call.name) && readsSpent >= MAX_READS_PER_TURN) {
        outOfReads = true;
        turnResults.push({ call, text: clampJson({ ok: false, error: "This turn has used all the reads it may make. Answer the person now with what you have." }, maxChars) });
        continue;
      }
      if (!deps.isWrite(call.name)) {
        readsSpent++;
        if (deps.codeMode?.has(call.name)) {
          emit({ kind: "tool", name: call.name, args: call.args, write: false });
          turnResults.push({ call, text: await runCodeMode(call, alikeThisRound) });
          continue;
        }
        // Read — always executes.
        emit({ kind: "tool", name: call.name, args: call.args, write: false });
        let resultText: string;
        let ok = true;
        try {
          // A menu the model chooses from arrives whole (wholeResult): trimming
          // the action index dropped actions that exist.
          resultText = clampJson(await deps.executeRead(call.name, call.args), resultBudgetFor(call.name, maxChars));
        } catch (err) {
          ok = false;
          resultText = clampJson({ ok: false, error: (err as Error)?.message ?? "tool failed" }, maxChars);
        }
        emit({ kind: "tool-result", name: call.name, ok, summary: resultText.slice(0, 160) });
        readsDone++;
        readNames.push(call.name);
        turnResults.push({ call, text: resultText });
        try {
          for (const [id, label] of namesFromToolResults([JSON.parse(resultText)])) seenNames.set(id, label);
        } catch {
          /* a clamped/truncated result is not parseable — no names, no harm */
        }
        continue;
      }
      // Write - first, is it a call that could ever be carried out as written?
      if (deps.validateWrite) {
        let bounce: string | null = null;
        try {
          bounce = await deps.validateWrite(call, seenNames);
        } catch {
          bounce = null;
        }
        if (bounce) {
          handedBack = true;
          writeFailedThisRound = true;
          notProposed.push(call);
          // Handed back before it ran (which one? which arguments?): the turn
          // goes on to settle it, often with a question for the person, so it
          // is a step they see but not a write that failed.
          emit({ kind: "tool-result", name: call.name, ok: false, summary: bounce.slice(0, 160), handed_back: true });
          turnResults.push({ call, text: clampJson({ ok: false, error: bounce }, maxChars) });
          continue;
        }
      }
      // Write — auto-apply when allowed, else queue as a proposal.
      if (deps.executeWrite) {
        emit({ kind: "tool", name: call.name, args: call.args, write: true });
        let result: unknown | null = null;
        try {
          result = await deps.executeWrite(call);
        } catch (err) {
          // A failed auto-write feeds the error back like a read failure — the
          // model can react (retry differently / tell the user) — never a
          // half-recorded proposal.
          const error = (err as Error)?.message ?? "write failed";
          writeFailedThisRound = true;
          emit({ kind: "tool-result", name: call.name, ok: false, summary: error.slice(0, 160) });
          fail(call, error);
          turnResults.push({ call, text: clampJson({ ok: false, error }, maxChars) });
          continue;
        }
        if (result !== null) {
          // A write the workspace REFUSED comes back as a result too - the
          // action handler's own sentence, ok:false - and it is not a write
          // that happened. Recorded as applied, the panel drew "entity_kind
          // and field are required" as a finished step. It goes back to the
          // model as a failed tool result, like a write that threw.
          if (refused(result)) {
            writeFailedThisRound = true;
            emit({ kind: "tool-result", name: call.name, ok: false, summary: refusalOf(result).slice(0, 160) });
            fail(call, refusalOf(result));
            turnResults.push({ call, text: clampJson({ ok: false, error: refusalOf(result) }, maxChars) });
            continue;
          }
          const made: AppliedWrite = { call, result };
          applied.push(made);
          succeeded(call);
          emit({ kind: "applied", name: call.name, summary: clampJson(result, 160) });
          // A step that failed earlier only because this one had not run yet
          // ("no list called Mugs" before Mugs was made) runs again now, once.
          // Its outcome rides on THIS call's result, so the model reads that
          // the filing is done and does not file the same things again.
          const retried: Array<{ step: string; ok: boolean; result: unknown }> = [];
          for (const f of deps.retryAfter ? failed.filter((x) => deps.retryAfter!(x, made)) : []) {
            emit({ kind: "tool", name: f.call.name, args: f.call.args, write: true });
            let again: unknown = null;
            try {
              again = await deps.executeWrite(f.call);
            } catch (err) {
              again = { ok: false, error: (err as Error)?.message ?? "write failed" };
            }
            if (again !== null && !refused(again)) {
              applied.push({ call: f.call, result: again });
              succeeded(f.call);
              emit({ kind: "applied", name: f.call.name, summary: clampJson(again, 160) });
              retried.push({ step: f.call.name, ok: true, result: again });
            } else {
              const error = again === null ? "it still needs a confirm" : refusalOf(again);
              emit({ kind: "tool-result", name: f.call.name, ok: false, summary: error.slice(0, 160) });
              failed = failed.map((x) => (x === f ? { call: f.call, error } : x));
              retried.push({ step: f.call.name, ok: false, result: error });
            }
          }
          turnResults.push({
            call,
            text: clampJson(retried.length ? { result, also_done_now: retried } : result, maxChars),
          });
          continue;
        }
      }
      pendingProposals.push(call);
    }
    for (const tr of turnResults) if (!madeEarlier.has(callKey(tr.call))) madeEarlier.set(callKey(tr.call), tr.text);
    for (const w of applied) if (!madeEarlier.has(callKey(w.call))) madeEarlier.set(callKey(w.call), clampJson(w.result, maxChars));
    // Nothing new asked for: a repeated change ends the turn on the code's
    // words (the model's next ones described the change it kept making); a
    // repeated read, or reads spent, goes to the one last call that answers
    // with what was read.
    if (pendingProposals.length === 0 && repeats > 0 && repeats === calls.length && repeatedAWrite) {
      stoppedFor = "repeat";
      break;
    }
    if (pendingProposals.length === 0 && (outOfReads || (repeats > 0 && repeats === calls.length))) {
      transcript.push({ role: "assistant", content: r.content, tool_calls: calls });
      for (const tr of turnResults) transcript.push({ role: "tool", content: tr.text, tool_call_id: tr.call.id });
      break;
    }

    if (pendingProposals.length > 0 && writeFailedThisRound) {
      // "Yes please" to "make Bin 4 and move the Multimeter in?" came back as
      // two calls in one round: create Bin 4 (handed back, its kind was
      // "bin") and place the Multimeter in container "(will be created)".
      // The create's hand-back went nowhere, since the turn ended on the
      // proposal, and the person confirmed a card that put the thing in a
      // container that did not exist (2026-09-21, #3255). A round the model
      // planned as one thing is not shown in part: every result goes back,
      // the held proposals told why, and the model plans the round again.
      transcript.push({ role: "assistant", content: r.content, tool_calls: calls });
      for (const tr of turnResults) transcript.push({ role: "tool", content: tr.text, tool_call_id: tr.call.id });
      for (const call of pendingProposals) {
        notProposed.push(call);
        const held = "Not proposed: another write in this round was handed back (its result is beside this one). Settle that first, then propose again, all of it, in the order it has to happen; if a later step needs the result of an earlier one, the earlier one has to be confirmed by the person before you can propose the later one, so say so and propose only the first.";
        emit({ kind: "tool-result", name: call.name, ok: false, summary: held.slice(0, 160), handed_back: true });
        transcript.push({ role: "tool", content: clampJson({ ok: false, error: held }, maxChars), tool_call_id: call.id });
      }
      continue;
    }
    if (pendingProposals.length > 0) {
      // Some write(s) still need the confirm gate — stop here. Anything already
      // applied this turn is reported alongside.
      // "Make Shop with a Workbench, Shelf A, Shelf B and a Parts drawer
      // inside": the four were handed back, the model was told to propose
      // only the first and say so, and it proposed Shop alone with nothing
      // said (#9514). What it asked to make and the card does not carry is
      // named under the card, whatever the model says.
      const left = leftOffTheCard(notProposed, pendingProposals, namedInside(lastUserSaid));
      const text = left.length ? `${r.content.trim() ? `${r.content.trim()}\n\n` : ""}${left.length === 1 ? `Not on this card: ${left[0]}. Nothing was made for it yet; ask for it again once this is confirmed.` : `Not on this card: ${left.join(", ")}. Nothing was made for them yet; ask for them again once this is confirmed.`}` : r.content;
      return { kind: "writes", calls: pendingProposals, text, applied, ...withFailed() };
    }

    // Everything executed — feed the results back and continue the loop.
    transcript.push({ role: "assistant", content: r.content, tool_calls: calls });
    for (const tr of turnResults) {
      transcript.push({ role: "tool", content: tr.text, tool_call_id: tr.call.id });
    }
  }

  // Stopped by a bound: the words are the code's, and say what was kept.
  if (stoppedFor) return { kind: "reply", text: saidWithChanges(STOPPED[stoppedFor], applied.length, { failed: true }), applied, ...withFailed() };

  // Round cap: the model kept going without concluding. Ask it to answer
  // with what it has — one final call with tools implicitly exhausted.
  transcript.push({
    role: "user",
    content:
      ROUND_CAP_NUDGE,
  });
  let last: LoopModelResult;
  try {
    last = await deps.callModel(transcript);
  } catch (err) {
    if (applied.length === 0) throw err;
    return { kind: "reply", text: "", applied, stopped: err, ...withFailed() };
  }
  const said = stripStageDirections(scrubIds(last.content ?? "", seenNames)).trim();
  // The cap's final call can come back with no words at all (another tool
  // call, or nothing): the person still gets a sentence that says what
  // happened, never a blank bubble.
  return {
    kind: "reply",
    text: said ? endsHonestly(yesNoAgrees(lastUserSaid, said), handedBack, applied.length) : "I couldn't finish that one: I ran out of steps before reaching an answer. Try asking again, or in a different way.",
    applied,
    ...withFailed(),
  };
}
