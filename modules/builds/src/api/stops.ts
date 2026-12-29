import { eventTransaction, keepEvent } from "@cobblr/platform-contract/event-outbox";
// "Stop this job": one service, three doors (these routes, the actions the record bar and the
// assistant run, and platform().blocks for every module that is about to start work), and ONE
// gate that every path which starts work on a job goes through (mayStartWork).

import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { sql, type Kysely } from "kysely";
import { ActionRefusal, platform, type BlockRef, type RecordBlock } from "@cobblr/platform-contract";
import { assertMayGo } from "../on-hold.js";
import { readListPage } from "@cobblr/platform-contract/list-page";
import { actionActed } from "@cobblr/platform-contract/action-result";
import type { BuildsDB } from "../db.js";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { kyselyStopStore } from "../stops-db.js";
import { dayIn, liftStop, stopJob, stopSentence, toStop, type Refused, type Stop, type StopRow } from "../stops.js";
import { asyncHandler, badBody } from "./util.js";

const COLS = ["id", "build_id", "why", "stopped_by", "who_may_lift", "stopped_at", "lifted_at", "lifted_by", "lifted_note"] as const;

type Who = { orgId: string; userId: string | null; admin: boolean };

async function today(orgId: string, now = new Date()): Promise<string> {
  return dayIn((await platform().orgs.get(orgId))?.time_zone, now);
}

async function rows(db: Kysely<BuildsDB>, f: { buildId?: string; buildIds?: readonly string[]; open?: boolean }): Promise<StopRow[]> {
  let q = db.selectFrom("builds_stops").select(COLS).select(sql<string>`to_char(until_date, 'YYYY-MM-DD')`.as("until_date"));
  if (f.buildId) q = q.where("build_id", "=", f.buildId);
  if (f.buildIds) q = q.where("build_id", "in", [...f.buildIds]);
  if (f.open) q = q.where("lifted_at", "is", null);
  return (await q.orderBy("stopped_at", "desc").limit(500).execute()) as unknown as StopRow[];
}

async function namesOf(orgId: string, list: readonly StopRow[]): Promise<Record<string, string>> {
  const ids = [...new Set(list.flatMap((r) => [r.stopped_by, r.lifted_by]).filter((x): x is string => !!x))];
  return ids.length ? platform().accounts.displayNames(orgId, ids) : {};
}

async function view(orgId: string, list: readonly StopRow[]): Promise<Stop[]> {
  const day = await today(orgId);
  const names = await namesOf(orgId, list);
  return list.map((r) => toStop(r, names, day));
}

async function buildExists(db: Kysely<BuildsDB>, id: string): Promise<boolean> {
  return !!(await db.selectFrom("builds_builds").select("id").where("id", "=", id).executeTakeFirst());
}

export const NO_SUCH_JOB: Refused = { ok: false, status: 404, code: "not_found", message: "job not found" };
export type Outcome = { ok: true; stop: Stop; summary: string } | Refused;

async function logged(db: Kysely<BuildsDB>, who: Who, buildId: string, action: string, move: (store: ReturnType<typeof kyselyStopStore>, day: string) => Promise<{ ok: true; stop: StopRow } | Refused>): Promise<Outcome> {
  if (!(await buildExists(db, buildId))) return NO_SUCH_JOB;
  const day = await today(who.orgId);
  const out = await eventTransaction(who.orgId, db, async (trx, log) => {
    const moved = await move(kyselyStopStore(trx as Kysely<BuildsDB>), day);
    if (moved.ok) await log({ orgId: who.orgId, userId: who.userId, action, ref: { module: "builds", entityType: "build", entityId: buildId }, diff: { why: moved.stop.why, until: moved.stop.until_date ?? undefined, who_may_lift: moved.stop.who_may_lift, lifted_note: moved.stop.lifted_note ?? undefined } });
    if (moved.ok) await keepEvent(trx, `builds:${buildId}`, action === "job_stopped" ? "builds.job.stopped" : "builds.job.stop_lifted", { orgId: who.orgId, buildId, stopId: moved.stop.id, ...(action === "job_stopped" ? { why: moved.stop.why } : {}) });
    return moved;
  });
  if (!out.ok) return out;
  const [stop] = await view(who.orgId, [out.stop]);
  return { ok: true, stop: stop!, summary: "" };
}

