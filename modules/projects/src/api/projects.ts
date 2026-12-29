import { canonicalLink } from "@cobblr/platform-contract/link-key";
import { findSavedLink, reuseSavedLink } from "./saved-link.js";
import { readListPage, pagedAnswer, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
// /projects — CRUD + a task list endpoint scoped to a project.

import { Router } from "express";
import { hasSomethingToRead } from "@cobblr/platform-contract/readable-text";
import { sql } from "kysely";
import { fieldDay } from "@cobblr/platform-contract/field-day";
import { z } from "zod";
import { PRIORITIES, PROJECT_STATUSES } from "../vocab.js";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { instanceOf, sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { copyProject } from "./copy-project.js";
import { chooseSaid, deleteProjectRow, openTasksOf, TaskChoiceSchema } from "./delete-project.js";
import { routeUnknownToMetadata, refuseUnknownFields, withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import {
  latestPatternFileId,
  patternPhotoThumb,
  readPatternPhotoState,
  runPatternPhoto,
  usePatternPhoto,
} from "./pattern-photo.js";
import { listNeeds, readNeedsFromText, readPastedMaterials, readPatternNeedsState, runPatternRead, type PatternNeedsState } from "./pattern-needs.js";
import { matchNeeds, settlePattern, syncShoppingLine, useYarn } from "./pattern-yarn.js";
import { patternTextMatches, snippetsFor } from "./pattern-text.js";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { webLink } from "@cobblr/platform-contract/web-link";

export const projectsRouter = Router({ mergeParams: true });

// Block the read-only `guest` role from every mutating request on this
// router (covers both the direct mount and the instance-items dispatch
// path). Finer per-action roles can layer on top. (Audit 2026-06-26 P0 #1.)
projectsRouter.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
  }
  next();
});

/** A project's dates are days: kept as the day given, refused when none (#5759). */
const Day = z.string().nullable().optional().refine((v) => !v || fieldDay(v) !== null, { message: "Give a day (YYYY-MM-DD)." });

const ProjectCreate = z.object({
  intake_link: optionalField(webLink().max(4096)),
  intake_link_field: optionalField(z.string().min(1).max(160)),
  name: z.string().trim().min(1).max(160).refine(hasSomethingToRead, "A project's name needs something to read."),
  description: z.string().max(8_000).nullable().optional(),
  status: z
    .enum(PROJECT_STATUSES)
    .optional(),
  priority: z.enum(PRIORITIES).nullable().optional(),
  start_date: Day,
  target_date: Day,
  completion_date: Day,
  color: z.string().nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
});

const PROJECT_NATIVE_KEYS = new Set(Object.keys(ProjectCreate.shape));
const ProjectUpdate = ProjectCreate.omit({ intake_link: true, intake_link_field: true }).partial();

// AI-REACH: exempt — dashboard-only counts; Cobb reads projects.
projectsRouter.get("/dashboard", asyncHandler(async (req, res) => {
  const counts = await tenantDb(req).selectFrom("projects_projects")
    .select([sql<number>`count(*)::int`.as("total"), sql<number>`count(*) filter (where status = 'active')::int`.as("active")])
    .where("instance", "=", instanceOf(req)).executeTakeFirstOrThrow();
  res.json(counts);
}));

projectsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    if (typeof req.query.intake_link === "string") {
      const parsed = webLink().max(4096).safeParse(req.query.intake_link);
      if (!parsed.success) return badBody(res, parsed.error);
      const row = await findSavedLink(db, instanceOf(req), parsed.data, typeof req.query.intake_link_field === "string" ? req.query.intake_link_field : "model_url");
      res.json({ items: row ? [row] : [] });
      return;
    }
    if (tenantContext(req).role === "viewer") {
      const page = readListPage(req.query);
      const rows = await db.selectFrom("projects_projects").selectAll().where("instance", "=", instanceOf(req)).orderBy("created_at", "desc").orderBy("id").select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).limit(page.limit).offset(page.offset).execute();
      res.json(pagedAnswer(rows, page));
      return;
    }
    // `q`: the table's own search box. The same match as every other search
    // (name, notes, custom fields and the pattern's own words), each row that
    // matched inside its words carrying the line it matched on.
    const words = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
    let query = db.selectFrom("projects_projects").selectAll().where("instance", "=", instanceOf(req));
    if (words) {
      query = query.where((eb) =>
        eb.or([textSearchWhere(eb, words, { unreadable: unreadableFieldsOf(req), text: ["name", "description", "status"], json: ["metadata"] }), patternTextMatches(words)]),
      );
    }
    const rows = await query.orderBy("created_at", "desc").execute();
    if (!words) {
      res.json({ items: rows });
      return;
    }
    const snippets = await snippetsFor(db, rows, words);
    res.json({ items: rows.map((r) => (snippets.has(r.id) ? { ...r, snippet: snippets.get(r.id) } : r)) });
  }),
);

projectsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .selectFrom("projects_projects")
      .selectAll()
      .where("id", "=", id)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "project not found" } });
      return;
    }
    res.json(row);
  }),
);

// AI-REACH: crud
projectsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    await refuseUnknownFields(req, req.body, PROJECT_NATIVE_KEYS, "projects:project");
    const routed = routeUnknownToMetadata(req.body, PROJECT_NATIVE_KEYS);
    const parsed = ProjectCreate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    let reused = false;
    const inserted = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      if (parsed.data.intake_link) {
        const known = await reuseSavedLink(trx, instanceOf(req), parsed.data.intake_link, parsed.data.intake_link_field ?? "model_url", ctx.org.id);
        if (known) {
          reused = true;
          return known;
        }
      }
      const inserted = await trx
        .insertInto("projects_projects")
        .values({
          instance: instanceOf(req),
          name: parsed.data.name,
          description: parsed.data.description ?? null,
          status: parsed.data.status ?? "active",
          priority: parsed.data.priority ?? "med",
          start_date: fieldDay(parsed.data.start_date),
          target_date: fieldDay(parsed.data.target_date),
          completion_date: fieldDay(parsed.data.completion_date),
          color: parsed.data.color ?? null,
          metadata: { ...(parsed.data.metadata ?? {}), ...(parsed.data.intake_link ? { [parsed.data.intake_link_field ?? "model_url"]: parsed.data.intake_link } : {}) },
        } as never)
        .returningAll()
        .executeTakeFirstOrThrow();

      await log({
        orgId: ctx.org.id,
        userId: session.id,
        action: "project_created",
        ref: { module: "projects", entityType: "project", entityId: inserted.id },
        diff: { name: inserted.name },
      });
      return inserted;
    });

    if (reused) { res.status(200).json(inserted); return; }

    // event-loss-ok: Task and project services write state and release dependencies directly; this optional activity notice may be missed.
    platform().events.emit("projects.project.created", {
      orgId: ctx.org.id,
      projectId: inserted.id,
    });
    // A pattern made from its text (Ask Cobb saving one, or Save on an answer,
    // both through this route) lists its yarn and hook at once, the way a
    // PDF does when it lands. Never fails the create.
    if (inserted.description) {
      await readNeedsFromText(ctx.org.id, inserted.id, inserted.description).catch((err: unknown) => {
        console.error(`[projects] reading ${inserted.id}'s text for its needs failed:`, (err as Error)?.message ?? err);
      });
    }

    res.status(201).json(inserted);
  }),
);

const CopyBody = z.object({ name: z.string().trim().min(1).max(200).refine(hasSomethingToRead, "A project's name needs something to read.") });
// AI-ACTION: projects:copy-project
// UI-SCREEN: /projects/{id} (the record bar offers Do it again from this project)
projectsRouter.post(
  "/:id/copy",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "projects:copy-project"))) return;
    const parsed = CopyBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const made = await copyProject(tenantDb(req), tenantContext(req).org.id, sessionUser(req)?.id ?? null, req.params.id!, parsed.data.name, instanceOf(req));
    if (!made) {
      res.status(404).json({ error: { code: "not_found", message: "project not found" } });
      return;
    }
    res.status(201).json({ ...made.project, tasks: made.tasks });
  }),
);

