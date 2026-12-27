// claude-code-bridge — the pure, unit-tested half. No server, no spawn:
// classification of CLI failures, prompt assembly, the request cache and the
// serialized queue live here so `lib.test.mjs` can pin them without a Claude
// login. The server half (bridge.mjs) imports this.
//
// See docs/design-decisions/claude-code-bridge-provider.md for the spec this
// implements (P1: classification matrix + queue + cache + honest health).

import { createHash } from "node:crypto";

// ── failure classification ─────────────────────────────────────────
// `claude -p` failures all look like "exit non-zero + words on stderr" to a
// caller; the provider needs them CLASSIFIED so Cobblr can say "resting until
// 3pm" instead of a generic error. Signature matching is best-effort by
// design: CLI wording can drift between versions, so every pattern here is a
// lowercase substring/regex against stderr+stdout, and anything unrecognized
// falls through to a plain 502 upstream_error (never misclassified).

/** @typedef {{ code: string, status: number, retry_after_s?: number, detail?: string }} Classified */

/** The minutes past midnight it is now in `zone` (an IANA name the CLI printed),
 *  or null when this machine does not know that zone. */
function minutesNowIn(zone, now) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "numeric", hourCycle: "h23" })
      .formatToParts(new Date(now));
    const of = (type) => Number(parts.find((p) => p.type === type)?.value);
    return of("hour") * 60 + of("minute");
  } catch {
    return null;
  }
}

/** Parse a reset moment out of a usage-limit message. Shapes seen: a trailing
 *  `|<unix-epoch-seconds>`, "resets 3am" and "resets 9am (America/New_York)".
 *  Returns seconds-until-reset (>= 60), or undefined (a named day such as
 *  "resets Mon 12:00am" is left to the CLI's own words). `now` is injectable
 *  for tests. */
export function parseResetSeconds(text, now = Date.now()) {
  const epoch = text.match(/\|\s*(\d{10})(?:\D|$)/);
  if (epoch) {
    const secs = Math.floor(Number(epoch[1]) - now / 1000);
    if (secs > 0) return Math.max(60, secs);
  }
  const at = text.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i);
  if (at) {
    let h = Number(at[1]);
    const min = Number(at[2] ?? 0);
    const ampm = (at[3] ?? "").toLowerCase();
    if (ampm === "pm" && h < 12) h += 12;
    if (ampm === "am" && h === 12) h = 0;
    const there = at[4] ? minutesNowIn(at[4], now) : null;
    if (there !== null) {
      const wait = (h * 60 + min - there + 1440) % 1440 || 1440;
      return Math.max(60, wait * 60);
    }
    const d = new Date(now);
    d.setHours(h, min, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1); // "resets 3am" said at 9pm = tomorrow
    return Math.max(60, Math.floor((d.getTime() - now) / 1000));
  }
  return undefined;
}

/** The CLI's own words for when a limit lifts ("9am (America/New_York)",
 *  "Mon 12:00am"), to be repeated to the person as written. */
export function resetWords(text) {
  const m = text.match(/\bresets?\s+(?:at\s+)?((?:[A-Z][a-z]{2,8}\.?\s+(?:\d{1,2},?\s+(?:at\s+)?)?)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*\([A-Za-z_+\-/0-9 ]+\))?)/);
  return m?.[1]?.trim();
}

/** Every credential in `secrets`, and anything shaped like an Anthropic key or
 *  token, blanked. Applied to all text that leaves the process. */
export function scrub(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 6) out = out.split(s).join("[redacted]");
  }
  return out
    .replace(/sk-ant-[A-Za-z0-9_\-]{6,}/g, "[redacted]")
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[redacted]");
}

/** What a `--output-format json` run printed, when it is that envelope. */
export function envelopeOf(stdout) {
  const lines = String(stdout ?? "").trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const env = JSON.parse(line);
      if (env && typeof env === "object" && typeof env.result === "string") return env;
    } catch {
      /* not this line */
    }
  }
  return null;
}

/** Classify a failed CLI run into the spec's matrix. `spawnError` is the
 *  Error from a failed spawn (ENOENT = CLI missing); otherwise pass the exit
 *  output. Timeout is classified by the CALLER (it knows it fired the watchdog)
 *  via TIMEOUT below. Only what the CLI SAID is read: the JSON envelope's
 *  bookkeeping names models and tokens, and matched almost anything. */
