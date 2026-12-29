import { z } from "zod";
import { platform, type ActionHandler } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { FilamentSourcesSchema } from "@cobblr/platform-contract/filament-sources";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { EDITED_FROM_ARG, EDITED_FROM_HEADER, decodeEditedFrom } from "@cobblr/platform-contract/edited-from";
import { sql } from "kysely";
import type { Kysely } from "kysely";
import { tenantContext, tenantDb, sessionUser, type DigifabDB } from "../db.js";
import { buildDriverById } from "../jobs-core.js";
import { readJobFilamentSources } from "../read-job-filament-sources.js";
import { sourceAcknowledgement } from "../job-filament-sources.js";
import { findJob } from "./job-lookup.js";
import { asyncHandler, badBody } from "./util.js";
import type { Router } from "express";

export const SourceChange = z.object({ filament_sources: FilamentSourcesSchema, acknowledge_material: optionalField(z.boolean()), acknowledged_contents: optionalField(z.string().max(100000)) });

export async function setJobFilamentSources(db: Kysely<DigifabDB>, orgId: string, id: string, change: z.infer<typeof SourceChange>, expectedSources?: unknown, userId: string | null = null) {
  let acknowledgedFor: string | null = null;
  if (change.acknowledge_material) {
    const job = await db.selectFrom("digifab_jobs").selectAll().where("id", "=", id).executeTakeFirst();
    const driver = job?.connection_id ? await buildDriverById(db, orgId, job.connection_id) : null;
    const file = job?.file_id ? await platform().files.read(orgId, job.file_id) : null;
    if (!job || !driver || !file) return null;
    const view = await readJobFilamentSources(db, orgId, { ...job, filament_sources: change.filament_sources, filament_sources_acknowledged: false }, driver, file.filename, file.bytes);
    if (!view) return null;
    acknowledgedFor = sourceAcknowledgement(view);
    if (change.acknowledged_contents !== acknowledgedFor) return null;
  }
  return platform().activity.transaction(orgId, db, async (trx, log) => {
    let update = trx.updateTable("digifab_jobs").set({ filament_sources: JSON.stringify(change.filament_sources), filament_sources_acknowledged: change.acknowledge_material === true, filament_sources_acknowledged_for: acknowledgedFor, filament_source_spools: "[]", updated_at: new Date() })
      .where("id", "=", id).where("status", "in", ["queued", "failed", "cancelled", "awaiting-assignment"])
      .where("send_token", "is", null).where("remote_job_id", "is", null).where("start_unknown_at", "is", null);
    if (expectedSources !== undefined) update = update.where(sql<boolean>`(filament_sources = ${JSON.stringify(expectedSources)}::jsonb or filament_sources = ${JSON.stringify(change.filament_sources)}::jsonb)`);
    const row = await update.returning(["id", "filament_sources", "filament_sources_acknowledged", "status", "updated_at"]).executeTakeFirst();
    if (row) await log({ orgId, userId, action: "filament_sources_set", ref: { module: "digifab", entityType: "job", entityId: id }, diff: { filament_sources: row.filament_sources, acknowledged: row.filament_sources_acknowledged } });
    return row;
  });
}

