// Hosted MCP endpoint — the remote face for claude.ai and any HTTP MCP client.
//
// A small, self-contained MCP JSON-RPC handler mounted on the public webhook
// seam at **`POST /api/v1/hooks/mcp`**. Each tool proxies to this api's OWN
// REST surface with the caller's Bearer token, so all auth + permission
// enforcement is reused verbatim — this adds none of its own.
//
// WHY IT LIVES IN CORE (moved from the hosted overlay, 2026-08-15). Core
// already shipped every part of Ask-Cobb-over-a-bridge tool relay: the
// "How this AI runs tools" connection flag, the grant minting
// (`signMcpReadGrant`), the read-only clamp (`mcpReadPathAllowed`), the
// claude-code bridge itself — and pointed the bridge at
// `<origin>/api/v1/hooks/mcp`. That endpoint existed only in the proprietary
// overlay, so on a SELF-HOSTED instance the grant aimed at a 404 and the
// assistant silently had no tools. Core advertising a feature it cannot serve
// is the bug; the handler has no hosted-only logic (no billing, no
// entitlement, no multi-tenant specifics), so it belongs here.
//
// Auth: per-request `Authorization: Bearer <cbt_…>` (a Cobblr API token) or the
// short-lived read grant the bridge relay carries. The process holds no
// credentials and never elevates.

import { createHash } from "node:crypto";
import { platform } from "@cobblr/platform-contract";
import { CODE_MODE_TOOLS, codeDoorHeaders, codeModeTool, mcpAnswerOf, planKeeper, progressTeller, type CodeModeAnswer, type RunEvent } from "@cobblr/code-mode";
import { getTool, READ_TOOLS_THAT_POST, RETRY_ARG, requestHeaders, hostedToolList, retryKeyOf, toolFromMcpName, workspaceLinks, type WorkspaceApi } from "@cobblr/workspace-tools";
import { describeTool } from "@cobblr/platform-contract/tool-words";
import type { PublicWebhookResponse } from "./hosted-seams.js";
import { publicBaseUrl } from "@cobblr/platform-contract/public-url";
import { instanceOfGrants, signMcpWriteGrant, verifySession } from "../auth/jwt.js";
import { resolveApiToken } from "../auth/api-tokens.js";
import { MCP_PATH, originOf, protectedResourceMetadataUrl } from "../auth/oauth.js";
import { mcpProxyHeaders } from "../auth/mcp-proxy.js";
import { actionRefusal } from "./ai-action-door.js";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { productName } from "./product-name.js";

const SELF_BASE = `${selfOrigin()}/api/v1`;
const SERVER_INFO = { name: "cobblr", version: "0.1.0" };

type Json = Record<string, unknown>;

// ── tool specs (MCP inputSchema = JSON Schema) ──────────────────────────────
/** The tool surface, built by the one function the lint that counts what every
 *  turn sends also calls (hostedToolList), with code mode's tools beside
 *  the registry's. */
export const HOSTED_MCP_TOOLS = hostedToolList(CODE_MODE_TOOLS);

