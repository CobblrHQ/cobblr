// cobblr_run, cobblr_types and cobblr_apply_plan: the tools of code mode,
// defined once for every door (the chat has the first two: a plan made there
// is a card its person answers). Each server hands a context
// (the caller's own transport, marked as a script's) and shows the text that
// comes back; nothing here knows which server it is in.

import { fetchKinds, READ_TOOLS_THAT_POST, WORKSPACE_TOOLS, type WorkspaceApi, type WorkspaceTool } from "@cobblr/workspace-tools";
import { z } from "zod";
import { APPLY_DESCRIPTION, APPLY_PARAMS, CODE_MODE_TOOL_WORDS, RUN_DESCRIPTION, RUN_PARAMS, TYPES_DESCRIPTION, TYPES_PARAMS, type CodeModeToolWords } from "./tool-words.js";
import { applyKeptPlan, asPlanned, planKeeper, readOfPlanned, writeDown, type KeptPlan } from "./plan-writer.js";
import type { PlannedCall } from "@cobblr/platform-contract/script-plan";
import { interfaceNameOf, kindDeclaration, moduleOf, toolsDeclaration } from "./declarations.js";
import type { RunRecord } from "@cobblr/platform-contract/run-record";
import { DEFAULT_LIMITS, runScript, type LimitName, type RunEvent, type RunLimits, type RunOutcome, type ToolHost } from "./sandbox.js";
import { RunLimiter } from "./run-limiter.js";

/** The most characters one run's answer carries back. */
export const OUTPUT_MAX = 20_000;

export interface CodeModeContext {
  /** The caller's own transport, with the caller's token, every request of
   *  which says it is a script's (codeDoorHeaders). Nothing else reaches the api. */
  api: WorkspaceApi;
  /** The caller may only look: its scripts have no write tool, and it is given
   *  no plan to apply. */
  lookOnly: boolean;
  /** Keeps the changes a script asked for. Absent: the workspace keeps them
   *  for this connection (planKeeper). The chat makes a card of them. */
  keepPlan?: (calls: PlannedCall[]) => Promise<KeptPlan>;
  /** Who is running scripts, for the rate limit: one connection. */
  readerKey: string;
  /** The workspace the api is bound to, so a script that names it is
   *  understood and one that names another is refused. */
  slug: string;
  /** A server's own say over which tools it offers (the stdio server's
   *  grant). Absent: every tool a script may have. */
  offers?: (tool: WorkspaceTool) => boolean;
  /** Told each step and call as it happens: the chat's step list, an MCP
   *  client's progress. The finished record comes back on the answer. */
  onEvent?: (ev: RunEvent) => void;
  /** An outside assistant's door: its runs are shown to the workspace's people,
   *  in Activity. Off in the chat, whose person watches the run itself. */
  showInActivity?: boolean;
  /** Tests: other tools than the registry's, other limits, another child,
   *  another limiter. */
  registry?: WorkspaceTool[];
  limits?: Partial<RunLimits>;
  childFile?: string;
  limiter?: RunLimiter;
}

export interface CodeModeAnswer {
  text: string;
  isError: boolean;
  /** What the run did, made by the server (run-record.ts): the same at every
   *  door. Absent where no script ran. */
  record?: RunRecord;
  /** The script asked for changes, and a plan of them was made. */
  planned?: boolean;
}

const UNDOES_A_PLAN = "undo_script_plan";

/** The tools a script can call: the read tools, run as they are, and for a
 *  caller that may change things the write tools, whose calls are written down
 *  and never run (plan-writer.ts). A read that has to POST is left out, and so
 *  is a tool with a consent of its own (a service's job): neither is there to
 *  be called, and the host refuses the name if a child sends it anyway. Taking
 *  back a plan is a person's or their assistant's own call, never a line. */
