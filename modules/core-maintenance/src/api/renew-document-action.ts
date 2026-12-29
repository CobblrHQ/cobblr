import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { platform, ActionRefusal } from "@cobblr/platform-contract";
import { z } from "zod";
import { sql, type Kysely } from "kysely";
import type { CoreMaintenanceDB } from "../db.js";
import { renewalDocumentTypes } from "../renewal-documents.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { termValues } from "../term-fields.js";
import type { ScheduleRow } from "../schedules-store.js";
import { moneyForStorage } from "@cobblr/platform-contract/money";
import { instantOnDay } from "@cobblr/platform-contract/day";
import { optionalUuid } from "@cobblr/platform-contract/optional-fields";

const entryDefaults = { description: null, performed_at: null, scheduled_at: null, cost_cents: null, performed_by: null, notes: null, recurrence_rule: null, last_notified_at: null, nag_snoozed_until: null, nag_stopped_at: null, schedule_id: null };
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => instantOnDay(value) !== null, "Choose a real date.");
export const RenewalDocumentArgs = z.object({
  document_type: z.string().default("registration"), record_kind: z.string().min(1).max(160), record_id: z.string().uuid(),
  previous_expiry: Day, new_expiry: Day, cost: z.union([z.string().refine(value => value === "" || (Number.isFinite(Number(value)) && Number(value) >= 0), "Check the fee."), z.number().finite().nonnegative()]).optional(), currency: z.string().regex(/^[A-Z]{3}$/).optional(), reference: z.string().trim().max(200).optional(),
  folder: z.string().trim().min(1).max(200).default("Car documents"), schedule_id: optionalUuid(),
});

async function projectExpiry(orgId: string, kind: string, id: string, field: string, expected: unknown, target: unknown) {
  const writer = await platform().entities.getWriter(orgId, kind);
  if (!writer?.version || !writer.updateIf) throw new ActionRefusal("Enable versioned updates for this record before filing its renewal.");
  const version = await writer.version(orgId, id);
  const current = await platform().entities.lookup(orgId, kind, id);
  if (!current || !version) throw new ActionRefusal("The renewal record is no longer available. Restore it before retrying.");
  const metadata = current.fields.metadata as Record<string, unknown> | undefined;
  const value = metadata?.[field] ?? current?.fields[field] ?? null;
  const day = (raw: unknown) => raw == null ? null : String(raw).slice(0, 10);
  if (day(value) === day(target)) return;
  if (!version || day(value) !== day(expected)) throw new ActionRefusal("Another expiry edit came after this renewal. Keep it and review the filing.");
  if (!await writer.updateIf(orgId, id, { metadata: { ...metadata, [field]: target } }, version)) throw new ActionRefusal("The record changed while filing its renewal. Check it again.");
}