// AI-REACH: crud
projectsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    await refuseUnknownFields(req, req.body, PROJECT_NATIVE_KEYS, "projects:project");
    const routed = routeUnknownToMetadata(req.body, PROJECT_NATIVE_KEYS);
    const parsed = ProjectUpdate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    const patch: Record<string, unknown> = { updated_at: new Date() };
    for (const [k, v] of Object.entries(parsed.data)) {
      if (v === undefined) continue;
      if (
        (k === "start_date" || k === "target_date" || k === "completion_date") &&
        v != null &&
        typeof v === "string"
      ) {
        patch[k] = fieldDay(v);
      } else {
        patch[k] = v;
      }
    }

    // The row as it was: the log says what this edit changed (#4517).
    const before = await db.selectFrom("projects_projects").selectAll().where("id", "=", id).where("instance", "=", instanceOf(req)).executeTakeFirst();
    const updated = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const updated = await trx
        .updateTable("projects_projects")
        .set(withMetadataMerged(patch as Record<string, unknown>) as never)
        .where("id", "=", id)
        .where("instance", "=", instanceOf(req))
        .returningAll()
        .executeTakeFirst();

      if (updated) await log({
        orgId: ctx.org.id,
        userId: session.id,
        action: "project_updated",
        ref: { module: "projects", entityType: "project", entityId: updated.id },
        diff: parsed.data,
        before,
      });
      return updated;
    });
    if (!updated) {
      res.status(404).json({ error: { code: "not_found", message: "project not found" } });
      return;
    }

    // event-loss-ok: Task and project services write state and release dependencies directly; this optional activity notice may be missed.
    platform().events.emit("projects.project.updated", {
      orgId: ctx.org.id,
      projectId: updated.id,
    });
    // Finishing takes each yarn off the stash (its own balls first); giving up
    // lets it all go. Here, on the one route every door writes status through,
    // so a pattern marked done from its page, a table, a board or the
    // assistant is settled the same way (pattern-yarn.ts).
    if (parsed.data.status === "done" || parsed.data.status === "abandoned") {
      await settlePattern(ctx.org.id, session.id, updated.id, parsed.data.status);
    }

    res.json(updated);
  }),
);

/** What a person says about a project's open tasks when deleting it: take
 *  them with it, or keep them in the task list. */
const DeleteQuery = z.object({ tasks: TaskChoiceSchema }).strict();

// AI-REACH: crud
projectsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const parsed = DeleteQuery.safeParse(req.query);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const instance = instanceOf(req);
    const project = await db.selectFrom("projects_projects").select(["id", "instance"]).where("id", "=", id).where("instance", "=", instance).executeTakeFirst();
    if (!project) {
      res.status(404).json({ error: { code: "not_found", message: "project not found" } });
      return;
    }
    // Open tasks are work somebody means to do. Said, never guessed: the
    // person (or the assistant on their word) chooses whether they go too.
    const open = await openTasksOf(db, id);
    if (open > 0 && !parsed.data.tasks) {
      res.status(409).json({
        error: {
          code: "choose_what_happens_to_tasks",
          message: chooseSaid(open, "the delete takes tasks=delete or tasks=keep"),
          details: { open_tasks: open, choices: ["delete", "keep"] },
        },
      });
      return;
    }
    await deleteProjectRow(db, project, parsed.data.tasks);
    res.status(204).end();
  }),
);

// ── AI: extract materials from a pattern (Phase 3) ─────────────────────
// Reads pasted pattern text and returns the yarn + hooks it calls for, via
// core-ai (capability: chat). Degrades to { ai: false } when no provider is
// configured, so the UI can prompt the user instead of erroring.
const ExtractBody = z.object({ text: z.string().min(1).max(20_000) });

const ExtractFileBody = z.object({ file_id: z.string().uuid() });

/** Read a pattern file now, asking the AI if its text names nothing. A read
 *  the upload already started (text only) is waited for, then finished. */
