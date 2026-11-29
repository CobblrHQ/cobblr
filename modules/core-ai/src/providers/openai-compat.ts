// openai-compat — ANY server speaking the OpenAI v1 wire format: LM Studio,
// vLLM, llama.cpp server, LocalAI, Jan, OpenRouter, Groq, Together… One
// provider, user-supplied base URL, optional key (LM Studio ignores keys;
// hosted gateways need one). Reuses the OpenAI message builder — the wire
// format IS the compatibility contract — and the Ollama providers' SSRF
// posture (validated + connection-pinned fetch), since base_url is
// workspace-supplied and usually points into the user's own LAN.
//
// Model names are the user's own. Three tiers, most-specific wins:
//   1. an explicit capability-default model set in the AI config (ctx.model),
//   2. the connection's own `model` credential (one knob on the connection —
//      what a gateway like OpenRouter needs, since it has no "default"),
//   3. the "default" placeholder (LM Studio answers with its loaded model
//      whatever you send).
// The whole provider body is exported as buildCompatProvider() so shaped
// presets (OpenRouter) register the same machinery with a fixed base URL.

import { isIP } from "node:net";
import { AI_CALL_TIMEOUT_FIELD, platform, type AiCapability, type AiProviderDef, isChatTurn } from "@cobblr/platform-contract";
import { isPrivateIp } from "@cobblr/platform-contract/private-ip";
import { providerError, providerSentence, refuseCutOff, reasonFromResponse, reasonFromTransportError, redactSecrets, retryAfterSecOf } from "@cobblr/platform-contract/provider-reason";
import { servedModelOf } from "@cobblr/platform-contract/ai-models";
import { assertSafeAiEndpoint, pinnedFetch, type PinnedResponse } from "../ssrf.js";
import { sendDroppingRefused } from "./refused-params.js";
import { TRANSIT_FIELD, viaBridge, edgeKeyFor, edgeFetch } from "./edge-transit.js";
import { buildMessages } from "./openai.js";
import { toolsOf, openAiToolsOf, parseOpenAiToolCalls, looksLikeNoToolSupport, stripLeakedReasoning, bridgeUsage } from "./tool-wire.js";
import { promptFingerprint } from "./prompt-fingerprint.js";
import { openAiStreamReader } from "./openai-stream.js";
import { assertLocalAiEndpoint, assertLocalAiPin } from "./local-endpoint.js";

export const SUPPORTED: Partial<Record<AiCapability, { models: string[]; defaultModel?: string }>> = {
  chat: { models: ["default"], defaultModel: "default" },
  "plan-changes": { models: ["default"], defaultModel: "default" },
  summarise: { models: ["default"], defaultModel: "default" },
  "classify-image": { models: ["default"], defaultModel: "default" },
  "identify-image": { models: ["default"], defaultModel: "default" },
  "identify-glance": { models: ["default"], defaultModel: "default" },
  "split-image": { models: ["default"], defaultModel: "default" },
  "rank-images": { models: ["default"], defaultModel: "default" },
  "extract-text": { models: ["default"], defaultModel: "default" },
  "match-to-catalog": { models: ["default"], defaultModel: "default" },
  "embed-text": { models: ["default"], defaultModel: "default" },
  "design-workspace": { models: ["default"], defaultModel: "default" },
  "document-read": { models: ["default"], defaultModel: "default" },
};

