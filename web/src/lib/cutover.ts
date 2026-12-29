// The shapes the cutover speaks (core-import's /cutover routes). The server
// decides; this only names what it said.

import type { CutoverEntity } from "@cobblr/platform-contract/cutover";

export type CutoverMapping = Record<string, { entity: CutoverEntity | null; columns?: Record<string, string | null> }>;
export interface CutoverBody {
  source: string;
  files: Array<{ filename: string; file_b64: string }>;
  mapping?: CutoverMapping;
  locale?: string;
}
export interface CutoverProblem { sheet: string; row: number; problem: string }
export interface CutoverTab {
  sheet: string;
  entity: CutoverEntity | null;
  headings: string[];
  columns: Record<string, string | null>;
  missing: string[];
  rows: number;
  records: number;
  totals: Record<string, number>;
  problems: CutoverProblem[];
  problem_count: number;
}
/** What stands behind "Load it for real": a practice speaks only for the
 *  records it was run with, never for files added, left out or read another
 *  way since. */
export function practisedWith(runs: readonly CutoverRun[], source: string, fingerprint: string | null): "matched" | "differed" | "other-files" | "never" {
  const practices = runs.filter((r) => r.source === source && r.mode === "practice" && r.status === "done");
  const same = fingerprint ? practices.find((r) => r.fingerprint === fingerprint) : undefined;
  if (same) return same.report?.ties ? "matched" : "differed";
  return practices.length ? "other-files" : "never";
}
export interface CutoverEntityReport {
  entity: CutoverEntity;
  label: string;
  in_file: number;
  created: number;
  updated: number;
  unchanged: number;
  refused: number;
  landed: number;
  no_longer_in_file: number;
  totals: Array<{ key: string; label: string; money: boolean; file: number; landed: number | null; same: boolean }>;
  held: string | null;
}
export interface CutoverRun {
  id: string;
  created_at: string;
  source: string;
  mode: "practice" | "real";
  target_slug: string | null;
  status: "queued" | "running" | "done" | "failed";
  filenames: string[];
  /** Which records it loaded, by content. */
  fingerprint: string | null;
  report: {
    entities: CutoverEntityReport[];
    ties: boolean;
    problems: CutoverProblem[];
    problem_count: number;
    last: { run_id: string; at: string; mode: "practice" | "real"; same: boolean; differences: string[] } | null;
  } | null;
  error: string | null;
  finished_at: string | null;
  discarded_at: string | null;
}
