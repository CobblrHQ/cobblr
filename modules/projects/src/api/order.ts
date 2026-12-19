// The order of a project's tasks: one writer for the page's arrows and for
// projects:move-task, so a task moved by asking lands where the list shows it.

import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import { z } from "zod";
import type { ProjectsDB } from "../db.js";

/** A project's task ids in the order the list shows them. */
export async function taskOrder(db: Kysely<ProjectsDB>, projectId: string): Promise<string[]> {
  const rows = await db
    .selectFrom("projects_tasks")
    .select("id")
    .where("project_id", "=", projectId)
    .orderBy("order_within", "asc")
    .orderBy("created_at", "desc")
    .execute();
  return rows.map((r) => r.id);
}

/** Number the tasks 0, 1, 2 … in the order given, inside whatever transaction the caller holds. */
export async function numberTasks(db: Kysely<ProjectsDB>, ids: readonly string[]): Promise<void> {
  for (const [i, id] of ids.entries()) {
    await db.updateTable("projects_tasks").set({ order_within: i }).where("id", "=", id).execute();
  }
}

/** Put the named tasks first, in that order; the ones not named keep their
 *  places after them. Returns the ids that are not in the project, if any,
 *  and writes nothing then. */
export async function writeTaskOrder(db: Kysely<ProjectsDB>, projectId: string, ids: string[]): Promise<string[]> {
  const own = await taskOrder(db, projectId);
  const inProject = new Set(own);
  const stray = ids.filter((id) => !inProject.has(id));
  if (stray.length > 0) return stray;
  const named = new Set(ids);
  const rest = own.filter((id) => !named.has(id));
  await db.transaction().execute((trx) => numberTasks(trx, [...ids, ...rest]));
  return [];
}

/** Where a task made in a project's list goes: first (the top, where a new task
 *  has always gone), last, or its place counting from 1, as projects:move-task
 *  takes it. */
export const TaskPosition = z.union([z.enum(["first", "last"]), z.number().int().min(1)]);
export type TaskPosition = z.infer<typeof TaskPosition>;

/** Put a task just made in `projectId` where it was asked to go, inside the
 *  caller's transaction. "first" is the plain create: the task is already on top. */
export async function placeNewTask(db: Kysely<ProjectsDB>, projectId: string, taskId: string, position: TaskPosition): Promise<void> {
  if (position === "first") return;
  const others = (await taskOrder(db, projectId)).filter((id) => id !== taskId);
  const at = position === "last" ? others.length : Math.min(position - 1, others.length);
  others.splice(at, 0, taskId);
  await numberTasks(db, others);
}

const MOVES = ["first", "last", "up", "down"] as const;

const NOT_IN_A_PROJECT = "This task is not in a project, so it has no list to move in.";

export function registerOrderHandlers(): void {
  // Off on a task with no project, with the sentence the move refuses with.
  platform().actions.registerRecordCheck("projects:move-task", async ({ orgId, entity }) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<ProjectsDB>;
    const row = await db.selectFrom("projects_tasks").select(["project_id"]).where("id", "=", entity.id).executeTakeFirst();
    return row && !row.project_id ? NOT_IN_A_PROJECT : null;
  });
  platform().actions.registerHandler("projects.move-task", async (ctx) => {
    const task = requireActionEntity(ctx);
    const args = (ctx.args ?? {}) as Record<string, unknown>;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ProjectsDB>;
    const row = await db.selectFrom("projects_tasks").select(["project_id"]).where("id", "=", task.id).executeTakeFirst();
    if (!row) return { ok: false, error: `no task with id ${task.id}` };
    const projectId = row.project_id;
    if (!projectId) return { ok: false, error: NOT_IN_A_PROJECT };
    const ids = await taskOrder(db, projectId);
    const from = ids.indexOf(task.id);
    const to = typeof args.to === "string" ? args.to : "";
    const position = Number(args.position);
    let at: number;
    if ((MOVES as readonly string[]).includes(to)) {
      at = to === "first" ? 0 : to === "last" ? ids.length - 1 : to === "up" ? from - 1 : from + 1;
    } else if (Number.isInteger(position) && position >= 1) {
      at = position - 1;
    } else {
      return { ok: false, error: "Say where: to is first, last, up or down, or position is its place in the list counting from 1." };
    }
    at = Math.max(0, Math.min(ids.length - 1, at));
    ids.splice(from, 1);
    ids.splice(at, 0, task.id);
    await writeTaskOrder(db, projectId, ids);
    return { ok: true, result: { position: at + 1, of: ids.length }, was: { task_id: task.id, position: from + 1 } };
  });

  platform().actions.registerUndo("projects.move-task", (result) => {
    const w = result as { ok?: unknown; was?: { task_id?: unknown; position?: unknown } } | null;
    if (w?.ok !== true || typeof w.was?.task_id !== "string" || typeof w.was.position !== "number") return null;
    return { action_id: "projects:move-task", args: { position: w.was.position }, entity_kind: "projects:task", entity_id: w.was.task_id };
  });
}