export async function stop(db: Kysely<BuildsDB>, who: Who, buildId: string, input: { why: unknown; until?: unknown; who_may_lift?: unknown }): Promise<Outcome> {
  const out = await logged(db, who, buildId, "job_stopped", (store, day) => stopJob(store, { buildId, why: input.why, until: input.until, whoMayLift: input.who_may_lift, by: who.userId, today: day, now: new Date() }));
  if (!out.ok) return out;
  return { ...out, summary: `Stopped: ${out.stop.why}. Work on this job cannot be started until it is lifted${out.stop.until ? ` or ${out.stop.until} comes` : ""}.` };
}

export async function lift(db: Kysely<BuildsDB>, who: Who, buildId: string, note?: unknown, stopId?: unknown): Promise<Outcome> {
  const out = await logged(db, who, buildId, "job_stop_lifted", (store, day) => liftStop(store, { buildId, stopId, note, by: who.userId, admin: who.admin, today: day, now: new Date() }));
  if (!out.ok) return out;
  return { ...out, summary: "The stop is lifted. Work on this job can start again." };
}

/** The stop in force on a job and the story so far: its reason is readable by anyone who can read the job. */
export async function readStops(db: Kysely<BuildsDB>, orgId: string, buildId: string): Promise<{ stopped: Stop | null; history: Stop[] } | null> {
  if (!(await buildExists(db, buildId))) return null;
  const all = await view(orgId, await rows(db, { buildId }));
  return { stopped: all.find((s) => s.in_force) ?? null, history: all.filter((s) => !s.in_force) };
}

/** The words of the stop in force on a job, or null: a report on a stopped job is counted (what was made is real) and its answer says so. */
export async function stoppedWords(db: Kysely<BuildsDB>, orgId: string, buildId: string): Promise<string | null> {
  return (await stopsOf(db, orgId, [buildId]))[0]?.sentence ?? null;
}

/** Every job that is stopped now. */
export async function stoppedJobs(db: Kysely<BuildsDB>, orgId: string): Promise<Stop[]> {
  const day = await today(orgId);
  const list = await rows(db, { open: true });
  return (await view(orgId, list)).filter((s) => s.in_force && (!s.until || s.until > day));
}

/** The jobs among `ids` that are stopped, with their words: one query for any number. */
export async function stopsOf(db: Kysely<BuildsDB>, orgId: string, ids: readonly string[]): Promise<Stop[]> {
  if (!ids.length) return [];
  return (await view(orgId, await rows(db, { buildIds: ids, open: true }))).filter((s) => s.in_force);
}

/** The builds side of platform().blocks: a stop on a job stops the start of its work, and nobody goes past it. */
export function registerStopSource(): void {
  platform().blocks.registerSource(
    "job-stopped",
    async (orgId, q) => {
      const ids = [...new Set(q.refs.filter((r) => r.kind === "builds:build").map((r) => r.id))];
      if (!ids.length) return [];
      const db = (q.db ?? (await platform().tenants.getDb(orgId))) as Kysely<BuildsDB>;
      return (await stopsOf(db, orgId, ids)).map((s): RecordBlock => ({
        kind: "stopped",
        source: { kind: "builds:stop", id: s.id },
        on: { kind: "builds:build", id: s.build_id },
        acts: ["start"],
        qty: null,
        lot: null,
        sentence: s.sentence,
        since: s.stopped_at,
        clearedBy: s.who_may_lift_sentence,
        clearAction: "builds:lift-stop",
        clearParams: { note: "" },
        mayOverride: false,
      }));
    },
    { module: "builds" },
  );
}

export interface StartKnowing {
  /** The caller knows a machine it will use has an open problem and goes on anyway: the problem records who did. */
  despite_problem?: boolean;
  userId?: string | null;
}

