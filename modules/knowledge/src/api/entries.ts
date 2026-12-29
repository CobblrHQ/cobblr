// knowledge CRUD — Knowledge Base entries. Mounted at
//   /api/v1/orgs/:slug/modules/knowledge/
// Routes:
//   GET    /entries            list entries, a page at a time (pinned first, then newest;
//                              ?pinned=1, ?controlled=1, ?kind=…, ?q=…, ?limit, ?offset) + total
//   POST   /entries            create an entry (controlled: true starts it as draft A)
//   GET    /entries/:id        one entry
//   PATCH  /entries/:id        edit an entry
//   DELETE /entries/:id        delete an entry

import { Router } from "express";
import { sql } from "kysely";
import { platform, textSearchWhere, unreadableFieldsOf, uploadOne } from "@cobblr/platform-contract";
import { ENTRY_SEARCH } from "../search-columns.js";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { customFieldsToMetadata } from "@cobblr/platform-contract/entity-metadata";
import { uploadedFile } from "@cobblr/platform-contract/upload";
import { tenantDb, tenantContext, sessionUser } from "../db.js";
import { firstDraft, openRevision, changeDraft } from "../documents.js";
import { releaseDue } from "../release-due.js";
import { EntryCreateWithControl, EntryUpdate } from "./entry-schema.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const entriesRouter = Router({ mergeParams: true });

const jsonb = (v: unknown) => sql`${JSON.stringify(v ?? {})}::jsonb`;
const CONTROLLED = (title: string) => ({ error: { code: "controlled_document", message: `${title} is a controlled document. Start a revision to change it.` } });
const upload = uploadOne({ maxBytes: 20 * 1024 * 1024 });

entriesRouter.get(
  "/entries",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    await releaseDue(db, tenantContext(req).org.id);
    let q = db.selectFrom("knowledge_entries").selectAll();
    if (req.query.controlled === "1" || req.query.controlled === "true") q = q.where("controlled", "=", true);
    if (req.query.pinned === "1" || req.query.pinned === "true") q = q.where("pinned", "=", true);
    if (typeof req.query.kind === "string" && req.query.kind) q = q.where("kind", "=", req.query.kind);
    const term = typeof req.query.q === "string" ? req.query.q : "";
    if (term.trim()) q = q.where((eb) => textSearchWhere(eb, term, { ...ENTRY_SEARCH, unreadable: unreadableFieldsOf(req) }));
    // A page and the collection's count: a knowledge base past 500 entries
    // used to answer the newest 500 and nothing else.
    const page = readListPage(req.query);
    const rows = await q
      .select(sql<string>`count(*) over()`.as(TOTAL_COLUMN))
      .orderBy("pinned", "desc")
      .orderBy("updated_at", "desc")
      .orderBy("id")
      .limit(page.limit)
      .offset(page.offset)
      .execute();
    res.json(pagedAnswer(rows, page));
  }),
);

// AI-REACH: crud
entriesRouter.post(
  "/entries",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = EntryCreateWithControl.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(EntryCreateWithControl.shape), "knowledge:entry"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const controlled = parsed.data.controlled === true;
    const row = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const row = await trx
        .insertInto("knowledge_entries")
        .values({
          title: parsed.data.title,
          controlled,
          doc_status: controlled ? "unreleased" : null,
          body: controlled ? null : (parsed.data.body ?? null),
          kind: parsed.data.kind ?? null,
          pinned: parsed.data.pinned ?? false,
          code: parsed.data.code ?? null,
          image_path: controlled ? null : (parsed.data.image_path ?? null),
          metadata: jsonb(parsed.data.metadata) as never,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      if (controlled)
        await firstDraft(trx as unknown as typeof db, { orgId: ctx.org.id, userId: sessionUser(req)?.id ?? null }, row.id, {
          title: row.title,
          body: parsed.data.body ?? null,
          image_path: parsed.data.image_path ?? null,
          rev: parsed.data.rev,
        });
      await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "entry_created",
        ref: { module: "knowledge", entityType: "entry", entityId: row.id },
        diff: { name: row.title, kind: row.kind },
      });
      return row;
    });
    // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
    void platform().events.emit("knowledge.entry.created", { orgId: ctx.org.id, entryId: row.id });
    res.status(201).json(row);
  }),
);

entriesRouter.get(
  "/entries/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    await releaseDue(db, tenantContext(req).org.id);
    const row = await db
      .selectFrom("knowledge_entries")
      .selectAll()
      .where("id", "=", req.params.id!)
      .executeTakeFirst();
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "Entry not found." } });
    res.json(row);
  }),
);

