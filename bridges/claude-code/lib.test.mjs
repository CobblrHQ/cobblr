import { describe, it, expect } from "vitest";
import {
  classifyFailure,
  parseResetSeconds,
  claudeModelFor,
  extractJson,
  cacheKey,
  ResponseCache,
  RunQueue,
  QUEUE_FULL,
} from "./lib.mjs";

// The spec's degraded-state matrix (claude-code-bridge-provider.md): every way
// a subscription-backed CLI can fail must come back CLASSIFIED, never as a
// generic error — and anything unrecognized falls through to upstream_error,
// never a misclassification.

describe("classifyFailure", () => {
  it("auth expired / logged out -> auth_required 503", () => {
    expect(classifyFailure({ stderr: "Invalid API key · Please run /login" }).code).toBe("auth_required");
    expect(classifyFailure({ stderr: "Not logged in. Run claude login." }).status).toBe(503);
    expect(classifyFailure({ stderr: "OAuth token expired" }).code).toBe("auth_required");
  });

  it("usage limit -> rate_limited 429, with retry_after from a trailing epoch", () => {
    const now = 1_800_000_000_000; // ms
    const reset = Math.floor(now / 1000) + 3600; // one hour out
    const c = classifyFailure({ stderr: `Claude AI usage limit reached|${reset}` }, now);
    expect(c.code).toBe("rate_limited");
    expect(c.status).toBe(429);
    expect(c.retry_after_s).toBe(3600);
  });

  it('usage limit with "resets 3am" free text -> rate_limited with a future reset', () => {
    const c = classifyFailure({ stderr: "You've reached your usage limit. Your limit resets 3am." });
    expect(c.code).toBe("rate_limited");
    expect(c.retry_after_s).toBeGreaterThanOrEqual(60);
    expect(c.retry_after_s).toBeLessThanOrEqual(24 * 3600);
  });

  it("a pinned Claude model reaches the CLI as named; a cosmetic one maps to a tier", () => {
    expect(claudeModelFor("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(claudeModelFor("sonnet")).toBe("sonnet");
    expect(claudeModelFor("llama3.2", "sonnet")).toBe("sonnet");
    expect(claudeModelFor("claude-3-opus-latest; rm -rf /")).toBe("opus");
  });

  it("model not on this plan -> model_unavailable 400", () => {
    const c = classifyFailure({ stderr: "Error: model claude-opus-x not found or no access" });
    expect(c.code).toBe("model_unavailable");
    expect(c.status).toBe(400);
  });

  it("missing CLI (spawn ENOENT) -> cli_missing 503", () => {
    const e = new Error("spawn claude ENOENT");
    e.code = "ENOENT";
    expect(classifyFailure({ spawnError: e }).code).toBe("cli_missing");
  });

  it("anything unrecognized -> upstream_error 502 (never misclassified)", () => {
    const c = classifyFailure({ stderr: "segfault in the flux capacitor" });
    expect(c.code).toBe("upstream_error");
    expect(c.status).toBe(502);
  });
});

describe("parseResetSeconds", () => {
  it("parses a trailing unix epoch", () => {
    const now = 1_800_000_000_000;
    expect(parseResetSeconds(`limit reached|${Math.floor(now / 1000) + 120}`, now)).toBe(120);
  });
  it("clamps a just-passed epoch to a minimum of 60s", () => {
    const now = 1_800_000_000_000;
    expect(parseResetSeconds(`limit reached|${Math.floor(now / 1000) + 5}`, now)).toBe(60);
  });
  it('rolls "resets 3am" to tomorrow when 3am already passed today', () => {
    const now = new Date();
    now.setHours(9, 0, 0, 0); // 9am — 3am has passed
    const secs = parseResetSeconds("resets 3am", now.getTime());
    expect(secs).toBeGreaterThan(12 * 3600); // tomorrow 3am is 18h out
  });
  it("returns undefined when no reset is named", () => {
    expect(parseResetSeconds("limit reached, try later")).toBeUndefined();
  });
});

describe("claudeModelFor", () => {
  it("honours a named tier, else the fallback", () => {
    expect(claudeModelFor("llama3.2", "sonnet")).toBe("sonnet");
    expect(claudeModelFor("claude-3-opus", "sonnet"), "a full id is a choice; it goes through as written").toBe("claude-3-opus");
    expect(claudeModelFor("HAIKU-latest", "sonnet")).toBe("haiku");
  });
});

describe("extractJson", () => {
  it("strips fences and leading prose", () => {
    expect(extractJson('Here you go:\n```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(extractJson('Sure! {"a":[1,2]} hope that helps')).toBe('{"a":[1,2]}');
  });
});

describe("ResponseCache", () => {
  it("hits on the same request content, keys on images too", () => {
    const a = cacheKey({ model: "sonnet", jsonMode: true, messages: [{ role: "user", content: "x" }] });
    const b = cacheKey({ model: "sonnet", jsonMode: true, messages: [{ role: "user", content: "x" }] });
    const c = cacheKey({ model: "sonnet", jsonMode: true, messages: [{ role: "user", content: "x", images: ["AAAA"] }] });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    const cache = new ResponseCache({ ttlMs: 1000 });
    cache.set(a, "answer", 0);
    expect(cache.get(a, 500)).toBe("answer");
    expect(cache.hits).toBe(1);
  });
  it("expires by TTL and evicts LRU past maxEntries", () => {
    const cache = new ResponseCache({ ttlMs: 100, maxEntries: 2 });
    cache.set("k1", "v1", 0);
    expect(cache.get("k1", 200)).toBeUndefined(); // expired
    cache.set("a", "1", 0);
    cache.set("b", "2", 0);
    cache.set("c", "3", 0); // evicts a
    expect(cache.get("a", 1)).toBeUndefined();
    expect(cache.get("c", 1)).toBe("3");
  });
});

describe("RunQueue", () => {
  it("caps concurrency and drains FIFO", async () => {
    const q = new RunQueue({ concurrency: 2, maxWaiting: 10 });
    let running = 0;
    let peak = 0;
    const job = () =>
      q.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 20));
        running--;
      });
    await Promise.all([job(), job(), job(), job(), job()]);
    expect(peak).toBe(2);
  });
  it("rejects with QUEUE_FULL past the wait bound", async () => {
    const q = new RunQueue({ concurrency: 1, maxWaiting: 1 });
    let release;
    const gate = new Promise((r) => (release = r));
    const p1 = q.run(() => gate); // occupies the slot
    const p2 = q.run(async () => "queued"); // fills the wait line
    const p3 = q.run(async () => "overflow");
    await expect(p3).rejects.toMatchObject({ classified: QUEUE_FULL });
    release();
    await p1;
    await expect(p2).resolves.toBe("queued");
  });
});

// The CLI's words as they are today: a weekly limit says neither "usage limit"
// nor "rate limit", and read as a broken provider.
describe("what the CLI says today", () => {
  it.each([
    "You've hit your weekly limit · resets 9am (America/New_York)",
    "You've hit your session limit · resets 3:45pm",
    "You've hit your Opus limit · resets 3:45pm",
  ])("%s is a limit", (words) => {
    expect(classifyFailure({ stdout: JSON.stringify({ result: words, is_error: true }) }).code).toBe("rate_limited");
  });

  it("an expired sign-in is a sign-in problem, read from the envelope and not its bookkeeping", () => {
    const stdout = JSON.stringify({ result: "Failed to authenticate: OAuth session expired and could not be refreshed", modelUsage: {}, is_error: true });
    expect(classifyFailure({ stdout }).code).toBe("auth_required");
  });

  it("works the reset out in the zone the CLI names", () => {
    const now = Date.parse("2026-12-23T12:00:00Z"); // 07:00 in New York
    expect(parseResetSeconds("resets 9am (America/New_York)", now)).toBe(2 * 3600);
  });
});
