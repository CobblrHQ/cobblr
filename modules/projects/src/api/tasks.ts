import { readListPage, pagedAnswer, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { withProjectTasks, withTaskDeletion } from "./delete-project.js";
// /tasks — full CRUD + the dependency sub-collection + a
// "what's next" picker. Status transitions go through PATCH so
// completed_at can be stamped server-side.

import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { hasSomethingToRead } from "@cobblr/platform-contract/readable-text";
import { Router } from "express";
import { instantFromInput } from "@cobblr/platform-contract/day";
import { z } from "zod";
import { ENERGIES, PRIORITIES, TASK_STATUSES } from "../vocab.js";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { addTaskDependency, dependenciesOf, openBlockerCount, releaseDependentsOf } from "./deps.js";
import { assigneeOf, tellAssignee } from "./assignee.js";
import { makeNextOccurrence } from "./repeat.js";
import { placeNewTask, TaskPosition, writeTaskOrder } from "./order.js";
import { routeUnknownToMetadata, refuseUnknownFields, withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { optionalField, optionalText, optionalUuid } from "@cobblr/platform-contract/optional-fields";

export const tasksRouter = Router({ mergeParams: true });

// Block the read-only `guest` role from every mutating request on this
// router. (Audit 2026-06-26 P0 #1.)
tasksRouter.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
  }
  next();
});

const TaskCreate = z.object({
  project_id: z.string().uuid().nullable().optional(),
  /** Where in the project's list a new task goes: first (the default), last,
   *  or its place counting from 1. Only on create: moving one is projects:move-task. */
  position: TaskPosition.optional(),
  title: z.string().trim().min(1).max(320).refine(hasSomethingToRead, "A task's title needs something to read."),
  description: z.string().max(8_000).nullable().optional(),
  status: z.enum(TASK_STATUSES).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  priority: z.enum(PRIORITIES).nullable().optional(),
  energy: z.enum(ENERGIES).nullable().optional(),
  due_date: z.string().nullable().optional().refine((v) => !v || instantFromInput(v) !== null, { message: "Give a day (YYYY-MM-DD) or a date and time." }),
  metadata: z.record(z.unknown()).optional(),
  /** Comes round again when done; null stops it. */
  // anchor_day rides along so editing the rule mid-series (a Feb 28 of a
  // series on the 31st) keeps the day the series returns to.
  repeat: z
    .object({ every_n: z.number().int().min(1).max(365), every_unit: z.enum(["day", "week", "month", "year"]), anchor_day: z.number().int().min(1).max(31).optional() })
    .nullable()
    .optional(),
  /** The whole checklist, in order; a save replaces it. */
  checklist: z
    .array(z.object({ id: z.string().min(1).max(64), text: z.string().trim().min(1).max(500), done: z.boolean() }))
    .max(200)
    .optional(),
});

const TASK_NATIVE_KEYS = new Set(Object.keys(TaskCreate.shape));
// An edit never takes a position: it would be accepted and dropped, so it is
// refused as the unknown field it is here.
const TASK_EDIT_KEYS = new Set([...TASK_NATIVE_KEYS].filter((k) => k !== "position"));
const TaskUpdate = TaskCreate.omit({ position: true }).partial();

/** Where the next page of the task list starts: an opaque number, so a caller
 *  reads on by handing back `next_cursor` and never counts anything itself. */
const PageCursor = z.string().regex(/^p\d{1,9}$/, "not a page cursor");

