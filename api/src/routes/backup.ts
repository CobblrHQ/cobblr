import { bankSecretsTable, captureBankSecrets, restoreBankSecrets } from "../platform/backup-bank-secrets.js";
import { connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { restoreFreshBackup } from "../platform/fresh-backup-restore.js";
import { handoffProofRefusal } from "../platform/secret-handoff.js";
import { currentActor } from "../lib/request-context.js";
import { ownSettingsApi } from "../platform/own-settings-api.js";
import type { OwnerSettingInput } from "../platform/person-setting-steps.js";
// EGRESS-FILE: operator-configured - the accepted trial source, the OAuth broker and Google's token endpoint are the operator's settings or written in the code
import { asWorkspaceItself, hiddenFromThisRequest, turnOnRecordAccess } from "../platform/record-access.js";
import { forgetHealSettled } from "../platform/heal-shim-log.js";
import { withArticle } from "@cobblr/platform-contract/plural";
import { tryHoldExclusive } from "../platform/exclusive.js";
import { productName } from "../platform/product-name.js";
import { captureBackupSecrets, rebindBackupSecrets } from "../platform/secret-backup.js";
// Backup — a full point-in-time copy of a workspace: the Blueprint (its
// setup) + every tenant-DB row + every uploaded file. Restoring a backup
// into a fresh workspace reproduces it exactly. See
// docs/architecture/blueprint-backup-export.md.
//
//   Backup = Blueprint + Data + Files.
//
// Archive layout (a zip):
//   manifest.json          — the blueprint (kind:"cobblr.backup") + data_index
//   data/<table>.jsonl     — one tenant-DB table per file, JSON-lines (ids kept)
//   platform/<table>.jsonl — the workspace's rows in the shared platform tables
//                            (links, people, field sections, label tokens...;
//                            SHARED_WORKSPACE_TABLES says which and why)
//   files/<file_id>        — the original bytes of every uploaded file
//
// Restore preserves entity ids (so foreign keys just work — no remap) and
// re-mints FILE ids (files.write owns the core_files_files row + re-derives
// image variants) and the ids of the shared-table rows (the source workspace
// may still hold them); references to either are value-swapped old→new.
//
// Mounted at /api/v1/orgs/:slug/backup. Owner/admin only.

import { premigrateModules } from "../modules/enable.js";
import { listEntries } from "../modules/registry.js";
import { advanceRestoredSequences } from "./backup-sequences.js";
import { leaveOut } from "../platform/take-provenance.js";
import { uploadMiddleware } from "../platform/uploads.js";
import { UPLOAD_CEILING_BYTES, uploadedFile, type UploadedFile } from "@cobblr/platform-contract/upload";
import { Router, type Request, type Response } from "express";
import { ZipArchive } from "archiver";
import type { Client } from "pg";
import { createClient } from "../db/client-error-guard.js";
import { z } from "zod";
import { SignJWT, jwtVerify } from "jose";
import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { isPersonalDocumentRefused } from "@cobblr/platform-contract/personal-documents";
import { requireAuth } from "../auth/middleware.js";
import { requireRole } from "../auth/capability.js";
import { withTenant } from "../middleware/tenant.js";
import { meta } from "../db/meta.js";
import { acceptedSource } from "../platform/carry-replay.js";
import { repathFiles } from "../platform/file-paths.js";
import { getTenantDb } from "../db/tenant.js";
import { env } from "../env.js";
import {
  listBackupDrivers,
  getBackupDriver,
  changeBackupDestination,
  runDestination,
  listDestinationBackups,
  deleteOlderBackup,
  nextRunFrom,
  encryptDestCredentials,
  googleDriveConfigured,
  brokerClientConfigured,
  brokerServerEnabled,
  googleDriveUsable,
  GOOGLE_AUTH_URL,
  GOOGLE_TOKEN_URL,
} from "../platform/backup-destinations.js";
import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import * as activity from "../platform/activity.js";
import { captureBlueprint, applyBlueprint } from "./blueprint.js";
import { BackupTooLargeError } from "./backup-limits.js";
import { DamagedBackupError } from "./backup-entry-bytes.js";
import { BackupIndexError, validateBackupIndex, parseBackupZip, type DataIndexFile, type DataIndexTable, type ParsedBackup } from "./backup-archive.js";
import { pickWorkspaceSettings, WORKSPACE_SETTING_COLUMNS, WORKSPACE_SETTINGS } from "./backup-workspace-settings.js";
import { readServerDump } from "../platform/server-dump.js";
import { isLate } from "../platform/backup-schedule.js";
import { backupBudget, BackupBusyError, BACKUP_BUSY_RETRY_SEC } from "./backup-heavy-slot.js";
import { capturePlatformRows, platformIdMap, restorePlatformRows, restoreBinaryValue, swapIds } from "../platform/backup-platform-rows.js";
import { prepareFileDetails, restoreFileDetails } from "./backup-file-details.js";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { finishConsent, startConsent } from "../platform/consent-binding.js";

// Tables the generic dump/restore must never touch:
//  - `migrations`  — the tenant migration runner's bookkeeping; the fresh
//                    target already has the correct rows.
//  - `core_files_files` — handled specially (files.write owns the row + re-derives
//                    variants on restore).
/** core-files owns its rows through files.write on restore (it re-mints the id
 *  and re-derives image variants), so the table is collected as BLOBS rather
 *  than dumped as data.
 *
 *  The name is the module's real one. It read "core_files" until 2026-08-29,
 *  which is not a table that has ever existed - core-files prefixes with
 *  `core_files_`, so its files table is `core_files_files`. Nothing failed
 *  loudly: hasFiles was simply always false, so every backup ever taken carried
 *  zero uploaded files, and the real table fell through to the generic dump and
 *  was restored as plain rows pointing at blobs that were never in the archive.
 *  A restore looked complete and came back with every photo broken. */
const FILES_TABLE = "core_files_files";
const EXCLUDED_TABLES = new Set(["migrations", FILES_TABLE]);

const UNREADABLE_BACKUP_MESSAGE =
  "This backup file could not be read. Choose the original .zip file or download a complete copy, then try again. Nothing was restored.";
const DAMAGED_BACKUP_MESSAGE =
  "This backup file is damaged: some of it changed or went missing after it was made. Download a complete copy or choose another backup, then try again. Nothing was restored.";

/** Why an archive could not be read, to the person who chose it. */
function refuseArchive(res: Response, err: unknown): void {
  if (err instanceof BackupTooLargeError) {
    res.status(413).json({ error: { code: err.code, message: err.message } });
    return;
  }
  res.status(400).json({ error: { code: "bad_archive", message: err instanceof BackupIndexError ? err.message : err instanceof DamagedBackupError ? DAMAGED_BACKUP_MESSAGE : UNREADABLE_BACKUP_MESSAGE } });
}

const upload = uploadMiddleware({ maxBytes: UPLOAD_CEILING_BYTES, noun: "backup" });

interface CoreFilesRow {
  id: string;
  filename: string | null;
  mime_type: string | null;
  /** A deleted file is not carried: a restore writes every file it carries
   *  back as live, so carrying one would bring back what a person deleted. */
  deleted_at: Date | null;
  folder_id: string | null;
  owner_user_id: string | null;
  created_at: Date;
  metadata: Record<string, unknown> | null;
}
interface BackupTenantDB {
  core_files_files: CoreFilesRow;
}


/** The workspace's own settings, for the manifest (see backup-workspace-settings.ts). */
async function workspaceSettingsOf(orgId: string): Promise<Record<string, unknown>> {
  const row = await meta
    .selectFrom("orgs")
    .select(WORKSPACE_SETTING_COLUMNS as never)
    .where("id", "=", orgId)
    .executeTakeFirst();
  return pickWorkspaceSettings(row ?? {});
}

/** Put a backup's settings on the workspace being restored into. */
async function applyWorkspaceSettings(orgId: string, raw: unknown): Promise<number> {
  const picked = pickWorkspaceSettings(raw);
  picked.portal_published_fields ??= {};
  const cols = Object.keys(picked);
  if (cols.length === 0) return 0;
  const set: Record<string, unknown> = {};
  for (const c of cols) set[c] = WORKSPACE_SETTINGS[c]!.json && picked[c] !== null ? sql`${JSON.stringify(picked[c])}::jsonb` : picked[c];
  await meta.updateTable("orgs").set(set as never).where("id", "=", orgId).execute();
  return cols.length;
}

/** A one-off SUPERUSER connection to a specific tenant DB. The per-tenant role
 *  (from db_credentials) can't `SET session_replication_role`, so the FK-free
 *  bulk restore runs as the platform superuser instead (same role provisioning
 *  uses). Caller must `end()` it. */
function superuserTenantClient(dbName: string): Client {
  const url = new URL(env.SUPERUSER_DATABASE_URL);
  // This client sits connected to a TENANT database through a long restore,
  // with plenty of await gaps between queries - the exact shape that killed
  // the api from migrate.ts when the backend vanished in a gap.
  return createClient({
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: dbName,
  }, "backup tenant");
}

async function listTenantTables(tdb: Kysely<unknown>): Promise<string[]> {
  const r = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
    order by table_name
  `.execute(tdb);
  return r.rows.map((x) => x.table_name).filter((t) => t !== "migrations" && !isDerivedTable(t));
}

/** A table a trigger keeps from the rows it indexes (a search text): no backup carries it, and a restore
 *  of the rows writes it again. */
export function isDerivedTable(table: string): boolean {
  return table.endsWith("_searchtext");
}

/** A table's rows as JSON lines, read a page at a time through a cursor.
 *  Kept as lines and never joined: one table past V8's longest string (about
 *  512 MB) threw "Invalid string length" and the whole backup failed (#7704). */
export async function tableLines(tdb: Kysely<unknown>, table: string, budget: ReturnType<typeof backupBudget>): Promise<string[]> {
  return tdb.transaction().execute(async (trx) => {
    await sql`declare backup_rows no scroll cursor for select * from ${sql.ref(table)}`.execute(trx);
    const lines: string[] = [];
    for (;;) {
      const page = (await sql<Record<string, unknown>>`fetch 500 from backup_rows`.execute(trx)).rows;
      if (page.length === 0) return lines;
      let bytes = 0;
      for (const r of page) {
        const line = JSON.stringify(captureBackupSecrets(r));
        lines.push(line);
        bytes += line.length;
      }
      await budget.charge(bytes);
    }
  });
}

const JSONL_CHUNK_CHARS = 8 * 1024 * 1024;

/** The lines of one .jsonl entry, handed to the zip in pieces of about 8 MB. */
function jsonlEntry(lines: readonly string[]): Readable {
  return Readable.from(
    (function* () {
      let part: string[] = [];
      let size = 0;
      for (let i = 0; i < lines.length; i++) {
        part.push(i === 0 ? lines[i]! : `\n${lines[i]!}`);
        size += lines[i]!.length;
        if (size >= JSONL_CHUNK_CHARS) {
          yield Buffer.from(part.join(""));
          part = [];
          size = 0;
        }
      }
      if (part.length) yield Buffer.from(part.join(""));
    })(),
  );
}

export const backupRouter = Router({ mergeParams: true });

// ── Build the backup zip (reused by GET /export AND the destinations cron) ──
/** Snapshot a workspace into a backup zip buffer: manifest.json (the blueprint
 *  + data_index) + data/<table>.jsonl (every row) + files/<id> (original bytes).
 *  Buffered in memory, so a large one takes the box's one slot for large
 *  backups (backup-heavy-slot.ts): `whenBusy` says whether it then waits its
 *  turn (a background build) or refuses (a person's download). */
/** A file the workspace lists but the file store has no bytes for. */
export interface MissingFile {
  file_id: string;
  name: string;
}
export interface BuiltBackup {
  buffer: Buffer;
  filename: string;
  /** Files left out because the store said they are not there (not because a
   *  read failed: that fails the backup). A backup with any is incomplete. */
  missing: MissingFile[];
}

export function buildBackupZip(...args: Parameters<typeof buildZip>): ReturnType<typeof buildZip> {
  // A backup with a record missing is not a backup, whoever asked for it.
  return asWorkspaceItself(() => buildZip(...args));
}

/** The whole workspace leaves in one file, so only someone who may open every
 *  record in it may take one. */
async function mayTakeEverything(req: Request, res: Response): Promise<boolean> {
  if ((await hiddenFromThisRequest(req.tenant!.org.id)).size === 0) return true;
  res.status(403).json({ error: { code: "restricted_records", message: "This workspace holds records you cannot open, and a backup carries every record. Ask the workspace's owner to do this." } });
  return false;
}

async function buildZip(
  orgId: string,
  slug: string,
  opts: {
    /** A sandbox's examples, left out unless the person asked to keep them:
     *  the records the log names as made before the hand-over, and every row
     *  made at or before `stockUntil`. See leaveOut. */
    omit?: ReadonlySet<string>;
    stockUntil?: Date;
    /** What the person made, from the log: what makes a later row theirs. */
    madeBy?: ReadonlySet<string>;
    whenBusy?: "refuse" | "wait";
  } = {},
): Promise<BuiltBackup> {
  const budget = backupBudget(orgId, opts.whenBusy ?? "wait");
  try {
    return await buildWithin(orgId, slug, opts, budget);
  } finally {
    budget.release();
  }
}

async function buildWithin(
  orgId: string,
  slug: string,
  opts: { omit?: ReadonlySet<string>; stockUntil?: Date; madeBy?: ReadonlySet<string> },
  budget: ReturnType<typeof backupBudget>,
): Promise<BuiltBackup> {
  const blueprint = await captureBlueprint(orgId);
  const tdb = (await getTenantDb(orgId)) as unknown as Kysely<BackupTenantDB>;
  const allTables = await listTenantTables(tdb as unknown as Kysely<unknown>);
  const hasFiles = allTables.includes(FILES_TABLE);
  const tables = allTables.filter((t) => t !== FILES_TABLE);

  const dataFiles: Array<{ file: string; lines: string[]; index: DataIndexTable & { row_count: number } }> = [];
  for (const table of tables) {
    const lines = await tableLines(tdb as unknown as Kysely<unknown>, table, budget);
    if (bankSecretsTable(table)) {
      for (let i = 0; i < lines.length; i++) lines[i] = JSON.stringify(await captureBankSecrets(orgId, table, JSON.parse(lines[i]!)));
    }
    dataFiles.push({
      file: `data/${table}.jsonl`,
      lines,
      index: { table, file: `data/${table}.jsonl`, row_count: lines.length },
    });
  }

  let fileRows = hasFiles
    ? await (tdb as Kysely<BackupTenantDB>).selectFrom(FILES_TABLE).select(["id", "filename", "mime_type", "folder_id", "owner_user_id", "created_at", "metadata"]).where("deleted_at", "is", null).execute()
    : [];
  if (opts.omit?.size || opts.stockUntil) {
    const leftOut = leaveOut(dataFiles, opts);
    fileRows = fileRows.filter((f) => !leftOut.has(f.id));
  }
  const fileBlobs: Array<{ name: string; bytes: Buffer; index: DataIndexFile }> = [];
  const missing: MissingFile[] = [];
  for (const f of fileRows) {
    // null is "there is no such file"; an unreadable one throws and fails the
    // whole backup (storage.getBytes), naming the file in the error below.
    const got = await platform().files.read(orgId, f.id, "original").catch((e: unknown) => {
      throw new Error(`could not read file ${f.id} (${f.filename ?? "unnamed"}): ${(e as Error).message}`);
    });
    if (!got) {
      missing.push({ file_id: f.id, name: f.filename ?? f.id });
      continue;
    }
    await budget.charge(got.bytes.length);
    fileBlobs.push({
      name: `files/${f.id}`,
      bytes: Buffer.from(got.bytes),
      index: {
        file_id: f.id,
        name: got.filename || f.filename || f.id,
        mime: got.mimeType || f.mime_type || "application/octet-stream",
        folder_id: f.folder_id ?? null,
        owner_user_id: f.owner_user_id ?? null,
        created_at: f.created_at ? new Date(f.created_at).toISOString() : null,
        metadata: f.metadata ?? {},
      },
    });
  }

  const platformRows = await capturePlatformRows(orgId);
  const platformFiles = [...platformRows].map(([table, rows]) => ({
    file: `platform/${table}.jsonl`,
    lines: rows.map((r) => JSON.stringify(captureBackupSecrets(r))),
    index: { table, file: `platform/${table}.jsonl`, row_count: rows.length },
  }));
  await budget.charge(platformFiles.reduce((n, p) => n + p.lines.reduce((m, l) => m + l.length, 0), 0));

  // The blueprint's own name says "blueprint" and its description "No data",
  // which a backup carrying every record was calling itself (#4217). A
  // backup says what it is.
  const orgName = (await meta.selectFrom("orgs").select("name").where("id", "=", orgId).executeTakeFirst())?.name ?? slug;
  // UTC-DAY OK: the manifest's capture stamp, not a claim about anybody's calendar.
  const day = new Date().toISOString().slice(0, 10);
  const workspace = await workspaceSettingsOf(orgId);
  const bundleOwners = await meta.selectFrom("bundles").select(["id", "external_id"]).where("org_id", "=", orgId).execute();
  const manifest = {
    ...blueprint,
    workspace,
    name: `${orgName}: backup ${day}`,
    description: `Everything in ${orgName} on ${day}: its setup, every record and every file. Restore it into a workspace to get it all back.`,
    kind: "cobblr.backup" as const,
    data_index: {
      source_org_id: orgId,
      bundles: bundleOwners,
      tables: dataFiles.map((d) => d.index),
      files: fileBlobs.map((b) => b.index),
      platform: platformFiles.map((p) => p.index),
      ...(missing.length ? { missing_files: missing } : {}),
    },
  };

  const archive = new ZipArchive({ zlib: { level: 9 } });
  const chunks: Buffer[] = [];
  archive.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve, reject) => {
    archive.on("end", resolve);
    archive.on("error", reject);
  });
  archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
  for (const d of dataFiles) archive.append(jsonlEntry(d.lines), { name: d.file });
  for (const p of platformFiles) archive.append(jsonlEntry(p.lines), { name: p.file });
  for (const b of fileBlobs) archive.append(b.bytes, { name: b.name });
  await archive.finalize();
  await done;

  // Seconds-granular so two runs in the same minute don't collide on one name
  // (a filesystem would overwrite; Google Drive allows dup names → duplicates).
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
  return { buffer: Buffer.concat(chunks), filename: `backup-${slug}-${stamp}.zip`, missing };
}

// ── Export: download the backup zip ──────────────────────────────────
backupRouter.get("/export", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    if (!(await mayTakeEverything(req, res))) return;
    const { buffer, filename, missing } = await buildBackupZip(req.tenant!.org.id, req.tenant!.org.slug, { whenBusy: "refuse" });
    if (missing.length) res.setHeader("X-Backup-Missing-Files", String(missing.length));
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(buffer);
  } catch (err) {
    if (err instanceof BackupBusyError) {
      res.setHeader("Retry-After", String(BACKUP_BUSY_RETRY_SEC));
      res.status(503).json({ error: { code: err.code, message: err.message } });
      return;
    }
    next(err);
  }
});

// ── Restore ──────────────────────────────────────────────────────────

export interface ColumnInfo {
  /** Every REAL column of the table (from information_schema). A row key that
   *  isn't in here never names a real column, so it must never be spliced into
   *  the INSERT — see safeInsertColumns. */
  all: Set<string>;
  jsonb: Set<string>;
  binary: Set<string>;
  /** GENERATED ALWAYS columns (e.g. tsvector search_blob) — cannot be inserted
   *  into; Postgres recomputes them. We skip them on restore. */
  generated: Set<string>;
}
export async function columnInfo(tdb: Kysely<unknown>, table: string): Promise<ColumnInfo> {
  const r = await sql<{ column_name: string; data_type: string; is_generated: string }>`
    select column_name, data_type, is_generated from information_schema.columns
    where table_schema = 'public' and table_name = ${table}
  `.execute(tdb);
  return {
    all: new Set(r.rows.map((c) => c.column_name)),
    jsonb: new Set(r.rows.filter((c) => c.data_type === "jsonb" || c.data_type === "json").map((c) => c.column_name)),
    binary: new Set(r.rows.filter((c) => c.data_type === "bytea").map((c) => c.column_name)),
    generated: new Set(r.rows.filter((c) => c.is_generated === "ALWAYS").map((c) => c.column_name)),
  };
}

export function restoredViewIds(sources: ReadonlyArray<{ id?: unknown; name?: unknown; entity_kind?: unknown; owner_user_id?: unknown }>, targets: ReadonlyArray<{ id: string; name: string; entity_kind: string; owner_user_id: string | null }>): Map<string, string> {
  const ids = new Map<string, string>();
  for (const source of sources) {
    if (typeof source.id !== "string") continue;
    const target = source.owner_user_id == null ? targets.find((view) => view.owner_user_id === null && view.name === source.name && view.entity_kind === source.entity_kind) : undefined;
    ids.set(source.id, target?.id ?? randomUUID());
  }
  return ids;
}

/** Which of a restored row's keys are safe to splice into the INSERT column list.
 *
 *  Restore reads column names straight from the uploaded backup's JSONL
 *  (`Object.keys(row)`) and splices each one raw as `"${c}"` into an
 *  `INSERT INTO "${t}" (...)` executed on a SUPERUSER connection. A `"` embedded
 *  in a key would break out of the quoted identifier — superuser identifier
 *  injection. So keep only keys that name a REAL, insertable column of the table:
 *  present in `knownCols` (from information_schema) and not GENERATED ALWAYS.
 *  A crafted key (`evil","x") VALUES ...`) is not a real column, so it is dropped
 *  and never reaches SQL. Order is preserved so the INSERT column/param lists
 *  stay aligned. Defense-in-depth on top of node-pg's extended-protocol
 *  single-statement guarantee — never a substitute for it. */
export function safeInsertColumns(
  rowKeys: string[],
  knownCols: Set<string>,
  generatedCols: Set<string>,
): string[] {
  return rowKeys.filter((c) => knownCols.has(c) && !generatedCols.has(c));
}

/** Every restored table emptied and filled with the backup's rows, columns as they were dumped, then its counters
 *  moved past them. Tested over every tenant migration with a row in every table. Returns how many rows went in. */
export async function loadRestoredRows(
  client: Pick<Client, "query">,
  restorable: string[],
  tables: ReadonlyMap<string, Record<string, unknown>[]>,
  tableMeta: ReadonlyMap<string, ColumnInfo>,
  asHere: (raw: Record<string, unknown>, table: string) => Record<string, unknown>,
  refused: Array<{ table: string; count: number; why: string }> = [],
): Promise<number> {
  let restored = 0;
  for (const t of restorable) await client.query(`DELETE FROM "${t}"`);
  for (const t of restorable) {
    const rows = tables.get(t) ?? [];
    const info = tableMeta.get(t) ?? { all: new Set<string>(), jsonb: new Set<string>(), binary: new Set<string>(), generated: new Set<string>() };
    for (const raw of rows) {
      const row = asHere(raw, t);
      // Only real, insertable columns reach the INSERT: drop any key that
      // isn't a known column (superuser identifier-injection guard) and skip
      // GENERATED columns (Postgres recomputes them). See safeInsertColumns.
      const cols = safeInsertColumns(Object.keys(row), info.all, info.generated);
      if (cols.length === 0) {
        const entry = refused.find((item) => item.table === t);
        if (entry) entry.count++;
        else refused.push({ table: t, count: 1, why: "the target has no writable columns for this row" });
        continue;
      }
      // MONEY-OK: SQL placeholders ($1, $2), not money.
      const placeholders = cols.map((c, i) => (info.jsonb.has(c) ? `$${i + 1}::jsonb` : `$${i + 1}`));
      const params = cols.map((c) => {
        const v = row[c];
        if (v === null || v === undefined) return null;
        if (info.binary.has(c)) return restoreBinaryValue(v);
        return info.jsonb.has(c) ? JSON.stringify(v) : v;
      });
      const colList = cols.map((c) => `"${c}"`).join(", ");
      await client.query(`INSERT INTO "${t}" (${colList}) OVERRIDING SYSTEM VALUE VALUES (${placeholders.join(", ")})`, params);
      restored++;
    }
  }
  await advanceRestoredSequences(client, restorable);
  return restored;
}

/** Put a parsed backup into a workspace: its blueprint, then every file,
 *  row and shared row, in one transaction. The caller has already asked for
 *  consent (the workspace is empty, or the person said replace). One door for
 *  every way a backup arrives: an upload, a link from another box. */
export class RestoreAlreadyRunning extends Error {
  readonly code = "restore_running";
  constructor() {
    super("A restore is already running in this workspace. Wait for it to finish, then look at what it brought back.");
  }
}

/** One restore at a time in a workspace, across every api process: a double
 *  press replaced the same rows twice at once and answered a duplicate key. */
export async function restoreBackupInto(orgId: string, sess: Parameters<typeof applyBlueprint>[1], parsed: ParsedBackup) {
  const held = await tryHoldExclusive(`backup-restore:${orgId}`);
  if (!held) throw new RestoreAlreadyRunning();
  try {
    const restored = await asWorkspaceItself(() => restoreWhileHolding(orgId, sess, parsed));
    return restored;
  } finally {
    await held.release();
  }
}

async function restoreWhileHolding(
  orgId: string,
  sess: Parameters<typeof applyBlueprint>[1],
  parsed: ParsedBackup,
) {
  validateBackupIndex(parsed);
  const { manifest, tables, platform: sharedRows, files } = parsed;
  const preparedFiles = prepareFileDetails(parsed);
  const tdb = (await getTenantDb(orgId)) as unknown as Kysely<unknown>;
  // Where the pictures now live: a path names its workspace (file-paths.ts).
  const slug = (await meta.selectFrom("orgs").select("slug").where("id", "=", orgId).executeTakeFirstOrThrow()).slug;
  // 1. Provision schemas even for modules switched off before backup, then
  //    apply only the enabled module choices from the blueprint.
  const schemaModules = listEntries().filter((entry) => {
    const prefix = entry.manifest.schema?.tablePrefix;
    return prefix && [...tables.keys()].some((table) => table.startsWith(prefix));
  });
  await premigrateModules(orgId, schemaModules.map((entry) => entry.manifest.name));
  const blueprintApplied = await applyBlueprint(orgId, sess, manifest);
  await turnOnRecordAccess(orgId, { lists: true });

  // 2. Now that the schema is complete, figure out which dumped tables we can
  //    load (intersection with the post-apply table set).
  const targetTables = new Set((await listTenantTables(tdb)).filter((t) => !EXCLUDED_TABLES.has(t)));
  const restorable = [...tables.keys()].filter((t) => targetTables.has(t) && !EXCLUDED_TABLES.has(t));
  // Tables the backup holds that this workspace has no home for (their module
  // is off or would not turn on): said in the result, never silently dropped.
  const notRestored = [...tables.entries()]
    .filter(([t]) => !targetTables.has(t) && !EXCLUDED_TABLES.has(t))
    .map(([table, rows]) => ({ table, rows: rows.length }));

  // 3. Restore files → build old→new id map (files.write re-derives image
  //    variants + owns the core_files_files row). File ids in rows are value-swapped.
  const fileMap = new Map<string, string>();
  let filesRestored = 0;
  const filesRefused: string[] = [];
  const fileRowsToRestore: Array<{ id: string; index: DataIndexFile }> = [];
  const indexByOld = new Map(preparedFiles.map((f) => [f.index.file_id, f]));
  let filesWithoutFolder = 0;
  for (const [oldId, bytes] of files) {
    const detail = indexByOld.get(oldId);
    const idx = detail?.index;
    // The archive came from outside, so each file is checked as an upload is.
    // One that is refused is left out by name; it never stops the restore.
    const w = await platform().files.write(orgId, bytes, {
      filename: idx?.name ?? oldId,
      mimeType: idx?.mime ?? "application/octet-stream",
    }).catch((err: unknown) => {
      if (!isPersonalDocumentRefused(err)) throw err;
      filesRefused.push(idx?.name ?? oldId);
      return null;
    });
    if (w?.fileId) {
      fileMap.set(oldId, w.fileId);
      filesRestored++;
      // The row keeps what the bytes do not: its folder, custom fields, owner
      // and upload date. A file already stored with the same bytes keeps its own.
      if (!w.existed && idx) {
        fileRowsToRestore.push({ id: w.fileId, index: idx });
        if (detail?.missingFolder) filesWithoutFolder++;
      }
    }
  }

  // Ids the shared-table rows will take, known before any write so the
  // workspace's own rows can point at them (a person field) in one swap.
  const platformIds = sharedRows ? platformIdMap(sharedRows) : new Map<string, string>();
  const installedBundles = await meta.selectFrom("bundles").select(["id", "external_id"]).where("org_id", "=", orgId).orderBy("installed_at", "asc").execute();
  const bundlesByName = new Map(installedBundles.map((bundle) => [bundle.external_id, bundle.id]));
  const bundleIds = new Map<string, string>();
  for (const source of manifest.data_index?.bundles ?? []) {
    const destination = bundlesByName.get(source.external_id);
    if (destination) bundleIds.set(source.id, destination);
  }
  const idSwap = new Map([...fileMap, ...platformIds, ...bundleIds]);
  const sourceViews = tables.get("core_views_views") ?? manifest.saved_views ?? [];
  const arrivedViews = await sql<{ id: string; name: string; entity_kind: string; owner_user_id: string | null }>`select id, name, entity_kind, owner_user_id from core_views_views`.execute(tdb);
  for (const [oldId, newId] of restoredViewIds(sourceViews, arrivedViews.rows)) idSwap.set(oldId, newId);
  await applyWorkspaceSettings(orgId, swapIds((manifest as { workspace?: unknown }).workspace, idSwap));
  if (manifest.data_index?.source_org_id) idSwap.set(manifest.data_index.source_org_id, orgId);

  // 4. Bulk-load rows in ONE transaction so SET LOCAL session_replication_role
  //    pins to this connection: FK triggers off (ids preserved → references
  //    just work, any order), atomic, and reverts on commit. Requires the
  //    app's DB role to be superuser (it is — see CLAUDE.md DB setup).
  const tableMeta = new Map<string, ColumnInfo>();
  for (const t of restorable) tableMeta.set(t, await columnInfo(tdb, t));

  const memberIds = new Set((await meta.selectFrom("org_memberships").select("user_id").where("org_id", "=", orgId).execute()).map((member) => member.user_id));
  const dbName = (await meta.selectFrom("orgs").select("db_name").where("id", "=", orgId).executeTakeFirstOrThrow()).db_name;
  let rowsRestored = 0;
  const refused: Array<{ table: string; count: number; why: string }> = [];
  if (filesWithoutFolder) refused.push({ table: FILES_TABLE, count: filesWithoutFolder, why: "the file's folder is not in this backup; the file was restored without a folder" });
  const workspace = (manifest as { workspace?: Record<string, unknown> }).workspace;
  if (workspace?.portal_config && !workspace.portal_published_fields) refused.push({ table: "orgs", count: 1, why: "Review guest portal fields before sharing: this older backup has no publication list." });
  const reenter: Array<{ table: string; field: string }> = [];
  const restoredTables = new Map(tables);
  for (const [table, rows] of tables) {
    if (!restorable.includes(table) || !bankSecretsTable(table)) continue;
    const rebound: Record<string, unknown>[] = [];
    for (const row of rows) rebound.push(await restoreBankSecrets(orgId, table, row, reenter));
    restoredTables.set(table, rebound);
  }
  let platformResult: Awaited<ReturnType<typeof restorePlatformRows>> | null = null;
  const client = superuserTenantClient(dbName);
  await client.connect();
  try {
    // session_replication_role=replica turns OFF FK enforcement: ids are
    // preserved so references just work in ANY insert order, and DELETE
    // won't trip "referenced by a FK". Requires superuser — hence this
    // dedicated connection (the per-tenant role can't set it). Atomic.
    await client.query("SET session_replication_role = replica");
    await client.query("BEGIN");
    rowsRestored = await loadRestoredRows(client, restorable, restoredTables, tableMeta, (raw, table) => {
      const unopened: string[] = [];
      const row = rebindBackupSecrets(orgId, repathFiles(swapIds(raw, idSwap), slug, fileMap), unopened) as Record<string, unknown>;
      if (tableMeta.get(table)?.all.has("published_fields") && !row.published_fields) {
        row.published_fields = {};
        refused.push({ table, count: 1, why: "Review published fields before sharing: this older backup has no publication list." });
      }
      for (const field of unopened) reenter.push({ table, field });
      return row;
    }, refused);
    for (const file of fileRowsToRestore) {
      await restoreFileDetails(client, file.id, repathFiles(swapIds(file.index, idSwap), slug, fileMap) as DataIndexFile, memberIds);
    }
    // The shared rows land in their own transaction just before this one commits: if either fails, a
    // workspace keeps the settings and history it had. Nobody reads a row before its audience rules,
    // because none is visible until this commit.
    if (sharedRows) platformResult = await restorePlatformRows(orgId, sharedRows, idSwap);
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    await client.end();
  }

  await forgetHealSettled(orgId);
  await activity.log({ orgId, action: "backup_restored", ref: { module: null, entityType: "backup", entityId: manifest.id } });
  return {
    blueprint: blueprintApplied,
    tables: restorable.length,
    rows: rowsRestored,
    files: filesRestored,
    workspace_rows: platformResult?.rows ?? 0,
    refused: [
      ...refused,
      ...(platformResult?.refused ?? []),
      ...(filesRefused.length ? [{ table: FILES_TABLE, count: filesRefused.length, why: `shared Files does not keep what reads as a personal document (${filesRefused.slice(0, 5).join(", ")}${filesRefused.length > 5 ? ` and ${filesRefused.length - 5} more` : ""})` }] : []),
    ],
    not_restored: notRestored,
    reenter: [...reenter, ...(platformResult?.reenter ?? [])],
  };
}

export async function restoreBackupToNewWorkspace(userId: string, name: string, file: UploadedFile, call: OwnerSettingInput["call"]): Promise<{ slug: string }> {
  return restoreFreshBackup(userId, name, file, {
    parse: parseBackupZip,
    provision: async (_personId, workspaceName) => {
      const got = await call("POST", "/orgs", { name: workspaceName });
      const org = got.body.org as { id?: unknown; slug?: unknown } | undefined;
      if (!got.ok || typeof org?.id !== "string" || typeof org.slug !== "string") throw new Error("The new workspace could not be created. Check your workspace limit and account.");
      return { orgId: org.id, slug: org.slug };
    },
    restore: (orgId, personId, parsed) => restoreBackupInto(orgId, { id: personId, display_name: null, auth_method: "session", api_token_id: null }, parsed),
  });
}

// AI-ACTION: platform:restore-backup-to-new-workspace
// GATE: an assistant only asks; the person runs this with their own sign-in and the existing ownership checks.
// UI-SCREEN: /approvals, SettingStepsAnswer supplies the private archive.
backupRouter.post("/restore-new", requireAuth, withTenant, upload, async (req, res, next) => {
  try {
    if (!(await requireAPerson(req, res))) return;
    if (!requireRole(req, res, "owner")) return;
    const proof = await handoffProofRefusal(req.session!.id, { signedInAt: currentActor()?.signedInAt ?? null, password: typeof req.body?.current_password === "string" ? req.body.current_password : null }, new Date());
    if (proof) return void res.status(403).json({ error: proof });
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const file = uploadedFile(req);
    if (!name || name.length > 120 || !file) return void res.status(400).json({ error: { code: "invalid_body", message: "Choose a backup file and a name for the new workspace." } });
    res.status(201).json(await restoreBackupToNewWorkspace(req.session!.id, name, file, ownSettingsApi(req)));
  } catch (err) { next(err); }
});

backupRouter.post("/restore", requireAuth, withTenant, upload, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    if (!(await mayTakeEverything(req, res))) return;
    const orgId = req.tenant!.org.id;
    const file = uploadedFile(req);
    if (!file) {
      res.status(400).json({ error: { code: "missing_file", message: "Multipart field 'file' (the backup .zip) is required." } });
      return;
    }
    const confirm = (req.body as { confirm?: unknown }).confirm;

    let parsed: ParsedBackup;
    try {
      parsed = await parseBackupZip(file.path);
    } catch (err) {
      return refuseArchive(res, err);
    }
    const { manifest, tables, platform: sharedRows, files } = parsed;
    const platformRowCount = sharedRows ? [...sharedRows.values()].reduce((n, rows) => n + rows.length, 0) : 0;

    const tdb = (await getTenantDb(orgId)) as unknown as Kysely<unknown>;

    // Guard: refuse to clobber a populated workspace unless explicitly told to.
    // Checked against the tables that exist NOW (the module tables don't exist
    // until the blueprint apply below — but if the user already has data, the
    // foundational/enabled tables that overlap the dump will show it).
    const existingNow = new Set((await listTenantTables(tdb)).filter((t) => !EXCLUDED_TABLES.has(t)));
    let targetHasData = false;
    for (const t of [...tables.keys()].filter((t) => existingNow.has(t))) {
      const c = await sql<{ n: number }>`select count(*)::int as n from ${sql.ref(t)}`.execute(tdb);
      if ((c.rows[0]?.n ?? 0) > 0) {
        targetHasData = true;
        break;
      }
    }

    // Total rows we'll restore = every dumped row (the blueprint apply creates
    // the module tables to receive them).
    const totalRows = [...tables.values()].reduce((n, rows) => n + rows.length, 0);

    // Dry-run (audit F8): validate the archive + report exactly what a real
    // restore WOULD do — parse, manifest check, row/file/table/bundle counts,
    // whether the target has data — as a 200, never mutating anything. Turns
    // "you discover schema mismatches at commit time" into a preflight.
    if (String((req.body as { dry_run?: unknown }).dry_run ?? "") === "true") {
      res.json({
        ok: true,
        dry_run: true,
        would: {
          restore_rows: totalRows,
          restore_files: files.size,
          restore_tables: tables.size,
          restore_workspace_rows: platformRowCount,
          install_bundles: (manifest.bundles ?? []).length,
          replace_existing_data: targetHasData,
        },
        tables: [...tables.entries()].map(([name, rows]) => ({ name, rows: rows.length })),
        workspace_rows: sharedRows ? [...sharedRows.entries()].map(([name, rows]) => ({ name, rows: rows.length })) : [],
      });
      return;
    }

    if (confirm !== "replace") {
      res.status(409).json({
        error: {
          code: "needs_consent",
          message: targetHasData
            ? "This workspace already has data. Restoring REPLACES it. Re-POST with confirm=replace to proceed."
            : "Restore will recreate this workspace from the backup. Re-POST with confirm=replace to proceed.",
          details: {
            restore_rows: totalRows,
            restore_files: files.size,
            restore_tables: tables.size,
            restore_workspace_rows: platformRowCount,
            install_bundles: (manifest.bundles ?? []).length,
            target_not_empty: targetHasData,
          },
        },
      });
      return;
    }

    const sess = {
      id: req.session!.id,
      display_name: req.session!.display_name ?? null,
      auth_method: req.session!.auth_method,
      api_token_id: req.session!.api_token_id ?? null,
    };
    res.status(201).json({ restored: await restoreBackupInto(orgId, sess, parsed) });
  } catch (err) {
    if (err instanceof RestoreAlreadyRunning) return void res.status(409).json({ error: { code: err.code, message: err.message } });
    next(err);
  }
});