// ── REST proxy (caller's Bearer reused → all auth/permissions enforced) ──────
async function rest(token: string, method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<unknown> {
  const res = await apiFetch(`${SELF_BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...mcpProxyHeaders(),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    const err = (parsed as { error?: unknown })?.error ?? parsed ?? `HTTP ${res.status}`;
    throw new Error(typeof err === "string" ? err : JSON.stringify(err));
  }
  return parsed;
}

/** A held token names its workspace; a call aimed at another is refused in
 *  words the model can repeat, rather than a bare 403 from the route. */
function heldSlug(slug: string, args: Json): string {
  const asked = typeof args.workspace === "string" ? args.workspace.trim() : "";
  if (asked && asked !== slug) throw new Error(`This connection is for the ${slug} workspace only.`);
  return slug;
}

function slugOf(args: Json, defaultSlug: string | null): string {
  const s = (typeof args.workspace === "string" ? args.workspace.trim() : "") || defaultSlug || "";
  if (!s) throw new Error("No workspace. Pass `workspace` (the org slug), set ?workspace= on the endpoint, or call cobblr_list_workspaces.");
  return s;
}

/** The caller's Bearer, bound to one workspace — the seam every registry tool
 *  executes against. Auth and permissions stay entirely the api's: this proxies
 *  to its OWN REST surface with the user's token and adds nothing. */
function workspaceApiFor(token: string, slug: string, marks: Record<string, string> = {}): WorkspaceApi {
  // The caller is outside this box, so only the public address is a link it
  // can open; with none configured, tools say "file ids only".
  const origin = publicBaseUrl();
  return {
    link: workspaceLinks({ apiBase: origin ? `${origin}/api/v1` : null, appOrigin: origin || null }, slug),
    // This connection on this workspace: its reads judge its changes.
    readerScope: `mcp:${createHash("sha256").update(token).digest("hex").slice(0, 32)}:${slug}`,
    async request(method, path, body, opts) {
      const res = await apiFetch(`${SELF_BASE}/orgs/${slug}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...mcpProxyHeaders(),
          // Says an MCP client is calling, so an API-token call is stamped as
          // the MCP door (a service job then follows MCP's consent), the way
          // the stdio server already says it. A relay grant is the assistant
          // whatever this says.
          "x-cobblr-client": "mcp",
          // A script's door mark (codeDoorHeaders), or nothing: it can only
          // make the request less trusted, never more (ai-door.ts).
          ...marks,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...requestHeaders(opts),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let parsed: unknown = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { raw: text };
        }
      }
      return { status: res.status, body: (parsed ?? {}) as Record<string, unknown> };
    },
  };
}

// ── what the CALLER can actually do ─────────────────────────────────────────
// A surface must never advertise a capability its caller cannot use. The relay
// hands `claude -p` a READ grant, but this endpoint used to list all twenty-two
// tools to everyone — so Cobb reached for create_record, hit the read clamp's
// 403, and told the user to "reconnect the connector with write access", a
// setting that does not exist. The user had already said yes (chat consent
// "Changes: auto"); the answer read like a permissions problem of theirs
// (2026-08-17, prod).
//
// So: a full API token (or a plain session) can do everything its bearer can.
// A relay grant can read, and can additionally create/update/delete records
// exactly when the user's OWN chat consent says writes apply automatically —
// the same `write_mode` the in-app chat honours, read from the same endpoint.
// Actions stay out: the consent model has them always confirm, and a relayed
// chat has nowhere to ask.
type Caller =
  | { kind: "full" }
  | { kind: "grant"; slug: string; userId: string }
  /** A personal token held to a workspace and/or an access level. REST
   *  enforces both (token-access.ts); this side pins the workspace and lists
   *  only the tools the access level can run, so the model is never offered a
   *  write it will be refused. */
  | { kind: "held"; slug: string | null; lookOnly: boolean };

/** A relay grant another instance minted. Not caught with the other verify
 *  failures: it is the configuration fault to name, not a token to let the
 *  api reject later in words about permissions. */
export class GrantFromElsewhere extends Error {
  constructor(minted: string, here: string) {
    super(
      `This chat was started on the ${minted || "unnamed"} instance, but its assistant reached the ${here || "unnamed"} one. ` +
        `Nothing was read or changed. The ${minted || "starting"} instance must hand its bridge its own address (COBBLR_MCP_RELAY_URL).`,
    );
    this.name = "GrantFromElsewhere";
  }
}

async function callerOf(token: string): Promise<Caller> {
  if (token.startsWith("cbt_")) {
    const t = await resolveApiToken(token).catch(() => null);
    if (t && (t.access || t.orgId)) return { kind: "held", slug: t.orgSlug, lookOnly: t.access === "look" };
    return { kind: "full" };
  }
  try {
    const claims = await verifySession(token);
    const aud = typeof claims.aud === "string" ? claims.aud : "";
    if (aud.startsWith("mcp-read:") && claims.sub) {
      // Two instances can share a database and a signing secret (a canary
      // beside its release). A grant minted by the other one verifies here,
      // and its chat would then be answered by THIS instance's code, which
      // may be older: the canary's offered-change fix was invisible for a
      // day because its bridge was handed the release's address. Refuse it
      // by name instead of answering with the wrong build.
      // A grant from before grants said where they came from has no claim
      // to compare, and expires within the quarter hour.
      const minted = claims.ins;
      if (minted !== undefined && minted !== instanceOfGrants()) {
        throw new GrantFromElsewhere(minted, instanceOfGrants());
      }
      return { kind: "grant", slug: aud.slice("mcp-read:".length), userId: String(claims.sub) };
    }
  } catch (err) {
    if (err instanceof GrantFromElsewhere) {
      console.error(`[mcp] ${err.message}`);
      throw err;
    }
    // Not a JWT we can read — let the api's own auth reject it per call.
  }
  return { kind: "full" };
}

