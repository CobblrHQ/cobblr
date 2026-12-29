// Tenant-side DB types for core-ai.

import type { Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface CoreAiProvidersTable {
  id: Generated<string>;
  provider_id: string;
  label: string;
  credentials_enc: string;
  config: Generated<Record<string, unknown>>;
  enabled: Generated<boolean>;
  monthly_budget_cents: number | null;
  /** What the save's probe said about the key (connection-verification.ts). */
  verification: Generated<Record<string, unknown> | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** A workspace's own order per job (0018, #5622): First first, each step a
 *  connection and model. */
export interface CoreAiJobStepsTable {
  job: string;
  position: number;
  /** A personal connection routed here; null = the workspace's own provider. */
  credential_id: string | null;
  provider_id: string;
  model: string;
  model_follows: string | null;
  updated_by: string | null;
  updated_at: Generated<Date>;
}

export interface CoreAiCapabilityDefaultsTable {
  capability: string;
  provider_id: string;
  /** A PERSONAL connection chosen for this job; null = the workspace's own
   *  provider named by provider_id. */
  credential_id: string | null;
  /** Always a model the provider serves: what an older api sends. */
  model: string;
  /** A family's latest ("claude-haiku-latest") when that was chosen (0016);
   *  the call then uses the newest listed model of the family. */
  model_follows: string | null;
  config: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CoreAiCallsTable {
  id: Generated<string>;
  provider_id: string;
  /** The connection's own name when the call was made (0014). */
  provider_label: string | null;
  capability: string;
  model: string | null;
  /** The model the provider said answered, when it said (0017). Null when
   *  it did not: a cached reply, an older row. Never a copy of `model`. */
  served_model: string | null;
  /** Who initiated the call (null = system-initiated, e.g. a wire). */
  user_id: string | null;
  input_summary: string | null;
  output_summary: string | null;
  /** Full prompt / response (images redacted, capped). For the activity log. */
  input_full: string | null;
  output_full: string | null;
  input_tokens: number | null;
  /** Prompt tokens read from and written to the provider's prompt cache
   *  (0020, #5319). Null for a call before them or a provider without one. */
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  cost_cents: number | null;
  duration_ms: number | null;
  ok: boolean;
  error: string | null;
  source_kind: string | null;
  source_id: string | null;
  cached: Generated<boolean>;
  invoked_at: Generated<Date>;
}

export interface CoreAiCacheTable {
  cache_key: string;
  capability: string;
  result: Record<string, unknown>;
  cost_cents: number | null;
  hit_count: Generated<number>;
  created_at: Generated<Date>;
  last_hit_at: Date | null;
}

export interface CoreAiDB {
  core_ai_providers: CoreAiProvidersTable;
  core_ai_capability_defaults: CoreAiCapabilityDefaultsTable;
  core_ai_job_steps: CoreAiJobStepsTable;
  core_ai_calls: CoreAiCallsTable;
  core_ai_cache: CoreAiCacheTable;
  core_ai_basics: CoreAiBasicsTable;
  core_ai_basics_misses: CoreAiBasicsMissesTable;
  core_ai_commands: CoreAiCommandsTable;
  core_ai_command_runs: CoreAiCommandRunsTable;
  core_ai_chat_prefs: CoreAiChatPrefsTable;
  core_ai_chat_writes: CoreAiChatWritesTable;
  core_ai_chat_turns: CoreAiChatTurnsTable;
  core_ai_chat_turn_events: CoreAiChatTurnEventsTable;
  core_ai_offers: CoreAiOffersTable;
  core_ai_plan_lines: CoreAiPlanLinesTable;
  core_ai_conversations: CoreAiConversationsTable;
  core_ai_model_state: CoreAiModelStateTable;
}

/** What the AI must say once per workspace (0016): see the migration. */
export interface CoreAiModelStateTable {
  key: string;
  value: string;
  updated_at: Generated<Date>;
}

/** One chat turn: persisted so it survives the request that started it. */
export interface CoreAiChatTurnsTable {
  id: Generated<string>;
  user_id: string;
  prompt: string;
  status: Generated<"queued" | "running" | "done" | "failed">;
  result: unknown | null;
  error: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  finished_at: Date | null;
}

/** Progress events for a turn, dense seq so a reconnect can resume. */
export interface CoreAiChatTurnEventsTable {
  turn_id: string;
  seq: number;
  kind: string;
  payload: unknown;
  created_at: Generated<Date>;
}

// Ask Cobb per-user tool consent: may the chat READ this user's workspace data
// into prompts, and what's the write mode (off / ask / auto)? Absent row =
// read on + ask. write_tools is the boolean-era column kept for back-compat;
// write_mode is the source of truth.
export interface CoreAiChatPrefsTable {
  user_id: string;
  read_tools: Generated<boolean>;
  write_tools: Generated<boolean>;
  write_mode: Generated<string>;
  updated_at: Generated<Date>;
  /** The model pill: null = the workspace default. */
  provider_id: string | null;
  model: string | null;
  credential_id: string | null;
  /** A family's latest when that was picked on the pill (0016). */
  model_follows: string | null;
}

// The AI change ledger: every write Cobb executes (confirmed or auto-applied),
// with a before-image so undo is mechanical. An undo is its own row (undo_of).
export interface CoreAiChatWritesTable {
  plan_offer_id: Generated<string | null>;
  plan_line: Generated<number | null>;
  plan_part: Generated<number>;
  plan_undo_state: Generated<string | null>;
  id: Generated<string>;
  user_id: string;
  tool: "create" | "update" | "delete" | "action";
  entity_kind: string;
  entity_id: string | null;
  entity_label: Generated<string>;
  before: unknown | null;
  /** What this change PRODUCED, and a hash of it. Undo compares the record's
   *  hash now against this: equal means the change is still the top of that
   *  record's history and the revert is exact; different means something else
   *  has touched it since, and that gets said rather than overwritten. */
  after: unknown | null;
  after_hash: string | null;
  payload: unknown | null;
  auto_applied: Generated<boolean>;
  /** The message that asked for this write, when it came from a chat turn.
   *  Half of a worked example; the payload above is the other half. */
  prompt: string | null;
  /** Which turn produced it, so one sentence's several writes group into ONE
   *  example instead of several. */
  turn_id: string | null;
  undone_at: Date | null;
  undo_of: string | null;
  created_at: Generated<Date>;
}

// Ask Cobb "basic mode" per-workspace rows: overrides of built-in rules
// (builtin_key set) + net-new custom rules (builtin_key null). Built-in
// defaults live in code (basics-catalog.ts); this table only stores changes.
export interface CoreAiBasicsTable {
  id: Generated<string>;
  builtin_key: string | null;
  intent: string;
  keywords: Generated<string[]>; // jsonb array of trigger phrases
  reply: string;
  enabled: Generated<boolean>;
  position: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** A question basic mode had no answer for. See 0007_basics_misses.sql. */
export interface CoreAiBasicsMissesTable {
  id: Generated<string>;
  normalized: string;
  sample: string;
  times: Generated<number>;
  first_seen: Generated<Date>;
  last_seen: Generated<Date>;
  dismissed: Generated<boolean>;
}

/** A command the workspace adopted. See 0009_commands.sql. */
export interface CoreAiCommandsTable {
  id: Generated<string>;
  template: string;
  pattern: string;
  slots: Generated<unknown>;
  plan: unknown;
  repeat_field: string | null;
  repeat_shape: string | null;
  enabled: Generated<boolean>;
  times_used: Generated<number>;
  created_at: Generated<Date>;
  last_used_at: Date | null;
}

/** Re-exported from the contract so this module cannot fall behind the
 *  vocabulary. It already had: this line used to omit "editor". */
export type OrgRole = OrgRoleName;

interface RequestWithTenant {
  tenant?: {
    org: { id: string; name: string; slug: string };
    role: OrgRole;
    db: unknown;
  };
  session?: { id: string; email: string; display_name: string };
}

export function tenantDb(req: Request): Kysely<CoreAiDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-ai route called without tenant context");
  return t.db as Kysely<CoreAiDB>;
}

export function tenantContext(req: Request) {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-ai route called without tenant context");
  return { org: t.org, role: t.role };
}

/** The user who made the request (for the AI activity log). Null if absent. */
export function sessionUserId(req: Request): string | null {
  return (req as unknown as RequestWithTenant).session?.id ?? null;
}

/** The signed-in user's display name — the person Cobb is ACTUALLY talking to.
 *  Must come from the request session, never the AI connection's owner (a shared
 *  connection is someone else's key; the caller is still the caller). */
export function sessionDisplayName(req: Request): string | null {
  const n = (req as unknown as RequestWithTenant).session?.display_name;
  return typeof n === "string" && n.trim() ? n.trim() : null;
}

export type OfferStatus = "open" | "confirming" | "confirmed" | "failed" | "cancelled" | "replaced";

export interface CoreAiOffersTable {
  id: Generated<string>;
  user_id: string;
  turn_id: string | null;
  summary: Generated<string>;
  proposal: unknown;
  status: Generated<OfferStatus>;
  outcome: unknown | null;
  made_at: Generated<Date>;
  answered_at: Date | null;
}

export interface CoreAiConversationsTable {
  user_id: string;
  messages: Generated<unknown>;
  updated_at: Generated<Date>;
}

export interface CoreAiCommandRunsTable {
  id: string;
  user_id: string;
  command_id: string;
  request: unknown;
  status: Generated<"running" | "done">;
  result: unknown | null;
  status_code: Generated<number>;
  created_at: Generated<Date>;
  finished_at: Date | null;
  delivered_at: Date | null;
}

export interface CoreAiPlanLinesTable {
  offer_id: string;
  line: number;
  user_id: string;
  seen: unknown;
  outcome: unknown | null;
  started_at: Generated<Date>;
}