// POST /restore-from-link { url, confirm? } — a backup another Cobblr made
// for this person, fetched by address: the "Continue on Cobblr" button in a
// sandbox's email, or a link pasted on a blank workspace's first screen.
// Only a take link (/api/v1/try/take/<token>) on a source this deployment
// lists (COBBLR_CARRY_SOURCES, the same list the carry reads from), so the
// address can never make this server fetch anything else. Plain fetch: the
// source is operator-configured, not the person's.
// AI-REACH: exempt (a person bringing their own file in, from a link in their inbox)
backupRouter.post("/restore-from-link", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    if (!(await mayTakeEverything(req, res))) return;
    const orgId = req.tenant!.org.id;
    const url = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    const confirm: unknown = req.body?.confirm;
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(url);
    } catch {
      parsedUrl = null;
    }
    const source = parsedUrl ? acceptedSource(parsedUrl.origin) : null;
    if (!parsedUrl || !source || !/^\/api\/v1\/try\/take\/[A-Za-z0-9_-]{16,200}$/.test(parsedUrl.pathname)) {
      res.status(400).json({ error: { code: "not_a_backup_link", message: `That is not a link to ${withArticle(productName())} sandbox's file. Paste the link from the email, or upload the file instead.` } });
      return;
    }
    const got = await connectedServiceFetch(`${source}${parsedUrl.pathname}`, { redirect: "error" }).catch(() => null);
    if (!got || !got.ok) {
      const gone = got?.status === 410;
      res.status(gone ? 410 : 502).json({
        error: {
          code: gone ? "link_expired" : "source_unreachable",
          message: gone ? "That file's link has run out. Ask for your work again from the sandbox, if it is still there." : "We could not reach the place that file lives. Try again in a minute.",
        },
      });
      return;
    }
    let parsed: ParsedBackup;
    try {
      parsed = await parseBackupZip(Buffer.from(await got.arrayBuffer()));
    } catch (err) {
      return refuseArchive(res, err);
    }
    if (confirm !== "replace") {
      res.status(409).json({
        error: { code: "needs_consent", message: "Restore will recreate this workspace from the backup. Send confirm=replace to proceed." },
      });
      return;
    }
    const sess = {
      id: req.session!.id,
      display_name: req.session!.display_name ?? null,
      auth_method: req.session!.auth_method,
      api_token_id: req.session!.api_token_id ?? null,
    };
    res.status(201).json({ restored: await restoreBackupInto(orgId, sess, parsed), name: parsed.manifest.name ?? null });
  } catch (err) {
    if (err instanceof RestoreAlreadyRunning) return void res.status(409).json({ error: { code: err.code, message: err.message } });
    next(err);
  }
});

