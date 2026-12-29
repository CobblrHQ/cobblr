import { eventTransaction, keepEvent } from "@cobblr/platform-contract/event-outbox";
// A machine's problem on the shared machine record: report it, put the
// machine back in use (saying what was done), Undo within 15 minutes. One
// service, three doors: these routes, the actions the assistant and the
// record's action bar run, and (through platform().blocks) every module
// that is about to start work on the machine.

import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { optionalUuid } from "@cobblr/platform-contract/optional-fields";
import { sql, type Kysely } from "kysely";
import { platform, type RecordBlock } from "@cobblr/platform-contract";
import type { MachinesDB } from "../db.js";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { kyselyProblemStore } from "../problems-db.js";
import { problemSentence, putBackInUse, reportProblem, toProblem, undoable, undoPutBack, UNDO_WINDOW_MS, type Problem, type ProblemRow, type Refused } from "../problems.js";
import { asyncHandler, badBody } from "./util.js";

const COLS = ["id", "machine_id", "words", "since", "reported_by", "reported_by_name", "cleared_at", "cleared_by", "what_was_done", "despite", "restored_at", "carried_from"] as const;

async function namesOf(orgId: string, rows: readonly ProblemRow[]): Promise<Record<string, string>> {
  const ids = [...new Set(rows.flatMap((r) => [r.reported_by, r.cleared_by, ...r.despite.map((d) => d.user_id)]).filter((x): x is string => !!x))];
  return ids.length ? platform().accounts.displayNames(orgId, ids) : {};
}

async function view(orgId: string, rows: readonly ProblemRow[]): Promise<Problem[]> {
  const names = await namesOf(orgId, rows);
  const now = new Date();
  return rows.map((r) => toProblem(r, names, now));
}

async function machineExists(db: Kysely<MachinesDB>, id: string): Promise<boolean> {
  return !!(await db.selectFrom("machines_machines").select("id").where("id", "=", id).executeTakeFirst());
}

export const NO_SUCH_MACHINE: Refused = { ok: false, status: 404, code: "not_found", message: "machine not found" };

/** The open problem on each machine in `items`, set on each as `problem` (null when it has none). */
export async function withProblems<T extends { id: string }>(db: Kysely<MachinesDB>, orgId: string, items: readonly T[]): Promise<Array<T & { problem: Problem | null; last_problem: Problem | null }>> {
  const ids = items.map((i) => i.id);
  const now = new Date();
  const openRows = await openProblems(db, ids);
  const open = await view(orgId, openRows);
  const by = new Map(open.map((p) => [p.machine_id, p]));
  const lastRows = [...undoable(await recentlyCleared(db, ids, now), new Set(openRows.map((r) => r.machine_id)), now).values()];
  const last = new Map((await view(orgId, lastRows)).map((p) => [p.machine_id, p]));
  return items.map((i) => ({ ...i, problem: by.get(i.id) ?? null, last_problem: last.get(i.id) ?? null }));
}

/** The problems put back in use inside the Undo window, for any number of machines in one query. */
async function recentlyCleared(db: Kysely<MachinesDB>, machineIds: readonly string[], now: Date): Promise<ProblemRow[]> {
  if (!machineIds.length) return [];
  return (await db.selectFrom("machines_problems").select(COLS).where("machine_id", "in", [...machineIds]).where("cleared_at", ">", new Date(now.getTime() - UNDO_WINDOW_MS)).execute()) as ProblemRow[];
}

/** The open problem on each machine, by machine id. One query for any number of machines. */
export async function openProblems(db: Kysely<MachinesDB>, machineIds: readonly string[]): Promise<ProblemRow[]> {
  if (!machineIds.length) return [];
  return (await db.selectFrom("machines_problems").select(COLS).where("machine_id", "in", [...machineIds]).where("cleared_at", "is", null).execute()) as ProblemRow[];
}

export type Outcome = { ok: true; problem: Problem; summary: string } | Refused;

type Who = { orgId: string; userId: string | null };