export function registerRenewDocumentAction(): void {
  platform().actions.registerPlanner("core-maintenance.renew-document", async ctx => {
    const parsed = RenewalDocumentArgs.safeParse(ctx.args);
    if (!parsed.success) return { error: "Choose the car, previous expiry and new expiry before filing this document." };
    const d = parsed.data;
    const record = await platform().entities.lookup(ctx.orgId, d.record_kind, d.record_id, { userId: ctx.userId ?? undefined });
    const type = renewalDocumentTypes.find(t => t.id === d.document_type);
    if (!record || !type) return { error: "Choose a record and renewal type in this workspace." };
    return { title: `${type.label} renewal for ${record.title}`, lines: [
      `New expiry ${d.new_expiry} (was ${d.previous_expiry}).`,
      ...(d.cost != null ? [`Fee ${d.cost}.`] : []), ...(d.reference ? [`Confirmation ${d.reference}.`] : []),
      `File the original in your Vault folder: ${d.folder}.`,
    ] };
  });
  platform().actions.registerHandler("core-maintenance.renew-document", async ctx => {
    const parsed = RenewalDocumentArgs.safeParse(ctx.args);
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the renewal values." };
    if (!ctx.userId || !ctx.document?.bytes.length) return { ok: false, error: "Attach the original document to the renewal card, then confirm it." };
    const document = ctx.document, userId = ctx.userId;
    const d = parsed.data;
    const type = renewalDocumentTypes.find(t => t.id === d.document_type);
    if (!type) return { ok: false, error: "Choose a renewal document type." };
    if (d.new_expiry <= d.previous_expiry) return { ok: false, error: "The new expiry must be after the previous expiry." };
    const viewer = { userId: ctx.userId };
    const record = await platform().entities.lookup(ctx.orgId, d.record_kind, d.record_id, viewer);
    const defs = await platform().entities.fieldsFor(ctx.orgId, d.record_kind);
    const hidden = await platform().entities.hiddenFields(ctx.orgId, d.record_kind, viewer);
    if (!record || hidden.has(type.expiryField) || !defs.some(f => f.name === type.expiryField && f.type === "date")) return { ok: false, error: "Choose a record whose renewal expiry you may read." };
    const metadata = record.fields.metadata as Record<string, unknown> | undefined;
    const previous = record.fields[type.expiryField] ?? metadata?.[type.expiryField] ?? null;
    const baseKind = await platform().entities.baseKindOf(ctx.orgId, d.record_kind);
    const writer = await platform().entities.getWriter(ctx.orgId, d.record_kind);
    if (!writer?.version || !writer.updateIf) throw new ActionRefusal("Enable versioned updates for this record before filing its renewal.");
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<CoreMaintenanceDB>;
    return platform().exclusive.serial(`document-renewal:${ctx.orgId}:${baseKind}:${d.record_id}:${type.expiryField}`, async () => {
      const baseKey = `${baseKind}:${d.record_id}:${type.expiryField}:${d.previous_expiry}`;
      let key = baseKey;
      const signature = createHash("sha256").update(JSON.stringify(d)).update(document.bytes).digest("hex");
      let intent = await db.selectFrom("core_maintenance_document_intents").selectAll().where("key", "=", key).executeTakeFirst();
      for (let confirmation = 1; intent?.state === "undone"; confirmation++) {
        key = `${baseKey}:${confirmation}`;
        intent = await db.selectFrom("core_maintenance_document_intents").selectAll().where("key", "=", key).executeTakeFirst();
      }
      if (!intent) {
        const pending = await db.selectFrom("core_maintenance_document_intents").select("key").where("state", "in", ["renewing", "undoing"]).where(sql<boolean>`payload->>'lock_key' = ${`document-renewal:${ctx.orgId}:${baseKind}:${d.record_id}:${type.expiryField}`}`).executeTakeFirst();
        if (pending) throw new ActionRefusal("Finish the earlier renewal or Undo before recording another renewal.");
        const fresh = await platform().entities.lookup(ctx.orgId, d.record_kind, d.record_id, viewer);
        if (!fresh) throw new ActionRefusal("The renewal record is no longer available.");
        const freshExpiry = (fresh.fields.metadata as Record<string, unknown> | undefined)?.[type.expiryField] ?? fresh.fields[type.expiryField] ?? null;
        if (freshExpiry !== previous) throw new ActionRefusal("This record's expiry changed. Check the renewal again.");
        if (previous != null && String(previous).slice(0, 10) !== d.previous_expiry) throw new ActionRefusal("This record's expiry changed. Check the renewal again.");
        const schedules = await db.selectFrom("core_maintenance_schedules").selectAll().where("entity_id", "=", d.record_id).where("ended_at", "is", null).execute();
        const candidates: ScheduleRow[] = [];
        for (const row of schedules) if (row.anchor && (row.expiry_field === type.expiryField || (!row.expiry_field && row.name.toLowerCase() === type.label.toLowerCase())) && await platform().entities.baseKindOf(ctx.orgId, `${row.entity_module}:${row.entity_type}`) === baseKind) candidates.push(row);
        const old = d.schedule_id ? candidates.find(row => row.id === d.schedule_id) : candidates.length === 1 ? candidates[0] : undefined;
        if (d.schedule_id && !old || candidates.length > 1 && !old) throw new ActionRefusal("Choose the renewal schedule for this document.");
        if (old && !old.expiry_field && old.current_expiry?.toISOString().slice(0, 10) !== d.previous_expiry) throw new ActionRefusal("This schedule expiry changed. Check the renewal again.");
        const [entity_module, entity_type] = (old ? `${old.entity_module}:${old.entity_type}` : d.record_kind).split(":") as [string, string];
        const scheduleId = old?.id ?? randomUUID(), entryId = randomUUID(), performedAt = new Date();
        const expiry = new Date(d.new_expiry + "T12:00:00Z"), start = new Date(d.previous_expiry + "T12:00:00Z");
        const term = await termValues(db, ctx.orgId, { id: scheduleId, entity_module, entity_type, entity_id: d.record_id }, start, expiry, { cost_cents: d.cost == null || d.cost === "" ? undefined : moneyForStorage(d.cost, "cents"), currency: d.currency, reference: d.reference });
        const payload = { lock_key: `document-renewal:${ctx.orgId}:${baseKind}:${d.record_id}:${type.expiryField}`, record_kind: d.record_kind, record_id: d.record_id, expiry_field: type.expiryField, original_expiry: previous, new_expiry: d.new_expiry, schedule_id: scheduleId, entry_id: entryId, old_schedule: old ?? null };
        intent = await platform().activity.transaction(ctx.orgId, db, async (tx, log) => {
          await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx);
          const prior = await tx.selectFrom("core_maintenance_document_intents").selectAll().where("key", "=", key).executeTakeFirst();
          if (prior) return prior;
          if (old) {
            const current = await tx.selectFrom("core_maintenance_schedules").selectAll().where("id", "=", old.id).forUpdate().executeTakeFirst();
            if (!isDeepStrictEqual(current, old)) throw new ActionRefusal("This schedule changed. Check the renewal again.");
          } else {
            await tx.insertInto("core_maintenance_schedules").values({ id: scheduleId, entity_module, entity_type, entity_id: d.record_id, name: type.label, anchor: sql<ScheduleRow["anchor"]>`${JSON.stringify(d.previous_expiry.slice(5))}::jsonb`, remind: { on: "month_start" }, every_n: 1, every_unit: "year", expiry_field: type.expiryField, current_expiry: null, overdue_every: null, counter_field: null, counter_every: null, last_done_at: null, last_done_counter: null }).execute();
          }
          const occurrence = await tx.selectFrom("core_maintenance_entries").selectAll().where("schedule_id", "=", scheduleId).where("performed_at", "is", null).execute();
          await tx.insertInto("core_maintenance_entries").values({ ...entryDefaults, ...term, id: entryId, entity_module, entity_type, entity_id: d.record_id, name: old?.name ?? type.label, schedule_id: scheduleId, performed_at: performedAt, performed_by: ctx.userId, scheduled_at: start, notes: null }).execute();
          await tx.updateTable("core_maintenance_schedules").set({ expiry_field: type.expiryField, current_expiry: null, last_done_at: performedAt, updated_at: new Date() }).where("id", "=", scheduleId).execute();
          await tx.deleteFrom("core_maintenance_entries").where("schedule_id", "=", scheduleId).where("performed_at", "is", null).execute();
          await tx.insertInto("core_maintenance_entries").values({ ...entryDefaults, entity_module, entity_type, entity_id: d.record_id, name: old?.name ?? type.label, schedule_id: scheduleId, scheduled_at: expiry }).execute();
          const stored = await tx.insertInto("core_maintenance_document_intents").values({ key, signature, user_id: userId, payload: { ...payload, occurrences: occurrence }, state: "renewing" }).returningAll().executeTakeFirstOrThrow();
          await log({ orgId: ctx.orgId, userId, action: "term_created", ref: { module: "core-maintenance", entityType: "term", entityId: entryId }, diff: { name: old?.name ?? type.label } });
          return stored;
        });
      }
      if (intent.signature !== signature || intent.user_id !== ctx.userId) throw new ActionRefusal("This renewal already has a different document. Finish its original filing first.");
      if (intent.state === "undoing" || intent.state === "undone") throw new ActionRefusal("This renewal was undone. Check the record before renewing again.");
      const saved = intent.payload;
      const current = await platform().entities.lookup(ctx.orgId, saved.record_kind, saved.record_id, viewer);
      const fields = { ...current?.fields, ...(current?.fields.metadata as Record<string, unknown> | undefined) };
      const day = String(fields[saved.expiry_field] ?? "").slice(0, 10);
      if (day && day !== d.previous_expiry && day !== saved.new_expiry) throw new ActionRefusal("Another expiry edit came after this renewal. Keep it and review the filing.");
      const filed = intent.filing ?? await platform().vault.file(ctx.orgId, userId, { ...document, folder: d.folder, deliveryKey: `renewal:${key}` });
      if (intent.state !== "done") {
        await db.updateTable("core_maintenance_document_intents").set({ filing: filed, file_id: filed.fileId }).where("key", "=", key).where("state", "=", "renewing").execute();
        await deliverDocumentRenewal(db, ctx.orgId, key);
      }
      return { ok: true, summary: `${type.label} renewed to ${saved.new_expiry}. The original is in your Vault.`, result: { entry_id: saved.entry_id, schedule_id: saved.schedule_id, vault_file_id: filed.fileId, folder_id: filed.folderId, folder_name: filed.folderName, new_expiry: saved.new_expiry, intent_key: key }, before: saved };
    });
  });
  platform().actions.registerUndo("core-maintenance.renew-document", value => {
    const result = value as { ok?: boolean; result?: Record<string, unknown>; before?: Record<string, unknown> };
    return result.ok && result.result && result.before ? { action_id: "core-maintenance:undo-document-renewal", args: { ...result.result, before: result.before } } : null;
  });
  platform().actions.registerHandler("core-maintenance.undo-document-renewal", async ctx => {
    if (!ctx.userId) return { ok: false, error: "Sign in to undo this renewal." };
    const userId = ctx.userId;
    const args = ctx.args ?? {};
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<CoreMaintenanceDB>;
    const key = String(args.intent_key ?? "");
    const intent = await db.selectFrom("core_maintenance_document_intents").selectAll().where("key", "=", key).executeTakeFirst();
    if (!intent || intent.user_id !== ctx.userId) throw new ActionRefusal("This Undo does not belong to this renewal.");
    return platform().exclusive.serial(intent.payload.lock_key, () => undoDocumentRenewal(db, ctx.orgId, key, userId));
  });
}

