// /locations CRUD + tree-aware reads. Tracks depth server-side so
// callers don't need a recursive CTE to render the tree.

import { Router } from "express";
import { z } from "zod";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { DUPLICATE_SIBLING, duplicateSiblingMessage, siblingNamed, siblingNamedEarly } from "./siblings.js";
import { insertPlace, withPlaceLock } from "@cobblr/platform-contract/place-lock";
import { asyncHandler, badBody, requireCapability, requireRole } from "./util.js";
import { deletePlace, restoreDeletedPlace, whatGoesWith } from "./place-delete.js";
import { MoveRefused, moveEverything, putBackEverything, readMoveResult } from "./move-everything.js";
import { placeGone, type MergedInto } from "./place-gone.js";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { movePlace, PlaceMoveRefused } from "./place-move.js";
import { LocationCreate, LocationUpdate } from "./location-fields.js";
import { customFieldsToMetadata } from "@cobblr/platform-contract/entity-metadata";
import { byName } from "@cobblr/platform-contract/name-order";
import { testPauseHere } from "@cobblr/platform-contract/test-faults";

export const locationsRouter = Router({ mergeParams: true });

/** The ids of one parent's children, in the order they should appear.
 *  Shared with the core-locations:reorder ACTION so a person dragging in the
 *  tree and the assistant reordering by name mean exactly the same thing. */
export const ReorderIds = z.array(z.string().uuid()).min(1).max(2000).refine((ids) => new Set(ids).size === ids.length, "A place can only be in the order once.");

/** Write a sibling group's display order: each id's `position` becomes its
 *  index. Only touches the rows named. Returns the ids that are no place here, if
 *  any, and writes nothing then. */
export async function applyOrder(
  db: ReturnType<typeof tenantDb>,
  ids: string[],
): Promise<string[]> {
  return db.transaction().execute(async (trx) => {
    const here = new Set((await trx.selectFrom("core_locations_locations").select("id").where("id", "in", ids).forUpdate().execute()).map((r) => r.id));
    const stray = ids.filter((id) => !here.has(id));
    if (stray.length > 0) return stray;
    for (let i = 0; i < ids.length; i++) {
      await trx
        .updateTable("core_locations_locations")
        .set({ position: i })
        .where("id", "=", ids[i]!)
        .execute();
    }
    return [];
  });
}

// Columns this module maintains itself. They are declared on the entity kind
// (so they can be read and talked about) and marked readOnly there, but a
// caller can still put one in a request body — and zod STRIPS unknown keys, so
// it vanished before the handler saw it and the update returned 200 with a
// fresh updated_at. Ask Cobb set `position` across twelve racks that way, read
// them back, and correctly reported that nothing had moved.
//
// The entity-writer seam refuses these too (sync-writer.ts). Both paths need
// it: the seam is what the kernel calls, and THIS route is what the kind
// declares as its update endpoint, so it is the one an assistant or an API
// client actually hits.
const SERVER_OWNED: Record<string, string> = {
  position:
    "sibling order is set by dragging in the tree (POST /reorder with the sibling ids in order), not by updating a location",
  depth: "depth follows parent_id and is recomputed on every move",
  duplicate_ok: "it is set by keeping a name another place beside it has (allow_duplicate), not on its own",
};

/** 400 naming any server-owned field in the body, or null to carry on. */
function refuseServerOwned(body: unknown): { code: string; message: string } | null {
  const keys = Object.keys((body ?? {}) as Record<string, unknown>);
  const refused = keys.filter((k) => k in SERVER_OWNED);
  if (refused.length === 0) return null;
  return {
    code: "server_owned_field",
    message: `Can't set ${refused.join(", ")} on a location: ${refused
      .map((k) => SERVER_OWNED[k])
      .join("; ")}.`,
  };
}

locationsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const rows = await db
      .selectFrom("core_locations_locations")
      .select([
        "id",
        "name",
        "short_name",
        "parent_id",
        "depth",
        "position",
        "kind",
        "image_path",
        "metadata",
        "created_at",
        "updated_at",
      ])
      // Stable order: shallow first, then the user's manual sibling order
      // (`position`, set via /reorder), then alpha as the tiebreaker. Makes a
      // tree render trivial without a recursive CTE.
      .orderBy("depth")
      .orderBy("position")
      .orderBy(byName("name"))
      .execute();
    const occupied = await platform().placement.holders({ orgId: tenantContext(req).org.id, includePlaces: true });
    const counts = new Map(occupied.filter((r) => r.kind === "core-locations:location").map((r) => [r.id, r.holds]));
    res.json({ items: rows.map((r) => ({ ...r, contents_count: counts.get(r.id) ?? 0 })) });
  }),
);

