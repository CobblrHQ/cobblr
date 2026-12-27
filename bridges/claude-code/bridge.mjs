#!/usr/bin/env node
// claude-code-bridge — subscription-backed AI for a self-hosted Cobblr.
//
// An Ollama-compatible AND OpenAI-v1-compatible HTTP endpoint backed by the
// headless `claude` CLI, so a self-hoster's own Claude subscription powers
// their instance's AI through the existing "local server" provider seam.
// Productized from the ollama-claude-bridge prototype; the P1 additions are a
// degraded-state classification matrix, a serialized run queue, a response
// cache, and a /health that tells the truth. Spec:
// docs/design-decisions/claude-code-bridge-provider.md.
//
// WHY A HOST PROCESS: `claude` and its subscription login live on the HOST
// (~/.claude); anything that shells out to the CLI is host-privileged. The
// core api (a container) must never do this itself — the bridge is honest
// host infra, one more edge adapter.
//
// TERMS: a personal subscription powering a PERSONAL, SINGLE-TENANT instance.
// Never the engine behind a hosted/multi-tenant deployment.
//
// ROUTES
//   POST /api/chat             Ollama face  {model, messages, images?, format?, tools?, mcp?}
//   GET  /api/tags             connection probe
//   POST /v1/chat/completions  OpenAI face (vision via data: URIs, response_format, stream=1 terminal chunk)
//   GET  /v1/models            connection probe
//   POST /api/embeddings, /v1/embeddings -> 501 (claude has no embedder)
//   GET  /health               login/CLI/queue/cache/limit state — open, no auth
//
// ERRORS are classified (lib.mjs): auth_required 503, rate_limited 429 (+
// retry_after when the CLI names a reset), model_unavailable 400, timeout 504,
// queue_full 429, bad_output 502, cli_missing 503. Body shape:
//   { error: { code, message, retry_after?<seconds> } }
//
// SECURITY: set BRIDGE_TOKEN and every /api/* + /v1/* route requires
// `Authorization: Bearer <token>` (constant-time). Keep it LAN/tailnet-only
// regardless — the token is defense-in-depth, not an internet license.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, symlinkSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  classifyFailure,
  parseResetSeconds,
  TIMEOUT,
  BAD_OUTPUT,
  claudeModelFor,
  buildPrompt,
  claudeArgs,
  inheritedEnv,
  mcpToolNames,
  envelopeOf,
  scrub,
  extractJson,
  cacheKey,
  ResponseCache,
  RunQueue,
} from "./lib.mjs";
import { claudeInstall } from "./install.mjs";

const PORT = Number(process.env.BRIDGE_PORT || 8766);
const CLAUDE_MODEL = process.env.BRIDGE_MODEL || "sonnet";
let CLAUDE_BIN = process.env.BRIDGE_CLAUDE || "claude";
// The container carries no Claude Code: with a folder to keep it in, the pinned
// version is downloaded there on start (install.mjs). Naming a program turns
// this off.
const CLI_DIR = process.env.BRIDGE_CLAUDE ? "" : process.env.BRIDGE_CLI_DIR || "";
let install = null;
const TIMEOUT_MS = Number(process.env.BRIDGE_TIMEOUT_MS || 120000);
const MAX_BODY = 32 * 1024 * 1024; // base64 photos are large
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";
// A secret another program writes and this one reads on every request. Set and
// unreadable means refuse, never open.
const BRIDGE_TOKEN_FILE = process.env.BRIDGE_TOKEN_FILE || "";
// The container beside Cobblr (bridges/claude-code/README.md): the sign-in is a
// token in the environment, and the only MCP server it ever calls is its own
// Cobblr, whatever a request names.
const HELPER = process.env.BRIDGE_HELPER === "1";
const CONCURRENCY = Number(process.env.BRIDGE_CONCURRENCY || 2);
const MAX_WAITING = Number(process.env.BRIDGE_MAX_WAITING || 20);
const CACHE_TTL_MS = Number(process.env.BRIDGE_CACHE_TTL_MS || 15 * 60_000);

