// Controlled documents: reading one with its revisions and readers, and editing
// a draft. Everything that decides something (send, approve, make obsolete,
// record a reading, attach) is an action (document-actions.ts), so the page, the
// API and an assistant go through the one permission check.
//
//   GET    /entries/:id/document     the document: in force, draft, revisions, readers, attached to
//   GET    /revisions                every revision (?entry_id, ?status, ?q)
//   GET    /revisions/:id            one revision with its text
//   PATCH  /revisions/:id            edit a draft
//   DELETE /revisions/:id            throw a draft away
//   GET    /to-read                  what the person signed in still has to read
//   GET    /records/:kind/:id/documents   what is attached to a record
//   GET    /records/:kind/:id/pins        what a record was released against, and any newer revision waiting

import { Router, type Request } from "express";
import { sql } from "kysely";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { attachedTo } from "../attachments.js";
import { sessionUser, tenantContext, tenantDb, type Entry, type Revision, type RevisionStatus } from "../db.js";
import { changeDraft, discardDraft, OPEN, workspaceDay } from "../documents.js";
import { pinsFor } from "../pins.js";
import { people, readerOf, readerStates, toRead } from "../readers.js";
import { releaseDue } from "../release-due.js";
import { REVISION_SEARCH } from "../search-columns.js";
import { RevisionUpdate } from "./revision-schema.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const documentsRouter = Router({ mergeParams: true });

const missing = (what: string) => ({ error: { code: "not_found", message: `${what} not found.` } });
const orgOf = (req: Request) => tenantContext(req).org.id;
const whoOf = (req: Request) => ({ orgId: orgOf(req), userId: sessionUser(req)?.id ?? null });

type People = Record<string, string>;
const STAMPS = ["created_by", "submitted_by", "approved_by"] as const;
async function names(orgId: string, rows: readonly Revision[]): Promise<People> {
  const ids = [...new Set(rows.flatMap((r) => STAMPS.flatMap((k) => r[k] ?? [])))];
  return ids.length ? platform().accounts.displayNames(orgId, ids) : {};
}
const say = (r: Revision, n: People) => ({
  ...r,
  created_by_name: r.created_by ? (n[r.created_by] ?? null) : null,
  submitted_by_name: r.submitted_by ? (n[r.submitted_by] ?? null) : null,
  approved_by_name: r.approved_by ? (n[r.approved_by] ?? null) : null,
});

/** An entry as a list of documents shows it. */
const brief = (e: Entry) => ({ id: e.id, title: e.title, code: e.code, kind: e.kind, controlled: e.controlled, doc_status: e.doc_status, rev: e.rev, effective_date: e.effective_date, image_path: e.image_path });

documentsRouter.get(
  "/entries/:id/document",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    const orgId = orgOf(req);
    await releaseDue(db, orgId);
    const entry = await db.selectFrom("knowledge_entries").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!entry) return void res.status(404).json(missing("Entry"));
    const revisions = await db.selectFrom("knowledge_revisions").selectAll().where("entry_id", "=", entry.id).orderBy("seq", "desc").execute();
    const states = await readerStates(db, orgId, entry, revisions);
    const me = await readerOf(orgId, sessionUser(req)?.id ?? null);
    const mine = me && [...states.required, ...states.others].find((r) => r.kind === me.kind && r.id === me.id);
    const attached = await db.selectFrom("knowledge_attachments").select(["target_kind", "target_id", "target_title"]).where("entry_id", "=", entry.id).orderBy("target_title").execute();
    const viewer = { userId: sessionUser(req)?.id, role: tenantContext(req).role };
    const on = await platform().db.fanOut(orgId, attached, async (a) => {
      const live = await platform().entities.lookup(orgId, a.target_kind, a.target_id, viewer).catch(() => null);
      return { kind: a.target_kind, id: a.target_id, title: live?.title ?? a.target_title, url: live?.detailUrl ?? null };
    });
    const n = await names(orgId, revisions);
    const open = revisions.find((r) => (OPEN as readonly string[]).includes(r.status));
    const asked = open?.asked_person ? (await people(orgId)).find((p) => p.id === open.asked_person)?.name : null;
    res.json({
      entry,
      open: open ? { ...say(open, n), asked_name: asked ?? null } : null,
      revisions: revisions.map((r) => {
        const { body: _body, ...rest } = say(r, n);
        return rest;
      }),
      read_by: entry.read_by,
      readers: states.required,
      also_read: states.others,
      mine: me ? { on_list: states.required.some((r) => r.kind === me.kind && r.id === me.id), state: mine?.state ?? "unread", rev: mine?.rev ?? null } : null,
      attached_to: on,
      today: await workspaceDay(orgId),
    });
  }),
);

