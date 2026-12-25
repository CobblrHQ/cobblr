// The nightly database dump a self-hosted stack makes (docker/backup-loop.sh)
// writes <dir>/last-dump when one completes. The api reads that one file, so
// /healthz and the Backup page can say when the newest dump is old instead of
// a failing backup container being visible only in its own log.
import { readFile } from "node:fs/promises";

export const DUMP_STALE_HOURS = 36;

export interface ServerDumpState {
  /** A dump folder is mounted into this api (a stack that makes dumps). */
  configured: boolean;
  last_dump_at: string | null;
  age_hours: number | null;
  stale: boolean;
  /** One sentence for a person, null when all is well or nothing is configured. */
  problem: string | null;
}

/** "20261221T030000Z <path>" -> Date, or null. */
export function parseLastDump(text: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(text.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function serverDumpState(lastDumpText: string | null, now: Date, configured = true): ServerDumpState {
  if (!configured) return { configured: false, last_dump_at: null, age_hours: null, stale: false, problem: null };
  const at = lastDumpText === null ? null : parseLastDump(lastDumpText);
  if (!at) {
    return {
      configured: true,
      last_dump_at: null,
      age_hours: null,
      stale: true,
      problem: "No nightly database dump has completed yet. Check the backup container's log.",
    };
  }
  const age = (now.getTime() - at.getTime()) / 3_600_000;
  const stale = age > DUMP_STALE_HOURS;
  return {
    configured: true,
    last_dump_at: at.toISOString(),
    age_hours: Math.round(age * 10) / 10,
    stale,
    problem: stale ? `The newest nightly database dump is ${Math.floor(age)} hours old. Check the backup container's log: a full disk or a refused connection stops it.` : null,
  };
}

/** Reads the mounted folder, or reports nothing configured when there is none. */
export async function readServerDump(now: Date = new Date(), dir: string | undefined = process.env.COBBLR_DUMP_DIR): Promise<ServerDumpState> {
  if (!dir) return serverDumpState(null, now, false);
  const text = await readFile(`${dir}/last-dump`, "utf8").catch(() => null);
  return serverDumpState(text, now, true);
}