// Static MCP config (e.g. Home Assistant) — used when a client sends `tools:`.
const MCP_CONFIG_PATH = process.env.BRIDGE_MCP_CONFIG_PATH || "";
const MCP_ALLOWED_TOOLS = mcpToolNames(process.env.BRIDGE_MCP_ALLOWED_TOOLS, "mcp__home-assistant__*");
// Per-request MCP relay (Cobblr's Ask Cobb): client sends mcp:{token,workspace,url?}.
const MCP_RELAY_URL = process.env.BRIDGE_MCP_RELAY_URL || "";
const MCP_RELAY_ALLOWED_TOOLS = mcpToolNames(process.env.BRIDGE_MCP_RELAY_ALLOWED_TOOLS, "mcp__cobblr__*");
const MCP_RELAY_ALLOWED_HOSTS = new Set(
  [
    ...(MCP_RELAY_URL ? [safeHost(MCP_RELAY_URL)] : []),
    ...(process.env.BRIDGE_MCP_RELAY_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()),
  ].filter(Boolean),
);
function safeHost(u) {
  try {
    return new URL(u).host.toLowerCase();
  } catch {
    return "";
  }
}
function resolveRelayBase(reqUrl) {
  if (HELPER) return MCP_RELAY_URL;
  if (typeof reqUrl === "string" && reqUrl) {
    let parsed;
    try {
      parsed = new URL(reqUrl);
    } catch {
      return "";
    }
    if (parsed.protocol !== "https:") return "";
    if (!MCP_RELAY_ALLOWED_HOSTS.has(parsed.host.toLowerCase())) return "";
    return reqUrl.replace(/\/+$/, "");
  }
  return MCP_RELAY_URL;
}

function requestSecret() {
  if (!BRIDGE_TOKEN_FILE) return BRIDGE_TOKEN;
  try {
    return readFileSync(BRIDGE_TOKEN_FILE, "utf8").trim() || null;
  } catch {
    return null; // not written yet
  }
}

function authOk(req, secret) {
  if (secret === null) return false;
  if (!secret) return true;
  const got = Buffer.from(String(req.headers.authorization || ""));
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Everything that must never be printed or sent back. */
function secrets() {
  return [
    process.env.CLAUDE_CODE_OAUTH_TOKEN,
    process.env.ANTHROPIC_API_KEY,
    process.env.ANTHROPIC_AUTH_TOKEN,
    BRIDGE_TOKEN,
    requestSecret(),
  ];
}
const hasSignIn = () => !!(process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);

// ── observed state (what /health reports) ──────────────────────────
const queue = new RunQueue({ concurrency: CONCURRENCY, maxWaiting: MAX_WAITING });
const cache = new ResponseCache({ ttlMs: CACHE_TTL_MS });
const state = {
  cliVersion: null, // probed at startup
  login: "unknown", // unknown | ok | needed — reflects the LAST observed call
  lastRateLimit: null, // { at: iso, retry_after_s? }
  calls: { ok: 0, failed: 0 },
};

function noteResult(classified) {
  if (!classified) {
    state.calls.ok++;
    state.login = "ok";
    return;
  }
  state.calls.failed++;
  if (classified.code === "auth_required") state.login = "needed";
  if (classified.code === "rate_limited") {
    state.lastRateLimit = {
      at: new Date().toISOString(),
      ...(classified.retry_after_s ? { retry_after_s: classified.retry_after_s } : {}),
    };
  }
}

/** Read the CLI's JSON envelope: `{ result, usage: { input_tokens, … } }`.
 *
 *  Falls back to treating the output as plain text when it does not parse —
 *  an older `claude` that predates --output-format json still works, it just
 *  reports no usage. Better a bridge that keeps answering than one that breaks
 *  on an upgrade it cannot control.
 *
 *  Returns { text, usage } with usage null when unknown, so callers can OMIT
 *  the token fields rather than inventing a zero. */
/** Pull the text deltas out of one `--output-format stream-json` line.
 *
 *  The CLI emits newline-delimited JSON: hook chatter, an init block, then
 *  `stream_event` frames carrying Anthropic's own delta shape, then a final
 *  envelope with usage. Only the text deltas are of interest to a caller
 *  waiting to see words appear; everything else is noise TO THIS, and skipping
 *  an unknown line is deliberate — a new frame type must never break a reply.
 *
 *  Returns the text of a delta, or null for every other line. */
export function textDeltaOf(line) {
  const t = String(line ?? "").trim();
  if (!t.startsWith("{")) return null;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    return null; // a half-written line; the next chunk completes it
  }
  if (msg?.type !== "stream_event") return null;
  const ev = msg.event;
  if (ev?.type !== "content_block_delta") return null;
  const d = ev.delta;
  return d?.type === "text_delta" && typeof d.text === "string" ? d.text : null;
}