export async function readPatternNow(orgId: string, projectId: string, fileId: string, userId: string | null) {
  await runPatternRead(orgId, projectId, fileId, { ai: true, userId });
  const again = await readPatternNeedsState(orgId, projectId, userId);
  if (again.read.status === "pending") await runPatternRead(orgId, projectId, fileId, { ai: true, userId });
  return readPatternNeedsState(orgId, projectId, userId);
}

/** The shape the older "suggest from the pattern" door answered in, kept for
 *  API callers: yarn by weight/fibre/colour/length, hooks by gauge. */
function legacyShape(state: PatternNeedsState) {
  const ok = state.read.status === "ready" || state.items.length > 0;
  return {
    ai: ok,
    ...(ok ? {} : { reason: state.read.reason ?? "Couldn't read that pattern." }),
    yarn: state.items
      .filter((n) => n.kind === "yarn")
      .map((n) => ({ fiber: n.fiber, weight: n.weight, color: n.color, length_m: n.length_m, skeins: n.quantity })),
    hooks: state.items.filter((n) => n.kind !== "yarn").map((n) => ({ gauge: n.size_mm != null ? `${n.size_mm} mm` : null })),
    needs: state.items,
    read: state.read,
  };
}

// Read an attached pattern PDF into the pattern's needs, now. The page reads
// by itself (GET /:id/needs); this is the explicit door, and the older name.
// AI-ACTION: projects:read-pattern
// UI-REACH: legacy response shape for pattern-file clients; opening a pattern reads its needs and the current reread control uses the needs API.
projectsRouter.post(
  "/:id/extract-pattern-file",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "projects:read-pattern"))) return;
    const parsed = ExtractFileBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const state = await readPatternNow(ctx.org.id, req.params.id ?? "", parsed.data.file_id, sessionUser(req)?.id ?? null);
    res.json(legacyShape(state));
  }),
);

// What the pattern needs: its yarns, hooks and needles, and how the pattern
// was read. Opening a pattern finishes its reading (pattern-needs.ts).
projectsRouter.get(
  "/:id/needs",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    const userId = sessionUser(req)?.id ?? null;
    const projectId = req.params.id ?? "";
    const state = await readPatternNeedsState(ctx.org.id, projectId, userId);
    res.json(await withMatches(ctx.org.id, userId, projectId, state));
  }),
);

/** Each need with what in the stash fits it, what it has used and holds, and
 *  what is short. The stash is read once per page. */
async function withMatches(orgId: string, userId: string | null, projectId: string, state: PatternNeedsState) {
  const matches = await matchNeeds(orgId, userId, projectId, state.items).catch((e: unknown) => {
    console.warn("[projects] pattern match unavailable:", (e as Error).message);
    return new Map();
  });
  return { ...state, items: state.items.map((n) => ({ ...n, match: matches.get(n.id) ?? null })) };
}

const UseBody = z.object({
  part_id: z.string().uuid().nullable(),
  /** On a swap, what the old yarn has given so far, when more than was logged. */
  used_so_far_m: optionalField(z.number().min(0)),
  used_so_far_units: optionalField(z.number().min(0)),
});

// Make this yarn requirement with a stash yarn (null lets it go). A second
// pick is a swap: used so far stays on the old yarn's balls, the rest is held
// on the new one, and the shopping line follows.
// AI-REACH: exempt media - picks among the yarns the pattern page shows for one requirement; the assistant reserves through inventory:reserve-stock
projectsRouter.post(
  "/:id/needs/:needId/use",
  asyncHandler(async (req, res) => {
    const parsed = UseBody.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const userId = sessionUser(req)?.id ?? null;
    const projectId = req.params.id ?? "";
    const r = await useYarn(ctx.org.id, userId, projectId, req.params.needId ?? "", parsed.data.part_id, {
      ...(parsed.data.used_so_far_m != null ? { m: parsed.data.used_so_far_m } : {}),
      ...(parsed.data.used_so_far_units != null ? { units: parsed.data.used_so_far_units } : {}),
    });
    if (!r.ok) {
      res.status(409).json({ error: { code: "cannot_use", message: r.error } });
      return;
    }
    res.json(await withMatches(ctx.org.id, userId, projectId, await readPatternNeedsState(ctx.org.id, projectId, userId)));
  }),
);

