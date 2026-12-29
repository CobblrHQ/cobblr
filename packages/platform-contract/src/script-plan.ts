// The changes a script asked for, written down as a plan and agreed later. A
// script changes nothing itself: each call it makes to a write tool becomes one
// line here. One shape and one set of words for every door (the chat's card, an
// outside assistant's cobblr_apply_plan), so they cannot say different things
// about the same plan. The server builds and applies it (core-ai script-plan.ts).

/** The most lines one plan may hold, and the most it may weigh as JSON. */
export const PLAN_LINES_MAX = 50;
export const PLAN_CHARS_MAX = 200_000;
/** How long a plan can be agreed to. A day, like any other question an
 *  assistant leaves for a person. */
export const PLAN_KEPT_HOURS = 24;

/** One change as the script asked for it. */
export interface PlannedCall {
  line: number;
  tool: string;
  args: Record<string, unknown>;
  /** The step open when it was asked for. */
  heading: string | null;
  /** The first line of the create_records call this record came from. */
  batch?: number;
}

/** Whether a line was tried before anyone agreed to it. Only an action can
 *  be; a refused line is never run and says why. */
export type PlanCheck = { state: "checked" } | { state: "not-checked"; why: string } | { state: "refused"; why: string };

export interface PlanLine {
  line: number;
  heading: string | null;
  tool: string;
  summary: string;
  /** What runs, or null for a refused line. */
  proposal: Record<string, unknown> | null;
  undoable: boolean | null;
  check: PlanCheck;
  /** The earlier lines this one cannot go ahead without. */
  needs: number[];
  /** The records it changes, each with a fingerprint of how it stood when the
   *  plan was made; null for one the plan itself makes. */
  on?: Array<{ kind: string; id: string; seen: string | null }>;
}

export interface ScriptPlan {
  kind: "plan";
  from: "script";
  /** Where it is agreed: by the person on a card, or by the assistant that
   *  made it, held to its own connection. Never the other's. */
  door: "chat" | "outside";
  title: string;
  steps: PlanLine[];
  expires_at: string;
}

export type LineState = "done" | "waiting" | "left-out" | "not-done";

export interface LineOutcome {
  line: number;
  heading: string | null;
  summary: string;
  state: LineState;
  /** What it did, or why it did not. */
  said: string;
  ledger_id?: string;
  parts?: Array<{ summary: string; ledger_id: string; undoable: boolean; undo?: { tool: string; args: Record<string, unknown> } }>;
  undoable?: boolean;
  entity?: { kind: string; id?: string; label?: string };
  touched?: Array<{ kind: string; id: string; label: string; href?: string }>;
  destination?: { kind: string; label: string };
  /** How an assistant takes this line back, with the tool it would use. */
  undo?: Array<{ tool: string; args: Record<string, unknown> }>;
}

export function isScriptPlan(v: unknown): v is ScriptPlan {
  const p = v as { kind?: unknown; from?: unknown; steps?: unknown } | null;
  return !!p && typeof p === "object" && p.kind === "plan" && p.from === "script" && Array.isArray(p.steps);
}

/** The id a script is given for a record its plan has not made yet. Used in a
 *  later call, it becomes the real id when the plan is applied. */
export const plannedId = (line: number): string => `plan:${line}`;

/** The line a value stands for, or null when it is an ordinary value. */
export function plannedLineOf(v: unknown): number | null {
  const m = typeof v === "string" ? /^plan:(\d{1,4})$/.exec(v) : null;
  return m ? Number(m[1]) : null;
}

/** Every line named anywhere in a call's arguments. */
export function plannedLinesIn(v: unknown, out = new Set<number>()): Set<number> {
  const line = plannedLineOf(v);
  if (line !== null) out.add(line);
  else if (Array.isArray(v)) for (const x of v) plannedLinesIn(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) plannedLinesIn(x, out);
  return out;
}

/** The same value with each planned id replaced by the real one. */
export function withMadeIds<T>(v: T, made: ReadonlyMap<number, string>): T {
  const line = plannedLineOf(v);
  if (line !== null) return (made.get(line) ?? v) as T;
  if (Array.isArray(v)) return v.map((x) => withMadeIds(x, made)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withMadeIds(x, made)])) as T;
  return v;
}

/** The lines that will not run when these are left out, and why: the ones
 *  left out, the refused ones, and every line that needs one of either. */