const ListQuery = z.object({
  project_id: z.string().uuid().optional(),
  /** ?open_project=1: only tasks that belong to a project still being worked
   *  (not done, not given up). A task whose project was deleted, or that never
   *  had one, is not work in hand of any project. */
  open_project: z.enum(["0", "1"]).optional(),
  /** ?no_project=1: tasks that belong to no project. Those a deleted project
   *  left long ago cannot be told from a home list's, so they are found here
   *  and chosen by a person; nothing guesses. */
  no_project: z.enum(["0", "1"]).optional(),
  cursor: PageCursor.optional(),
  status: z.enum(TASK_STATUSES).optional(),
  energy: z.enum(ENERGIES).optional(),
  // ?blocked=1 returns only tasks with at least one unsatisfied dep.
  /** One person's tasks: a People entry's id, as the `assignee` field stores it. */
  assignee: z.union([z.literal("me"), z.string().uuid()]).optional(),
  blocked: z.enum(["0", "1"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
}).strict();

const DependencyCreate = z.object({
  depends_on_task_id: optionalUuid(),
  target_module: optionalField(z.string().min(1).max(80)),
  target_entity_type: optionalField(z.string().min(1).max(80)),
  target_entity_id: optionalField(z.string().min(1).max(120)),
  note: optionalText(500),
});

// AI-REACH: exempt — dashboard-only count; Cobb reads tasks and dependencies.
tasksRouter.get("/dashboard", asyncHandler(async (req, res) => {
  const counts = await tenantDb(req).selectFrom("projects_tasks as t")
    .select(sql<number>`count(*) filter (where ${openBlockerCount("t.id")} > 0)::int`.as("blocked"))
    .executeTakeFirstOrThrow();
  res.json(counts);
}));

tasksRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    if (tenantContext(req).role === "viewer") {
      const page = readListPage(req.query);
      const rows = await tenantDb(req).selectFrom("projects_tasks").select(["id", "title", "status", "priority", "due_date"])
        .select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("order_within").orderBy("created_at", "desc").orderBy("id")
        .limit(page.limit).offset(page.offset).execute();
      res.json(pagedAnswer(rows, page));
      return;
    }
    // An unknown name (`offset`, a typo) is refused with its name, never
    // dropped: page 2 asked by a parameter nobody reads is page 1 again.
    const parsed = ListQuery.safeParse(req.query);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const askedBy = parsed.data;
    const who = askedBy.assignee
      ? askedBy.assignee === "me"
        ? await platform().accounts.personForUser(tenantContext(req).org.id, sessionUser(req).id)
        : askedBy.assignee
      : null;
    // The filters, one place, for the page and for the count beside it.
    // In SQL, before the limit: filtering the page afterwards dropped blocked
    // tasks that sat past the first 100.
    type Where = { where(a: unknown, b?: unknown, c?: unknown): Where };
    const filtered = <Q,>(q: Q): Q => {
      let r = q as unknown as Where;
      if (askedBy.project_id) r = r.where("t.project_id", "=", askedBy.project_id);
      if (askedBy.status) r = r.where("t.status", "=", askedBy.status);
      if (askedBy.energy) r = r.where("t.energy", "=", askedBy.energy);
      if (askedBy.assignee) {
        // "Mine" for someone with no People entry is nothing, never everything.
        r = r.where(sql<string>`t.metadata->>'assignee'`, "=", who ?? "00000000-0000-0000-0000-000000000000");
      }
      if (askedBy.blocked === "1") r = r.where(sql<boolean>`${openBlockerCount("t.id")} > 0`);
      if (askedBy.blocked === "0") r = r.where(sql<boolean>`${openBlockerCount("t.id")} = 0`);
      if (askedBy.no_project === "1") r = r.where(sql<boolean>`t.project_id is null`);
      if (askedBy.no_project === "0") r = r.where(sql<boolean>`t.project_id is not null`);
      if (askedBy.open_project === "1") r = r.where(sql<boolean>`exists (select 1 from projects_projects op where op.id = t.project_id and op.status not in ('done', 'abandoned'))`);
      if (askedBy.open_project === "0") r = r.where(sql<boolean>`not exists (select 1 from projects_projects op where op.id = t.project_id and op.status not in ('done', 'abandoned'))`);
      return r as unknown as Q;
    };
    const start = askedBy.cursor ? Number(askedBy.cursor.slice(1)) : 0;
    const base = db.selectFrom("projects_tasks as t").leftJoin("projects_projects as p", "p.id", "t.project_id");
    const [rows, counted] = await Promise.all([
      filtered(base)
        .select([
          "t.id", "t.project_id", "t.title", "t.description",
          "t.status", "t.priority", "t.energy", "t.due_date",
          "t.completed_at", "t.metadata", "t.created_at", "t.updated_at", "t.checklist", "t.order_within", "t.repeat",
          "p.name as project_name",
          // Open blockers, so the UI can show "blocked: 2".
          openBlockerCount("t.id").as("blocked_deps"),
        ])
        // The order a person put them in; untouched tasks (all 0) newest first,
        // as before there was an order. The id last, so two pages never overlap.
        .orderBy("t.order_within", "asc")
        .orderBy("t.created_at", "desc")
        .orderBy("t.id", "asc")
        .limit(askedBy.limit + 1)
        .offset(start)
        .execute(),
      filtered(db.selectFrom("projects_tasks as t")).select(sql<string>`count(*)`.as("n")).executeTakeFirst(),
    ]);
    const more = rows.length > askedBy.limit;
    const items = rows.slice(0, askedBy.limit).map((r) => ({
      ...r,
      blocked_deps: Number(r.blocked_deps ?? 0),
    }));
    // Person fields read as the person's name (assignee_label). `complete` is
    // true only when nothing is left past this page, so a caller can tell a
    // whole list from a cut one.
    res.json({
      items: await platform().entities.withFieldLabels(tenantContext(req).org.id, "projects:task", items),
      total: Number((counted as { n?: string } | undefined)?.n ?? items.length),
      complete: !more,
      next_cursor: more ? `p${start + askedBy.limit}` : null,
    });
  }),
);