// Persist a sibling group's display order. Body `{ ids: [...] }` in the desired
// order → each location's `position` set to its index. Defined before the
// "/:id" routes so it's unambiguous (and it's a POST, so no method clash). Only
// touches the rows named; callers send one parent's children at a time.
// AI-ACTION: core-locations:reorder
locationsRouter.post(
  "/reorder",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-locations:reorder"))) return;
    const parsed = z.object({ ids: ReorderIds }).safeParse(req.body);
    if (!parsed.success) return void badBody(res, parsed.error);
    const stray = await applyOrder(tenantDb(req), parsed.data.ids);
    if (stray.length > 0) {
      res.status(400).json({ error: { code: "unknown_location", message: `Nothing was reordered: no place here has the id ${stray.join(", ")}. Reload and try again.`, details: { stray } } });
      return;
    }
    res.json({ ok: true });
  }),
);

locationsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const row = await db
      .selectFrom("core_locations_locations")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) {
      // A place that was deleted says so, and where its things went when it
      // was merged: an old label still points here (#8884).
      const kept = await platform().deletedRecords.get(tenantContext(req).org.id, "core-locations:location", id);
      if (kept) {
        const was = (kept.details ?? {}) as { name?: string; merged_into?: MergedInto | null };
        const gone = placeGone(was.name ?? String(kept.image.name ?? "This place"), was.merged_into);
        res.status(410).json({ error: { code: gone.code, message: gone.message, details: gone.details } });
        return;
      }
      res.status(404).json({ error: { code: "not_found", message: "location not found" } });
      return;
    }
    res.json(row);
  }),
);

