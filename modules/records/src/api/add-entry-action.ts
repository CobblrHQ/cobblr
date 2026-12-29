// records:add-entry: one dated entry on a list that declares them
// (link-entries.ts), about the record it runs on. The record page's button, the
// assistant and an automation all run this. remove-entry-action.ts is its Undo.

import { createHash, randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { columnSet, platform, requireActionEntity, type ActionInvokeContext } from "@cobblr/platform-contract";
import { refuseUnknownFieldsOf } from "@cobblr/platform-contract/entity-metadata";
import { castFieldValues } from "@cobblr/platform-contract/field-values";
import { entrySubjectKind, WRITTEN_BY_ITSELF, type EntryLinkDecl } from "@cobblr/platform-contract/link-entries";
import type { RecordsDB } from "../db.js";

const NATIVE = columnSet<RecordsDB["records_records"]>()(["name", "notes"]);
const CONTROL = new Set(["list", "name", "notes"]);
const refused = (error: string) => ({ ok: false as const, error });
const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && !v.trim());

/** The record id an automation's entry gets: the same event, fired at the same
 *  wire about the same record, names the same id, so it is written once. An
 *  event that carries nothing to tell two occurrences apart (`at`,
 *  `operationId`) is held to once a day. */
export function automationEntryId(ctx: ActionInvokeContext, list: string): string {
  const payload = { ...(ctx.event.payload ?? {}) } as Record<string, unknown>;
  delete payload.orgId;
  delete payload.actor;
  const told = ctx.event.trigger_type !== "schedule" && ("at" in payload || "operationId" in payload);
  const key = JSON.stringify([
    ctx.orgId, ctx.wire?.id, list, ctx.entity?.id, ctx.event.name,
    Object.keys(payload).sort().map((k) => [k, payload[k]]),
    Object.entries(ctx.args ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    told ? null : ctx.event.timestamp.slice(0, 10),
  ]);
  const h = createHash("sha256").update(key).digest("hex");
  // A uuid (version 8, variant 1) made of the hash.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-9${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export async function addEntry(ctx: ActionInvokeContext, subject: { kind: string; id: string } = requireActionEntity(ctx)) {
  const args = (ctx.args ?? {}) as Record<string, unknown>;
  const list = String(args.list ?? "").trim();
  const name = String(args.name ?? "").trim();
  const config = await platform().instances.configOf(ctx.orgId, list);
  const links = ((config?.links ?? []) as EntryLinkDecl[]).filter((l) => l.entries);
  if (!links.length) return refused(`"${list}" is not a list of dated entries in this workspace.`);

  const read = {
    baseKind: async (k: string) => (await platform().entities.resolveKind(ctx.orgId, k)).base,
    exists: async (k: string, id: string) => !!(await platform().entities.lookup(ctx.orgId, k, id)),
  };
  let link: EntryLinkDecl | null = null;
  let subjectKind: string | null = null;
  for (const l of links) {
    subjectKind = await entrySubjectKind(l.to, subject, read);
    if (subjectKind) {
      link = l;
      break;
    }
  }
  if (!link || !subjectKind) {
    // An automation hears every record's event; one this list is not about is
    // nothing to do, not a failure.
    return { ...refused("This list does not keep entries about that record."), ...(ctx.wire ? { skipped: true as const } : {}) };
  }
  const decl = link.entries!;

  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (!CONTROL.has(k) && !blank(v)) fields[k] = v;
  if (blank(fields[decl.date])) fields[decl.date] = await platform().accounts.dayFor(ctx.userId);

  // The list's own field checks, the ones its record form is held to.
  const fieldKind = `${list}:item`;
  const defs = await platform().entities.fieldsFor(ctx.orgId, fieldKind);
  const body: Record<string, unknown> = { ...fields };
  try {
    await refuseUnknownFieldsOf(ctx.orgId, fieldKind, body, NATIVE);
  } catch (err) {
    return refused((err as Error).message);
  }
  const missing = defs.filter((d) => d.required && blank(body[d.name]));
  if (missing.length) return refused(`Fill in ${missing.map((d) => d.display_label).join(", ")}.`);
  const type = defs.find((d) => d.name === decl.type);
  if (type?.choices?.length && !type.learns && !blank(body[decl.type]) && !type.choices.includes(String(body[decl.type]))) {
    return refused(`${type.display_label} is one of: ${type.choices.join(", ")}.`);
  }

  const id = ctx.wire ? automationEntryId(ctx, list) : randomUUID();
  const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<RecordsDB>;
  const already = () => db.selectFrom("records_records").select("id").where("id", "=", id).executeTakeFirst();
  const once = { ...refused("Already written."), skipped: true as const, deliverySatisfied: true as const };
  if (ctx.wire && (await already())) return once;

  // The link is in the workspace's shared database and the record in its own,
  // so no one transaction holds both. The link goes first: whatever stops in
  // between leaves a link to nothing, which no page shows, never an entry that
  // is about nothing.
  const pairing = {
    orgId: ctx.orgId,
    sourceKind: fieldKind,
    sourceId: id,
    targetKind: subjectKind,
    targetId: subject.id,
    relationshipKind: link.kind,
  };
  await platform().pairings.create({ ...pairing, createdBy: ctx.wire ? null : ctx.userId });
  let written = false;
  try {
    written = await platform().activity.transaction(ctx.orgId, db, async (trx, log) => {
      const row = await trx
        .insertInto("records_records")
        .values({
          id,
          name: name.slice(0, 200),
          notes: blank(args.notes) ? null : String(args.notes),
          instance: list,
          metadata: { ...castFieldValues(defs, body), ...(ctx.wire ? { [WRITTEN_BY_ITSELF]: true } : {}) },
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (!row) return false;
      await log({
        orgId: ctx.orgId,
        userId: ctx.userId,
        action: "record_created",
        ref: { module: "records", entityType: "record", entityId: id },
        diff: { name },
      });
      return true;
    });
  } catch (err) {
    await platform().pairings.remove(pairing);
    throw err;
  }
  // Another firing of the same event wrote it first; the link is its too.
  if (!written) return once;
  // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
  platform().events.emit("records.record.added", { orgId: ctx.orgId, recordId: id, instance: list });
  return {
    ok: true as const,
    summary: `Recorded "${name}".`,
    data: { id, kind: fieldKind, list, subject_kind: subjectKind, subject_id: subject.id, relationship: link.kind },
  };
}

export function registerAddEntry(): void {
  platform().actions.registerHandler("records.add-entry", (ctx) => addEntry(ctx, requireActionEntity(ctx)));
  platform().actions.registerUndo("records.add-entry", (result) => {
    const d = (result as { ok?: boolean; data?: Record<string, string> } | null)?.data;
    if (!d?.id) return null;
    return {
      action_id: "records:remove-entry",
      entity_kind: d.kind!,
      entity_id: d.id,
      args: { list: d.list!, subject_kind: d.subject_kind!, subject_id: d.subject_id!, relationship: d.relationship! },
    };
  });
}
