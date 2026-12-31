// The bed, by hand: a person marks it clear, turns the removal switch on or off, runs "clear this bed", or says what happened to a
// print's parts. One set of functions behind the fleet routes and the assistant's actions (digifab:mark-bed-clear,
// digifab:set-bed-removal, digifab:clear-this-bed, digifab:record-part-outcomes), so they cannot say different things.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { personMarksBedClear } from "../bed-person.js";
import { clearThisBed } from "../bed-clear-procedure.js";
import { readBed, setRemovalSwitch, type BedKey } from "../bed-state.js";
import { bedPayload } from "../bed-read.js";
import { partOutcomesOf, recordPartOutcomes, type PartInput, type PartOutcome } from "../part-outcomes.js";
import { buildDriverById } from "../jobs-core.js";
import { liveStateOf } from "../start-answer.js";

/** The printer's own state read now, for a person's word that a bed that still reads Printing is clear. */
export const freshReadingOf = (db: Kysely<DigifabDB>, orgId: string, key: BedKey) => () => liveStateOf(db, orgId, key.connectionId, key.deviceId);

type Db = Kysely<DigifabDB>;
type Result = { ok: true; summary: string; data?: unknown } | { ok: false; error: string; code?: string };
export interface Who { userId: string | null; byAssistant?: boolean; via?: string | null; screen?: string | null; fresh?: () => Promise<string | null> }

const OUTCOMES: readonly string[] = ["removed", "still_there", "unknown"];

export async function markBedClear(db: Db, key: BedKey, who: Who, pictures?: string[]): Promise<Result> {
  const r = await personMarksBedClear(db, key, { ...who, pictures });
  if (!r.ok) return { ok: false, error: r.message, code: r.code };
  return { ok: true, summary: r.applied ? "The bed is marked clear." : "The bed was already clear.", data: { state: r.state } };
}

export async function setBedRemoval(db: Db, key: BedKey, enabled: boolean, who: Who): Promise<Result> {
  if (enabled && who.byAssistant) return { ok: false, error: "Only a person in the app turns a printer's removal switch on. It lets the printer move its own parts off the bed.", code: "person_in_app_required" };
  if (enabled && !who.userId) return { ok: false, error: "Only a person in the app turns a printer's removal switch on.", code: "person_in_app_required" };
  await setRemovalSwitch(db, key, enabled, who.userId);
  return { ok: true, summary: enabled ? "The removal switch is on: this printer clears its own bed after a print." : "The removal switch is off: this printer's bed waits for a person.", data: { removal_enabled: enabled } };
}

export async function runClearThisBed(db: Db, orgId: string, key: BedKey): Promise<Result> {
  const driver = await buildDriverById(db, orgId, key.connectionId).catch(() => null);
  const out = await clearThisBed(db, key, driver);
  return out.ran ? { ok: true, summary: out.message, data: { result: out.result } } : { ok: false, error: out.message, code: out.code };
}

export async function recordPartsFor(db: Db, key: BedKey, input: { jobId?: string | null; parts?: unknown; outcome?: unknown; pictures?: string[] }, who: Who): Promise<Result> {
  const bed = await readBed(db, key);
  const jobId = input.jobId ?? (bed.print_kind === "job" ? bed.print_ref : null);
  const observedPrintId = input.jobId ? null : bed.print_kind === "observed" ? bed.print_ref : null;
  if (!jobId && !observedPrintId) return { ok: false, error: "There is no print on record for this printer to say anything about." };
  const outcome = typeof input.outcome === "string" ? input.outcome : "";
  const parts = Array.isArray(input.parts) ? input.parts.filter((p): p is PartInput => !!p && typeof p === "object" && typeof (p as PartInput).name === "string" && OUTCOMES.includes((p as PartInput).outcome)) : [];
  if (!parts.length && !OUTCOMES.includes(outcome)) return { ok: false, error: "Say what happened: removed, still_there or unknown, for the whole plate or for each named part." };
  const n = await recordPartOutcomes(db, { jobId, observedPrintId, connectionId: key.connectionId, deviceId: key.deviceId }, {
    parts, wholePlate: outcome as PartOutcome, by: { kind: who.byAssistant ? "assistant" : "person", userId: who.userId, via: who.byAssistant ? who.via ?? "assistant" : null }, pictures: input.pictures,
  });
  return { ok: true, summary: `Recorded ${n} part ${n === 1 ? "entry" : "entries"}. The bed's state did not change: only marking the bed clear does that.`, data: { parts: await partOutcomesOf(db, { jobId, observedPrintId }) } };
}

export async function readBedFor(db: Db, key: BedKey) {
  const bed = await readBed(db, key);
  const ref = { jobId: bed.print_kind === "job" ? bed.print_ref : null, observedPrintId: bed.print_kind === "observed" ? bed.print_ref : null };
  return bedPayload(bed, await partOutcomesOf(db, ref));
}

export const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
export function keyOf(args: Record<string, unknown> | undefined): BedKey | null {
  const c = text(args?.connection_id), d = text(args?.device_id);
  return c && d ? { connectionId: c, deviceId: d } : null;
}
export const WHICH = { ok: false as const, error: "Say which printer: its connection and device, as read_fabrication_floor lists them." };
export const bedDb = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Db;