// AI-REACH: crud
locationsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    // CREATE deliberately IGNORES a server-owned field rather than refusing it:
    // depth is computed from parent_id precisely so a client cannot spoof it,
    // and core-locations.test.ts pins that. There is also no expectation to
    // betray here — nothing existed to change. The refusal below is on UPDATE,
    // where a caller IS asking to change a stored value and would otherwise be
    // told it worked.
    const parsed = LocationCreate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(LocationCreate.shape), "core-locations:location"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    // Resolve a parent given by name. Refused rather than ignored when it does
    // not resolve: putting the thing at the top level and reporting success is
    // the failure this whole seam keeps producing.
    if (parsed.data.parent && !parsed.data.parent_id) {
      const wanted = parsed.data.parent.trim();
      const matches = await db
        .selectFrom("core_locations_locations")
        .select(["id", "name"])
        .where(sql<boolean>`lower(name) = lower(${wanted})`)
        .execute();
      if (matches.length === 0) {
        res.status(400).json({
          error: { code: "unknown_parent", message: `There is no place called "${wanted}" to put this in.` },
        });
        return;
      }
      if (matches.length > 1) {
        res.status(400).json({
          error: {
            code: "ambiguous_parent",
            message: `More than one place is called "${wanted}", so I cannot tell which you mean. Use its id.`,
          },
        });
        return;
      }
      parsed.data.parent_id = matches[0]!.id;
    }

    // Depth = parent's depth + 1. Cheap lookup; avoids recursive
    // computation when rendering the tree.
    let depth = 0;
    if (parsed.data.parent_id) {
      const parent = await db
        .selectFrom("core_locations_locations")
        .select("depth")
        .where("id", "=", parsed.data.parent_id)
        .executeTakeFirst();
      if (!parent) {
        res.status(400).json({
          error: { code: "invalid_parent", message: "parent_id not found" },
        });
        return;
      }
      depth = parent.depth + 1;
    }

    if (!parsed.data.allow_duplicate) {
      const clash = await siblingNamedEarly(db, parsed.data.parent_id ?? null, parsed.data.name);
      if (clash) {
        let placeName: string | null = null;
        if (parsed.data.parent_id) {
          const p = await db
            .selectFrom("core_locations_locations")
            .select("name")
            .where("id", "=", parsed.data.parent_id)
            .executeTakeFirst();
          placeName = p?.name ?? null;
        }
        res.status(409).json({
          error: {
            code: DUPLICATE_SIBLING,
            message: duplicateSiblingMessage(parsed.data.name, placeName),
            existing_id: clash.id,
            // Also under details, where a client reads a refusal's data.
            details: { existing_id: clash.id },
          },
        });
        return;
      }
    }

    // Checked again under the tree lock, where a create through another door
    // (a layout, a floor plan, an import) cannot slip in between (place-lock.ts).
    let inserted;
    try {
      inserted = await platform().activity.transaction(ctx.org.id, db, (trx, log) => withPlaceLock(trx, "create a place", async (tx) => {
      if (!parsed.data.allow_duplicate) {
        const clash = await siblingNamed(tx, parsed.data.parent_id ?? null, parsed.data.name);
        if (clash) {
          const p = parsed.data.parent_id ? await tx.selectFrom("core_locations_locations").select("name").where("id", "=", parsed.data.parent_id).executeTakeFirst() : null;
          throw new PlaceMoveRefused(DUPLICATE_SIBLING, duplicateSiblingMessage(parsed.data.name, p?.name ?? null), clash.id);
        }
      }
      const inserted = await insertPlace(tx)
        .values({
          name: parsed.data.name,
          short_name: parsed.data.short_name ?? null,
          parent_id: parsed.data.parent_id ?? null,
          depth,
          kind: parsed.data.kind ?? "area",
          metadata: parsed.data.metadata ?? {},
          description: parsed.data.description ?? null,
          notes: parsed.data.notes ?? null,
          image_path: parsed.data.image_path ?? null,
          // A second of a name, kept on purpose, is stored as that choice (siblings.ts).
          duplicate_ok: parsed.data.allow_duplicate === true && !!(await siblingNamed(tx, parsed.data.parent_id ?? null, parsed.data.name)),
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await log({
        orgId: ctx.org.id,
        userId: session.id,
        action: "location_created",
        ref: { module: "core-locations", entityType: "location", entityId: inserted.id },
        diff: { name: inserted.name, parent_id: inserted.parent_id, depth: inserted.depth },
      });
      return inserted;
    }));
    } catch (e) {
      if (!(e instanceof PlaceMoveRefused) || e.code !== DUPLICATE_SIBLING) throw e;
      res.status(409).json({ error: { code: e.code, message: e.message, existing_id: e.existingId, details: { existing_id: e.existingId } } });
      return;
    }
    // event-loss-ok: Placement has its own retained event; this is an optional place-description or layout notice, not a movement of stock.
    void platform().events.emit("core-locations.location.created", {
      orgId: ctx.org.id,
      locationId: inserted.id,
    });

    res.status(201).json(inserted);
  }),
);