// Put what this requirement is missing on the shopping list.
// AI-REACH: exempt media - the assistant adds to a list through lists:add-item
projectsRouter.post(
  "/:id/needs/:needId/shop",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    const userId = sessionUser(req)?.id ?? null;
    const projectId = req.params.id ?? "";
    const r = await syncShoppingLine(ctx.org.id, userId, projectId, req.params.needId ?? "", { add: true });
    if (!r.ok) {
      res.status(409).json({ error: { code: "cannot_list", message: r.error } });
      return;
    }
    res.json({ ...r, ...(await withMatches(ctx.org.id, userId, projectId, await readPatternNeedsState(ctx.org.id, projectId, userId))) });
  }),
);

// Read the pattern again: every row nobody edited is replaced.
// AI-REACH: exempt media - re-reads the pattern PDF the person is looking at; the assistant edits needs through the needs routes
projectsRouter.post(
  "/:id/needs/read",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    const projectId = req.params.id ?? "";
    const fileId = await latestPatternFileId(ctx.org.id, projectId);
    if (!fileId) {
      res.status(404).json({ error: { code: "no_pattern_file", message: "No pattern PDF is attached to this pattern. Upload one first." } });
      return;
    }
    res.json(await readPatternNow(ctx.org.id, projectId, fileId, sessionUser(req)?.id ?? null));
  }),
);

const NeedFields = z.object({
  kind: z.enum(["yarn", "hook", "needle", "notion"]),
  label: z.string().max(80).nullable().optional(),
  brand: z.string().max(120).nullable().optional(),
  product: z.string().max(120).nullable().optional(),
  color: z.string().max(120).nullable().optional(),
  color_code: z.string().max(40).nullable().optional(),
  weight: z.string().max(40).nullable().optional(),
  fiber: z.string().max(40).nullable().optional(),
  quantity: z.number().positive().nullable().optional(),
  quantity_unit: z.string().max(20).nullable().optional(),
  unit_length_m: z.number().positive().nullable().optional(),
  length_m: z.number().positive().nullable().optional(),
  size_mm: z.number().positive().max(50).nullable().optional(),
  size_label: z.string().max(20).nullable().optional(),
});
const NeedCreate = NeedFields;
/** An edit; `length_choice` picks one of the per-ball lengths the pattern gave
 *  ("solid" / "print"), which sets the per-ball and total length together. */
const NeedUpdate = NeedFields.partial().extend({ length_choice: z.string().max(40).optional() });

async function ensureProject(req: Parameters<typeof tenantDb>[0], id: string) {
  return tenantDb(req)
    .selectFrom("projects_projects")
    .select(["id"])
    .where("id", "=", id)
    .where("instance", "=", instanceOf(req))
    .executeTakeFirst();
}

/** A hand edit to a pattern's needs is a change to the pattern: a share
 *  carries the needs with it (#6252), and hears of a change by the event. */
function needsChanged(req: Parameters<typeof tenantContext>[0], projectId: string): void {
  // event-loss-ok: Task and project services write state and release dependencies directly; this optional activity notice may be missed.
  platform().events.emit("projects.project.updated", { orgId: tenantContext(req).org.id, projectId });
}

// AI-REACH: exempt hand edits to a pattern's needs list on its page; the assistant reads the list through GET /needs
projectsRouter.post(
  "/:id/needs",
  asyncHandler(async (req, res) => {
    const parsed = NeedCreate.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error);
    const projectId = req.params.id ?? "";
    if (!(await ensureProject(req, projectId))) {
      res.status(404).json({ error: { code: "not_found", message: "pattern not found" } });
      return;
    }
    const db = tenantDb(req);
    const last = await db
      .selectFrom("projects_pattern_needs")
      .select((eb) => eb.fn.max("position").as("p"))
      .where("project_id", "=", projectId)
      .executeTakeFirst();
    const d = parsed.data;
    const length = d.length_m ?? (d.quantity != null && d.unit_length_m != null ? Math.round(d.quantity * d.unit_length_m) : null);
    const row = await db
      .insertInto("projects_pattern_needs")
      .values({ ...d, length_m: length, project_id: projectId, position: Number(last?.p ?? -1) + 1, source: "hand", edited: true } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    const items = await listNeeds(db, projectId);
    needsChanged(req, projectId);
    res.status(201).json(items.find((n) => n.id === row.id));
  }),
);