export function linesHeldBack(steps: ReadonlyArray<Pick<PlanLine, "line" | "needs" | "check">>, leftOut: ReadonlySet<number>): Map<number, string> {
  const out = new Map<number, string>();
  for (const s of steps) {
    const needed = s.needs.find((n) => out.has(n));
    if (leftOut.has(s.line)) out.set(s.line, "left out");
    else if (s.check.state === "refused") out.set(s.line, s.check.why);
    else if (needed !== undefined) out.set(s.line, `it needs line ${needed}`);
  }
  return out;
}

/** Lines in order, a run of them under one heading together. */
export function underHeadings<T extends { heading: string | null }>(lines: readonly T[]): Array<{ heading: string | null; lines: T[] }> {
  const out: Array<{ heading: string | null; lines: T[] }> = [];
  for (const l of lines) {
    const last = out.at(-1);
    if (last && last.heading === l.heading) last.lines.push(l);
    else out.push({ heading: l.heading, lines: [l] });
  }
  return out;
}

const changes = (n: number): string => `${n} change${n === 1 ? "" : "s"}`;

export function scriptPlanTitle(steps: ReadonlyArray<Pick<PlanLine, "summary" | "check">>): string {
  const can = steps.filter((s) => s.check.state !== "refused");
  if (steps.length === 1) return steps[0]!.summary;
  return can.length === steps.length ? `Make ${changes(steps.length)}` : `Make ${can.length} of ${changes(steps.length)}`;
}

export function checkWords(c: PlanCheck): string {
  if (c.state === "checked") return "checked";
  return c.state === "refused" ? `will not be done: ${c.why}` : `not checked: ${c.why}`;
}

function grouped<T extends { heading: string | null }>(lines: readonly T[], say: (l: T) => string): string {
  return underHeadings(lines)
    .map((g) => [...(g.heading ? [`${g.heading}:`] : []), ...g.lines.map(say)].join("\n"))
    .join("\n");
}

/** A plan as the assistant that made it reads it. */
export function scriptPlanText(plan: ScriptPlan, planId: string | null): string {
  const lines = grouped(plan.steps, (s) => `${s.line}. ${s.summary} (${checkWords(s.check)}${s.needs.length ? `; needs line ${s.needs.join(", ")}` : ""})${s.proposal ? `\n  Details: ${JSON.stringify(s.proposal)}` : ""}`);
  const can = plan.steps.some((s) => s.check.state !== "refused");
  const next = !can
    ? "No line of it can be done, so there is nothing to agree to."
    : plan.door === "chat"
      ? "It is shown to the person as a card: they agree to it, or leave lines out. Say in one sentence what it will do; do not make these changes again."
      : `Tell the person what it will do. When they agree, call cobblr_apply_plan with plan "${planId}" (and leave_out for any line they do not want). It can be used once, until ${plan.expires_at}.`;
  return `The script's changes are a plan. Nothing has been changed.\n${lines}\n${next}`;
}

const STATE_WORDS: Record<LineState, string> = { done: "done", waiting: "waiting for the person", "left-out": "left out", "not-done": "not done" };

/** "3 of 5 changes made. 1 left out, 1 not done." */
export function outcomeHeadline(lines: readonly LineOutcome[]): string {
  const n = (s: LineState) => lines.filter((l) => l.state === s).length;
  const rest = [n("waiting") ? `${n("waiting")} waiting for a person` : "", n("left-out") ? `${n("left-out")} left out` : "", n("not-done") ? `${n("not-done")} not done` : ""].filter(Boolean);
  const done = n("done");
  const head = done === 0 ? "Nothing was changed." : done === lines.length ? `${done === 1 ? "The change was" : `All ${changes(done)} were`} made.` : `${done} of ${changes(lines.length)} ${done === 1 ? "was" : "were"} made.`;
  return rest.length ? `${head} ${rest.join(", ")}.` : head;
}

/** What became of a plan, line by line. `withUndo` for the assistant that
 *  applied it: a person has an Undo on each line instead. */
export function outcomeText(lines: readonly LineOutcome[], withUndo = false): string {
  const say = (l: LineOutcome) =>
    `${l.line}. ${l.summary}: ${STATE_WORDS[l.state]}${l.said ? `. ${l.said}` : ""}${withUndo && l.undo?.length ? ` To undo: ${l.undo.map((u) => `cobblr_${u.tool} ${JSON.stringify(u.args)}`).join(", then ")}` : ""}${l.parts?.map((part) => `\n  ${part.summary}${withUndo && part.undo ? ` To undo: cobblr_${part.undo.tool} ${JSON.stringify(part.undo.args)}` : ""}`).join("") ?? ""}`;
  return `${outcomeHeadline(lines)}\n${grouped(lines, say)}`;
}
