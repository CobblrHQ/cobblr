// The sandbox's inside: QuickJS compiled to WebAssembly, in a process the
// parent started with an EMPTY environment (no database address, no key, no
// token), talking to the parent over one IPC channel. Plain JavaScript on
// purpose: the parent forks this file by path, and nothing here may need a
// build step or the parent's type loader.
//
// What the script can reach is what QuickJS has and nothing the host adds
// except three functions, kept in a closure the script cannot name: one that
// asks the parent to call a tool, one that records a console line, one that
// opens a step (a heading, which the parent checks and cuts). There is no
// process, no require, no fetch, no import; the file system and the network
// are not in QuickJS at all.
//
// Limits held here: memory (QuickJS's own allocator), a CPU interrupt that
// counts only the time the script is computing (waiting on a tool is not
// compute), a wall clock. The parent holds the same wall clock and the call
// count, and kills this process if it does not answer.

// Only the one build this needs, not the umbrella package, which carries four
// builds (debug and asyncify among them) and eight megabytes the image would hold.
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";

// The most steps, and characters of one, that leave the sandbox. The parent
// holds its own smaller limits (platform-contract run-record.ts).
const STEPS_SENT_MAX = 60;
const STEP_CHARS_SENT_MAX = 400;

const send = (m) => new Promise((resolve) => process.send(m, () => resolve()));

process.once("message", (m) => {
  if (!m || m.t !== "run") return;
  run(m).catch((e) => finish({ t: "done", ok: false, kind: "error", message: `The sandbox failed to start: ${e instanceof Error ? e.message : String(e)}` }));
});

async function finish(msg) {
  await send(msg);
  process.exit(0);
}

