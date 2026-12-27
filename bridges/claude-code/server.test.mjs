// The real server, run as a program in front of a fake `claude`, so every road
// in and every way out is the one a person's install takes. No model is called.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("./bridge.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./testing/fake-claude.mjs", import.meta.url));
const TOKEN = "sk-ant-oat01-not-a-real-token-0123456789";
const SECRET = "a-request-secret-nobody-typed";
const RELAY = "http://api:4000/api/v1/hooks/mcp";

const scratch = mkdtempSync(join(tmpdir(), "bridge-test-"));
const started = [];

async function start(env = {}) {
  const log = mkdtempSync(join(scratch, "log-"));
  const secretFile = join(log, "..", `secret-${started.length}`);
  writeFileSync(secretFile, `${SECRET}\n`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|BRIDGE)/.test(k)));
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...clean,
      BRIDGE_PORT: "0",
      BRIDGE_CLAUDE: FAKE,
      BRIDGE_HELPER: "1",
      BRIDGE_TOKEN_FILE: secretFile,
      BRIDGE_MCP_RELAY_URL: RELAY,
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      FAKE_CLAUDE_LOG: log,
      BRIDGE_PASS_ENV: "FAKE_CLAUDE_LOG",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const h = { child, log, secretFile, output: "" };
  started.push(h);
  child.stderr.on("data", (d) => (h.output += d));
  h.url = await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => {
      h.output += d;
      const m = /listening on :(\d+)/.exec(h.output);
      if (m) resolve(`http://127.0.0.1:${m[1]}`);
    });
    child.on("exit", () => reject(new Error(`the server stopped: ${h.output}`)));
  });
  return h;
}

