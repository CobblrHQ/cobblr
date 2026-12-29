import { optionalText } from "@cobblr/platform-contract/optional-fields";
import { workerSession, workerSessionMatches } from "@cobblr/platform-contract/worker-session";
// Clocking in and out, admin corrections, and the time operations took.
import { platform } from "@cobblr/platform-contract";
import { sql } from "kysely";
import { byName } from "@cobblr/platform-contract/name-order";
import { z } from "zod";
import { Credentials, syncWorkerNames, workerByCredentials, type WorkerRow } from "./workers.js";
import {
  blankAsAbsent, done, read, refuse, text, timeWords, uuid, workspaceZone,
  type Actor, type Db, type Outcome,
} from "./shared.js";

export const ClockInput = Credentials.extend({
  worker_id: blankAsAbsent(uuid.optional()),
  worker_session: optionalText(2048),
  pay_code_id: blankAsAbsent(uuid.optional()),
  source: blankAsAbsent(z.enum(["station", "phone", "admin"]).optional()),
  note: blankAsAbsent(z.string().trim().max(500).optional()),
});

async function whoIsClocking(db: Db, input: z.output<typeof ClockInput>, orgId: string, actor: Actor): Promise<{ worker: WorkerRow } | { refusal: Outcome<never> }> {
  if (!input.worker_id) return workerByCredentials(db, input);
  const worker = await db.selectFrom("workforce_workers").selectAll().where("id", "=", input.worker_id).executeTakeFirst();
  if (!worker) return { refusal: refuse("Worker not found.", 404) };
  if (!worker.active) return { refusal: refuse(`${worker.name} is not an active worker.`) };
  const credential = input.badge || input.employee_no ? await workerByCredentials(db, input) : null;
  const permitted = actor.admin || worker.user_id === actor.userId && !!actor.userId
    || workerSessionMatches(input.worker_session, orgId, actor.userId, worker.id)
    || credential && "worker" in credential && credential.worker.id === worker.id
    || actor.userId && await platform().auth.userMayRun({ orgId, userId: actor.userId, actionId: "workforce:correct-clock" });
  if (!permitted) return { refusal: refuse("Sign in as this worker, or scan their badge or give their number and PIN.", 403) };
  return { worker };
}

export async function clockIn(db: Db, orgId: string, input: unknown, actor: Actor) {
  await syncWorkerNames(db, orgId);
  const r = read(ClockInput, input);
  if ("refusal" in r) return r.refusal;
  const who = await whoIsClocking(db, r.value, orgId, actor);
  if ("refusal" in who) return who.refusal;
  const w = who.worker;
  const asked = r.value.source === "admin" && !actor.admin ? undefined : r.value.source;
  const source = asked ?? (actor.userId && w.user_id === actor.userId ? "phone" : actor.admin && r.value.worker_id ? "admin" : "station");
  const shift = w.shift_id ? await db.selectFrom("workforce_shifts").select("unpaid_break_minutes").where("id", "=", w.shift_id).executeTakeFirst() : null;
  // The partial unique index decides: two presses at once make one entry.
  const row = await db.insertInto("workforce_clock_entries")
    .values({ worker_id: w.id, unpaid_break_minutes: shift?.unpaid_break_minutes ?? 0, pay_code_id: r.value.pay_code_id ?? w.default_pay_code_id, source, note: r.value.note ?? null })
    .onConflict((oc) => oc.column("worker_id").where("clocked_out_at", "is", null).doNothing())
    .returning(["id", "clocked_in_at"]).executeTakeFirst();
  const zone = await workspaceZone(orgId);
  if (!row) {
    const open = await db.selectFrom("workforce_clock_entries").select("clocked_in_at").where("worker_id", "=", w.id).where("clocked_out_at", "is", null).executeTakeFirst();
    return refuse(open ? `${w.name} is already clocked in, since ${timeWords(open.clocked_in_at, zone)}.` : `${w.name} was just clocked in. Try again.`, 409);
  }
  return done({ entry_id: row.id, worker_id: w.id, clocked_in_at: row.clocked_in_at }, `${w.name} clocked in at ${timeWords(row.clocked_in_at, zone)}.`);
}

interface Stopped { job_no: string; operation: string; minutes: number }

/** Floor timers belong to the person's time on the clock: when they go off it, theirs stop at that moment.
 *  Asks the floor module when it is on; a floor that cannot be asked is said, never skipped silently. */