export type McpWriteMode = "off" | "ask" | "auto";
type WriteMode = McpWriteMode;

/** The user's chat consent, read with their own grant. Unreachable/unknown =
 *  "ask" and no scripts, which is the product default and the safe direction.
 *  `scripts` is the chat's own answer to whether this person's chat is given
 *  code mode (core-ai script-models.ts): a relayed turn IS that chat. */
async function chatConsentFor(token: string, slug: string): Promise<{ mode: WriteMode; scripts: boolean }> {
  try {
    const body = (await rest(token, "GET", `/orgs/${slug}/modules/core-ai/chat/prefs`)) as {
      write_mode?: unknown;
      scripts?: unknown;
    } | null;
    const m = body?.write_mode;
    return { mode: m === "auto" || m === "off" ? m : "ask", scripts: body?.scripts === true };
  } catch {
    return { mode: "ask", scripts: false };
  }
}
const writeModeFor = async (token: string, slug: string): Promise<WriteMode> => (await chatConsentFor(token, slug)).mode;

/** Why this caller may not run this write tool, or null if they may.
 *
 *  TOOL granularity. invoke_action used to be refused here in every mode, on
 *  the reasoning that actions always confirm and a relay cannot ask - which
 *  removed the tool from the list entirely, so the assistant reported having no
 *  way to run ANY action rather than a reason (2026-08-19). But the real line
 *  was never actions-vs-records: a relay auto-applies create / update on
 *  records because those are tracked and undoable, and reordering locations
 *  is undone by reordering them again. So the tool follows the same consent as
 *  every other write, and the per-ACTION judgement moves to actionRefusal,
 *  where it can name the action and say what to do instead.
 *
 *  The one per-tool rule is the delete, held for a person in every mode, as
 *  the in-app chat holds it at auto. */
export function writeRefusal(tool: string, mode: WriteMode): string | null {
  // A delete is held for a person in the in-app chat at "auto" too: a
  // record's own text (a name, a scanned note) must never be able to steer
  // an unconfirmed delete, and an outside assistant reads the same text. So
  // the relay never offers one, whatever the mode.
  if (tool === "delete_record") {
    return `Deleting needs a person to confirm it, and this connection has no way to show a confirmation. Delete it in ${productName()}, where the confirm step appears.`;
  }
  if (mode === "auto") return null;
  return mode === "off"
    ? 'Changes are turned off for this chat. The user can allow them in the chat\'s tool settings ("Changes" → Ask or Auto).'
    : `Changes are set to "Ask" for this chat, and this connection cannot show a confirmation prompt. The user can switch "Changes" to Auto in the chat's tool settings (every change stays tracked and undoable), or make this one in ${productName()} directly.`;
}

export { actionRefusal };

/** Why a RELAY grant (an in-app chat turn on a bridge) may not call this
 *  write tool at all, or null. The one answer the tool list and the call path
 *  both read, so the list can never offer a tool the call refuses.
 *
 *  A record write goes to the chat's own write door in every mode but "off":
 *  that door applies it, or OFFERS it to the person watching the turn when it
 *  may not apply on its own (#4574), so "no way to confirm" is never a reason
 *  to refuse it here. */
export function relayRefusal(tool: string, mode: WriteMode): string | null {
  const consentBy = getTool(tool)?.consentBy;
  // A service job's consent is the server's gate, not the Changes setting:
  // work that changes nothing runs even on Ask, and a physical job is
  // refused there with what to do instead.
  if (consentBy === "service-gate") return null;
  // A question to a person changes nothing until they answer, so Ask has
  // nothing to confirm; off still means the assistant asks nobody.
  if (consentBy === "the-answer") return mode === "off" ? writeRefusal(tool, "off") : null;
  if (LEDGERED_TOOLS.has(tool)) {
    return mode === "off" ? (writeRefusal(tool, "off") ?? "Changes are turned off for this chat.") : null;
  }
  return writeRefusal(tool, mode);
}