export function classifyFailure({ spawnError, stderr = "", stdout = "" }, now = Date.now()) {
  if (spawnError) {
    if (/ENOENT/.test(String(spawnError.code ?? spawnError.message))) {
      return { code: "cli_missing", status: 503, detail: "claude CLI not found on PATH" };
    }
    return { code: "spawn_failed", status: 503, detail: String(spawnError.message ?? spawnError).slice(0, 300) };
  }
  const env = envelopeOf(stdout);
  const said = `${stderr}\n${env ? env.result : stdout}`;
  const text = said.toLowerCase();
  if (/hit your [\w .]{0,30}limit|usage limit|rate limit|limit reached|too many requests/.test(text)) {
    const retry = parseResetSeconds(said, now);
    const resets = resetWords(said);
    return { code: "rate_limited", status: 429, ...(retry ? { retry_after_s: retry } : {}), ...(resets ? { resets } : {}) };
  }
  if (/issue with the selected model|model[^\n]{0,60}(?:not (?:found|available|supported)|unavailable|invalid)|(?:invalid|unknown) model|not have access to (?:the |this )?model/.test(text)) {
    return { code: "model_unavailable", status: 400 };
  }
  if (/not logged in|log ?in\b|logged out|authenticat|invalid api key|credential|oauth|expired|revoked|api error: 40[13]|does not have access to claude/.test(text)) {
    return { code: "auth_required", status: 503, detail: "bridge host needs `claude` login" };
  }
  if (/overloaded|529/.test(text)) {
    return { code: "overloaded", status: 429, retry_after_s: 60 };
  }
  return { code: "upstream_error", status: 502, detail: said.trim().slice(0, 300) };
}

/** The watchdog-kill classification (the caller knows the timeout fired). */
export const TIMEOUT = Object.freeze({ code: "timeout", status: 504 });

/** Queue-full classification (no reset time — retry with backoff). */
export const QUEUE_FULL = Object.freeze({ code: "queue_full", status: 429 });

/** Bad structured output after the repair retry. */
export const BAD_OUTPUT = Object.freeze({ code: "bad_output", status: 502 });

// ── what the CLI may do ────────────────────────────────────────────
// A prompt carries other people's text (a receipt, a label in a photo, a
// record's notes), so the run gets no shell, no file writes and no web: the
// only built-in tool is Read, and only when the request brought a photo, which
// sits in the run's own empty folder. `--restricted` and dontAsk keep Read
// inside that folder, so /proc and the credential are out of reach.
// Folders that hold credentials, and /proc. Reads outside the run's folder are
// already refused; this holds even if the CLI's idea of "inside" widens.
const DENIED_READS = ["/run", "/proc", "/etc", "/home", "/var/home", "/root", "/var/lib", "/var/cobblr"].map((d) => `Read(/${d}/**)`);
const RUN_SETTINGS = JSON.stringify({
  permissions: { blockReadsOutsideWorkingDirectories: true, deny: DENIED_READS },
});

// What a run inherits, by name. Everything else stays with the server.
// BRIDGE_PASS_ENV adds names, for a setup that needs one more.
const INHERITED = [
  "PATH", "LANG", "LC_ALL", "TZ", "TMPDIR", "SystemRoot",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "DISABLE_UPDATES",
  // The sign-in, and nothing else that is secret.
  "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
];

export function inheritedEnv(from) {
  const extra = String(from.BRIDGE_PASS_ENV || "").split(/[,\s]+/).filter(Boolean);
  return Object.fromEntries([...INHERITED, ...extra].filter((k) => from[k]).map((k) => [k, from[k]]));
}

/** The only names an MCP run may be allowed: MCP tools, never a built-in one,
 *  whatever the configuration variable says. */
export function mcpToolNames(list, fallback) {
  const names = String(list || "").split(/[,\s]+/).filter((n) => n.startsWith("mcp__") && !n.includes("("));
  return names.length ? names.join(",") : fallback;
}

export function claudeArgs({ streaming = false, model, withRead = false, mcpConfigPath = "", allowedTools = "" }) {
  return [
    "-p",
    "--output-format",
    ...(streaming ? ["stream-json", "--include-partial-messages", "--verbose"] : ["json"]),
    "--model", model,
    "--restricted",
    "--permission-mode", "dontAsk",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--settings", RUN_SETTINGS,
    "--disallowedTools", "mcp__claude-artifacts",
    "--tools", withRead ? "Read" : "",
    ...(mcpConfigPath ? ["--mcp-config", mcpConfigPath, "--allowedTools", allowedTools] : []),
  ];
}

// ── model mapping ──────────────────────────────────────────────────
// Client model names are cosmetic (an Ollama client says "llama3.2"); honour a
// named Claude tier, else the configured default. A full Claude model id is a
// choice somebody made ("claude-sonnet-5-5" from a model picker) and goes to
// the CLI as written: collapsing it to "sonnet" ran whatever the CLI's alias
// meant that day instead.
export function claudeModelFor(model, fallback = "sonnet") {
  const m = String(model || "").toLowerCase();
  if (/^claude-[a-z0-9.-]+$/.test(m)) return m;
  if (m.includes("haiku")) return "haiku";
  if (m.includes("opus")) return "opus";
  if (m.includes("sonnet")) return "sonnet";
  return fallback;
}