/** The usage numbers from the final envelope of a stream, if it carried any. */
export function streamUsageOf(line) {
  const t = String(line ?? "").trim();
  if (!t.startsWith("{")) return null;
  try {
    const msg = JSON.parse(t);
    // The last line of a stream run is the same envelope --output-format json
    // returns whole, so the accounting stays identical either way.
    return msg && typeof msg === "object" && msg.usage ? msg : null;
  } catch {
    return null;
  }
}

export function parseClaudeOutput(stdout) {
  const raw = String(stdout ?? "").trim();
  if (!raw.startsWith("{")) return { text: raw, usage: null };
  let env;
  try {
    env = JSON.parse(raw);
  } catch {
    return { text: raw, usage: null };
  }
  if (!env || typeof env !== "object" || typeof env.result !== "string") {
    return { text: raw, usage: null };
  }
  const u = env.usage && typeof env.usage === "object" ? env.usage : null;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  // Cache reads are input the model still processed, so count them: otherwise a
  // cached-heavy call looks near-free when it was not.
  const input =
    (num(u?.input_tokens) ?? 0) +
    (num(u?.cache_read_input_tokens) ?? 0) +
    (num(u?.cache_creation_input_tokens) ?? 0);
  const output = num(u?.output_tokens);
  const usage =
    u && (input > 0 || output !== undefined)
      ? { input_tokens: input, output_tokens: output ?? 0 }
      : null;
  return { text: env.result.trim(), usage };
}

/** Ollama-shaped usage fields, or NOTHING when the CLI did not report. Omitting
 *  is the point: a consumer can then say "not reported" instead of showing a
 *  zero nobody claimed. */
export function usageFields(usage) {
  if (!usage) return {};
  return { prompt_eval_count: usage.input_tokens, eval_count: usage.output_tokens };
}

// ── run claude headless (classified) ───────────────────────────────
// ── hermetic claude config: never leak the HOST's identity/context ──────────
// `claude -p` reads its config folder (history, projects, settings, memory,
// CLAUDE.md), so a bridge serving many workspaces put the bridge owner's
// identity into every chat. Each call gets a throwaway folder holding nothing
// but the sign-in: a linked credential file where the CLI logged in on this
// machine, nothing at all where a token is in the environment (a linked file
// that several runs refresh at once gets written back empty).
function isolatedRun() {
  const realCfg = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const root = mkdtempSync(join(tmpdir(), "cobblr-bridge-run-"));
  const cfg = join(root, "config");
  const work = join(root, "work");
  const home = join(root, "home");
  for (const dir of [cfg, work, home]) mkdirSync(dir, { mode: 0o700 });
  if (!hasSignIn()) {
    try {
      const cred = join(realCfg, ".credentials.json");
      if (existsSync(cred)) symlinkSync(cred, join(cfg, ".credentials.json"));
    } catch {
      /* if we can't link the credential, claude re-auths - never leak instead */
    }
  }
  return {
    root,
    work,
    env: {
      ...inheritedEnv(process.env),
      HOME: home,
      CLAUDE_CONFIG_DIR: cfg,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
      // With no built-in tools there is no tool search to find a deferred MCP
      // tool with, so they are all loaded.
      ENABLE_TOOL_SEARCH: "false",
    },
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    },
  };
}

/** Kill the run and everything it started: it leads its own process group, and
 *  a child left holding the pipe keeps a "finished" call open for ever. */
function killGroup(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}
const running = new Set();

