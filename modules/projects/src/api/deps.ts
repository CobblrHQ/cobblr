// What "blocked" means, in one place. A dependency on another task is open
// while that task is not done or cancelled: read from the blocker itself, so
// completing it by any door (the task page, a wire, the assistant, the generic
// record edit) unblocks, and reopening it blocks again. A dependency on any
// other record is open until something marks it satisfied (the
// set-dep-satisfied wire). The `satisfied` column therefore only ever speaks
// for record dependencies.

import { sql, type Kysely, type RawBuilder, type Selectable } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { ProjectsDB } from "../db.js";
import { assigneeOf, tellTurn } from "./assignee.js";

const CLOSED = ["done", "cancelled"] as const;

/** The number of open blockers of the task whose id is the SQL expression
 *  `taskIdRef` (e.g. `t.id`). */
export function openBlockerCount(taskIdRef: string): RawBuilder<string> {
  return sql<string>`(
    select count(*) from projects_task_dependencies d
    left join projects_tasks b on b.id = d.depends_on_task_id
    where d.task_id = ${sql.ref(taskIdRef)}
      and (
        (d.depends_on_task_id is null and d.satisfied = false)
        or (d.depends_on_task_id is not null and b.id is not null and b.status not in (${sql.join(CLOSED.map((s) => sql.lit(s)))}))
      )
  )`;
}

/** Each dependency of the tasks named, with whether it still holds its task up.
 *  The one place that says a dependency is open: the task page, the list and
 *  the assistant's reads all take it from here. */
async function dependencyRows(db: Kysely<ProjectsDB>, taskIds: readonly string[]) {
  if (taskIds.length === 0) return [];
  const rows = await db
    .selectFrom("projects_task_dependencies as d")
    .leftJoin("projects_tasks as b", "b.id", "d.depends_on_task_id")
    .selectAll("d")
    .select(["b.title as blocker_title", "b.status as blocker_status"])
    .where("d.task_id", "in", [...taskIds])
    .orderBy("d.created_at")
    .execute();
  return rows.map((r) => ({
    ...r,
    open: r.depends_on_task_id
      ? r.blocker_status !== null && !(CLOSED as readonly string[]).includes(r.blocker_status)
      : !r.satisfied,
  }));
}

/** Each dependency of one task, with whether it still holds the task up. */
export function dependenciesOf(db: Kysely<ProjectsDB>, taskId: string) {
  return dependencyRows(db, [taskId]);
}

export interface TaskWait {
  /** The title of the task it waits on, or the name of the record. */
  name: string;
  /** What it waits on: another task, or the kind of record. */
  kind: string;
  open: boolean;
}

/** What each task waits on, by name, open or done, and whether it is ready: no
 *  dependency still open. For a read that names tasks (the assistant's list and
 *  get); a task with no dependencies is ready and waits on nothing. */
export async function waitsOf(orgId: string, db: Kysely<ProjectsDB>, taskIds: readonly string[]): Promise<Map<string, { blocked_by: TaskWait[]; ready: boolean }>> {
  const rows = await dependencyRows(db, taskIds);
  const records = rows.filter((r) => !r.depends_on_task_id && r.target_module && r.target_entity_type && r.target_entity_id);
  const named = records.length
    ? await platform().entities.lookupMany(orgId, records.map((r) => ({ kind: `${r.target_module}:${r.target_entity_type}`, id: r.target_entity_id! })))
    : [];
  const nameOf = new Map(named.map((e) => [`${e.kind}:${e.id}`, e.title]));
  const out = new Map<string, { blocked_by: TaskWait[]; ready: boolean }>(taskIds.map((id) => [id, { blocked_by: [], ready: true }]));
  for (const r of rows) {
    const entry = out.get(r.task_id);
    if (!entry) continue;
    const kind = r.depends_on_task_id ? "projects:task" : `${r.target_module}:${r.target_entity_type}`;
    const name = r.depends_on_task_id ? r.blocker_title ?? "a task that no longer exists" : nameOf.get(`${kind}:${r.target_entity_id}`) ?? `${kind} record`;
    entry.blocked_by.push({ name, kind, open: r.open });
    if (r.open) entry.ready = false;
  }
  return out;
}

/** After blockers changed, announce every task among `taskIds` that no longer
 *  has an open one. Once per task, not once per dependency: a task waiting on
 *  two things is not unblocked by the first. A freed task given to someone is
 *  theirs to start, so they are told it is their turn, and the event says so:
 *  the workspace-wide "unblocked" notice is for work nobody has yet. */
