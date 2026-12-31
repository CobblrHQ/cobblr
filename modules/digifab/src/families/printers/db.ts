// The printers family's tables, added to the core's DigifabDB by declaration
// merging, so the core's db.ts never names a family.
import type { ColumnType, Generated } from "kysely";

declare module "../../db.js" {
  interface DigifabDB {
  digifab_bambu_status: DigifabBambuStatusTable;
  digifab_resin_prints: {
    job_id: string; connection_id: string; device_id: string; review_file_id: string;
    phase: Generated<string>; snapshot: import("./resin-prints.js").ResinSnapshot;
    stock_error: string | null; wash_done: Generated<boolean>; cure_done: Generated<boolean>;
    created_at: Generated<Date>; updated_at: Generated<Date>;
  };
  digifab_timelapse_settings: DigifabTimelapseSettingsTable;
  digifab_timelapses: DigifabTimelapsesTable;
  digifab_timelapse_frames: DigifabTimelapseFramesTable;
  digifab_print_posts: DigifabPrintPostsTable;
  digifab_filament_changes: DigifabFilamentChangesTable;
  }
}
export interface DigifabTimelapseSettingsTable {
  id: Generated<boolean>;
  enabled: Generated<boolean>;
  chosen_at: Date | null;
  max_mb: Generated<number>;
  picture_days: Generated<number>;
  video_days: Generated<number>;
  updated_at: Generated<Date>;
}
export interface DigifabTimelapsesTable {
  id: Generated<string>;
  connection_id: string;
  serial: string;
  print_key: string;
  job_id: string | null;
  title: string | null;
  started_at: Date;
  ended_at: Date | null;
  end_state: string | null;
  frame_count: Generated<number>;
  total_layers: number | null;
  thumb_frame_id: string | null;
  video_file_id: string | null;
  video_bytes: Generated<string | number>;
  video_frames: number | null;
  video_status: Generated<string>;
  video_error: string | null;
  created_at: Generated<Date>;
}
export interface DigifabTimelapseFramesTable {
  id: Generated<string>;
  timelapse_id: string;
  file_id: string;
  kind: Generated<string>;
  taken_at: Date;
  layer: number | null;
  total_layers: number | null;
  state: string | null;
  bed_c: number | null;
  nozzle_c: number | null;
  light: boolean | null;
  bytes: Generated<number>;
  confirmed_by: string | null;
  confirmed_by_user: string | null;
  keep: Generated<boolean>;
}
export interface DigifabFilamentChangesTable {
  id: Generated<string>;
  machine_id: string;
  connection_id: string;
  serial: string;
  slot: Generated<string>;
  step: string;
  state: ColumnType<import("./filament-change.js").ChangeState, string, string>;
  version: Generated<number>;
  sending_at: Date | null;
  asked: string | null;
  started_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  closed_at: Date | null;
}
export interface DigifabPrintPostsTable {
  id: Generated<string>;
  rule_id: string | null;
  connection_id: string;
  serial: string;
  event: string;
  title: string;
  body: string;
  channel_label: string | null;
  photo_file_id: string | null;
  photo_bytes: Generated<number>;
  posted_at: Generated<Date>;
}
export interface DigifabBambuStatusTable {
  connection_id: string;
  serial: string;
  state: string | null;
  stage: string | null;
  nozzle_actual: number | null;
  nozzle_target: number | null;
  bed_actual: number | null;
  bed_target: number | null;
  chamber_actual: number | null;
  chamber_target: number | null;
  progress: number | null;
  remaining_min: number | null;
  layer_num: number | null;
  total_layers: number | null;
  /** The full live MQTT `print` object, raw. */
  report: Record<string, unknown> | null;
  updated_at: Generated<Date>;
}