function failure(message, classified) {
  const err = new Error(scrub(message, secrets()));
  err.classified = classified;
  return err;
}

function runClaudeRaw(prompt, { model, images = [], mcp, mcpConfigPath, onDelta, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    if (HELPER && !hasSignIn()) {
      return reject(failure("no token", { code: "token_missing", status: 503 }));
    }
    if (install) {
      const at = install.state();
      if (at.status !== "ready") {
        return reject(
          at.status === "failed"
            ? failure("Claude Code could not be downloaded", { code: "install_failed", status: 503, cause: at.cause })
            : failure("Claude Code is still downloading", { code: "installing", status: 503 }),
        );
      }
      CLAUDE_BIN = at.bin;
    }
    // Streaming is opt-in per call: only when somebody is listening for the
    // words. With no listener the whole-envelope path is untouched.
    const streaming = typeof onDelta === "function";
    let iso;
    let child;
    try {
      iso = isolatedRun();
      // The request's own photos are the only files in the run's folder.
      let asked = prompt;
      if (images.length) {
        const paths = images.map((b64, i) => {
          const path = join(iso.work, `photo-${i + 1}.${extForB64(b64)}`);
          writeFileSync(path, Buffer.from(b64, "base64"));
          return path;
        });
        asked =
          `Use the Read tool to open the image file(s) below, then answer the request.\n` +
          `IMAGE FILE(S):\n${paths.map((p) => `- ${p}`).join("\n")}\n\n${prompt}`;
      }
      // The read grant is written outside that folder, so Read cannot reach it.
      let cfgPath = mcpConfigPath || "";
      if (mcp) {
        cfgPath = join(iso.root, "mcp.json");
        writeFileSync(cfgPath, JSON.stringify(mcp), { mode: 0o600 });
      }
      const args = claudeArgs({
        streaming,
        model,
        withRead: images.length > 0,
        mcpConfigPath: cfgPath,
        allowedTools: mcp ? MCP_RELAY_ALLOWED_TOOLS : MCP_ALLOWED_TOOLS,
      });
      // The prompt goes in on stdin, never on the command line.
      child = spawn(CLAUDE_BIN, args, { stdio: ["pipe", "pipe", "pipe"], env: iso.env, cwd: iso.work, detached: true });
      child.stdin.on("error", () => {}); // a CLI that exits without reading
      child.stdin.end(asked);
    } catch (e) {
      iso?.cleanup();
      return reject(failure("spawn failed", classifyFailure({ spawnError: e })));
    }
    const cancel = () => killGroup(child);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    running.add(child);
    let out = "";
    let errText = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, TIMEOUT_MS);
    // Whole text accumulated from the deltas, so a reply never depends on the
    // final envelope carrying `result`; usage from that envelope when it does
    // arrive, so the accounting is identical either way.
    let streamed = "";
    let streamEnvelope = null;
    let pending = "";
    child.stdout.on("data", (d) => {
      out += d;
      if (!streaming) return;
      pending += d;
      const lines = pending.split("\n");
      pending = lines.pop() ?? ""; // a partial line waits for the next chunk
      for (const line of lines) {
        const delta = textDeltaOf(line);
        if (delta !== null) {
          streamed += delta;
          try {
            onDelta(delta);
          } catch {
            /* a broken listener must not break the reply */
          }
          continue;
        }
        const env = streamUsageOf(line);
        if (env) streamEnvelope = env;
      }
    });
    child.stderr.on("data", (d) => (errText += d));
    const done = () => {
      signal?.removeEventListener("abort", cancel);
      clearTimeout(timer);
      running.delete(child);
      killGroup(child);
      iso.cleanup();
    };
    child.on("error", (e) => {
      done();
      reject(failure(String(e.message ?? e), classifyFailure({ spawnError: e })));
    });
    // `exit`, then the pipes: anything the run left behind is killed first, so
    // it cannot hold them open.
    child.on("exit", () => killGroup(child));
    child.on("close", (code) => {
      done();
      if (signal?.aborted) return reject(signal.reason);
      if (timedOut) return reject(failure(`claude timed out after ${TIMEOUT_MS}ms`, TIMEOUT));
      const envelope = streaming ? streamEnvelope : envelopeOf(out);
      // A refused sign-in or a spent limit can arrive as a RESULT, on a zero
      // exit: `is_error` is what says it is not an answer.
      const refused = envelope?.is_error === true;
      if (code !== 0 || refused || (!out.trim() && /limit/i.test(errText))) {
        const said = envelope?.result || errText || out;
        const classified = classifyFailure({ stderr: errText, stdout: envelope ? JSON.stringify(envelope) : out });
        console.error(`claude exited ${code}: ${scrub(said, secrets()).slice(0, 300)}`);
        return reject(failure(classified.detail || `claude exited ${code}`, classified));
      }
      if (!streaming) return resolve(parseClaudeOutput(out));
      // The envelope's own `result` when it has one, otherwise what we
      // watched arrive. Same shape to the caller either way.
      const fromEnvelope = streamEnvelope ? parseClaudeOutput(JSON.stringify(streamEnvelope)) : null;
      const text = fromEnvelope?.text?.trim() ? fromEnvelope.text : streamed;
      if (!text.trim()) return reject(failure("claude streamed nothing", classifyFailure({ stderr: errText, stdout: out })));
      return resolve({ text, usage: fromEnvelope?.usage ?? null });
    });
  });
}
const runClaude = (prompt, opts) => queue.run(() => runClaudeRaw(prompt, opts), { signal: opts.signal });

