// Tenant-side DB types + request helpers for digifab.

import type { JobLayout } from "./sheet-layout.js";
import type { ColumnType, Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

/** What a CNC job's Start snapshots of its stock and tools (`cnc_setup`), and
 *  what its outcome reports it used (`cnc_usage_report`). */
export interface CncUseSnapshot {
 jobId:string;executionId:string;stockId:string;shape:"sheet"|"count";
 region:{x:number;y:number;width:number;height:number};
 tools:{number:number;partId:string}[];
}
export type CncStockUse = {partId:string;source:string;outcome:"good"|"scrapped"} & (
 {shape:"sheet";region:CncUseSnapshot["region"]} | {shape:"count"|"wearing_tool";amount:number}
);

export interface DigifabCutterProfilesTable {
 id: Generated<string>; connection_id: string; remote_device_id: string;
 profile: import("@cobblr/platform-contract/cutter-program").CutterProfile;
 created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface DigifabCutterPlansTable {
 id: Generated<string>; connection_id: string; remote_device_id: string;
 library_id: string; job_id: string; plan: import("./cutter-plans.js").CutterPlan;
 started_at: Generated<Date | null>; report: Generated<import("./cutter-plans.js").CutterReport | null>;
 consumed_at: Generated<Date | null>; created_at: Generated<Date>;
}
export interface DigifabCutterRollClaimsTable { part_id: string; job_id: string }

export interface DigifabJobsTable {
  filament_sources: ColumnType<import("@cobblr/platform-contract/filament-sources").FilamentSource[], string | undefined, string>;
  filament_sources_acknowledged: Generated<boolean>;
  filament_sources_acknowledged_for: Generated<string | null>;
  filament_source_spools: ColumnType<import("@cobblr/platform-contract/filament-sources").FilamentSourceSpool[] | null, string | undefined, string>;
  cnc_setup: Generated<CncUseSnapshot | null>;
  cnc_tool_seconds: Generated<Record<string,number>>;
  cnc_usage_report: Generated<CncStockUse[] | null>;
  cnc_usage_recorded_at: Date | null;
  make_id: Generated<string | null>;
  make_ordinal: Generated<number | null>;
  embroidery_run: Generated<boolean>;
  resin_print: Generated<boolean>;
  laser_layout: Generated<JobLayout | null>;
  id: Generated<string>;
  /** Null for an unassigned pool job — the assignment worker sets it. */
  connection_id: string | null;
  file_ref: string;
  target_device: string | null;
  target_tag: string | null;
  /** A Cobblr pool to drip this job onto a free member (queue mode). */
  target_pool: string | null;
  /** Filament the print consumes — an inventory part + grams. Completion saves
   *  a durable plan to deduct `material_grams` from `material_part_id`'s stock.
   *  `material_type` records the slicer's filament token (PLA/PETG/…) even when
   *  no spool is matched — a record + display field, not part of the deduction. */
  material_part_id: string | null;
  material_grams: string | null;
  material_type: string | null;
  /** The slicer's grams per filament, tool 1 first (0036). */
  material_grams_by_tool: ColumnType<number[] | null, string | null, string | null>;
  /** What a completed print took off which loaded spool (0036). */
  material_drawn: unknown | null;
  /** What the finished print cost, in `cost_currency`; null when any of it
   *  could not be priced (0078). `cost_detail` is the line per spool and the
   *  machine time it was made of. */
  cost_amount: string | null;
  cost_currency: string | null;
  cost_detail: unknown | null;
  material_plan: ColumnType<import("./core/printing.js").MaterialPlan | null, string | null, string | null>;
  material_pending: Generated<boolean>;
  /** The filament length the printer's firmware counted, mm per extruder (0109). */
  firmware_extruded_mm: ColumnType<number[] | null, string | null, string | null>;
  /** What a Bambu print was told to purge at its start, and why; its filament is what the next print to that printer compares with (0112). */
  start_purge: ColumnType<Record<string, unknown> | null, string | null, string | null>;
  /** A build (bill-of-materials) this job produces. On send, a seeded wire fires
   *  builds:build-one to consume the build's components from inventory; the
   *  output part is credited only when the plate is judged good (#4050).
   *  build_consumed_at gates the consumption to once per job (resend-safe). */
  linked_build_id: string | null;
  build_qty: Generated<number>;
  build_consumed_at: Date | null;
  /** The reversal twin: a scrapped/failed/cancelled job whose build was already
   *  committed gets its consumption undone exactly once (null→now atomic flip). */
  build_reversed_at: Date | null;
  remote_file_id: string | null;
  remote_job_id: string | null;
  status: Generated<string>;
  /** Higher sorts sooner in the assignment queue. */
  priority: Generated<number>;
  /** Reprint-on-fail: times (re)sent + the cap before a failure goes terminal. */
  attempts: Generated<number>;
  max_attempts: Generated<number>;
  progress: number | null;
  /** Driver-reported seconds remaining (updated each poll; null when unknown). */
  eta_sec: number | null;
  error: string | null;
  /** Consecutive poll errors (F-12) — reset to 0 on a successful poll; a job is
   *  only declared `failed` after this crosses the threshold. */
  poll_errors: Generated<number>;
  /** When the job reached its printer (send or assign). Bounds how long a sent
   *  print may sit unstarted before it is failed as never started. */
  sent_at: Date | null;
  /** When someone asked Cobblr to cancel it. The cancel is final only when the
   *  printer's own state confirms it; a poll finishes it. */
  cancel_requested_at: Date | null;
  /** A send in progress holds this; a second send of the job is refused. */
  send_token: string | null;
  send_claimed_at: Date | null;
  /** A start was sent and nothing came back: the printer may be printing. Its bed stays Printing until a person says which. */
  start_unknown_at: Date | null;
  /** When the printer first read as not printing with this job still open and nothing said about how it ended (0130). A person
   *  is asked once it has stood a while (follow-by-printer.ts). */
  idle_since: ColumnType<Date | null, Date | null | undefined, Date | null>;
  /** The last reprint of this job and who asked: a second one from the same
   *  person within seconds is asked about, not printed. */
  last_reprint_at: Date | null;
  last_reprint_by: string | null;
  unreachable_since: Date | null;
  /** A stored core-files file whose bytes are uploaded at send. */
  file_id: string | null;
  linked_machine_id: string | null;
  linked_task_id: string | null;
  /** Production run this job was minted from (0028). */
  run_id: string | null;
  /** Verdict-aware ceiling flag: null = pending/covering, 'counted' (good
   *  verdict incremented the run), 'scrapped' (doesn't cover — replaced). */
  run_outcome: string | null;
  /** The plate's outcome (0039): 'good' when any came out good, else 'scrap';
   *  null until judged. Written once by recordJobOutcome. */
  outcome: "good" | "scrap" | null;
  outcome_good_qty: number | null;
  outcome_scrap_qty: number | null;
  /** Custom fields a bundle or a person defines for jobs (0047). */
  metadata: Generated<Record<string, unknown>>;
  outcome_at: Date | null;
  outcome_source: string | null;
  /** True when the commit at send left the output for the good verdict. False
   *  on a job committed before #4050, which credited its output at send. */
  build_output_deferred: Generated<boolean>;
  /** When the good verdict credited the build's output (null→now, once). */
  build_output_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  last_polled_at: Date | null;
}

export interface DigifabProductionRunsTable {
  laser_plan_id: Generated<string | null>;
  id: Generated<string>;
  name: string;
  pool_id: string;
  file_id: string | null;
  file_ref: string;
  parts_per_plate: Generated<number>;
  target_qty: number;
  completed_qty: Generated<number>;
  /** active | paused | completed | cancelled */
  status: Generated<string>;
  material_part_id: string | null;
  material_grams: string | null;
  material_type: string | null;
  linked_build_id: string | null;
  build_qty: Generated<number>;
  priority: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface DigifabDeviceLinksTable {
  id: Generated<string>;
  connection_id: string;
  remote_device_id: string;
  remote_device_name: string | null;
  machine_id: string;
  machine_label: string | null;
  created_at: Generated<Date>;
}

export interface DigifabDriversTable {
  id: Generated<string>;
  /** Driver key — a connection's `type` references this (or a built-in key). */
  key: string;
  name: string;
  /** "declarative" | "edge-adapter". Built-ins (fdm_monster/mock) aren't stored. */
  kind: string;
  /** The manifest (declarative) or { adapterUrl } (edge-adapter). */
  spec: Generated<Record<string, unknown>>;
  enabled: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface DigifabPoolsTable {
  id: Generated<string>;
  name: string;
  config: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface DigifabPoolMembersTable {
  pool_id: string;
  connection_id: string;
  remote_device_id: string;
  loaded_material: string | null;
  created_at: Generated<Date>;
}

// A device that finished/failed a print and needs a human to clear the bed
// before it can take new work. The assign worker skips these; the fleet view
// surfaces them; POST …/ready deletes the row.
export interface DigifabDeviceAttentionTable {
  connection_id: string;
  remote_device_id: string;
  job_id: string | null;
  reason: string; // print-completed | print-failed | print-cancelled
  note: string | null;
  created_at: Generated<Date>;
}

/** The shared record of whether a printer's bed can take the next print (0103). */
export interface DigifabBedStateTable {
  connection_id: string;
  remote_device_id: string;
  state: Generated<"printing" | "needs_clearing" | "clear">;
  print_ref: string | null;
  print_kind: "job" | "observed" | null;
  ended_how: "finished" | "failed" | "cancelled" | null;
  sub_status: string | null;
  confirmed_by: "person" | "camera" | "person_via_assistant" | null;
  confirmed_by_user: string | null;
  confirmed_via: string | null;
  picture_urls: Generated<string[]>;
  last_clear_at: Date | null;
  /** When a person last said this bed was clear, including a bed that already read clear. */
  person_confirmed_at: Generated<Date | null>;
  state_since: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface DigifabBedHistoryTable {
  id: Generated<string>;
  connection_id: string;
  remote_device_id: string;
  at: Generated<Date>;
  event: string;
  applied: boolean;
  from_state: string | null;
  to_state: string | null;
  print_ref: string | null;
  actor: string | null;
  detail: Generated<Record<string, unknown>>;
}

export interface DigifabPartOutcomesTable {
  id: Generated<string>;
  job_id: string | null;
  observed_print_id: string | null;
  make_id: string | null;
  connection_id: string | null;
  remote_device_id: string | null;
  /** Null for a whole-plate entry. */
  part_name: string | null;
  whole_plate: Generated<boolean>;
  outcome: "removed" | "still_there" | "unknown";
  by_kind: "person" | "camera" | "sweep" | "assistant";
  by_user: string | null;
  via: string | null;
  picture_urls: Generated<string[]>;
  recorded_at: Generated<Date>;
}

export interface DigifabDeviceSettingsTable {
  connection_id: string;
  remote_device_id: string;
  camera_url: string | null;
  snapshot_relay: Generated<boolean>;
  /** ⑦ Spatial floor position (grid cell); null = unplaced. Superseded by the
   *  free-form sort_order/row_break layout below; kept for back-compat. */
  grid_x: number | null;
  grid_y: number | null;
  /** Free-form fleet layout: position in the ordered flow (null = unplaced,
   *  trails in its own row) + whether this machine starts a new row. */
  sort_order: number | null;
  row_break: Generated<boolean>;
  /** What an hour of this printer costs, in hour_rate_currency (0078). */
  hour_rate: string | null;
  hour_rate_currency: string | null;
  /** The per-printer removal switch (0103): off until a person in the app turns it on. */
  bed_removal_enabled: Generated<boolean>;
  bed_removal_enabled_by: string | null;
  bed_removal_enabled_at: Date | null;
  /** null = follow the workspace timelapse setting; false = this printer is off (0102). */
  timelapse: boolean | null;
  /** This printer's own camera-watch switch (0101): null follows the workspace, false is its off switch. */
  camera_watch: boolean | null;
  /** "Purge only when the filament changes" for this printer: off until switched on (0113). */
  purge_on_change: Generated<boolean>;
  /** Cobblr answers "is it coming out?" itself while filament is in the head: off until the owner allows it (0156). */
  auto_confirm_filament: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface DigifabDeviceSnapshotsTable {
  connection_id: string;
  remote_device_id: string;
  jpeg: Buffer;
  updated_at: Generated<Date>;
}

/** A notification destination (a Discord channel = its webhook), defined once
 *  and referenced by many print-update rules. */
export interface DigifabChannelsTable {
  id: Generated<string>;
  label: string;
  kind: Generated<string>; // 'discord'
  credentials_enc: string; // AES-GCM webhook URL
  enabled: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** A print-update rule: scope → channel → cadence → message template. */
export interface DigifabPrintRulesTable {
  id: Generated<string>;
  label: string;
  scope_type: Generated<string>; // 'all' | 'printer' | 'tag' | 'family'
  scope_value: string | null;
  channel_id: string;
  events: Generated<Record<string, boolean>>;
  cadence: Generated<Array<{ type: "percent" | "minutes" | "layers"; every: number }>>;
  cap_minutes: number | null;
  message: Generated<{ title?: string; body?: string; photo?: boolean }>;
  /** Pre/post hook steps run around the fire (control a printer / wait). */
  pre_actions: Generated<Array<{ control: string; params?: Record<string, unknown> } | { wait_ms: number }>>;
  post_actions: Generated<Array<{ control: string; params?: Record<string, unknown> } | { wait_ms: number }>>;
  enabled: Generated<boolean>;
  /** Why the rule's last picture could not be taken, until the next one is. */
  last_picture_error: ColumnType<string | null, string | null | undefined, string | null>;
  last_picture_error_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Per (rule, printer) fire bookkeeping — thresholds fire once, cap enforced. */
export interface DigifabPrintRuleStateTable {
  rule_id: string;
  serial: string;
  job_key: string | null;
  last_percent: number | null;
  last_layer: number | null;
  last_fire_at: Date | null;
  /** Lifecycle events already announced for `job_key` (["started"], …). Reset
   *  when the job changes. Progress is never recorded here — it repeats by
   *  design and is gated by the cadence instead.
   *
   *  READ as an array, WRITTEN as a JSON string, and typed to say so. node-pg
   *  renders a JS array as a Postgres array literal, which a jsonb column
   *  rejects at runtime; `lint:jsonb-array-writes` exists because the usual
   *  spelling (`Generated<unknown[]>`) makes that mistake typecheck perfectly.
   *  Spelling the write type as `string` makes it a compile error instead, so
   *  this column needs no lint and no `as never` cast to silence one. */
  fired: ColumnType<unknown[], string | undefined, string>;
}

/** A Make: one fabrication run, request to outcome (0035, makes-core.ts). */
export interface DigifabMakesTable {
  id: Generated<string>;
  name: string;
  prompt: string | null;
  start_step: Generated<string>;
  rerun_of: string | null;
  rerun_from_step: string | null;
  folder_id: string | null;
  printer_name: string | null;
  material: string | null;
  outcome: string | null;
  source_kind: string | null;
  source_id: string | null;
  /** Custom fields a bundle or a person defines for Makes (0047). */
  metadata: Generated<Record<string, unknown>>;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** One step a Make reached. `data` and `produced_by` are jsonb. */
export interface DigifabMakeStepsTable {
  id: Generated<string>;
  make_id: string;
  step: string;
  status: Generated<string>;
  data: ColumnType<Record<string, unknown>, string | undefined, string>;
  produced_by: ColumnType<Record<string, unknown>, string | undefined, string>;
  service_job_id: string | null;
  job_id: string | null;
  error: string | null;
  copied_from: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** A machine's Printing profile (Services §14.3), one per machine. */
export interface DigifabPrintingProfilesTable {
  machine_id: string;
  printer_model: string | null;
  nozzle_mm: string | number | null;
  build_volume_mm: unknown;
  default_quality: string | null;
  preset_hints: Generated<Record<string, string>>;
  updated_at: Generated<Date>;
}

export interface DigifabLaserProfilesTable {
  id: Generated<string>; connection_id: string; remote_device_id: string;
  profile: import("./laser-layout.js").Profile; source: Generated<Record<string, unknown>>;
  created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface DigifabLaserPlansTable {
  id: Generated<string>; connection_id: string; remote_device_id: string; library_id: string;
  plan: import("./sheet-layout.js").LaserPlan; run_id: string | null; created_at: Generated<Date>;
}
export interface DigifabOutsideWatchersTable {
  id: string; label: string; key_hash: string;
  rate_window: Generated<Date>; rate_count: Generated<number>; created_at: Generated<Date>;
}
export interface DigifabOutsidePrintersTable {
  watcher_id: string; printer_id: string; name: string; machine_id: string | null;
}
export interface DigifabOutsideEventsTable {
  watcher_id: string; id: string; printer_id: string;
  kind: import("./families/printers/detectors/outside-watcher.js").OutsideKind;
  channel: "bed" | "print" | "health"; taken_at: Date; received_at: Generated<Date>;
  say: string; score: number | null;
}

export interface DigifabDB {
  digifab_outside_watchers: DigifabOutsideWatchersTable;
  digifab_outside_printers: DigifabOutsidePrintersTable;
  digifab_outside_events: DigifabOutsideEventsTable;
  digifab_pending_rule_readings: { id: Generated<string>; connection_id: string; serial: string; event_key: string; telemetry: ColumnType<Omit<import("./rule-telemetry.js").RuleTelemetry, "lastKnownAt" | "observedAt"> & { lastKnownAt?: string | null; observedAt: string }, string, string> };
  digifab_job_notice_outbox: { id: Generated<string>; job_id: string; notice: Omit<Parameters<typeof import("./notify.js").notifyPrint>[1], "timing"> & { timing: { kind: "live" | "late"; after: string | null; by: string } }; delivered_at: Generated<Date | null>; created_at: Generated<Date> };
  digifab_late_rule_posts: {
    id: Generated<string>; rule_id: string; connection_id: string; serial: string;
    printer: string; title: string; body: string; created_at: Generated<Date>; ready_at: Generated<Date>; delivered_at: Generated<Date | null>;
  };
  digifab_large_prints: {job_id:string;connection_id:string;device_id:string;plan:import("./large-format/service.js").LargePrintPlan;started_at:Generated<Date|null>;report:Generated<import("./large-format/service.js").PrintOutcome|null>;consumed_at:Generated<Date|null>;created_at:Generated<Date>};
  digifab_printer_supplies: {connection_id:string;device_id:string;supply_id:string;reading:import("./large-format/supplies.js").SupplyReading;low:Generated<boolean>;updated_at:Generated<Date>};
  digifab_bench_readings: { id: Generated<string>; connection_id:string; device_id:string; machine_id:string; record_kind:string; record_id:string; report:import("./bench-model.js").BenchReport; screenshot_file_id:string|null; capture_file_id:Generated<string|null>; created_at:Generated<Date> };
  digifab_material_dispatches: { id: Generated<string>; library_id: string; request: import("./floor-manager.js").DispatchRequest; status: Generated<string>; error: string | null; shortage: Generated<boolean>; plan_ids: Generated<string[]>; created_at: Generated<Date>; updated_at: Generated<Date> };
  digifab_cutter_profiles: DigifabCutterProfilesTable;
  digifab_cutter_plans: DigifabCutterPlansTable;
  digifab_cutter_roll_claims: DigifabCutterRollClaimsTable;
  digifab_laser_profiles: DigifabLaserProfilesTable;
  digifab_laser_plans: DigifabLaserPlansTable;
  digifab_laser_sheet_claims: { part_id: string; plan_id: string | null; job_id: Generated<string | null> };
  digifab_stations: {
    id: Generated<string>;
    connection_id: string | null;
    remote_device_id: string;
    label: string;
    purpose: Generated<string>;
    machine_kind: string | null;
    machine_id: string | null;
    token_hash: string;
    revoked_at: Date | null;
    created_at: Generated<Date>;
  };
  digifab_printing_profiles: DigifabPrintingProfilesTable;
  digifab_channels: DigifabChannelsTable;
  digifab_print_rules: DigifabPrintRulesTable;
  digifab_print_rule_state: DigifabPrintRuleStateTable;
  // digifab_connections is left out on purpose: its rows moved to the platform device-connection store
  // (platform().devices.connections()), and the old table is a stale copy a query would read wrong (#8052).
  digifab_jobs: DigifabJobsTable;
  digifab_device_links: DigifabDeviceLinksTable;
  digifab_alarms: { id: Generated<string>; machine_id: string; source: "arm" | "machine"; source_ref: string; code: string; text: string; severity: "info" | "warning" | "error"; program: string | null; step: string | null; camera_file_id: string | null; occurred_at: Date; escalation_level: Generated<number>; next_escalation_at: Date | null; acknowledged_by: string | null; acknowledged_at: Date | null; note: Generated<string> };
  digifab_alarm_escalation: { id: Generated<number>; operators: ColumnType<string[], string | undefined, string>; supervisors: ColumnType<string[], string | undefined, string>; integrators: ColumnType<string[], string | undefined, string>; supervisor_after_minutes: Generated<number>; integrator_after_minutes: Generated<number>; updated_at: Generated<Date> };
  digifab_utilisation: { machine_id: string; hour: Date; run_s: Generated<number>; idle_s: Generated<number>; fault_s: Generated<number>; unknown_s: Generated<number> };
  digifab_utilisation_last: { machine_id: string; state: "run" | "idle" | "fault" | "unknown"; detail: Generated<string>; seen_at: Date };
  digifab_machine_slots: { machine_id: string; slots: Generated<number>; load_purge_g: ColumnType<string | null, string | null, string | null>; prime_line_g: ColumnType<string | null, string | null, string | null>; updated_at: Generated<Date> };
  digifab_drivers: DigifabDriversTable;
  digifab_slicer_uploads: { id: Generated<string>; user_id: string; target: string; file_sha: string; file_name: string; library_id: string | null; job_id: string | null; key_id: string | null; bytes: Generated<number>; outcome: Generated<"filed" | "starting" | "started" | "refused" | "waiting">; reason: string | null; print_asked: Generated<boolean>; created_at: Generated<Date> };
  digifab_pools: DigifabPoolsTable;
  digifab_production_runs: DigifabProductionRunsTable;
  digifab_pool_members: DigifabPoolMembersTable;
  digifab_device_attention: DigifabDeviceAttentionTable;
  digifab_bed_state: DigifabBedStateTable;
  digifab_bed_history: DigifabBedHistoryTable;
  digifab_part_outcomes: DigifabPartOutcomesTable;
  digifab_device_settings: DigifabDeviceSettingsTable;
  digifab_device_snapshots: DigifabDeviceSnapshotsTable;
  digifab_edge_shares: DigifabEdgeSharesTable;
  digifab_observed_prints: DigifabObservedPrintsTable;
  digifab_tray_readings: DigifabTrayReadingsTable;
  digifab_slot_questions: DigifabSlotQuestionsTable;
  digifab_print_draws: DigifabPrintDrawsTable;
  digifab_bambu_tasks: DigifabBambuTasksTable;
  digifab_models: { source_module: string; source_id: string; file_id: string; needs: import("kysely").ColumnType<import("./library/model-3mf.js").FilamentNeed[], string, string>; read_at: Generated<Date> };
  digifab_model_shopping: { source_id: string; slot: number; list_item_id: string; added_at: Generated<Date> };
  digifab_model_designs: { design_id: string; source_module: string; source_id: string; kept_at: Generated<Date> };
  digifab_library: DigifabLibraryTable;
  digifab_planned_order: { task_id: string; position: number; updated_at: Generated<Date> };
  digifab_printer_files: DigifabPrinterFilesTable;
  digifab_printer_file_meta: DigifabPrinterFileMetaTable;
  digifab_fleet_device_cache: DigifabFleetDeviceCacheTable;
  digifab_device_versions: DigifabDeviceVersionsTable;
  digifab_failure_config: DigifabFailureConfigTable;
  digifab_failure_watch: DigifabFailureWatchTable;
  digifab_printer_cameras: DigifabPrinterCamerasTable;
  digifab_camera_feed: DigifabCameraFeedTable;
  digifab_camera_last_picture: { connection_id: string; device_id: string; picture: Buffer; taken_at: Date };
  digifab_detectors: DigifabDetectorsTable;
  digifab_makes: DigifabMakesTable;
  digifab_make_steps: DigifabMakeStepsTable;
}

/** An external print-failure detection service (Obico ML API, PrintGuard, a
 *  generic LAN model box) the failure watch can point at. `key` is the detector
 *  package key; `config` holds per-detector settings (e.g. a camera-watcher's
 *  device→camera map). Credentials are AES-GCM encrypted, never returned. */
export interface DigifabDetectorsTable {
  id: Generated<string>;
  key: string;
  label: string;
  base_url: string;
  credentials_enc: string | null;
  config: Generated<Record<string, unknown>>;
  enabled: Generated<boolean>;
  /** The adapter service connection this detector moved to (migration 0048):
   *  its address and key live there; this row keeps the camera map. */
  service_connection_id: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Singleton per-workspace AI failure-detection config. */
export interface DigifabFailureConfigTable {
  id: Generated<boolean>;
  enabled: Generated<boolean>;
  threshold: Generated<number>;
  sample_interval_sec: Generated<number>;
  auto_pause: Generated<boolean>;
  backend: Generated<string>; // auto | edge | llm | detector
  /** When backend='detector', the digifab_detectors row to use. */
  detector_id: string | null;
  /** What a printer with no choice of its own gets (0101). Null: the workspace never chose, so it is asked. */
  camera_watch_default: boolean | null;
  updated_at: Generated<Date>;
}

/** What each driver reported about one printer's camera (0101). */
export interface DigifabPrinterCamerasTable {
  connection_id: string;
  device_id: string;
  state: Generated<string>; // found | none | unknown
  via_bridge: Generated<boolean>;
  source: string | null;
  note: string | null;
  checked_at: Generated<Date>;
  created_at: Generated<Date>;
  name: string | null; // the printer's name on the farm (0124)
  asked_at: Date | null; // when the owner was last asked for this printer's access code (0124)
  reported_ip: string | null; // the private address a Bambu printer last reported (0126)
}

/** The one shared picture-taker per printer (0101). */
export interface DigifabCameraFeedTable {
  connection_id: string;
  device_id: string;
  print_key: string | null;
  last_state: string | null;
  watch_until: Date | null;
  last_picture_at: Date | null;
  pictures: Generated<number>;
  delivered: Generated<Record<string, string>>;
  updated_at: Generated<Date>;
}

/** Per-device rolling failure-score state (survives restarts / multi-instance). */
export interface DigifabFailureWatchTable {
  connection_id: string;
  device_id: string;
  job_key: string | null;
  score: Generated<number>;
  samples: Generated<number>;
  last_probability: number | null;
  /** The last few scores of this print, newest last, comma separated (0125). */
  recent: string | null;
  last_source: string | null;
  paused_at: Date | null;
  /** When the score crossed the threshold for this print: the alert went out then, whatever auto-pause is set to. */
  tripped_at: Date | null;
  /** A pause that did not reach the printer; it is tried again on the next picture. */
  pause_failed_at: Date | null;
  /** When the printer itself read as paused after the watch asked for a pause (0130). NULL: only asked. */
  pause_seen_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  watch_at: Date | null;
  last_sample_at: Date | null;
  updated_at: Generated<Date>;
}

/** Last successful listDevices() per connection — the fleet view serves this
 *  stale-while-revalidate so the floor paints instantly (cold start included)
 *  while a detached refresh pulls live state. */
export interface DigifabFleetDeviceCacheTable {
  connection_id: string;
  devices: unknown; // RemoteDevice[] as jsonb
  fetched_at: Generated<Date>;
}

/** What one device last said it runs (0071), read once an hour. */
export interface DigifabDeviceVersionsTable {
  connection_id: string;
  remote_device_id: string;
  firmware: string | null;
  software: string | null;
  controller: string | null;
  model: string | null;
  seen_at: Generated<Date>;
}

/** Durable cache of one on-disk gcode file + its slicer thumbnail/estimate. The
 *  warmer keeps it fresh; the UI reads it instead of the printer. Thumbnail is
 *  fetched once (immutable per name/size/modified) and kept. */
export interface DigifabPrinterFilesTable {
  connection_id: string;
  device_id: string;
  name: string;
  size: number | null;
  modified: string | null;
  print_time_sec: number | null;
  filament_mm: number | null;
  num_layers: number | null;
  height: number | null;
  generated_by: string | null;
  thumbnail: string | null;
  /** Null = estimate + thumbnail not yet pulled (the warmer backfills it). */
  info_fetched_at: Date | null;
  list_seen_at: Generated<Date>;
}

/** Per-device cache bookkeeping: when the list was last pulled + warm heartbeat. */
export interface DigifabPrinterFileMetaTable {
  connection_id: string;
  device_id: string;
  list_fetched_at: Date | null;
  warm_at: Date | null;
}

/** A stored 3MF/gcode file you send to machines, with the slicer-embedded plate
 *  thumbnail extracted. Bytes live in core-files (file_id); thumbnail is its own
 *  small core-files image. */
export interface DigifabLibraryTable {
  id: Generated<string>;
  name: string;
  file_id: string;
  thumbnail_file_id: string | null;
  kind: string; // '3mf' | 'gcode'
  size_bytes: Generated<number>;
  plate_count: Generated<number>;
  notes: string | null;
  /** Slicer metadata parsed at upload (extract-metadata.ts) — est time, material, ppp… */
  metadata: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** The full cloud print-history entry per task (raw JSON kept verbatim). */
export interface DigifabBambuTasksTable {
  connection_id: string;
  task_id: string;
  raw: Record<string, unknown>;
  captured_at: Generated<Date>;
}

/** A finished print Cobblr didn't start (no job row) but watched complete via
 *  live telemetry — e.g. a Bambu print kicked off from Bambu Studio. */
export interface DigifabObservedPrintsTable {
  id: Generated<string>;
  connection_id: string;
  serial: string;
  file_ref: string | null;
  status: string; // 'printing' (in progress) | 'completed' | 'failed'
  started_at: Date | null;
  /** Null while still printing; set when the print finishes. */
  ended_at: Date | null;
  /** When the outside-print watcher first read this printer as not printing; cleared by any other reading (0117). */
  idle_seen_at: Date | null;
  created_at: Generated<Date>;
}

/** A print that ended on a linked printer and what it took off the spools loaded on it (0108). */
export interface DigifabPrintDrawsTable {
  connection_id: string;
  serial: string;
  print_key: string;
  outcome: string;
  share: Generated<string>;
  file_ref: string | null;
  started_at: Date | null;
  ended_at: Generated<Date>;
  status: Generated<string>;
  note: string | null;
  drawn: Generated<unknown>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** What a printer's tray last reported, per slot (0107): the change is what moves a spool on or off it. */
export interface DigifabTrayReadingsTable {
  source: Generated<string | null>;
  connection_id: string;
  serial: string;
  slot: string;
  tray_type: string | null;
  tray_color: string | null;
  present: boolean | null;
  changed_at: Generated<Date>;
  /** A different reading that has not stood still yet (tray-settle.ts). */
  pending_type: Generated<string | null>;
  pending_color: Generated<string | null>;
  pending_present: Generated<boolean | null>;
  pending_since: Generated<Date | null>;
  pending_chain_id: Generated<string | null>;
  pending_live: Generated<boolean | null>;
  /** What the slot held before it read empty. */
  held_type: Generated<string | null>;
  held_color: Generated<string | null>;
}

export interface DigifabSlotQuestionsTable {
  card_id: Generated<string | null>;
  asking_at: Generated<Date | null>;
  chain_id: Generated<string | null>;
  id: Generated<string>;
  machine_id: string;
  slot: string;
  /** No message of its own: noticed late, or the same filament back. */
  quiet: Generated<boolean>;
  reading_type: string | null;
  reading_color: string | null;
  changed_at: Generated<Date>;
  asked_at: Date | null;
  closed_at: Date | null;
  closed_how: "answered" | "dismissed" | "cleared" | "matched" | null;
  part_id: string | null;
  material: string | null;
  released_at: Date | null;
  created_at: Generated<Date>;
}

/** A scoped grant of edge-bridge machines, redeemable into the recipient's
 *  chosen workspace(s). One revoke cuts off every redemption (relay checks the
 *  grant live). */
export interface EdgeShareRedeemer {
  org: string;
  label: string;
  at: string;
}
export interface DigifabEdgeSharesTable {
  id: Generated<string>;
  label: string;
  scope: string; // 'read' | 'write'
  instances: Generated<string[]>; // owner edge_adapter connection ids
  token_hash: string | null;
  grantee_orgs: Generated<EdgeShareRedeemer[]>;
  created_at: Generated<Date>;
  expires_at: Date | null;
  redeemed_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
}

/** Live cloud-MQTT telemetry per Bambu printer, written by the bambu-pump and
 *  read (fresh) by the fleet. One row per (connection, serial). */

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

export function tenantDb(req: Request): Kysely<DigifabDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("digifab route called without tenant context");
  return t.db as Kysely<DigifabDB>;
}

export function tenantContext(req: Request) {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("digifab route called without tenant context");
  return { org: t.org, role: t.role };
}

/** The signed-in person, for an activity row's actor; null on a token or a wire. */
export function sessionUser(req: Request): { id: string } | null {
  return (req as unknown as { session?: { id: string } }).session ?? null;
}