export async function undoDocumentRenewal(db: Kysely<CoreMaintenanceDB>, orgId: string, key: string, userId: string) {
 let intent = await db.selectFrom("core_maintenance_document_intents").selectAll().where("key", "=", key).executeTakeFirstOrThrow();

      const saved = intent.payload;
      if (intent.user_id !== userId) throw new ActionRefusal("This Undo does not belong to this renewal.");
      if (intent.state === "undone") return { ok: true, summary: "The renewal and Vault filing were undone." };
      const record = await platform().entities.lookup(orgId, saved.record_kind, saved.record_id, { userId });
      const fields = { ...record?.fields, ...(record?.fields.metadata as Record<string, unknown> | undefined) };
      const expiry = fields[saved.expiry_field];
      if (String(expiry ?? "").slice(0, 10) !== saved.new_expiry && expiry !== saved.original_expiry) throw new ActionRefusal("Another expiry edit came after this renewal. Keep those changes.");
      intent = await db.transaction().execute(async tx => {
        const current = await tx.selectFrom("core_maintenance_document_intents").selectAll().where("key", "=", key).forUpdate().executeTakeFirstOrThrow();
        if (current.state === "undoing" || current.state === "undone") return current;
        await tx.selectFrom("core_maintenance_schedules").select("id").where("id", "=", saved.schedule_id).forUpdate().executeTakeFirstOrThrow();
        const latest = await tx.selectFrom("core_maintenance_entries").select("id").where("schedule_id", "=", saved.schedule_id).where("is_term", "=", true).orderBy("term_end", "desc").executeTakeFirst();
        if (latest?.id !== saved.entry_id) throw new ActionRefusal("Another renewal came after this one. Keep those changes.");
        return tx.updateTable("core_maintenance_document_intents").set({ state: "undoing" }).where("key", "=", key).returningAll().executeTakeFirstOrThrow();
      });
      if (intent.state !== "undone") {
        await projectExpiry(orgId, saved.record_kind, saved.record_id, saved.expiry_field, saved.new_expiry, saved.original_expiry);
        const fileId = intent.file_id ?? (await platform().vault.delivery(orgId, userId, `renewal:${key}`))?.fileId;
        if (fileId) await platform().vault.remove(orgId, userId, fileId);
        await db.transaction().execute(async tx => {
          const current = await tx.selectFrom("core_maintenance_document_intents").select("state").where("key", "=", key).forUpdate().executeTakeFirstOrThrow();
          if (current.state === "undone") return;
          await tx.deleteFrom("core_maintenance_entries").where("id", "=", saved.entry_id).execute();
          await tx.deleteFrom("core_maintenance_entries").where("schedule_id", "=", saved.schedule_id).where("performed_at", "is", null).execute();
          if (saved.old_schedule) {
            const old = saved.old_schedule;
            await tx.updateTable("core_maintenance_schedules").set({ expiry_field: old.expiry_field, current_expiry: old.current_expiry ? new Date(old.current_expiry) : null, last_done_at: old.last_done_at ? new Date(old.last_done_at) : null, last_done_counter: old.last_done_counter, updated_at: new Date() }).where("id", "=", saved.schedule_id).execute();
            for (const occurrence of saved.occurrences) await tx.insertInto("core_maintenance_entries").values(occurrence).execute();
          } else await tx.deleteFrom("core_maintenance_schedules").where("id", "=", saved.schedule_id).execute();
          await tx.updateTable("core_maintenance_document_intents").set({ state: "undone" }).where("key", "=", key).execute();
        });
      }
      return { ok: true, summary: "The renewal and Vault filing were undone." };
}

