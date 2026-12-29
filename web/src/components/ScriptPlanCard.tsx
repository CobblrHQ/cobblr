// A script's plan on the card that asks for it, and what became of it once the
// person agreed. Every change is a line under the step it was asked for in; a
// line can be left out, and the ones that need it go with it. A step is only a
// heading and carries no mark; the mark is on the line (RunSteps does the same).

import { Check, Hourglass, Minus, Undo2, X } from "lucide-react";
import { linesHeldBack, underHeadings, type LineOutcome, type PlanLine, type ScriptPlan } from "@cobblr/platform-contract/script-plan";
import { everyValue, proposalDetail } from "../lib/script-plan-card";
import { PlanLines } from "./PlanLines";
import { undoWords } from "./PlanSteps";
import { ProposalValues } from "./ProposalValues";

function Heading({ text }: { text: string | null }) {
  if (text === null) return null;
  return (
    <div className="break-words text-xs font-semibold text-content dark:text-mortar-200" data-testid="plan-heading">
      {text}
    </div>
  );
}

function Line({ step, held, leftOut, disabled, onToggle }: { step: PlanLine; held: string | undefined; leftOut: boolean; disabled: boolean; onToggle: (line: number) => void }) {
  const refused = step.check.state === "refused";
  const undo = undoWords(step.undoable);
  const { lines, values } = proposalDetail(step.proposal);
  return (
    <li className="flex min-w-0 gap-2" data-testid="script-plan-line" data-state={refused ? "refused" : held !== undefined ? "held" : "in"}>
      {refused ? (
        <X size={14} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" aria-label="Will not be done" />
      ) : (
        <label className="flex h-11 w-11 shrink-0 items-center justify-center">
          <input
            type="checkbox"
            className="h-4 w-4 accent-emerald-600"
            checked={held === undefined}
            // Held back by a line it needs: putting that one back is what brings
            // this one back.
            disabled={disabled || (held !== undefined && !leftOut)}
            onChange={() => onToggle(step.line)}
            aria-label={`Include: ${step.summary}`}
          />
        </label>
      )}
      <div className={`min-w-0 ${held !== undefined ? "opacity-70" : ""}`}>
        <div className={`break-words text-xs font-medium text-content dark:text-mortar-100 ${held !== undefined ? "line-through decoration-1" : ""}`}>
          {step.line}. {step.summary}
        </div>
        {step.proposal && <details className="mt-1 text-xs"><summary className="min-h-11 cursor-pointer py-3">Everything this line writes</summary><ProposalValues values={everyValue(step.proposal)} /></details>}
        {held === undefined && lines.length > 0 && <PlanLines lines={lines} />}
        {held === undefined && values.length > 0 && <ProposalValues values={values} />}
        {held !== undefined && <div className="break-words text-[11px] text-red-800 dark:text-red-300">Will not be done: {held}</div>}
        {held === undefined && step.check.state === "not-checked" && <div className="break-words text-[11px] text-muted dark:text-slate-400">Not checked: {step.check.why}</div>}
        {held === undefined && step.check.state === "checked" && <div className="text-[11px] text-muted dark:text-slate-400">Checked</div>}
        {held === undefined && undo && <div className="text-[11px] text-muted dark:text-slate-400">{undo}</div>}
      </div>
    </li>
  );
}

export function ScriptPlanLines({ plan, leaveOut, disabled, onToggle }: { plan: ScriptPlan; leaveOut: readonly number[]; disabled: boolean; onToggle: (line: number) => void }) {
  const out = new Set(leaveOut);
  const held = linesHeldBack(plan.steps, out);
  return (
    <div className="mt-1.5 space-y-2" data-testid="script-plan">
      {underHeadings(plan.steps).map((g) => (
        <div key={g.lines[0]!.line}>
          <Heading text={g.heading} />
          <ul className="mt-1 space-y-1.5">
            {g.lines.map((s) => (
              <Line key={s.line} step={s} held={held.get(s.line)} leftOut={out.has(s.line)} disabled={disabled} onToggle={onToggle} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

const OUTCOME: Record<LineOutcome["state"], { word: string; Icon: typeof Check; tone: string }> = {
  done: { word: "Done", Icon: Check, tone: "text-emerald-600 dark:text-emerald-400" },
  waiting: { word: "Waiting for a yes", Icon: Hourglass, tone: "text-amber-700 dark:text-amber-400" },
  "left-out": { word: "Left out", Icon: Minus, tone: "text-faint" },
  "not-done": { word: "Not done", Icon: X, tone: "text-red-600 dark:text-red-400" },
};

/** What the Undo of a line answered, and whether it did it. */
export type UndoneLine = { said: string; ok: boolean };

/** A line that was undone no longer shows as done. */
const TAKEN_BACK = { word: "Undone", Icon: Undo2, tone: "text-faint" };

/** What each line did, or why it did not, with a done line's own Undo.
 *  `undone`: what each Undo answered, by line. */
export function ScriptPlanOutcome({ lines, undone, busy, onUndo }: { lines: readonly LineOutcome[]; undone: Readonly<Record<number, UndoneLine>>; busy: boolean; onUndo: (line: LineOutcome) => void }) {
  return (
    <div className="mt-1.5 space-y-2" data-testid="script-plan-outcome">
      {underHeadings(lines).map((g) => (
        <div key={g.lines[0]!.line}>
          <Heading text={g.heading} />
          <ul className="mt-1 space-y-1">
            {g.lines.map((l) => {
              const { word, Icon, tone } = undone[l.line]?.ok ? TAKEN_BACK : OUTCOME[l.state];
              return (
                <li key={l.line} className="flex min-w-0 gap-1.5 text-xs" data-testid="script-plan-result" data-state={l.state}>
                  <Icon size={13} className={`mt-0.5 shrink-0 ${tone}`} aria-label={word} />
                  <div className="min-w-0">
                    <div className="break-words text-content dark:text-mortar-100">
                      {l.line}. {l.summary}
                    </div>
                    {l.state !== "done" && (
                      <div className="break-words text-[11px] text-muted dark:text-slate-400">
                        {word}
                        {l.said ? `: ${l.said}` : ""}
                      </div>
                    )}
                    {l.parts?.map((part) => <div key={part.ledger_id} className="mt-1 break-words">{part.summary}{part.undoable && <button type="button" disabled={busy} className="ml-2 min-h-11 min-w-11 underline" onClick={() => onUndo({ ...l, ledger_id: part.ledger_id, parts: undefined })}>Undo</button>}</div>)}
                    {undone[l.line] && <div className="break-words text-[11px] text-muted dark:text-slate-400">{undone[l.line]!.said}</div>}
                    {!undone[l.line]?.ok && l.state === "done" && !l.parts?.length && l.undoable && l.ledger_id ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onUndo(l)}
                        aria-label={`Undo: ${l.summary}`}
                        className="min-h-11 min-w-11 text-[11px] text-accent underline-offset-2 hover:underline disabled:opacity-50"
                      >
                        ↩ Undo
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}