// A project's tasks in the order a person put them: the whole list, top first.
// AI-ACTION: projects:move-task
// AI-REACH: action projects:move-task
tasksRouter.post(
  "/reorder",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "projects:move-task"))) return;
    const parsed = z.object({ project_id: z.string().uuid(), ids: z.array(z.string().uuid()).min(1).max(1000).refine((ids) => new Set(ids).size === ids.length, "A task can only be in the order once.") }).safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const stray = await writeTaskOrder(db, parsed.data.project_id, parsed.data.ids);
    if (stray.length > 0) {
      res.status(400).json({ error: { code: "not_in_project", message: `Nothing was reordered: that project has no task with the id ${stray.join(", ")}. Every task in the order must belong to it.`, details: { stray } } });
      return;
    }
    res.json({ ok: true });
  }),
);

tasksRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const task = await db
      .selectFrom("projects_tasks")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!task) {
      res.status(404).json({ error: { code: "not_found", message: "task not found" } });
      return;
    }
    const deps = await dependenciesOf(db, id);
    const [labelled] = await platform().entities.withFieldLabels(tenantContext(req).org.id, "projects:task", [task as Record<string, unknown>]);
    res.json({ ...labelled, dependencies: deps, blocked_deps: deps.filter((d) => d.open).length });
  }),
);