/** Each stop a caller went past (assertMayGo hands them back) is written on its own record: who said so, and what they did. */
export async function recordWentPast(orgId: string, knew: readonly RecordBlock[], what: string, userId: string | null): Promise<void> {
  for (const k of knew) {
    try {
      const noted = await platform().actions.invoke("machines:note-started-despite-problem", {
        orgId,
        userId,
        entity: { kind: k.on.kind, id: k.on.id },
        args: { what },
        event: { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
      });
      if (!actionActed(noted)) throw new Error("not noted");
    } catch {
      throw new ActionRefusal("The machine has an open problem, and who went on despite that could not be written down, so it was not started. Try again.");
    }
  }
}

/** THE job gate is assertMayGo (../on-hold.ts); this asks it for a start and records any machine problem the caller knowingly went past. */
export async function mayStartWork(orgId: string, jobId: string, o: { resources?: readonly BlockRef[]; db?: unknown; what: string; knowing?: StartKnowing }): Promise<void> {
  const knew = await assertMayGo(orgId, jobId, { act: "start", resources: o.resources, knowing: o.knowing?.despite_problem === true, db: o.db });
  await recordWentPast(orgId, knew, o.what, o.knowing?.userId ?? null);
}

// ── the routes ──

const StopBody = z.object({
  why: z.string().trim().min(1).max(500),
  until: z.string().trim().max(10).nullable().optional(),
  who_may_lift: optionalField(z.enum(["anyone", "admin", "stopper"])),
});
const LiftBody = z.object({ stop_id: optionalField(z.string().uuid()), note: z.string().trim().max(300).nullable().optional() });

function refuse(res: Response, r: Refused) {
  res.status(r.status).json({ error: { code: r.code, message: r.message, ...(r.stop ? { stop_id: r.stop.id } : {}) } });
}

function whoOf(req: Request): Who & { db: Kysely<BuildsDB> } {
  const c = tenantContext(req);
  return { orgId: c.org.id, userId: sessionUser(req)?.id ?? null, admin: roleSatisfies(c.role, ["owner", "admin"]), db: tenantDb(req) };
}

export const stopsRouter: Router = Router({ mergeParams: true });

// Every job that is stopped now, with its words: one read for a floor or a display.
// AI-REACH: exempt — the assistant reads one job's stop with read_record; this is the floor's one-query list of every stopped job.
stopsRouter.get(
  "/stops",
  asyncHandler(async (req, res) => {
    const { orgId, db } = whoOf(req);
    const page = readListPage(req.query);
    const all = await stoppedJobs(db, orgId);
    res.json({ items: all.slice(page.offset, page.offset + page.limit), total: all.length, complete: page.offset + page.limit >= all.length });
  }),
);

// AI-REACH: exempt — read of one job's stop and its story; the assistant reads it through its record read (the job's `stop` field)
stopsRouter.get(
  "/builds/:id/stop",
  asyncHandler(async (req, res) => {
    const { orgId, db } = whoOf(req);
    const out = await readStops(db, orgId, req.params.id!);
    if (!out) return refuse(res, NO_SUCH_JOB);
    res.json(out);
  }),
);

// AI-REACH: action builds:stop-job
// AI-ACTION: builds:stop-job
stopsRouter.post(
  "/builds/:id/stop",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "builds:stop-job"))) return;
    const parsed = StopBody.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error, "Say why the job is stopped.");
    const { db, ...who } = whoOf(req);
    const out = await stop(db, who, req.params.id!, parsed.data);
    if (!out.ok) return refuse(res, out);
    res.status(201).json(out.stop);
  }),
);

// AI-REACH: action builds:lift-stop
// AI-ACTION: builds:lift-stop
stopsRouter.post(
  "/builds/:id/stop/lift",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "builds:lift-stop"))) return;
    const parsed = LiftBody.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error);
    const { db, ...who } = whoOf(req);
    const out = await lift(db, who, req.params.id!, parsed.data.note, parsed.data.stop_id);
    if (!out.ok) return refuse(res, out);
    res.json(out.stop);
  }),
);

void stopSentence;
