import { Router } from "express";
import { z } from "zod";
import { imagePathField } from "@cobblr/platform-contract/image-reference";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { instanceOf, sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { routeUnknownToMetadata, refuseUnknownFields, coerceMetadata, withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { byName } from "@cobblr/platform-contract/name-order";
import { RECORD_NOTES_MAX } from "@cobblr/platform-contract/record-limits";

export const recordsRouter = Router({ mergeParams: true });

// Block the read-only `guest` role from every mutating request on this
// router (covers both the direct mount and the instance-items dispatch
// path). Finer per-action roles can layer on top.
recordsRouter.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
  }
  next();
});

export const RecordCreate = z.object({
  name: z.string().min(1).max(200),
  image_path: imagePathField().nullable().optional(),
  notes: z.string().max(RECORD_NOTES_MAX).nullable().optional(),
  location_id: z.string().uuid().nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
});

const RECORD_NATIVE_KEYS = new Set(Object.keys(RecordCreate.shape));
export const RecordUpdate = RecordCreate.partial();

recordsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const page = readListPage(req.query);
    let list = db
      .selectFrom("records_records")
      .selectAll()
      .select(sql<string>`count(*) over()`.as(TOTAL_COLUMN))
      .where("instance", "=", instanceOf(req));
    // What was sold or given away is out of the list unless asked for.
    if (req.query.include_retired !== "true") list = list.where("archived", "=", false);
    const rows = await list
      .orderBy(byName("name"))
      .orderBy("id")
      .limit(page.limit)
      .offset(page.offset)
      .execute();
    res.json(pagedAnswer(rows, page));
  }),
);

recordsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .selectFrom("records_records")
      .selectAll()
      .where("id", "=", id)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "record not found" } });
      return;
    }
    res.json(row);
  }),
);

// AI-REACH: crud
recordsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    await refuseUnknownFields(req, req.body, RECORD_NATIVE_KEYS, "records:record");
    const routed = routeUnknownToMetadata(req.body, RECORD_NATIVE_KEYS);
    const parsed = RecordCreate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    // Create-then-place: location rides the placement seam
    // (placement-cutover-plan step 1); place() mirrors the legacy column.
    const { location_id: createLocationId, ...createRest } = parsed.data;
    const inserted = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const inserted = await trx
        .insertInto("records_records")
        .values({
          ...createRest,
          instance: instanceOf(req),
          metadata: parsed.data.metadata ?? {},
        } as never)
        .returningAll()
        .executeTakeFirstOrThrow();
      await log({
        orgId: ctx.org.id,
        userId: sessionUser(req).id,
        action: "record_created",
        ref: { module: "records", entityType: "record", entityId: inserted.id },
        diff: { name: parsed.data.name },
      });
      return inserted;
    });

    if (createLocationId) {
      try {
        await platform().placement.place({
          orgId: ctx.org.id,
          containee: { kind: "records:record", id: inserted.id },
          container: { kind: "core-locations:location", id: createLocationId },
        });
        (inserted as { location_id?: string | null }).location_id = createLocationId;
      } catch {
        await db.updateTable("records_records").set({ location_id: createLocationId }).where("id", "=", inserted.id).execute();
        (inserted as { location_id?: string | null }).location_id = createLocationId;
      }
    }
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    platform().events.emit("records.record.added", {
      orgId: ctx.org.id,
      recordId: inserted.id,
      // Which collection: a wire on one collection's "record is deleted"
      // cannot look a gone record up to tell (wire-lifecycle.ts).
      instance: instanceOf(req),
    });
    res.status(201).json(inserted);
  }),
);