// AI-REACH: crud
tasksRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    await refuseUnknownFields(req, req.body, TASK_NATIVE_KEYS, "projects:task");
    const routed = routeUnknownToMetadata(req.body, TASK_NATIVE_KEYS);
    const parsed = TaskCreate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    if (parsed.data.position !== undefined && !parsed.data.project_id) {
      res.status(400).json({ error: { code: "no_list", message: "A task with no project has no list to place it in, so it takes no position." } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    // A new task goes on top of its project's list, where it always appeared;
    // a position names another place (placed below, once it exists).
    const top = parsed.data.project_id
      ? await db
          .selectFrom("projects_tasks")
          .select(sql<number>`coalesce(min(order_within), 0)`.as("m"))
          .where("project_id", "=", parsed.data.project_id)
          .executeTakeFirst()
      : undefined;
    const inserted = await withProjectTasks(ctx.org.id, [parsed.data.project_id], () => platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      // check-then-insert: the read only picks the list position or the source tasks; the insert leaves occurrence_of null, the only unique key.
      let inserted = await trx
        .insertInto("projects_tasks")
        .values({
          ...(top ? { order_within: Number(top.m) - 1 } : {}),
          project_id: parsed.data.project_id ?? null,
          title: parsed.data.title,
          description: parsed.data.description ?? null,
          status: parsed.data.status ?? "todo",
          priority: parsed.data.priority ?? "med",
          energy: parsed.data.energy ?? "medium",
          due_date: instantFromInput(parsed.data.due_date),
          ...(parsed.data.checklist ? { checklist: JSON.stringify(parsed.data.checklist) as never } : {}),
          ...(parsed.data.repeat ? { repeat: JSON.stringify(parsed.data.repeat) as never } : {}),
          // D6: hoisted-from-top-level keys live here.
          ...(parsed.data.metadata && Object.keys(parsed.data.metadata).length > 0
            ? { metadata: parsed.data.metadata as never }
            : {}),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      if (parsed.data.position !== undefined && parsed.data.project_id) {
        await placeNewTask(trx, parsed.data.project_id, inserted.id, parsed.data.position);
        inserted = await trx.selectFrom("projects_tasks").selectAll().where("id", "=", inserted.id).executeTakeFirstOrThrow();
      }

      await log({
        orgId: ctx.org.id,
        userId: session.id,
        action: "task_created",
        ref: { module: "projects", entityType: "task", entityId: inserted.id },
        diff: { title: inserted.title, project_id: inserted.project_id },
      });
      return inserted;
    }));

    // event-loss-ok: Task and project services write state and release dependencies directly; this optional activity notice may be missed.
    platform().events.emit("projects.task.created", {
      orgId: ctx.org.id,
      taskId: inserted.id,
    });
    const assignee = assigneeOf(inserted.metadata);
    if (assignee) await tellAssignee(ctx.org.id, inserted, assignee, session.id);

    res.status(201).json(inserted);
  }),
);

// AI-REACH: crud
tasksRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    await refuseUnknownFields(req, req.body, TASK_EDIT_KEYS, "projects:task");
    const routed = routeUnknownToMetadata(req.body, TASK_EDIT_KEYS);
    const parsed = TaskUpdate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    // The whole row: the assignee check reads it, and the log says what this
    // edit changed, old → new (#4517).
    const before = await db.selectFrom("projects_tasks").selectAll().where("id", "=", id).executeTakeFirst();
    const patch: Record<string, unknown> = { updated_at: new Date() };
    let completed = false;
    for (const [k, v] of Object.entries(parsed.data)) {
      if (v === undefined) continue;
      if (k === "due_date" && v != null && typeof v === "string") {
        patch[k] = instantFromInput(v);
      } else if (k === "repeat") {
        patch[k] = v === null ? null : JSON.stringify(v);
      } else if (k === "checklist") {
        patch[k] = JSON.stringify(v);
      } else if (k === "status" && v === "done") {
        patch[k] = v;
        patch.completed_at = new Date();
        completed = true;
      } else if (k === "status" && v !== "done") {
        patch[k] = v;
        // Un-completing — null out the completion timestamp.
        patch.completed_at = null;
      } else {
        patch[k] = v;
      }
    }

    const action = completed ? "task_completed" : "task_updated";
    const updated = await withProjectTasks(ctx.org.id, [before?.project_id, parsed.data.project_id], () => platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const updated = await trx
        .updateTable("projects_tasks")
        // Merge, never replace: one custom field saved must not erase the others.
        .set(withMetadataMerged(patch) as never)
        .where("id", "=", id)
        .returningAll()
        .executeTakeFirst();

      if (updated) await log({
        orgId: ctx.org.id,
        userId: session.id,
        action,
        ref: { module: "projects", entityType: "task", entityId: updated.id },
        diff: parsed.data,
        before,
      });
      return updated;
    }));
    if (!updated) {
      res.status(404).json({ error: { code: "not_found", message: "task not found" } });
      return;
    }

    // event-loss-ok: Task and project services write state and release dependencies directly; this optional activity notice may be missed.
    platform().events.emit(completed ? "projects.task.completed" : "projects.task.updated", {
      orgId: ctx.org.id,
      taskId: updated.id,
    });
    const nowAssignee = assigneeOf(updated.metadata);
    if (nowAssignee && nowAssignee !== assigneeOf(before?.metadata)) {
      await tellAssignee(ctx.org.id, updated, nowAssignee, session?.id ?? null);
    }
    // Closing a task (done or cancelled) is what frees the tasks waiting on it.
    const closed = (st: string | undefined) => st === "done" || st === "cancelled";
    if (closed(updated.status) && !closed(before?.status)) {
      await releaseDependentsOf(ctx.org.id, db, updated.id, session?.id ?? null);
    }
    // Done (not cancelled): a repeating task comes round again.
    if (updated.status === "done" && before?.status !== "done") {
      await makeNextOccurrence(ctx.org.id, db, updated.id);
    }

    // A status change hands back its way back, issued to whoever made it: the
    // status the task had, judged against History when pressed, so a status a
    // teammate set since is never written over, whatever the caller sends
    // (#9424). The dated card's Undo presses this.
    const undo =
      before && before.status !== updated.status && session?.id
        ? await platform().actions.issueUndos(ctx.org.id, session.id, [
            {
              action_id: "projects:reopen-task",
              args: { task_id: updated.id, status: before.status, completed_at: before.completed_at ? new Date(before.completed_at as unknown as string).toISOString() : null },
            },
          ])
        : null;
    res.json(undo?.length ? { ...updated, undo } : updated);
  }),
);