export function baseOf(credentials: Record<string, unknown>): string {
  let base = String(credentials.base_url ?? "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("openai-compat: base_url is required (e.g. http://192.168.1.50:1234/v1)");
  // LM Studio / llama.cpp / vLLM all mount under /v1 — append it when the
  // user pasted the bare host, so both forms work.
  if (!/\/v\d+$/.test(base)) base = `${base}/v1`;
  return base;
}

export function authHeadersFor(credentials: Record<string, unknown>): Record<string, string> {
  const k = typeof credentials.api_key === "string" ? credentials.api_key.trim() : "";
  return k ? { authorization: `Bearer ${k}` } : {};
}

/** The model actually sent on the wire. An explicit capability-default from
 *  the AI config wins; else the connection's own `model` credential; else the
 *  "default" placeholder. Exported for tests. */
export function effectiveModel(
  ctxModel: string | undefined,
  credentials: Record<string, unknown>,
  fallback?: string,
): string {
  const connModel = typeof credentials.model === "string" ? credentials.model.trim() : "";
  if (ctxModel && ctxModel !== "default") return ctxModel;
  // `fallback` is a preset's own sensible default. Without one this returns the literal
  // "default", which LM Studio understands (it serves whatever is loaded) and a hosted
  // gateway does not — it is a guaranteed 4xx there. A preset that knows its provider's
  // model name can therefore leave the field blank for the user instead of demanding it.
  // `fallback` outranks ctxModel here because a ctxModel of "default" is the sentinel
  // for "no preference", not a request for a model literally named default. Ordering it
  // ahead of the fallback silently skipped the preset's model and sent "default" to a
  // gateway that has none.
  return connModel || fallback || ctxModel || "default";
}

// Free tiers fail transiently and often. Verifying the Google AI Studio preset against
// the live API, a dozen calls produced several 503 "high demand" and a 429 before a clean
// run. Without a retry those reach the user as a raw `provider: 503 [{"error":...}]`, and
// someone scanning a ball band concludes Cobblr is broken rather than that the free tier
// was busy for a second.
//
// Retries only a 429 burst here. A busy upstream (502/503/504) is retried ONCE, by the
// router (api/src/platform/ai.ts), which logs every ask, can step to a sibling model and
// then to the workspace's next AI. Retrying it here as well multiplied the two: a busy
// free tier was asked nine times, over about fourteen seconds, before a backup was even
// tried (#3819). A 400 or 401 is a wrong key or a wrong model and will fail identically
// forever, so retrying it just makes the error slower.
const RETRY_STATUSES = new Set([429]);
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 700;
// Total added latency is bounded because a person is usually waiting on this: at worst
// 700ms + 1400ms before giving up. Long enough to ride out a spike, short enough that a
// genuinely down provider still fails promptly.
const RETRY_CAP_MS = 4000;

/** How long to wait before retrying, or null to give up and surface the error. Honours
 *  Retry-After when the provider sends one, since a server's own number beats a guess.
 *  Pure, so the policy is testable without a network. */
export function retryDelayMs(status: number, retryAfter: string | null, attempt: number): number | null {
  if (!RETRY_STATUSES.has(status)) return null;
  if (attempt >= RETRY_ATTEMPTS - 1) return null;
  // Guard the STRING before converting: Number(null) is 0, not NaN, and Number("") is 0
  // too. Either would have made "no Retry-After header" mean "retry immediately", which
  // is a tight loop against a provider that just asked us to slow down.
  const secs = typeof retryAfter === "string" && retryAfter.trim() !== "" ? Number(retryAfter) : NaN;
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, RETRY_CAP_MS);
  return Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);
}

/** One request on the wire: a streamed one also carries its chunk listener
 *  and its first-byte bound, which every retry must keep. */
type CallInit = { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string; onChunk?: (text: string) => void; firstByteMs?: number };