// AI-REACH: exempt hand edits to a pattern's needs list on its page; the assistant reads the list through GET /needs
projectsRouter.patch(
  "/:id/needs/:needId",
  asyncHandler(async (req, res) => {
    const parsed = NeedUpdate.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error);
    const projectId = req.params.id ?? "";
    const db = tenantDb(req);
    const cur = (await listNeeds(db, projectId)).find((n) => n.id === req.params.needId);
    if (!cur) {
      res.status(404).json({ error: { code: "not_found", message: "no such need on this pattern" } });
      return;
    }
    const { length_choice, ...fields } = parsed.data;
    const patch: Record<string, unknown> = { ...fields, edited: true, updated_at: new Date() };
    if (length_choice !== undefined) {
      const pick = (cur.length_choices ?? []).find((c) => c.label === length_choice);
      if (!pick) {
        res.status(400).json({ error: { code: "bad_choice", message: `The pattern gives no "${length_choice}" length.` } });
        return;
      }
      patch.unit_length_m = pick.unit_length_m;
    }
    const quantity = "quantity" in fields ? fields.quantity : cur.quantity;
    const unit = (patch.unit_length_m as number | null | undefined) ?? ("unit_length_m" in fields ? fields.unit_length_m : cur.unit_length_m);
    if (!("length_m" in fields) && ("quantity" in fields || "unit_length_m" in patch)) {
      patch.length_m = quantity != null && unit != null ? Math.round(quantity * unit) : cur.length_m;
    }
    await db.updateTable("projects_pattern_needs").set(patch as never).where("id", "=", cur.id).execute();
    if (cur.list_item_id) await syncShoppingLine(tenantContext(req).org.id, sessionUser(req)?.id ?? null, projectId, cur.id);
    needsChanged(req, projectId);
    res.json((await listNeeds(db, projectId)).find((n) => n.id === cur.id));
  }),
);

// AI-REACH: exempt hand edits to a pattern's needs list on its page; the assistant reads the list through GET /needs
projectsRouter.delete(
  "/:id/needs/:needId",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const projectId = req.params.id ?? "";
    const cur = (await listNeeds(db, projectId)).find((n) => n.id === req.params.needId);
    // Its balls go back to the pool and its shopping line comes off, first.
    if (cur && !cur.settled_at && (cur.part_id || cur.list_item_id)) {
      const orgId = tenantContext(req).org.id;
      const userId = sessionUser(req)?.id ?? null;
      if (cur.part_id) await useYarn(orgId, userId, projectId, cur.id, null);
      await syncShoppingLine(orgId, userId, projectId, cur.id, { withdraw: true }).catch(() => undefined);
    }
    const gone = await db
      .deleteFrom("projects_pattern_needs")
      .where("id", "=", req.params.needId ?? "")
      .where("project_id", "=", req.params.id ?? "")
      .returning("id")
      .executeTakeFirst();
    if (!gone) {
      res.status(404).json({ error: { code: "not_found", message: "no such need on this pattern" } });
      return;
    }
    needsChanged(req, projectId);
    res.status(204).end();
  }),
);

// The "pull the photo out of the pattern" door, kept for the API and the
// assistant. The pull itself runs by itself when a pattern is attached (see
// pattern-photo.ts); this route is the explicit re-run. Body takes an optional
// `file_id` (a specific PDF); otherwise the design's most recent pattern PDF.
const ExtractImagesBody = z.object({ file_id: z.string().uuid().optional() });