export async function announceUnblocked(
  orgId: string,
  db: Kysely<ProjectsDB>,
  taskIds: readonly string[],
  via: { kind: string; id: string },
  byUserId: string | null = null,
): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const rows = await db
    .selectFrom("projects_tasks as t")
    .leftJoin("projects_projects as p", "p.id", "t.project_id")
    .select(["t.id", "t.title", "t.metadata", "p.name as project_name", openBlockerCount("t.id").as("open")])
    .where("t.id", "in", [...new Set(taskIds)])
    .where("t.status", "not in", [...CLOSED])
    .execute();
  const freed = rows.filter((r) => Number(r.open) === 0);
  const blocker = freed.length && via.kind === "projects:task"
    ? (await db.selectFrom("projects_tasks").select("title").where("id", "=", via.id).executeTakeFirst())?.title ?? null
    : null;
  for (const task of freed) {
    const person = assigneeOf(task.metadata);
    const turn = person ? await tellTurn(orgId, task, person, blocker, byUserId) : "nobody";
    // event-loss-ok: Task and project services write state and release dependencies directly; this optional activity notice may be missed.
    platform().events.emit("projects.task.unblocked", { orgId, taskId: task.id, via, ...(turn === "told" || turn === "own" ? { assigneeTold: true } : {}) });
  }
  return freed.map((r) => r.id);
}

/** A task was completed or cancelled: the tasks that waited on it may be free. */
export async function releaseDependentsOf(orgId: string, db: Kysely<ProjectsDB>, blockerId: string, byUserId: string | null = null): Promise<string[]> {
  const waiting = await db
    .selectFrom("projects_task_dependencies")
    .select("task_id")
    .where("depends_on_task_id", "=", blockerId)
    .execute();
  return announceUnblocked(orgId, db, waiting.map((w) => w.task_id), { kind: "projects:task", id: blockerId }, byUserId);
}

/** Why a new "task waits on task" dependency cannot be recorded, or null when
 *  it can. Both doors (the route and the assistant's action) ask this, so a
 *  loop cannot be made through one that the other refuses: a loop is two tasks
 *  each waiting on the other, and neither can ever start. */
/** Link two tasks, or say why not. The check and the write are held under one lock for the workspace, so two
 *  people linking two tasks to each other at once can't both pass the check. */
export async function addTaskDependency(
  db: Kysely<ProjectsDB>,
  taskId: string,
  dependsOnId: string,
  note: string | null = null,
): Promise<{ refused: string } | { row: Selectable<ProjectsDB["projects_task_dependencies"]> }> {
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext('projects_task_dependencies.depends_on_task_id'))`.execute(trx);
    const refused = await refuseNewTaskDependency(trx, taskId, dependsOnId);
    if (refused) return { refused };
    const row = await trx
      .insertInto("projects_task_dependencies")
      .values({ task_id: taskId, depends_on_task_id: dependsOnId, note })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { row };
  });
}

async function refuseNewTaskDependency(
  db: Kysely<ProjectsDB>,
  taskId: string,
  dependsOnId: string,
): Promise<string | null> {
  if (taskId === dependsOnId) return "A task can't wait on itself.";
  const both = await db.selectFrom("projects_tasks").select("id").where("id", "in", [taskId, dependsOnId]).execute();
  if (!both.some((t) => t.id === taskId)) return `There is no task with id ${taskId}.`;
  if (!both.some((t) => t.id === dependsOnId)) return `There is no task with id ${dependsOnId}.`;
  // Does dependsOn already wait, directly or through others, on taskId?
  const reach = await sql<{ id: string }>`
    with recursive up(id) as (
      select depends_on_task_id from projects_task_dependencies where task_id = ${dependsOnId} and depends_on_task_id is not null
      union
      select d.depends_on_task_id from projects_task_dependencies d join up on d.task_id = up.id where d.depends_on_task_id is not null
    )
    select id from up where id = ${taskId} limit 1`.execute(db);
  if (reach.rows.length > 0) return "That would make a loop: the other task already waits on this one, so neither could ever start.";
  const dup = await db
    .selectFrom("projects_task_dependencies")
    .select("id")
    .where("task_id", "=", taskId)
    .where("depends_on_task_id", "=", dependsOnId)
    .executeTakeFirst();
  if (dup) return "This task already waits on that one.";
  return null;
}