export interface CompatPresetOpts {
  localOnly?: boolean;
  freeBackground?: boolean;
  freeBackgroundModel?: string;
  id: string;
  label: string;
  describeCredentials: AiProviderDef["describeCredentials"];
  /** Resolve the base URL from credentials (a preset returns its fixed URL). */
  resolveBase: (credentials: Record<string, unknown>) => string;
  /** The endpoint's own /models is what it serves (a self-hosted server), so
   *  menus ask it. A hosted preset keeps its curated list and leaves this off. */
  liveModels?: boolean;
  /** Gateways with no default model refuse early with a helpful message
   *  instead of relaying an opaque 4xx. */
  requireModel?: boolean;
  /** The company calls go to, named in a consent (AiProviderDef.company). */
  company?: string;
  /** A model to use when neither the call nor the connection names one. Lets a preset
   *  with a known-good default ship a blank, optional model field. */
  defaultModel?: string;
  /** Per-JOB overrides of that default, for a preset whose provider prices or
   *  rations models differently by how often a job runs. A workspace's own
   *  choice still wins over both, and so does a model typed on the connection:
   *  this only changes what "leave it blank" means for one job. Google's free
   *  tier is the case it exists for - the fuller model allows 20 requests a
   *  day against Lite's 500, which is useless for chat and right for a builder
   *  someone runs twice. */
  modelForCapability?: Partial<Record<AiCapability, string>>;
  /** Step-by-step for getting this provider's credentials, shown in the UI. */
  setup?: AiProviderDef["setup"];
  /** Position in the picker; lower first, and first is the default. */
  rank?: AiProviderDef["rank"];
  /** Extra request headers (e.g. OpenRouter's attribution headers). */
  extraHeaders?: Record<string, string>;
  /** The short list of models a person may PICK for a job, when the preset
   *  knows them. The compat family declares "default" because a bare gateway
   *  serves whatever is loaded; a preset that fronts a known provider can say
   *  "these two, and here is what each costs". Absent: the default only. */
  modelsFor?: Partial<Record<AiCapability, string[]>>;
  /** Labels and one-line notes for those ids, for the picker. */
  modelNotes?: Record<string, { label: string; note?: string; short?: string }>;
  /** Sibling models on the same key to try when a DEFAULT model stays busy
   *  (AiProviderDef.busyAlternates). Keyed by the busy model, or a function
   *  of the model and the job when a sibling suits one job and not another. */
  busyAlternates?: Record<string, string[]> | ((model: string, capability: AiCapability) => string[]);
}

/** Whether a base URL names a machine on the person's own network: a
 *  private address, a bare name (a compose service), or a local suffix. Such
 *  a server is local, so it is never held to the first-byte bound: one
 *  reading a long prompt can be silent for minutes and still be working. */
