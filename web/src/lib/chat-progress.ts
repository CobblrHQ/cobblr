// What Cobb is actually doing, in words, while you wait.
//
// The panel used to show one replaced line, so a ninety-second turn read as the
// word "Thinking" for a minute and a half: every step that would have explained
// the wait scrolled past invisibly, and the least informative one was the one
// left on screen. The events carried the tool's ARGUMENTS all along; nobody was
// reading them.
//
// "Reading: list records" is the shape of the call. "Reading your locations" is
// what somebody wanted to know.

import { foldAlike, type RunCall, type RunRecord } from "@cobblr/platform-contract/run-record";
import { describeTool } from "@cobblr/platform-contract/tool-words";

// The words are shared with every other door an assistant comes through.
export { describeTool };

/** A call inside a script, as shown: the record's own once it has finished,
 *  and one still running while it has not. */
export interface ShownCall extends Omit<RunCall, "state"> {
  state: RunCall["state"] | "doing";
  /** Its number in the run, to match its answer; gone once the run is over. */
  id?: number;
}
export interface ShownRunStep {
  heading: string | null;
  calls: ShownCall[];
}

/** One step of a turn, as the panel lists it. A failed one keeps why. */
export interface TurnStep {
  text: string;
  state: "doing" | "done" | "failed";
  why?: string;
  /** A script: what it did, and the script itself, to open. */
  run?: ShownRunStep[];
  script?: string;
}

/** The script running now: the last step, while it is still going. */
function runningScript(steps: TurnStep[]): number {
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i]!.state === "doing") return steps[i]!.run ? i : -1;
  return -1;
}

/** One event from inside a script, onto the script's own step. */
function foldInside(prev: TurnStep[], kind: string, data: Record<string, unknown>): TurnStep[] {
  const at = runningScript(prev);
  if (at < 0) return prev;
  const run = prev[at]!.run!;
  const put = (next: ShownRunStep[]) => prev.map((s, i) => (i === at ? { ...s, run: next } : s));
  if (kind === "step") return put([...run, { heading: typeof data.heading === "string" && data.heading ? data.heading : null, calls: [] }]);
  const id = data.call as number;
  if (kind === "tool") {
    const call: ShownCall = { id, tool: String(data.name ?? ""), text: String(data.text ?? ""), state: "doing" };
    const under: ShownRunStep[] = run.length ? run : [{ heading: null, calls: [] }];
    return put(under.map((s, i) => (i === under.length - 1 ? { ...s, calls: [...s.calls, call] } : s)));
  }
  const failed = data.ok === false;
  const state = failed ? ("failed" as const) : data.planned === true ? ("planned" as const) : ("done" as const);
  return put(
    run.map((s) => ({
      ...s,
      calls: s.calls.map((c) => (c.id === id ? { ...c, state, ...(failed && typeof data.summary === "string" && data.summary ? { why: data.summary } : {}) } : c)),
    })),
  );
}

/** A live run's calls as they are drawn: those alike and finished on one
 *  line, those still running each on their own. */
export function foldLive(steps: ShownRunStep[]): ShownRunStep[] {
  return steps.map((s) => ({
    heading: s.heading,
    calls: [...foldAlike(s.calls.filter((c): c is ShownCall & RunCall => c.state !== "doing").map(({ id: _id, ...c }) => c)), ...s.calls.filter((c) => c.state === "doing")],
  }));
}

const recordOf = (v: unknown): RunRecord | null => (v && typeof v === "object" && Array.isArray((v as RunRecord).steps) ? (v as RunRecord) : null);

/** Fold one turn event into the step list. Pure, so the live panel and a
 *  finished turn read back from its events build the same list (#5067). */
export function foldStep(prev: TurnStep[], kind: string, data: Record<string, unknown>): TurnStep[] {
  if (kind === "step" || typeof data.call === "number") return foldInside(prev, kind, data);
  switch (kind) {
    case "thinking":
      // Only the FIRST think is a step of its own; the later ones are the gap
      // between tools and would otherwise fill the list with the word.
      return (data.round as number) > 0 ? prev : [...prev, { text: "Thinking", state: "doing" }];
    case "tool": {
      const done = prev.map((x) => (x.state === "doing" ? { ...x, state: "done" as const } : x));
      const name = String(data.name ?? "");
      const args = (data.args as Record<string, unknown>) ?? {};
      const script = name === "cobblr_run" ? { run: [], ...(typeof args.script === "string" ? { script: args.script } : {}) } : {};
      return [...done, { text: describeTool(name, args), state: "doing", ...script }];
    }
    case "tool-result":
    case "applied": {
      // A write sent back to the model to settle before any card: nothing
      // failed, and what it was told is for the model. Its step goes; the
      // settled call is a step of its own (#9516: "5 steps · 4 failed" over
      // a card that worked, each "failure" a note to the model).
      if (kind === "tool-result" && data.handed_back === true) {
        for (let i = prev.length - 1; i >= 0; i--) if (prev[i]!.state === "doing") return [...prev.slice(0, i), ...prev.slice(i + 1)];
        return prev;
      }
      const ok = kind === "applied" || data.ok !== false;
      const copy = [...prev];
      // The finished record is the run's own account, whatever arrived live.
      const record = recordOf(data.run);
      for (let i = copy.length - 1; i >= 0; i--) {
        if (copy[i]!.state === "doing") {
          if (record && copy[i]!.run) copy[i] = { ...copy[i]!, run: record.steps };
          copy[i] = ok ? { ...copy[i]!, state: "done" } : { ...copy[i]!, state: "failed", ...(typeof data.summary === "string" && data.summary ? { why: data.summary } : {}) };
          return copy;
        }
      }
      // A failure with no step of its own (a write handed back before it ran)
      // is still a step the person should see.
      return ok ? copy : [...copy, { text: describeTool(String(data.name ?? ""), {}), state: "failed", ...(typeof data.summary === "string" && data.summary ? { why: data.summary } : {}) }];
    }
    default:
      return prev;
  }
}

/** The finished list: anything still "doing" when the answer came is done. */
export function settledSteps(steps: TurnStep[]): TurnStep[] {
  return steps
    .filter((s) => s.text !== "Thinking")
    .map((s) => (s.state === "doing" ? { ...s, state: "done" as const } : s))
    .map((s) => (s.run ? { ...s, run: s.run.map((r) => ({ ...r, calls: r.calls.map((c) => (c.state === "doing" ? { ...c, state: "failed" as const, why: "the script stopped before this answered" } : c)) })) } : s));
}