// ── Destinations (Phase C) — where automatic backups go ──────────────
// A destination = driver + config + (encrypted) credentials + schedule. The
// cron pushes a backup on schedule; "Back up now" runs one immediately. Owner/
// admin only. Credentials are never returned.

function publicDest(d: {
  id: string;
  driver: string;
  label: string;
  config: Record<string, unknown>;
  credentials_enc: string;
  schedule: string;
  retention: number;
  enabled: boolean;
  last_run_at: Date | null;
  last_status: string | null;
  next_run_at: Date | null;
  last_success_at: Date | null;
  consecutive_failures: number;
  created_at: Date;
}) {
  return {
    id: d.id,
    driver: d.driver,
    label: d.label,
    config: d.config,
    connected: !!d.credentials_enc,
    schedule: d.schedule,
    retention: d.retention,
    enabled: d.enabled,
    last_run_at: d.last_run_at,
    last_status: d.last_status,
    next_run_at: d.next_run_at,
    last_success_at: d.last_success_at,
    consecutive_failures: d.consecutive_failures,
    late: isLate(d, new Date()),
  };
}

// List destinations + the available drivers (so the UI can offer a create form).
backupRouter.get("/destinations", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    const rows = await meta
      .selectFrom("backup_destinations")
      .selectAll()
      .where("org_id", "=", req.tenant!.org.id)
      .orderBy("created_at", "asc")
      .execute();
    res.json({ destinations: rows.map(publicDest), drivers: listBackupDrivers(), server_dump: await readServerDump() });
  } catch (err) {
    next(err);
  }
});

