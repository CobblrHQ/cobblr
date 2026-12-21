// Before Cobblr sends a Bambu printer a file, decide how much it should purge and set that in the file's start G-code.
// The last filament on the printer comes from, in order, the spool placed on it and the last job Cobblr sent it
// (bambu-purge.ts holds the rule). When nothing says, or the file is not one Cobblr can adjust, the file goes as it
// is, with Bambu's own purge, and the record on the job says why.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { extractPlateMetadata } from "../../../library/extract-metadata.js";
import { FULL_PURGE_MM, pickPurge, type Filament, type PurgeSource } from "./bambu-purge.js";
import { machineOfJob } from "../loaded-spools.js";
import { loadedSpoolsForMachine } from "../api/printing-profiles.js";
import { printerPurgesOnChange } from "./purge-setting.js";
import { setStartPurgeIn3mf } from "./bambu-start-purge.js";

/** Kept on the job: what the print was told to purge, and the filament it will leave on the printer. */
export interface StartPurgeRecord {
  mm: number;
  reason: string;
  basis: PurgeSource | null;
  /** The filament this print uses; null when the file does not say. */
  filament: Filament | null;
  /** The start G-code was rewritten (false: it went as Bambu wrote it). */
  edited: boolean;
}

export interface PrepareStartPorts {
  /** This printer's "Purge only when the filament changes" switch. Off until someone turns it on. */
  enabled(): Promise<boolean>;
  /** The spool placed on the printer, as type and colour. */
  loaded(): Promise<Filament | null>;
  /** The filament of the last job Cobblr sent this printer. */
  lastJob(): Promise<Filament | null>;
}

/** The file's one filament, or null when it names none or several. */
export function fileFilament(filename: string, bytes: Uint8Array): Filament | null {
  const m = extractPlateMetadata(filename, Buffer.from(bytes));
  const types = new Set((m.material_by_tool ?? []).filter(Boolean));
  const colors = new Set((m.color_by_tool ?? []).filter(Boolean));
  if (types.size !== 1 || colors.size > 1) return null;
  return { type: [...types][0]!, color: [...colors][0] ?? null };
}

export async function prepareBambuStart(filename: string, bytes: Uint8Array, ports: PrepareStartPorts): Promise<{ bytes: Uint8Array; record: StartPurgeRecord } | null> {
  if (!(await ports.enabled())) return null;
  const full = (reason: string, filament: Filament | null): { bytes: Uint8Array; record: StartPurgeRecord } =>
    ({ bytes, record: { mm: FULL_PURGE_MM, reason, basis: null, filament, edited: false } });
  if (!/\.3mf$/i.test(filename)) return full("full purge: only a sliced .3mf can be adjusted", null);
  const next = fileFilament(filename, bytes);
  const decision = pickPurge({ "loaded-spool": await ports.loaded(), "last-job": await ports.lastJob() }, next);
  if (decision.mm === FULL_PURGE_MM) return { bytes, record: { mm: decision.mm, reason: decision.reason, basis: decision.basis, filament: next, edited: false } };
  const edit = setStartPurgeIn3mf(bytes, decision.mm);
  if (!edit.ok) return full(`full purge: ${edit.why}`, next);
  return { bytes: edit.bytes, record: { mm: decision.mm, reason: decision.reason, basis: decision.basis, filament: next, edited: edit.edited } };
}

/** The filament of the last Bambu job sent to this printer (not this job), from what its record kept. */
export async function lastJobFilament(db: Kysely<DigifabDB>, connectionId: string, deviceId: string, exceptJobId: string): Promise<Filament | null> {
  const row = await db.selectFrom("digifab_jobs").select("start_purge").where("connection_id", "=", connectionId).where("target_device", "=", deviceId)
    .where("id", "!=", exceptJobId).where("start_purge", "is not", null).where("sent_at", "is not", null).orderBy("sent_at", "desc").limit(1).executeTakeFirst();
  const f = row?.start_purge?.filament as Filament | null | undefined;
  return f ?? null;
}

/** The family hook: a Bambu connection's file, with its purge set; any other connection's is left alone. */
export async function prepareBambuStartFile(a: { db: Kysely<DigifabDB>; orgId: string; connectionId: string; deviceId: string; jobId: string; filename: string; bytes: Uint8Array }): Promise<{ bytes: Uint8Array; record: Record<string, unknown> } | null> {
  const conn = await platform().devices.connections().getInternal(a.orgId, a.connectionId);
  if (conn?.type !== "bambu") return null;
  const machine = await machineOfJob(a.db, { linked_machine_id: null, connection_id: a.connectionId, target_device: a.deviceId });
  const r = await prepareBambuStart(a.filename, a.bytes, {
    enabled: () => printerPurgesOnChange(a.db, a.connectionId, a.deviceId),
    loaded: async () => {
      if (!machine) return null;
      const spools = await loadedSpoolsForMachine(a.orgId, machine);
      const one = spools.find((s) => s.slot === "1") ?? (spools.length === 1 ? spools[0] : undefined);
      return one ? { type: one.material, color: one.color } : null;
    },
    lastJob: () => lastJobFilament(a.db, a.connectionId, a.deviceId, a.jobId),
  });
  // Switch off: the file goes out as it is and nothing is recorded.
  return r ? { bytes: r.bytes, record: { ...r.record } } : null;
}