// ── prompt assembly ────────────────────────────────────────────────
/** Flatten an Ollama-style message array into one self-contained prompt for
 *  `claude -p`: system turns become an instruction block, earlier turns the
 *  conversation, the trailing user turn the live message. */
export function buildPrompt(messages, { jsonMode }) {
  const sys = [];
  const turns = [];
  for (const msg of messages) {
    const content = typeof msg.content === "string" ? msg.content : "";
    if (msg.role === "system") sys.push(content);
    else turns.push({ role: msg.role, content });
  }
  const parts = [];
  if (sys.length) parts.push(`SYSTEM INSTRUCTIONS:\n${sys.join("\n\n")}`);
  if (turns.length > 1) {
    const history = turns
      .slice(0, -1)
      .map((t) => `${t.role === "assistant" ? "Assistant" : "User"}: ${t.content}`)
      .join("\n");
    if (history) parts.push(`CONVERSATION SO FAR:\n${history}`);
  }
  const last = turns[turns.length - 1];
  if (last) parts.push(`CURRENT USER MESSAGE:\n${last.content}`);
  if (jsonMode) {
    parts.push(
      "Respond with ONLY the JSON the instructions describe — a single " +
        "JSON value, no markdown code fences, no commentary before or after.",
    );
  }
  return parts.join("\n\n");
}

/** Pull the JSON value out of a model reply: drop ``` fences, then slice from
 *  the first { or [ to its matching last } or ]. */
export function extractJson(text) {
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fence?.[1]) t = fence[1].trim();
  const firstObj = t.indexOf("{");
  const firstArr = t.indexOf("[");
  const start = firstArr === -1 ? firstObj : firstObj === -1 ? firstArr : Math.min(firstObj, firstArr);
  if (start > 0) {
    const open = t[start];
    const close = open === "{" ? "}" : "]";
    const end = t.lastIndexOf(close);
    if (end > start) t = t.slice(start, end + 1);
  }
  return t;
}

// ── response cache ─────────────────────────────────────────────────
// Content-hash cache over the REQUEST (model + format + full messages incl.
// image bytes), not the built prompt — vision prompts embed random temp-file
// paths that would defeat a prompt-keyed cache. Successful replies only; the
// MCC/tool paths are never cached (their answers depend on live data).

export function cacheKey({ model, jsonMode, messages, format }) {
  const h = createHash("sha256");
  h.update(String(model));
  h.update(JSON.stringify(format ?? null));
  h.update(jsonMode ? "json" : "text");
  for (const m of messages ?? []) {
    h.update(`${m.role ?? ""}${typeof m.content === "string" ? m.content : ""}`);
    for (const img of Array.isArray(m.images) ? m.images : []) h.update(`${img}`);
  }
  return h.digest("hex");
}

export class ResponseCache {
  constructor({ ttlMs = 15 * 60_000, maxEntries = 500 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.map = new Map();
    this.hits = 0;
  }
  get(key, now = Date.now()) {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (now - e.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    this.hits++;
    // refresh LRU position
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }
  set(key, value, now = Date.now()) {
    this.map.delete(key);
    this.map.set(key, { value, at: now });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
  get size() {
    return this.map.size;
  }
}

// ── serialized queue ───────────────────────────────────────────────
// Process-per-call is the worst shape for a burst: a small concurrency cap +
// bounded FIFO keeps the box sane and latency predictable. Beyond the bound
// the caller gets QUEUE_FULL (retry with backoff) instead of a pile-up.

export class RunQueue {
  constructor({ concurrency = 2, maxWaiting = 20 } = {}) {
    this.concurrency = concurrency;
    this.maxWaiting = maxWaiting;
    this.active = 0;
    this.waiting = [];
  }
  /** Run `fn` under the cap. Rejects with {classified: QUEUE_FULL} when the
   *  wait line is at its bound. */
  run(fn, { signal } = {}) {
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const index = this.waiting.indexOf(task);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(signal.reason);
      };
      const task = async () => {
        signal?.removeEventListener("abort", cancel);
        if (signal?.aborted) return reject(signal.reason);
        this.active++;
        try {
          resolve(await fn());
        } catch (e) {
          reject(e);
        } finally {
          this.active--;
          const next = this.waiting.shift();
          if (next) next();
        }
      };
      if (signal?.aborted) return reject(signal.reason);
      if (this.active < this.concurrency) void task();
      else if (this.waiting.length >= this.maxWaiting) {
        const err = new Error("queue full");
        err.classified = QUEUE_FULL;
        reject(err);
      } else {
        this.waiting.push(task);
        signal?.addEventListener("abort", cancel, { once: true });
      }
    });
  }
  get depth() {
    return { active: this.active, waiting: this.waiting.length };
  }
}