// AI-ACTION: projects:read-pattern
projectsRouter.post(
  "/:id/extract-pattern-images",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "projects:read-pattern"))) return;
    const parsed = ExtractImagesBody.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const designId = req.params.id ?? "";

    const fileId = parsed.data.file_id ?? (await latestPatternFileId(ctx.org.id, designId));
    if (!fileId) {
      res.status(404).json({
        error: {
          code: "no_pattern_file",
          message: "No pattern PDF is attached to this design. Upload one first.",
        },
      });
      return;
    }

    // A fresh read every time this door is used: it is the explicit "pull
    // again" (and the AI's), so a recorded below-floor answer does not stick.
    const state = await runPatternPhoto(ctx.org.id, designId, fileId, { force: true });
    if (state.error) {
      res.json({ ok: false, reason: `Couldn't read images from that PDF (${state.error}).`, images: [] });
      return;
    }
    if (state.extracted === 0) {
      res.json({ ok: false, reason: "No usable photos were embedded in that PDF.", images: [] });
      return;
    }
    if (state.photo_file_id === null) {
      res.json({
        ok: false,
        reason:
          state.hero_index === null
            ? `None of the ${state.extracted} images in that PDF looks like a photograph. Open the strip to choose one by hand.`
            : "The design already has a photo; open the strip to swap it.",
        images: [],
        candidates: state.extracted,
      });
      return;
    }
    const used = state.candidates.find((c) => c.index === state.used_index);
    res.status(201).json({
      ok: true,
      file: {
        id: state.photo_file_id,
        width: used?.width ?? 0,
        height: used?.height ?? 0,
        bytes: 0,
        mime_type: "image/png",
      },
      attachment_id: null,
      candidates: state.extracted,
    });
  }),
);

// What the pattern & photos panel renders: the pull's result and the strip
// of alternatives. A design with a pattern and no recorded pull starts one.
projectsRouter.get(
  "/:id/pattern-photo",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    res.json(await readPatternPhotoState(ctx.org.id, req.params.id ?? ""));
  }),
);

projectsRouter.get(
  "/:id/pattern-photo/candidates/:idx/thumb",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    const idx = Number(req.params.idx);
    if (!Number.isInteger(idx) || idx < 0) {
      res.status(400).json({ error: { code: "bad_index", message: "idx must be a non-negative integer" } });
      return;
    }
    const jpeg = await patternPhotoThumb(ctx.org.id, req.params.id ?? "", idx);
    if (!jpeg) {
      res.status(404).json({ error: { code: "not_found", message: "no such candidate" } });
      return;
    }
    res.setHeader("content-type", "image/jpeg");
    res.setHeader("cache-control", "private, max-age=3600");
    res.send(jpeg);
  }),
);

const UsePatternPhotoBody = z.object({ index: z.number().int().min(0) });

// AI-REACH: exempt media - picks among image tiles the user is looking at; the assistant cannot see the strip
projectsRouter.post(
  "/:id/pattern-photo/use",
  asyncHandler(async (req, res) => {
    const parsed = UsePatternPhotoBody.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const r = await usePatternPhoto(ctx.org.id, req.params.id ?? "", parsed.data.index);
    res.status(r.ok ? 201 : 200).json(r);
  }),
);

// Pasted materials text: read into the pattern's needs, its own words first.
// AI-ACTION: projects:read-pattern
projectsRouter.post(
  "/:id/extract-pattern",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "projects:read-pattern"))) return;
    const parsed = ExtractBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const projectId = req.params.id ?? "";
    const r = await readPastedMaterials(ctx.org.id, projectId, parsed.data.text, sessionUser(req)?.id ?? null);
    const state = await readPatternNeedsState(ctx.org.id, projectId, sessionUser(req)?.id ?? null);
    if ("error" in r) {
      res.json({ ai: false, reason: r.error, yarn: [], hooks: [], needs: state.items, read: state.read });
      return;
    }
    res.json(legacyShape({ ...state, read: { ...state.read, status: "ready", method: r.method } }));
  }),
);
