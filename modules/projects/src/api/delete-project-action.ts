// projects:delete-project: the assistant's way to delete a project, with the
// same choice the route takes (#10048). The writer is shared in delete-project.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { ProjectsDB } from "../db.js";
import { chooseSaid, deleteProjectRow, openTasksOf, TaskChoiceSchema } from "./delete-project.js";

export function registerDeleteProjectHandlers(): void {
  platform().actions.registerHandler("projects.delete-project", async (ctx) => {
    const entity = requireActionEntity(ctx);
    const args = (ctx.args ?? {}) as Record<string, unknown>;
    const choice = TaskChoiceSchema.safeParse(args.tasks);
    if (!choice.success) return { ok: false, error: "Choose delete or keep for the tasks." };
    const tasks = choice.data;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ProjectsDB>;
    const project = await db.selectFrom("projects_projects").select(["id", "instance"]).where("id", "=", entity.id).executeTakeFirst();
    if (!project) return { ok: false, error: "That project is no longer here." };
    const open = await openTasksOf(db, project.id);
    if (open > 0 && !tasks) return { ok: false, error: chooseSaid(open, "pass tasks: delete or keep"), open_tasks: open };
    // Through the platform's delete capture, so it is retained for 30 days and its Undo is the one every delete has.
    await platform().deletedRecords.capture(ctx.orgId, "projects:project", project.id, () => deleteProjectRow(db, project, tasks));
    return { ok: true, summary: `Deleted the project${open > 0 ? (tasks === "delete" ? ` and its ${open} open ${open === 1 ? "task" : "tasks"}` : `; its ${open} open ${open === 1 ? "task stays" : "tasks stay"} in the task list`) : ""}.`, project_id: project.id };
  });
  platform().actions.registerUndo("projects.delete-project", (result) => {
    const r = result as { ok?: unknown; project_id?: unknown } | null;
    if (r?.ok !== true || typeof r.project_id !== "string") return null;
    return { action_id: "platform:restore-deleted-record", args: { kind: "projects:project", entity_id: r.project_id } };
  });
}
