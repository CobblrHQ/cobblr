// cobblr_run and cobblr_types: the two tools of code mode, defined once for
// the hosted MCP endpoint and the stdio server. Each server hands a context
// (the caller's own transport, marked as a script's) and shows the text that
// comes back; nothing here knows which server it is in.

import { fetchKinds, READ_TOOLS, READ_TOOLS_THAT_POST, type WorkspaceApi, type WorkspaceTool } from "@cobblr/workspace-tools";
import { z } from "zod";
import { interfaceNameOf, kindDeclaration, moduleOf, toolsDeclaration } from "./declarations.js";
import { DEFAULT_LIMITS, runScript, type LimitName, type RunLimits, type RunOutcome, type ToolHost } from "./sandbox.js";
import { RunLimiter } from "./run-limiter.js";

/** The most characters one run's answer carries back. */
export const OUTPUT_MAX = 20_000;

export interface CodeModeContext {
  /** The caller's own transport, with the caller's token, every request of
   *  which says it is a script's (codeDoorHeaders). Nothing else reaches the api. */
  api: WorkspaceApi;
  /** The caller may only look. A script reads only, so this changes nothing
   *  but the one read that has to POST, which a looking token never runs. */
  lookOnly: boolean;
  /** Who is running scripts, for the rate limit: one connection. */
  readerKey: string;
  /** The workspace the api is bound to, so a script that names it is
   *  understood and one that names another is refused. */
  slug: string;
  /** A server's own say over which tools it offers (the stdio server's
   *  grant). Absent: every read tool the registry has. */
  offers?: (tool: WorkspaceTool) => boolean;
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
}

/** The tools a script can call: the registry's read tools and no others. A
 *  write tool is not hidden from a script, it is not there: there is no name
 *  to call, and the host refuses one a child sends anyway. A read that has to
 *  POST is left out too: a script is read-only all the way down. */
export function scriptTools(ctx: Pick<CodeModeContext, "offers" | "registry">): WorkspaceTool[] {
  return (ctx.registry ?? READ_TOOLS).filter((t) => t.mode === "read" && !READ_TOOLS_THAT_POST.has(t.name) && (ctx.offers ? ctx.offers(t) : true));
}

/** The host a run's tool calls go to: the caller's own transport, each call
 *  checked against the tool's own parameters first. */
export function toolHostFor(ctx: Pick<CodeModeContext, "api" | "slug" | "offers" | "registry">): ToolHost {
  const tools = new Map(scriptTools(ctx).map((t) => [t.name, t]));
  return {
    names: [...tools.keys()],
    async call(name, args) {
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
  if (outcome.ok) return { text: trimmed(outcome.logs.length ? `${log}returned: ${outcome.value}` : outcome.value), isError: false };
  if (outcome.kind === "limit") {
    return { text: trimmed(`${log}Stopped: ${LIMIT_WORDS[outcome.limit](limits)} It made ${outcome.calls} tool call${outcome.calls === 1 ? "" : "s"} before that; nothing was changed.`), isError: true };
  }
  return { text: trimmed(`${log}The script failed${whereInScript(outcome.stack)}: ${outcome.message}`), isError: true };
}

const SHARED_LIMITER = new RunLimiter();

/** cobblr_run: one script, run, answered. */
export async function runCode(ctx: CodeModeContext, script: string): Promise<CodeModeAnswer> {
  const refusal = (ctx.limiter ?? SHARED_LIMITER).enter(ctx.readerKey);
  if (refusal.ok === false) return { text: refusal.message, isError: true };
  const limits: RunLimits = { ...DEFAULT_LIMITS, ...ctx.limits };
  try {
    const outcome = await runScript({ code: script, host: toolHostFor(ctx), limits: ctx.limits, childFile: ctx.childFile });
    return answerOf(outcome, limits);
  } finally {
    refusal.leave();
  }
}

const HEADER = "// A script calls these as `await cobblr.<name>({ ... })` and gets the tool's own answer as plain data. Results are not typed here: a record's fields are in the kind declarations (cobblr_types({ kind })). A call the tool refuses throws an Error with the tool's own sentence.\n";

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
    if (found) parts.push(`${HEADER}${toolsDeclaration(found)}`);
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
          "cobblr_run runs a JavaScript program whose `cobblr` object has one function per read tool. Ask for one part at a time:",
          `cobblr_types({ module }) for the tools of one module: ${[...modules.entries()].map(([m, ts]) => `${m} (${ts.map((t) => t.name).join(", ")})`).join("; ")}.`,
          `cobblr_types({ kind }) for one record kind's fields: ${kinds.map((x) => x.id).join(", ") || "none yet"}.`,
        ].join("\n"),
      );
    }
  }
  return { text: parts.join("\n\n"), isError };
}

// ── the tool definitions both servers register ──────────────────────────────

export const RUN_PARAMS = {
  script: z
    .string()
    .min(1)
    .max(20_000)
    .describe("JavaScript: the body of an async function. `await cobblr.<tool>({ ... })` calls a read tool; `return` what you want back (plain data), console.log for notes. No imports, no network, no files."),
} satisfies z.ZodRawShape;

export const TYPES_PARAMS = {
  module: z.string().optional().describe("One module's tools as TypeScript, e.g. kernel, projects. Leave out both arguments for the index."),
  kind: z.string().optional().describe("One record kind's fields as TypeScript, e.g. projects:task."),
} satisfies z.ZodRawShape;

export const RUN_DESCRIPTION =
  "Run a short JavaScript program that reads: `cobblr.<tool>(args)` is every read tool (search_records, list_records, get_record, count_records, list_related, ...), and only what you return or console.log comes back. Use it when answering takes several reads, a join or a count (a project's tasks and their printers; every open task not blocked); search, filter and count inside the script rather than returning rows to read. A single lookup is cheaper as one plain tool call. Read only: it changes nothing and starts nothing. Limits: 1 s of compute, 30 s, 64 MB, 200 tool calls, about 20,000 characters back. cobblr_types describes the tools and record kinds.";

export const TYPES_DESCRIPTION =
  "TypeScript declarations, with doc comments, for what a cobblr_run script can call: one module's tools, or one record kind's fields. With no argument, the index of modules and kinds. Ask for the one part you need.";

export interface CodeModeTool {
  name: "cobblr_run" | "cobblr_types";
  title: string;
  description: string;
  params: z.ZodRawShape;
  run(ctx: CodeModeContext, args: Record<string, unknown>): Promise<CodeModeAnswer>;
}

export const CODE_MODE_TOOLS: CodeModeTool[] = [
  { name: "cobblr_run", title: "Run a read-only script", description: RUN_DESCRIPTION, params: RUN_PARAMS, run: (ctx, args) => runCode(ctx, String(args.script ?? "")) },
  {
    name: "cobblr_types",
    title: "Describe what a script can call",
    description: TYPES_DESCRIPTION,
    params: TYPES_PARAMS,
    run: (ctx, args) => describeTypes(ctx, { module: typeof args.module === "string" ? args.module : undefined, kind: typeof args.kind === "string" ? args.kind : undefined }),
  },
];

export const codeModeTool = (name: string): CodeModeTool | undefined => CODE_MODE_TOOLS.find((t) => t.name === name);