// Read tools that POST to read, shared with the stdio MCP server.
export { READ_TOOLS_THAT_POST };

/** The tool list a relay grant sees at `write_mode`. Exported so the guardrail
 *  test can assert advertise-equals-execute without going over HTTP. */
export function toolsForWriteMode(mode: WriteMode, scripts = false): typeof HOSTED_MCP_TOOLS {
  return HOSTED_MCP_TOOLS.filter((t) => {
    // Code mode goes to the chat only where the chat itself is given it, and
    // never the tool that applies a plan: there the person answers a card.
    const code = codeModeTool(t.name);
    if (code) return scripts && !code.changes;
    // A grant is pinned to the one workspace it was made in; the list of
    // workspaces is refused to it, and there is nothing to choose between.
    if (t.name === "cobblr_list_workspaces") return false;
    const reg = toolFromMcpName(t.name);
    // A plan exists only where the chat is given scripts.
    if (reg?.sentWhen === "scripts" && !scripts) return false;
    if (!reg) return true;
    if (reg.mode === "read") return !READ_TOOLS_THAT_POST.has(reg.name);
    return relayRefusal(reg.name, mode) === null;
  });
}

/** What a token held to look only is offered: no writes, and no read that has
 *  to POST. */
export function toolsForLookOnly(): typeof HOSTED_MCP_TOOLS {
  return HOSTED_MCP_TOOLS.filter((t) => {
    const reg = toolFromMcpName(t.name);
    return reg ? reg.mode !== "write" && !READ_TOOLS_THAT_POST.has(reg.name) : !codeModeTool(t.name)?.changes;
  });
}

async function toolsFor(caller: Caller, token: string): Promise<typeof HOSTED_MCP_TOOLS> {
  if (caller.kind === "full") return HOSTED_MCP_TOOLS;
  if (caller.kind === "held") return caller.lookOnly ? toolsForLookOnly() : HOSTED_MCP_TOOLS;
  const consent = await chatConsentFor(token, caller.slug);
  return toolsForWriteMode(consent.mode, consent.scripts);
}

/** Tell the user's open chat turn what this relayed call is doing.
 *
 *  Fire-and-forget in both directions: a turn that is not open, a slow write, a
 *  failed one — none of it may delay or fail the tool the model is waiting on.
 *  Narration is worth exactly nothing if it can break the thing it narrates. */
/** The one human-readable thing in a tool result: what the record is called. */
function nameOf(data: unknown): string {
  if (data && typeof data === "object") {
    const n = (data as Record<string, unknown>).name;
    if (typeof n === "string" && n.trim()) return n.trim();
  }
  return "";
}

/** The writes the chat ledger knows how to record and undo. Exported because a
 *  write tool that is NOT in here bypasses the ledger silently — no undo beside
 *  the answer, no record of what was asked for — which is exactly how this bug
 *  arrived. A test holds this set against the registry's write tools. */
export const LEDGERED_TOOLS = new Set([
  "add_thing",
  "file_inbox_items",
  "put_back_scan_item",
  "change_scan_item",
  "create_record",
  "create_records",
  "update_record",
  "delete_record",
  "invoke_action",
  // Always offered to the person on that door, never applied by it.
  "undo_script_plan",
]);

function narrate(token: string, slug: string, step: Record<string, unknown>): void {
  void rest(token, "POST", `/orgs/${slug}/modules/core-ai/chat/turns/open/steps`, step).catch(() => {});
}

/** A script's steps and calls onto the open turn, one after another: sent at
 *  once, they could land in any order and show a call under the wrong step. */
function narrateRun(token: string, slug: string): (step: Record<string, unknown>) => void {
  let last: Promise<unknown> = Promise.resolve();
  return (step) => {
    last = last.then(() => rest(token, "POST", `/orgs/${slug}/modules/core-ai/chat/turns/open/steps`, step)).catch(() => {});
  };
}

/** A run's event as the chat's own step event (core-ai turns.ts). */
function stepOfRun(ev: RunEvent): Record<string, unknown> {
  if (ev.t === "step") return { kind: "step", name: "cobblr_run", heading: ev.heading };
  if (ev.t === "call") return { kind: "tool", name: ev.tool || "unknown", call: ev.id, text: ev.text };
  return { kind: "tool-result", name: ev.tool || "unknown", call: ev.id, text: ev.text, ok: ev.ok, summary: ev.why ?? "", ...(ev.planned ? { planned: true } : {}) };
}

