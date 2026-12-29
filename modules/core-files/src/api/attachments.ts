import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// /attachments — polymorphic "this file is the X of that entity".
//
// One row per (file, entity, role). role is open-ended free text;
// common values: 'hero', 'avatar', 'gallery'. NULL role means "primary
// attachment". For galleries (>1 file per entity with same role), use
// role='gallery' and rely on sort_order for ordering.

import { photoSourceOf } from "./photo-source.js";
import { Router } from "express";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { requireCapability } from "@cobblr/platform-contract/action-gate";

export const attachmentsRouter = Router({ mergeParams: true });

const AttachmentCreate = z.object({
  file_id: z.string().uuid(),
  source_module: z.string().min(1).max(80),
  source_type: z.string().min(1).max(80),
  source_id: z.string().uuid(),
  role: z.string().min(1).max(40).nullable().optional(),
  sort_order: z.number().int().min(0).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
});

// AI-ACTION: core-files:attach-file
attachmentsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const started = performance.now();
    if (!(await requireCapability(req, res, "core-files:attach-file"))) return;
    const parsed = AttachmentCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);

    // Verify the referenced file exists and isn't soft-deleted.
    const file = await db
      .selectFrom("core_files_files")
      .select("id")
      .where("id", "=", parsed.data.file_id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!file) {
      res.status(404).json({
        error: { code: "file_not_found", message: "no such file" },
      });
      return;
    }

    try {
      const row = await db.transaction().execute(async trx => {
        const row = await trx
          .insertInto("core_files_attachments")
          .values({
            file_id: parsed.data.file_id,
            source_module: parsed.data.source_module,
            source_type: parsed.data.source_type,
            source_id: parsed.data.source_id,
            role: parsed.data.role ?? null,
            sort_order: parsed.data.sort_order ?? 0,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        if (row) await keepEvent(trx, `core-files:${row.id}`, "core-files.attachment.created", {
          orgId: ctx.org.id,
          attachmentId: row.id,
          fileId: row.file_id,
          source_module: row.source_module,
          source_type: row.source_type,
          source_id: row.source_id,
          role: row.role,
        });
        return row;
      });
      const insertedAt = performance.now();
      await deliverKeptEvents(ctx.org.id, db, [`core-files:${row.id}`]);
      const persistMs = Math.round(insertedAt - started), subscribersMs = Math.round(performance.now() - insertedAt);
      res.append("Server-Timing", `persist;dur=${persistMs}, subscribers;dur=${subscribersMs}`);
      console.info(`[files] attachment timing: ${JSON.stringify({ persist_ms: persistMs, subscribers_ms: subscribersMs, total_ms: Math.round(performance.now() - started) })}`);
      res.status(201).json(row);
    } catch (err) {
      // Unique violation = already attached with that role.
      if (
        typeof err === "object" &&
        err &&
        (err as { code?: string }).code === "23505"
      ) {
        res.status(409).json({
          error: {
            code: "already_attached",
            message: "This file is already attached to that entity with that role.",
          },
        });
        return;
      }
      throw err;
    }
  }),
);

attachmentsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    // List by entity is the most common query — require both type
    // and id, or all three (module + type + id).
    const sourceModule = typeof req.query.source_module === "string" ? req.query.source_module : null;
    const sourceType = typeof req.query.source_type === "string" ? req.query.source_type : null;
    const sourceId = typeof req.query.source_id === "string" ? req.query.source_id : null;
    if (!sourceType || !sourceId) {
      res.status(400).json({
        error: {
          code: "missing_filter",
          message: "?source_type=...&source_id=... required (source_module optional)",
        },
      });
      return;
    }
    let q = db
      .selectFrom("core_files_attachments as fa")
      .innerJoin("core_files_files as f", "f.id", "fa.file_id")
      .select([
        "fa.id as id",
        "fa.file_id as file_id",
        "fa.source_module as source_module",
        "fa.source_type as source_type",
        "fa.source_id as source_id",
        "fa.role as role",
        "fa.sort_order as sort_order",
        "fa.created_at as created_at",
        "f.filename as filename",
        "f.mime_type as mime_type",
        "f.kind as kind",
        "f.width as width",
        "f.height as height",
        "f.size_bytes as size_bytes",
        "f.variants as variants",
        "f.metadata as metadata",
      ])
      .where("fa.source_type", "=", sourceType)
      .where("fa.source_id", "=", sourceId)
      .where("f.deleted_at", "is", null)
      .orderBy("fa.sort_order", "asc")
      .orderBy("fa.created_at", "asc");
    if (sourceModule) q = q.where("fa.source_module", "=", sourceModule);
    const items = await q.execute();
    // The record's main photo, so a photo strip can lead with it and star it
    // (#4515). Asked of the record itself through the entities seam; a record
    // whose main photo was never attached (set before photos were kept) still
    // gets it, with its file's own source.
    let main: { image_path: string; file_id: string | null; attached: boolean; filename: string | null; photo_source: ReturnType<typeof photoSourceOf> } | null = null;
    if (sourceModule) {
      const e = await platform().entities.lookup(tenantContext(req).org.id, `${sourceModule}:${sourceType}`, sourceId).catch(() => null);
      const imagePath = (e?.image_path ?? (e?.fields as { image_path?: unknown } | undefined)?.image_path ?? null) as string | null;
      if (imagePath) {
        const fileId = /\/core-files\/files\/([0-9a-f-]{36})\/raw/i.exec(imagePath)?.[1]?.toLowerCase() ?? null;
        const att = fileId ? items.find((i) => i.file_id === fileId) : undefined;
        const file = fileId && !att ? await db.selectFrom("core_files_files").select(["filename", "metadata"]).where("id", "=", fileId).where("deleted_at", "is", null).executeTakeFirst() : undefined;
        if (!fileId || att || file) {
          main = { image_path: imagePath, file_id: fileId, attached: !!att, filename: att?.filename ?? file?.filename ?? null, photo_source: photoSourceOf(att?.metadata ?? file?.metadata) };
        }
      }
    }
    res.json({
      main,
      // Where each picture came from, when that was stored with it; never
      // the rest of the file's field bag, which has its own page.
      items: items.map(({ metadata, ...r }) => ({ ...r, size_bytes: Number(r.size_bytes), photo_source: photoSourceOf(metadata) })),
    });
  }),
);

// AI-ACTION: core-files:detach-file
attachmentsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-files:detach-file"))) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const row = await db
      .deleteFrom("core_files_attachments")
      .where("id", "=", id)
      .returning(["id", "file_id", "source_module", "source_type", "source_id", "role"])
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "attachment not found" } });
      return;
    }
    // event-loss-ok: The file or link is already saved or removed; this optional Files notice does not drive attachment parsing, whose creation event is kept.
    await platform().events.emit("core-files.attachment.deleted", {
      orgId: ctx.org.id,
      attachmentId: row.id,
      fileId: row.file_id,
      source_module: row.source_module,
      source_type: row.source_type,
      source_id: row.source_id,
      role: row.role,
    });
    res.status(204).end();
  }),
);
