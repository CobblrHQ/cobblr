// /orgs/:slug/instances + /orgs/:slug/entity-kind-overrides
//
// Workspace instance management (the funnel UI's POST target) and
// the presentation-overrides registry (renames / icons / hidden /
// ordering). Both are read-mostly from the web side; CRUD is workspace
// owner/admin only.

import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { readableNameField } from "@cobblr/platform-contract/readable-text";
import { Router } from "express";
import { z } from "zod";
import { InstanceNameRegex } from "@cobblr/platform-contract";
import { requireAuth } from "../auth/middleware.js";
import { withTenant } from "../middleware/tenant.js";
import { requireRole } from "../auth/capability.js";
import { applyScreenLayouts, roleLayoutsFor } from "../platform/role-layouts.js";
import { getMover } from "../platform/move-records.js";
import { bundlesByInstance } from "../platform/bundle-claims.js";
import {
  provisionInstance,
  getInstance,
  listInstances,
  setScanFallback,
  instanceCounts,
  tearDownInstance,
} from "../platform/instances.js";
import { promoteCategory, demoteInstance } from "../platform/instance-promote.js";
import {
  deleteOverride,
  getOverrideConfig,
  listOverrides,
  upsertOverride,
  type OverrideTarget,
} from "../platform/entity-kind-overrides.js";
import { mergeOverrideConfig } from "../platform/override-config-merge.js";
import { intakeFiles, type FileIntakeDecl } from "../platform/instance-file-intake.js";
import { declaredIntake, previewLink, saveLink } from "../platform/link-intake.js";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";

export const instancesRouter = Router({ mergeParams: true });
export const overridesRouter = Router({ mergeParams: true });

// ─────────────────────────── instances ─────────────────────────────

const CreateInstanceBody = z.object({
  module_name: z.string().min(1),
  instance_name: z.string().min(1).regex(InstanceNameRegex),
  display_name: readableNameField(160),
});

/** Shaping instances is builder work: the admin tier, by rank. */
function requireOwnerOrAdmin(req: Request, res: Response): boolean {
  return requireRole(req, res, "owner", "admin");
}

instancesRouter.get(
  "/",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const moduleName =
        typeof req.query.module === "string" ? req.query.module : undefined;
      const orgId = req.tenant!.org.id;
      const items = await listInstances(orgId, moduleName);
      // What the bundle declared for the table (item_noun, qty_unit, faces,
      // nav_group) lives on the instance's override row, not on the instance
      // row, and readers of `config.item_noun` here were getting nothing: the
      // dashboard counted "18 items" and the views chip said "1 item" about a
      // book whose bundle says "book" (2026-09-12). Merged under the row's own
      // config, so a key the instance itself carries still wins.
      const overrides = await listOverrides(orgId);
      const fromBundles = await bundlesByInstance(orgId);
      const declaredByInstance = new Map<string, Record<string, unknown>>();
      for (const o of overrides) {
        if (o.target_kind === "instance" && o.config) declaredByInstance.set(o.target_id, o.config as Record<string, unknown>);
      }
      // Enrich with the primary-item count per instance (null if the module
      // registered no counter): what its list shows, and beside it what it
      // holds, gone things included, which is what "empty" means to the nav.
      const enriched = await Promise.all(
        items.map(async (it) => ({
          ...it,
          config: { ...(declaredByInstance.get(`${it.module_name}:${it.instance_name}`) ?? {}), ...(it.config ?? {}) },
          ...(await instanceCounts(orgId, it.module_name, it.instance_name)),
          // The bundles that made this table: its name in every workspace.
          from_bundles: fromBundles.get(it.instance_name) ?? [],
          // Whether records here can be moved to a sibling instance. A module
          // opts in by registering a mover, so the UI can hide "Move to..."
          // rather than offering an action that would 400. Modules that have
          // not considered their instance-scoped foreign keys stay out.
          movable: getMover(it.module_name) !== undefined,
        })),
      );
      res.json({ items: enriched });
    } catch (err) {
      next(err);
    }
  },
);

