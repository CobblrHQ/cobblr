// /api/v1/orgs/:slug/modules/core-templates/templates
//
// CRUD + the killer `/:id/instantiate` endpoint that POSTs the
// template's defaults (merged with caller overrides) to the target
// kind's create endpoint, then attaches default_tags polymorphically.

import { Router } from "express";
import { z } from "zod";
import { sql } from "kysely";
import { platform, type EntityKindRecord } from "@cobblr/platform-contract";
import { bearer, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { refusalOf } from "@cobblr/platform-contract/self-call-refusal";
import { byName } from "@cobblr/platform-contract/name-order";

export const templatesRouter = Router({ mergeParams: true });

const TemplateCreate = z.object({
  target_kind: z.string().min(1).max(120),
  name: z.string().min(1).max(160),
  description: z.string().max(2_000).nullable().optional(),
  defaults: z.record(z.unknown()).optional(),
  default_tags: z.array(z.string().min(1)).max(50).optional(),
  position: z.number().int().optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
});

const TemplateUpdate = TemplateCreate.partial();

const Instantiate = z.object({
  /** Caller's overrides — merged on top of defaults at instantiate
   *  time. The shape is exactly what the target kind's create
   *  endpoint accepts; the merged body is sent verbatim. */
  overrides: z.record(z.unknown()).optional(),
  instance: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(80).optional(),
  scan_item_id: z.string().uuid().optional(),
});

// Map (entity_kind) → (module, create endpoint path). Templates need
// to know where to POST when instantiating. The kinds first-party modules
// have always taken; any other primary kind with a create endpoint is found
// in the registry by createPathOf below.
const KIND_CREATE_ENDPOINTS: Record<string, string> = {
  "inventory:part": "inventory/parts",
  "machines:machine": "machines/machines",
  "assets:asset": "assets/assets",
  "projects:project": "projects/projects",
  "projects:task": "projects/tasks",
  "purchases:order": "purchases/orders",
  "core-locations:location": "core-locations/locations",
};

/** Where a template for this kind makes a record: the fixed paths first, then any
 *  primary kind the registry says can be created (its module-relative create
 *  endpoint), so a module's kind needs no edit here to take templates (#6755). */
export function createPathOf(kindId: string, kind: EntityKindRecord | null): string | null {
  const fixed = KIND_CREATE_ENDPOINTS[kindId];
  if (fixed) return fixed;
  const create = kind?.endpoints?.create;
  if (!kind || !kind.is_primary || kind.instance_name || !create || create.includes("{")) return null;
  return `${kind.module_name}/${create.replace(/^\/+/, "")}`;
}

// The kinds a template can be made for in this workspace, in the words a person
// uses: the one answer the editor and instantiate share.
templatesRouter.get(
  "/kinds",
  asyncHandler(async (req, res) => {
    const kinds = await platform().entities.listKindsForOrg(tenantContext(req).org.id);
    res.json({
      items: kinds
        .filter((k) => createPathOf(k.id, k))
        .map((k) => ({ id: k.id, display_name: k.display_name, display_name_plural: k.display_name_plural })),
    });
  }),
);

templatesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const kindFilter = typeof req.query.target_kind === "string" ? req.query.target_kind : null;
    let q = db.selectFrom("core_templates_templates").selectAll();
    if (kindFilter) q = q.where("target_kind", "=", kindFilter);
    const items = await q.orderBy("target_kind").orderBy("position").orderBy(byName("name")).execute();
    res.json({ items });
  }),
);

templatesRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .selectFrom("core_templates_templates")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "template not found" } });
      return;
    }
    res.json(row);
  }),
);

// AI-ACTION: core-templates:save-template
templatesRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-templates:save-template"))) return;
    const parsed = TemplateCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const db = tenantDb(req);
    const row = await db
      .insertInto("core_templates_templates")
      .values({
        target_kind: parsed.data.target_kind,
        name: parsed.data.name,
        description: parsed.data.description ?? null,
        defaults: sql`${JSON.stringify(parsed.data.defaults ?? {})}::jsonb` as never,
        default_tags: sql`${JSON.stringify(parsed.data.default_tags ?? [])}::jsonb` as never,
        position: parsed.data.position ?? 0,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-templates.template.created", {
      orgId: ctx.org.id,
      templateId: row.id,
      targetKind: row.target_kind,
    });
    res.status(201).json(row);
  }),
);

// AI-ACTION: core-templates:save-template
templatesRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-templates:save-template"))) return;
    const parsed = TemplateUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const ctx = tenantContext(req);
    const db = tenantDb(req);
    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (parsed.data.target_kind !== undefined) patch.target_kind = parsed.data.target_kind;
    if (parsed.data.name !== undefined) patch.name = parsed.data.name;
    if (parsed.data.description !== undefined) patch.description = parsed.data.description;
    if (parsed.data.defaults !== undefined) {
      patch.defaults = sql`${JSON.stringify(parsed.data.defaults)}::jsonb` as never;
    }
    if (parsed.data.default_tags !== undefined) {
      patch.default_tags = sql`${JSON.stringify(parsed.data.default_tags)}::jsonb` as never;
    }
    if (parsed.data.position !== undefined) patch.position = parsed.data.position;
    const row = await db
      .updateTable("core_templates_templates")
      .set(patch as never)
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "template not found" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-templates.template.updated", {
      orgId: ctx.org.id,
      templateId: row.id,
    });
    res.json(row);
  }),
);

