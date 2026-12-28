// The handlers behind every knowledge:* action in the manifest. Wired in ./index.ts.
import { ActionRefusal, platform, requireActionEntity, type ActionInvokeContext } from "@cobblr/platform-contract";
import { dayLabel } from "@cobblr/platform-contract/day";
import { attach, detach, findDocument, releasedFor } from "../attachments.js";
import type { ReadBy } from "../db.js";
import { approveRevision, controlEntry, makeObsolete, startRevision, submitRevision, takeBack, workspaceDay, type Db } from "../documents.js";
import { decideChange, pinReleased, pinsFor } from "../pins.js";
import { askForReview } from "../notices.js";
import { acknowledge, findReader, PERSON, readerOf, setReaders } from "../readers.js";
import { released, releaseDue } from "../release-due.js";

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const flag = (v: unknown): boolean | undefined => (v === true || v === "true" ? true : v === false || v === "false" ? false : undefined);
const dbFor = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Db;

async function doc(ctx: ActionInvokeContext) {
  const e = requireActionEntity(ctx);
  const db = await dbFor(ctx.orgId);
  // Whatever fell due is in force before anybody decides about this one.
  await releaseDue(db, ctx.orgId);
  return { db, id: e.id, who: { orgId: ctx.orgId, userId: ctx.userId } };
}

/** Readers from an argument: a list, a comma-separated line, or its JSON. */
function said(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v !== "string" || !v.trim()) return [];
  if (v.trim().startsWith("[")) {
    try {
      const got: unknown = JSON.parse(v);
      if (Array.isArray(got)) return got;
    } catch {
      // a name that starts with a bracket; read as text below
    }
  }
  return v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
}