// POST /:instance/file-intake — each dropped file becomes a record of this
// table, the file attached to it (platform/instance-file-intake.ts). Takes the
// lines core-files' intake answered, so the files are stored once, by the one
// door, before this runs. Only a table whose bundle declares `file_intake`.
//
// AI-REACH: the person's own drop on a table's import door; the files are
// already theirs and an agent can make records through the kind's own create.
const FileIntakeBody = z.object({
  lines: z
    .array(
      z.object({
        status: z.string().max(40),
        filename: z.string().min(1).max(500),
        path: z.string().max(1000).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
        file_id: z.string().max(100).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
        mime_type: z.string().max(200).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
        zip: z.string().max(500).optional(), // none-refused-ok: absent means the file was dropped loose
      }),
    )
    .max(2000),
  values: z.record(z.string().max(80), z.string().max(200)).optional(),
});

const LinkBody = z.object({ url: z.string().min(1).max(2000) });
const LinkSaveBody = LinkBody.extend({
  keep_images: z.array(z.string().max(2000)).max(20).optional(), // none-refused-ok: absent means keep every picture the page offered
  keep_files: z.array(z.string().max(2000)).max(40).optional(), // none-refused-ok: absent means keep every file the page offered
  name: z.string().max(200).optional(), // none-refused-ok: absent means the page's own title
  values: z.record(z.string().max(80), z.string().max(200)).optional(),
});

// POST /:instance/link/preview — what a pasted page address offers: its name,
// credit, license, pictures and the files it links to. Reads one page and
// changes nothing (platform/link-intake.ts).
//
// UI-SCREEN: /instances/:name (Save from a link, in the box files are dropped on: TableFileIntake)
// AI-ACTION: platform:save-from-link
instancesRouter.post("/:instance/link/preview", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireCapability(req, res, "platform:save-from-link"))) return;
    const parsed = LinkBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "url is required.", details: parsed.error.issues } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const instance = String(req.params.instance ?? "");
    const decl = await declaredIntake(orgId, instance);
    if (!decl?.from_link) {
      res.status(404).json({ error: { code: "no_from_link", message: "This table does not save from a link." } });
      return;
    }
    const out = await previewLink({ orgId, slug: req.tenant!.org.slug, userId: req.session!.id, instance, decl }, parsed.data.url);
    if (!out.ok) {
      res.status(400).json({ error: { code: out.code, message: out.message } });
      return;
    }
    res.json(out.preview);
  } catch (err) {
    next(err);
  }
});

// POST /:instance/link/save — read the page again and keep what the person
// left ticked as ONE record of this table, through the same intake a dropped
// file takes: files deduped by their bytes, the link kept on the record, a
// second save of the same link making nothing new.
//
// UI-SCREEN: /instances/:name (Save from a link, in the box files are dropped on: TableFileIntake)
// AI-ACTION: platform:save-from-link
instancesRouter.post("/:instance/link/save", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireCapability(req, res, "platform:save-from-link"))) return;
    const parsed = LinkSaveBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "invalid_body", message: "url is required.", details: parsed.error.issues } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const instance = String(req.params.instance ?? "");
    const decl = await declaredIntake(orgId, instance);
    if (!decl?.from_link) {
      res.status(404).json({ error: { code: "no_from_link", message: "This table does not save from a link." } });
      return;
    }
    const out = await saveLink(
      { orgId, slug: req.tenant!.org.slug, userId: req.session!.id, instance, decl },
      { url: parsed.data.url, keepImages: parsed.data.keep_images, keepFiles: parsed.data.keep_files, name: parsed.data.name, values: parsed.data.values },
    );
    if (!out.ok) {
      res.status(out.code === "no_name" || out.code === "no_link" || out.code === "bad_link" ? 400 : 502).json({ error: { code: out.code, message: out.message } });
      return;
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// AI-REACH: an upload; the files arrive from the person's device, which the assistant does not hold
instancesRouter.post(
  "/:instance/file-intake",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireRole(req, res, "owner", "admin", "member")) return;
      const parsed = FileIntakeBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: { code: "invalid_body", message: "lines are required.", details: parsed.error.issues } });
        return;
      }
      const orgId = req.tenant!.org.id;
      const instance = String(req.params.instance ?? "");
      const row = (await listInstances(orgId)).find((i) => i.instance_name === instance);
      const declared = row
        ? ((await listOverrides(orgId)).find((o) => o.target_kind === "instance" && o.target_id === `${row.module_name}:${instance}`)?.config as
            | { file_intake?: FileIntakeDecl | null }
            | undefined)
        : undefined;
      const decl = declared?.file_intake;
      if (!row || !decl || !Array.isArray(decl.accept) || !decl.role) {
        res.status(404).json({ error: { code: "no_file_intake", message: "This table does not make records from files." } });
        return;
      }
      const results = await intakeFiles({
        orgId,
        slug: req.tenant!.org.slug,
        userId: req.session!.id,
        instance,
        decl,
        lines: parsed.data.lines,
        values: parsed.data.values,
      });
      res.json({
        results,
        created: results.filter((r) => r.outcome === "created").length,
        existing: results.filter((r) => r.outcome === "existing").length,
        attached: results.filter((r) => r.outcome === "attached").length,
        skipped: results.filter((r) => r.outcome === "skipped").length,
        failed: results.filter((r) => r.outcome === "failed").length,
      });
    } catch (err) {
      next(err);
    }
  },
);

