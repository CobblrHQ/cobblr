import { withTaskDeletion } from "./delete-project.js";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
// Action handlers + entity-kind resolvers. Registered at module
// load via api/index.ts's side-effect call.
//
// Replaces the old hardcoded inventory.stock.changed subscriber.
// The platform routes the projects:set-dep-satisfied action here;
// the user-configured wire decides when it fires (default seeded
// at signup is on inventory.stock.changed).

import { registerRowHistoryWriter } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import { columnSet, platform, type EntityListQuery, type ResolvedEntity, textSearchWhere } from "@cobblr/platform-contract";
import type { ProjectsDB } from "../db.js";
import { resolveDetailPath } from "@cobblr/platform-contract/instance-detail";
import { patternTextMatches, snippetsFor } from "./pattern-text.js";
import { announceUnblocked, releaseDependentsOf, waitsOf, type TaskWait } from "./deps.js";
import { registerPatternNeedsShare } from "./share-children.js";
import { makeNextOccurrence, withdrawUntouchedOccurrence } from "./repeat.js";
import { orderKey } from "@cobblr/platform-contract/name-order";

let registered = false;

export function registerProjectsHandlers(): void {
  registerUndos();
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("projects:project", "projects_projects", {
    // A project deleted with its tasks gets them back as they were; one deleted
    // with its tasks kept gets them back in it, no longer marked as left behind.
    reinsertCleared: true,
    runRestore: (orgId, restore) => withTaskDeletion(orgId, restore),
    // A task somebody deleted on its own since stays deleted: it has its own retained deletion.
    filterReinsert: async (orgId, rows) => {
      const ids = rows.filter((r) => r.table === "projects_tasks").map((r) => String(r.row.id));
      const gone = new Set(await platform().deletedRecords.retainedIds(orgId, "projects:task", ids));
      return rows.filter((r) => r.table !== "projects_tasks" || !gone.has(String(r.row.id)));
    },

  });
  registerRowHistoryWriter("projects:task", "projects_tasks", {
    runDelete: (orgId, _id, remove) => withTaskDeletion(orgId, remove),
  });
  registerPatternNeedsShare();

  // Entity-kind resolvers ─────────────────────────────────────────
  platform().entities.registerResolver(
    "projects:project",
    async (orgId, id) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<ProjectsDB>;
      const row = await db
        .selectFrom("projects_projects")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row) return null;
      return toResolvedProject(row);
    },
    async (orgId, ids) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<ProjectsDB>;
      const rows = ids.length ? await db.selectFrom("projects_projects").selectAll().where("id", "in", ids).execute() : [];
      return new Map(rows.map((row) => [row.id, toResolvedProject(row)]));
    },
  );

  platform().entities.registerResolver(
    "projects:task",
    async (orgId, id) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<ProjectsDB>;
      const row = await db
        .selectFrom("projects_tasks")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row) return null;
      return toResolvedTask(row, (await waitsOf(orgId, db, [row.id])).get(row.id));
    },
    async (orgId, ids) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<ProjectsDB>;
      const rows = ids.length ? await db.selectFrom("projects_tasks").selectAll().where("id", "in", ids).execute() : [];
      const waits = await waitsOf(orgId, db, rows.map((row) => row.id));
      return new Map(rows.map((row) => [row.id, toResolvedTask(row, waits.get(row.id))]));
    },
  );

  // List resolvers — let core-views / core-search iterate without
  // each consumer learning our table layout.
  const projectsListResolver = async (orgId: string, query: EntityListQuery, instance?: string) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<ProjectsDB>;
    const limit = Math.min(query.limit ?? 50, 200);
    const offset = query.offset ?? 0;
    let q = db.selectFrom("projects_projects").selectAll();
    if (instance) q = q.where("instance", "=", instance as never);
    // A pattern's own words count too: the text of its PDF (pattern-text.ts).
    if (query.q?.trim()) {
      const words = query.q;
      q = q.where((eb) => eb.or([textSearchWhere(eb, words, { unreadable: query.unreadable, text: ["name", "description", "status"], json: ["metadata"] }), patternTextMatches(words)]));
    }
    if (query.filter) {
      const NATIVE = columnSet<ProjectsDB["projects_projects"]>()(["status", "priority"]);
      for (const [key, val] of Object.entries(query.filter)) {
        if (val === undefined || val === null) continue;
        if (key === "_tag") {
          const tagName = String(val).trim().toLowerCase();
          q = q.where(sql<boolean>`exists (
            select 1 from core_tags_assignments a
            join core_tags_tags t on t.id = a.tag_id
            where a.source_module = 'projects'
              and a.source_type = 'project'
              and a.source_id = projects_projects.id
              and lower(t.name) = ${tagName}
          )`);
          continue;
        }
        if (NATIVE.has(key)) {
          if (typeof val === "string") q = q.where(key as never, "=", val as never);
          continue;
        }
        q = q.where(sql<boolean>`metadata ->> ${key} = ${String(val)}`);
      }
    }
    const sortable = new Set(["name", "target_date", "created_at", "updated_at"]);
    const specs = (query.sort ?? ["-updated_at"]).filter((s) =>
      sortable.has(s.replace(/^-/, "")),
    );
    for (const spec of specs) {
      const desc = spec.startsWith("-");
      const col = spec.replace(/^-/, "");
      q = q.orderBy(orderKey(col) as never, desc ? "desc" : "asc");
    }
    const rows = (await groupListRows(db, q, query)) ?? await q.limit(limit).offset(offset).execute();
    const snippets = query.q?.trim() ? await snippetsFor(db, rows, query.q) : new Map<string, string>();
    return {
      items: rows.map((r) => {
        const e = toResolvedProject(r);
        const snippet = snippets.get(r.id);
        return snippet ? { ...e, snippet } : e;
      }),
    };
  };
  // Scoped to the default instance - same leak as inventory's base kind; see
  // the note there. An Outfits instance's rows must not double up here.
  platform().entities.registerListResolver("projects:project", (orgId, query) =>
    projectsListResolver(orgId, query, "projects"),
  { tags: true });
  // Projects instances (e.g. the Outfits table) → projects scoped to instance.
  platform().entities.registerInstanceListResolver("projects", (orgId, instance, query) =>
    projectsListResolver(orgId, query, instance),
  { tags: true });
  // …and the single-entity half. Registering only the list resolver is a trap:
  // the collection renders (that IS the list) while every generic single-record
  // read — entities.lookup("<instance>:item", id) — returns null, silently. See
  // the records resolver for the failure this caused. lint:instance-resolvers
  // now enforces the pair.
  platform().entities.registerInstanceResolver("projects", async (orgId, instance, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<ProjectsDB>;
    const row = await db
      .selectFrom("projects_projects")
      .selectAll()
      .where("id", "=", id)
      .where("instance", "=", instance as never)
      .executeTakeFirst();
    if (!row) return null;
    return toResolvedProject(row);
  });

  platform().entities.registerListResolver("projects:task", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<ProjectsDB>;
    const limit = Math.min(query.limit ?? 50, 200);
    const offset = query.offset ?? 0;
    let q = db.selectFrom("projects_tasks").selectAll();
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["title", "description", "status"], json: ["metadata"] })!);
    if (query.filter) {
      const NATIVE = columnSet<ProjectsDB["projects_tasks"]>()(["status", "project_id", "priority", "energy"]);
      for (const [key, val] of Object.entries(query.filter)) {
        if (val === undefined || val === null) continue;
        if (key === "_tag") {
          const tagName = String(val).trim().toLowerCase();
          q = q.where(sql<boolean>`exists (
            select 1 from core_tags_assignments a
            join core_tags_tags t on t.id = a.tag_id
            where a.source_module = 'projects'
              and a.source_type = 'task'
              and a.source_id = projects_tasks.id
              and lower(t.name) = ${tagName}
          )`);
          continue;
        }
        if (NATIVE.has(key)) {
          if (typeof val === "string") q = q.where(key as never, "=", val as never);
          continue;
        }
        q = q.where(sql<boolean>`metadata ->> ${key} = ${String(val)}`);
      }
    }
    // D10: comparison predicates on task date/state columns. Most
    // useful for "tasks due before now" overdue / today's-todo views.
    if (query.where) {
      const COMPARABLE = columnSet<ProjectsDB["projects_tasks"]>()(["due_date", "completed_at", "created_at", "updated_at"]);
      for (const p of query.where) {
        if (!COMPARABLE.has(p.col)) continue;
        if (!["<", "<=", ">", ">=", "=", "!="].includes(p.op)) continue;
        if (p.ref_col) {
          if (!COMPARABLE.has(p.ref_col)) continue;
          q = q.where(
            sql<boolean>`${sql.ref(p.col)} ${sql.raw(p.op)} ${sql.ref(p.ref_col)}`,
          );
        } else if (p.value !== undefined) {
          const v = p.value === "now" ? sql<unknown>`now()` : sql<unknown>`${p.value}`;
          q = q.where(sql<boolean>`${sql.ref(p.col)} ${sql.raw(p.op)} ${v}`);
        }
      }
    }
    const sortable = new Set(["title", "due_date", "created_at", "updated_at"]);
    const specs = (query.sort ?? []).filter((s) =>
      sortable.has(s.replace(/^-/, "")),
    );
    for (const spec of specs) {
      const desc = spec.startsWith("-");
      const col = spec.replace(/^-/, "");
      q = q.orderBy(orderKey(col) as never, desc ? "desc" : "asc");
    }
    // Asked for no order, a project's tasks come back in the order its list
    // shows them (order_within, the same order the page and move-task use),
    // each project's together, so "the first one" means the same everywhere.
    if (specs.length === 0) q = q.orderBy(sql`project_id asc nulls last`).orderBy("order_within", "asc").orderBy("created_at", "desc");
    const rows = (await groupListRows(db, q, query)) ?? await q.limit(limit).offset(offset).execute();
    const waits = await waitsOf(orgId, db, rows.map((r) => r.id));
    return { items: rows.map((r) => toResolvedTask(r, waits.get(r.id))) };
  }, { tags: true });

  // Action handler ─────────────────────────────────────────────────
  // The platform calls this when a wire targeting
  // projects:set-dep-satisfied fires. The wire's event payload
  // tells us WHICH entity changed; we flip every matching task
  // dep to satisfied + emit a projects.task.unblocked event so
  // notifications / UI can react.
  platform().actions.registerHandler(
    "projects.set-dep-satisfied",
    async (ctx) => {
      if (!ctx.entity) {
        return { ok: false, skipped: true, error: "No thing changed, so there are no dependencies to satisfy." };
      }
      const { kind: sourceKind, id: sourceId } = ctx.entity;
      // entityKind here looks like "inventory:part" (or whatever
      // the wire's source_kind was). We store the dep target as
      // (target_module, target_entity_type, target_entity_id) —
      // split the kind for lookup.
      const [module, entityType] = sourceKind.split(":");
      if (!module || !entityType) {
        return { ok: false, skipped: true, error: "That thing has no recognised kind." };
      }
      const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ProjectsDB>;
      const updated = await db
        .updateTable("projects_task_dependencies")
        .set({ satisfied: true })
        .where("target_module", "=", module)
        .where("target_entity_type", "=", entityType)
        .where("target_entity_id", "=", sourceId)
        .where("satisfied", "=", false)
        .returning(["id", "task_id"])
        .execute();
      if (!updated.length) return { ok: false, skipped: true, error: "No task dependencies needed changing." };
      // Announce a task only when this was its last open blocker.
      const freed = await announceUnblocked(ctx.orgId, db, updated.map((d) => d.task_id), { kind: sourceKind, id: sourceId });
      const tasks = freed.length ? await db.selectFrom("projects_tasks").select(["id", "title"]).where("id", "in", freed).execute() : [];
      const names = tasks.slice(0, 2).map(t => t.title).join(", ") + (tasks.length > 2 ? ", …" : "");
      const summary = freed.length ? `marked ${freed.length} ${freed.length === 1 ? "task" : "tasks"} ready: ${names}` : `satisfied ${updated.length} ${updated.length === 1 ? "dependency" : "dependencies"}`;
      return { ok: true, flipped: updated.length, unblocked: freed.length, summary, activity_label: "Task dependencies", subject: { kind: "projects:task", id: freed[0] ?? updated[0]!.task_id } };
    },
  );

  // Mark a linked task done when an upstream event reports its work is
  // finished. Default wire: digifab.print.confirmed (the bed-clear "good"
  // verdict on a finished print auto-closes the task it was linked to — NOT
  // raw `completed`, which can be a failed print; see F-13). The task id rides
  // on the event payload as `linkedTaskId` — the wire's target entity is
  // the *source* (the print job), which this handler ignores; it reads
  // the payload directly. Loose-coupled: digifab never imports projects.
  platform().actions.registerHandler("projects.mark-task-done", async (ctx) => {
    const taskId = ctx.event?.payload?.linkedTaskId;
    if (typeof taskId !== "string" || !taskId) {
      return { ok: true, completed: 0, reason: "no linked task" };
    }
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ProjectsDB>;
    const before = await db.selectFrom("projects_tasks").select(["status", "completed_at"]).where("id", "=", taskId).executeTakeFirst();
    // Idempotent — only flips a task that isn't already done, so a
    // re-fired wire never re-stamps completed_at.
    const updated = await db
      .updateTable("projects_tasks")
      .set({ status: "done", completed_at: new Date(), updated_at: new Date() })
      .where("id", "=", taskId)
      .where("status", "!=", "done")
      .returning(["id"])
      .executeTakeFirst();
    if (!updated) return { ok: true, completed: 0, reason: "missing or already done" };
    // event-loss-ok: Task and project services write state and release dependencies directly; this optional activity notice may be missed.
    platform().events.emit("projects.task.completed", { orgId: ctx.orgId, taskId: updated.id });
    await releaseDependentsOf(ctx.orgId, db, updated.id);
    const next = await makeNextOccurrence(ctx.orgId, db, updated.id);
    return { ok: true, completed: 1, taskId: updated.id, ...(next ? { nextOccurrenceId: next } : {}), was: { status: before?.status ?? "todo", completed_at: before?.completed_at ?? null } };
  });
}

