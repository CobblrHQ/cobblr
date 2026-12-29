import { ReviewRequired } from "../../../drivers/job-review.js";
// One upload from a slicer (print from your slicer, #10068): file it in the
// print file library, and when the person pressed "Upload and print", make its
// job and send it through sendAndWatch, the same send as the job page's Start,
// with every one of its gates. This file only ever refuses more than that send
// does (a file for another printer, a printer that is busy or cannot be
// reached); it is never a second way to start a print.
//
// A file that reached Cobblr is kept whatever happens next. What is already
// known when it arrives (a gate said no) is answered to the slicer as an error
// in one sentence, so it shows a failure; only what nobody can say yet is told
// in a notification.
import { publicBaseUrl } from "@cobblr/platform-contract/public-url";
import { recordAddress } from "@cobblr/platform-contract/record-address";
import { platform } from "@cobblr/platform-contract";
import { withArticle } from "@cobblr/platform-contract/plural";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { buildDriver } from "../../../api/connections.js";
import { sendAndWatch } from "../../../api/jobs.js";
import { claimSend, markJobTerminal, TERMINAL } from "../../../jobs-core.js";
import { clearedSinceLastEnd } from "../../../bed-state.js";
import { known3dPrinterIds } from "../../../farm-records.js";
import { fileLibraryItem, type LibraryUpload } from "../../../api/library.js";
import { extractPlateMetadata } from "../../../library/extract-metadata.js";
import { plateView } from "../../../library/plate-view.js";
import { classify, isAssignable } from "../../../state.js";
import { gatherCandidates } from "../api/printing-profiles.js";
import { rankPrinters } from "../pick-printer.js";
import { isPersonalDocumentRefused } from "@cobblr/platform-contract/personal-documents";
import { oneLargeSend } from "./budget.js";
import { fitRefusal } from "./fit.js";
import type { SlicedFor, SlicerFileKind } from "./upload-file.js";

export const FARM = "farm";

const CONFIRM_FIRST = "Mark the bed clear in Cobblr first";

export interface SlicerUpload {
  file: LibraryUpload;
  kind: SlicerFileKind;
  sliced: SlicedFor;
  print: boolean;
  /** "farm" or a printer's machine record id. */
  target: string;
  /** The key it came with. */
  keyId: string;
  /** Who sent it, as the print files list shows them. */
  byName?: string | null;
}

export interface SlicerOutcome {
  /** "filed" and "started" are successes; every other one is answered to the slicer as an error carrying `message`. */
  outcome: "filed" | "started" | "refused" | "waiting" | "active";
  message: string;
  name: string;
  job_id: string | null;
  library_id: string | null;
}

export interface PrinterLink {
  connection_id: string;
  remote_device_id: string;
  machine_id: string;
  name: string;
}

export async function printerOfTarget(db: Kysely<DigifabDB>, target: string): Promise<PrinterLink | null> {
  if (!/^[0-9a-f-]{36}$/i.test(target)) return null;
  const l = await db.selectFrom("digifab_device_links").selectAll().where("machine_id", "=", target).executeTakeFirst();
  return l ? { connection_id: l.connection_id, remote_device_id: l.remote_device_id, machine_id: l.machine_id, name: l.machine_label ?? l.remote_device_name ?? "the printer" } : null;
}

type Row = { id: string; library_id: string | null; job_id: string | null; outcome: string; reason: string | null; print_asked: boolean; file_name: string };

export async function receiveSlicerUpload(db: Kysely<DigifabDB>, orgId: string, userId: string, up: SlicerUpload): Promise<SlicerOutcome> {
  const name = up.file.originalname;
  let out: SlicerOutcome = { outcome: "active", message: `${name} is still being received, so nothing new was started.`, name, job_id: null, library_id: null };
  // One at a time per person, place and bytes: a slicer's retry that arrives while the first is still being sent does nothing.
  // SKIP-IF-BUSY OK: busy means these very bytes are being sent right now; this retry is answered "still being received".
  await platform().exclusive.run(`slicer-upload:${orgId}:${userId}:${up.target}:${up.file.sha256}`, async () => {
    out = await receive(db, orgId, userId, up);
  });
  return out;
}