// AI-ACTION: platform:create-instance
instancesRouter.post(
  "/",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!(await requireCapability(req, res, "platform:create-instance"))) return;
      const parsed = CreateInstanceBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: "invalid_body",
            message: invalidBodyMessage(parsed.error.issues),
            details: parsed.error.issues,
          },
        });
        return;
      }
      // The full birth — enabled check, collision check, create, presentation
      // seed — lives in platform/instances.ts (provisionInstance), shared with
      // the platform:create-instance action handler so an instance is born the
      // same way whichever surface asks.
      const result = await provisionInstance({
        orgId: req.tenant!.org.id,
        moduleName: parsed.data.module_name,
        instanceName: parsed.data.instance_name,
        displayName: parsed.data.display_name,
      });
      if (!result.ok) {
        res.status(result.code === "instance_name_taken" ? 409 : 400).json({
          error: { code: result.code, message: result.message },
        });
        return;
      }
      res.status(201).json(result.instance);
    } catch (err) {
      next(err);
    }
  },
);

// A category that outgrew its table gets one of its own — and can be folded back.
//
// The pair is deliberately symmetric: promote → demote → promote must land you
// exactly where you started. That reversibility is the whole point. It means you
// don't have to decide your table structure before you've scanned anything; you
// scan, categories emerge from real data, and the ones that earn a table get one.
const PromoteBody = z.object({
  category: z.string().min(1).max(60),
  instance_name: z.string().min(1).regex(InstanceNameRegex),
  display_name: readableNameField(160),
});

// AI-ACTION: platform:promote-category
// UI-SCREEN: /configuration/presentation (Organise, give category its own list)
instancesRouter.post(
  "/:instanceName/promote-category",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!(await requireCapability(req, res, "platform:promote-category"))) return;
      const parentInstance = req.params.instanceName;
      const parsed = PromoteBody.safeParse(req.body);
      if (!parentInstance || !parsed.success) {
        res.status(400).json({
          error: { code: "invalid_body", message: invalidBodyMessage(parsed.error?.issues), details: parsed.error?.issues },
        });
        return;
      }
      const collision = await getInstance(req.tenant!.org.id, parsed.data.instance_name);
      if (collision) {
        res.status(409).json({
          error: {
            code: "instance_name_taken",
            message: `Instance name '${parsed.data.instance_name}' is already used by ${collision.module_name}.`,
          },
        });
        return;
      }
      const out = await promoteCategory({
        orgId: req.tenant!.org.id,
        parentInstance,
        category: parsed.data.category,
        instanceName: parsed.data.instance_name,
        displayName: parsed.data.display_name,
      });
      res.status(201).json(out);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "instance_not_found" || code === "no_schema") {
        res.status(400).json({ error: { code, message: (err as Error).message } });
        return;
      }
      next(err);
    }
  },
);

