// What a script did, step by step: a heading, and under it the calls that
// really ran. One picture for Cobb's chat and for what an outside assistant
// did (Activity). A heading is only words, so it never carries a mark; the
// done, failed or planned is on the call.

import { Check, ChevronRight, ClipboardList, X } from "lucide-react";
import { callWords } from "@cobblr/platform-contract/run-record";
import type { ShownRunStep } from "../lib/chat-progress";

export function RunSteps({ steps }: { steps: ShownRunStep[] }) {
  if (!steps.length) return null;
  return (
    <ul className="space-y-1 text-[11px]" data-testid="run-steps">
      {steps.map((s, i) => (
        <li key={i} className="min-w-0">
          {s.heading !== null && (
            <div className="break-words font-medium text-content dark:text-mortar-200" data-testid="run-heading">
              {s.heading}
            </div>
          )}
          {s.calls.length > 0 && (
            <ul className={s.heading !== null ? "ml-2 space-y-0.5" : "space-y-0.5"}>
              {s.calls.map((c, j) => (
                <li key={j} className="flex gap-1.5 min-w-0" data-state={c.state} data-testid="run-call">
                  <span className="shrink-0 mt-px">
                    {c.state === "failed" ? (
                      <X size={12} className="text-red-600 dark:text-red-400" aria-label="failed" />
                    ) : c.state === "done" ? (
                      <Check size={12} className="text-emerald-600 dark:text-emerald-400" aria-label="done" />
                    ) : c.state === "planned" ? (
                      <ClipboardList size={12} className="text-amber-700 dark:text-amber-400" aria-label="planned, not done" />
                    ) : (
                      <ChevronRight size={12} className="text-faint" aria-label="running" />
                    )}
                  </span>
                  <div className="min-w-0">
                    <div className={`break-words ${c.state === "failed" ? "text-red-800 dark:text-red-300" : "text-muted dark:text-slate-400"}`}>
                      {callWords(c)}
                      {c.state === "planned" && " (planned, not done)"}
                    </div>
                    {c.state === "failed" && c.why && <div className="break-words text-muted dark:text-slate-400">{c.why}</div>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}
