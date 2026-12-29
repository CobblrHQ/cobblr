// The parent side of the sandbox: start the child with an empty environment,
// hand it the script, answer its tool calls through a ToolHost, and stop it
// when a limit is reached. The child (child.mjs) holds QuickJS; this file
// holds everything that must not be trusted to it: the wall clock, the call
// count and the one door out.

import { fork, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describeTool } from "@cobblr/platform-contract/tool-words";
import { foldAlike, oneLine, plainHeading, STEPS_MAX, type RunCall, type RunRecord } from "@cobblr/platform-contract/run-record";

export interface RunLimits {
  /** QuickJS's own allocation cap. */
  memoryBytes: number;
  /** Seconds of the script computing, not waiting on a tool (ms here). */
  cpuMs: number;
  /** The whole run, start to answer. */
  wallMs: number;
  /** Tool calls in one run. */
  maxCalls: number;
  /** The script's own stack. */
  stackBytes: number;
}

export const DEFAULT_LIMITS: RunLimits = {
  memoryBytes: 64 * 1024 * 1024,
  cpuMs: 1000,
  wallMs: 30_000,
  maxCalls: 200,
  stackBytes: 512 * 1024,
};

/** The most characters of console output a run keeps, so a loop of logging
 *  cannot fill the parent's memory. */
const LOG_KEEP = 200_000;
/** A tool result larger than this is refused to the script (it would not fit
 *  its memory and no answer carries it back). */
export const TOOL_RESULT_MAX = 4 * 1024 * 1024;
/** Tool calls the parent has in flight at once for one run. */
const CALLS_AT_ONCE = 6;

export type LimitName = "cpu" | "wall" | "memory" | "calls";

/** `record`: the steps and the calls under each, kept by this side from the
 *  calls it answered. */
export type RunOutcome =
  | { ok: true; value: string; logs: string[]; calls: number; cpuMs: number; record: RunRecord }
  | { ok: false; kind: "error"; message: string; stack: string; logs: string[]; calls: number; record: RunRecord }
  | { ok: false; kind: "limit"; limit: LimitName; logs: string[]; calls: number; record: RunRecord };

/** What a run is doing, as it does it. A call's `result` is what the script
 *  was given, for a caller that counts what a turn has read. */
export type RunEvent =
  | { t: "step"; heading: string | null }
  | { t: "call"; id: number; tool: string; args: Record<string, unknown>; text: string }
  | { t: "result"; id: number; tool: string; args: Record<string, unknown>; text: string; ok: boolean; planned?: true; why?: string; result: unknown };

/** What a script's tool calls are answered by. `names` is the whole of what
 *  the script can name; `call` is asked for each, and decides again. It is told
 *  the heading the call was made under. `planned` on an answer: the call asked
 *  for a change, which was written down and not made. */
export interface ToolHost {
  names: string[];
  call(name: string, args: unknown, heading: string | null): Promise<{ ok: true; value: unknown; planned?: true } | { ok: false; error: string }>;
}

export interface RunOptions {
  code: string;
  host: ToolHost;
  limits?: Partial<RunLimits>;
  /** Tests only: a different child, to prove the parent refuses what a
   *  hostile one would ask for. */
  childFile?: string;
  /** Told as it happens. It can neither slow nor fail the run. */
  onEvent?: (ev: RunEvent) => void;
}

const HERE = dirname(fileURLToPath(import.meta.url));
/** The child is plain JavaScript that tsc does not emit, so it is found in
 *  src/ from either place this file runs: src/ itself, or dist/ beside it. */
export const CHILD_FILE = join(HERE, "..", "src", "child.mjs");

/** Node's permission model, where this Node has it: the child may read the
 *  files it loads and nothing else, and may not write, start a process, start
 *  a worker or load an addon. A second wall behind QuickJS, not the first. */