/** Why the earlier upload of these bytes still stands (so this one is a retry), or null once its print has ended. */
async function stillOn(db: Kysely<DigifabDB>, row: Row): Promise<string | null> {
  if (row.job_id) {
    const job = await db.selectFrom("digifab_jobs").select(["status", "remote_job_id", "start_unknown_at", "send_token"]).where("id", "=", row.job_id).executeTakeFirst();
    if (!job || TERMINAL.has(job.status)) return null;
    // Nobody heard whether it started (the start went unanswered, or a send is mid-way or died there): a person looks, nothing is re-sent.
    if (job.start_unknown_at || (job.status === "queued" && (job.send_token || row.outcome === "started"))) return "may already be printing (look at the printer)";
    // Still queued otherwise: refused, or the send never left, is tried again.
    return job.status === "queued" && !job.remote_job_id ? null : "is already printing";
  }
  if (row.outcome !== "waiting") return null;
  // Waiting for a printer to be chosen: a person who chose one made a job from the library file.
  const jobs = await db
    .selectFrom("digifab_jobs")
    .innerJoin("digifab_library", "digifab_library.file_id", "digifab_jobs.file_id")
    .select("digifab_jobs.status")
    .where("digifab_library.id", "=", row.library_id!)
    .execute();
  if (!jobs.length) return "is already waiting for you to choose a printer";
  return jobs.every((j) => TERMINAL.has(j.status)) ? null : "is already on its way to a printer";
}

/** A print of these bytes from this address that has not ended, whether or not its file is still in the library. */
async function running(db: Kysely<DigifabDB>, userId: string, up: SlicerUpload): Promise<SlicerOutcome | null> {
  const rows = await db
    .selectFrom("digifab_slicer_uploads")
    .select(["id", "library_id", "job_id", "outcome", "reason", "print_asked", "file_name"])
    .where("user_id", "=", userId)
    .where("target", "=", up.target)
    .where("file_sha", "=", up.file.sha256)
    .where("job_id", "is not", null)
    .orderBy("created_at", "desc")
    .execute();
  for (const row of rows) {
    const still = await stillOn(db, row);
    if (still) return { outcome: "active", message: `${row.file_name} ${still}, so nothing new was started.`, name: row.file_name, job_id: row.job_id, library_id: row.library_id };
  }
  return null;
}

async function receive(db: Kysely<DigifabDB>, orgId: string, userId: string, up: SlicerUpload): Promise<SlicerOutcome> {
  // A key revoked while its file was arriving files nothing.
  const gone = await noLongerAllowed(orgId, userId, up.keyId);
  if (gone) return { outcome: "refused", message: `${gone} Nothing was saved.`, name: up.file.originalname, job_id: null, library_id: null };
  if (up.print) {
    const on = await running(db, userId, up);
    if (on) return on;
  }
  const columns = ["id", "library_id", "job_id", "outcome", "reason", "print_asked", "file_name"] as const;
  let row: Row | undefined = await db
    .selectFrom("digifab_slicer_uploads")
    .select(columns)
    .where("user_id", "=", userId)
    .where("target", "=", up.target)
    .where("file_sha", "=", up.file.sha256)
    .orderBy("created_at", "desc")
    .executeTakeFirst();
  // A file removed from the library since is filed again.
  if (row?.library_id && !(await db.selectFrom("digifab_library").select("id").where("id", "=", row.library_id).executeTakeFirst())) row = undefined;

  if (row && !up.print) return { outcome: "filed", message: `${row.file_name} is already in Cobblr's print files.`, name: row.file_name, job_id: null, library_id: row.library_id };

  let libraryId = row?.library_id ?? null;
  if (row) {
    const still = await stillOn(db, row);
    if (still) return { outcome: "active", message: `${row.file_name} ${still}, so nothing new was started.`, name: row.file_name, job_id: row.job_id, library_id: row.library_id };
    // Its print ended: this press is a new print of the same file. A job that was never sent is tried again instead.
    const job = row.job_id ? await db.selectFrom("digifab_jobs").select("status").where("id", "=", row.job_id).executeTakeFirst() : null;
    if (row.job_id ? job?.status !== "queued" : row.outcome === "waiting") row = undefined;
  }
  if (!row) {
    if (!libraryId) {
      const item = await fileLibraryItem(db, orgId, up.file, up.file.originalname, { sent_from: { by: userId, by_name: up.byName ?? null, at: new Date().toISOString() } }).catch((e: unknown) => {
        if (isPersonalDocumentRefused(e)) return e;
        throw e;
      });
      if (isPersonalDocumentRefused(item)) return { outcome: "refused", message: item.message, name: up.file.originalname, job_id: null, library_id: null };
      if (!item) throw new Error("File storage is unavailable.");
      libraryId = item.id;
    }
    row = await db
      .insertInto("digifab_slicer_uploads")
      .values({ user_id: userId, target: up.target, file_sha: up.file.sha256, file_name: up.file.originalname, library_id: libraryId, key_id: up.keyId, bytes: up.file.size })
      .returning(columns)
      .executeTakeFirstOrThrow();
    if (!up.print) return { outcome: "filed", message: `${row.file_name} is in Cobblr's print files.`, name: row.file_name, job_id: null, library_id: row.library_id };
  }
  return print(db, orgId, userId, row, up);
}