export function mountJobFilamentSources(jobsRouter: Router): void {
  jobsRouter.get("/filament-sources", asyncHandler(async (req, res) => {
    const query = z.object({ connection_id: z.string().uuid(), device_id: z.string().min(1).max(200), file_id: z.string().uuid() }).safeParse(req.query);
    if (!query.success) return badBody(res, query.error);
    const db = tenantDb(req), orgId = tenantContext(req).org.id;
    const driver = await buildDriverById(db, orgId, query.data.connection_id);
    const file = await platform().files.read(orgId, query.data.file_id);
    if (!driver || !file) return void res.status(404).json({ error: { code: "not_found", message: "Choose an available printer and file." } });
    res.json({ view: await readJobFilamentSources(db, orgId, { connection_id: query.data.connection_id, target_device: query.data.device_id, linked_machine_id: null }, driver, file.filename, file.bytes) });
  }));
  jobsRouter.get("/:id/filament-sources", asyncHandler(async (req, res) => {
    const db = tenantDb(req), orgId = tenantContext(req).org.id;
    const job = await db.selectFrom("digifab_jobs").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    const driver = job?.connection_id ? await buildDriverById(db, orgId, job.connection_id) : null;
    const file = job?.file_id ? await platform().files.read(orgId, job.file_id) : null;
    if (!job) return void res.status(404).json({ error: { code: "not_found", message: "No such job." } });
    res.json({ view: driver ? await readJobFilamentSources(db, orgId, job, driver, file?.filename ?? job.file_ref, file?.bytes ?? new Uint8Array()) : null });
  }));
  // AI-ACTION: digifab:set-material-sources
  jobsRouter.put("/:id/filament-sources", asyncHandler(async (req, res) => {
    if (!await requireCapability(req, res, "digifab:set-material-sources")) return;
    const parsed = SourceChange.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const current = await db.selectFrom("digifab_jobs").select(["filament_sources", "filament_sources_acknowledged"]).where("id", "=", req.params.id!).executeTakeFirst();
    if (current && await platform().http.refuseStaleEdit(req, res, req.params.id!, { filament_sources: current.filament_sources, acknowledge_material: current.filament_sources_acknowledged })) return;
    const opened = decodeEditedFrom(req.get(EDITED_FROM_HEADER));
    const row = await setJobFilamentSources(db, tenantContext(req).org.id, req.params.id!, parsed.data, opened?.filament_sources, sessionUser(req)?.id ?? null);
    if (!row) return void res.status(409).json({ error: { code: "job_changed", message: "This job changed, is gone, already starting or started. Read its sources again before saving." } });
    res.json(row);
  }));
}

export function registerJobFilamentSources(): void {
  const handler = (poolApproved: boolean): ActionHandler => async ctx => {
    const args = (ctx.args ?? {}) as Record<string, unknown>;
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<DigifabDB>;
    const job = await findJob(db, args.job);
    if ("error" in job) return { ok: false, error: job.error };
    if (args.filament_sources === undefined) {
      const row = await db.selectFrom("digifab_jobs").selectAll().where("id", "=", job.id).executeTakeFirst();
      const driver = row?.connection_id ? await buildDriverById(db, ctx.orgId, row.connection_id) : null;
      const file = row?.file_id ? await platform().files.read(ctx.orgId, row.file_id) : null;
      return row && driver ? { ok: true, data: { view: await readJobFilamentSources(db, ctx.orgId, row, driver, file?.filename ?? row.file_ref, file?.bytes ?? new Uint8Array()) } } : { ok: false, error: "Choose this job's printer first." };
    }
    const parsed = SourceChange.safeParse(args);
    if (!parsed.success) return { ok: false, error: parsed.error.issues.map(issue => issue.message).join(" ") };
    const routing = await db.selectFrom("digifab_jobs").select("target_pool").where("id", "=", job.id).executeTakeFirst();
    if (routing?.target_pool && !poolApproved) return { ok: false, error: "This pool job can start automatically when its sources fit. Ask a person through digifab:set-pool-material-sources to change them.", code: "pool_sources_need_person" };
    const opened = args[EDITED_FROM_ARG] as Record<string, unknown> | undefined;
    if (opened || ctx.fromPage) {
      const current = await db.selectFrom("digifab_jobs").select(["filament_sources", "filament_sources_acknowledged"]).where("id", "=", job.id).executeTakeFirst();
      if (!current) return { ok: false, error: "This job is gone." };
      const refused = await platform().http.staleSaveRefusal(ctx.orgId, job.id, opened, { filament_sources: current.filament_sources, acknowledge_material: current.filament_sources_acknowledged }, parsed.data, ctx.fromPage);
      if (refused) return { ok: false, error: refused };
    }
    const row = await setJobFilamentSources(db, ctx.orgId, job.id, parsed.data, opened?.filament_sources, ctx.userId ?? null);
    return row ? { ok: true, summary: routing?.target_pool ? "Filament sources saved. This job may now start through its automatic pool." : "Filament sources saved. Send still needs the existing start approval.", data: { job: row.id, filament_sources: row.filament_sources } } : { ok: false, error: "This job is already starting or started. Its filament sources cannot change." };
  };
  platform().actions.registerHandler("digifab.set-material-sources", handler(false));
  platform().actions.registerHandler("digifab.set-pool-material-sources", handler(true));
}
