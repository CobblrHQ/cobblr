import { openRecordPath } from "@cobblr/platform-contract/instance-detail";

export const ACTIVITY_VERBS: Readonly<Record<string, string>> = {
  "filament_sources_set": "chose filament sources for",
  "return_invoice_line_chosen": "chose the invoice line for",
  "certificate_created": "signed",
  "certificate_updated": "updated",
  "certificate_voided": "voided",
  "certificate-template_created": "created",
  "certificate-template_deleted": "deleted",
  "certificate-template_updated": "updated",
  "hold_created": "put on hold:",
  "hold_released": "released the hold",
  "hold_updated": "updated",
  "inspection_updated": "updated",
  "ncr_closed": "closed",
  "ncr_cost_unknown": "scrapped, with no stock cost known, from",
  "ncr_created": "reported a problem:",
  "ncr_decision_refused": "could not carry out the decision on",
  "ncr_dispositioned": "decided what happens to",
  "ncr_reopened": "reopened",
  "ncr_updated": "updated",
  "plan_created": "created",
  "plan_deleted": "deleted",
  "plan_updated": "updated",
  "discord-category_created": "made a Discord category named",
  "discord-channel_archived": "archived the Discord channel",
  "discord-channel_created": "made a Discord channel named",
  "discord-channel_handed_back": "took back from Cobblr the Discord channel",
  "discord-channel_handed_over": "handed to Cobblr the Discord channel",
  "discord-channel_moved": "moved the Discord channel",
  "discord-channel_renamed": "renamed the Discord channel",
  "discord-server_unlinked": "stopped managing the Discord server",
  "print-update-channel_archived": "archived a printer's Discord channel for",
  "print-update-channel_blocked": "could not make a Discord channel for",
  "print-update-channel_made": "made a Discord channel for",
  "action_predicate_overridden": "changed when you can use",
  "action_predicate_reverted": "reset when you can use",
  "add": "added",
  "added_from_scan": "scanned in",
  "account_created": "added to the chart of accounts",
  "account_deleted": "deleted the account",
  "account_updated": "updated the account",
  "bank_created": "set up in the books the bank",
  "bank_updated": "updated the bank",
  "books_setting_changed": "changed the settings of",
  "check_reissued": "voided a check and wrote",
  "entry_posted": "posted to the books",
  "entry_reversed": "reversed in the books with",
  "item_applied": "matched in the books",
  "item_unapplied": "took back a match on",
  "item_voided": "voided",
  "payee_updated": "updated",
  "payment_run_created": "paid vendors with",
  "period_closed": "closed the books for",
  "period_created": "added the accounting period",
  "period_deleted": "deleted the accounting period",
  "period_locked": "locked the books for",
  "period_reopened": "reopened the books for",
  "ai_defaults_cleared": "cleared a personal AI for",
  "assistant_camera_watch_answer": "answered an assistant's question about watching a camera on",
  "assistant_print_start": "had an assistant start a print on",
  "assistant_record_delete": "had an assistant delete a record on",
  "assistant_script_run": "had an assistant read with a script in",
  "assistant_setting_request": "answered an assistant's request to change a setting on",
  "assistant_start_switched_off": "stopped an assistant starting prints on",
  "assistant_start_switched_on": "let an assistant start prints on",
  "ai_defaults_set": "set a personal AI for",
  "ai_job_order_cleared": "put the workspace's AI back to automatic for",
  "ai_job_order_set": "set the workspace's AI order for",
  "ai_model_changed": "changed the AI model:",
  "allocation_consumed": "used reserved stock for",
  "document_controlled": "put under revision control",
  "document_obsolete": "took out of use",
  "document_read": "recorded a reading of",
  "document_readers_set": "chose who reads",
  "document_attached": "attached",
  "document_detached": "detached",
  "document_pinned": "released against",
  "drawing_change_decided": "decided about a newer revision of",
  "item_revisions_started": "put under revision control",
  "item_revision_updated": "edited a draft revision of",
  "item_revision_released": "released a revision of",
  "change_created": "requested",
  "change_updated": "edited",
  "change_part_added": "added a part to",
  "change_part_removed": "took a part out of",
  "change_accepted": "accepted",
  "change_submitted": "sent for approval",
  "change_returned": "took back",
  "change_declined": "declined",
  "change_approved": "approved",
  "change_released": "released",
  "revision_started": "started a revision of",
  "revision_updated": "edited a draft of",
  "revision_discarded": "threw away a draft of",
  "revision_submitted": "sent for approval a revision of",
  "revision_returned": "sent back a revision of",
  "revision_approved": "approved a revision of",
  "revision_released": "released a revision of",
  "allocation_released": "released reserved stock for",
  "allocation_reserved": "reserved",
  "api_token_created": "created",
  "api_token_revoked": "revoked",
  "app_screen_approved": "allowed the wall screen",
  "app_screen_permissions_set": "changed what the wall screen may do:",
  "app_screen_removed": "removed the wall screen",
  "app_screen_pressed": "pressed",
  "app_screen_answered": "answered",
  "app_mode_cleared": "cleared the setup of",
  "app_mode_set": "set up",
  "approval_approved": "approved",
  "approval_denied": "declined",
  "approval_requested": "requested",
  "asset_created": "created",
  "asset_deleted": "deleted",
  "asset_fields_updated": "updated",
  "asset_updated": "updated",
  "backup_restored": "restored",
  "blueprint_installed": "added",
  "build_completed": "finished",
  "build_created": "created",
  "build_updated": "updated",
  "bundle_features_changed": "changed the features of",
  "bundle_installed": "added",
  "bundle_reverted": "restored",
  "bundle_uninstalled": "removed",
  "bundle_word_changed": "renamed",
  "capability_granted": "granted",
  "capability_revoked": "revoked",
  "carry_replayed": "brought in their trial:",
  "catalog_created": "created",
  "catalog_updated": "updated",
  "category_created": "created",
  "created": "created",
  "custom_role_created": "created",
  "custom_role_deleted": "deleted",
  "customer_created": "created",
  "customer_deleted": "deleted",
  "customer_updated": "updated",
  "customers_merge_undone": "took apart the merged copies of",
  "customers_merged": "merged the copies of",
  "dashboard_layout_updated": "updated",
  "deleted": "deleted",
  "delivery_close_setting_changed": "changed delivery settings for",
  "document_linked": "linked a document:",
  "document_unlinked": "unlinked a document:",
  "email_change_reverted": "restored the email address for",
  "email_changed": "changed the email address for",
  "entry_created": "created",
  "entry_deleted": "deleted",
  "explained": "noted something on",
  "follow_up_failed": "could not finish a follow-up for",
  "entry_updated": "updated",
  "secret_field_revealed": "revealed",
  "secret_field_copied": "copied",
  "secrets_exported": "exported secrets from",
  "field_def_created": "created",
  "field_def_deleted": "deleted",
  "field_def_restored": "put back",
  "field_def_updated": "updated",
  "file_created": "added",
  "file_deleted": "deleted",
  "file_purged": "permanently removed",
  "file_restored": "restored",
  "file_updated": "updated",
  "floorplan_imported": "imported a floor plan into",
  "focused_disabled": "turned focus off for",
  "focused_enabled": "turned focus on for",
  "folder_created": "created",
  "folder_deleted": "deleted",
  "holding_added": "added",
  "members_may_lend": "allowed members to lend and return things in",
  "members_may_not_lend": "stopped members lending and returning things in",
  "holding_split": "split",
  "holdings_combined": "combined",
  "inspection_created": "recorded",
  "instance_created": "created",
  "invite_created": "created",
  "invite_redeemed_noop": "opened an existing invitation to",
  "invite_revoked": "revoked",
  "item_created": "created",
  "item_deleted": "deleted",
  "job_created": "created",
  "work-centre_created": "created",
  "work-centre_updated": "updated",
  "work-centre_deleted": "deleted",
  "estimate_created": "created",
  "estimate_updated": "updated",
  "estimate_deleted": "deleted",
  "estimate_quoted": "quoted",
  "estimate_accepted": "recorded the customer's yes to",
  "estimate_declined": "recorded the customer's no to",
  "job_closed": "closed",
  "job_reopened": "reopened",
  "job_cancelled": "cancelled",
  "job_updated": "updated",
  "job_deleted": "deleted",
  "worker_created": "added",
  "worker_updated": "updated",
  "worker_deleted": "deleted",
  "worker_pin_set": "set the PIN of",
  "clock_entry_corrected": "corrected a clock time of",
  "instrument-reading_created": "recorded",
  "instrument-control_configured": "configured control for",
  "instrument-control_requested": "requested a supply change for",
  "instrument-control_finished": "recorded a supply change result for",
  "instrument-output_stopped": "turned off",
  "join_link_paused": "paused joining for",
  "join_link_resumed": "reopened joining for",
  "join_link_rotated": "replaced the join link for",
  "library_item_copied": "copied into Cobblr",
  "library_item_linked": "linked",
  "library_item_unlinked": "unlinked",
  "layout_applied": "applied a layout to",
  "layout_undone": "undid a layout in",
  "list_created": "created",
  "list_deleted": "deleted",
  "list_item_updated": "updated",
  "list_updated": "updated",
  "location_created": "created",
  "location_grid_lights_updated": "updated",
  "location_light_updated": "updated",
  "location_updated": "updated",
  "locations_imported": "imported places into",
  "login": "signed in",
  "machine_created": "created",
  "machine_deleted": "deleted",
  "machine_updated": "updated",
  "versions_reported": "recorded a new reported version of",
  "version_target_set": "set the version a cohort should run:",
  "machine_problem_reported": "reported a problem on",
  "machine_problem_cleared": "put back in use, after a problem:",
  "machine_problem_restored": "undid putting back in use:",
  "machine_started_despite_problem": "started work knowing it has a problem:",
  "job_stopped": "stopped the job",
  "job_stop_lifted": "lifted the stop on",
  "make_created": "created",
  "firing_created": "created",
  "arm_set_up": "set up as a robot arm",
  "arm_versions_reported": "read new software versions from",
  "arm_program_added": "added a program to",
  "arm_program_updated": "updated a program on",
  "arm_compatibility_recorded": "recorded what works on",
  "arm_maintenance_changed": "changed the service state of",
  "arm_command": "sent a command to",
  "arm_tooling_changed": "changed the tooling on",
  "arm_observation_applied": "recorded what the bridge reported about",
  "cell_observation_applied": "recorded what the bridge reported about",
  "arm_control_revoked": "took station control away from",
  "arm_run_approved": "approved a run on",
  "arm_run_started": "started a run on",
  "arm_run_ended": "ended a run on",
  "arm_program_released": "released a program for production on",
  "arm_program_copied": "copied a program onto",
  "arm_copy_reteach_checked": "ticked a re-teach check on",
  "arm_copy_reteach_done": "finished re-teaching a copied program on",
  "arm_copy_cancelled": "cancelled a program copy onto",
  "arm_backed_up": "backed up",
  "arm_backup_schedule_set": "changed the backups of",
  "arm_backup_restore_tested": "tested a restore of a backup of",
  "arm_restored": "restored the programs of",
  "machine_alarm_raised": "recorded an alarm on",
  "arm_update_started": "started a guided software update on",
  "arm_update_step_checked": "ticked an update step on",
  "arm_update_verified": "verified a software update on",
  "arm_update_failed": "found a software update had not taken on",
  "arm_update_cancelled": "cancelled a software update on",
  "machine_alarm_acknowledged": "acknowledged an alarm on",
  "alarm_escalation_set": "changed who is told about alarms in",
  "cell_set_up": "set up the machines of",
  "cell_job_defined": "changed the job steps of",
  "cell_operators_set": "changed who runs",
  "cell_output_set": "changed where the parts go from",
  "cell_command": "sent a command to",
  "cell_job_ended": "closed a job on",
  "test-run_created": "prepared",
  "personal_documents_reader_changed": "changed who reads personal documents:",
  "production-test_finished": "finished testing",
  "make_deleted": "deleted",
  "measurement_created": "created",
  "measurement_deleted": "deleted",
  "member_joined": "joined",
  "member_left": "left",
  "member_removed": "removed a member from",
  "record_restricted": "limited who can open",
  "record_opened_up": "let everyone here open",
  "record_labelled": "put a sensitivity label on",
  "record_unlabelled": "took a sensitivity label off",
  "sensitivity_label_changed": "changed the sensitivity label",
  "sensitivity_label_created": "made the sensitivity label",
  "sensitivity_label_deleted": "deleted the sensitivity label",
  "member_role_changed": "changed a member\u2019s role in",
  "owner_notice_not_sent": "could not send a security notice to",
  "secret_handoff_switched_on": "switched on the secret hand-off",
  "secret_handoff_switched_off": "switched off the secret hand-off",
  "secret_recipient_added": "added someone who may receive secrets",
  "secret_recipient_removed": "removed someone who may receive secrets",
  "secret_handoff_asked": "asked for a stored secret",
  "secret_handoff_approved": "approved handing over a stored secret",
  "secret_handoff_declined": "declined to hand over a stored secret",
  "secret_handoff_collected": "collected a stored secret",
  "phone_sign_in_code_minted": "made a phone sign-in code for",
  "phone_sign_in_code_revoked": "cancelled a phone sign-in code for",
  "metric_created": "created",
  "metric_deleted": "deleted",
  "metric_updated": "updated",
  "module_disabled": "turned off",
  "module_enabled": "turned on",
  "moved": "moved",
  "moved_by_upgrade": "moved into its own table by the upgrade:",
  "intake_order_held_again": "held again",
  "intake_order_set_aside": "set aside the waiting order",
  "order_created": "created",
  "order_deleted": "deleted",
  "order_delivered": "received",
  "sales_document_send_started": "started emailing a quote or invoice for",
  "order_document_prepared": "prepared a document for",
  "order_emailed": "emailed the customer about",
  "outbound_email_tested": "sent a test email from",
  "order_item_added": "added",
  "order_item_claimed": "claimed an item on",
  "order_item_received": "received an item on",
  "order_item_released": "released an item on",
  "order_item_removed": "removed",
  "order_item_updated": "updated",
  "order_line_added": "added a line to",
  "order_line_changed": "changed a line on",
  "order_line_removed": "removed a line from",
  "order_make_started": "started making for",
  "order_return_recorded": "recorded a return for",
  "order_return_started": "started a return on",
  "order_shipment_added": "added a parcel to",
  "order_shipped": "shipped",
  "order_held": "held stock for",
  "order_hold_released": "let go of the hold on",
  "sale_payment_recorded": "recorded a payment on",
  "sale_payment_undone": "took back a payment on",
  "sale_return_recorded": "recorded a return or refund on",
  "sale_return_undone": "took back a return or refund on",
  "order_status_changed": "moved the status of",
  "order_stock_taken": "took stock for",
  "order_updated": "updated",
  "org_created": "created",
  "org_renamed": "renamed",
  "pairing_created": "linked",
  "pairing_deleted": "unlinked",
  "parcel_following_off": "stopped following",
  "parcel_following_on": "started following",
  "part_created": "created",
  "part_deleted": "deleted",
  "part_installed": "installed a part in",
  "part_removed": "took a part out of",
  "part_redated": "re-dated",
  "part_restocked": "restocked",
  "part_storage_changed": "changed storage for",
  "stock_consumed": "used components from",
  "stock_used": "used some of",
  "part_updated": "updated",
  "part_used": "took one of",
  "parts_imported": "imported stock into",
  "password_changed": "changed the password for",
  "password_reset": "reset the password for",
  "api_tokens_ended": "ended the API tokens of",
  "password_reset_by_admin": "reset the password for",
  "person_added": "added",
  "personal_export_requested": "requested a copy of",
  "portal_config_updated": "updated",
  "project_created": "created",
  "project_copied": "copied the tasks into",
  "project_updated": "updated",
  "receipt_created": "received a customer\u2019s parts on",
  "receipt_updated": "changed",
  "receipt_line_updated": "changed the parts on",
  "receipt_deleted": "deleted the receipt",
  "receipt_invoiced": "invoiced the work on",
  "receipt_returned": "sent parts back from",
  "receipt_work_recorded": "recorded work on",
  "receipt_work_undone": "took back work recorded on",
  "cutover_practised": "practised moving the old system\u2019s records into",
  "cutover_loaded": "moved the old system\u2019s records into",
  "receipt_added_to_stock": "added stock from",
  "receipt_already_counted": "checked stock from",
  "record_brought_back": "got back",
  "record_converted": "converted",
  "record_created": "created",
  "record_deleted": "deleted",
  "record_given_away": "gave away",
  "record_gone": "marked gone",
  "record_lent": "lent out",
  "record_returned": "got back from a loan",
  "record_sent": "sent from another workspace",
  "record_handed_over": "gave you",
  "record_lost": "lost",
  "record_parted_out": "parted out",
  "record_restored": "restored",
  "record_scrapped": "disposed of",
  "record_sold": "sold",
  "record_traded": "traded",
  "record_updated": "updated",
  "repositioned": "repositioned",
  "sandbox_carried": "brought into a real account",
  "sandbox_handed_over": "started a trial in",
  "scan_committed": "scanned in",
  "scan_received": "scanned",
  "send_file_confirmed": "confirmed receipt of",
  "send_file_downloaded": "downloaded a send file for",
  "send_file_imported": "imported a send file containing",
  "sessions_revoked": "signed out all sessions for",
  "sheet_import_partly_undone": "partly undid the import of",
  "sheet_import_undone": "undid the import of",
  "sheet_imported": "imported",
  "stocktake_taken": "took stock of",
  "stocktake_undone": "undid the stocktake of",
  "recount_applied": "finished the recount of",
  "recount_undone": "undid the recount of",
  "sheet_material_updated": "updated",
  "station_created": "created",
  "station_revoked": "revoked",
  "stock_adjusted": "adjusted stock for",
  "stock_moved": "moved stock for",
  "stock_moved_all": "moved all stock for",
  "tag_attached": "tagged",
  "tag_created": "created",
  "tag_deleted": "deleted",
  "tag_detached": "took a tag off",
  "tag_merged": "merged a tag into",
  "tag_restored": "restored",
  "tag_updated": "updated",
  "task_completed": "finished",
  "task_created": "created",
  "task_updated": "updated",
  "schedule_deleted": "deleted",
  "schedule_updated": "updated",
  "tenant_provisioned": "set up",
  "things_handed_off": "handed over",
  "unit_added": "added",
  "term_created": "renewed",
  "term_updated": "corrected a term of",
  "updated": "updated",
  "user_created": "joined",
  "user_minted": "created an account for",
  "vendor_created": "created",
  "vendor_deleted": "deleted",
  "vendor_updated": "updated",
  "wire_created": "created",
  "wire_deleted": "deleted",
  "wire_depth_exceeded": "stopped a repeating automation in",
  "wire_disabled": "disabled",
  "wire_enabled": "enabled",
  "wire_failed": "automation failed",
  "wire_fired": "ran an automation",
  "wire_updated": "updated",
  "work-order_created": "created",
  "workspace_deletion_cancelled": "cancelled removal of",
  "workspace_deletion_scheduled": "scheduled removal of"
};