/** Move a driver's `secret`-flagged config fields out of (plaintext) config into
 *  a secrets object that gets encrypted. Empty values are dropped (so editing a
 *  non-secret field with the secret left blank preserves the stored secret). */
function splitSecrets(driverId: string, config: Record<string, unknown>): { publicConfig: Record<string, unknown>; secrets: Record<string, unknown> } {
  const secretKeys = new Set((getBackupDriver(driverId)?.configFields() ?? []).filter((f) => f.secret).map((f) => f.key));
  const publicConfig: Record<string, unknown> = {};
  const secrets: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (secretKeys.has(k)) {
      if (v !== "" && v != null) secrets[k] = v;
    } else {
      publicConfig[k] = v;
    }
  }
  return { publicConfig, secrets };
}

const DestCreate = z.object({
  driver: z.string().min(1),
  label: z.string().min(1).max(120),
  config: z.record(z.unknown()).optional(),
  credentials: z.record(z.unknown()).optional(),
  schedule: z.enum(["off", "daily", "weekly"]).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  retention: z.number().int().min(1).max(365).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
});
// AI-ACTION: platform:set-up-backup
// GATE: an assistant only asks; the person runs this with their own sign-in and the existing ownership checks.
backupRouter.post("/destinations", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireAPerson(req, res))) return;
    if (!requireRole(req, res, "owner", "admin")) return;
    if (!(await mayTakeEverything(req, res))) return;
    const body = DestCreate.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(body.error.issues), details: body.error.issues } });
      return;
    }
    const driver = getBackupDriver(body.data.driver);
    if (!driver || !driver.available()) {
      res.status(400).json({ error: { code: "driver_unavailable", message: driver?.unavailableReason?.() ?? `Driver '${body.data.driver}' is not available.` } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const schedule = body.data.schedule ?? "off";
    const { publicConfig, secrets } = splitSecrets(body.data.driver, body.data.config ?? {});
    const allCreds = { ...secrets, ...(body.data.credentials ?? {}) };
    const credEnc = Object.keys(allCreds).length > 0 ? await encryptDestCredentials(orgId, allCreds) : "";
    const row = await changeBackupDestination(orgId, () => meta
      .insertInto("backup_destinations")
      .values({
        org_id: orgId,
        driver: body.data.driver,
        label: body.data.label,
        config: sql`${JSON.stringify(publicConfig)}::jsonb`,
        credentials_enc: credEnc,
        schedule,
        retention: body.data.retention ?? 7,
        next_run_at: schedule === "off" ? null : nextRunFrom(schedule, new Date()),
      } as never)
      .returningAll()
      .executeTakeFirstOrThrow());
    res.status(201).json({ destination: publicDest(row) });
  } catch (err) {
    next(err);
  }
});