async function run(m) {
  const { code, tools, memoryBytes, stackBytes, cpuMs, wallMs } = m;
  const started = performance.now();
  const QuickJS = await newQuickJSWASMModuleFromVariant(variant);
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(memoryBytes);
  rt.setMaxStackSize(stackBytes);

  // CPU: the time spent inside the VM, summed. The interrupt asks "is this
  // entry over budget", so a loop that never yields is stopped mid-loop.
  let cpuUsed = 0;
  let entered = 0;
  let stopped = null;
  rt.setInterruptHandler(() => {
    const now = performance.now();
    if (entered && cpuUsed + (now - entered) > cpuMs) {
      stopped = "cpu";
      return true;
    }
    if (now - started > wallMs) {
      stopped = "wall";
      return true;
    }
    return false;
  });
  const inVm = (f) => {
    entered = performance.now();
    try {
      return f();
    } finally {
      cpuUsed += performance.now() - entered;
      entered = 0;
    }
  };

  const ctx = rt.newContext();
  let calls = 0;
  let inflight = 0;
  let nextId = 0;
  const pending = new Map();
  let wake = null;
  let poked = false;
  const poke = () => {
    if (wake) {
      const w = wake;
      wake = null;
      w();
    } else poked = true;
  };

  const callFn = ctx.newFunction("__call", (toolH, argsH) => {
    const id = ++nextId;
    const deferred = ctx.newPromise();
    pending.set(id, deferred);
    calls++;
    inflight++;
    process.send({ t: "call", id, tool: ctx.getString(toolH), args: ctx.getString(argsH) });
    return deferred.handle;
  });
  ctx.setProp(ctx.global, "__call", callFn);
  callFn.dispose();

  const logFn = ctx.newFunction("__log", (textH) => {
    process.send({ t: "log", text: ctx.getString(textH) });
  });
  ctx.setProp(ctx.global, "__log", logFn);
  logFn.dispose();

  // Counted and cut out here, not in the prelude: a script can change what
  // its own strings do, and must not turn a heading into megabytes.
  let stepsSent = 0;
  const stepFn = ctx.newFunction("__step", (textH) => {
    if (++stepsSent > STEPS_SENT_MAX) return;
    process.send({ t: "step", text: ctx.getString(textH).slice(0, STEP_CHARS_SENT_MAX) });
  });
  ctx.setProp(ctx.global, "__step", stepFn);
  stepFn.dispose();

  process.on("message", (r) => {
    if (!r || r.t !== "result") return;
    const deferred = pending.get(r.id);
    if (!deferred) return;
    pending.delete(r.id);
    inflight--;
    const h = ctx.newString(JSON.stringify(r.reply));
    deferred.resolve(h);
    h.dispose();
    poke();
  });

  const wallTimer = setTimeout(() => {
    stopped = stopped ?? "wall";
    poke();
  }, wallMs);
  wallTimer.unref();

  const prelude = `
    (() => {
      const call = globalThis.__call;
      const log = globalThis.__log;
      const step = globalThis.__step;
      delete globalThis.__call;
      delete globalThis.__log;
      delete globalThis.__step;
      const show = (x) => {
        if (typeof x === "string") return x;
        try { const s = JSON.stringify(x); return s === undefined ? String(x) : s; } catch (e) { return String(x); }
      };
      const say = (...a) => { log(a.map(show).join(" ")); };
      globalThis.console = Object.freeze({ log: say, info: say, warn: say, error: say, debug: say });
      const open = (text) => { if (typeof text === "string") step(text); };
      Object.defineProperty(globalThis, "step", { value: Object.freeze(open), enumerable: true });
      const cobblr = {};
      for (const name of ${JSON.stringify(tools)}) {
        cobblr[name] = async (args) => {
          const reply = JSON.parse(await call(name, JSON.stringify(args === undefined ? {} : args)));
          if (reply.ok) return reply.value === undefined ? null : reply.value;
          throw new Error(reply.error);
        };
      }
      const names = Object.keys(cobblr);
      const guarded = new Proxy(cobblr, {
        get(target, prop) {
          if (typeof prop !== "string" || prop === "then" || prop === "toJSON" || Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
          throw new Error("There is no tool called cobblr." + prop + ". The tools a script can call: " + names.join(", ") + ". cobblr_types describes them.");
        },
        set() { return false; },
        defineProperty() { return false; },
        deleteProperty() { return false; },
      });
      Object.defineProperty(globalThis, "cobblr", { value: guarded, enumerable: true });
    })();
  `;

  const outcome = await drive();
  clearTimeout(wallTimer);
  await finish({ ...outcome, calls, cpuMs: Math.round(cpuUsed) });

  async function drive() {
    const pre = inVm(() => ctx.evalCode(prelude, "prelude.js"));
    if (pre.error) return { t: "done", ok: false, kind: "error", message: `The sandbox failed to start: ${JSON.stringify(ctx.dump(pre.error))}` };
    pre.value.dispose();

    // The script is the body of an async function, on the same first line, so
    // a line number in an error is the script's own.
    const first = inVm(() => ctx.evalCode(`(async () => {${code}\n})()`, "script.js"));
    if (first.error) return failed(ctx.dump(first.error));
    const promise = first.value;

    for (;;) {
      const jobs = inVm(() => rt.executePendingJobs());
      if (jobs.error) {
        const err = ctx.dump(jobs.error);
        jobs.error.dispose();
        return failed(err);
      }
      if (stopped) return limited(stopped);
      const state = ctx.getPromiseState(promise);
      if (state.type === "fulfilled") {
        let text;
        try {
          const dumped = ctx.dump(state.value);
          text = JSON.stringify(dumped === undefined ? null : dumped);
        } catch (e) {
          return { t: "done", ok: false, kind: "error", message: `The script returned something that is not plain data: ${e instanceof Error ? e.message : String(e)}` };
        }
        return { t: "done", ok: true, value: text };
      }
      if (state.type === "rejected") return failed(ctx.dump(state.error));
      if (inflight === 0 && !rt.hasPendingJob()) {
        return { t: "done", ok: false, kind: "error", message: "The script is waiting for something that can never happen (a promise nothing resolves)." };
      }
      if (poked) {
        poked = false;
        continue;
      }
      await new Promise((r) => {
        wake = r;
      });
      if (stopped) return limited(stopped);
    }
  }

  function limited(which) {
    return { t: "done", ok: false, kind: "limit", limit: which };
  }

  function failed(err) {
    const name = err && typeof err === "object" ? String(err.name ?? "Error") : "Error";
    const message = err && typeof err === "object" ? String(err.message ?? "") : String(err);
    if (stopped) return limited(stopped);
    if (name === "InternalError" && /out of memory/i.test(message)) return limited("memory");
    if (/interrupted/i.test(message)) return limited("cpu");
    const stack = err && typeof err === "object" && typeof err.stack === "string" ? err.stack : "";
    return { t: "done", ok: false, kind: "error", name, message, stack };
  }
}