export async function deliverDocumentRenewal(db: Kysely<CoreMaintenanceDB>, orgId: string, key: string): Promise<void> {
 const intent = await db.selectFrom("core_maintenance_document_intents").selectAll().where("key", "=", key).executeTakeFirstOrThrow();
 if (intent.state !== "renewing") return;
 const filed = intent.filing ?? await platform().vault.delivery(orgId, intent.user_id, `renewal:${key}`);
 if (!filed) throw new ActionRefusal("Attach the original document and retry this renewal to finish its filing.");
 if (!filed.folderId || !filed.folderName) throw new ActionRefusal("The original document was removed. Restore it before finishing this renewal.");
 const filing = { fileId: filed.fileId, folderId: filed.folderId, folderName: filed.folderName };
 await db.updateTable("core_maintenance_document_intents").set({ filing, file_id: filed.fileId }).where("key", "=", key).where("state", "=", "renewing").execute();
 const saved = intent.payload;
 await projectExpiry(orgId, saved.record_kind, saved.record_id, saved.expiry_field, saved.original_expiry, saved.new_expiry);
 await platform().vault.link(orgId, intent.user_id, filed.fileId, { kind: "core-maintenance:term", id: saved.entry_id });
 await db.updateTable("core_maintenance_document_intents").set({ state: "done" }).where("key", "=", key).where("state", "=", "renewing").execute();
}