const DemoteBody = z.object({
  parent_instance: z.string().min(1),
  /** The category the demoted items take on. Defaults to the instance's display
   *  name — it IS the category, that's why it was promoted. */
  category: z.string().min(1).max(60).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
});

// AI-ACTION: platform:demote-category
// UI-SCREEN: /configuration/presentation (Organise, fold this list into another)
instancesRouter.post(
  "/:instanceName/demote-to-category",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!(await requireCapability(req, res, "platform:demote-category"))) return;
      const instanceName = req.params.instanceName;
      const parsed = DemoteBody.safeParse(req.body);
      if (!instanceName || !parsed.success) {
        res.status(400).json({
          error: { code: "invalid_body", message: invalidBodyMessage(parsed.error?.issues), details: parsed.error?.issues },
        });
        return;
      }
      const inst = await getInstance(req.tenant!.org.id, instanceName);
      if (!inst) {
        res.status(404).json({ error: { code: "not_found", message: "instance not found" } });
        return;
      }
      const out = await demoteInstance({
        orgId: req.tenant!.org.id,
        instanceName,
        parentInstance: parsed.data.parent_instance,
        category: parsed.data.category ?? inst.display_name,
      });
      res.json(out);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "instance_not_found" || code === "is_default" || code === "bad_parent" || code === "no_schema") {
        res.status(400).json({ error: { code, message: (err as Error).message } });
        return;
      }
      next(err);
    }
  },
);

// Designate this instance as its module's scan catch-all — where a scan that
// matches no table IN PARTICULAR lands, to then be told apart by its category.
// Exclusive per module; setting a new one clears the old.
// AI-ACTION: platform:set-scan-fallback
instancesRouter.post(
  "/:instanceName/scan-fallback",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!(await requireCapability(req, res, "platform:set-scan-fallback"))) return;
      const instanceName = req.params.instanceName;
      if (!instanceName) {
        res.status(400).json({ error: { code: "missing_id", message: "instance name required" } });
        return;
      }
      const inst = await setScanFallback(req.tenant!.org.id, instanceName);
      res.json(inst);
    } catch (err) {
      if ((err as { code?: string }).code === "instance_not_found") {
        res.status(404).json({ error: { code: "not_found", message: "instance not found" } });
        return;
      }
      next(err);
    }
  },
);

// AI-REACH: deleting a whole list and everything filed in it. Folding it back
// into another list is the door for "I don't want this any more", and it keeps
// the records; this one does not.
instancesRouter.delete(
  "/:instanceName",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireOwnerOrAdmin(req, res)) return;
      const instanceName = req.params.instanceName;
      if (!instanceName) {
        res.status(400).json({ error: { code: "missing_id", message: "instance name required" } });
        return;
      }
      const inst = await getInstance(req.tenant!.org.id, instanceName);
      if (!inst) {
        res.status(404).json({ error: { code: "not_found", message: "instance not found" } });
        return;
      }
      if (inst.is_default) {
        res.status(400).json({
          error: {
            code: "cannot_delete_default",
            message: `Cannot delete the default instance '${instanceName}' — disable the module instead.`,
          },
        });
        return;
      }
      // Full teardown via the SHARED helper: tenant-side rows for this
      // instance, the workspace_module_instances row, its presentation
      // override, AND its navbar-menu (nav-heading) membership. Previously this
      // route hand-rolled the first three and silently skipped the membership —
      // so a deleted category lingered in the "Inventory" menu's member table
      // and could resurrect on a same-named recreate. One helper = no drift.
      await tearDownInstance(req.tenant!.org.id, instanceName);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);

// ──────────────────── entity-kind-overrides ────────────────────────