async function logged(db: Kysely<MachinesDB>, who: Who, machineId: string, move: (store: ReturnType<typeof kyselyProblemStore>) => ReturnType<typeof reportProblem>, action: string): Promise<Outcome> {
  if (!(await machineExists(db, machineId))) return NO_SUCH_MACHINE;
  const out = await eventTransaction(who.orgId, db, async (trx, log) => {
    const moved = await move(kyselyProblemStore(trx as Kysely<MachinesDB>));
    if (moved.ok) await log({ orgId: who.orgId, userId: who.userId, action, ref: { module: "machines", entityType: "machine", entityId: machineId }, diff: { problem: moved.problem.id, words: moved.problem.words, what_was_done: moved.problem.what_was_done ?? undefined } });
    if (moved.ok && action !== "machine_problem_restored") await keepEvent(trx, `machines:${machineId}`, action === "machine_problem_cleared" ? "machines.problem.cleared" : "machines.problem.reported", { orgId: who.orgId, machineId, problemId: moved.problem.id, words: moved.problem.words });
    return moved;
  });
  if (!out.ok) return out;
  const [problem] = await view(who.orgId, [out.problem]);
  return { ok: true, problem: problem!, summary: "" };
}

export async function report(db: Kysely<MachinesDB>, who: Who, machineId: string, words: unknown): Promise<Outcome> {
  const out = await logged(db, who, machineId, (s) => reportProblem(s, { machineId, words, by: who.userId, now: new Date() }), "machine_problem_reported");
  if (!out.ok) return out;
  return { ...out, summary: `Reported: ${out.problem.words}. New work on this machine is refused until someone puts it back in use.` };
}

export async function putBack(db: Kysely<MachinesDB>, who: Who, machineId: string, whatWasDone: unknown, problemId?: unknown): Promise<Outcome> {
  const out = await logged(db, who, machineId, (s) => putBackInUse(s, { machineId, problemId, whatWasDone, by: who.userId, now: new Date() }), "machine_problem_cleared");
  if (!out.ok) return out;
  return { ...out, summary: `Back in use: ${out.problem.what_was_done}. Undo is offered for 15 minutes.` };
}

export async function restore(db: Kysely<MachinesDB>, who: Who, machineId: string, problemId?: unknown): Promise<Outcome> {
  const out = await logged(db, who, machineId, (s) => undoPutBack(s, { machineId, problemId, now: new Date() }), "machine_problem_restored");
  return out.ok ? { ...out, summary: `The problem is open again, down since ${out.problem.since}.` } : out;
}

/** Everything about one machine's problems: the open one and the story so far. */
export async function readMachineProblems(db: Kysely<MachinesDB>, orgId: string, machineId: string): Promise<{ open: Problem | null; history: Problem[] } | null> {
  if (!(await machineExists(db, machineId))) return null;
  const rows = (await db.selectFrom("machines_problems").select(COLS).where("machine_id", "=", machineId).orderBy("since", "desc").limit(50).execute()) as ProblemRow[];
  const all = await view(orgId, rows);
  return { open: all.find((p) => p.open) ?? null, history: all.filter((p) => !p.open) };
}

/** Someone started work here knowing about the problem: it is written on the problem and on the machine's history. */
export async function noteStartedDespite(db: Kysely<MachinesDB>, who: Who, machineId: string, what: string): Promise<boolean> {
  const store = kyselyProblemStore(db);
  const open = await store.openOf(machineId);
  if (!open) return false;
  const at = new Date().toISOString();
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    await kyselyProblemStore(trx as Kysely<MachinesDB>).addDespite(open.id, { user_id: who.userId, at, what: what.slice(0, 200) });
    await log({ orgId: who.orgId, userId: who.userId, action: "machine_started_despite_problem", ref: { module: "machines", entityType: "machine", entityId: machineId }, diff: { problem: open.id, words: open.words, what: what.slice(0, 200) } });
  });
  return true;
}