// PERMANENT RECONCILE: recover a filed original or an Undo whose acknowledgement was interrupted.
// BORN WITH: the document actions commit renewing or undoing before delivering their effects.
export async function recoverDocumentRenewals(db: Kysely<CoreMaintenanceDB>, orgId: string): Promise<void> {
 let cursor: string | null = null;
 for (;;) {
  let query = db.selectFrom("core_maintenance_document_intents").selectAll().where("state", "in", ["renewing", "undoing"]).orderBy("key").limit(100);
  if (cursor) query = query.where("key", ">", cursor);
  const rows = await query.execute();
  for (const row of rows) {
   try {
    await platform().exclusive.serial(row.payload.lock_key, async () => {
     const current = await db.selectFrom("core_maintenance_document_intents").select("state").where("key", "=", row.key).executeTakeFirst();
     if (current?.state === "undoing") await undoDocumentRenewal(db, orgId, row.key, row.user_id);
     else if (current?.state === "renewing") await deliverDocumentRenewal(db, orgId, row.key);
    });
   } catch (error) { platform().health.notePassFailure("core-maintenance.document-delivery", `${orgId}:${row.key}`, error); }
  }
  if (rows.length < 100) return;
  cursor = rows[rows.length - 1]!.key;
 }
}
export function registerDocumentRecovery(): void {
 // SAYS-WHY: finishes the renewal, or the undo of one, that a person already pressed; the saved intent holds what they chose.
 platform().sweeps.register(narrowSweep({ name: "core-maintenance.document-delivery", module: "core-maintenance", everyMs: 30_000,
  visit: async ({ db, orgId }) => { await recoverDocumentRenewals(db as Kysely<CoreMaintenanceDB>, orgId); },
 }, async ({ db }) => !!await (db as Kysely<CoreMaintenanceDB>).selectFrom("core_maintenance_document_intents").select("key").where("state", "in", ["renewing", "undoing"]).limit(1).executeTakeFirst()));
}