export interface ActivitySubject {
  href: string;
  title: string;
  kind: string | null;
  id: string;
  thumbnail: string | null;
}
export interface SummaryEntry {
  action: string;
  entity_type: string;
  entity_id: string;
  module_name: string | null;
  user_id?: string | null;
  actor?: { id?: string; display_name: string | null; email?: string | null } | null;
  via_kind?: string | null;
  via_label?: string | null;
  diff: unknown;
  entity_title?: string | null;
  entity_kind?: string | null;
  said?: readonly { label: string }[];
}
export interface ActivityPresentation {
  summary: string;
  template: string;
  verb: string;
  subject: ActivitySubject;
  hidden: boolean;
}
const bag = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const text = (v: unknown): string | null => typeof v === "string" && v.trim() ? v.trim() : null;
const named = (d: Record<string, unknown>): string | null => text(d.name) ?? text(d.title) ?? text(d.label) ?? text(d.display_name) ?? text(d.document) ?? text(d.item);
/** The outside system a row's change came from, by its own name ("Workshop
 *  OS"), when an integration's sync made it. A row from before the sync had
 *  its own kind says "<source> sync" as an automation; it reads the same
 *  (#6564: "Homebox sync updated 47 locations: …" beside a letter tile). */
export function activitySyncSource(e: Pick<SummaryEntry, "via_kind" | "via_label">): string | null {
  if (e.via_kind === "sync") return text(e.via_label) ?? "A sync";
  if (e.via_kind === "automation") {
    const m = /^(.+?)\s+sync$/i.exec(text(e.via_label) ?? "");
    if (m) return m[1]!;
  }
  return null;
}