async function print(db: Kysely<DigifabDB>, orgId: string, userId: string, row: Row, up: SlicerUpload): Promise<SlicerOutcome> {
  const item = await db.selectFrom("digifab_library").select(["id", "name", "file_id"]).where("id", "=", row.library_id!).executeTakeFirstOrThrow();
  await db.updateTable("digifab_slicer_uploads").set({ print_asked: true }).where("id", "=", row.id).execute();
  const view = await plateView(up.file.path, up.file.originalname).catch(() => Buffer.alloc(0));
  const meta = extractPlateMetadata(up.file.originalname.replace(/\.gcode\.3mf$/i, ".3mf"), view);

  const picked = up.target === FARM ? await pickForFarm(db, orgId, up, meta) : await printerOfTarget(db, up.target).then((p) => (p ? { ok: true as const, printer: p } : { ok: false as const, reason: "This printer is no longer linked in Cobblr." }));
  const notAPrinter = picked.ok && !(await known3dPrinterIds(orgId)).has(picked.printer.machine_id)
    ? `${picked.printer.name} is not filed as a 3D printer in Cobblr, so a slicer cannot start it.`
    : null;

  // A job an earlier try left queued is only for the printer it was aimed at. Anywhere else it is cancelled, so that the
  // printer that is checked below is the one that starts and nothing waits for the other.
  let jobId = row.job_id;
  if (jobId) {
    const old = await db.selectFrom("digifab_jobs").select(["id", "status", "connection_id", "target_device", "linked_machine_id"]).where("id", "=", jobId).executeTakeFirst();
    const same = !!old && picked.ok && !notAPrinter && old.connection_id === picked.printer.connection_id && old.target_device === picked.printer.remote_device_id && old.linked_machine_id === picked.printer.machine_id;
    if (old && !same) {
      if (!(await claimSend(db, old.id, ["queued"]))) return { outcome: "active", message: `${row.file_name} may be starting already (look at the printer), so nothing new was started.`, name: row.file_name, job_id: old.id, library_id: item.id };
      await markJobTerminal(db, old, "cancelled");
      await db.updateTable("digifab_slicer_uploads").set({ job_id: null }).where("id", "=", row.id).execute();
      jobId = null;
    }
  }

  if (notAPrinter) {
    await db.updateTable("digifab_slicer_uploads").set({ outcome: "refused", reason: notAPrinter }).where("id", "=", row.id).execute();
    return { outcome: "refused", message: `Saved but not started: ${notAPrinter}`, name: row.file_name, job_id: null, library_id: item.id };
  }
  if (!picked.ok) {
    await db.updateTable("digifab_slicer_uploads").set({ outcome: "waiting", reason: picked.reason }).where("id", "=", row.id).execute();
    await tell(orgId, userId, "waiting", `${row.file_name} is saved and waiting for you to choose a printer. ${picked.reason}`, { entityType: "print-file", entityId: item.id, link: await printLink(orgId, item.id) });
    return { outcome: "waiting", message: `Saved but not started: ${picked.reason} Choose a printer in Cobblr's print files.`, name: row.file_name, job_id: null, library_id: item.id };
  }
  const printer = picked.printer;

  if (!jobId) {
    jobId = await platform().activity.transaction(orgId, db, async (trx, log) => {
      const job = await trx
        .insertInto("digifab_jobs")
        .values({
          connection_id: printer.connection_id,
          target_device: printer.remote_device_id,
          linked_machine_id: printer.machine_id,
          file_ref: item.name,
          file_id: item.file_id,
          material_type: meta.material ?? null,
          material_grams: meta.filament_g != null ? String(meta.filament_g) : null,
          material_grams_by_tool: meta.filament_g_by_tool ? JSON.stringify(meta.filament_g_by_tool) : null,
        })
        .returning(["id"])
        .executeTakeFirstOrThrow();
      await log({ orgId, userId, action: "job_created", ref: { module: "digifab", entityType: "job", entityId: job.id }, diff: { name: item.name } });
      await trx.updateTable("digifab_slicer_uploads").set({ job_id: job.id, outcome: "starting", reason: null }).where("id", "=", row.id).execute();
      return job.id;
    });
  }
  // Written before the send, so a retry that arrives after a crash here finds the job and never makes another.
  await db.updateTable("digifab_slicer_uploads").set({ job_id: jobId, outcome: "starting", reason: null }).where("id", "=", row.id).execute();

  let refusal = await doorRefusal(db, orgId, printer, up);
  let unknown = false;
  if (!refusal) {
    await oneLargeSend(orgId, up.file.size, async () => {
      // Asked again now: a slow upload, or a wait for another large send, can be minutes after the door let this in.
      refusal = await noLongerAllowed(orgId, userId, up.keyId);
      if (refusal) return;
      const r = await sendAndWatch(db, orgId, jobId!, undefined, undefined, undefined, async () => {
        const denied = await noLongerAllowed(orgId, userId, up.keyId);
        if (denied) throw new ReviewRequired(denied);
      });
      if (!r.ok) {
        refusal = r.message;
        unknown = r.code === "start_unknown";
      }
    });
  }
  if (refusal) {
    await db.updateTable("digifab_slicer_uploads").set({ outcome: unknown ? "started" : "refused", reason: refusal }).where("id", "=", row.id).execute();
    if (!unknown) await db.updateTable("digifab_jobs").set({ error: refusal.slice(0, 300), updated_at: new Date() }).where("id", "=", jobId).execute();
    // Nobody can say yet whether it started, so the person is told where they will see it later.
    if (unknown) {
      const link = await platform().entities.recordAddressForEntity(orgId, "digifab:job", jobId).catch(() => null);
      await tell(orgId, userId, "unknown", `${row.file_name}: it is not known whether it started on ${printer.name}. ${refusal}`, { entityType: "job", entityId: jobId, link: link ?? null });
    }
    return { outcome: "refused", message: unknown ? `Saved, but it is not known whether it started on ${printer.name}: ${refusal}` : `Saved but not started on ${printer.name}: ${refusal}`, name: row.file_name, job_id: jobId, library_id: item.id };
  }
  await db.updateTable("digifab_slicer_uploads").set({ outcome: "started", reason: null }).where("id", "=", row.id).execute();
  return { outcome: "started", message: `Printing ${row.file_name} on ${printer.name}.`, name: row.file_name, job_id: jobId, library_id: item.id };
}