function toResolvedProject(row: {
  id: string;
  name: string;
  description: string | null;
  status: string;
  priority: string | null;
  start_date: string | null;
  target_date: string | null;
  instance: string;
  metadata?: unknown;
}): ResolvedEntity {
  // A named instance's projects (e.g. a "Designs" instance) live at
  // /instances/<name>/:id — the ProjectsUI `:id` route, mounted UNDER the
  // instance provider, so the detail page's back-link reads "back to Designs"
  // and stays scoped. The default ("projects") instance lives at the base
  // /projects/:id. Without this, any surface that follows the resolved
  // detailUrl (search, dashboard, saved views, QR) sent an instance project to
  // the base route → no instance context → "back to projects". Mirrors the
  // same instance-aware detailUrl inventory's resolver already emits.
  const detailUrl = resolveDetailPath({
    kind: "projects:project",
    id: row.id,
    instance: row.instance && row.instance !== "projects" ? row.instance : null,
    detailUrl: null,
    baseDetailRoute: "/projects/{id}",
  })!;
  return {
    kind: "projects:project",
    id: row.id,
    title: row.name,
    subtitle: row.status,
    detailUrl,
    fields: {
      name: row.name,
      description: row.description,
      status: row.status,
      priority: row.priority,
      start_date: row.start_date,
      target_date: row.target_date,
      // A bundle's own fields on a project live here, as they do on a part,
      // an asset and a record. Without it no view, label or wire could read
      // a field the bundle added: a label naming one printed its placeholder
      // (#3591).
      metadata: row.metadata ?? {},
      // Structural instances-system attribute (which named collection this
      // item belongs to). Always exposable per the platform's
      // IMPLICIT_EXPOSABLE_PROPS — lets generic surfaces group / route by it.
      instance: row.instance,
    },
  };
}