export function activityActor(e: SummaryEntry, viewerId?: string): string {
  if (viewerId && (e.user_id === viewerId || e.actor?.id === viewerId)) return "You";
  if (e.actor) return text(e.actor.display_name) ?? text(e.actor.email) ?? "A former member";
  if (e.user_id) return "A former member";
  if (e.via_kind === "share") return text(e.via_label) ?? "Someone you share with";
  const sync = activitySyncSource(e);
  if (sync) return sync;
  // A wall screen acts for nobody and is named itself (#10295).
  if (e.via_kind === "surface" && text(e.via_label)) return text(e.via_label)!;
  if (e.via_kind === "automation") return text(e.via_label) ?? "An automation";
  return "Cobblr";
}

/** What a row is about when nothing names it (its record gone, or one the
 *  reader may not see): words a person uses, never the stored kind (#5906:
 *  "reserved allocation", "turned on org_module", "linked pairing"). One
 *  table; a kind it does not list is "a record". The stored type never
 *  reaches a sentence, which a-row-never-says-its-stored-kind.test.ts holds. */
export const KIND_WORDS: Readonly<Record<string, string>> = {
  membership: "the workspace",
  org: "the workspace",
  user: "an account",
  org_module: "an app",
  allocation: "a reservation",
  pairing: "a link",
  workspace_link: "a link to another workspace",
  api_token: "an API token",
  app_screen: "a wall screen",
  assistant_run: "the workspace",
  invite: "an invitation",
  binding: "a connection",
  bundle: "a collection",
  approval_request: "a request for approval",
  send: "a sent file",
  field_def: "a field",
  workspace_role: "a role",
  person: "someone",
  carry: "a trial's records",
  action: "an action",
  service_job: "a service job",
  sandbox: "a sandbox",
  personal_documents_reader: "personal documents",
  instance: "a collection",
  blueprint: "a blueprint",
  backup: "a backup",
  "ai-model": "an AI model",
  ai_job_order: "the AI job order",
  ai_job_defaults: "the AI defaults",
  wire: "an automation",
  tag: "a tag",
  file: "a file",
};
export const kindWords = (entityType: string): string => KIND_WORDS[entityType] ?? "a record";