// AI-REACH: crud
recordsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    await refuseUnknownFields(req, req.body, RECORD_NATIVE_KEYS, "records:record");
    const routed = routeUnknownToMetadata(req.body, RECORD_NATIVE_KEYS);
    const parsed = RecordUpdate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);

    // Read the current row FIRST — the before-image for the change event AND
    // the source of truth for server-managed fields (metadata is written
    // wholesale; a stale client value must not clobber a server-stamped one).
    // Same pattern as assets' PATCH.
    const before = await db
      .selectFrom("records_records")
      .selectAll()
      .where("id", "=", id)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!before) {
      res.status(404).json({ error: { code: "not_found", message: "record not found" } });
      return;
    }

    const smNames = await platform().entities.serverManagedFields(ctx.org.id, "records:record");
    const beforeMeta = coerceMetadata((before as { metadata?: unknown }).metadata);

    // Location changes ride the placement seam instead of the column write;
    // parsed.data stays intact so the activity diff and the change-event bags
    // still carry the transition.
    const { location_id: patchLocationId, ...patchRest } = parsed.data;
    const updated = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const updated = await trx
        .updateTable("records_records")
        // The custom fields MERGE into the live row: a partial edit never
        // replaces the bag (withMetadataMerged, #3625).
        .set(withMetadataMerged({ ...patchRest, updated_at: new Date() } as Record<string, unknown>, smNames) as never)
        .where("id", "=", id)
        .where("instance", "=", instanceOf(req))
        .returningAll()
        .executeTakeFirst();
      if (updated) await log({
        orgId: ctx.org.id,
        userId: sessionUser(req).id,
        action: "record_updated",
        ref: { module: "records", entityType: "record", entityId: id },
        diff: parsed.data,
        before,
      });
      return updated;
    });
    if (!updated) {
      res.status(404).json({ error: { code: "not_found", message: "record not found" } });
      return;
    }

    if (patchLocationId !== undefined) {
      try {
        if (patchLocationId) {
          await platform().placement.place({
            orgId: ctx.org.id,
            containee: { kind: "records:record", id },
            container: { kind: "core-locations:location", id: patchLocationId },
          });
        } else {
          await platform().placement.remove({
            orgId: ctx.org.id,
            containee: { kind: "records:record", id },
          });
        }
      } catch {
        await db.updateTable("records_records").set({ location_id: patchLocationId ?? null }).where("id", "=", id).execute();
      }
      (updated as { location_id?: string | null }).location_id = patchLocationId ?? null;
    }
    // Flat before/after bags (native columns + flattened metadata) so a
    // transition wire can compare {{event.before.x}} vs {{event.after.x}}.
    // AWAITED: a reactor writes back to this record and the client re-reads
    // right after — the wire must finish first.
    const nativeChanges: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed.data)) {
      if (v !== undefined && k !== "metadata") nativeChanges[k] = v;
    }
    const afterMeta = coerceMetadata((updated as { metadata?: unknown }).metadata);
    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    await platform().events.emit("records.record.updated", {
      orgId: ctx.org.id,
      recordId: id,
      instance: instanceOf(req),
      before: { ...before, ...beforeMeta },
      after: { ...before, ...nativeChanges, ...afterMeta },
    });
    res.json(updated);
  }),
);

// AI-REACH: crud
recordsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const deleted = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const deleted = await trx
        .deleteFrom("records_records")
        .where("id", "=", id)
        .where("instance", "=", instanceOf(req))
        .returning("id")
        .executeTakeFirst();
      if (deleted) await log({
        orgId: ctx.org.id,
        userId: sessionUser(req).id,
        action: "record_deleted",
        ref: { module: "records", entityType: "record", entityId: id },
      });
      return deleted;
    });
    if (!deleted) {
      res.status(404).json({ error: { code: "not_found", message: "record not found" } });
      return;
    }

    // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
    platform().events.emit("records.record.deleted", {
      orgId: ctx.org.id,
      recordId: id,
      // Which collection: a wire on one collection's "record is deleted"
      // cannot look a gone record up to tell (wire-lifecycle.ts).
      instance: instanceOf(req),
    });
    res.status(204).end();
  }),
);
