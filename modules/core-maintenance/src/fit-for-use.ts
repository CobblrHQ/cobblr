// "May this gauge be used?" One answer, for every module that asks.
//
// A schedule marked required for use (a calibration, a cutter's life) stops its
// record when it was never done, is past due, or last came out as a fail. The
// panel, the fit-for-use action and platform().blocks all read it here.

import { byName } from "@cobblr/platform-contract/name-order";
import { ActionRefusal, platform } from "@cobblr/platform-contract";
import { dayLabel, dayStoredAt } from "@cobblr/platform-contract/day";
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import type { CoreMaintenanceDB } from "./db.js";
import { neverDone } from "./schedule.js";
import { dueOf, kindOf, serviceTimeZone, type ScheduleRow } from "./schedules-store.js";

type Db = Kysely<CoreMaintenanceDB>;

export type FitState = "ok" | "never" | "failed" | "overdue";

export interface Fitness {
  state: FitState;
  /** Why it must not be used; null when it may be. */
  sentence: string | null;
}

export interface LastResult {
  result: "passed" | "failed";
  performed_at: Date;
}

/** Each schedule's latest recorded result. Two on one day go by which was
 *  written down last: a bare day is stored at noon, a tap at its instant. */
export async function lastResults(db: Db, scheduleIds: readonly string[]): Promise<Map<string, LastResult>> {
  const out = new Map<string, LastResult>();
  if (!scheduleIds.length) return out;
  const rows = await db
    .selectFrom("core_maintenance_entries")
    .distinctOn("schedule_id")
    .select(["schedule_id", "result", "performed_at"])
    .where("schedule_id", "in", [...scheduleIds])
    .where("performed_at", "is not", null)
    .where("result", "is not", null)
    .orderBy("schedule_id")
    .orderBy(sql`(performed_at at time zone 'UTC')::date desc`)
    .orderBy(sql`result_at desc nulls last`)
    .execute();
  for (const r of rows) out.set(r.schedule_id!, { result: r.result!, performed_at: r.performed_at! });
  return out;
}

/** Null for a schedule that does not decide whether its record may be used. */
export function fitnessOf(s: Pick<ScheduleRow, "required_for_use" | "ended_at" | "anchor" | "last_done_at" | "name">, due: { state: string; reason: string }, last: LastResult | undefined, timeZone: string | null): Fitness | null {
  if (!s.required_for_use || s.ended_at) return null;
  if (last?.result === "failed") return { state: "failed", sentence: `${s.name} failed on ${dayLabel(dayStoredAt(last.performed_at, timeZone))}. It has to pass before this is used again.` };
  if (neverDone(s)) return { state: "never", sentence: `${s.name} has not been recorded yet, and this is not to be used without it.` };
  if (due.state === "overdue") return { state: "overdue", sentence: `${s.name} is ${due.reason}.` };
  return { state: "ok", sentence: null };
}

export interface RecordFitness extends Fitness {
  kind: string;
  id: string;
  schedule_id: string;
  schedule: string;
  last_done_at: Date | null;
  next_due_at: Date | null;
}

/** Every required schedule of these records, or of the whole workspace. By the
 *  record's id alone: one gauge is reached as its base kind from one screen and
 *  as its collection's kind from another. */
export async function fitness(db: Db, orgId: string, ids: readonly string[] | null, now = new Date()): Promise<RecordFitness[]> {
  if (ids && !ids.length) return [];
  let q = db.selectFrom("core_maintenance_schedules").selectAll().where("required_for_use", "=", true).where("ended_at", "is", null);
  if (ids) q = q.where("entity_id", "in", [...new Set(ids)]);
  const rows = await q.orderBy(byName("name")).orderBy("id").execute();
  if (!rows.length) return [];
  const [results, zone] = [await lastResults(db, rows.map((s) => s.id)), await serviceTimeZone(orgId)];
  return platform().db.fanOut(orgId, rows, async (s) => {
    const due = await dueOf(orgId, s, now);
    const fit = fitnessOf(s, due, results.get(s.id), zone)!;
    return { ...fit, kind: kindOf(s), id: s.entity_id, schedule_id: s.id, schedule: s.name, last_done_at: s.last_done_at, next_due_at: due.next_due_at };
  });
}

const Asked = z.object({
  records: z.array(z.object({ kind: z.string().min(1).max(160), id: z.string().uuid() })).max(200).nullish(),
});

export function registerFitForUseAction(): void {
  platform().actions.registerHandler("core-maintenance.fit-for-use", async (ctx) => {
    const args = (ctx.args ?? {}) as Record<string, unknown>;
    let records = args.records;
    if (typeof records === "string") {
      try { records = records.trim() ? JSON.parse(records) : null; } catch { throw new ActionRefusal("Give the records as a list of kind and id."); }
    }
    const asked = Asked.safeParse({ records });
    if (!asked.success) throw new ActionRefusal("Give the records as a list of kind and id.");
    const db = (await platform().tenants.getDb(ctx.orgId)) as Db;
    const found = await fitness(db, ctx.orgId, asked.data.records?.map((r) => r.id) ?? null);
    const titles = new Map((await platform().entities.lookupMany(ctx.orgId, found.map((f) => ({ kind: f.kind, id: f.id })))).map((e) => [e.id, e.title]));
    const items = found.map((f) => ({ ...f, title: titles.get(f.id) ?? null }));
    const stopped = items.filter((f) => f.state !== "ok");
    return { ok: true, data: { fit: stopped.length === 0, items, stopped }, summary: stopped.length ? stopped.map((f) => `${f.title ?? "A record"}: ${f.sentence}`).join(" ") : "Nothing is stopped from use." };
  });
}

interface MeasureQuery {
  act?: string;
  refs: readonly { kind: string; id: string }[];
  db?: unknown;
}

/** What platform().blocks reads: a gauge out of calibration stops `measure`. */
export async function measureBlocks(orgId: string, q: MeasureQuery) {
  if (q.act && q.act !== "measure") return [];
  const db = (q.db ?? (await platform().tenants.getDb(orgId))) as Db;
  return (await fitness(db, orgId, q.refs.map((r) => r.id)))
    .filter((f) => f.state !== "ok")
    .map((f) => {
      const on = q.refs.find((r) => r.id === f.id)!;
      return { kind: "not-fit-for-use", source: { kind: "core-maintenance:schedule", id: f.schedule_id }, on, acts: ["measure"] as const, qty: null, lot: null, sentence: f.sentence!, since: null, clearedBy: "Someone allowed to record the required maintenance.", mayOverride: false as const };
    });
}

/** Answers platform().blocks where the kernel has it. It arrives with the
 *  quality module; until then a caller asks the fit-for-use action.
 *  DONE WHEN: PlatformBlocks is in the contract; then register it plainly. */
export function registerMeasureBlocks(): void {
  const host = platform() as unknown as { blocks?: { registerSource(id: string, source: typeof measureBlocks, owner: { module: string }): void } };
  host.blocks?.registerSource("core-maintenance:fit-for-use", measureBlocks, { module: "core-maintenance" });
}