const DestPatch = z.object({
  label: z.string().min(1).max(120).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  config: z.record(z.unknown()).optional(),
  credentials: z.record(z.unknown()).optional(),
  schedule: z.enum(["off", "daily", "weekly"]).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  retention: z.number().int().min(1).max(365).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  enabled: z.boolean().optional(),
});
backupRouter.patch("/destinations/:id", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireAPerson(req, res))) return;
    if (!requireRole(req, res, "owner", "admin")) return;
    const body = DestPatch.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: { code: "invalid_body", message: invalidBodyMessage(body.error.issues), details: body.error.issues } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const existing = await meta
      .selectFrom("backup_destinations")
      .selectAll()
      .where("id", "=", req.params.id!)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!existing) {
      res.status(404).json({ error: { code: "not_found", message: "destination not found" } });
      return;
    }
    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (body.data.label !== undefined) patch.label = body.data.label;
    if (body.data.retention !== undefined) patch.retention = body.data.retention;
    if (body.data.enabled !== undefined) patch.enabled = body.data.enabled;
    // Config may carry secret fields — split them out into encrypted creds, and
    // only touch credentials_enc when new secrets / creds are actually supplied
    // (so a plain field edit with the secret left blank preserves it).
    if (body.data.config !== undefined) {
      const { publicConfig, secrets } = splitSecrets(existing.driver, body.data.config);
      const allCreds = { ...secrets, ...(body.data.credentials ?? {}) };
      // The saved keys go to whatever address is saved: a new address needs the
      // keys typed again, so an edit can never aim the stored ones elsewhere.
      const endpointOf = (c: unknown): string => {
        const e = (c as { endpoint?: unknown } | null)?.endpoint;
        return typeof e === "string" ? e.trim().replace(/\/+$/, "").toLowerCase() : "";
      };
      if (endpointOf(publicConfig) !== endpointOf(existing.config) && !Object.keys(allCreds).length) {
        res.status(400).json({ error: { code: "keys_needed", message: "Changing the endpoint needs the access keys entered again." } });
        return;
      }
      patch.config = sql`${JSON.stringify(publicConfig)}::jsonb`;
      if (Object.keys(allCreds).length) patch.credentials_enc = await encryptDestCredentials(orgId, allCreds);
    } else if (body.data.credentials !== undefined) {
      patch.credentials_enc = Object.keys(body.data.credentials).length ? await encryptDestCredentials(orgId, body.data.credentials) : "";
    }
    const schedule = body.data.schedule ?? existing.schedule;
    if (body.data.schedule !== undefined) {
      patch.schedule = schedule;
      patch.next_run_at = schedule === "off" ? null : nextRunFrom(schedule, new Date());
    }
    const row = await changeBackupDestination(orgId, () => meta
      .updateTable("backup_destinations")
      .set(patch as never)
      .where("id", "=", req.params.id!)
      .where("org_id", "=", orgId)
      .returningAll()
      .executeTakeFirstOrThrow());
    res.json({ destination: publicDest(row) });
  } catch (err) {
    next(err);
  }
});

