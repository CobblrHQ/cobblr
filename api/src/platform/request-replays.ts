// A retry never doubles (#7923).
//
// A part's create reached the server and was saved, its answer was lost on
// the way back, the form said "Couldn't create part", and pressing Create
// again made a second part (#7835). Any write can be sent twice that way: a
// lost answer, a double tap, a reconnect replaying what it queued. So a write
// may carry an Idempotency-Key, and the first answer to that key is kept for
// a day, per person: a repeat with the same key and the same request is
// answered with it and runs nothing; one still running is waited for; the
// same key on a different request is refused. An answer that does not end
// the write (a 5xx, busy, too fast: write-answers.ts) keeps nothing, so
// asking again runs it again.
//
// The clients send one key per write and keep it only while its outcome is
// unknown (platform-web write-identity.ts), so a deliberate second create is
// still a second create. The kernel door every workspace route passes
// (withTenant) asks here, so a route added tomorrow is covered the day it
// lands. A person's write that no workspace holds yet (making a workspace)
// asks through replayAccountWrite, kept per person instead.

import { createHash, createHmac } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { platform } from "@cobblr/platform-contract";
import { answerEndsTheWrite } from "@cobblr/platform-contract/write-answers";
import { meta } from "../db/meta.js";
import { env } from "../env.js";
import { currentRequestScope, perRequest } from "../lib/request-context.js";

export const REPLAY_KEPT_MS = 24 * 60 * 60 * 1000;
const WAIT_FOR_RUNNING_MS = 15_000;
// A first request that never finished (the process went away mid-write)
// holds its key no longer than this.
const RUNNING_GIVES_UP_MS = 5 * 60_000;
// An answer bigger than this is not kept: a repeat is told it was done.
const KEPT_BODY_MAX = 256 * 1024;
/** Marks an unreplayable row whose answer handed over a secret. */
const SECRET = "secret";
const KEY = /^[A-Za-z0-9_.:-]{8,128}$/;

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Say that this request's answer may be read once: it is not kept under the
 *  request's key, so sending it again never reads it again (secret-handoff.ts). */
export function answerOnce(): void {
  void perRequest(ANSWER_ONCE, async () => true);
}
const ANSWER_ONCE = "answer-once";

function fingerprintOf(req: Request): string {
  const body = req.is("multipart/form-data") ? null : (req.body ?? null);
  // Keyed, so a row read from the database cannot be tried against guesses of
  // what was sent. `h1:` tells these from rows an older server wrote.
  return `h1:${createHmac("sha256", env.JWT_SECRET).update(`request-replay\n${sentBy(req, body)}`).digest("hex")}`;
}

function sentBy(req: Request, body: unknown): string {
  return `${req.method} ${req.originalUrl}\n${JSON.stringify(body, (k, v: unknown) => (k === "current_password" ? undefined : v))}`;
}

/** Whether a kept row is for this request. A server one release older shares
 *  the table and writes unkeyed fingerprints, so those are compared its way.
 *  DONE WHEN: every server has booted a release with `h1:` fingerprints. */