// AI-REACH: crud
locationsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const refused = refuseServerOwned(req.body);
    if (refused) {
      res.status(400).json({ error: refused });
      return;
    }
    const parsed = LocationUpdate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(LocationUpdate.shape), "core-locations:location"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);

    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (parsed.data.name !== undefined) patch.name = parsed.data.name;
    if (parsed.data.short_name !== undefined) patch.short_name = parsed.data.short_name;
    if (parsed.data.kind !== undefined) patch.kind = parsed.data.kind;
    // The location's bag MERGES into the live row (#3625): a floor-plan save
    // and a rename in flight must not replace each other's keys.
    if (parsed.data.metadata !== undefined) patch.metadata = platform().db.mergeJsonb("metadata", parsed.data.metadata as Record<string, unknown>);
    if (parsed.data.description !== undefined) patch.description = parsed.data.description;
    if (parsed.data.notes !== undefined) patch.notes = parsed.data.notes;
    if (parsed.data.image_path !== undefined) patch.image_path = parsed.data.image_path;

    // LOOP-SAFE: a place naming itself, no walk; a move's walk runs under lockTree in place-move.ts.
    if (parsed.data.parent_id === id) {
      res.status(400).json({ error: { code: "cycle", message: "A place cannot go inside itself." } });
      return;
    }

    // A rename arrives at the same bad state from the other side: calling this
    // one "Shelf 1" when its neighbour already is. This answers a plain clash
    // early; the rename asks again under the tree lock, where it writes.
    if (parsed.data.name !== undefined && !parsed.data.allow_duplicate) {
      const self = await db
        .selectFrom("core_locations_locations")
        .select("parent_id")
        .where("id", "=", id)
        .executeTakeFirst();
      const parentId =
        parsed.data.parent_id !== undefined ? parsed.data.parent_id : (self?.parent_id ?? null);
      const clash = await siblingNamedEarly(db, parentId, parsed.data.name, id);
      if (clash) {
        const place = parentId
          ? await db
              .selectFrom("core_locations_locations")
              .select("name")
              .where("id", "=", parentId)
              .executeTakeFirst()
          : null;
        res.status(409).json({
          error: {
            code: DUPLICATE_SIBLING,
            message: duplicateSiblingMessage(parsed.data.name, place?.name ?? null),
            existing_id: clash.id,
            // Also under details, where a client reads a refusal's data.
            details: { existing_id: clash.id },
          },
        });
        return;
      }
    }

    await testPauseHere("core-locations.place-rename-after-check", ctx.org.id);

    // The row as it was: the log says what this edit changed (#4517).
    const before = await db.selectFrom("core_locations_locations").selectAll().where("id", "=", id).executeTakeFirst();
    if (!before) {
      res.status(404).json({ error: { code: "not_found", message: "location not found" } });
      return;
    }
    let updated;
    try {
      // The name check and the write share the tree lock (#7921): a place made
      // or renamed under that name in between is seen, never stood beside.
      updated = await platform().activity.transaction(ctx.org.id, db, (trx, log) => withPlaceLock(trx, "rename or move a place", async (tx) => {
        if (parsed.data.parent_id !== undefined) await movePlace(tx, id, parsed.data.parent_id, { asName: parsed.data.name, allowDuplicate: parsed.data.allow_duplicate === true });
        if (parsed.data.name !== undefined) {
          const at = (await tx.selectFrom("core_locations_locations").select("parent_id").where("id", "=", id).executeTakeFirst())?.parent_id ?? null;
          const clash = await siblingNamed(tx, at, parsed.data.name, id);
          if (clash && !parsed.data.allow_duplicate) {
            const place = at ? await tx.selectFrom("core_locations_locations").select("name").where("id", "=", at).executeTakeFirst() : null;
            throw new PlaceMoveRefused(DUPLICATE_SIBLING, duplicateSiblingMessage(parsed.data.name, place?.name ?? null), clash.id);
          }
          patch.duplicate_ok = parsed.data.allow_duplicate === true && !!clash;
        }
        const updated = await tx
          .updateTable("core_locations_locations")
          .set(patch)
          .where("id", "=", id)
          .returningAll()
          .executeTakeFirst();
        if (updated) {
          await log({
            orgId: tenantContext(req).org.id,
            userId: sessionUser(req)?.id ?? null,
            action: "location_updated",
            ref: { module: "core-locations", entityType: "location", entityId: String(req.params.id) },
            diff: parsed.data as Record<string, unknown>,
            before,
          });
        }
        return updated;
      }));
    } catch (e) {
      if (!(e instanceof PlaceMoveRefused)) throw e;
      if (e.code === DUPLICATE_SIBLING) {
        res.status(409).json({ error: { code: e.code, message: e.message, existing_id: e.existingId, details: { existing_id: e.existingId } } });
        return;
      }
      res.status(400).json({ error: { code: e.code, message: e.message } });
      return;
    }
    if (!updated) {
      res.status(404).json({ error: { code: "not_found", message: "location not found" } });
      return;
    }
    // event-loss-ok: Placement has its own retained event; this is an optional place-description or layout notice, not a movement of stock.
    void platform().events.emit("core-locations.location.updated", {
      orgId: ctx.org.id,
      locationId: id,
    });
    res.json(updated);
  }),
);

/** What deleting this place would take with it, for the dialog to say before
 *  anyone presses Delete. */
locationsRouter.get(
  "/:id/what-goes",
  asyncHandler(async (req, res) => {
    const id = req.params.id!;
    const db = tenantDb(req);
    if (!(await db.selectFrom("core_locations_locations").select("id").where("id", "=", id).executeTakeFirst())) {
      res.status(404).json({ error: { code: "not_found", message: "location not found" } });
      return;
    }
    const goes = await whatGoesWith(tenantContext(req).org.id, id);
    res.json({ ...goes, needs: goes.places > 0 ? "core-locations:delete-with-places-inside" : null });
  }),
);