function extForB64(b64) {
  if (b64.startsWith("/9j/")) return "jpg";
  if (b64.startsWith("R0lGOD")) return "gif";
  if (b64.startsWith("UklGR")) return "webp";
  return "png";
}

async function handleChat(body, onDelta, signal) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const jsonMode = body.format === "json" || body.format === "JSON" || (body.format !== null && typeof body.format === "object");
  const model = claudeModelFor(body.model, CLAUDE_MODEL);

  const images = [];
  for (const m of messages) {
    if (Array.isArray(m.images)) for (const b64 of m.images) if (typeof b64 === "string") images.push(b64);
  }
  const wantsTools = Array.isArray(body.tools) && body.tools.length > 0;
  const relay = body.mcp && typeof body.mcp === "object" ? body.mcp : null;

  // Per-request MCP relay (Ask Cobb) — live data, NEVER cached.
  const relayBase =
    !images.length && !jsonMode && relay && typeof relay.token === "string" && typeof relay.workspace === "string"
      ? resolveRelayBase(relay.url)
      : "";
  if (relayBase) {
    const url = `${relayBase}?workspace=${encodeURIComponent(relay.workspace)}`;
    const mcp = { mcpServers: { cobblr: { type: "http", url, headers: { Authorization: `Bearer ${relay.token}` } } } };
    const { text, usage } = await runClaude(buildPrompt(messages, { jsonMode: false }), { model, mcp, signal });
    return { message: { role: "assistant", content: text }, ...usageFields(usage) };
  }

  // Static MCP tool mode (e.g. Home Assistant) — live data, never cached.
  const useMcp = !images.length && !jsonMode && wantsTools && MCP_CONFIG_PATH && !relay;
  if (useMcp) {
    const turns = messages.filter((m) => m.role === "user" || m.role === "assistant");
    const parts = [
      "You have MCP tools available. Use them to answer the user's request from " +
        "live data. Answer in plain text, briefly. Do NOT narrate tool calls. If " +
        "a tool errors, say so rather than inventing.",
    ];
    if (turns.length > 1) {
      const history = turns
        .slice(0, -1)
        .map((t) => `${t.role === "assistant" ? "Assistant" : "User"}: ${typeof t.content === "string" ? t.content : ""}`)
        .join("\n");
      if (history) parts.push(`CONVERSATION SO FAR:\n${history}`);
    }
    const last = turns[turns.length - 1];
    if (last) parts.push(`USER: ${typeof last.content === "string" ? last.content : ""}`);
    const { text, usage } = await runClaude(parts.join("\n\n"), { model, mcpConfigPath: MCP_CONFIG_PATH, signal });
    return { message: { role: "assistant", content: text }, ...usageFields(usage) };
  }

  // Plain text / JSON / vision — cacheable (key on request content, not the
  // built prompt: vision prompts embed random temp paths).
  const key = cacheKey({ model, jsonMode, messages, format: body.format });
  const cached = body.no_cache === true ? undefined : cache.get(key);
  if (cached !== undefined) {
    // A cache hit really did spend nothing, so zero here is measured, not a
    // placeholder. `cached: true` says which kind of zero it is.
    return { message: { role: "assistant", content: cached }, prompt_eval_count: 0, eval_count: 0, cached: true };
  }

  const prompt = buildPrompt(messages, { jsonMode }) +
    (jsonMode && typeof body.format === "object" ? `\n\nJSON schema for the answer:\n${JSON.stringify(body.format)}` : "");
  // Deltas only on the plain-text path. A JSON-mode reply is parsed whole
  // and may be repaired by a second call, so streaming half of a value that
  // is about to be thrown away would be worse than not streaming at all.
  let { text: raw, usage } = await runClaude(prompt, {
    model,
    images,
    signal,
    ...(onDelta && !jsonMode ? { onDelta } : {}),
  });
  let content = jsonMode ? extractJson(raw) : raw;
  if (jsonMode) {
    // The format contract is strict: one repair retry, then a classified
    // bad_output — never a silent mangled reply.
    try {
      JSON.parse(content);
    } catch {
      const retry = await runClaude(
        `${prompt}\n\nYour previous reply was not valid JSON. It began: ${raw.slice(0, 200)}\n` +
          `Reply again with ONLY the valid JSON value.`,
        { model, images, signal },
      );
      raw = retry.text;
      // The repair cost tokens too; bill the caller for both attempts.
      if (retry.usage) {
        usage = usage
          ? {
              input_tokens: usage.input_tokens + retry.usage.input_tokens,
              output_tokens: usage.output_tokens + retry.usage.output_tokens,
            }
          : retry.usage;
      }
      content = extractJson(raw);
      try {
        JSON.parse(content);
      } catch {
        const err = new Error("model did not produce valid JSON after a repair retry");
        err.classified = BAD_OUTPUT;
        throw err;
      }
    }
  }
  signal?.throwIfAborted();
  cache.set(key, content);
  return { message: { role: "assistant", content }, ...usageFields(usage) };
}