/** The rows about an account that are said by the workspace ("You joined
 *  Maker Shop"); every other row about an account is about that person
 *  ("changed the password for Alex"), never the workspace (#8640). */
const ACCOUNT_ROWS_ABOUT_THE_WORKSPACE = new Set(["user_created", "member_joined", "login"]);
export const accountRowNamesTheWorkspace = (action: string): boolean => ACCOUNT_ROWS_ABOUT_THE_WORKSPACE.has(action);

/** A person doing a thing to their own account, said as theirs: "changed
 *  their password", never "changed the password for <workspace>" (#8640). */
const ON_THEMSELVES: Readonly<Record<string, (their: string, them: string) => string>> = {
  password_changed: (their) => `changed ${their} password`,
  password_reset: (their) => `reset ${their} password`,
  api_tokens_ended: (their) => `ended ${their} API tokens`,
  email_changed: (their) => `changed ${their} email address`,
  sessions_revoked: (their) => `signed out all ${their} sessions`,
  personal_export_requested: (their) => `requested a copy of ${their} data`,
  owner_notice_not_sent: (_their, them) => `could not send ${them} the notice about their account. Tell them yourself`,
  phone_sign_in_code_minted: (_their, them) => `made a phone sign-in code for ${them}`,
  phone_sign_in_code_revoked: (_their, them) => `cancelled a phone sign-in code for ${them}`,
};