/** A call's arguments without its request_id, which says how to send it and
 *  is no part of the change. */
function withoutRetryId(args: Json): Json {
  const { [RETRY_ARG]: _id, ...rest } = args;
  return rest;
}

/** A tool answer that is already the text the model reads, never JSON-quoted
 *  again: a script's output, or its refusal in a sentence. */
class RawAnswer {
  readonly answer: CodeModeAnswer;
  constructor(answer: CodeModeAnswer) {
    this.answer = answer;
  }
}

async function callTool(name: string, args: Json, token: string, defaultSlug: string | null, onEvent?: (ev: RunEvent) => void): Promise<unknown> {
  // The one non-workspace tool.
  if (name === "cobblr_list_workspaces") return rest(token, "GET", "/orgs");

  const codeTool = codeModeTool(name);
  const tool = codeTool ? undefined : toolFromMcpName(name);
  if (!codeTool && !tool) throw new Error(`Unknown tool: ${name}`);
  const caller = await callerOf(token);
  if (codeTool) {
    // A script changes nothing itself, so a token that can only look runs one
    // too, with no write tool in it. The script's own requests are this
    // caller's, with its door marked "code".
    const slug =
      caller.kind === "grant"
        ? caller.slug
        : caller.kind === "held" && caller.slug
          ? heldSlug(caller.slug, args)
          : slugOf(args, defaultSlug);
    const relayed = caller.kind === "grant";
    const consent = relayed ? await chatConsentFor(token, slug) : null;
    if (consent && !consent.scripts) {
      throw new Error("Scripts are not available in this chat. Call the read tools one at a time.");
    }
    if (relayed && codeTool.changes) throw new Error("The person agrees to the plan on its card in this chat. It cannot be applied for them.");
    // A bridged chat's plan is written with the chat's own write grant, minted
    // for that one call; what comes of it is a card.
    const keepPlan =
      caller.kind === "grant" ? async (calls: Parameters<ReturnType<typeof planKeeper>>[0]) => planKeeper(workspaceApiFor(await signMcpWriteGrant(caller.userId, slug), slug, codeDoorHeaders()))(calls) : undefined;
    const api = workspaceApiFor(token, slug, codeDoorHeaders());
    const say = relayed ? narrateRun(token, slug) : null;
    say?.({ kind: "tool", name: codeTool.name, args: withoutRetryId(args), text: describeTool(codeTool.name, {}) });
    const told = say ? (ev: RunEvent) => say(stepOfRun(ev)) : onEvent;
    const answer = await codeTool.run(
      {
        api,
        slug,
        lookOnly: consent?.mode === "off" || (caller.kind === "held" && caller.lookOnly),
        ...(keepPlan ? { keepPlan } : {}),
        readerKey: api.readerScope ?? slug,
        // A relayed run is shown on the turn its person is watching.
        showInActivity: !relayed,
        ...(told ? { onEvent: told } : {}),
      },
      args,
    );
    say?.({ kind: "tool-result", name: codeTool.name, ok: !answer.isError, summary: answer.isError ? answer.text.slice(0, 160) : "", ...(answer.record ? { run: answer.record } : {}) });
    return new RawAnswer(answer);
  }
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  // A grant is pinned to ONE workspace server-side; honour that here too, so a
  // `workspace` argument can never aim the call — or the write grant minted for
  // it — at a different workspace than the one the user is chatting in.
  if (caller.kind === "held" && caller.lookOnly && (tool.mode === "write" || READ_TOOLS_THAT_POST.has(tool.name))) {
    throw new Error(`This connection's token can look but not change anything. Make changes in ${productName()}, or connect with a token that can make changes.`);
  }
  const slug =
    caller.kind === "grant"
      ? caller.slug
      : caller.kind === "held" && caller.slug
        ? heldSlug(caller.slug, args)
        : slugOf(args, defaultSlug);

  // A relay grant reads with the token it was given; a consented record write
  // runs on a 60-second write grant minted here, for this call only, and never
  // handed back to the bridge.
  let execToken = token;
  if (caller.kind === "grant" && tool.mode === "write") {
    // A record write goes to the chat's own door, which applies it or offers
    // it for the person to confirm on the turn they are watching: a relayed
    // chat HAS a confirm step (#4574). Everything else is judged as before.
    const refusal = relayRefusal(tool.name, await writeModeFor(token, caller.slug));
    if (refusal) throw new Error(refusal);
    execToken = await signMcpWriteGrant(caller.userId, caller.slug);
  }

  // Only a relay grant narrates: that is the caller that IS an in-app chat turn
  // the user is watching. A full API token is a script or a connector with no
  // panel in front of it.
  const write = tool.mode === "write";
  if (caller.kind === "grant") narrate(token, slug, { kind: "tool", name: tool.name, write, args: withoutRetryId(args) });

  // A RECORD write goes through the chat's own write endpoint, not straight at
  // the module route, so it lands in the change ledger with a before-image and
  // an undo — the same treatment an in-app write gets. Doing it here rather
  // than at the module route is the point: the ledger is a property of "the
  // assistant changed something", not of any one module.
  if (caller.kind === "grant" && write && LEDGERED_TOOLS.has(tool.name)) {
    // Sent again after a timeout with the same request_id, it is answered as
    // the first was: one record, one offer (retry-key.ts).
    const key = retryKeyOf(tool.name, args);
    const led = (await rest(execToken, "POST", `/orgs/${slug}/modules/core-ai/chat/writes`, { tool: tool.name, args: withoutRetryId(args) }, key ? `${key}.1` : undefined)) as { ok?: boolean; message?: string; entity?: unknown } | null;
    // The endpoint narrates its own result (it is the one that knows the ledger
    // id, which is what an Undo is made of), so nothing more is said here.
    if (!led?.ok) throw new Error(led?.message ?? "the change could not be made");
    return led;
  }

  const result = await tool.execute(workspaceApiFor(execToken, slug), args);
  if (caller.kind === "grant") {
    narrate(token, slug, {
      kind: write && result.ok ? "applied" : "tool-result",
      name: tool.name,
      ok: result.ok,
      // A NAME, not the record. The panel is showing a person what is
      // happening; a serialised row with its uuid and its nulls is noise
      // wearing the clothes of detail.
      summary: (result.ok ? nameOf(result.data) : (result.error ?? "")).slice(0, 160),
    });
  }
  // A tool that declines (a refusal with a reason, not a transport failure)
  // must reach the model as an error, or it reports success for something that
  // did not happen — the same mistake the in-app chat made until #1938.
  if (!result.ok) throw new Error(result.error ?? "the tool could not run");
  return result.data;
}