backupRouter.delete("/destinations/:id", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireAPerson(req, res))) return;
    if (!requireRole(req, res, "owner", "admin")) return;
    await changeBackupDestination(req.tenant!.org.id, () => meta
      .deleteFrom("backup_destinations")
      .where("id", "=", req.params.id!)
      .where("org_id", "=", req.tenant!.org.id)
      .execute());
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Run a destination now (inline — build + push + record).
// AI-ACTION: platform:run-backup
// GATE: an assistant only asks; the person runs this with their own sign-in and the existing ownership checks.
backupRouter.post("/destinations/:id/run", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!(await requireAPerson(req, res))) return;
    if (!requireRole(req, res, "owner", "admin")) return;
    if (!(await mayTakeEverything(req, res))) return;
    const dest = await meta
      .selectFrom("backup_destinations")
      .select("id")
      .where("id", "=", req.params.id!)
      .where("org_id", "=", req.tenant!.org.id)
      .executeTakeFirst();
    if (!dest) {
      res.status(404).json({ error: { code: "not_found", message: "destination not found" } });
      return;
    }
    const result = await runDestination(req.params.id!, new Date());
    res.status(result.ok ? 200 : 502).json(result);
  } catch (err) {
    next(err);
  }
});

// The backups that actually exist in the destination right now — a live listing
// (Drive files.list / NAS readdir / S3 list), so a user can SEE their backups
// with real timestamps + sizes instead of just "last: ok".
backupRouter.get("/destinations/:id/backups", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    const dest = await meta
      .selectFrom("backup_destinations")
      .select("id")
      .where("id", "=", req.params.id!)
      .where("org_id", "=", req.tenant!.org.id)
      .executeTakeFirst();
    if (!dest) {
      res.status(404).json({ error: { code: "not_found", message: "destination not found" } });
      return;
    }
    try {
      const backups = await listDestinationBackups(req.params.id!, req.tenant!.org.id);
      res.json({ backups });
    } catch (err) {
      // A live-list failure (expired Drive token, unreachable NAS) is not a 500 —
      // surface it so the UI can say "couldn't list" instead of blanking the page.
      res.status(502).json({ error: { code: "list_failed", message: (err as Error).message.slice(0, 200) } });
    }
  } catch (err) {
    next(err);
  }
});