// AI-REACH: crud
locationsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const ctx = tenantContext(req);
    // One shelf is a member's to delete. A place with places inside it takes
    // all of them, and everything kept there loses its place, so that is an
    // owner's or admin's call, or a grant: a member is told so and can ask,
    // and the kept request finishes the delete once someone says yes. Whether
    // it has places inside is read under the tree lock, by the delete itself:
    // asked first, a shelf moved in meanwhile went with an empty room's delete.
    let gone = await deletePlace(ctx.org.id, id, sessionUser(req).id, undefined, true);
    if (gone === "places_inside") {
      if (!(await requireCapability(req, res, "core-locations:delete-with-places-inside"))) return;
      gone = await deletePlace(ctx.org.id, id, sessionUser(req).id);
    }
    if (gone === "held_inside") {
      res.status(409).json({ error: { code: "held_inside", message: "This place cannot be deleted." } });
      return;
    }
    if (gone === "places_inside" || gone === "things_inside") return;
    if (!gone) {
      res.status(404).json({ error: { code: "not_found", message: "location not found" } });
      return;
    }
    res.json({ deleted: true, ...gone, undo: { restore: `deleted/${id}/restore` } });
  }),
);

/** Undo a delete: the place, every place that went with it, and each thing
 *  back where it was. Anyone who could delete a shelf can put one back;
 *  putting things back is never the dangerous direction. */
// AI-REACH: exempt the page's Undo. The assistant undoes a place delete
// through its change ledger, which calls the writer's restore and reaches the
// same kept record (place-delete.ts), so a second door here would be the same
// door.
locationsRouter.post(
  "/deleted/:id/restore",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const back = await restoreDeletedPlace(tenantContext(req).org.id, req.params.id!);
    if (!back) {
      res.status(404).json({ error: { code: "not_found", message: "That place was not deleted recently enough to put back." } });
      return;
    }
    res.json({ restored: true, ...back });
  }),
);

const MoveEverythingBody = z.object({
  to: z.string().min(1).max(200),
  // Set for a thing that holds things (a Backpack); a place when absent.
  to_kind: optionalField(z.string().min(1).max(120)),
  places: z.boolean().optional(),
  then_delete: z.boolean().optional(),
});

/** Move everything kept in a place into another, optionally the places inside
 *  it too, optionally then deleting it (a merge). The delete follows the
 *  delete's own rule: by then the place is empty, so it is a member's to
 *  make. */
// AI-ACTION: core-locations:move-everything
// AI-REACH: action core-locations:move-everything
locationsRouter.post(
  "/:id/move-everything",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-locations:move-everything"))) return;
    const parsed = MoveEverythingBody.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    try {
      const { to, to_kind } = parsed.data;
      if ((!to_kind || to_kind === "core-locations:location") && !z.string().uuid().safeParse(to).success) {
        res.status(400).json({ error: { code: "invalid_body", message: "`to` is not a place id." } });
        return;
      }
      const moved = await moveEverything(tenantContext(req).org.id, req.params.id!, to_kind ? { kind: to_kind, id: to } : to, {
        places: parsed.data.places,
        thenDelete: parsed.data.then_delete,
        userId: sessionUser(req).id,
      });
      res.json(moved);
    } catch (e) {
      if (!(e instanceof MoveRefused)) throw e;
      res.status(409).json({ error: { code: "move_refused", message: e.message } });
    }
  }),
);

/** Undo a move: the result it answered, sent back. */
// AI-ACTION: core-locations:put-back-everything
// AI-REACH: action core-locations:put-back-everything
locationsRouter.post(
  "/move-everything/undo",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-locations:put-back-everything"))) return;
    const move = readMoveResult((req.body as { move?: unknown } | null)?.move);
    if (!move) {
      res.status(400).json({ error: { code: "invalid_body", message: "Send the move to put back, as the move answered it." } });
      return;
    }
    try {
      res.json(await putBackEverything(tenantContext(req).org.id, move, sessionUser(req).id));
    } catch (e) {
      if (!(e instanceof MoveRefused)) throw e;
      res.status(409).json({ error: { code: "move_refused", message: e.message } });
    }
  }),
);
