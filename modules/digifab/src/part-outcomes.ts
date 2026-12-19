// What happened to a print's parts, kept with the job (and its Make): removed, still there, or unknown, with who, when and
// pictures. Apart from the bed: parts recorded as removed never make a bed Clear, and a part outcome is not the good/scrapped verdict.
// A plate with no known part list gets one entry for the whole plate.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";

type Db = Kysely<DigifabDB>;

export type PartOutcome = "removed" | "still_there" | "unknown";
export type PartBy = { kind: "person" | "camera" | "sweep" | "assistant"; userId?: string | null; via?: string | null };
export interface PrintRef { jobId?: string | null; observedPrintId?: string | null }
export interface PartInput { name: string; outcome: PartOutcome }

export interface PartOutcomeRow {
  part_name: string | null;
  whole_plate: boolean;
  outcome: PartOutcome;
  by_kind: PartBy["kind"];
  by_user: string | null;
  via: string | null;
  picture_urls: string[];
  recorded_at: Date;
}

const refWhere = (q: any, ref: PrintRef) => (ref.jobId ? q.where("job_id", "=", ref.jobId) : q.where("observed_print_id", "=", ref.observedPrintId ?? null)); // eslint-disable-line @typescript-eslint/no-explicit-any

/** Has anything been recorded for this print's parts yet? */
export async function printHasPartOutcomes(db: Db, ref: PrintRef): Promise<boolean> {
  if (!ref.jobId && !ref.observedPrintId) return true;
  const r = await refWhere(db.selectFrom("digifab_part_outcomes").select("id"), ref).limit(1).executeTakeFirst();
  return !!r;
}

/** Record what happened to a print's parts. With no part list, one entry covers the whole plate. */
export async function recordPartOutcomes(db: Db, ref: PrintRef & { makeId?: string | null; connectionId?: string | null; deviceId?: string | null }, input: { parts?: PartInput[] | null; wholePlate?: PartOutcome; by: PartBy; pictures?: string[] }): Promise<number> {
  if (!ref.jobId && !ref.observedPrintId) return 0;
  let makeId = ref.makeId ?? null;
  if (!makeId && ref.jobId) makeId = (await db.selectFrom("digifab_jobs").select("make_id").where("id", "=", ref.jobId).executeTakeFirst())?.make_id ?? null;
  const parts = input.parts?.length ? input.parts : null;
  const entries = parts ?? [{ name: "", outcome: input.wholePlate ?? "unknown" } as PartInput];
  await db.insertInto("digifab_part_outcomes").values(entries.map((p) => ({
    job_id: ref.jobId ?? null, observed_print_id: ref.observedPrintId ?? null, make_id: makeId,
    connection_id: ref.connectionId ?? null, remote_device_id: ref.deviceId ?? null,
    part_name: parts ? p.name : null, whole_plate: !parts, outcome: p.outcome,
    by_kind: input.by.kind, by_user: input.by.userId ?? null, via: input.by.via ?? null, picture_urls: JSON.stringify(input.pictures ?? []) as never,
  }))).execute();
  return entries.length;
}

/** The latest word on each part of a print (or on the whole plate). */
export async function partOutcomesOf(db: Db, ref: PrintRef): Promise<PartOutcomeRow[]> {
  if (!ref.jobId && !ref.observedPrintId) return [];
  const rows = await refWhere(db.selectFrom("digifab_part_outcomes").selectAll(), ref).orderBy("recorded_at", "asc").execute() as PartOutcomeRow[];
  const latest = new Map<string, PartOutcomeRow>();
  for (const r of rows) latest.set(r.whole_plate ? "\0plate" : r.part_name ?? "", { ...r, picture_urls: r.picture_urls ?? [] });
  return [...latest.values()];
}

/** The latest word on every part of many prints at once (the floor read), keyed by the print's id. */
export async function partOutcomesForPrints(db: Db, jobIds: string[], observedIds: string[]): Promise<Map<string, PartOutcomeRow[]>> {
  const out = new Map<string, PartOutcomeRow[]>();
  const rows = (jobIds.length || observedIds.length)
    ? await db.selectFrom("digifab_part_outcomes").selectAll()
        .where((eb) => eb.or([...(jobIds.length ? [eb("job_id", "in", jobIds)] : []), ...(observedIds.length ? [eb("observed_print_id", "in", observedIds)] : [])]))
        .orderBy("recorded_at", "asc").execute()
    : [];
  const latest = new Map<string, PartOutcomeRow>();
  for (const r of rows) {
    const ref = (r.job_id ?? r.observed_print_id)!;
    latest.set(`${ref}\0${r.whole_plate ? "\0plate" : r.part_name ?? ""}`, { ...r, picture_urls: r.picture_urls ?? [] } as PartOutcomeRow);
    out.set(ref, []);
  }
  for (const [k, v] of latest) out.get(k.split("\0")[0]!)!.push(v);
  return out;
}