// AI-REACH: exempt - deleting a stored copy by hand is a destructive choice an owner makes on the Backup screen, listing each file first.
backupRouter.delete("/destinations/:id/backups", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    const ref = typeof req.query.ref === "string" ? req.query.ref : "";
    if (!ref) {
      res.status(400).json({ error: { code: "invalid_body", message: "Say which backup to delete (ref)." } });
      return;
    }
    try {
      await deleteOlderBackup(req.params.id!, req.tenant!.org.id, ref);
      res.json({ ok: true });
    } catch (err) {
      res.status(409).json({ error: { code: "not_deletable", message: (err as Error).message.slice(0, 200) } });
    }
  } catch (err) {
    next(err);
  }
});

// ── Google Drive connect (OAuth) — direct + broker ───────────────────
// Two ways to connect (see docs/operations/google-drive-backup-setup.md):
//  • DIRECT — this instance has its own Google app (GOOGLE_OAUTH_*); it runs
//    the whole OAuth itself.
//  • BROKER — this instance has BACKUP_OAUTH_BROKER_URL + SHARED_SECRET and no
//    Google app; it borrows a broker (an instance that HAS a Google app, e.g.
//    the hosted service). The refresh token comes back server-to-server (one-time
//    link code), never through a browser URL. This instance can ALSO be a
//    broker for others when brokerServerEnabled().
//
// Drive itself is NOT live-verified in CI (no real Google app); the broker
// dance IS verified end-to-end against a stub Google + this instance acting
// as both client and broker.
const googleSecret = () => new TextEncoder().encode(env.JWT_SECRET);
const SCOPE = "https://www.googleapis.com/auth/drive.file";

// Broker-side, in-memory link store: link_code → refresh_token, single-use +
// short TTL. The api is single-process per instance; a restart just makes the
// user retry. The token only ever travels server-to-server (start/redeem).
const brokerLinks = new Map<string, { refresh: string; exp: number }>();
function putBrokerLink(refresh: string): string {
  const code = randomBytes(24).toString("base64url");
  brokerLinks.set(code, { refresh, exp: Date.now() + 5 * 60 * 1000 });
  return code;
}
function takeBrokerLink(code: string): string | null {
  const e = brokerLinks.get(code);
  if (!e) return null;
  brokerLinks.delete(code); // single use
  if (e.exp < Date.now()) return null;
  return e.refresh;
}

function googleConsentUrl(state: string, redirectUri: string): string {
  const url = new URL(GOOGLE_AUTH_URL());
  url.searchParams.set("client_id", env.GOOGLE_OAUTH_CLIENT_ID!);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  return url.toString();
}
async function exchangeCode(code: string, redirectUri: string): Promise<string | null> {
  const r = await connectedServiceFetch(GOOGLE_TOKEN_URL(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_OAUTH_CLIENT_ID!,
      client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET!,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });
  const j = (await r.json()) as { refresh_token?: string };
  return r.ok ? j.refresh_token ?? null : null;
}
async function storeGoogleDest(orgId: string, label: string, refresh: string): Promise<void> {
  const credEnc = await encryptDestCredentials(orgId, { refresh_token: refresh });
  await changeBackupDestination(orgId, async () => {
    const existing = await meta.selectFrom("backup_destinations").select("id").where("org_id", "=", orgId).where("driver", "=", "google_drive").executeTakeFirst();
    if (existing) {
      await meta.updateTable("backup_destinations").set({ credentials_enc: credEnc, updated_at: new Date() }).where("id", "=", existing.id).execute();
    } else {
      await meta
        .insertInto("backup_destinations")
        .values({ org_id: orgId, driver: "google_drive", label, config: sql`'{}'::jsonb`, credentials_enc: credEnc, schedule: "off", retention: 7 } as never)
        .execute();
    }
  });
}