/** The key, the membership and the right to start a print, as they are at this moment. */
async function noLongerAllowed(orgId: string, userId: string, keyId: string): Promise<string | null> {
  if (!(await platform().auth.apiKeyStillLive(keyId))) return "This key was revoked while the file was arriving.";
  if (!(await platform().auth.userMayRun({ orgId, userId, actionId: "digifab:send" }))) return "You may no longer start a print in this workspace.";
  return null;
}

/** What this door knows that the send does not ask: the file is for this printer, and the printer answers and is free. */
async function doorRefusal(db: Kysely<DigifabDB>, orgId: string, printer: PrinterLink, up: SlicerUpload): Promise<string | null> {
  const conn = await platform().devices.connections().getInternal(orgId, printer.connection_id);
  if (!conn) return "The printer's connection is gone.";
  const profile = await db.selectFrom("digifab_printing_profiles").select(["printer_model", "nozzle_mm"]).where("machine_id", "=", printer.machine_id).executeTakeFirst();
  const fit = fitRefusal(up.kind, up.sliced, {
    name: printer.name,
    connection_type: conn.type,
    profile: profile ? { printer_model: profile.printer_model, nozzle_mm: profile.nozzle_mm == null ? null : Number(profile.nozzle_mm) } : null,
  });
  if (fit) return fit;
  try {
    const devices = await (await buildDriver(db, orgId, conn)).listDevices();
    const device = devices.find((d) => d.id === printer.remote_device_id);
    if (!device) return `${printer.name} is not on its connection any more.`;
    if (device.enabled === false) return `${printer.name} is switched off in Cobblr.`;
    const state = device.state ?? "";
    const clearedFinish = classify(state) === "complete" && await clearedSinceLastEnd(db, bedKeyOf(printer));
    if (!isAssignable(state) && !clearedFinish) return `${printer.name} is not idle (it says ${device.state || "nothing"}).`;
  } catch {
    return `${printer.name} could not be reached.`;
  }
  return (await confirmedBeds(db)).has(`${printer.connection_id}:${printer.remote_device_id}`) ? null : `${CONFIRM_FIRST}.`;
}

