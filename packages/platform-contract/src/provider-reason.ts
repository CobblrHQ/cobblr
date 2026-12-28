// Why a provider failed, as data: the reason it gave, read by every surface
// that has to say what to do about it.
//
// "google-ai-studio could not answer (google-ai-studio: 400)" told the person
// nothing while Google's body said API_KEY_INVALID (the 2026-09-13 review,
// #2895). The adapter that saw the body is the one place that knows; it
// throws a ProviderError carrying the reason, the router's refusal carries it
// on, and Cobb's bubble, the receipt reread, the scan card and the connection
// row all read the code and say the actionable sentence. Never a bare status.
//
// The key never appears in anything thrown: an adapter redacts every
// credential value out of the message first (redactSecrets), so a body that
// echoes the key, or a URL that carries it, cannot reach a log or a bubble.
//
// Buildless subpath: node resolves this file as-is, so no runtime import of a
// sibling (the exports map is the only door).

import { ownAddressSentence } from "@cobblr/platform-contract/address-reach";
import { failureText } from "@cobblr/platform-contract/connected-service-fetch";

export const PROVIDER_REASONS = [
  /** The provider rejected the credential itself. */
  "invalid_key",
  /** The provider accepted the credential and refused the call for a limit: per-minute, per-day, or the plan's. */
  "quota",
  /** The account behind the key has no credit. Never "quota": waiting does not
   *  bring money (#10079). */
  "no_credit",
  /** The connection's address is localhost, which from here is the app's own
   *  container (#10076). */
  "own_address",
  /** The provider does not serve the model this connection names. */
  "model_unavailable",
  /** The call never got an answer: a refused connection, a timeout, no route. */
  "unreachable",
  /** The provider answered and is turning calls away for now: overloaded,
   *  "high demand", a 5xx of its own. Transient by nature, so it is retried,
   *  and never told as "could not be reached": it was reached (#3819). */
  "busy",
  /** The provider took the call and said nothing by the deadline: reached,
   *  and too slow right now. Asking the same model again is another full
   *  wait, so the call moves to the next model instead (#9761). */
  "slow",
  /** The provider answered, but not in the shape the call asked for (its
   *  output schema): a local model ignoring a JSON layout (#5790). Another
   *  model may well keep to it, so the call moves on. */
  "wrong_shape",
  /** The provider stopped at its token limit: the reply is not whole, so it is
   *  not an answer. Another model may well fit (#9175). */
  "cut_off",
  /** The provider failed for a reason none of the above names. */
  "unknown",
] as const;
export type ProviderReason = (typeof PROVIDER_REASONS)[number];