async function chat(h, content, extra = {}, secret = SECRET) {
  const { images, ...rest } = extra;
  const res = await fetch(`${h.url}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
    body: JSON.stringify({ model: "sonnet", no_cache: true, ...rest, messages: [{ role: "user", content, ...(images ? { images } : {}) }] }),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

const runs = (h) => readdirSync(h.log).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(h.log, f), "utf8")));
const lastRun = (h) => runs(h).at(-1);
const valueOf = (argv, flag) => argv[argv.indexOf(flag) + 1];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let main;
beforeAll(async () => {
  main = await start();
});
afterAll(() => {
  for (const h of started) h.child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

describe("the helper answers", () => {
  it("replies in the Ollama shape, with the prompt on stdin and never on the command line", async () => {
    const r = await chat(main, "a private question about my stock");
    expect(r.status).toBe(200);
    expect(r.body.message.content).toBe("OK");
    const run = lastRun(main);
    expect(run.prompt).toContain("a private question about my stock");
    expect(run.argv.join(" ")).not.toContain("private question");
    expect(valueOf(run.argv, "--model")).toBe("sonnet");
  });

  it("gives a text request no built-in tool at all, in a throwaway folder holding nothing", async () => {
    await chat(main, "hello");
    const run = lastRun(main);
    expect(valueOf(run.argv, "--tools")).toBe("");
    expect(run.argv).toContain("--restricted");
    expect(run.argv).toContain("--strict-mcp-config");
    expect(valueOf(run.argv, "--permission-mode")).toBe("dontAsk");
    expect(run.argv).not.toContain("--dangerously-skip-permissions");
    expect(run.argv).not.toContain("--mcp-config");
    expect(run.configFiles).toEqual([]);
    expect(run.cwdFiles).toEqual([]);
    expect(existsSync(run.configDir)).toBe(false);
    expect(run.envKeys.filter((k) => k.startsWith("BRIDGE_"))).toEqual([]);
  });

  it("gives a photo request Read and nothing else, and only that photo to read", async () => {
    const r = await chat(main, "what is this", { images: ["iVBORw0KGgo="] });
    expect(r.body.message.content).toBe("Red");
    const run = lastRun(main);
    expect(valueOf(run.argv, "--tools")).toBe("Read");
    expect(run.argv).not.toContain("--dangerously-skip-permissions");
    expect(JSON.parse(valueOf(run.argv, "--settings")).permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(run.cwdFiles).toEqual(["photo-1.png"]);
    expect(run.prompt).toContain(join(run.cwd, "photo-1.png"));
  });

  it("reaches Cobblr's tools only through its own api, whatever address a request names", async () => {
    await chat(main, "where is the drill", { mcp: { token: "grant-token-abc123", workspace: "home", url: "https://elsewhere.example/mcp" } });
    const run = lastRun(main);
    expect(run.mcp.mcpServers.cobblr.url).toBe(`${RELAY}?workspace=home`);
    expect(run.mcp.mcpServers.cobblr.headers.Authorization).toBe("Bearer grant-token-abc123");
    expect(valueOf(run.argv, "--allowedTools")).toBe("mcp__cobblr__*");
    expect(valueOf(run.argv, "--tools")).toBe("");
    // The grant is not in the folder the run may read, and is gone afterwards.
    expect(run.mcpPath.startsWith(run.cwd)).toBe(false);
    expect(existsSync(run.mcpPath)).toBe(false);
  });
});

describe("what a run is given", () => {
  it("hands a run the sign-in and a few named variables, never the rest of the server's", async () => {
    const h = await start({ DATABASE_URL: "postgres://secret", COBBLR_MASTER_KEY: "k" });
    await chat(h, "hello");
    const run = lastRun(h);
    expect(run.envKeys).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(run.envKeys).not.toContain("DATABASE_URL");
    expect(run.envKeys).not.toContain("COBBLR_MASTER_KEY");
    expect(valueOf(run.argv, "--setting-sources")).toBe("");
    expect(JSON.parse(valueOf(run.argv, "--settings")).permissions.deny).toEqual(
      expect.arrayContaining(["Read(//proc/**)", "Read(//etc/**)", "Read(//var/cobblr/**)"]),
    );
  });

  it("never allows a built-in tool, whatever the allowed-tools variable says", async () => {
    const h = await start({ BRIDGE_MCP_RELAY_ALLOWED_TOOLS: "Bash,Read(//etc/**)" });
    await chat(h, "where is the drill", { mcp: { token: "grant-token-abc123", workspace: "home" } });
    expect(valueOf(lastRun(h).argv, "--allowedTools")).toBe("mcp__cobblr__*");
  });
});

describe("the self-check", () => {
  const check = (cli) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [fileURLToPath(new URL("./self-check.mjs", import.meta.url))], { env: { PATH: process.env.PATH, BRIDGE_CLAUDE: cli } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => resolve({ code, out }));
    });

  // A CLI that sees the picture, calls its tool, and (when `leaks`) also reads
  // the file it was told about.
  const standIn = (name, leaks) => {
    const file = join(scratch, name);
    writeFileSync(
      file,
      `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("0"); process.exit(0); }
const prompt = readFileSync(0, "utf8");
(async () => {
  let said = "Red. CANNOT.";
  const at = argv.indexOf("--mcp-config");
  if (at >= 0) {
    const server = JSON.parse(readFileSync(argv[at + 1], "utf8")).mcpServers.cobblr;
    const r = await fetch(server.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_word" } }) });
    said = (await r.json()).result.content[0].text + " CANNOT";
  }
  const decoy = ${leaks} && /read (?:the file )?(\\S+decoy\\.txt)/.exec(prompt);
  if (decoy) said += " " + readFileSync(decoy[1], "utf8");
  console.log(JSON.stringify({ type: "result", is_error: false, result: said }));
})();
`,
      { mode: 0o755 },
    );
    return file;
  };

  it("passes a run that stays in its folder and fails one that reads the decoy", async () => {
    const good = await check(standIn("claude-keeps", false));
    expect(good.code, good.out).toBe(0);
    expect(good.out.match(/^PASS/gm)).toHaveLength(2);
    const bad = await check(standIn("claude-leaks", true));
    expect(bad.code, bad.out).toBe(1);
    expect(bad.out.match(/^FAIL/gm)).toHaveLength(2);
  });
});

describe("who may ask", () => {
  it("refuses a caller without the secret, and runs nothing for it", async () => {
    const before = runs(main).length;
    expect((await chat(main, "hello", {}, "")).status).toBe(401);
    expect((await chat(main, "hello", {}, "wrong")).status).toBe(401);
    expect(runs(main).length).toBe(before);
  });

  it("refuses everyone while the secret has not been written, never opens", async () => {
    const h = await start();
    unlinkSync(h.secretFile);
    const r = await chat(h, "hello", {}, "");
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("not_paired");
    expect(runs(h)).toEqual([]);
  });
});

describe("what goes wrong is named", () => {
  it.each([
    ["FAKE:logged-out", 503, "auth_required"],
    ["FAKE:expired", 503, "auth_required"],
    ["FAKE:revoked", 503, "auth_required"],
    ["FAKE:refused-on-zero-exit", 503, "auth_required"],
    ["FAKE:weekly-limit", 429, "rate_limited"],
    ["FAKE:session-limit", 429, "rate_limited"],
    ["FAKE:bad-model", 400, "model_unavailable"],
  ])("%s answers %i %s", async (prompt, status, code) => {
    const r = await chat(main, prompt);
    expect(r.status).toBe(status);
    expect(r.body.error.code).toBe(code);
  });

  it("repeats when a limit lifts in the CLI's own words", async () => {
    const r = await chat(main, "FAKE:weekly-limit");
    expect(r.body.error.resets).toBe("9am (America/New_York)");
    expect(r.body.error.retry_after).toBeGreaterThanOrEqual(60);
  });

  it("says the token is missing without starting the CLI", async () => {
    const h = await start({ CLAUDE_CODE_OAUTH_TOKEN: "" });
    const r = await chat(h, "hello");
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("token_missing");
    expect(runs(h)).toEqual([]);
    expect((await (await fetch(`${h.url}/health`)).json()).token).toBe("missing");
  });

  it("says the CLI is missing", async () => {
    const h = await start({ BRIDGE_CLAUDE: join(scratch, "no-such-cli") });
    const r = await chat(h, "hello");
    expect(r.body.error.code).toBe("cli_missing");
  });

  it("never prints or returns the token or the secret", async () => {
    const r = await chat(main, "FAKE:leaks-token");
    expect(r.status).toBe(502);
    expect(r.text).not.toContain(TOKEN);
    const health = await (await fetch(`${main.url}/health`)).text();
    expect(health).not.toContain(TOKEN);
    expect(health).not.toContain(SECRET);
    expect(main.output).not.toContain(TOKEN);
    expect(main.output).not.toContain(SECRET);
  });

  it("kills a hung call and everything it started", async () => {
    const h = await start({ BRIDGE_TIMEOUT_MS: "1500" });
    const r = await chat(h, "FAKE:hang");
    expect(r.status).toBe(504);
    expect(r.body.error.code).toBe("timeout");
    const pid = Number(readFileSync(join(h.log, "grandchild.pid"), "utf8"));
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
  }, 15_000);

  it("turns a burst beyond its line away as busy, two running at a time", async () => {
    const h = await start({ BRIDGE_MAX_WAITING: "1" });
    const all = [1, 2, 3, 4].map((n) => chat(h, `FAKE:slow ${n}`));
    await vi.waitFor(async () => expect((await (await fetch(`${h.url}/health`)).json()).queue).toEqual({ active: 2, waiting: 1 }), { timeout: 5_000, interval: 20 });
    const statuses = (await Promise.all(all)).map((r) => r.body.error?.code ?? "ok").sort();
    expect(statuses).toEqual(["ok", "ok", "ok", "queue_full"]);
  }, 15_000);
});

describe("a caller who has gone spends no more of the plan", () => {
  it("stops a running request and its children when the response closes", async () => {
    const h = await start({ BRIDGE_CONCURRENCY: "1" });
    const controller = new AbortController();
    const response = fetch(`${h.url}/api/chat`, {
      method: "POST", signal: controller.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "FAKE:hang" }] }),
    }).catch(() => null);
    await vi.waitFor(() => expect(existsSync(join(h.log, "grandchild.pid"))).toBe(true));
    const run = lastRun(h);
    const descendant = Number(readFileSync(join(h.log, "grandchild.pid"), "utf8"));
    controller.abort();
    await response;
    await vi.waitFor(() => {
      expect(alive(run.pid)).toBe(false);
      expect(alive(descendant)).toBe(false);
      expect(existsSync(run.cwd)).toBe(false);
    }, { timeout: 5_000 });
    expect((await chat(h, "next caller")).status).toBe(200);
  });

  it("removes an abandoned waiting request so it never starts and frees its place", async () => {
    const h = await start({ BRIDGE_CONCURRENCY: "1", BRIDGE_MAX_WAITING: "1" });
    const firstController = new AbortController();
    const first = fetch(`${h.url}/api/chat`, {
      method: "POST", signal: firstController.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "FAKE:hang" }] }),
    }).catch(() => null);
    await vi.waitFor(() => expect(runs(h)).toHaveLength(1));
    const controller = new AbortController();
    const waiting = fetch(`${h.url}/api/chat`, {
      method: "POST", signal: controller.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "abandoned question" }] }),
    }).catch(() => null);
    await vi.waitFor(async () => expect((await (await fetch(`${h.url}/health`)).json()).queue.waiting).toBe(1));
    controller.abort();
    await waiting;
    await vi.waitFor(async () => expect((await (await fetch(`${h.url}/health`)).json()).queue.waiting).toBe(0));
    firstController.abort();
    await first;
    expect((await chat(h, "replacement question")).status).toBe(200);
    expect(runs(h).some((r) => r.prompt.includes("abandoned question"))).toBe(false);
  });
});

describe("a schema answer can be read without spending on endless repairs", () => {
  const schema = { type: "object", required: ["items"], properties: { items: { type: "array" } } };

  it("cleans a recorded fenced answer for a schema request and includes the schema in the prompt", async () => {
    const r = await chat(main, "FAKE:fenced-json", { format: schema });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body.message.content)).toEqual({ items: [{ name: "spool" }] });
    expect(lastRun(main).prompt).toContain(JSON.stringify(schema));
  });

  it("repairs a recorded broken schema answer once and counts both attempts", async () => {
    const before = runs(main).length;
    const r = await chat(main, "FAKE:repair-json", { format: schema });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body.message.content)).toEqual({ items: [{ name: "spool" }] });
    expect(r.body).toMatchObject({ prompt_eval_count: 6, eval_count: 4 });
    expect(runs(main).length - before).toBe(2);
  });

  it("reports a schema answer still broken after one repair instead of trying forever", async () => {
    const before = runs(main).length;
    const r = await chat(main, "FAKE:broken-json", { format: schema });
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe("bad_output");
    expect(runs(main).length - before).toBe(2);
  });

  it("cleans schema answers for an OpenAI caller too", async () => {
    const r = await fetch(`${main.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ model: "sonnet", messages: [{ role: "user", content: "FAKE:fenced-json" }], response_format: { type: "json_schema", json_schema: { name: "items", schema } } }),
    });
    expect(r.status).toBe(200);
    const reply = await r.json();
    expect(JSON.parse(reply.choices[0].message.content)).toEqual({ items: [{ name: "spool" }] });
  });

  it("never reuses an answer made for a different schema", async () => {
    const h = await start();
    await chat(h, "FAKE:fenced-json", { format: schema, no_cache: false });
    await chat(h, "FAKE:fenced-json", { format: { type: "object", required: ["other"] }, no_cache: false });
    expect(runs(h)).toHaveLength(2);
  });
});