// AI-REACH: crud
tasksRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const deleted = await withTaskDeletion(tenantContext(req).org.id, () => db
      .deleteFrom("projects_tasks")
      .where("id", "=", id)
      .returning("id")
      .executeTakeFirst());
    if (!deleted) {
      res.status(404).json({ error: { code: "not_found", message: "task not found" } });
      return;
    }
    res.status(204).end();
  }),
);

// ─────────────────────── Dependencies sub-routes ─────────────────

// AI-ACTION: projects:blocked-by
tasksRouter.post(
  "/:id/dependencies",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "projects:blocked-by"))) return;
    const parsed = DependencyCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    // Exactly one of (depends_on_task_id) or (target_module + type + id)
    // must be set. CHECK constraint at DB level too, but bail out
    // with a nicer 400 before we go round-tripping.
    const isTaskDep = !!parsed.data.depends_on_task_id;
    const isExternalDep =
      !!parsed.data.target_module && !!parsed.data.target_entity_type && !!parsed.data.target_entity_id;
    if (isTaskDep === isExternalDep) {
      res.status(400).json({
        error: {
          code: "invalid_dep",
          message:
            "Provide either depends_on_task_id OR (target_module + target_entity_type + target_entity_id), not both.",
        },
      });
      return;
    }

    const db = tenantDb(req);
    if (parsed.data.depends_on_task_id) {
      const added = await addTaskDependency(db, id, parsed.data.depends_on_task_id, parsed.data.note ?? null);
      if ("refused" in added) {
        res.status(400).json({ error: { code: "invalid_dep", message: added.refused } });
        return;
      }
      res.status(201).json(added.row);
      return;
    }
    if (!(await db.selectFrom("projects_tasks").select("id").where("id", "=", id).executeTakeFirst())) {
      res.status(404).json({ error: { code: "not_found", message: "task not found" } });
      return;
    }
    const inserted = await db
      .insertInto("projects_task_dependencies")
      .values({
        task_id: id,
        depends_on_task_id: null,
        target_module: parsed.data.target_module ?? null,
        target_entity_type: parsed.data.target_entity_type ?? null,
        target_entity_id: parsed.data.target_entity_id ?? null,
        note: parsed.data.note ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    res.status(201).json(inserted);
  }),
);

// AI-ACTION: projects:unblock
tasksRouter.delete(
  "/:id/dependencies/:depId",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "projects:unblock"))) return;
    const id = req.params.id;
    const depId = req.params.depId;
    if (!id || !depId) {
      res.status(400).json({ error: { code: "missing_id", message: "ids required" } });
      return;
    }
    const db = tenantDb(req);
    const deleted = await db
      .deleteFrom("projects_task_dependencies")
      .where("id", "=", depId)
      .where("task_id", "=", id)
      .returning("id")
      .executeTakeFirst();
    if (!deleted) {
      res.status(404).json({ error: { code: "not_found", message: "dependency not found" } });
      return;
    }
    res.status(204).end();
  }),
);