export function activityPresentation(e: SummaryEntry, slug: string, viewerId?: string, resolved?: ActivitySubject): ActivityPresentation {
  const d = bag(e.diff);
  const actor = activityActor(e, viewerId);
  let title = named(d) ?? e.entity_title ?? kindWords(e.entity_type);
  const kind = e.entity_kind ?? (e.module_name ? `${e.module_name}:${e.entity_type}` : null);
  let subject: ActivitySubject = resolved ?? { title, kind, id: e.entity_id, thumbnail: null,
    href: `/w/${encodeURIComponent(slug)}${kind ? openRecordPath(kind, e.entity_id) : "/activity"}` };
  let summary: string;
  let template = e.action;
  let verb = ACTIVITY_VERBS[e.action] ?? "changed";
  let hidden = false;
  if (e.action === "secret_field_revealed" || e.action === "secret_field_copied") {
    summary = `${actor} ${verb} the ${(text(d.field_label) ?? "secret").toLowerCase()}`;
  } else if (e.action.startsWith("secret_handoff_") || e.action.startsWith("secret_recipient_")) {
    // Never the secret's own name: only that it moved, and to whom.
    const to = text(d.recipient);
    title = to ?? "Secret hand-off";
    summary = `${actor} ${verb}${to ? ` (${to})` : ""}`;
    subject = { ...subject, kind: null, href: `/w/${encodeURIComponent(slug)}/configuration/secret-hand-off` };
  } else if (e.action === "wire_fired" || e.action === "wire_failed") {
    const said = text(d.said);
    const label = text(d.action_label) ?? "An automation";
    hidden = e.action === "wire_fired" && (d.declined === true || d.changed === 0 || !said);
    summary = e.action === "wire_failed" ? `${label} failed${text(d.error) ? `: ${text(d.error)}` : ""}` : said ? `${label}: ${said}` : `${label} changed nothing`;
    if (!resolved) subject = { ...subject, title: label, href: `/w/${encodeURIComponent(slug)}/wires` };
  } else if (e.action.startsWith("bundle_")) {
    summary = e.action === "bundle_installed" ? e.user_id || e.actor ? `${actor} added the ${title} collection` : `Set up for you: ${title}` : `${actor} ${ACTIVITY_VERBS[e.action] ?? "changed"} ${title}`;
    subject = { ...subject, href: `/w/${encodeURIComponent(slug)}/bundles` };
  } else if (e.action === "send_file_downloaded" || e.action === "send_file_imported" || e.action === "send_file_confirmed") {
    title = typeof d.items === "number" && Number.isInteger(d.items) && d.items > 0 ? `${d.items} ${d.items === 1 ? "item" : "items"}` : "items";
    summary = `${actor} ${verb} ${title}`;
    subject = {...subject, kind: null, href: `/w/${encodeURIComponent(slug)}/configuration/sharing`};
  } else if (e.action === "stocktake_taken" || e.action === "stocktake_undone") {
    // One line for the whole run, never one per record: it says the counts
    // and opens the stocktake, where its Undo is.
    const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
    summary = e.action === "stocktake_taken"
      ? `${actor} took stock of ${title}: ${n(d.kept)} kept, ${n(d.gone)} marked gone`
      : `${actor} undid the stocktake of ${title}`;
    if (!resolved) subject = { ...subject, kind: null, href: `/w/${encodeURIComponent(slug)}/stocktakes/${encodeURIComponent(e.entity_id)}` };
  } else if (e.action === "recount_applied" || e.action === "recount_undone") {
    // One line for the whole recount (#6302), never one per record: it says
    // what changed and opens the recount, where its Undo is.
    const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
    const said = [
      n(d.moved) ? `${n(d.moved)} moved` : null,
      n(d.counted) ? `${n(d.counted)} recounted` : null,
      n(d.added) ? `${n(d.added)} added` : null,
      n(d.gone) ? `${n(d.gone)} marked gone` : null,
    ].filter(Boolean).join(", ");
    summary = e.action === "recount_applied"
      ? `${actor} finished the recount of ${title}: ${n(d.seen)} seen${said ? `, ${said}` : ""}`
      : `${actor} undid the recount of ${title}`;
    const collection = text(d.collection) ?? "inventory";
    const base = collection === "inventory" ? "inventory" : `instances/${encodeURIComponent(collection)}`;
    if (!resolved) subject = { ...subject, kind: null, href: `/w/${encodeURIComponent(slug)}/${base}/recounts/${encodeURIComponent(e.entity_id)}` };
  } else if (e.action === "hold_created") {
    // What was stopped and why: on the hold's own page its number says neither.
    summary = `${actor} put ${text(d.subject) || title} on hold${text(d.reason) ? `: ${text(d.reason)}` : ""}`;
  } else if (e.action === "assistant_script_run") {
    const n = typeof d.calls === "number" && Number.isInteger(d.calls) && d.calls > 0 ? d.calls : 0;
    const failed = typeof d.failed === "number" && Number.isInteger(d.failed) && d.failed > 0 ? `, ${d.failed} failed` : "";
    summary = `${actor} had an assistant read with a script${n ? `: ${n} ${n === 1 ? "read" : "reads"}${failed}` : ""}`;
    if (!resolved) subject = { ...subject, kind: null, href: `/w/${encodeURIComponent(slug)}/activity` };
  } else if (e.action === "part_redated" && text(d.said)) {
    // Why a date moved, in the row itself: "Strawberries moved to the fridge: good until 2026-10-24".
    summary = `${title} ${text(d.said)}`;
  } else if ((e.action === "explained" || e.action === "follow_up_failed") && text(d.said)) {
    // What Cobblr did or did not do, already said by whoever did it (#10067).
    summary = text(d.said)!;
  } else if (e.action === "record_sent") {
    verb = "sent";
    summary = `Sent from ${text(d.from) ?? "another workspace"} by ${actor}: ${title}`;
  } else if (e.action === "file_created") {
    const scan = bag(d.scan);
    const record = bag(d.record);
    if (text(scan.id)) {
      title = text(scan.name) ?? text(scan.barcode) ?? "a photo";
      template = "file_created:scan"; verb = "scanned";
      summary = `${actor} scanned ${title}`;
    } else if (text(record.name)) {
      title = text(record.name)!;
      const noun = text(d.kind) && d.kind !== "image" ? "file" : "photo";
      template = `file_created:${noun}`; verb = `added a ${noun} to`;
      summary = `${actor} ${verb} ${title}`;
    } else {
      const code = /^scan-(\d+)\.[a-z0-9]+$/i.exec(title)?.[1];
      if (code) { template = "file_created:scan"; verb = "scanned"; title = code; summary = `${actor} scanned ${code}`; }
      else summary = `${actor} added ${d.kind === "image" ? "a photo" : title}`;
    }
    if (!resolved) subject = { ...subject, title, href: `/w/${encodeURIComponent(slug)}/files/${encodeURIComponent(e.entity_id)}` };
  } else if (e.action === "scan_received") {
    // Named by the row now (the namer's context), never its barcode while a
    // name exists: "You scanned Kirkland Signature Organic Cane Sugar".
    const scan = bag(d.scan);
    title = text(scan.name) ?? text(d.barcode) ?? "a thing";
    summary = `${actor} scanned ${title}`;
    if (!resolved) subject = { ...subject, title, href: `/w/${encodeURIComponent(slug)}/scan?item=${encodeURIComponent(e.entity_id)}` };
  } else if (e.action === "scan_committed" || e.action === "added_from_scan") {
    title = named(d) ?? text(d.barcode) ?? e.entity_title ?? "a thing";
    summary = `${actor} scanned in ${title}`;
    if (!resolved) subject = { ...subject, title, href: `/w/${encodeURIComponent(slug)}/scan` };
  } else if (e.action === "module_enabled" && !e.user_id && !e.actor) {
    summary = `Set up for you: ${title}`;
  } else if (e.entity_type === "user" && !accountRowNamesTheWorkspace(e.action)) {
    // About a person's account: the person, and "their own" when they did it
    // to themselves. "Alex changed the password for Notify review" read as the
    // workspace's password, and Cobb said so to its owner (#8640).
    const you = !!viewerId && e.entity_id === viewerId;
    const self = !!e.entity_id && (e.user_id === e.entity_id || e.actor?.id === e.entity_id);
    const own = ON_THEMSELVES[e.action];
    if (self) summary = `${actor} ${own ? own(you ? "your" : "their", you ? "yourself" : "themselves") : `${verb} ${you ? "yourself" : "themselves"}`}`;
    else summary = `${actor} ${verb} ${you ? "you" : e.entity_title ?? "an account"}`;
    title = you ? "you" : e.entity_title ?? "an account";
  } else if (e.action === "user_created" || e.action === "member_joined") {
    // The subject is the workspace they joined, never the account record.
    title = e.entity_title ?? "the workspace";
    summary = `${actor} joined ${title}`;
  } else if (e.action === "updated" || e.action.endsWith("_updated")) {
    const fields = [...new Set((e.said ?? []).map(c => c.label.toLowerCase()))];
    const labels = fields.slice(0, 2).join(" and ") + (fields.length > 2 ? ` +${fields.length - 2} more` : "");
    summary = `${actor} updated ${labels ? `${labels} on ` : ""}${title}`;
  } else {
    summary = `${actor} ${ACTIVITY_VERBS[e.action] ?? "changed"} ${title}`;
  }
  return { summary, template, verb, subject: { ...subject, title: e.action === "wire_fired" || e.action === "wire_failed" ? subject.title : title }, hidden };
}

export function dedupeActivity<T extends { action: string; entity_id: string; module_name: string | null; user_id: string | null; occurred_at: string; summary?: string; diff: unknown; repeats?: number }>(rows: readonly T[]): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    const same = last && last.action === row.action && last.module_name === row.module_name && last.entity_id === row.entity_id && last.user_id === row.user_id && last.summary === row.summary && JSON.stringify(last.diff) === JSON.stringify(row.diff) && Math.abs(Date.parse(last.occurred_at) - Date.parse(row.occurred_at)) <= 120_000;
    if (same) last.repeats = (last.repeats ?? 1) + 1;
    else out.push({ ...row });
  }
  return out;
}