// ── OpenAI v1 compatibility ────────────────────────────────────────
function openAiToInternal(body) {
  const messages = [];
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (typeof m.content === "string") {
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    const texts = [];
    const images = [];
    for (const part of Array.isArray(m.content) ? m.content : []) {
      if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
      if (part?.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
        if (typeof url === "string" && url.startsWith("data:")) {
          const b64 = url.slice(url.indexOf(",") + 1);
          if (b64) images.push(b64);
        } else if (url) {
          texts.push(`[image at ${url} — this bridge only accepts data: URIs for images]`);
        }
      }
    }
    messages.push({ role: m.role, content: texts.join("\n"), ...(images.length ? { images } : {}) });
  }
  return {
    model: body.model,
    messages,
    ...(body.response_format?.type === "json_object" ? { format: "json" } : {}),
    ...(body.response_format?.type === "json_schema" ? { format: body.response_format.json_schema?.schema } : {}),
    ...(Array.isArray(body.tools) && body.tools.length ? { tools: body.tools } : {}),
    ...(body.mcp && typeof body.mcp === "object" ? { mcp: body.mcp } : {}),
  };
}

function toOpenAiResponse(internal, model) {
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: internal.message, finish_reason: "stop" }],
    // Carry the real counts through the OpenAI shape too: this was a hardcoded
    // zero triple, so an OpenAI-speaking client learned nothing either.
    usage: {
      prompt_tokens: internal.prompt_eval_count ?? 0,
      completion_tokens: internal.eval_count ?? 0,
      total_tokens: (internal.prompt_eval_count ?? 0) + (internal.eval_count ?? 0),
    },
  };
}

