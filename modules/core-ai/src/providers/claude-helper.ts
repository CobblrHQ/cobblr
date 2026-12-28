import { connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
// "Claude subscription (helper)": the optional container beside a self-hosted
// Cobblr that answers with the person's own Claude plan
// (bridges/claude-code/, docs/operations/claude-subscription-helper.md).
//
// Its address is the compose service name, never something a workspace types,
// so it is reached with plain fetch. The request secret is written by this
// server into a folder the helper reads: nothing for anyone to copy.

import { randomBytes } from "node:crypto";
import { chmod, chown, link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { platform, type AiCapability } from "@cobblr/platform-contract";
import { providerError, type ProviderError, type ProviderReason } from "@cobblr/platform-contract/provider-reason";
import { bridgeInvoke, bridgeTest } from "./edge-bridge.js";
import { promptFingerprint } from "./prompt-fingerprint.js";

export const CLAUDE_HELPER_ID = "claude-helper";
const START = "docker compose --profile claude up -d";
/** Above the helper's own 180s watchdog, so its reason arrives before ours. */
const CALL_TIMEOUT_MS = 200_000;
/** The uid the helper runs as (the image's `node` user). */
const HELPER_UID = 1000;

const sonnet = { models: ["sonnet", "opus", "haiku"], defaultModel: "sonnet" };
/** Never Haiku where a plan deletes things or a document's values are kept. */
const careful = { models: ["sonnet", "opus"], defaultModel: "sonnet" };
export const SUPPORTED: Partial<Record<AiCapability, { models: string[]; defaultModel?: string }>> = {
  chat: sonnet,
  "plan-changes": careful,
  "design-workspace": sonnet,
  summarise: sonnet,
  "classify-image": sonnet,
  "extract-text": sonnet,
  "identify-image": sonnet,
  "identify-glance": sonnet,
  "split-image": sonnet,
  "rank-images": sonnet,
  "document-read": careful,
  "match-to-catalog": sonnet,
};

const helperUrl = (): string => (process.env.COBBLR_CLAUDE_HELPER_URL || "http://claude-helper:8766").replace(/\/+$/, "");

/** Why the helper's download failed, in words (bridges/claude-code/install.mjs). */
function downloadCause(cause?: string): string {
  switch (cause) {
    case "offline":
      return "it cannot reach npm. Check this computer's internet connection";
    case "disk_full":
      return "the disk is full";
    case "no_place":
      return "it has no folder to keep it in. Download the current docker-compose.yml";
    case "no_such_version":
      return "there is no such version. Check CLAUDE_CODE_VERSION in .env";
    default:
      return "the download failed";
  }
}

/** Every failure, as what happened and what to do. Never the helper's raw text. */
export function helperFailure(code: string, detail: { resets?: string; retryAfter?: number; status?: number; cause?: string } = {}): ProviderError {
  const [reason, sentence] = ((): [ProviderReason, string] => {
    switch (code) {
      case "not_running":
        return ["unreachable", `The Claude helper is not running. Start it with: ${START}`];
      case "installing":
        return ["busy", "The Claude helper is still downloading Claude Code. The first time takes a few minutes; try again then."];
      case "install_failed":
        return [
          detail.cause === "offline" ? "unreachable" : "unknown",
          `The Claude helper could not download Claude Code: ${downloadCause(detail.cause)}. It tries again by itself; "docker compose logs claude-helper" says more.`,
        ];
      case "not_in_compose":
        return ["unreachable", `This install's docker-compose.yml has no Claude helper. Download the current file, then run: ${START}`];
      case "token_missing":
        return ["invalid_key", `The Claude helper has no token. Run "claude setup-token", add CLAUDE_CODE_OAUTH_TOKEN=<the token> to .env, then run: ${START}`];
      case "auth_required":
        return ["invalid_key", `Claude refused the helper's token: it has expired or was revoked. Run "claude setup-token" again, replace CLAUDE_CODE_OAUTH_TOKEN in .env, then run: ${START}`];
      case "rate_limited":
        return ["quota", `Your Claude plan's usage limit is reached${detail.resets ? `. It resets ${detail.resets}` : ""}. Ask again after that; everything that does not use AI works as before.`];
      case "model_unavailable":
        return ["model_unavailable", "Your Claude plan does not include that model. Pick Sonnet or Haiku under Configuration → AI."];
      case "queue_full":
      case "overloaded":
        return ["busy", "Claude is busy with other requests. Try again in a minute."];
      case "timeout":
        return ["slow", "Claude took too long to answer. Try again in a few minutes."];
      case "bad_output":
        return ["wrong_shape", "Claude did not answer in the shape this job needs. Try again, or pick a stronger model under Configuration → AI."];
      case "not_paired":
      case "bad_secret":
        return ["unknown", `The Claude helper and Cobblr are not sharing their data folder. Run: ${START}`];
      default:
        return ["unknown", 'Claude could not answer. Try again; "docker compose logs claude-helper" says why. If it never works any more, update Cobblr: each release brings a newer Claude Code.'];
    }
  })();
  return providerError(CLAUDE_HELPER_ID, reason, `${CLAUDE_HELPER_ID}: ${sentence}`, detail.status, detail.retryAfter);
}

/** The sentence inside a helper failure's message. */
export const helperSentence = (message: string): string => message.replace(new RegExp(`^${CLAUDE_HELPER_ID}: `), "");

let makingSecret: Promise<string> | null = null;

async function requestSecret(): Promise<string> {
  if (makingSecret) return makingSecret;
  makingSecret = makeRequestSecret();
  try {
    return await makingSecret;
  } finally {
    makingSecret = null;
  }
}

async function makeRequestSecret(): Promise<string> {
  const dir = process.env.COBBLR_CLAUDE_HELPER_DIR;
  if (!dir) throw helperFailure("not_in_compose");
  const file = join(dir, "secret");
  const read = async () => readFile(file, "utf8").then(
    (value) => value.trim(),
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    },
  );
  const had = await read();
  if (had) return had;
  await mkdir(dir, { recursive: true });
  const temporary = join(dir, `secret-${randomBytes(16).toString("hex")}`);
  try {
    await writeFile(temporary, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    await chown(temporary, HELPER_UID, HELPER_UID).catch(() => chmod(temporary, 0o644));
    // Publish only a complete, readable secret. A leftover empty file has no
    // credential to preserve; concurrent calls in this process share the work.
    if ((await read()) === "") await unlink(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    await link(temporary, file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    const secret = await read();
    if (!secret) throw helperFailure("not_paired");
    return secret;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export const HELPER_WORKSPACE_REFUSAL = "The server operator decides which workspaces may use the Claude helper; ask them to allow this workspace.";

export function helperWorkspaceRefusal(orgId: string | null): string | null {
  const setting = process.env.COBBLR_CLAUDE_HELPER_WORKSPACES?.trim();
  if (!setting) return null;
  const allowed = setting.split(/[,\s]+/).filter(Boolean);
  return orgId && allowed.includes(orgId) ? null : HELPER_WORKSPACE_REFUSAL;
}

function requireWorkspace(orgId: string | null): void {
  const refusal = helperWorkspaceRefusal(orgId);
  if (refusal) throw new Error(refusal);
}

async function post(path: string, body: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<Record<string, unknown>> {
  const secret = await requestSecret();
  let res: Response;
  try {
    // EGRESS: operator-configured - the compose service name, or the operator's COBBLR_CLAUDE_HELPER_URL
    res = await connectedServiceFetch(`${helperUrl()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw helperFailure((err as Error).name === "TimeoutError" ? "timeout" : "not_running");
  }
  const reply = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok) return reply;
  const error = (reply.error ?? {}) as { code?: unknown; resets?: unknown; retry_after?: unknown; cause?: unknown };
  throw helperFailure(String(error.code ?? ""), {
    status: res.status,
    ...(typeof error.resets === "string" ? { resets: error.resets } : {}),
    ...(typeof error.retry_after === "number" ? { retryAfter: error.retry_after } : {}),
    ...(typeof error.cause === "string" ? { cause: error.cause } : {}),
  });
}

export function register(): void {
  platform().ai.registerProvider({
    id: CLAUDE_HELPER_ID,
    label: "Claude subscription (helper)",
    // The words and photos go to Anthropic: never a reader of personal documents.
    locality: "cloud",
    // For a person's own instance and their own plan: a hosted server neither
    // lists it nor runs it.
    selfHostedOnly: true,
    workspaceRefusal: helperWorkspaceRefusal,
    autoSelectable: false,
    rank: 30,
    callTimeoutMs: CALL_TIMEOUT_MS,
    relaysToolsViaMcp: true,
    checksPhotosInTest: true,
    generatesInTest: true,
    setup: {
      summary:
        "Use your own Claude Pro or Max plan, with no API key. A small extra container beside Cobblr answers with Claude Code. " +
        "For your own self-hosted Cobblr and your own plan only.",
      steps: [
        { text: 'On a computer with Claude Code, run "claude setup-token" and copy the token.', href: "https://code.claude.com/docs/en/authentication" },
        { text: "Add CLAUDE_CODE_OAUTH_TOKEN=<the token> to the .env beside your docker-compose.yml." },
        { text: `Start the helper: ${START}` },
        { text: "Save below. Nothing else to fill in." },
      ],
      caveat:
        "What you ask, and the photos it reads, go to Anthropic. It counts against your plan's usage limits. Do not share one plan with other people's workspaces.",
    },
    describeCredentials: () => ({}),
    modelNotes: {
      sonnet: { label: "Sonnet (newest)", short: "Sonnet" },
      opus: { label: "Opus (newest)", short: "Opus" },
      haiku: { label: "Haiku (newest)", short: "Haiku" },
    },
    capabilities: SUPPORTED,
    promptFingerprint,
    invoke: bridgeInvoke((ctx) => {
      requireWorkspace(ctx.orgId);
      return post;
    }),
    listModels: async () => ["sonnet", "opus", "haiku"],
    testConnection: async (credentials) => {
      const refusal = helperWorkspaceRefusal(typeof credentials.__org_id === "string" ? credentials.__org_id : null);
      if (refusal) return { ok: false, error: refusal, own_words: true };
      const chosen = typeof credentials.model === "string" && credentials.model.trim() ? credentials.model.trim() : "sonnet";
      return bridgeTest((body) => post("/api/chat", { ...body, no_cache: true }), chosen, (err) => ({
        reason: (err as ProviderError).reason ?? "unknown",
        error: helperSentence((err as Error).message),
        own_words: true,
      }));
    },
  });
}
