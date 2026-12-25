// A script's answer as both MCP doors send it, from one place, so the hosted
// endpoint and the stdio server cannot word the same run differently.

import { runRecordText, type RunRecord } from "@cobblr/platform-contract/run-record";
import type { RunEvent } from "./sandbox.js";
import type { CodeModeAnswer } from "./tools.js";

/** Where the record rides for a client that reads it as data. */
export const RUN_META = "cobblr/run";

export type McpAnswer = {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
  _meta?: Record<string, RunRecord>;
};

/** The script's own output first, as it always was; then what ran, in words,
 *  and the same record as data. */
export function mcpAnswerOf(a: CodeModeAnswer): McpAnswer {
  return {
    content: [{ type: "text", text: a.text }, ...(a.record ? [{ type: "text" as const, text: runRecordText(a.record) }] : [])],
    ...(a.isError ? { isError: true as const } : {}),
    ...(a.record ? { _meta: { [RUN_META]: a.record } } : {}),
  };
}

export type ProgressParams = {
  progressToken: string | number;
  progress: number;
  message: string;
};

/** A run's events as MCP progress messages, for a client that asked for them
 *  by sending a progress token. Undefined when it did not ask. */
export function progressTeller(token: unknown, send: (params: ProgressParams) => void): ((ev: RunEvent) => void) | undefined {
  if (typeof token !== "string" && typeof token !== "number") return undefined;
  let progress = 0;
  return (ev) => {
    const message = ev.t === "step" ? ev.heading : ev.t === "call" ? ev.text : ev.ok ? null : `${ev.text}: failed${ev.why ? `, ${ev.why}` : ""}`;
    if (message) send({ progressToken: token, progress: ++progress, message });
  };
}