function errorBody(e, face) {
  const c = e?.classified ?? { code: "upstream_error", status: 502 };
  const message = scrub(c.detail || String(e?.message || e), secrets());
  const more = { ...(c.retry_after_s ? { retry_after: c.retry_after_s } : {}), ...(c.resets ? { resets: c.resets } : {}), ...(c.cause ? { cause: c.cause } : {}) };
  if (face === "openai") {
    return {
      status: c.status,
      body: { error: { code: c.code, message, type: "api_error", ...more } },
    };
  }
  return {
    status: c.status,
    body: { error: { code: c.code, message, ...more } },
  };
}

const server = createServer((req, res) => {
  const send = (status, obj, extraHeaders = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
    res.end(JSON.stringify(obj));
  };

  if (req.method === "GET" && req.url === "/health") {
    const at = install?.state();
    return send(200, {
      ok: state.login !== "needed" && (!at || at.status === "ready"),
      ...(at ? { installed: at.status === "ready" } : {}),
      ...(at && at.status !== "ready"
        ? { install: at.status, ...(at.cause ? { cause: at.cause } : {}), message: `Claude Code ${install.version} ${at.status === "failed" ? "could not be downloaded; trying again" : "is still downloading"}` }
        : {}),
      model: CLAUDE_MODEL,
      cli: at ? (at.status === "ready" ? install.version : at.status) : (state.cliVersion ?? "unprobed"),
      login: state.login,
      ...(HELPER ? { token: hasSignIn() ? "set" : "missing" } : {}),
      auth: BRIDGE_TOKEN || BRIDGE_TOKEN_FILE ? "required" : "off",
      mcp: MCP_CONFIG_PATH ? "enabled" : "off",
      mcp_relay: MCP_RELAY_URL ? "enabled" : "off",
      queue: queue.depth,
      cache: { entries: cache.size, hits: cache.hits },
      last_rate_limit: state.lastRateLimit,
      calls: state.calls,
    });
  }
  const secret = requestSecret();
  if (secret === null) return send(503, { error: { code: "not_paired", message: "the request secret has not been written yet" } });
  if (!authOk(req, secret)) return send(401, { error: { code: "bad_secret", message: "unauthorized" } });

  if (req.method === "GET" && req.url === "/v1/models") {
    return send(200, {
      object: "list",
      data: ["sonnet", "opus", "haiku"].map((id) => ({ id, object: "model", created: 0, owned_by: "anthropic" })),
    });
  }
  if (req.method === "GET" && req.url === "/api/tags") {
    return send(200, { models: ["sonnet", "opus", "haiku"].map((name) => ({ name, model: name })) });
  }
  if (req.method === "POST" && (req.url === "/api/embeddings" || req.url === "/v1/embeddings")) {
    return send(501, { error: "claude has no embeddings endpoint — route embeddings to a real embedder" });
  }

  const isOpenAi = req.method === "POST" && req.url === "/v1/chat/completions";
  const isOllama = req.method === "POST" && req.url === "/api/chat";
  if (!isOpenAi && !isOllama) return send(404, { error: "not found" });

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  let raw = "";
  req.on("data", (c) => {
    raw += c;
    if (raw.length > MAX_BODY) req.destroy();
  });
  req.on("end", async () => {
    if (controller.signal.aborted) return;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(400, isOpenAi ? { error: { message: "invalid JSON body", type: "invalid_request_error" } } : { error: "invalid JSON body" });
    }
    const t0 = Date.now();
    // Real streaming: open the response BEFORE the model runs and write each
    // delta as it arrives. This used to await the whole reply and then emit
    // it as one chunk, which is a stream in shape only — the caller waited
    // exactly as long and then got everything at once, so a ninety-second
    // answer showed nothing for ninety seconds.
    const wantsStream = isOpenAi && !!body.stream;
    // Declared out here so the catch below can tell whether the response has
    // already begun.
    let streamOpen = false;
    let streamId = "";
    let streamCreated = 0;
    const openStream = () => {
      streamOpen = true;
      streamId = `chatcmpl-${Date.now().toString(36)}`;
      streamCreated = Math.floor(Date.now() / 1000);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        // Proxies buffer SSE by default, which turns a live stream back into
        // one lump at the end.
        "x-accel-buffering": "no",
      });
    };
    const writeChunk = (delta, finish) => {
      res.write(
        `data: ${JSON.stringify({
          id: streamId,
          object: "chat.completion.chunk",
          created: streamCreated,
          model: String(body.model ?? CLAUDE_MODEL),
          choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : { finish_reason: null }) }],
        })}\n\n`,
      );
    };
    const onDelta = wantsStream
      ? (text) => {
          if (!streamOpen) {
            openStream();
            writeChunk({ role: "assistant", content: "" });
          }
          writeChunk({ content: text });
        }
      : undefined;
    try {
      const internal = isOpenAi ? openAiToInternal(body) : body;
      const result = await handleChat(internal, onDelta, controller.signal);
      if (controller.signal.aborted) return;
      noteResult(null);
      console.log(`${new Date().toISOString()} ${req.url} ok ${Date.now() - t0}ms${result.cached ? " (cache)" : ""}`);
      if (isOpenAi) {
        const out = toOpenAiResponse(result, String(body.model ?? CLAUDE_MODEL));
        if (wantsStream) {
          // Nothing streamed: a cache hit, or a path that does not stream (JSON
          // mode). The reply still has to arrive in the shape the caller asked
          // for, so send it as one chunk rather than nothing.
          if (!streamOpen) {
            openStream();
            writeChunk({ role: "assistant", content: out.choices[0].message.content ?? "" });
          }
          writeChunk({}, "stop");
          res.write("data: [DONE]\n\n");
          return res.end();
        }
        return send(200, out);
      }
      return send(200, result);
    } catch (e) {
      if (controller.signal.aborted) return;
      noteResult(e?.classified ?? { code: "upstream_error" });
      const { status, body: eb } = errorBody(e, isOpenAi ? "openai" : "ollama");
      const retry = e?.classified?.retry_after_s;
      console.error(`${new Date().toISOString()} ${req.url} fail(${e?.classified?.code ?? "?"}) ${Date.now() - t0}ms: ${scrub(e?.message ?? e, secrets()).slice(0, 200)}`);
      // A failure AFTER the first delta cannot become a status code: the
      // headers went out with the stream. Say what happened inside the stream
      // and end it, or the caller waits on a socket that will never speak
      // again — which is the hang this whole change is about.
      if (streamOpen) {
        try {
          writeChunk({ content: `\n\n[${e?.classified?.code ?? "error"}] ${scrub(e?.message ?? e, secrets()).slice(0, 200)}` });
          writeChunk({}, "stop");
          res.write("data: [DONE]\n\n");
        } catch {
          /* the socket is already gone */
        }
        return res.end();
      }
      return send(status, eb, retry ? { "retry-after": String(retry) } : {});
    }
  });
});

