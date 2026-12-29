// What a script did, as every door shows it: its steps, and under each the
// calls that really ran. Made by the server from the calls it answered, never
// from what the script says about itself. A step is a heading and nothing
// more, so it carries no state: only a call is done, failed, or (a change the
// script asked for) planned: written down, with nothing changed.

/** One call, or several alike said once with how many. */
export interface RunCall {
  /** The tool's bare name; empty for a name that is no tool. */
  tool: string;
  /** The record kind it was asked about, as the call named it. */
  kind?: string;
  /** What it did, in words (tool-words.ts). */
  text: string;
  state: "done" | "failed" | "planned";
  /** Why it failed. */
  why?: string;
  /** How many calls this line stands for; absent for one. */
  times?: number;
}

export interface RunStep {
  /** The script's own heading, or null for calls it made under none. */
  heading: string | null;
  calls: RunCall[];
}

export interface RunRecord {
  steps: RunStep[];
  /** Every call the run made, alike or not. */
  calls: number;
}

export const EMPTY_RUN: RunRecord = { steps: [], calls: 0 };

/** A heading's longest, and the most a run may open. */
export const STEP_TEXT_MAX = 80;
export const STEPS_MAX = 40;

const LINE_MAX = 160;
/** The most characters of a record an answer in words carries. */
const RECORD_TEXT_MAX = 4_000;

/** One line of ordinary text: no control or invisible characters, no line
 *  breaks, no longer than `max`. */
export function oneLine(text: string, max = LINE_MAX): string {
  const t = text.slice(0, max * 8).replace(/[\p{C}\p{Z}\s]+/gu, " ").trim();
  const chars = [...t];
  return chars.length <= max ? t : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/** A heading as plain words: no link, no markup, no symbol that reads as a
 *  tick. Empty when nothing is left. */
export function plainHeading(text: string): string {
  return oneLine(
    text
      .slice(0, STEP_TEXT_MAX * 8)
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
      .replace(/[^\p{L}\p{M}\p{N}\s.,:;!?&%+()/'’"“”-]/gu, " "),
    STEP_TEXT_MAX,
  );
}

/** Calls alike in words and result as one line with a count, where the first
 *  of them stood. Twenty records looked at one by one are one line. */
export function foldAlike(calls: readonly RunCall[]): RunCall[] {
  const at = new Map<string, number>();
  const out: RunCall[] = [];
  for (const c of calls) {
    const key = JSON.stringify([c.tool, c.text, c.state, c.why ?? ""]);
    const i = at.get(key);
    if (i === undefined) {
      at.set(key, out.length);
      out.push({ ...c });
    } else out[i] = { ...out[i]!, times: (out[i]!.times ?? 1) + (c.times ?? 1) };
  }
  return out;
}

/** "Looking at one task (20 times)". */
export function callWords(c: Pick<RunCall, "text" | "times">): string {
  return (c.times ?? 1) > 1 ? `${c.text} (${c.times} times)` : c.text;
}

/** The record as text, for an answer that carries words only. A heading ends
 *  with a colon and is never marked done; each call says how it went. */
export function runRecordText(record: RunRecord): string {
  if (record.steps.length === 0) return "What ran: no calls.";
  const lines: string[] = [];
  let chars = 0;
  let left = 0;
  const add = (line: string) => {
    if ((chars += line.length + 1) > RECORD_TEXT_MAX) left++;
    else lines.push(line);
  };
  for (const step of record.steps) {
    if (step.heading !== null) add(step.calls.length ? `${step.heading}:` : `${step.heading}: no calls ran under this`);
    for (const c of step.calls) add(`- ${callWords(c)}: ${c.state === "done" ? "done" : c.state === "planned" ? "planned, not done" : `failed${c.why ? `, ${c.why}` : ""}`}`);
  }
  if (left) lines.push(`and ${left} more line${left === 1 ? "" : "s"}`);
  return `What ran (${record.calls} call${record.calls === 1 ? "" : "s"}):\n${lines.join("\n")}`;
}