const bedKeyOf = (p: PrinterLink) => ({ connectionId: p.connection_id, deviceId: p.remote_device_id });

/** The beds a person has marked clear at least once. */
async function confirmedBeds(db: Kysely<DigifabDB>): Promise<Set<string>> {
  const rows = await db.selectFrom("digifab_bed_state").select(["connection_id", "remote_device_id"]).where("person_confirmed_at", "is not", null).execute();
  return new Set(rows.map((r) => `${r.connection_id}:${r.remote_device_id}`));
}

type Pick_ = { ok: true; printer: PrinterLink } | { ok: false; reason: string };

/** The farm address: pick-printer's ranking, narrowed to printers that could take this file right now. */
async function pickForFarm(db: Kysely<DigifabDB>, orgId: string, up: SlicerUpload, meta: ReturnType<typeof extractPlateMetadata>): Promise<Pick_> {
  const candidates = await gatherCandidates(orgId, db);
  if (!candidates.length) return { ok: false, reason: "No printer is linked yet." };
  const material = meta.material ?? "";
  const color = meta.color_by_tool?.find(Boolean) ?? null;
  const ranked = rankPrinters({ material, color, grams: meta.filament_g ?? null, bbox_mm: null, nozzle_mm: up.sliced.nozzle_mm }, candidates);
  const types = new Map<string, string>();
  for (const c of await platform().devices.connections().list(orgId)) types.set(c.id, c.type);
  const printers = await known3dPrinterIds(orgId);
  const takes = ranked.filter((p) => p.usable && printers.has(p.machine.id) && !fitRefusal(up.kind, up.sliced, {
    name: p.machine.label ?? p.device.name ?? "a printer",
    connection_type: types.get(p.device.connection_id) ?? "",
    profile: p.profile,
  }));
  if (!takes.length) return { ok: false, reason: "No linked printer takes a file sliced like this." };
  // A file that does not say what it was sliced for cannot choose between printers.
  if (!up.sliced.printer_model && ranked.length > 1) return { ok: false, reason: "The file does not say which printer it was sliced for." };
  const beds = await confirmedBeds(db);
  const looked = takes.filter((p) => beds.has(`${p.device.connection_id}:${p.device.remote_device_id}`));
  const skipped = looked.length < takes.length ? ` ${CONFIRM_FIRST}: a printer whose bed nobody has confirmed is skipped.` : "";
  if (!looked.length) return { ok: false, reason: skipped.trim() };
  const free = looked.filter((p) => p.idle);
  if (!free.length) return { ok: false, reason: `Every printer that can take it is busy or waiting for its bed.${skipped}` };
  const ready = material
    ? free.filter((p) => p.loaded && (!color || p.loaded.color_match) && (meta.filament_g == null || p.loaded.grams_left == null || p.loaded.grams_left >= meta.filament_g))
    : free;
  const best = ready[0];
  if (!best) return { ok: false, reason: `No free printer has ${color ? "that colour of " : ""}${withArticle(material)} spool with enough on it.${skipped}` };
  return { ok: true, printer: { connection_id: best.device.connection_id, remote_device_id: best.device.remote_device_id, machine_id: best.machine.id, name: best.machine.label ?? best.device.name ?? "the printer" } };
}

/** The print files page with this file's Send already open. */
async function printLink(orgId: string, libraryId: string): Promise<string | null> {
  const slug = (await platform().orgs.get(orgId).catch(() => null))?.slug;
  return slug ? recordAddress(publicBaseUrl(), slug, `/digifab?print=${libraryId}`) : null;
}

async function tell(orgId: string, userId: string, what: "waiting" | "unknown", message: string, o: { entityType: "job" | "print-file"; entityId: string; link: string | null }): Promise<void> {
  // capability-except digifab:device-notices-declare-observation: it is about a file a slicer just sent, not something read off a device.
  await platform()
    .notifications.dispatch({
      orgId,
      userId,
      eventType: what === "waiting" ? "digifab.slicer.waiting" : "digifab.slicer.unknown",
      message,
      link_url: o.link ?? "/digifab",
      module: "digifab",
      entityType: o.entityType === "job" ? "digifab:job" : "digifab:print-file",
      entityId: o.entityId,
    })
    .catch((err: unknown) => console.warn(`[digifab] slicer notice not sent: ${(err as Error).message}`));
}