// ── minimal MCP JSON-RPC dispatch ───────────────────────────────────────────
function rpcResult(id: unknown, result: unknown): Json {
  return { jsonrpc: "2.0", id, result };
}
function rpcErr(id: unknown, code: number, message: string): Json {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** Notifications sent before the answer, for a caller reading a stream. */
type Notify = (notification: Json) => void;

/** One JSON-RPC message, answered. Exported so a test can ask the endpoint
 *  what it answers a grant without going over HTTP. */
export async function dispatch(msg: Json, token: string, defaultSlug: string | null, notify?: Notify): Promise<Json | null> {
  const { method, id, params } = msg as { method?: string; id?: unknown; params?: Json };
  // Notifications (no id) get no response body.
  if (id === undefined || id === null) {
    return null;
  }
  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: (params?.protocolVersion as string) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      try {
        return rpcResult(id, { tools: await toolsFor(await callerOf(token), token) });
      } catch (e) {
        if (e instanceof GrantFromElsewhere) return rpcErr(id, -32001, e.message);
        throw e;
      }
    case "tools/call": {
      const name = params?.name as string;
      const args = (params?.arguments as Json) ?? {};
      try {
        const onEvent = notify
          ? progressTeller(progressTokenOf(params), (p) => notify({ jsonrpc: "2.0", method: "notifications/progress", params: p }))
          : undefined;
        const data = await callTool(name, args, token, defaultSlug, onEvent);
        if (data instanceof RawAnswer) return rpcResult(id, mcpAnswerOf(data.answer));
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
      } catch (e) {
        return rpcResult(id, { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default:
      return rpcErr(id, -32601, `Method not found: ${method}`);
  }
}

const progressTokenOf = (params: Json | undefined): unknown => (params?._meta as Json | undefined)?.progressToken;

/** Whether this call is answered as a stream: a script, from a client that
 *  asked for progress and reads server-sent events. Every other call is one
 *  JSON answer, as it always was. */
export function wantsProgress(msg: Json | undefined, accept: string | string[] | undefined): boolean {
  const params = msg?.params as Json | undefined;
  const token = progressTokenOf(params);
  return (
    msg?.method === "tools/call" &&
    msg.id !== undefined &&
    msg.id !== null &&
    params?.name === "cobblr_run" &&
    (typeof token === "string" || typeof token === "number") &&
    /text\/event-stream/i.test(String(accept ?? ""))
  );
}

function bearer(headers: Record<string, string | string[] | undefined>): string | null {
  const h = headers["authorization"] ?? headers["Authorization"];
  const v = Array.isArray(h) ? h[0] : h;
  if (typeof v === "string" && v.startsWith("Bearer ")) return v.slice(7).trim() || null;
  return null;
}

export function registerHostedMcp(): void {
  platform().http.registerWebhook({
    id: "mcp",
    handle: async (req): Promise<PublicWebhookResponse> => {
      if (req.method !== "POST") {
        return { status: 405, body: { jsonrpc: "2.0", error: { code: -32000, message: "Use POST /api/v1/hooks/mcp." }, id: null } };
      }
      const token = bearer(req.headers);
      // Where a connector learns how to sign in (RFC 9728): every 401 names
      // the protected-resource metadata, so claude.ai can start OAuth from
      // nothing but this URL.
      const origin = originOf({ headers: req.headers as Record<string, string | string[] | undefined> });
      const challenge = (extra = "") =>
        `Bearer resource_metadata="${protectedResourceMetadataUrl(origin)}"${extra}`;
      if (!token) {
        return {
          status: 401,
          headers: { "www-authenticate": challenge() },
          body: { jsonrpc: "2.0", error: { code: -32001, message: "Missing bearer token. Connect with OAuth, or send Authorization: Bearer <cbt_…> (Configuration → Connect an AI assistant)." }, id: null },
        };
      }
      if (token.startsWith("cbt_")) {
        // An expired, revoked or foreign token is an HTTP 401, not a tool
        // error: that is what tells a connector to refresh or sign in again.
        const t = await resolveApiToken(token).catch(() => null);
        // A token in this deployment's own database, issued for its MCP
        // endpoint. Comparing the full URL re-derived the origin with a
        // guessed scheme and refused the connector's own token on a server
        // reached over plain http.
        if (!t || (t.audience && !t.audience.endsWith(MCP_PATH))) {
          return {
            status: 401,
            headers: { "www-authenticate": challenge(', error="invalid_token"') },
            body: { jsonrpc: "2.0", error: { code: -32001, message: "This token is not valid here. Sign in again." }, id: null },
          };
        }
      }
      const defaultSlug = typeof req.query.workspace === "string" ? req.query.workspace : null;
      const payload = req.body as Json | Json[];

      try {
        // Support a single message or a JSON-RPC batch.
        if (Array.isArray(payload)) {
          const out = (await Promise.all(payload.map((m) => dispatch(m, token, defaultSlug)))).filter((r): r is Json => r !== null);
          return { status: out.length ? 200 : 202, body: out.length ? out : undefined };
        }
        if (wantsProgress(payload, req.headers["accept"])) {
          return {
            status: 200,
            stream: async (send) => {
              const answer = await dispatch(payload, token, defaultSlug, send).catch((e) => rpcErr(payload.id, -32603, e instanceof Error ? e.message : String(e)));
              if (answer) send(answer);
            },
          };
        }
        const res = await dispatch(payload ?? {}, token, defaultSlug);
        return res === null ? { status: 202 } : { status: 200, body: res };
      } catch (e) {
        return { status: 500, body: { jsonrpc: "2.0", error: { code: -32603, message: e instanceof Error ? e.message : String(e) }, id: null } };
      }
    },
  });
  console.log("[mcp] hosted MCP endpoint registered — POST /api/v1/hooks/mcp (Bearer-authed; tools generated from the shared registry).");
}