function isFor(req: Request, kept: string, fingerprint: string): boolean {
  if (kept.startsWith("h1:")) return kept === fingerprint;
  const body = req.is("multipart/form-data") ? null : (req.body ?? null);
  const whole = `${req.method} ${req.originalUrl}\n${JSON.stringify(body)}`;
  return [whole, sentBy(req, body)].some((sent) => kept === createHash("sha256").update(sent).digest("hex"));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Kept = { fingerprint: string; state: "running" | "done" | "unreplayable"; status: number | null; content_type: string | null; body: string | null; created_at: Date };
type Settled = { state: "done" | "unreplayable"; status: number; content_type?: string | null; body?: string };

/** Where one scope keeps its answers: a workspace's writes per person, or a
 *  person's own writes that belong to no workspace yet (making one). */
interface ReplayStore {
  claim(key: string, fingerprint: string): Promise<boolean>;
  find(key: string): Promise<Kept | undefined>;
  dropRunning(key: string): Promise<void>;
  forget(key: string): Promise<unknown>;
  settle(key: string, kept: Settled): Promise<unknown>;
}

function workspaceStore(orgId: string, userId: string): ReplayStore {
  return {
    claim: async (key, fingerprint) => !!(await meta.insertInto("request_replays").values({ org_id: orgId, user_id: userId, key, fingerprint }).onConflict((oc) => oc.doNothing()).returning("key").executeTakeFirst()),
    find: (key) => meta.selectFrom("request_replays").selectAll().where("org_id", "=", orgId).where("user_id", "=", userId).where("key", "=", key).executeTakeFirst(),
    dropRunning: async (key) => { await meta.deleteFrom("request_replays").where("org_id", "=", orgId).where("user_id", "=", userId).where("key", "=", key).where("state", "=", "running").execute(); },
    forget: (key) => meta.deleteFrom("request_replays").where("org_id", "=", orgId).where("user_id", "=", userId).where("key", "=", key).execute(),
    settle: (key, kept) => meta.updateTable("request_replays").set(kept).where("org_id", "=", orgId).where("user_id", "=", userId).where("key", "=", key).execute(),
  };
}

function accountStore(userId: string): ReplayStore {
  return {
    claim: async (key, fingerprint) => {
      // This person's answers older than a day go as they send the next one:
      // no walk of every account is needed to keep the table small.
      await meta.deleteFrom("account_request_replays").where("user_id", "=", userId).where("created_at", "<", new Date(Date.now() - REPLAY_KEPT_MS)).execute();
      return !!(await meta.insertInto("account_request_replays").values({ user_id: userId, key, fingerprint }).onConflict((oc) => oc.doNothing()).returning("key").executeTakeFirst());
    },
    find: (key) => meta.selectFrom("account_request_replays").selectAll().where("user_id", "=", userId).where("key", "=", key).executeTakeFirst(),
    dropRunning: async (key) => { await meta.deleteFrom("account_request_replays").where("user_id", "=", userId).where("key", "=", key).where("state", "=", "running").execute(); },
    forget: (key) => meta.deleteFrom("account_request_replays").where("user_id", "=", userId).where("key", "=", key).execute(),
    settle: (key, kept) => meta.updateTable("account_request_replays").set(kept).where("user_id", "=", userId).where("key", "=", key).execute(),
  };
}

/** Answer a repeated workspace write from what its first answer was, or
 *  record this one's answer. True when the request has been answered here. */
export function replayOrRecord(req: Request, res: Response, next: NextFunction, orgId: string, userId: string): Promise<boolean> {
  return replayFrom(workspaceStore(orgId, userId), req, res, next);
}

/** The same door for a person's write that no workspace holds: making a
 *  workspace. Its answer was lost, Create was pressed again, and a second
 *  workspace was made (#7923). Mounted after requireAuth. */
export async function replayAccountWrite(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.session) return next();
    if (!(await replayFrom(accountStore(req.session.id), req, res, next))) next();
  } catch (err) {
    next(err);
  }
}

async function replayFrom(store: ReplayStore, req: Request, res: Response, next: NextFunction): Promise<boolean> {
  const key = req.get("idempotency-key");
  if (!key || !MUTATING.has(req.method)) return false;
  if (!KEY.test(key)) {
    res.status(400).json({ error: { code: "idempotency_key_invalid", message: "Idempotency-Key must be 8 to 128 letters, digits or . _ : -" } });
    return true;
  }
  const fingerprint = fingerprintOf(req);
  for (const deadline = Date.now() + WAIT_FOR_RUNNING_MS; ; ) {
    if (await store.claim(key, fingerprint)) {
      record(res, store, key);
      next();
      return true;
    }
    const row = await store.find(key);
    if (!row) continue;
    if (!isFor(req, row.fingerprint, fingerprint)) {
      res.status(422).json({ error: { code: "idempotency_key_reused", message: "This Idempotency-Key was already used for a different request." } });
      return true;
    }
    if (row.state === "done") {
      res.status(row.status ?? 200).set("Idempotent-Replayed", "true");
      if (row.content_type) res.type(row.content_type);
      res.send(row.body ?? "");
      return true;
    }
    if (row.state === "unreplayable") {
      const message = row.content_type === SECRET
        ? "This was already done, and what it answered is not kept. If you did not get the password, code or link, make a new one."
        : "This was already done; its answer was too large to keep. Reload to see it.";
      res.status(409).set("Idempotent-Replayed", "true").json({ error: { code: "request_already_done", message } });
      return true;
    }
    if (Date.now() - new Date(row.created_at).getTime() > RUNNING_GIVES_UP_MS) {
      await store.dropRunning(key);
      continue;
    }
    if (Date.now() > deadline) {
      res.status(409).set("Retry-After", "2").json({ error: { code: "request_in_progress", message: "This is still being done. Try again in a moment." } });
      return true;
    }
    await sleep(200);
  }
}