/** The machines side of platform().blocks: an open problem stops the start of work on its machine, unless the caller says it knows. */
export function registerMachineDownSource(): void {
  platform().blocks.registerSource(
    "machine-problem",
    async (orgId, q) => {
      const ids = [...new Set(q.refs.map((r) => r.id))];
      const db = (q.db ?? (await platform().tenants.getDb(orgId))) as Kysely<MachinesDB>;
      const rows = await openProblems(db, ids);
      const names = await namesOf(orgId, rows);
      return rows.map((r): RecordBlock => ({
        kind: "machine-down",
        source: { kind: "machines:problem", id: r.id },
        on: q.refs.find((x) => x.id === r.machine_id) ?? { kind: "machines:machine", id: r.machine_id },
        acts: ["start"],
        qty: null,
        lot: null,
        sentence: problemSentence(r, names),
        since: r.since.toISOString(),
        clearedBy: "Anyone who works here, by putting the machine back in use",
        clearAction: "machines:clear-problem",
        clearParams: { what_was_done: "" },
        mayOverride: "said_so",
      }));
    },
    { module: "machines" },
  );
}

const Words = z.object({ words: z.string().trim().min(1).max(500) });
const Done = z.object({ problem_id: optionalUuid(), what_was_done: z.string().trim().min(1).max(500) });

function refuse(res: Response, r: Refused) {
  res.status(r.status).json({ error: { code: r.code, message: r.message, ...(r.problem ? { problem_id: r.problem.id } : {}) } });
}

function ctxOf(req: Request): Who & { db: Kysely<MachinesDB> } {
  return { orgId: tenantContext(req).org.id, userId: sessionUser(req).id, db: tenantDb(req) };
}

export const problemsRouter: Router = Router({ mergeParams: true });

// Every machine in this collection that is down now, with its words and since when: one read for a floor or a display.
// AI-REACH: exempt — the assistant reads one machine's problem with read_record; this is the floor's one-query list of every open problem.
problemsRouter.get(
  "/problems",
  asyncHandler(async (req, res) => {
    const { orgId, db } = ctxOf(req);
    const page = readListPage(req.query);
    const found = await db.selectFrom("machines_problems").select(COLS).select(sql<number>`count(*) over ()`.as(TOTAL_COLUMN)).where("cleared_at", "is", null).orderBy("since", "asc").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(found as unknown as Array<Record<string, unknown>>, page);
    res.json({ ...answer, items: await view(orgId, answer.items as unknown as ProblemRow[]) });
  }),
);

// AI-REACH: exempt — read of one machine's problem story; the assistant reads it through its record read (the machine's `problem` field)
problemsRouter.get(
  "/:id/problem",
  asyncHandler(async (req, res) => {
    const { orgId, db } = ctxOf(req);
    const out = await readMachineProblems(db, orgId, req.params.id!);
    if (!out) return refuse(res, NO_SUCH_MACHINE);
    res.json(out);
  }),
);

// AI-REACH: action machines:report-problem
// AI-ACTION: machines:report-problem
problemsRouter.post(
  "/:id/problem",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "machines:report-problem"))) return;
    const parsed = Words.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error, "Say what is wrong with the machine.");
    const { db, ...who } = ctxOf(req);
    const out = await report(db, who, req.params.id!, parsed.data.words);
    if (!out.ok) return refuse(res, out);
    res.status(201).json(out.problem);
  }),
);

// AI-REACH: action machines:clear-problem
// AI-ACTION: machines:clear-problem
problemsRouter.post(
  "/:id/problem/clear",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "machines:clear-problem"))) return;
    const parsed = Done.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error, "Say what was done, so the next person knows.");
    const { db, ...who } = ctxOf(req);
    const out = await putBack(db, who, req.params.id!, parsed.data.what_was_done, parsed.data.problem_id);
    if (!out.ok) return refuse(res, out);
    res.json(out.problem);
  }),
);

// AI-REACH: action machines:restore-problem
// AI-ACTION: machines:restore-problem
problemsRouter.post(
  "/:id/problem/restore",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "machines:restore-problem"))) return;
    const { db, ...who } = ctxOf(req);
    const parsed = z.object({ problem_id: optionalUuid() }).safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error);
    const out = await restore(db, who, req.params.id!, parsed.data.problem_id);
    if (!out.ok) return refuse(res, out);
    res.json(out.problem);
  }),
);