export class ProviderError extends Error {
  readonly reason: ProviderReason;
  readonly provider: string;
  readonly status: number | undefined;
  /** Seconds the provider asked for before a retry, when it said. */
  readonly retryAfterSec: number | undefined;
  constructor(provider: string, reason: ProviderReason, message: string, status?: number, retryAfterSec?: number) {
    super(message);
    this.name = "ProviderError";
    this.provider = provider;
    this.reason = reason;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

export function providerError(provider: string, reason: ProviderReason, message: string, status?: number, retryAfterSec?: number): ProviderError {
  return new ProviderError(provider, reason, message, status, retryAfterSec);
}

/** A reply that stopped at its token limit, said by name: every adapter refuses
 *  one rather than hand part of an answer to a parser that reads it as empty
 *  (#9175). `allowed` is the connection probe's `cut_off_ok`, which only asks
 *  whether the model answers. */
export function refuseCutOff(provider: string, stoppedAtLimit: boolean, ctx: { capability: string; model: string; config?: Record<string, unknown> }): void {
  if (!stoppedAtLimit || ctx.config?.cut_off_ok === true) return;
  console.warn(`[core-ai] ${provider}: ${ctx.capability} on ${ctx.model} was cut off at its token limit`);
  throw providerError(provider, "cut_off", `${provider}: reply cut off at its token limit (${ctx.capability}, ${ctx.model})`);
}

/** Reasons that say nothing about the request itself, only about this
 *  provider right now: another provider may well answer. A refusal of the
 *  content ("unknown" covers a malformed or refused request) is not one. */
export const REASONS_ANOTHER_PROVIDER_MAY_ANSWER: readonly ProviderReason[] = ["busy", "slow", "unreachable", "quota", "no_credit", "own_address", "invalid_key", "model_unavailable", "wrong_shape", "cut_off"];

/** The reason on an error, or null for one that carries none (a ProviderError,
 *  or a refusal the router built from one). */
export function providerReasonOf(err: unknown): ProviderReason | null {
  const reason = (err as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" && (PROVIDER_REASONS as readonly string[]).includes(reason) ? (reason as ProviderReason) : null;
}

/** The provider's reason, from the status and the body it sent. One mapping
 *  for every HTTP provider: the words are the providers' own (Google's
 *  API_KEY_INVALID and RESOURCE_EXHAUSTED, OpenAI's invalid_api_key,
 *  Anthropic's authentication_error, Ollama's "model not found"). A 400 is
 *  not a bad key unless the body says so: a malformed request is "unknown". */
export function reasonFromResponse(status: number, body: string): ProviderReason {
  const b = body || "";
  // Before the key and the quota: OpenAI sends it as a 429, Anthropic as a 400,
  // OpenRouter and DeepSeek as a 402. Google's 429 also says "check your plan
  // and billing details" for a free tier that refills, so those words are not it.
  if (status === 402 || /insufficient_quota|billing_hard_limit|billing_not_active|credit balance is too low/i.test(b)) return "no_credit";
  // "API key not valid" (generateContent), "Please pass a valid API key" (the
  // compat models list), "Incorrect API key provided" (OpenAI): the words
  // differ by endpoint, the meaning does not.
  if (/API_KEY_INVALID|invalid_api_key|authentication_error|invalid x-api-key|valid api key|incorrect api key|invalid api key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(b)) return "invalid_key";
  if (status === 401 || status === 403) return "invalid_key";
  if (status === 429 || /RESOURCE_EXHAUSTED|rate.?limit|too many requests|quota/i.test(b)) return "quota";
  if (status === 404 || /model.{0,40}not found|not found.{0,40}model|no such model|NOT_FOUND.{0,80}model|is not found for API version/i.test(b)) return "model_unavailable";
  if (status >= 500 || /overloaded|UNAVAILABLE|service unavailable|high demand|try again later/i.test(b)) return "busy";
  return "unknown";
}

/** The reason for a call that never got an answer. */
export function reasonFromTransportError(err: unknown): ProviderReason {
  const known = providerReasonOf(err);
  if (known) return known;
  if (err instanceof Error && err.name === "SlowAnswerError") return "slow";
  const msg = err instanceof Error ? `${err.name} ${failureText(err)}` : String(err ?? "");
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|aborted|timeout|timed out|did not answer within|network/i.test(msg)) return "unreachable";
  return "unknown";
}

/** The seconds a provider asked for before a retry, when its body says. */
export function retryAfterSecOf(body: string): number | undefined {
  const m = body.match(/retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s/i) ?? body.match(/(?:try again|retry) (?:in|after)\s+(\d+(?:\.\d+)?)\s*s/i);
  if (!m?.[1]) return undefined;
  const n = Math.ceil(Number(m[1]));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The text with every credential value blanked. Values under six characters
 *  are not secrets worth blanking a message for (a model name, a port). */
export function redactSecrets(text: string, secrets: ReadonlyArray<unknown>): string {
  let out = text;
  for (const s of secrets) {
    if (typeof s !== "string" || s.trim().length < 6) continue;
    out = out.split(s).join("[redacted]");
  }
  return out;
}

/** Where the credential is: on the person's account, on the workspace's AI
 *  page, or still in the form it is being typed into. */
export type CredentialDoor = "personal" | "workspace" | "form";

/** A provider's id, as the router carries it: lowercase words joined by
 *  hyphens or underscores, no spaces. Never a name a person reads. */
export const PROVIDER_ID = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/;

/** Where credit is bought, for the providers that sell it. By id or by label:
 *  a caller names the provider either way. */
function billingPageOf(provider: string): string | null {
  if (/anthropic|claude/i.test(provider)) return "console.anthropic.com/settings/billing";
  if (/openrouter/i.test(provider)) return "openrouter.ai/settings/credits";
  if (/openai(?!.?compat)/i.test(provider)) return "platform.openai.com/settings/organization/billing";
  return null;
}

/** Where to go to fix the key, by the door it came through. */
function whereToFix(door: CredentialDoor | undefined): string {
  return door === "workspace" ? "Configuration → AI" : "Your account → Connections";
}

/**
 * The one sentence a person reads for a provider's failure: what happened and
 * what to do. Never a status code, never a body. `door` says where the
 * credential lives, so the sentence points at the right screen.
 */
/** "Try again in about 4 hours." A wait said in the unit a person uses:
 *  "Try again in about 12794 seconds" was a free tier's day allowance, told
 *  to a person as a stopwatch reading (#9518). */
export function tryAgainIn(sec: number): string {
  const s = Math.max(1, Math.round(sec));
  if (s < 90) return `Try again in about ${s} seconds.`;
  const min = Math.round(s / 60);
  if (min < 90) return `Try again in about ${min} minutes.`;
  const hours = Math.round(s / 3600);
  return hours < 20 ? `Try again in about ${hours} hours.` : "Try again tomorrow.";
}

export function providerSentence(
  reason: ProviderReason,
  opts: { provider: string; door?: CredentialDoor; retryAfterSec?: number; status?: number; model?: string },
): string {
  // A provider's id ("google-ai-studio") is never said to a person: the
  // caller names it by its label, or the sentence says "your AI provider"
  // (#8738: "google-ai-studio could not answer" in Cobb's panel).
  const named = !!opts.provider && !PROVIDER_ID.test(opts.provider);
  const who = named ? opts.provider : "your AI provider";
  // In the form the key was typed into, the way to fix it is right there:
  // nobody is sent to another page (#10071).
  if (opts.door === "form") {
    if (reason === "invalid_key") return `${named ? who : "The provider"} did not accept this key. Check that all of it was copied, or make a new one.`;
    if (reason === "model_unavailable") return `The key works, but ${named ? who : "the provider"} does not offer it the model ${opts.model ? `${opts.model}` : "this connection asks for"}.`;
    if (reason === "unknown") return `${named ? who : "The provider"} could not answer. Try again.`;
  }
  switch (reason) {
    case "invalid_key":
      return `${named ? `This ${who} key` : "The key for your AI provider"} is not valid. Replace it under ${whereToFix(opts.door)}. Nothing was changed.`;
    case "quota": {
      const wait = opts.retryAfterSec ? tryAgainIn(opts.retryAfterSec) : "Try again in a minute, or tomorrow if the day's allowance is spent.";
      return `${who} has refused this call for its usage limit. ${wait} Nothing was changed.`;
    }
    case "no_credit": {
      const page = billingPageOf(opts.provider);
      return `The account behind this ${who} key has no credit. Add some on its billing page${page ? ` (${page})` : ""}, then try again. Nothing was changed.`;
    }
    case "own_address":
      return `The address set for ${who} is this app itself: ${ownAddressSentence("http://localhost:11434")} Change it under ${whereToFix(opts.door)}. Nothing was changed.`;
    case "model_unavailable":
      return `${who} does not serve the model this connection names${opts.model ? ` (${opts.model})` : ""}. Pick another under ${whereToFix(opts.door)}. Nothing was changed.`;
    case "unreachable":
      return `${who} could not be reached. Try again shortly. Nothing was changed.`;
    case "busy":
      return `${who} is busy right now: it answered, and is turning calls away for the moment. Try again in a minute. Nothing was changed.`;
    case "slow":
      return `${who} is taking too long to answer right now${opts.model ? ` (${opts.model})` : ""}. Try again in a few minutes. Nothing was changed.`;
    case "wrong_shape":
      return `${who} answered, but not in the shape this job needs${opts.model ? ` (${opts.model})` : ""}, so nothing it said was kept. A stronger model, or another connection, may keep to it. Nothing was changed.`;
    case "cut_off":
      return `${who} ran out of room before finishing its answer${opts.model ? ` (${opts.model})` : ""}, so nothing it said was kept. Try again, or pick a stronger model under ${whereToFix(opts.door)}. Nothing was changed.`;
    case "unknown":
      return `${who} could not answer. Try again, or check the connection under ${whereToFix(opts.door)}. Nothing was changed.`;
  }
}

/** What a provider that did not answer did, as the tail of a sentence
 *  ("Google AI Studio was busy"), for a surface that says another one
 *  answered instead (#3819). */
export function whyItDidNotAnswer(reason: string): string {
  switch (reason) {
    case "busy":
      return "was busy";
    case "slow":
      return "was too slow to answer";
    case "unreachable":
      return "could not be reached";
    case "quota":
      return "hit its usage limit";
    case "no_credit":
      return "has no credit left";
    case "own_address":
      return "is set to an address that is this app itself";
    case "invalid_key":
      return "refused its key";
    case "model_unavailable":
      return "no longer serves its model";
    case "wrong_shape":
      return "answered in the wrong shape";
    case "cut_off":
      return "ran out of room before finishing";
    default:
      return "failed";
  }
}

/** "Answered by Claude bridge (Sam) · sonnet; Gemini for scans ·
 *  gemini-flash-lite-latest was busy." for an answer that came from a
 *  connection other than the first one asked, or null when the first one
 *  answered. Each is named by the connection's own name and its model, when
 *  known: the provider's name says what kind of AI it is, not which one. */
export function answeredByLine(
  answered: { label: string; model?: string | null; after: ReadonlyArray<{ label: string; model?: string | null; reason: string }> } | null | undefined,
): string | null {
  if (!answered?.after?.length) return null;
  const named = (x: { label: string; model?: string | null }) => (x.model ? `${x.label} · ${x.model}` : x.label);
  const others = answered.after.map((a) => `${named(a)} ${whyItDidNotAnswer(a.reason)}`).join(", ");
  return `Answered by ${named(answered)}; ${others}.`;
}