// Probe the CLI version at startup so /health can say cli_missing before the
// first real call ever fails.
function probeCli() {
  try {
    const child = spawn(CLAUDE_BIN, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => (state.cliVersion = "missing"));
    child.on("close", (code) => {
      state.cliVersion = code === 0 ? out.trim().slice(0, 60) : "missing";
    });
  } catch {
    state.cliVersion = "missing";
  }
}

// Only run the service when this file IS the program. Importing it (a unit test
// reaching for a pure helper) used to probe the CLI and bind :8766 as a side
// effect, which fails or steals the port on any machine already running the
// bridge — including CI.
const isEntrypoint =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntrypoint) {
  if (CLI_DIR) {
    install = claudeInstall({
      dir: CLI_DIR,
      version: process.env.CLAUDE_CODE_VERSION || process.env.CLAUDE_CODE_PINNED_VERSION || "",
      spec: process.env.BRIDGE_CLI_PACKAGE || "",
    });
  } else probeCli();
  // A stopped container takes its runs with it.
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      for (const child of running) killGroup(child);
      install?.stop();
      process.exit(0);
    });
  }
  server.listen(PORT, () => {
    console.log(`claude-code-bridge listening on :${server.address().port} (model: ${CLAUDE_MODEL}, concurrency: ${CONCURRENCY})`);
  });
}

export { parseResetSeconds }; // re-export keeps lib importable through the entry too
