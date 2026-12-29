// Kysely tenant-DB types for core-import: the import runs and their steps.

import type { ColumnType, Generated, Kysely } from "kysely";
import type { CutoverEntity } from "@cobblr/platform-contract/cutover";
import type { SavedMapping, CutoverWork } from "./services/cutover-read.js";
import type { CutoverReport, Loaded } from "./services/cutover-run.js";

export interface ImportRunsTable {
  id: Generated<string>;
  created_at: Generated<Date>;
  created_by_user_id: string | null;
  source: Generated<string>;
  filename: string | null;
  status: Generated<string>;
  progress_done: Generated<number>;
  progress_total: Generated<number>;
  summary: Generated<unknown>;
  work: Generated<unknown>;
  error: string | null;
  finished_at: Date | null;
  undone_at: Date | null;
  undo_report: unknown | null;
  /** When the worker carrying the run last said it was alive; null between its chunks. */
  heartbeat_at: Date | null;
  /** Where the run had got to, and what it had found so far, to carry on from. */
  resume: unknown | null;
}

export interface ImportRunStepsTable {
  id: Generated<string>;
  run_id: string;
  seq: number;
  kind: string;
  entity_kind: string | null;
  entity_id: string | null;
  label: string | null;
  before: unknown | null;
  after_hash: string | null;
  detail: Generated<unknown>;
  undone_at: Date | null;
}

export interface SourcesTable {
  name: string;
  mapping: ColumnType<SavedMapping, string, string>;
  updated_at: Generated<Date>;
}

export interface ExternalIdsTable {
  source: string;
  entity: CutoverEntity;
  external_id: string;
  record_id: string;
  loaded: ColumnType<Loaded | null, string | null, string | null>;
  loaded_hash: string | null;
  run_id: string | null;
  outcome: "created" | "updated" | "unchanged" | "refused" | null;
  problem: string | null;
  updated_at: Generated<Date>;
}

export interface CutoverRunsTable {
  id: Generated<string>;
  created_at: Generated<Date>;
  created_by: string | null;
  source: string;
  mode: "practice" | "real";
  target_org: string | null;
  target_slug: string | null;
  status: Generated<"queued" | "running" | "done" | "failed">;
  filenames: ColumnType<string[], string, string>;
  fingerprint: string | null;
  work: ColumnType<CutoverWork | null, string | null, string | null>;
  report: ColumnType<CutoverReport | null, string | null, string | null>;
  error: string | null;
  finished_at: Date | null;
  discarded_at: Date | null;
}

export interface CoreImportDB {
  core_import_sources: SourcesTable;
  core_import_external_ids: ExternalIdsTable;
  core_import_cutover_runs: CutoverRunsTable;
  core_import_runs: ImportRunsTable;
  core_import_run_steps: ImportRunStepsTable;
}

export type ImportDb = Kysely<CoreImportDB>;