const UpsertOverrideBody = z.object({
  target_kind: z.enum(["entity_kind", "instance", "bundle"]),
  target_id: z.string().min(1),
  display_label: z.string().max(160).nullable().optional(),
  display_label_plural: z.string().max(160).nullable().optional(),
  icon: z.string().max(80).nullable().optional(),
  hidden: z.boolean().optional(),
  nav_order: z.number().int().nullable().optional(),
  // Free-form config, MERGED into whatever is stored rather than replacing it.
  // Send only the keys you own; a key set to null is removed. It used to be
  // written wholesale with a comment asking callers to read-modify-write, and a
  // form that rebuilt the blob from scratch silently dropped the bundle's
  // `item_noun` - a Bookshelf whose button went back to saying "New record".
  // See platform/override-config-merge.ts.
  config: z.record(z.unknown()).optional(),
});

overridesRouter.get(
  "/",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const items = await listOverrides(req.tenant!.org.id);
      // ?for=me is the screens' read: the names this person's role uses. Every
      // other reader gets the workspace's own.
      if (req.query.for !== "me") return void res.json({ items });
      res.json({ items: applyScreenLayouts(items, await roleLayoutsFor(req.tenant!.org.id, req.session!.id, req.tenant!.role)) });
    } catch (err) {
      next(err);
    }
  },
);

// AI-ACTION: platform:rename-thing, platform:set-list-presentation
// One door for many settings: each screen that calls it names the actions
// that cover what it writes (lint:ui-settings-writes-name-their-action).
overridesRouter.put(
  "/",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      const parsed = UpsertOverrideBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: "invalid_body",
            message: invalidBodyMessage(parsed.error.issues),
            details: parsed.error.issues,
          },
        });
        return;
      }
      const configKeys = Object.keys(parsed.data.config ?? {});
      const presentationKeys = ["group_label", "presents_as_top_level", "item_noun", "item_noun_plural"];
      const presentation = parsed.data.icon !== undefined || parsed.data.hidden !== undefined || parsed.data.nav_order !== undefined || configKeys.some((key) => presentationKeys.includes(key));
      const other = parsed.data.display_label !== undefined || parsed.data.display_label_plural !== undefined || configKeys.some((key) => !presentationKeys.includes(key));
      if (presentation && !(await requireCapability(req, res, "platform:set-list-presentation"))) return;
      if ((other || !presentation) && !(await requireCapability(req, res, "platform:rename-thing"))) return;
      const orgId = req.tenant!.org.id;
      const targetKind = parsed.data.target_kind as OverrideTarget;
      // Merge, so a form can only change the keys it sent.
      const config =
        parsed.data.config === undefined
          ? undefined
          : mergeOverrideConfig(
              await getOverrideConfig(orgId, targetKind, parsed.data.target_id),
              parsed.data.config,
            );
      const row = await upsertOverride({
        orgId,
        targetKind,
        targetId: parsed.data.target_id,
        displayLabel: parsed.data.display_label,
        displayLabelPlural: parsed.data.display_label_plural,
        icon: parsed.data.icon,
        hidden: parsed.data.hidden,
        navOrder: parsed.data.nav_order,
        config,
      });
      res.json(row);
    } catch (err) {
      next(err);
    }
  },
);

// AI-REACH: dropping every workspace override on one thing at once (its label,
// icon, nav order, hidden flag). Renaming through platform:rename-thing is the
// door; wiping the row is a settings-screen reset.
overridesRouter.delete(
  "/:targetKind/:targetId",
  requireAuth,
  withTenant,
  async (req, res, next) => {
    try {
      if (!requireOwnerOrAdmin(req, res)) return;
      const tk = req.params.targetKind;
      const tid = req.params.targetId;
      if (tk !== "entity_kind" && tk !== "instance" && tk !== "bundle") {
        res.status(400).json({ error: { code: "invalid_target_kind", message: "bad target_kind" } });
        return;
      }
      if (!tid) {
        res.status(400).json({ error: { code: "missing_id", message: "target_id required" } });
        return;
      }
      await deleteOverride(req.tenant!.org.id, tk as OverrideTarget, tid);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);

// Tiny type punning so TS doesn't complain about req in the helpers
// defined above the imports.
type Request = import("express").Request;
type Response = import("express").Response;
