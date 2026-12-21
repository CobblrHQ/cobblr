// Tenant-side DB types for core-integrations.

import type { Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface CoreIntegrationsConnectorsTable {
  id: Generated<string>;
  connector_id: string;
  label: string;
  credentials_enc: string;
  config: Generated<Record<string, unknown>>;
  enabled: Generated<boolean>;
  // Archive lifecycle: NULL = in the normal list; set = in the history section
  // (sync off; run/preview 404 until un-archived). See migration 0005.
  archived_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CoreIntegrationsInboundTokensTable {
  id: Generated<string>;
  connector_id: string;
  token: string;
  label: string;
  config: Generated<Record<string, unknown>>;
  enabled: Generated<boolean>;
  last_hit_at: Date | null;
  hit_count: Generated<number>;
  created_at: Generated<Date>;
}

export interface CoreIntegrationsCallsTable {
  id: Generated<string>;
  direction: "outbound" | "inbound";
  connector_id: string;
  action_or_event: string;
  status: number | null;
  ok: boolean;
  error: string | null;
  request_meta: unknown | null;
  ms: number | null;
  occurred_at: Generated<Date>;
}

// The id-map for sync connectors: one mirrored Cobblr entity per
// (connection, entity_type, external_id). Both the webhook and the
// reconcile poll upsert through this.
export interface CoreIntegrationsSyncedRecordsTable {
  id: Generated<string>;
  connector_row_id: string;
  entity_type: string;
  target_kind: string;
  external_id: string;
  cobblr_entity_id: string;
  source_hash: string | null;
  /** What the source last said for each field the sync manages (flat; a
   *  metadata key is `metadata.<key>`): the base of the three-way merge that
   *  keeps a Cobblr-side edit. Null until the record's first run under it. */
  synced_fields: Record<string, unknown> | null;
  deleted_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

// Per (connection, entity_type) sync enablement + cadence + last-run status.
export interface CoreIntegrationsSyncStateTable {
  connector_row_id: string;
  entity_type: string;
  enabled: Generated<boolean>;
  cadence_min: Generated<number>;
  last_run_at: Date | null;
  last_status: string | null;
  last_error: string | null;
  last_synced_count: number | null;
  next_run_at: Date | null;
  /** Null until the first import is approved — live poll + webhook are withheld
   *  while in preview; set once the one-time import runs. */
  import_approved_at: Date | null;
  /** What to do when the source and Cobblr disagree about a field: "cobblr"
   *  (the default), "source" or "ask" (platform-contract sync-merge). */
  conflict_policy: Generated<string>;
  /** What the last run asked about: conflicts kept for the person and source
   *  records it could not place without asking. */
  last_conflicts: Generated<{ conflicts: unknown[]; ambiguous: unknown[] }>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

// An installed declarative sync-source manifest. `source_id` (= the manifest id)
// is what a connection's connector_id references; the engine resolves a
// connection's connector from the global builtins OR this per-workspace table.
export interface CoreIntegrationsSyncSourceDefsTable {
  id: Generated<string>;
  source_id: string;
  name: string;
  manifest: Record<string, unknown>;
  enabled: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CoreIntegrationsPaceTable {
  connection_id: string;
  next_at: Generated<Date>;
}

export interface CoreIntegrationsDiscordServersTable {
  id: Generated<string>;
  guild_id: string;
  name: string;
  linked_by: string | null;
  permissions: string | null;
  archive_category_id: string | null;
  last_synced_at: Date | null;
  last_sync_error: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CoreIntegrationsDiscordChannelsTable {
  id: Generated<string>;
  server_id: string;
  discord_id: string;
  kind: "category" | "text" | "other";
  name: string;
  parent_id: string | null;
  position: Generated<number>;
  managed: Generated<boolean>;
  managed_by: "cobblr" | "handed" | null;
  owner_key: string | null;
  subject_key: string | null;
  archived_at: Date | null;
  gone_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CoreIntegrationsDB {
  core_integrations_discord_servers: CoreIntegrationsDiscordServersTable;
  core_integrations_discord_channels: CoreIntegrationsDiscordChannelsTable;
  core_integrations_pace: CoreIntegrationsPaceTable;
  core_integrations_connectors: CoreIntegrationsConnectorsTable;
  core_integrations_inbound_tokens: CoreIntegrationsInboundTokensTable;
  core_integrations_calls: CoreIntegrationsCallsTable;
  core_integrations_synced_records: CoreIntegrationsSyncedRecordsTable;
  core_integrations_sync_state: CoreIntegrationsSyncStateTable;
  core_integrations_sync_source_defs: CoreIntegrationsSyncSourceDefsTable;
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

export function tenantDb(req: Request): Kysely<CoreIntegrationsDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-integrations route called without tenant context");
  return t.db as Kysely<CoreIntegrationsDB>;
}

export function tenantContext(req: Request) {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-integrations route called without tenant context");
  return { org: t.org, role: t.role };
}

/** Who is making this request, for the History line a change writes. */
export function actorId(req: Request): string | null {
  return (req as unknown as RequestWithTenant).session?.id ?? null;
}