// AI-REACH: crud
entriesRouter.patch(
  "/entries/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = EntryUpdate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(EntryUpdate.shape), "knowledge:entry"));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const patch: Record<string, unknown> = { updated_at: new Date() };
    for (const k of ["title", "body", "kind", "pinned", "code", "image_path"] as const) {
      if (parsed.data[k] !== undefined) patch[k] = parsed.data[k];
    }
    // The custom fields MERGE into the live row (#3625).
    if (parsed.data.metadata !== undefined) patch.metadata = platform().db.mergeJsonb("metadata", parsed.data.metadata as Record<string, unknown>) as never;
    // The row as it was: the log says what this edit changed (#4517).
    const before = await db.selectFrom("knowledge_entries").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    // A controlled document's words are its released revision's (the database
    // holds that too); its category, number, pin and fields are the entry's own.
    if (before?.controlled && (["title", "body", "image_path"] as const).some((k) => parsed.data[k] !== undefined && parsed.data[k] !== before[k])) return void res.status(409).json(CONTROLLED(before.title));
    const row = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const row = await trx
        .updateTable("knowledge_entries")
        .set(patch)
        .where("id", "=", req.params.id!)
        .returningAll()
        .executeTakeFirst();
      // The request as sent, on the record's history: the one place a value
      // a later write replaced can still be read back (#3625).
      if (row) await log({
        orgId: tenantContext(req).org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "entry_updated",
        ref: { module: "knowledge", entityType: "entry", entityId: String(req.params.id) },
        diff: parsed.data as Record<string, unknown>,
        before,
      });
      return row;
    });
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "Entry not found." } });
    // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
    void platform().events.emit("knowledge.entry.updated", { orgId: ctx.org.id, entryId: row.id });
    res.json(row);
  }),
);

// AI-REACH: crud
entriesRouter.delete(
  "/entries/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    // What was ever released is a record of what people worked to, and of who read it.
    const row = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      await trx.selectFrom("knowledge_entries").select("id").where("id", "=", req.params.id!).forUpdate().executeTakeFirst();
      const kept = await trx.selectFrom("knowledge_revisions").select("id").where("entry_id", "=", req.params.id!).where("status", "in", ["released", "obsolete"]).limit(1).executeTakeFirst();
      if (kept) return { kept: true as const };
      const row = await trx
        .deleteFrom("knowledge_entries")
        .where("id", "=", req.params.id!)
        .returning("id")
        .executeTakeFirst();
      if (row) await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "entry_deleted",
        ref: { module: "knowledge", entityType: "entry", entityId: row.id },
      });
      return row;
    });
    if (row && "kept" in row) return void res.status(409).json({ error: { code: "controlled_document", message: "This document was released, so it is kept as a record. Make it obsolete instead, and it no longer shows where work is done." } });
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "Entry not found." } });
    // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
    void platform().events.emit("knowledge.entry.deleted", { orgId: ctx.org.id, entryId: row.id });
    res.status(204).end();
  }),
);

// Upload an image for an entry (e.g. a scanner CONFIG-barcode screenshot).
// Stores via core-files and stamps the entry's image_path (a raw file URL).
// AI-REACH: exempt — a multipart upload of an image's bytes; the assistant
// holds no image to send
entriesRouter.post(
  "/entries/:id/image",
  upload,
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const file = uploadedFile(req);
    if (!file) return void res.status(400).json({ error: { code: "no_file", message: "No file uploaded." } });
    if (!(file.mimetype || "").startsWith("image/")) return void res.status(415).json({ error: { code: "not_an_image", message: "That file is not a picture. Choose a PNG, JPEG or WebP." } });
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const exists = await db
      .selectFrom("knowledge_entries")
      .selectAll()
      .where("id", "=", req.params.id!)
      .executeTakeFirst();
    if (!exists) return void res.status(404).json({ error: { code: "not_found", message: "Entry not found." } });
    // A controlled document's picture goes on its draft, never on what is released.
    const draft = exists.controlled ? await openRevision(db, exists.id) : undefined;
    if (exists.controlled && draft?.status !== "draft") return void res.status(409).json(CONTROLLED(exists.title));
    const w = await platform().files.write(ctx.org.id, { path: file.path, size: file.size, sha256: file.sha256 }, {
      filename: file.originalname || "entry-image",
      mimeType: file.mimetype || "application/octet-stream",
    });
    if (!w) return void res.status(500).json({ error: { code: "write_failed", message: "Could not store the image." } });
    const image_path = `/api/v1/orgs/${ctx.org.slug}/modules/core-files/files/${w.fileId}/raw`;
    if (draft) {
      await changeDraft(db, { orgId: ctx.org.id, userId: sessionUser(req)?.id ?? null }, draft.id, { image_path });
      return void res.json({ image_path });
    }
    await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      await trx
        .updateTable("knowledge_entries")
        .set({ image_path, updated_at: new Date() })
        .where("id", "=", req.params.id!)
        .execute();
      await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "entry_updated",
        ref: { module: "knowledge", entityType: "entry", entityId: exists.id },
        diff: { image_path },
        before: exists,
      });
    });
    // event-loss-ok: Document readers use the saved revision and acknowledgements; this optional notice is not the release or approval itself.
    void platform().events.emit("knowledge.entry.updated", { orgId: ctx.org.id, entryId: exists.id });
    res.json({ image_path });
  }),
);