async function stopFloorTimers(orgId: string, workerId: string, at: Date): Promise<{ stopped: Stopped[]; unchecked: string | null }> {
  try {
    const r = (await platform().actions.invoke("builds:stop-worker-timers", {
      orgId, userId: null, scope: "workspace",
      event: { name: null, payload: {}, actor: { user_id: null, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
      args: { worker_id: workerId, worker_session: workerSession(orgId, null, workerId), at: at.toISOString() },
    })) as { ok?: boolean; error?: string; data?: { stopped?: Stopped[] } } | null;
    if (!r) return { stopped: [], unchecked: null };
    if (r.ok === false) return { stopped: [], unchecked: r.error ?? "the floor did not answer" };
    return { stopped: r.data?.stopped ?? [], unchecked: null };
  } catch (e) {
    return { stopped: [], unchecked: e instanceof Error ? e.message : String(e) };
  }
}

export async function clockOut(db: Db, orgId: string, input: unknown, actor: Actor = { userId: null, admin: false }) {
  await syncWorkerNames(db, orgId);
  const r = read(ClockInput, input);
  if ("refusal" in r) return r.refusal;
  const who = await whoIsClocking(db, r.value, orgId, actor);
  if ("refusal" in who) return who.refusal;
  const w = who.worker;
  const row = await db.updateTable("workforce_clock_entries").set({ clocked_out_at: sql<Date>`greatest(now(), clocked_in_at)` })
    .where("worker_id", "=", w.id).where("clocked_out_at", "is", null)
    .returning(["id", "clocked_in_at", "clocked_out_at"]).executeTakeFirst();
  if (!row) return refuse(`${w.name} is not clocked in.`, 409);
  const zone = await workspaceZone(orgId);
  const floor = await stopFloorTimers(orgId, w.id, row.clocked_out_at!);
  const said = floor.stopped.length ? ` Stopped ${floor.stopped.map((s) => `${s.operation} on ${s.job_no}`).join(", ")}.` : floor.unchecked ? ` The floor timers could not be stopped: ${floor.unchecked}` : "";
  return done({ entry_id: row.id, worker_id: w.id, clocked_in_at: row.clocked_in_at, clocked_out_at: row.clocked_out_at, stopped_timers: floor.stopped }, `${w.name} clocked out at ${timeWords(row.clocked_out_at!, zone)}.${said}`);
}

const instant = blankAsAbsent(z.string().datetime({ offset: true, message: "Give a time as an ISO date and time with its offset." }).optional());
export const CorrectClock = z.object({
  entry_id: uuid,
  clocked_in_at: instant,
  clocked_out_at: instant,
  pay_code_id: blankAsAbsent(uuid.optional()),
  reason: text(500),
});

/** How far ahead of the server a typed time may be before it is a mistake. */
const CLOCK_SKEW_MS = 5 * 60_000;

export async function correctClock(db: Db, orgId: string, input: unknown, actor: Actor) {
  const r = read(CorrectClock, input);
  if ("refusal" in r) return r.refusal;
  const c = r.value;
  return platform().activity.transaction(orgId, db, async (trx, log) => {
    const before = await trx.selectFrom("workforce_clock_entries").selectAll().where("id", "=", c.entry_id).forUpdate().executeTakeFirst();
    if (!before) return refuse("That clock entry is gone.", 404);
    const inAt = c.clocked_in_at ? new Date(c.clocked_in_at) : before.clocked_in_at;
    const outAt = c.clocked_out_at ? new Date(c.clocked_out_at) : before.clocked_out_at;
    if (outAt && outAt < inAt) return refuse("The clock out time is before the clock in time.");
    if ([inAt, outAt].some((t) => t && t.getTime() > Date.now() + CLOCK_SKEW_MS)) return refuse("A clock time cannot be in the future.");
    const overlap = await trx.selectFrom("workforce_clock_entries").select("id")
      .where("worker_id", "=", before.worker_id).where("id", "!=", before.id)
      .where(sql<boolean>`clocked_in_at < coalesce(${outAt}::timestamptz, 'infinity') and coalesce(clocked_out_at, 'infinity') > ${inAt}::timestamptz`)
      .executeTakeFirst();
    if (overlap) return refuse("Those times overlap another entry for this worker.");
    const after = await trx.updateTable("workforce_clock_entries")
      .set({ clocked_in_at: inAt, clocked_out_at: outAt, pay_code_id: c.pay_code_id ?? before.pay_code_id, edited_by: actor.userId, edited_at: new Date() })
      .where("id", "=", before.id).returningAll().executeTakeFirstOrThrow();
    await trx.insertInto("workforce_clock_changes").values({
      entry_id: before.id, worker_id: before.worker_id, reason: c.reason, changed_by: actor.userId,
      before: JSON.stringify(before), after: JSON.stringify(after),
    }).execute();
    await log({ orgId, userId: actor.userId, action: "clock_entry_corrected", ref: { module: "workforce", entityType: "worker", entityId: before.worker_id }, diff: { reason: c.reason } });
    return done({ entry_id: after.id }, "Corrected the clock entry.");
  });
}

// ── operation time ─────────────────────────────────────────────────────────
export const OperationTime = z.object({
  eventKey: z.string().min(1),
  workerId: uuid,
  jobId: z.string().nullish(),
  jobNo: z.coerce.string().nullish(),
  operationId: z.string().nullish(),
  operationName: z.string().nullish(),
  kind: z.string().nullish(),
  minutes: z.coerce.number().min(0),
  endedAt: z.string().datetime({ offset: true }).nullish(),
});

/** Keeps one row per event, however often the event is delivered. An event
 *  that names no worker or has no key of its own is not somebody's time. */
export async function recordOperationTime(db: Db, payload: unknown): Promise<{ recorded: boolean; why?: string }> {
  const parsed = OperationTime.safeParse(payload);
  if (!parsed.success) return { recorded: false, why: "no worker, event key or minutes on this event" };
  const e = parsed.data;
  const worker = await db.selectFrom("workforce_workers").select("id").where("id", "=", e.workerId).executeTakeFirst();
  if (!worker) return { recorded: false, why: "no such worker" };
  const row = await db.insertInto("workforce_operation_time")
    .values({
      worker_id: e.workerId, source_event_id: e.eventKey, job_id: e.jobId ?? null, job_no: e.jobNo ?? null,
      operation_id: e.operationId ?? null, operation_name: e.operationName ?? null, kind: e.kind ?? null,
      minutes: String(e.minutes), ended_at: e.endedAt ? new Date(e.endedAt) : new Date(),
    })
    .onConflict((oc) => oc.column("source_event_id").doNothing())
    .returning("id").executeTakeFirst();
  return row ? { recorded: true } : { recorded: false, why: "already recorded" };
}

// ── who is in ──────────────────────────────────────────────────────────────
/** A shift open longer than this was forgotten, not worked. */
const STALE_SHIFT_HOURS = 16;

type RunningNow = { worker_id: string; job_no: string; operation: string };

/** What each person has running at the floor right now, asked of builds; nothing when builds is not there or does not answer. */
async function runningNow(orgId: string): Promise<Map<string, RunningNow[]>> {
  const by = new Map<string, RunningNow[]>();
  try {
    const r = (await platform().actions.invoke("builds:running-steps", {
      orgId, userId: null, scope: "workspace",
      event: { name: null, payload: {}, actor: { user_id: null, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
      args: {},
    })) as { ok?: boolean; data?: { running?: RunningNow[] } } | null;
    for (const x of r?.ok === false ? [] : r?.data?.running ?? []) by.set(x.worker_id, [...(by.get(x.worker_id) ?? []), x]);
  } catch {
    /* the floor did not answer: the finished work still names the last step */
  }
  return by;
}

export async function whoIsIn(db: Db, orgId: string, only?: { person_id?: string | null }) {
  await syncWorkerNames(db, orgId);
  const zone = await workspaceZone(orgId);
  const workers = await db.selectFrom("workforce_workers as w")
    .leftJoin("workforce_crews as c", "c.id", "w.crew_id")
    .leftJoin("workforce_clock_entries as e", (j) => j.onRef("e.worker_id", "=", "w.id").on("e.clocked_out_at", "is", null))
    .select(["w.id", "w.name", "w.person_id", "w.active", "c.name as crew", "e.clocked_in_at"])
    .where((eb) => eb.or([eb("w.active", "=", true), eb("e.id", "is not", null)]))
    .$if(!!only?.person_id, (q) => q.where("w.person_id", "=", only!.person_id!))
    .orderBy(byName("w.name")).orderBy("w.id").execute();
  const running = await runningNow(orgId);
  const items = await Promise.all(workers.map(async (w) => {
    const last = w.clocked_in_at
      ? await db.selectFrom("workforce_operation_time").select(["operation_name", "job_no"])
          .where("worker_id", "=", w.id).where("ended_at", ">=", w.clocked_in_at).orderBy("ended_at", "desc").limit(1).executeTakeFirst()
      : undefined;
    const stale = !!w.clocked_in_at && Date.now() - w.clocked_in_at.getTime() > STALE_SHIFT_HOURS * 3_600_000;
    return {
      worker_id: w.id, person_id: w.person_id, worker: w.name, crew: w.crew, clocked_in_at: w.clocked_in_at ?? null,
      in_now: !!w.clocked_in_at && !stale, never_clocked_out: stale,
      says: stale ? `${w.name} clocked in ${timeWords(w.clocked_in_at!, zone)} and never clocked out. Not counted as in; correct the clock entry.` : null,
      on: (running.get(w.id) ?? []).length
        ? running.get(w.id)!.map((x) => [x.operation, x.job_no ? `job ${x.job_no}` : null].filter(Boolean).join(", ")).join("; ")
        : last ? [last.operation_name, last.job_no ? `job ${last.job_no}` : null].filter(Boolean).join(", ") : null,
      running: (running.get(w.id) ?? []).map((x) => ({ operation: x.operation, job_no: x.job_no })),
    };
  }));
  return { items };
}