// AI-ACTION: core-templates:delete-template
templatesRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-templates:delete-template"))) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const ctx = tenantContext(req);
    const db = tenantDb(req);
    const row = await db
      .deleteFrom("core_templates_templates")
      .where("id", "=", id)
      .returning(["id"])
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "template not found" } });
      return;
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-templates.template.deleted", {
      orgId: ctx.org.id,
      templateId: id,
    });
    res.status(204).end();
  }),
);

// The interesting one. POSTs to the target kind's create endpoint
// with (defaults ∪ overrides), then attaches default_tags via
// core-tags' polymorphic attachments table. Returns the created
// entity verbatim.
// AI-REACH: exempt — re-issues the person's own sign-in to the target kind's
// create door, which an assistant has none of; the assistant makes the same
// record with create_record from the template's values and tags, which
// get_workspace_setup (part: "templates") reads out
templatesRouter.post(
  "/:id/instantiate",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const parsed = Instantiate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const ctx = tenantContext(req);
    const token = bearer(req);
    if (!token) {
      res.status(401).json({ error: { code: "no_auth", message: "Bearer token required" } });
      return;
    }
    const db = tenantDb(req);
    const tmpl = await db
      .selectFrom("core_templates_templates")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!tmpl) {
      res.status(404).json({ error: { code: "not_found", message: "template not found" } });
      return;
    }
    const targetKind = await platform().entities.getKind(tmpl.target_kind);
    const createPath = createPathOf(tmpl.target_kind, targetKind);
    if (!createPath) {
      res.status(400).json({
        error: {
          code: "unknown_target_kind",
          message: "That kind of thing cannot be made from a template.",
        },
      });
      return;
    }

    // Merge order: defaults first, overrides win. Shallow merge —
    // nested objects (e.g. metadata) get replaced, not deep-merged.
    // Callers that want to merge metadata themselves can do so on
    // the client side before sending the overrides body.
    const body = {
      ...(tmpl.defaults as Record<string, unknown>),
      ...((parsed.data.overrides ?? {}) as Record<string, unknown>),
    };

    // Re-issue through the api against the SAME bearer token so the
    // call goes through requireAuth + withTenant + role gating
    // already on the target endpoint. URL is workspace-scoped and
    // points at this same host.
    const baseUrl = selfOrigin();
    const [sourceModule, sourceType] = tmpl.target_kind.split(":");
    const instance = parsed.data.instance;
    if (instance) {
      const instances = await platform().instances.list(ctx.org.id);
      if (!targetKind?.is_primary || !instances.some((i) => i.instance_name === instance && i.module_name === sourceModule)) {
        res.status(400).json({ error: { code: "wrong_instance", message: "This collection does not accept this template." } });
        return;
      }
    }
    const scanItemId = parsed.data.scan_item_id;
    const createUrl = scanItemId
      ? `${baseUrl}/api/v1/orgs/${ctx.org.slug}/modules/core-scan/inbox/${scanItemId}/confirm`
      : instance
        ? `${baseUrl}/api/v1/orgs/${ctx.org.slug}/instances/${instance}/items`
        : `${baseUrl}/api/v1/orgs/${ctx.org.slug}/modules/${createPath}`;
    const createBody = scanItemId ? {
      target_module: sourceModule,
      target_kind: sourceType,
      ...(instance ? { instance } : {}),
      ...(typeof body.name === "string" && body.name ? { name: body.name } : {}),
      extras: body,
    } : body;

    const createRes = await apiFetch(createUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(createBody),
    });
    if (!createRes.ok) {
      // The record's own refusal, in its words (#9413).
      const refused = await refusalOf(createRes, "The record could not be made from this template. Try again.");
      res.status(refused.status).json({
        error: {
          code: "create_failed",
          message: refused.message,
        },
      });
      return;
    }
    const result = await createRes.json() as { id?: string; created?: { id?: string } };
    const created = scanItemId ? result.created ?? {} : result;

    // Apply default tags polymorphically through core-tags. The
    // (source_module, source_type) come from splitting target_kind.
    const tags = tmpl.default_tags as string[];
    if (created.id && sourceModule && sourceType && tags.length > 0) {
      for (const tagName of tags) {
        try {
          await apiFetch(
            `${baseUrl}/api/v1/orgs/${ctx.org.slug}/modules/core-tags/attachments`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                tag_name: tagName,
                source_module: instance ?? sourceModule,
                source_type: instance ? "item" : sourceType,
                source_id: created.id,
              }),
            },
          );
          // 409 (already tagged) is fine — idempotent. Other errors
          // are non-fatal; the entity is created, tagging is best-
          // effort.
        } catch (err) {
          console.error(
            `[core-templates] tag "${tagName}" attach failed:`,
            (err as Error).message,
          );
        }
      }
    }

    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    void platform().events.emit("core-templates.template.instantiated", {
      orgId: ctx.org.id,
      templateId: tmpl.id,
      targetKind: tmpl.target_kind,
      entityId: created.id,
    });

    res.status(201).json(created);
  }),
);