/** The refusal's code, when the answer is the kernel's JSON error shape. */
function codeOf(chunks: Buffer[]): string | null {
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { code?: unknown } };
    return typeof parsed?.error?.code === "string" ? parsed.error.code : null;
  } catch {
    return null;
  }
}

/** Keep this response's status and body under its key once it is sent. Only
 *  an answer that ends the write is kept (write-answers.ts): a 5xx, a "busy"
 *  or a "too fast, wait a minute" says nothing about the change, and the
 *  device keeping it sends it again with this key, so asking again must run
 *  it. Kept, a 429 was every later try's answer for a day. */
function record(res: Response, store: ReplayStore, key: string): void {
  const chunks: Buffer[] = [];
  const scope = currentRequestScope();
  const once = () => !!scope?.memo.has(ANSWER_ONCE);
  let size = 0;
  let streamed = false;
  const write = res.write.bind(res) as (...a: unknown[]) => boolean;
  const end = res.end.bind(res) as (...a: unknown[]) => Response;
  const keep = (chunk: unknown, encoding?: unknown) => {
    if (chunk == null || typeof chunk === "function") return;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8");
    size += b.length;
    if (size <= KEPT_BODY_MAX) chunks.push(b);
  };
  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    streamed = true;
    keep(chunk, rest[0]);
    return write(chunk, ...rest);
  }) as typeof res.write;
  // Kept when the handler ends its answer, not when the answer reaches the
  // client: a connection lost on the way back is the case this exists for.
  let settled = false;
  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    keep(chunk, rest[0]);
    if (!settled) {
      settled = true;
      settle();
    }
    return end(chunk, ...rest);
  }) as typeof res.end;
  function settle() {
    const done =
      res.locals.aRepeatRunsAgain === true || !answerEndsTheWrite(res.statusCode, codeOf(chunks), !!res.getHeader("retry-after"))
        ? store.forget(key)
        : once() || (res.statusCode < 400 && res.locals.answerIsNotKept === true)
          ? store.settle(key, { state: "unreplayable", status: res.statusCode, content_type: SECRET })
          : streamed || size > KEPT_BODY_MAX
            ? store.settle(key, { state: "unreplayable", status: res.statusCode })
          : store.settle(key, { state: "done", status: res.statusCode, content_type: String(res.getHeader("content-type") ?? "") || null, body: Buffer.concat(chunks).toString("utf8") });
    done.catch((err: Error) => console.warn(`[request-replays] could not keep the answer to ${key}: ${err.message}`));
  }
}

/** Every kept answer lasts a day, whoever wrote it. A workspace's rows go in
 *  that workspace's round below; a person's rows with no workspace would
 *  otherwise wait for that person's next write, so they go on their own. */
export async function forgetOldReplays(where: { orgId: string } | "accounts", now = new Date()): Promise<void> {
  const before = new Date(now.getTime() - REPLAY_KEPT_MS);
  if (where === "accounts") await meta.deleteFrom("account_request_replays").where("created_at", "<", before).execute();
  else await meta.deleteFrom("request_replays").where("org_id", "=", where.orgId).where("created_at", "<", before).execute();
}

const CLEAR_EVERY_MS = 6 * 60 * 60 * 1000;

export function registerRequestReplaysSweep(): void {
  // SAYS-WHY: Expires cached HTTP replies after their retry window; no business decision.
  platform().sweeps.register({
    name: "platform.request-replays",
    everyMs: CLEAR_EVERY_MS,
    drainMs: 60_000,
    visit: async ({ orgId, now }) => {
      await forgetOldReplays({ orgId }, now);
    },
  });
  // One job for the instance, not a visit per workspace.
  const accounts = () => void forgetOldReplays("accounts").catch((err: Error) => console.warn(`[request-replays] could not clear old answers: ${err.message}`));
  accounts();
  // SINGLE-PROCESS-SAFE: a delete by age; a second process finds nothing left.
  setInterval(accounts, CLEAR_EVERY_MS).unref();
}