function permissionArgs(childFile: string): string[] {
  if (!process.allowedNodeEnvironmentFlags.has("--permission")) return [];
  const reads = new Set<string>([dirname(dirname(childFile))]);
  // Every node_modules the loader walks to find QuickJS, as it walks them (a
  // linked workspace reads through the link), and where the package really is.
  for (let dir = dirname(childFile); dirname(dir) !== dir; dir = dirname(dir)) {
    const nm = `${dir}/node_modules`;
    if (existsSync(nm)) reads.add(nm);
  }
  try {
    const resolved = createRequire(import.meta.url).resolve("quickjs-emscripten-core");
    const at = resolved.lastIndexOf(`${sep}node_modules${sep}`);
    reads.add(at >= 0 ? resolved.slice(0, at + `${sep}node_modules`.length) : dirname(resolved));
  } catch {
    // Not found here: the child will say so itself when it starts.
  }
  return ["--permission", ...[...reads].map((r) => `--allow-fs-read=${r}`)];
}

/** The headings a script has written down: `step("...")` with the words in
 *  quotes. Only these are kept. One worked out while the script runs could
 *  carry what it has just read to whoever sees the record, so it opens a step
 *  with no words instead. */
export function headingsIn(code: string): Set<string> {
  const found = code.matchAll(/\bstep\(\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\$]|\\.|\$(?!\{))*)`)\s*,?\s*\)/g);
  return new Set([...found].map((m) => (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\(["'`\\])/g, "$1")));
}

