// Every table in the shared platform database that holds a workspace's rows
// (it carries an `org_id`), and what a backup does with it.
//
// A workspace lives in two places: its own database, which a backup dumps
// whole, and rows keyed by `org_id` in the shared one. The backup used to read
// only the first, so a workspace restored from it came back with every record
// and none of the links between them, none of its people, field sections,
// menu headings or printed-label tokens, and nothing said so (the 2026-09
// fundamentals audit). This list is where each shared table's answer lives,
// and `lint:backup-covers-shared-tables` refuses a table that has none, so a
// new one cannot be missed the same way.
//
//   backup     copied into the archive (platform/<table>.jsonl) and restored
//              into the target workspace, replacing its rows
//   blueprint  carried by the Blueprint inside every backup (captureBlueprint)
//   never      deliberately left out, with the reason a person would accept
//
// Order matters for `backup` tables: a table is restored after the tables its
// rows point at (field sections before the overrides that name them), and
// cleared in the reverse order.
//
// Keep this file free of imports: the lint loads it directly.

export interface BackupTable {
  travels: "backup";
  /** The uuid primary key. A restore gives each row a new one (the source
   *  workspace may still hold the old), and swaps old for new everywhere the
   *  workspace's data mentions it, the way file ids are swapped. */
  id?: string;
  eventChild?: boolean;
  decision?: boolean;
  /** Columns naming a user account. Kept only when that person is a member of
   *  the workspace the backup lands in; otherwise cleared, because a backup
   *  never tells one workspace about another's members. */
  users?: string[];
  /** Columns that never travel: a serial id the target numbers itself, or a
   *  reference to something a backup does not carry. */
  drop?: string[];
  /** What happened in the old workspace: its own id is kept where a row names it. */
  historical?: boolean;
  /** Bundle ownership is rebound through the archive's lasting bundle names. */
  bundle?: boolean;
  /** Why a row may be refused on restore without it being a failure. */
  mayRefuse?: string;
}
export interface BlueprintTable {
  travels: "blueprint";
}
export interface NeverTable {
  travels: "never";
  why: string;
}
export type SharedTablePolicy = BackupTable | BlueprintTable | NeverTable;

const ACCESS = "who may enter a workspace is decided where the backup lands; a backup never grants anyone access";
const CREDENTIAL = "a credential or key; it is issued again where it is used, never copied";
const PERSONAL = "one person's own inbox and choices, tied to accounts the target workspace may not have";