export function scriptTools(ctx: Pick<CodeModeContext, "offers" | "registry" | "lookOnly">): WorkspaceTool[] {
  return (ctx.registry ?? WORKSPACE_TOOLS)
    .filter((t) => t.name !== UNDOES_A_PLAN)
    .filter((t) => (t.mode === "read" ? !READ_TOOLS_THAT_POST.has(t.name) && !t.consentBy : !ctx.lookOnly && !t.consentBy) && (ctx.offers ? ctx.offers(t) : true))
    .map(asPlanned);
}

/** The host a run's tool calls go to: the caller's own transport for a read,
 *  the plan for a write, each call checked against the tool's own parameters
 *  first. */
export function toolHostFor(ctx: Pick<CodeModeContext, "api" | "slug" | "offers" | "registry" | "lookOnly">, written: PlannedCall[] = []): ToolHost {
  const tools = new Map(scriptTools(ctx).map((t) => [t.name, t]));
  return {
    names: [...tools.keys()],
    async call(name, args, heading) {
      const tool = tools.get(name);
      if (!tool) return { ok: false, error: `There is no tool called "${name}" here.` };
      if (!args || typeof args !== "object" || Array.isArray(args)) return { ok: false, error: `${name} takes one object of arguments, like cobblr.${name}({ ... }).` };
      const { workspace, ...rest } = args as Record<string, unknown>;
      if (workspace !== undefined && workspace !== ctx.slug) return { ok: false, error: `This script runs in the ${ctx.slug} workspace only; ${name} was given another.` };
      const parsed = z.object(tool.params).strict().safeParse(rest);
      if (!parsed.success) {
        const why = parsed.error.issues.slice(0, 4).map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ");
        return { ok: false, error: `${name} was not given what it takes (${why}). cobblr_types({ module }) lists the parameters.` };
      }
      if (tool.mode === "write") return writeDown(tool.name, parsed.data as Record<string, unknown>, heading, written);
      const early = readOfPlanned(parsed.data as Record<string, unknown>);
      if (early) return { ok: false, error: early };
      try {
        const res = await tool.execute(ctx.api, parsed.data as Record<string, unknown>);
        return res.ok ? { ok: true, value: res.data ?? null } : { ok: false, error: res.error ?? `${name} could not run.` };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}

const SECOND = 1000;
const LIMIT_WORDS: Record<LimitName, (l: RunLimits) => string> = {
  cpu: (l) => `the script computed for more than ${l.cpuMs / SECOND} second${l.cpuMs === SECOND ? "" : "s"} (the CPU limit). Time spent waiting for a tool does not count; loops over a lot of data do. Read less, or count and filter in the query instead of looping.`,
  wall: (l) => `the script ran for more than ${Math.round(l.wallMs / SECOND)} seconds (the time limit). Read less in one run.`,
  memory: (l) => `the script used more than ${Math.round(l.memoryBytes / 1024 / 1024)} MB of memory (the memory limit). Keep fewer records in hand: pick the fields you need, and return a summary.`,
  calls: (l) => `the script made more than ${l.maxCalls} tool calls (the call limit). Ask for pages of up to the tool's limit and filter in the query, rather than calling once per record.`,
};

const trimmed = (text: string): string => (text.length <= OUTPUT_MAX ? text : `${text.slice(0, OUTPUT_MAX)}\n[Output cut at ${OUTPUT_MAX.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters. Filter, count or pick fields inside the script and return less.]`);

/** Where in the script an error was, in its own lines. */
function whereInScript(stack: string): string {
  const m = /script\.js:(\d+):(\d+)/.exec(stack);
  return m ? ` (line ${m[1]}, column ${m[2]})` : "";
}

/** A run's outcome as the text the assistant reads. */
export function answerOf(outcome: RunOutcome, limits: RunLimits): CodeModeAnswer {
  const log = outcome.logs.length ? `console output:\n${outcome.logs.join("\n")}\n\n` : "";
  if (outcome.ok) return { text: trimmed(outcome.logs.length ? `${log}returned: ${outcome.value}` : outcome.value), isError: false, record: outcome.record };
  if (outcome.kind === "limit") {
    return { text: trimmed(`${log}Stopped: ${LIMIT_WORDS[outcome.limit](limits)} It made ${outcome.calls} tool call${outcome.calls === 1 ? "" : "s"} before that; nothing was changed.`), isError: true, record: outcome.record };
  }
  return { text: trimmed(`${log}The script failed${whereInScript(outcome.stack)}: ${outcome.message}`), isError: true, record: outcome.record };
}

const SHARED_LIMITER = new RunLimiter();

/** cobblr_run: one script, run, answered. */
export async function runCode(ctx: CodeModeContext, script: string): Promise<CodeModeAnswer> {
  const refusal = (ctx.limiter ?? SHARED_LIMITER).enter(ctx.readerKey);
  if (refusal.ok === false) return { text: refusal.message, isError: true };
  const limits: RunLimits = { ...DEFAULT_LIMITS, ...ctx.limits };
  try {
    const written: PlannedCall[] = [];
    const outcome = await runScript({ code: script, host: toolHostFor(ctx, written), limits: ctx.limits, childFile: ctx.childFile, onEvent: ctx.onEvent });
    const answer = answerOf(outcome, limits);
    if (ctx.showInActivity) tellWorkspace(ctx.api, outcome.record);
    return written.length ? await withPlan(ctx, written, outcome.ok, answer) : answer;
  } finally {
    refusal.leave();
  }
}

/** The answer of a script that asked for changes, with what became of them.
 *  Only a script that finished makes a plan: half of what it meant to ask for
 *  is not what it meant. */
async function withPlan(ctx: CodeModeContext, written: PlannedCall[], finished: boolean, answer: CodeModeAnswer): Promise<CodeModeAnswer> {
  if (!finished) return { ...answer, text: `${answer.text}\n\nNo plan was made of the changes it asked for, because it did not finish. Nothing was changed.` };
  let kept: KeptPlan;
  try {
    kept = await (ctx.keepPlan ?? planKeeper(ctx.api))(written);
  } catch (e) {
    kept = { ok: false, text: `No plan was made of the script's changes: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { ...answer, text: `${answer.text}\n\n${kept.text}`, isError: !kept.ok, planned: kept.ok };
}

/** The path a run is reported on. */
export const RUNS_PATH = "/assistant-runs";

/** Tell the workspace what an outside assistant's script did. Only which tools
 *  ran, on which kinds of record and how each went: never what was searched
 *  for, what came back or why a call failed, which may be one person's own.
 *  Not waited for: a slow log must not hold up an answer. */
function tellWorkspace(api: WorkspaceApi, record: RunRecord): void {
  if (record.calls === 0) return;
  // What it read. A planned change is not here: nothing happened, and each one
  // is in Activity as itself once it does.
  const steps = record.steps.map((s) => ({
    heading: s.heading,
    calls: s.calls.filter((c) => c.tool && c.state !== "planned").map((c) => ({ tool: c.tool, ...(c.kind ? { kind: c.kind } : {}), state: c.state, times: c.times ?? 1 })),
  }));
  void api.request("POST", RUNS_PATH, { steps }).catch(() => {});
}

const HEADER = "// A script calls these as `await cobblr.<name>({ ... })` and gets the tool's own answer as plain data. Results are not typed here: a record's fields are in the kind declarations (cobblr_types({ kind })). A call the tool refuses throws an Error with the tool's own sentence. step(\"Checking which printers are free\") names what the next calls are for.\n";
const WRITES_HEADER = "// A call that changes something changes nothing yet: it becomes one line of a plan, and answers { planned: true, line, id? }. Use that id in a later change that needs the new record (a read of it finds nothing). The plan comes back with the script's answer.\n";

/** cobblr_types: declarations for one module's tools or one record kind, or
 *  with neither, the index of what there is to ask for. */
export async function describeTypes(ctx: CodeModeContext, args: { module?: string; kind?: string }): Promise<CodeModeAnswer> {
  const tools = scriptTools(ctx);
  const modules = new Map<string, WorkspaceTool[]>();
  for (const t of tools) modules.set(moduleOf(t), [...(modules.get(moduleOf(t)) ?? []), t]);
  const parts: string[] = [];
  let isError = false;

  if (args.module) {
    const found = modules.get(args.module);
    if (found) parts.push(`${HEADER}${found.some((t) => t.mode === "write") ? WRITES_HEADER : ""}${toolsDeclaration(found)}`);
    else {
      isError = true;
      parts.push(`There is no module "${args.module}" with tools a script can call. Modules: ${[...modules.keys()].join(", ")}.`);
    }
  }

  const needKinds = !!args.kind || (!args.module && !args.kind);
  if (needKinds) {
    const kinds = await fetchKinds(ctx.api).catch(() => null);
    if (!kinds) {
      isError = true;
      parts.push("The workspace's record kinds could not be read just now, so none can be described. Try again.");
    } else if (args.kind) {
      const k = kinds.find((x) => x.id === args.kind || interfaceNameOf(x.id) === args.kind);
      if (k) parts.push(kindDeclaration(k));
      else {
        isError = true;
        const near = kinds.filter((x) => x.id.includes(args.kind!) || (x.display_name ?? "").toLowerCase().includes(args.kind!.toLowerCase())).slice(0, 8);
        parts.push(`This workspace has no record kind "${args.kind}".${near.length ? ` Close: ${near.map((x) => x.id).join(", ")}.` : ""} cobblr_types with no arguments lists every kind.`);
      }
    } else {
      parts.push(
        [
          "cobblr_run runs a JavaScript program whose `cobblr` object has one function per tool. Ask for one part at a time:",
          `cobblr_types({ module }) for the tools of one module: ${[...modules.entries()].map(([m, ts]) => `${m} (${ts.map((t) => t.name).join(", ")})`).join("; ")}.`,
          `cobblr_types({ kind }) for one record kind's fields: ${kinds.map((x) => x.id).join(", ") || "none yet"}.`,
        ].join("\n"),
      );
    }
  }
  return { text: parts.join("\n\n"), isError };
}

// ── the tool definitions both servers register ──────────────────────────────

export { RUN_PARAMS, TYPES_PARAMS, APPLY_PARAMS, RUN_DESCRIPTION, TYPES_DESCRIPTION, APPLY_DESCRIPTION };

export interface CodeModeTool extends CodeModeToolWords {
  run(ctx: CodeModeContext, args: Record<string, unknown>): Promise<CodeModeAnswer>;
}

const RUNS: Record<CodeModeToolWords["name"], CodeModeTool["run"]> = {
  cobblr_run: (ctx, args) => runCode(ctx, String(args.script ?? "")),
  cobblr_types: (ctx, args) => describeTypes(ctx, { module: typeof args.module === "string" ? args.module : undefined, kind: typeof args.kind === "string" ? args.kind : undefined }),
  cobblr_apply_plan: async (ctx, args) =>
    ctx.lookOnly ? { text: "This connection can look but not change anything, so it has no plan to apply.", isError: true } : applyKeptPlan(ctx.api, args),
};

export const CODE_MODE_TOOLS: CodeModeTool[] = CODE_MODE_TOOL_WORDS.map((t) => ({ ...t, run: RUNS[t.name] }));

/** The tools of code mode the chat has. */
export const CHAT_CODE_TOOLS: CodeModeTool[] = CODE_MODE_TOOLS.filter((t) => !t.changes);

export const codeModeTool = (name: string): CodeModeTool | undefined => CODE_MODE_TOOLS.find((t) => t.name === name);