// CLIENT: start the connect (direct OR via broker). Returns the URL to send the
// user's browser to.
backupRouter.post("/destinations/google/connect", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    if (!googleDriveUsable()) {
      res.status(400).json({ error: { code: "google_not_configured", message: "Google Drive isn't set up on this server (a Google app or a broker)." } });
      return;
    }
    const orgId = req.tenant!.org.id;
    const label = typeof req.body?.label === "string" ? req.body.label : "Google Drive";

    if (googleDriveConfigured() && env.GOOGLE_OAUTH_REDIRECT_URL) {
      // DIRECT
      const state = await new SignJWT({ org: orgId, label, cb: startConsent(req, res, "drive") })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer("cobblr")
        .setAudience("backup-google")
        .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
        .sign(googleSecret());
      res.json({ url: googleConsentUrl(state, env.GOOGLE_OAUTH_REDIRECT_URL) });
      return;
    }

    // BROKER CLIENT — ask the broker for a consent URL. Our org rides in a
    // client_state WE sign (the broker echoes it back opaquely; our /return
    // verifies it).
    const clientState = await new SignJWT({ org: orgId, label, cb: startConsent(req, res, "drive") })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("cobblr")
      .setAudience("backup-google-client")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
      .sign(googleSecret());
    // HOST-OK: the broker returns this caller's own browser here, to the address it came from.
    const base = (req.protocol + "://" + req.get("host")) as string;
    const returnUrl = `${base}/api/v1/backup/google/broker/return`;
    const br = await connectedServiceFetch(`${env.BACKUP_OAUTH_BROKER_URL}/api/v1/backup/google/broker/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-broker-secret": env.BACKUP_BROKER_SHARED_SECRET! },
      body: JSON.stringify({ return_url: returnUrl, client_state: clientState }),
      signal: AbortSignal.timeout(15000),
    });
    const bj = (await br.json()) as { url?: string; error?: { message?: string } };
    if (!br.ok || !bj.url) {
      res.status(502).json({ error: { code: "broker_error", message: bj.error?.message ?? `Broker rejected the request (${br.status})` } });
      return;
    }
    res.json({ url: bj.url });
  } catch (err) {
    next(err);
  }
});

// Top-level routes (browser redirects + server-to-server; not org-scoped).
export const backupGoogleCallbackRouter = Router();

// BROKER SERVER: a client asks us to broker a consent. We must have a Google app
// + a shared secret. We wrap the client's opaque state in OUR broker-signed
// state and hand back a consent URL pointing at OUR callback.
// UI-REACH: the backup broker, called by another instance with the shared secret
// REPLAY: another instance's call on a shared secret; it hands back a consent URL and keeps nothing
backupGoogleCallbackRouter.post("/backup/google/broker/start", async (req, res, next) => {
  try {
    if (!brokerServerEnabled() || !env.GOOGLE_OAUTH_REDIRECT_URL) {
      res.status(400).json({ error: { code: "not_a_broker", message: "This instance isn't a backup broker." } });
      return;
    }
    if (req.get("x-broker-secret") !== env.BACKUP_BROKER_SHARED_SECRET) {
      res.status(401).json({ error: { code: "bad_secret", message: "Bad broker secret." } });
      return;
    }
    const returnUrl = typeof req.body?.return_url === "string" ? req.body.return_url : "";
    const clientState = typeof req.body?.client_state === "string" ? req.body.client_state : "";
    if (!returnUrl || !clientState) {
      res.status(400).json({ error: { code: "bad_request", message: "return_url + client_state required" } });
      return;
    }
    const brokerState = await new SignJWT({ return_url: returnUrl, client_state: clientState })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("cobblr")
      .setAudience("backup-google-broker")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
      .sign(googleSecret());
    res.json({ url: googleConsentUrl(brokerState, env.GOOGLE_OAUTH_REDIRECT_URL) });
  } catch (err) {
    next(err);
  }
});

// Google's redirect URI — handles BOTH a direct connect (state.aud=backup-google,
// store on our own org) and a broker relay (state.aud=backup-google-broker,
// mint a link code + bounce back to the client's return_url).
backupGoogleCallbackRouter.get("/backup/google/callback", async (req, res, next) => {
  try {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const stateTok = typeof req.query.state === "string" ? req.query.state : "";
    if (!code || !stateTok || !googleDriveConfigured() || !env.GOOGLE_OAUTH_REDIRECT_URL) {
      res.status(400).send("Missing code/state or Google not configured.");
      return;
    }
    // Broker relay?
    try {
      const { payload } = await jwtVerify(stateTok, googleSecret(), { issuer: "cobblr", audience: "backup-google-broker" });
      const refresh = await exchangeCode(code, env.GOOGLE_OAUTH_REDIRECT_URL);
      if (!refresh) {
        res.status(502).send("Google did not return a refresh token. Revoke prior access and retry.");
        return;
      }
      const linkCode = putBrokerLink(refresh);
      const ret = new URL(String(payload.return_url));
      ret.searchParams.set("link_code", linkCode);
      ret.searchParams.set("client_state", String(payload.client_state));
      res.redirect(ret.toString());
      return;
    } catch {
      /* not a broker state — fall through to direct */
    }
    // Direct connect on this instance.
    let orgId: string, label: string;
    try {
      const { payload } = await jwtVerify(stateTok, googleSecret(), { issuer: "cobblr", audience: "backup-google" });
      if (!finishConsent(req, res, "drive", typeof payload.cb === "string" ? payload.cb : null)) {
        res.status(400).send("Invalid state.");
        return;
      }
      orgId = String(payload.org);
      label = typeof payload.label === "string" ? payload.label : "Google Drive";
    } catch {
      res.status(400).send("Invalid state.");
      return;
    }
    const refresh = await exchangeCode(code, env.GOOGLE_OAUTH_REDIRECT_URL);
    if (!refresh) {
      res.status(502).send("Google did not return a refresh token. Revoke prior access and retry.");
      return;
    }
    await storeGoogleDest(orgId, label, refresh);
    res.redirect("/configuration/backup?google=connected");
  } catch (err) {
    next(err);
  }
});

// BROKER SERVER: the client redeems a link code for the refresh token,
// server-to-server, authenticated by the shared secret. Single-use.
// UI-REACH: the backup broker, called by another instance with the shared secret
// REPLAY: another instance's call; the link code is single-use, so a repeat finds it spent
backupGoogleCallbackRouter.post("/backup/google/broker/redeem", async (req, res, next) => {
  try {
    if (!brokerServerEnabled()) {
      res.status(400).json({ error: { code: "not_a_broker", message: "This instance isn't a backup broker." } });
      return;
    }
    if (req.get("x-broker-secret") !== env.BACKUP_BROKER_SHARED_SECRET) {
      res.status(401).json({ error: { code: "bad_secret", message: "Bad broker secret." } });
      return;
    }
    const code = typeof req.body?.link_code === "string" ? req.body.link_code : "";
    const refresh = code ? takeBrokerLink(code) : null;
    if (!refresh) {
      res.status(410).json({ error: { code: "expired", message: "link code invalid or expired" } });
      return;
    }
    res.json({ refresh_token: refresh });
  } catch (err) {
    next(err);
  }
});

// CLIENT: the broker bounced the browser back here. Verify OUR client_state to
// recover the org, redeem the link code server-to-server at the broker, store.
backupGoogleCallbackRouter.get("/backup/google/broker/return", async (req, res, next) => {
  try {
    if (!brokerClientConfigured()) {
      res.status(400).send("Broker not configured on this instance.");
      return;
    }
    const linkCode = typeof req.query.link_code === "string" ? req.query.link_code : "";
    const clientState = typeof req.query.client_state === "string" ? req.query.client_state : "";
    let orgId: string, label: string;
    try {
      const { payload } = await jwtVerify(clientState, googleSecret(), { issuer: "cobblr", audience: "backup-google-client" });
      if (!finishConsent(req, res, "drive", typeof payload.cb === "string" ? payload.cb : null)) {
        res.status(400).send("Invalid state.");
        return;
      }
      orgId = String(payload.org);
      label = typeof payload.label === "string" ? payload.label : "Google Drive";
    } catch {
      res.status(400).send("Invalid state.");
      return;
    }
    const rr = await connectedServiceFetch(`${env.BACKUP_OAUTH_BROKER_URL}/api/v1/backup/google/broker/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-broker-secret": env.BACKUP_BROKER_SHARED_SECRET! },
      body: JSON.stringify({ link_code: linkCode }),
      signal: AbortSignal.timeout(15000),
    });
    const rj = (await rr.json()) as { refresh_token?: string };
    if (!rr.ok || !rj.refresh_token) {
      res.status(502).send("Could not finish the Google connection (broker redeem failed).");
      return;
    }
    await storeGoogleDest(orgId, label, rj.refresh_token);
    res.redirect("/configuration/backup?google=connected");
  } catch (err) {
    next(err);
  }
});