documentsRouter.get(
  "/revisions",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    await releaseDue(db, orgOf(req));
    const page = readListPage(req.query);
    let q = db.selectFrom("knowledge_revisions").selectAll();
    if (typeof req.query.entry_id === "string" && req.query.entry_id) q = q.where("entry_id", "=", req.query.entry_id);
    if (typeof req.query.status === "string" && req.query.status) q = q.where("status", "=", req.query.status as RevisionStatus);
    const term = typeof req.query.q === "string" ? req.query.q : "";
    if (term.trim()) q = q.where((eb) => textSearchWhere(eb, term, { ...REVISION_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("updated_at", "desc").orderBy("id").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    const n = await names(orgOf(req), answer.items as Revision[]);
    res.json({ ...answer, items: (answer.items as Revision[]).map((r) => say(r, n)) });
  }),
);

documentsRouter.get(
  "/revisions/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    await releaseDue(db, orgOf(req));
    const row = await db.selectFrom("knowledge_revisions").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(missing("Revision"));
    res.json(say(row, await names(orgOf(req), [row])));
  }),
);

// AI-REACH: crud
documentsRouter.patch(
  "/revisions/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = RevisionUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const row = await changeDraft(tenantDb(req), whoOf(req), req.params.id!, parsed.data);
    if (!row) return void res.status(404).json(missing("Revision"));
    res.json(say(row, await names(orgOf(req), [row])));
  }),
);

// AI-REACH: crud
documentsRouter.delete(
  "/revisions/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    if (!(await discardDraft(tenantDb(req), whoOf(req), req.params.id!))) return void res.status(404).json(missing("Revision"));
    res.status(204).end();
  }),
);

documentsRouter.get(
  "/to-read",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    const orgId = orgOf(req);
    await releaseDue(db, orgId);
    const rows = await toRead(db, await readerOf(orgId, sessionUser(req)?.id ?? null));
    res.json({ items: rows.map(brief), total: rows.length });
  }),
);

/** What is attached to a record. An ordinary entry shows as itself; a controlled
 *  one shows its released revision, or says it has none. */
documentsRouter.get(
  "/records/:kind/:id/documents",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const db = tenantDb(req);
    const orgId = orgOf(req);
    const rows = await attachedTo(db, orgId, [{ kind: req.params.kind!, id: req.params.id! }]);
    const waiting = new Set((await toRead(db, await readerOf(orgId, sessionUser(req)?.id ?? null))).map((e) => e.id));
    res.json({ items: rows.map(({ entry }) => ({ ...brief(entry), to_read: waiting.has(entry.id) })) });
  }),
);

// AI-REACH: a read; the assistant asks knowledge:pinned-documents
/** What a record was released against, with the sentence for any newer revision nobody has decided about.
 *  `also` (comma-separated ids of the same kind) reads a job's operations in one go. */
documentsRouter.get(
  "/records/:kind/:id/pins",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const kind = req.params.kind!;
    const ids = [req.params.id!, ...String(req.query.also ?? "").split(",").map((s) => s.trim()).filter(Boolean)].slice(0, 100);
    const pins = await pinsFor(tenantDb(req), orgOf(req), ids.map((id) => ({ kind, id })));
    const names = pins.some((p) => p.pinned_by || p.decided?.by)
      ? await platform().accounts.displayNames(orgOf(req), [...new Set(pins.flatMap((p) => [p.pinned_by, p.decided?.by]).filter((x): x is string => !!x))])
      : {};
    res.json({ items: pins.map((p) => ({ ...p, pinned_by_name: p.pinned_by ? names[p.pinned_by] ?? null : null, decided: p.decided ? { ...p.decided, by_name: p.decided.by ? names[p.decided.by] ?? null : null } : null })) });
  }),
);