export const SHARED_WORKSPACE_TABLES: Record<string, SharedTablePolicy> = {
  record_action_layouts: { travels: "backup" },
  record_panel_layouts: { travels: "backup" },
  record_action_pins: { travels: "never", why: PERSONAL },
  push_subscriptions: { travels: "never", why: "a browser on one device, subscribed to this server's own push key; restored elsewhere it is a key that server cannot sign for, so a device turns notifications on again there" },
  deleted_records: { travels: "never", why: "deleted before-images expire in the workspace where the deletion happened" },
  // ── Restored with the backup (order: parents first) ────────────────────
  workspace_people: { travels: "backup", id: "id", users: ["user_id"] },
  entity_pairings: { travels: "backup", id: "id", users: ["created_by"] },
  scan_tag_aliases: { travels: "backup" },
  field_sections: { travels: "backup", id: "id" },
  module_field_defs: { travels: "backup", id: "id", bundle: true },
  native_field_overrides: { travels: "backup", id: "id", bundle: true },
  // How a workspace words its forms per role, and lays out what it prints. A row
  // for a custom role whose id does not travel is simply never read.
  role_field_layouts: { travels: "backup", users: ["updated_by"] },
  print_form_layouts: { travels: "backup", users: ["updated_by"] },
  entity_kind_overrides: { travels: "backup", id: "id" },
  workspace_field_scopes: { travels: "backup", id: "id", users: ["created_by"] },
  workspace_nav_headings: { travels: "backup", id: "id" },
  workspace_nav_heading_members: { travels: "backup", id: "id" },
  entity_action_org_overrides: {
    travels: "backup",
    users: ["updated_by"],
    mayRefuse: "an override of an action this build no longer has",
  },
  service_capability_policies: { travels: "backup", users: ["updated_by"] },
  // An offer to reshape a kind's fields and its answer ("keep sellers as
  // notes"): a restored workspace is not asked again what it already said.
  field_upgrade_offers: { travels: "backup" },
  // The Vault (#5242): folders, who may open each, the documents (still
  // encrypted, never decrypted by a backup) and the folder's history. A
  // person not in the workspace a backup lands in is dropped from a list.
  vault_folders: { travels: "backup", id: "id", users: ["owner_id"] },
  vault_folder_members: { travels: "backup", id: "id", users: ["user_id", "added_by"] },
  vault_files: { travels: "backup", id: "id", users: ["created_by"] },
  vault_delivery_receipts: { travels: "backup", users: ["user_id"], mayRefuse: "the original was filed by an account outside the restored workspace" },
  vault_events: { travels: "backup", drop: ["id"], users: ["user_id"] },
  operator_sandboxes: { travels: "never", why: "the operator's audit of a sandbox made from the box; it outlives the sandbox, and a backup of the sandbox is not that operator's record" },
  service_job_cards: { travels: "never", why: "cards a running job already sent to people; the jobs they belong to do not travel" },
  service_pending_confirms: { travels: "never", why: "a running job waiting for a yes; the job does not travel, so neither does its question" },
  service_confirm_triggers: { travels: "never", why: "a yes given to one waiting job ahead of its moment; the job does not travel, and a yes never becomes a standing permission somewhere else" },
  service_watched_jobs: { travels: "never", why: "the supervisor's list of jobs still moving; the jobs do not travel, and a restored workspace starts with nothing running" },
  core_recurrence_entity_state: { travels: "backup" },
  core_labels_qr_tokens: {
    travels: "backup",
    id: "id",
    mayRefuse: "a printed label still held by the workspace the backup came from; a label resolves to one workspace",
  },
  ravelry_imports: { travels: "backup" },
  // trace_id dedupes a line still in flight on this server; a restored line
  // is not in flight, and the same backup restored twice must not collide.
  activity_log: { travels: "backup", historical: true, users: ["user_id"], drop: ["id", "api_token_id", "trace_id"] },
  activity_trace_marks: { travels: "never", why: "this server's note of where to look for a History line it has not sent yet; a restored workspace is marked again by its next change" },
  wire_event_receipts: { travels: "backup", id: "id", decision: true },
  wire_action_receipts: { travels: "backup", eventChild: true, id: "operation_id" },
  wire_delivery_acks: { travels: "backup", eventChild: true },
  wire_delivery_markers: { travels: "never", why: "acknowledgements deduplicate delivery ids in the source workspace; a restored outbox cannot resume its source receipt, so these markers have no delivery to acknowledge in the copy" },
  record_move_intents: { travels: "never", why: "a move of records stopped between its two commits on this server, finished or dropped by the move recovery pass within minutes; a restored workspace has no move in flight" },

  // ── Carried by the Blueprint ──────────────────────────────────────────
  org_modules: { travels: "blueprint" },
  org_module_parts: { travels: "blueprint" },
  org_modules_turned_off: { travels: "never", why: "which default modules a person switched off; a restored workspace starts from the defaults of the server it lands on" },
  workspace_module_instances: { travels: "blueprint" },
  bundles: { travels: "blueprint" },
  bundle_resource_claims: { travels: "blueprint" },
  entity_action_bindings: { travels: "blueprint" },

  // ── Never ─────────────────────────────────────────────────────────────
  tidy_suggestions: { travels: "never", why: "pending suggestions are found afresh on the restored workspace" },
  tidy_suppressions: { travels: "never", why: "suggestion preferences belong to this workspace; restored workspaces start opted out" },
  tidy_route_cache: { travels: "never", why: "routing results are derived from the current workspace's collections" },
  warranty_reminder_deliveries: { travels: "never", why: "reminders already sent to accounts on this instance; a restored workspace sends its own reminders" },
  low_stock_alert_deliveries: { travels: "never", why: "daily notices already sent to accounts on this instance; a restored workspace sends its own notices" },
  org_memberships: { travels: "never", why: ACCESS },
  org_owner_times: { travels: "never", why: "when each owner of a workspace on this server became one; a restored workspace notes its owners as they are added" },
  workspace_invites: { travels: "never", why: ACCESS },
  workspace_roles: { travels: "never", why: ACCESS },
  workspace_role_assignments: { travels: "never", why: ACCESS },
  workspace_capability_grants: { travels: "never", why: ACCESS },
  approval_requests: { travels: "never", why: "a request to a person in this workspace; it lapses rather than travels" },
  ai_held_changes: { travels: "never", why: "a change an assistant asked for, waiting on a person in this workspace; it lapses in a day and never replays somewhere else" },
  assistant_start_switches: { travels: "never", why: "an owner's switch for one assistant connection on this server, naming a token or sign-in that exists only here; a restored workspace starts with every switch off" },
  assistant_start_claims: { travels: "never", why: "the one-use go-aheads an assistant spent to start a print from this server; a restored workspace has none in flight, and a spent one must never replay" },
  upload_tickets: { travels: "never", why: "a one-use address that lets an assistant send one file to this server for a few minutes; it names a secret that exists only here and a restored workspace must never accept an old one" },
  assistant_start_requests: { travels: "never", why: "a start an assistant was refused, waiting thirty minutes for its owner to tap Start on this server; a restored workspace must never start a print from an old request" },
  assistant_setting_requests: { travels: "never", why: "a setting an assistant asked its owner to change on this server, naming a token or sign-in that exists only here; a restored workspace must never switch anything on from an old request" },
  secret_handoff_switch: { travels: "never", why: "the owner's switch for handing secrets out of this server; a restored workspace starts with it off" },
  secret_recipients: { travels: "never", why: "a public key the owner trusts on this server to receive its secrets; a restored workspace must never hand one to a key nobody there added" },
  secret_handoffs: { travels: "never", why: "an ask to hand a secret out of this server, holding it encrypted for ten minutes at most; a restored workspace must never approve or replay an old one" },
  issued_undos: { travels: "never", why: "an undo step handed to one person for their own run; it is theirs for a week and means nothing in another workspace" },
  request_replays: { travels: "never", why: "the answer to one person's write, kept a day so a repeat of it changes nothing more; a restored workspace starts with no writes in flight" },
  notifications: { travels: "never", why: PERSONAL },
  notification_subscriptions: { travels: "never", why: PERSONAL },
  notification_deferred: { travels: "never", why: PERSONAL },
  notification_subject_claims: { travels: "never", why: "what a person was told today, by subject; it only stops the same thing being said twice in one day, and a restore starts a new day" },
  notification_audiences: { travels: "never", why: PERSONAL },
  workspace_notification_defaults: { travels: "never", why: "how members hear urgent and high events, a row naming the admin who set it; a restored workspace's admin sets it again in one choice on Who gets told" },
  share_links: { travels: "never", why: "a pairing with another workspace, holding the keys both sides sign with; a restored workspace shares again by inviting again" },
  share_view_sessions: { travels: "never", why: "read-only View as grants through a share's pairing, minutes long; a restored workspace has no pairing until it shares again" },
  share_additions: { travels: "never", why: "things a friend added through a share, which belong to that share's pairing; a restored workspace has no pairing until it shares again" },
  share_suggestions: { travels: "never", why: "a friend's edits through a share, which belong to that share's pairing; a restored workspace has no pairing until it shares again" },
  api_tokens: { travels: "never", why: CREDENTIAL },
  oauth_grants: { travels: "never", why: CREDENTIAL },
  oauth_codes: { travels: "never", why: CREDENTIAL },
  org_encryption_keys: { travels: "never", why: CREDENTIAL },
  station_qr_keys: { travels: "never", why: CREDENTIAL },
  app_screens: { travels: "never", why: CREDENTIAL },
  station_member_pins: { travels: "never", why: CREDENTIAL },
  station_crews: { travels: "never", why: "who works at a station names the screen's members by their accounts here; a restored workspace's screens are approved again, and their crews named with them" },
  room_questions: { travels: "never", why: "questions for whoever stands at a machine now, and their answers for a month; a restored workspace's machines ask again" },
  integration_inbound_token_lookup: { travels: "never", why: CREDENTIAL },
  discord_linked_servers: { travels: "never", why: "a Discord server is linked to one workspace on one server; a restored copy elsewhere must be linked again by its owner, or two workspaces would both manage one server" },
  user_credential_orgs: { travels: "never", why: CREDENTIAL },
  org_personal_documents_reader: { travels: "never", why: "a consent to send personal documents to a cloud company is given by the owner where the workspace runs, never carried in a backup" },
  // The workspace's own outbound email: its provider settings and keys.
  org_outbound_email: { travels: "never", why: CREDENTIAL },
  org_outbound_sms: { travels: "never", why: CREDENTIAL },
  // Automations messaging people outside the workspace (#6070): the
  // workspace's yes and limits, what they sent, and who asked to stop, which
  // must survive a restore so a stopped person is never messaged again.
  org_external_messages: { travels: "backup", users: ["updated_by"] },
  external_message_log: { travels: "backup", id: "id" },
  external_message_stops: { travels: "backup" },
  outbound_email_log: {
    travels: "never",
    why: "this instance's record of what it mailed; each order's own history, which the backup carries, keeps who was emailed and when",
  },
  browser_drive_grants: { travels: "never", why: CREDENTIAL },
  scan_stations: { travels: "never", why: "a physical station paired to one person's token; pair it again after restoring so queued scans cannot run in another workspace" },
  edge_pairing_codes: { travels: "never", why: CREDENTIAL },
  public_surface_tokens: {
    travels: "never",
    why: "a share link is a credential; the Blueprint recreates the surface and it gets a new link",
  },
  calendar_feeds: { travels: "never", why: "a calendar feed address is a credential; turn the feed on again after a restore" },
  backup_destinations: { travels: "never", why: "where backups are sent, with its credentials; set up on the workspace itself" },
  backup_runs: { travels: "never", why: "what this workspace's backup destinations uploaded, so retention deletes only that; a restored workspace has uploaded nothing yet" },
  edge_driver_packages: {
    travels: "never",
    why: "belongs to the edge bridges paired with this workspace; they pair again with a restored one",
  },
  notification_discord_copies: { travels: "never", why: "messages already sent on this instance; a restored workspace must never edit the source workspace's Discord cards" },
  core_queue_jobs: { travels: "never", why: "background work in flight; the restored workspace schedules its own" },
  inbound_emails: { travels: "never", why: "the raw mail kept for reprocessing; what it became travels as records" },
  bundle_snapshots: { travels: "never", why: "an undo point for one bundle removal in this workspace" },
  tags: { travels: "never", why: "retired: tags live in core-tags' tables in the workspace's own database" },
  feedback: { travels: "never", why: "what the workspace's people told the operator, not the workspace's data" },
  product_events: { travels: "never", why: "the operator's usage counts, not the workspace's data" },
  product_daily_counts: { travels: "never", why: "the operator's usage counts, not the workspace's data" },
  impersonation_sessions: { travels: "never", why: "the operator's audit of support sessions" },
  test_org_pool: { travels: "never", why: "test infrastructure" },
  try_sandbox_tokens: { travels: "never", why: "try-it sandbox bookkeeping" },
  try_sandbox_exports: { travels: "never", why: "try-it sandbox bookkeeping" },
  try_carry_tokens: { travels: "never", why: "try-it sandbox bookkeeping" },
  workspace_final_exports: { travels: "never", why: "the last backup of a deleted workspace, kept for its owners after the workspace is gone" },
  heal_pass_settled: { travels: "never", why: "which workspaces a repair pass found clean on this server; a restored workspace is looked at again" },
  try_keep_joins: { travels: "never", why: "try-it sandbox bookkeeping: a pending link to join an account" },
};

export const BACKUP_TABLES: Array<[string, BackupTable]> = Object.entries(SHARED_WORKSPACE_TABLES).filter(
  (e): e is [string, BackupTable] => e[1].travels === "backup",
);