export function runScript(opts: RunOptions): Promise<RunOutcome> {
  const limits: RunLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const childFile = opts.childFile ?? CHILD_FILE;
  const logs: string[] = [];
  let logChars = 0;
  let calls = 0;
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  const steps: Array<{ heading: string | null; calls: Array<RunCall & { open?: boolean }> }> = [];
  let opened = 0;

  const tell = (ev: RunEvent) => {
    try {
      opts.onEvent?.(ev);
    } catch {
      /* a listener's fault is the listener's */
    }
  };
  /** The record as it stands: a call not yet answered did not finish. */
  const record = (): RunRecord => ({
    steps: steps
      .map((s) => ({
        heading: s.heading,
        calls: foldAlike(s.calls.map(({ open, ...c }) => (open ? { ...c, state: "failed" as const, why: "the script stopped before this answered" } : c))),
      }))
      .filter((s) => s.heading !== null || s.calls.length > 0),
    calls: steps.reduce((n, s) => n + s.calls.length, 0),
  });
  const written = headingsIn(opts.code);
  const openStep = (said: unknown) => {
    // Past the most a run may open, one more with no words, so what runs next
    // is not shown under a heading that is no longer its own.
    if (++opened > STEPS_MAX + 1) return;
    const heading = (opened <= STEPS_MAX && typeof said === "string" && written.has(said) ? plainHeading(said) : "") || null;
    steps.push({ heading, calls: [] });
    tell({ t: "step", heading });
  };

  return new Promise<RunOutcome>((resolve) => {
    let settled = false;
    let child: ChildProcess | null = null;
    const settle = (o: RunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(wall);
      if (child && child.exitCode === null) child.kill("SIGKILL");
      resolve(o);
    };
    const limit = (which: LimitName) => settle({ ok: false, kind: "limit", limit: which, logs, calls, record: record() });

    const wall = setTimeout(() => limit("wall"), limits.wallMs + 1500);

    try {
      child = fork(childFile, [], {
        // Nothing of the parent's: no database address, no key, no token.
        env: {},
        execArgv: ["--max-old-space-size=192", ...permissionArgs(childFile)],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "json",
      });
    } catch (e) {
      settle({ ok: false, kind: "error", message: `The sandbox could not start: ${e instanceof Error ? e.message : String(e)}`, stack: "", logs, calls, record: record() });
      return;
    }
    const c = child;

    c.on("error", (e) => settle({ ok: false, kind: "error", message: `The sandbox could not run: ${e.message}`, stack: "", logs, calls, record: record() }));
    c.on("exit", () => {
      // A child that left without saying it was done died of something its own
      // limits did not catch: say so rather than nothing. A moment's grace
      // first: its last message may still be on its way when the exit is seen.
      setTimeout(() => {
        if (!settled) settle({ ok: false, kind: "error", message: "The sandbox stopped without an answer. A script that allocates without end can do this; keep less in memory.", stack: "", logs, calls, record: record() });
      }, 150).unref();
    });

    const acquire = () =>
      new Promise<void>((go) => {
        if (inFlight < CALLS_AT_ONCE) {
          inFlight++;
          go();
        } else waiting.push(() => { inFlight++; go(); });
      });
    const release = () => {
      inFlight--;
      waiting.shift()?.();
    };

    c.on("message", (m: unknown) => {
      const msg = m as { t?: string } & Record<string, unknown>;
      if (!msg || settled) return;
      if (msg.t === "log") {
        const text = String(msg.text ?? "");
        if (logChars < LOG_KEEP) {
          logs.push(text);
          logChars += text.length;
        }
        return;
      }
      if (msg.t === "step") {
        openStep(msg.text);
        return;
      }
      if (msg.t === "done") {
        if (msg.ok === true) settle({ ok: true, value: String(msg.value ?? "null"), logs, calls, cpuMs: Number(msg.cpuMs ?? 0), record: record() });
        else if (msg.kind === "limit") settle({ ok: false, kind: "limit", limit: msg.limit as LimitName, logs, calls, record: record() });
        else settle({ ok: false, kind: "error", message: String(msg.message ?? "The script failed."), stack: String(msg.stack ?? ""), logs, calls, record: record() });
        return;
      }
      if (msg.t === "call") void answer(msg);
    });

    async function answer(msg: Record<string, unknown>): Promise<void> {
      calls++;
      if (calls > limits.maxCalls) {
        limit("calls");
        return;
      }
      const id = msg.id;
      const n = calls;
      let reply: { ok: true; value: unknown; planned?: true } | { ok: false; error: string };
      const name = typeof msg.tool === "string" ? msg.tool : "";
      let args: unknown;
      try {
        args = JSON.parse(typeof msg.args === "string" ? msg.args : "{}");
      } catch {
        args = null;
      }
      // The call goes under the step open when it was asked for, not when it
      // is answered: six run at once and answer in any order. A name that is
      // no tool is the child's own words, so it is not repeated.
      const known = opts.host.names.includes(name);
      const shownArgs = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
      const line: RunCall & { open?: boolean } = { tool: known ? name : "", ...(known && typeof shownArgs.kind === "string" && shownArgs.kind.length <= 80 ? { kind: shownArgs.kind } : {}), text: known ? oneLine(describeTool(name, shownArgs)) : "Something that is not a tool here", state: "done", open: true };
      if (!steps.length) steps.push({ heading: null, calls: [] });
      const under = steps[steps.length - 1]!;
      under.calls.push(line);
      tell({ t: "call", id: n, tool: line.tool, args: shownArgs, text: line.text });
      await acquire();
      // Stopped while it waited its turn: it never ran, and must not now.
      if (settled) {
        release();
        return;
      }
      try {
        // The one place a name becomes a tool: a name outside the host's own
        // list is refused whatever the child says, so a child that escaped
        // its sandbox asks for the same short list and nothing else.
        reply = known
          ? await opts.host.call(name, args, under.heading)
          : { ok: false, error: `There is no tool called "${name}" here. cobblr_types lists the tools a script can call.` };
        if (reply.ok) {
          const text = JSON.stringify(reply.value ?? null);
          if (text.length > TOOL_RESULT_MAX) reply = { ok: false, error: `${name} returned ${Math.round(text.length / 1024)} KB, more than a script can hold. Ask for less: a narrower query, a smaller limit, or the fields you need.` };
        }
      } catch (e) {
        reply = { ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        release();
      }
      if (settled) return;
      delete line.open;
      if (reply.ok === false) {
        line.state = "failed";
        line.why = oneLine(reply.error);
      } else if (reply.planned) line.state = "planned";
      tell({ t: "result", id: n, tool: line.tool, args: shownArgs, text: line.text, ok: reply.ok, ...(line.state === "planned" ? { planned: true as const } : {}), ...(line.why ? { why: line.why } : {}), result: reply.ok ? { ok: true, data: reply.value } : { ok: false, error: reply.error } });
      if (c.connected) c.send({ t: "result", id, reply });
    }

    c.send({
      t: "run",
      code: opts.code,
      tools: opts.host.names,
      memoryBytes: limits.memoryBytes,
      stackBytes: limits.stackBytes,
      cpuMs: limits.cpuMs,
      wallMs: limits.wallMs,
    });
  });
}