export function isLanBase(base: string): boolean {
  let host: string;
  try {
    host = new URL(base).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  if (isIP(host)) return isPrivateIp(host);
  return !host.includes(".") || /\.(local|lan|internal|home\.arpa|localhost)$/.test(host);
}

/** One OpenAI-v1 provider body, parameterised for shaped presets. */
export function buildCompatProvider(opts: CompatPresetOpts): AiProviderDef {
  const { id, resolveBase, extraHeaders = {} } = opts;
  return {
    id,
    label: opts.label,
    ...(opts.company ? { company: opts.company } : {}),
    ...(opts.localOnly ? { locality: "local" as const } : { localityOf: (credentials: Record<string, unknown>) => {
          try {
            return viaBridge(credentials) || isLanBase(resolveBase(credentials)) ? "local" : "cloud";
          } catch {
            return "cloud";
          }
        } }),
    // A self-hosted server may be a slow box: it can be given longer than
    // the default deadline, never forever.
    describeCredentials: opts.localOnly || opts.liveModels ? () => ({ ...opts.describeCredentials(), ...AI_CALL_TIMEOUT_FIELD }) : opts.describeCredentials,
    setup: opts.setup,
    rank: opts.rank,
    freeBackground: opts.freeBackground,
    freeBackgroundModel: opts.freeBackgroundModel,
    capabilities: { ...(opts.modelsFor
      ? Object.fromEntries(
          Object.entries(SUPPORTED).map(([cap, def]) => {
            const menu = opts.modelsFor?.[cap as AiCapability];
            return [
              cap,
              menu?.length
                ? { models: menu, defaultModel: opts.modelForCapability?.[cap as AiCapability] ?? opts.defaultModel ?? menu[0] }
                : def,
            ];
          }),
        )
      : SUPPORTED), ...(opts.localOnly ? { "personal-document-read": SUPPORTED["document-read"]! } : {}) },
    ...(opts.modelNotes ? { modelNotes: opts.modelNotes } : {}),
    // The prompt this adapter INJECTS (absent from `input` for the image
    // capabilities) joins the cache key — so editing a prompt actually invalidates
    // the replies generated by the old one. See prompt-fingerprint.ts.
    promptFingerprint,
    resolveModel: ({ capability, model, credentials }) => {
      const connModel = typeof credentials.model === "string" ? credentials.model.trim() : "";
      return {
        model: effectiveModel(model, credentials, opts.modelForCapability?.[capability] ?? opts.defaultModel),
        chosen: !!connModel || (!!model && model !== "default"),
      };
    },
    ...(opts.busyAlternates
      ? {
          busyAlternates: (m: string, capability: AiCapability) => {
            const alt = opts.busyAlternates!;
            return typeof alt === "function" ? alt(m, capability) : (alt[m] ?? []);
          },
        }
      : {}),
    invoke: async (ctx) => {
      const base = resolveBase(ctx.credentials);
      const model = effectiveModel(
        ctx.model,
        ctx.credentials,
        opts.modelForCapability?.[ctx.capability] ?? opts.defaultModel,
      );
      if (opts.requireModel && (!model || model === "default")) {
        throw new Error(`${id}: set a model on the connection (e.g. anthropic/claude-sonnet-5)`);
      }
      if (ctx.privacy === "personal" && !opts.localOnly) throw new Error("Personal documents require a local provider.");
      if (opts.localOnly) assertLocalAiEndpoint(base, ctx.credentials, model);
      // Transit: direct = SSRF-guarded pinned fetch; bridge = the request rides
      // the user's dial-out edge relay and the bridge does the LAN call (e.g.
      // LM Studio on their desk). See ./edge-transit.ts.
      const bridged = viaBridge(ctx.credentials);
      const pin = bridged ? null : await assertSafeAiEndpoint(base, platform().ai.getEndpointPolicy());
      if (opts.localOnly) assertLocalAiPin(pin);
      const headers = { "content-type": "application/json", ...extraHeaders, ...authHeadersFor(ctx.credentials) };
      // Every failure leaves as a ProviderError: the reason the provider gave
      // (provider-reason.ts), the status, and a message with every credential
      // value blanked. A call that never got an answer is "unreachable".
      const secrets = Object.values(ctx.credentials);
      const failed = (status: number, body: string): never => {
        throw providerError(id, reasonFromResponse(status, body), redactSecrets(`${id}: ${status} ${body}`, secrets), status, retryAfterSecOf(body));
      };
      const once = async (path: string, init: CallInit): Promise<PinnedResponse> => {
        try {
          return bridged
            ? await edgeFetch(edgeKeyFor(ctx.credentials, ctx.orgId), base, path, { ...init, ...(ctx.deadline ? { timeoutMs: ctx.deadline.wholeMs } : {}), ...(ctx.privacy === "personal" ? { privacy: ctx.privacy, requiredFeatures: ["no-redirects"] } : {}) })
            : await pinnedFetch(`${base}${path}`, pin!, { ...init, ...(ctx.deadline ? { timeoutMs: ctx.deadline.wholeMs } : {}) });
        } catch (err) {
          throw providerError(id, reasonFromTransportError(err), redactSecrets(`${id}: ${(err as Error)?.message ?? String(err)}`, secrets));
        }
      };
      // One seam, so every capability (chat, embed, the image ones) gets the retry
      // rather than whichever call site remembered to ask for it. The body is untouched
      // until after the last attempt, so retrying a streamed response is safe here.
      const retrying = async (
        path: string,
        init: CallInit,
      ): Promise<PinnedResponse> => {
        let res = await once(path, init);
        for (let attempt = 0; !res.ok; attempt++) {
          // PinnedResponse deliberately exposes only ok/status/text/json, so there is no
          // Retry-After to read. Widening that SSRF-facing type for a backoff hint is a
          // bad trade; retryDelayMs still takes the parameter so honouring the header is
          // a one-line change if the response type ever carries them.
          const wait = retryDelayMs(res.status, null, attempt);
          if (wait == null) return res;
          await new Promise((r) => setTimeout(r, wait));
          res = await once(path, init);
        }
        return res;
      };
      // A JSON request a model refuses an optional knob of (a deprecated
      // temperature) is sent again without it, and remembered for the model
      // (refused-params.ts). Anything else goes as it came.
      const call = async (
        path: string,
        init: CallInit,
      ): Promise<PinnedResponse> => {
        let json: Record<string, unknown> | null = null;
        try {
          const parsed = init.method === "POST" && typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
        } catch {
          // a body that is not JSON is sent as it is
        }
        if (!json) return retrying(path, init);
        return sendDroppingRefused(id, model, json, (b) => retrying(path, { ...init, body: JSON.stringify(b) }));
      };
      switch (ctx.capability) {
        case "embed-text": {
          const res = await call("/embeddings", {
            method: "POST",
            headers,
            body: JSON.stringify({ model, input: String(ctx.input.text ?? "") }),
          });
          if (!res.ok) failed(res.status, await res.text());
          const body = (await res.json()) as {
            data: Array<{ embedding: number[] }>;
            usage?: { prompt_tokens?: number };
            model?: unknown;
          };
          return {
            result: { vector: body.data[0]?.embedding ?? [] },
            input_tokens: body.usage?.prompt_tokens ?? 0,
            output_tokens: 0,
            cost_cents: 0, // self-hosted / user-billed — Cobblr never estimates it
            served_model: servedModelOf(body.model),
          };
        }
        // The builder sends a conversation like chat does (no tools), and reads
        // the answer the same way.
        case "design-workspace":
        case "chat":
        case "plan-changes":
        case "summarise":
        case "classify-image":
        case "split-image":
        case "identify-glance":
        case "personal-document-read":
        case "document-read":
        case "identify-image":
        case "rank-images":
        case "extract-text":
        case "match-to-catalog": {
          const body: Record<string, unknown> = {
            model,
            messages: buildMessages(ctx.capability === "personal-document-read" ? "document-read" : ctx.capability, ctx.input),
          };
          // Native tool-calling for chat: forward the neutral tool defs. A
          // server that doesn't support tools 4xxes on the field — retried
          // once without them (graceful no-tools degrade for local models).
          const toolDefs = isChatTurn(ctx.capability) ? toolsOf(ctx.input) : null;
          if (toolDefs) body.tools = openAiToolsOf(toolDefs);
          // Stream when somebody is watching AND there are no tools in play:
          // a tool call arrives as its own delta shape, and half-parsing one
          // to show it typing is a way to run the wrong tool. A tool-using
          // round is short anyway; it is the long prose answer that needs to
          // show up as it is written.
          const streamText = isChatTurn(ctx.capability) && typeof ctx.onDelta === "function" && !toolDefs;
          // A hosted provider is given a first-byte bound by the platform
          // (aiCallDeadlineFor), and a bound needs a stream to see the first
          // byte: so every chat and plan call streams, tools or not (#9770).
          // Tool calls are collected whole and read at the end. A local one
          // gets no bound, and the bridge carries its own deadline.
          const firstByteMs = ctx.deadline?.firstByteMs && isChatTurn(ctx.capability) && !bridged ? ctx.deadline.firstByteMs : undefined;
          const streamed = streamText || firstByteMs !== undefined;
          // A streamed answer reports its usage only when asked, in one last
          // frame (#6197): without it every streamed turn logged zero tokens.
          if (streamed) {
            body.stream = true;
            body.stream_options = { include_usage: true };
          }
          // MCP tool relay (a Claude-subscription bridge behind the OpenAI wire):
          // forward the per-request grant so the bridge spawns `claude -p
          // --mcp-config`. A real OpenAI-compatible server ignores this field.
          const mcpRelay = (ctx.input as Record<string, unknown>).mcp;
          if (isChatTurn(ctx.capability) && mcpRelay && typeof mcpRelay === "object") body.mcp = mcpRelay;
          // response_format json_object is OpenAI-specific; local servers vary.
          // The JSON-shaped prompts already instruct the model, and every
          // consumer robust-parses (parseJsonReply) — so it is NOT sent by
          // default. A caller that hands over an explicit output_schema (the
          // builder) gets it forwarded as a json_schema constraint: it is the
          // one case where the shape matters more than the widest server set,
          // and a server that rejects the field is retried without it below.
          const outputSchema = (ctx.input as Record<string, unknown>).output_schema;
          // Every job, not only a chat turn (#5790): a local server reading a
          // receipt is held to its shape as the builder is.
          const constrained = outputSchema && typeof outputSchema === "object" && !Array.isArray(outputSchema);
          if (constrained) {
            body.response_format = { type: "json_schema", json_schema: { name: "cobblr_output", schema: outputSchema } };
          }
          const reader = streamed ? openAiStreamReader(streamText ? (piece) => ctx.onDelta?.(piece) : undefined) : null;
          const streaming = reader ? { onChunk: (c: string) => reader.push(c), ...(firstByteMs ? { firstByteMs } : {}) } : {};

          let res = await call("/chat/completions", { method: "POST", headers, body: JSON.stringify(body), ...streaming });
          if (!res.ok && body.stream_options && res.status >= 400 && res.status < 500) {
            // A server that does not know stream_options refuses it with a 4xx:
            // the answer matters more than its count, so ask again without it.
            await res.text().catch(() => "");
            delete body.stream_options;
            res = await call("/chat/completions", { method: "POST", headers, body: JSON.stringify(body), ...streaming });
          }
          if (!res.ok && constrained && res.status >= 400 && res.status < 500) {
            // A server that does not speak json_schema says so with a 4xx; the
            // prompt already asks for the shape, so drop the constraint and go on.
            await res.text().catch(() => "");
            delete body.response_format;
            res = await call("/chat/completions", { method: "POST", headers, body: JSON.stringify(body), ...streaming });
          }
          if (!res.ok && toolDefs) {
            const errText = await res.text();
            if (!looksLikeNoToolSupport(res.status, errText)) failed(res.status, errText);
            delete body.tools;
            res = await call("/chat/completions", { method: "POST", headers, body: JSON.stringify(body), ...streaming });
          }
          if (!res.ok) failed(res.status, await res.text());
          if (reader?.sawFrame) {
            // A streamed body is SSE frames, not one JSON object: what it said
            // was collected on the way past, and is read below as if unstreamed.
            const done = reader.completion();
            const said = done.choices[0]?.message;
            if (!said?.content?.trim() && !said?.tool_calls?.length) throw new Error(`${id}: the stream carried no text`);
          }
          const out = (reader?.sawFrame ? reader.completion() : await res.json()) as {
            choices: Array<{
              // Google's endpoint says its MAX_TOKENS here as "length" too.
              finish_reason?: string | null;
              message: {
                role: string;
                content: string | null;
                tool_calls?: Array<
                  { id?: string; function?: { name?: string; arguments?: unknown } } & Record<string, unknown>
                >;
              };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
            /** The model that answered, which a provider may have swapped
             *  for the one asked (Google redirects a deprecated Gemini). */
            model?: unknown;
          };
          refuseCutOff(id, out.choices[0]?.finish_reason === "length", ctx);
          const msg = out.choices[0]?.message ?? { role: "assistant", content: "" };
          const calls = parseOpenAiToolCalls(msg);
          return {
            result: {
              role: msg.role ?? "assistant",
              // What a person already watched arrive is kept as they saw it.
              content: streamText && reader?.sawFrame ? (msg.content ?? "") : stripLeakedReasoning(msg.content ?? ""),
              ...(calls ? { tool_calls: calls } : {}),
            },
            ...bridgeUsage(out),
            cost_cents: 0,
            served_model: servedModelOf(out.model),
          };
        }
        default:
          throw new Error(`${id}: capability ${ctx.capability} not implemented`);
      }
    },
    // What this endpoint serves (/models): a self-hosted server lists what it
    // has loaded, which is the menu, not a guess about it.
    ...(opts.liveModels ? { listModels: async (credentials: Record<string, unknown>) => {
      const base = resolveBase(credentials);
      if (opts.localOnly) assertLocalAiEndpoint(base, credentials, String(credentials.model || ""));
      const headers = { ...extraHeaders, ...authHeadersFor(credentials) };
      let res: PinnedResponse;
      if (viaBridge(credentials)) {
        res = await edgeFetch(edgeKeyFor(credentials), base, "/models", { headers });
      } else {
        const pin = await assertSafeAiEndpoint(base, platform().ai.getEndpointPolicy());
        if (opts.localOnly) assertLocalAiPin(pin);
        res = await pinnedFetch(`${base}/models`, pin, { headers });
      }
      if (!res.ok) throw new Error(providerSentence(reasonFromResponse(res.status, await res.text().catch(() => "")), { provider: id }));
      const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
      return (body.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
    } } : {}),
    testConnection: async (credentials) => {
      const secrets = Object.values(credentials);
      try {
        const base = resolveBase(credentials);
        if (opts.localOnly) assertLocalAiEndpoint(base, credentials, String(credentials.model || ""));
        const headers = { ...extraHeaders, ...authHeadersFor(credentials) };
        let res: PinnedResponse;
        if (viaBridge(credentials)) {
          res = await edgeFetch(edgeKeyFor(credentials), base, "/models", { headers });
        } else {
          const pin = await assertSafeAiEndpoint(base, platform().ai.getEndpointPolicy());
          if (opts.localOnly) assertLocalAiPin(pin);
          res = await pinnedFetch(`${base}/models`, pin, { headers });
        }
        if (!res.ok) {
          // The verdict is the provider's reason, said as the sentence a person
          // acts on; the status and body go nowhere a person reads.
          const body = await res.text().catch(() => "");
          const reason = reasonFromResponse(res.status, body);
          return { ok: false, reason, error: providerSentence(reason, { provider: id, retryAfterSec: retryAfterSecOf(body) }) };
        }
        const body = (await res.json()) as { data?: Array<{ id: string }> };
        // The full list travels back, not just a preview string. Validating the key IS a
        // model-list request, so the list is already in hand: throwing it away and then
        // asking the user to type an exact model name is work nobody needed to do. Ids
        // keep the provider's own order and are not filtered here — which models suit a
        // capability is the caller's judgement, not this adapter's.
        const models = (body.data ?? []).map((m) => m.id).filter((x) => typeof x === "string");
        return {
          ok: true,
          models,
          detail: models.length ? `serving ${models.length} model(s)` : undefined,
        };
      } catch (err) {
        const reason = reasonFromTransportError(err);
        return { ok: false, reason, error: providerSentence(reason, { provider: id }), detail: redactSecrets((err as Error)?.message ?? String(err), secrets) };
      }
    },
  };
}

export function register(): void {
  platform().ai.registerProvider(
    buildCompatProvider({
      id: "openai-compat",
      label: "OpenAI-compatible (LM Studio, vLLM, …)",
      describeCredentials: () => ({
        base_url: {
          label: "Base URL (e.g. http://192.168.1.50:1234/v1, LM Studio's local server)",
          secret: false,
        },
        api_key: {
          label: "API key (optional. LM Studio needs none; gateways need one)",
          secret: true,
        },
        model: {
          label: "Model (optional. Leave blank for LM Studio; gateways/vLLM need the exact name)",
          secret: false,
        },
        mcp_relay: {
          label: "How this AI runs tools",
          secret: false,
          choices: [
            { value: "", label: "Returns tool calls for Cobblr to run (standard)" },
            { value: "bridge", label: "Runs tools itself. Give it read-only workspace access via MCP" },
          ],
        },
        ...TRANSIT_FIELD,
      }),
      resolveBase: baseOf,
      liveModels: true,
    }),
  );
}