function toResolvedTask(row: {
  id: string;
  project_id: string | null;
  order_within: number;
  title: string;
  description: string | null;
  status: string;
  priority: string | null;
  energy: string | null;
  due_date: Date | null;
  metadata: unknown;
}, waits?: { blocked_by: TaskWait[]; ready: boolean }): ResolvedEntity {
  return {
    kind: "projects:task",
    id: row.id,
    title: row.title,
    subtitle: row.status,
    fields: {
      title: row.title,
      project_id: row.project_id,
      order_within: row.order_within,
      // What it waits on and whether it can start, from deps.ts: the same
      // answer the task page's "blocked" gives.
      ...(waits ? { blocked_by: waits.blocked_by, ready: waits.ready } : {}),
      description: row.description,
      status: row.status,
      priority: row.priority,
      energy: row.energy,
      due_date: row.due_date,
      metadata: row.metadata ?? {},
    },
  };
}

function registerUndos(): void {
  platform().actions.registerHandler("projects.reopen-task", async (ctx) => {
    const a = (ctx.args as { task_id?: unknown; status?: unknown; completed_at?: unknown; withdraw_next?: unknown } | null) ?? {};
    const id = String(a.task_id ?? "").trim();
    if (!id) return { ok: false, error: "missing task_id" };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<ProjectsDB>;
    const before = await db.selectFrom("projects_tasks").select(["status", "completed_at"]).where("id", "=", id).executeTakeFirst();
    const row = await db
      .updateTable("projects_tasks")
      .set({
        status: typeof a.status === "string" && a.status ? a.status : "todo",
        completed_at: typeof a.completed_at === "string" && a.completed_at ? new Date(a.completed_at) : null,
        updated_at: new Date(),
      } as never)
      .where("id", "=", id)
      .returning(["id", "title"])
      .executeTakeFirst();
    if (!row) return { ok: false, error: `no task with id ${id}` };
    // Undoing the finish takes the next one back with it, unless someone has
    // already touched it: then it is theirs and stays.
    const withdrawn = a.withdraw_next === true ? await withdrawUntouchedOccurrence(db, id) : null;
    return { ok: true, summary: withdrawn ? `${row.title} is back to how it was, and its next one is taken back.` : `${row.title} is back to how it was.`, taskId: row.id, was: { status: before?.status ?? "todo", completed_at: before?.completed_at ?? null } };
  });
  const back = (result: unknown) => {
    const r = result as { ok?: unknown; taskId?: unknown; nextOccurrenceId?: unknown; was?: { status?: unknown; completed_at?: unknown } } | null;
    if (r?.ok !== true || typeof r.taskId !== "string" || !r.was) return null;
    const at = r.was.completed_at instanceof Date ? r.was.completed_at.toISOString() : typeof r.was.completed_at === "string" ? r.was.completed_at : null;
    return { action_id: "projects:reopen-task", args: { task_id: r.taskId, status: r.was.status ?? "todo", completed_at: at, ...(typeof r.nextOccurrenceId === "string" ? { withdraw_next: true } : {}) } };
  };
  platform().actions.registerUndo("projects.mark-task-done", back);
  platform().actions.registerUndo("projects.reopen-task", back);
}
