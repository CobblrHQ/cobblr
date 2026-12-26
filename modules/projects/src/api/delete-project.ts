import { z } from "zod";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { platform } from "@cobblr/platform-contract";
// Deleting a project, and what happens to its open tasks (#10048). One writer
// for the route and the assistant's action, so they cannot come to differ.
import { sql, type Kysely } from "kysely";
import type { ProjectsDB } from "../db.js";

export type TaskChoice = "delete" | "keep";
export const TaskChoiceSchema = optionalField(z.enum(["delete", "keep"])).transform((choice) => choice ?? undefined);

/** Tasks that are somebody's work still to do: not done, not cancelled. */
export async function openTasksOf(db: Kysely<ProjectsDB>, projectId: string): Promise<number> {
  const row = await db
    .selectFrom("projects_tasks")
    .select(sql<string>`count(*)`.as("n"))
    .where("project_id", "=", projectId)
    .where("status", "not in", ["done", "cancelled"])
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}

/** What a refusal says: the count, and the two ways forward. */
export function chooseSaid(open: number, how: string): string {
  const them = open === 1 ? "it" : "them";
  return `This project has ${open} open ${open === 1 ? "task" : "tasks"}. Choose whether to delete ${them} with the project or keep ${them} in the task list (${how}).`;
}

/** Delete the project; its tasks go with it or stay, marked as left behind. */
export async function deleteProjectRow(db: Kysely<ProjectsDB>, project: { id: string; instance: string }, tasks: TaskChoice | undefined): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const current = await trx.selectFrom("projects_projects").select("id").where("id", "=", project.id).where("instance", "=", project.instance).forUpdate().executeTakeFirst();
    if (!current) return;
    const open = await openTasksOf(trx, project.id);
    if (open > 0 && !tasks) throw Object.assign(new Error(chooseSaid(open, "tasks=delete or tasks=keep")), { status: 409, code: "choose_what_happens_to_tasks", details: { open_tasks: open } });
    if (tasks !== "keep") await trx.deleteFrom("projects_tasks").where("project_id", "=", project.id).execute();
    else if (tasks === "keep") {
      // The marker and FK clear share a transaction version: Undo reattaches only while that version still holds.
      await trx
        .updateTable("projects_tasks")
        .set({ metadata: sql`coalesce(metadata, '{}'::jsonb) || ${JSON.stringify({ from_deleted_project: true, deleted_project_id: project.id })}::jsonb || jsonb_build_object('_deletion_version', (txid_current() % 4294967296)::text)` as never })
        .where("project_id", "=", project.id)
        .execute();
    }
    await trx.deleteFrom("projects_projects").where("id", "=", project.id).where("instance", "=", project.instance).execute();
  });
}

export async function withProjectTasks<T>(orgId: string, ids: readonly (string | null | undefined)[], work: () => Promise<T>): Promise<T> {
  const keys = [...new Set(ids.filter((id): id is string => !!id))].sort();
  const run = (at: number): Promise<T> => at === keys.length ? work() : platform().deletedRecords.exclusive(orgId, "projects:project", keys[at]!, () => run(at + 1));
  return run(0);
}

export function withTaskDeletion<T>(orgId: string, work: () => Promise<T>): Promise<T> {
  return platform().deletedRecords.exclusive(orgId, "projects:task", orgId, work);
}