export function registerDocumentActions(): void {
  const on = platform().actions.registerHandler.bind(platform().actions);

  on("knowledge.control-document", async (ctx) => {
    const { db, id, who } = await doc(ctx);
    const inUse = flag(ctx.args?.in_use) === true;
    const { entry, revision } = await controlEntry(db, who, id, { inUse, rev: text(ctx.args?.rev, 20), effective: ctx.args?.effective_date });
    if (inUse) await released(db, who.orgId, who.userId, { entry, revision });
    return {
      ok: true,
      summary: inUse ? `${entry.title} is under revision control. Revision ${revision.rev} is released.` : `${entry.title} is under revision control. Its text is draft ${revision.rev}, and shows to nobody else until it is approved.`,
      data: { revision: revision.id, rev: revision.rev },
    };
  });

  on("knowledge.start-revision", async (ctx) => {
    const { db, id, who } = await doc(ctx);
    const r = await startRevision(db, who, id, { rev: text(ctx.args?.rev, 20), title: text(ctx.args?.title, 300), body: text(ctx.args?.body, 200_000), change_notes: text(ctx.args?.change_notes, 5_000), read_again: flag(ctx.args?.read_again) });
    return { ok: true, summary: `Draft ${r.rev} of ${r.title} is ready to edit. The released revision stays in use until this one is approved.`, data: { revision: r.id, rev: r.rev } };
  });

  on("knowledge.submit-revision", async (ctx) => {
    const { db, id, who } = await doc(ctx);
    const asked = text(ctx.args?.approver, 200);
    const approver = asked ? await findReader(ctx.orgId, asked) : null;
    if (approver && !(await platform().accounts.userForPerson(ctx.orgId, approver.id))) throw new ActionRefusal(`${approver.name} has no sign-in here, so they could not approve it.`);
    const { entry, revision } = await submitRevision(db, who, id, approver?.id ?? null);
    await askForReview(ctx.orgId, ctx.userId, entry, revision);
    return { ok: true, summary: `Revision ${revision.rev} of ${revision.title} is waiting for approval${approver ? ` by ${approver.name}` : ""}.`, data: { revision: revision.id } };
  });

  on("knowledge.return-revision", async (ctx) => {
    const { db, id, who } = await doc(ctx);
    const { revision } = await takeBack(db, who, id, text(ctx.args?.note, 2_000));
    return { ok: true, summary: `Revision ${revision.rev} of ${revision.title} is a draft again.`, data: { revision: revision.id } };
  });

  on("knowledge.approve-revision", async (ctx) => {
    const { db, id, who } = await doc(ctx);
    const out = await approveRevision(db, who, id, { effective: ctx.args?.effective_date, note: text(ctx.args?.note, 2_000) });
    if (out.revision.status === "released") await released(db, who.orgId, who.userId, out);
    return {
      ok: true,
      summary: out.revision.status === "released" ? `Revision ${out.revision.rev} of ${out.entry.title} is released.` : `Revision ${out.revision.rev} of ${out.revision.title} is approved and takes effect on ${dayLabel(out.revision.effective_date)}.`,
      data: { revision: out.revision.id, status: out.revision.status, effective_date: out.revision.effective_date },
    };
  });

  on("knowledge.make-obsolete", async (ctx) => {
    const { db, id, who } = await doc(ctx);
    const e = await makeObsolete(db, who, id, text(ctx.args?.reason, 2_000));
    return { ok: true, summary: `${e.title} is obsolete and no longer shows where work is done.`, data: { entry: e.id } };
  });

  on("knowledge.set-readers", async (ctx) => {
    const { db, id, who } = await doc(ctx);
    const by = text(ctx.args?.read_by, 20) as ReadBy | null;
    if (by !== "nobody" && by !== "everyone" && by !== "named") throw new ActionRefusal("Say who reads it: nobody, everyone or named.");
    const readers = by === "named" ? await Promise.all(said(ctx.args?.readers).map((r) => findReader(ctx.orgId, r))) : [];
    const e = await setReaders(db, who, id, by, readers);
    return { ok: true, summary: by === "nobody" ? `Nobody has to read ${e.title}.` : `${by === "everyone" ? "Everyone" : readers.map((r) => r.name).join(", ")} has to read ${e.title}.`, data: { entry: e.id } };
  });

  on("knowledge.record-reading", async (ctx) => {
    const { db, id, who } = await doc(ctx);
    const named = ctx.args?.reader;
    const reader = named === undefined || named === null || named === "" ? await readerOf(ctx.orgId, ctx.userId) : await findReader(ctx.orgId, named);
    if (!reader) throw new ActionRefusal("You are not on this workspace's People list, so say who read it.");
    const out = await acknowledge(db, who, id, reader, text(ctx.args?.rev, 20));
    return { ok: true, summary: `${reader.name} ${out.already ? "had already read" : "has read"} revision ${out.revision.rev} of ${out.entry.title}.`, data: { revision: out.revision.id, reader: { kind: reader.kind === PERSON ? PERSON : reader.kind, id: reader.id } } };
  });

  on("knowledge.attach-document", async (ctx) => {
    const target = requireActionEntity(ctx);
    const db = await dbFor(ctx.orgId);
    const e = await findDocument(db, ctx.args?.document);
    const out = await attach(db, { orgId: ctx.orgId, userId: ctx.userId }, e.id, target, ctx.userId ? { userId: ctx.userId } : undefined);
    return { ok: true, summary: `${e.title} ${out.already ? "was already attached to" : "is attached to"} ${out.title}.`, data: { document: e.id } };
  });

  on("knowledge.detach-document", async (ctx) => {
    const target = requireActionEntity(ctx);
    const db = await dbFor(ctx.orgId);
    const e = await findDocument(db, ctx.args?.document);
    const out = await detach(db, { orgId: ctx.orgId, userId: ctx.userId }, e.id, target);
    return { ok: true, summary: `${out.title} is no longer attached to ${out.from}.`, data: { document: e.id } };
  });

  // What a traveler prints and a job keeps: the revisions in force right now.
  on("knowledge.released-documents", async (ctx) => {
    const target = requireActionEntity(ctx);
    const also = said(ctx.args?.also).filter((r): r is { kind: string; id: string } => !!r && typeof r === "object" && typeof (r as { kind?: unknown }).kind === "string" && typeof (r as { id?: unknown }).id === "string");
    const documents = await releasedFor(await dbFor(ctx.orgId), ctx.orgId, [{ kind: target.kind, id: target.id }, ...also]);
    return { ok: true, summary: documents.length ? documents.map((d) => `${d.code ? `${d.code} ` : ""}${d.title} rev ${d.rev}`).join(", ") : "No released document is attached.", data: { documents, as_of: await workspaceDay(ctx.orgId) } };
  });

  const refsOf = (v: unknown) => said(v).filter((r): r is { kind: string; id: string } => !!r && typeof r === "object" && typeof (r as { kind?: unknown }).kind === "string" && typeof (r as { id?: unknown }).id === "string");

  // Release a job (or an operation) against what is in force for its part: the one place a revision is pinned.
  on("knowledge.pin-released-documents", async (ctx) => {
    const target = requireActionEntity(ctx);
    const from = refsOf(ctx.args?.from);
    if (!from.length) return { ok: false, error: "Say which part's documents it is released against." };
    const { pinned, already } = await pinReleased(await dbFor(ctx.orgId), { orgId: ctx.orgId, userId: ctx.userId }, { kind: target.kind, id: target.id }, from);
    return { ok: true, summary: pinned.length ? `Released against ${pinned.map((p) => `${p.title} ${p.rev}`).join(", ")}.${already ? ` ${already} already were.` : ""}` : "No released document is attached to that part, so nothing is pinned.", data: { pinned } };
  });

  on("knowledge.pinned-documents", async (ctx) => {
    const target = requireActionEntity(ctx);
    const pins = await pinsFor(await dbFor(ctx.orgId), ctx.orgId, [{ kind: target.kind, id: target.id }, ...refsOf(ctx.args?.also)]);
    return { ok: true, summary: pins.length ? pins.map((p) => `${p.title} ${p.rev}${p.sentence ? ` (${p.sentence})` : ""}`).join("; ") : "Nothing is pinned to it.", data: { pins } };
  });

  on("knowledge.decide-drawing-change", async (ctx) => {
    const target = requireActionEntity(ctx);
    const db = await dbFor(ctx.orgId);
    const entry = await findDocument(db, ctx.args?.document);
    const choice = ctx.args?.choice === "move" || ctx.args?.choice === "keep" ? ctx.args.choice : null;
    if (!choice) return { ok: false, error: "Say whether to move to the newer revision (move) or carry on with the one it was released against (keep)." };
    const pin = await decideChange(db, { orgId: ctx.orgId, userId: ctx.userId }, { kind: target.kind, id: target.id }, entry.id, { choice, reason: text(ctx.args?.reason, 1000) });
    return { ok: true, summary: choice === "move" ? `Moved to ${pin.title} ${pin.rev}.` : `Carrying on with ${pin.title} ${pin.rev}: ${pin.decided?.reason}.`, data: { pin } };
  });

  const reason = async (orgId: string, id: string, say: (e: { controlled: boolean; doc_status: string | null }, open: string | null) => string | null) => {
    const db = await dbFor(orgId);
    const e = await db.selectFrom("knowledge_entries").select(["controlled", "doc_status"]).where("id", "=", id).executeTakeFirst();
    if (!e) return null; // the run says it is gone
    const open = await db.selectFrom("knowledge_revisions").select("status").where("entry_id", "=", id).where("status", "in", ["draft", "in_review", "approved"]).executeTakeFirst();
    return say(e, open?.status ?? null);
  };
  const NOT = "It is not under revision control.";
  const check = (action: string, say: Parameters<typeof reason>[2]) => platform().actions.registerRecordCheck(`knowledge:${action}`, ({ orgId, entity }) => reason(orgId, entity.id, say));
  check("control-document", (e) => (e.controlled ? "It is already under revision control." : null));
  check("start-revision", (e, open) => (!e.controlled ? NOT : open ? "It already has a revision in progress." : null));
  check("submit-revision", (e, open) => (!e.controlled ? NOT : open === "draft" ? null : open ? "Its revision was already sent for approval." : "It has no draft."));
  check("return-revision", (e, open) => (!e.controlled ? NOT : open === "in_review" || open === "approved" ? null : "Nothing is waiting for approval."));
  check("approve-revision", (e, open) => (!e.controlled ? NOT : open === "in_review" ? null : open === "approved" ? "It is approved and waiting for its day." : "Nothing is waiting for approval."));
  check("make-obsolete", (e) => (!e.controlled ? NOT : e.doc_status === "released" ? null : e.doc_status === "obsolete" ? "It is already obsolete." : "It was never released."));
  check("set-readers", (e) => (e.controlled ? null : NOT));
  check("record-reading", (e) => (e.controlled && e.doc_status === "released" ? null : "It has no released revision to read."));
}
