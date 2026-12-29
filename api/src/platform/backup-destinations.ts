import { runSerialised } from "./exclusive.js";
import { BackupAnswer, backupDriverAnswer } from "./backup-driver-answer.js";
import { connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
// Backup destinations — Phase C of Blueprint/Backup/Export. Where a workspace's
// backups GO: a pluggable driver (filesystem / Google Drive / …) + config +
// encrypted credentials + a schedule. The cron builds a backup and pushes it
// through the driver; "Back up now" runs one immediately.
//
// Mirrors the digifab MachineDriver / FarmConnection pattern: a small driver
// interface + a registry. Credentials are AES-GCM at rest (encryptCredentials,
// per-org key) and never leave the server.
//
// Drivers shipped:
//   • filesystem  — write the zip to a server path (a NAS bind-mount, etc.).
//                   Verifiable; the default for self-hosters.
//   • google_drive — resumable upload to the user's Drive. Built here, but only
//                   AVAILABLE when GOOGLE_OAUTH_CLIENT_ID/SECRET are set (the
//                   operator registers a Google Cloud OAuth app); the OAuth
//                   connect flow lives in routes/backup.ts.

import { countOf, withArticle } from "@cobblr/platform-contract/plural";
import { productName } from "./product-name.js";
import { writeFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
// EGRESS: guarded-elsewhere - aws4fetch only SIGNS here; every request goes out through guardedFetch (s3Send)
import { AwsClient } from "aws4fetch";
import type { Updateable } from "kysely";
import type { BackupDestinationsTable } from "../db/schema.js";
import { meta } from "../db/meta.js";
import { WorkspaceDeletingError } from "../db/tenant.js";
import { env } from "../env.js";
import { guardedFetch } from "./egress.js";
import { encryptCredentials, decryptCredentials } from "./integrations.js";
import { buildBackupZip } from "../routes/backup.js";
import { retryDelayMs } from "./backup-schedule.js";
import { backupFolderRoot, folderDestinationProblem } from "./backup-folder-root.js";

// ── Driver seam ──────────────────────────────────────────────────────
export interface BackupPutArgs {
  orgId: string;
  filename: string;
  bytes: Buffer;
  config: Record<string, unknown>;
  credentials: Record<string, unknown>;
}
/** One backup that actually exists in the destination — what the UI lists so a
 *  user can SEE their backups, not just "last: ok". */
export interface BackupEntry {
  name: string;
  size: number | null;
  created_at: string | null;
  ref: string;
  /** True when this destination recorded uploading it, so retention cleans it
   *  up. False: made before uploads were recorded; never deleted automatically. */
  managed?: boolean;
}
export interface BackupDestinationDriver {
  id: string;
  label: string;
  /** False when the driver needs operator setup that's missing (e.g. Google
   *  OAuth app env). Unavailable drivers are hidden from the create UI. */
  available(): boolean;
  /** Plain words for why an unavailable driver is, for the create form and the
   *  refusal. Optional: most drivers are unavailable only for missing setup. */
  unavailableReason?(): string | null;
  /** Config fields the UI collects (path, folder id, …). A field marked
   *  `secret` is routed into the ENCRYPTED credentials, never plaintext config. */
  configFields(): Array<{ key: string; label: string; required: boolean; placeholder?: string; secret?: boolean }>;
  /** Push one backup. Returns an opaque ref (path / file id) for logging. */
  put(args: BackupPutArgs): Promise<{ ref: string }>;
  /** Optional: delete ONE backup this destination uploaded, by the ref put()
   *  returned. Retention is decided from backup_runs (what we uploaded), never
   *  from what a listing happens to show, so a driver never picks by name.
   *  A backup already gone is not an error. */
  remove?(args: { config: Record<string, unknown>; credentials: Record<string, unknown>; orgId: string; ref: string }): Promise<void>;
  /** Optional: the backups that currently exist in the destination, newest
   *  first. Powers the "your backups in <destination>" list. */
  list?(args: { config: Record<string, unknown>; credentials: Record<string, unknown>; orgId: string; namePrefix: string }): Promise<BackupEntry[]>;
}

const registry = new Map<string, BackupDestinationDriver>();
export function registerBackupDriver(d: BackupDestinationDriver): void {
  registry.set(d.id, d);
}
export function getBackupDriver(id: string): BackupDestinationDriver | undefined {
  return registry.get(id);
}
export function listBackupDrivers(): Array<{ id: string; label: string; available: boolean; unavailable_reason: string | null; configFields: ReturnType<BackupDestinationDriver["configFields"]> }> {
  return [...registry.values()].map((d) => ({
    id: d.id,
    label: d.label,
    available: d.available(),
    unavailable_reason: d.available() ? null : (d.unavailableReason?.() ?? null),
    configFields: d.configFields(),
  }));
}

// ── filesystem driver ────────────────────────────────────────────────
// Writes under BACKUP_FS_ROOT/<org>/<subdir>. The subdir comes from config but
// is sanitised (no traversal) and always rooted at BACKUP_FS_ROOT — a workspace
// owner can't write arbitrary server paths.
const FS_ROOT = backupFolderRoot({ BACKUP_FS_ROOT: env.BACKUP_FS_ROOT, COBBLR_FILES_ROOT: process.env.COBBLR_FILES_ROOT });
function safeSub(sub: unknown): string {
  const s = typeof sub === "string" ? sub : "";
  // Strip anything but a simple relative folder name.
  return s.replace(/\.\./g, "").replace(/^[/\\]+/, "").replace(/[^A-Za-z0-9_\-/]/g, "_");
}
function fsDirFor(orgId: string, config: Record<string, unknown>): string {
  const dir = resolve(FS_ROOT, orgId, safeSub(config.subdir));
  // Defence in depth: never escape FS_ROOT.
  if (!resolve(dir).startsWith(resolve(FS_ROOT) + sep) && resolve(dir) !== resolve(FS_ROOT)) {
    throw new BackupAnswer("destination path escapes the backup root");
  }
  return dir;
}
registerBackupDriver({
  id: "filesystem",
  label: "Server path / NAS",
  available: () => folderDestinationProblem(FS_ROOT) === null,
  unavailableReason: () => folderDestinationProblem(FS_ROOT),
  configFields: () => [{ key: "subdir", label: "Sub-folder", required: false, placeholder: "e.g. nightly (optional)" }],
  async put({ orgId, filename, bytes, config }) {
    const dir = fsDirFor(orgId, config);
    await mkdir(dir, { recursive: true });
    const full = join(dir, filename);
    await writeFile(full, bytes);
    return { ref: full };
  },
  async remove({ orgId, config, ref }) {
    const dir = fsDirFor(orgId, config);
    const target = resolve(ref);
    if (!target.startsWith(dir + sep)) throw new BackupAnswer("backup is outside this destination's folder");
    await unlink(target).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
  },
  async list({ orgId, config, namePrefix }) {
    const dir = fsDirFor(orgId, config);
    const names = await readdir(dir).catch(() => [] as string[]);
    const out: BackupEntry[] = [];
    for (const name of names.filter((n) => n.endsWith(".zip") && n.startsWith(namePrefix))) {
      const st = await stat(join(dir, name)).catch(() => null);
      out.push({
        name,
        size: st?.size ?? null,
        created_at: st ? new Date(st.mtimeMs).toISOString() : null,
        ref: join(dir, name),
      });
    }
    out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return out;
  },
});

// ── google_drive driver ──────────────────────────────────────────────
// Resumable-less simple upload (multipart) to Drive v3. Credentials carry a
// long-lived refresh_token (obtained via the OAuth connect flow); we exchange it
// for a short-lived access token per push. Only AVAILABLE when the operator has
// configured a Google OAuth app. NOT live-verified in this change (no creds in
// the test env) — built against the documented Drive v3 API.
export const GOOGLE_AUTH_URL = (): string => env.GOOGLE_OAUTH_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = (): string => env.GOOGLE_OAUTH_TOKEN_URL || "https://oauth2.googleapis.com/token";

/** This instance has its OWN Google app (direct connect + can act as a broker). */
export function googleDriveConfigured(): boolean {
  return !!env.GOOGLE_OAUTH_CLIENT_ID && !!env.GOOGLE_OAUTH_CLIENT_SECRET;
}
/** This instance points at a broker for the connect (no local Google app needed). */
export function brokerClientConfigured(): boolean {
  return !!env.BACKUP_OAUTH_BROKER_URL && !!env.BACKUP_BROKER_SHARED_SECRET;
}
/** This instance will broker for OTHERS (has a Google app + a shared secret). */
export function brokerServerEnabled(): boolean {
  return googleDriveConfigured() && !!env.BACKUP_BROKER_SHARED_SECRET;
}
/** Either path gives the user a working "Connect Google Drive". */
export function googleDriveUsable(): boolean {
  return googleDriveConfigured() || brokerClientConfigured();
}
async function googleAccessToken(refreshToken: string): Promise<string> {
  // EGRESS: vendor-fixed - Google's token endpoint, written in the code
  const res = await connectedServiceFetch(GOOGLE_TOKEN_URL(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_OAUTH_CLIENT_ID ?? "",
      client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? "",
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new BackupAnswer(`Google token exchange failed (${res.status})`);
  const j = (await res.json()) as { access_token?: string };
  if (!j.access_token) throw new BackupAnswer("Google token exchange returned no access_token");
  return j.access_token;
}
registerBackupDriver({
  id: "google_drive",
  label: "Google Drive",
  available: () => googleDriveUsable(),
  configFields: () => [{ key: "folder_id", label: "Drive folder ID", required: false, placeholder: `optional, defaults to ${withArticle(productName())} Backups folder` }],
  async put({ filename, bytes, config, credentials }) {
    const refresh = typeof credentials.refresh_token === "string" ? credentials.refresh_token : "";
    if (!refresh) throw new BackupAnswer("Google Drive not connected (no refresh token)");
    const accessToken = await googleAccessToken(refresh);
    const metadata: Record<string, unknown> = { name: filename };
    if (typeof config.folder_id === "string" && config.folder_id) metadata.parents = [config.folder_id];
    // Multipart upload (one round trip; fine for personal-scale backups).
    const boundary = "cobblrbackup" + bytes.length.toString(36);
    const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/zip\r\n\r\n`;
    const tail = `\r\n--${boundary}--`;
    const body = Buffer.concat([Buffer.from(head, "utf8"), bytes, Buffer.from(tail, "utf8")]);
    // EGRESS: vendor-fixed - Google Drive's upload endpoint, written in the code
    const res = await connectedServiceFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": `multipart/related; boundary=${boundary}` },
      body,
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new BackupAnswer(`Drive upload failed (${res.status}). Check the backup connection.`);
    const j = (await res.json()) as { id?: string };
    return { ref: j.id ?? "uploaded" };
  },
  async list({ config, credentials, namePrefix }) {
    const refresh = typeof credentials.refresh_token === "string" ? credentials.refresh_token : "";
    if (!refresh) return [];
    const accessToken = await googleAccessToken(refresh);
    const folder = typeof config.folder_id === "string" && config.folder_id ? config.folder_id : null;
    // Scope to the backup folder when one is set; otherwise the files sit in My
    // Drive root, so filter by the backup name shape (backup-<slug>-<stamp>.zip)
    // to avoid listing the user's whole Drive.
    const q = [folder ? `'${folder}' in parents` : null, "trashed = false"].filter(Boolean).join(" and ");
    // EGRESS: vendor-fixed - Google Drive's list endpoint, written in the code
    const res = await connectedServiceFetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&orderBy=createdTime desc&pageSize=100&fields=${encodeURIComponent("files(id,name,size,createdTime)")}`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new BackupAnswer(`Drive list failed (${res.status})`);
    const j = (await res.json()) as {
      files?: Array<{ id?: string; name?: string; size?: string; createdTime?: string }>;
    };
    return (j.files ?? [])
      .filter((f) => (f.name ?? "").startsWith(namePrefix) && (f.name ?? "").endsWith(".zip"))
      .map((f) => ({
        name: f.name ?? "(unnamed)",
        size: f.size ? Number(f.size) : null,
        created_at: f.createdTime ?? null,
        ref: f.id ?? "",
      }));
  },
  async remove({ credentials, ref }) {
    const refresh = typeof credentials.refresh_token === "string" ? credentials.refresh_token : "";
    if (!refresh) throw new BackupAnswer("Google Drive not connected (no refresh token)");
    const accessToken = await googleAccessToken(refresh);
    // EGRESS: vendor-fixed - Google Drive's file endpoint, written in the code
    const res = await connectedServiceFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(ref)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok && res.status !== 404) throw new BackupAnswer(`Drive delete failed (${res.status})`);
  },
});

// ── S3-compatible driver ─────────────────────────────────────────────
// AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi, … — anything that speaks
// the S3 API. Signed with AWS Sig V4 via aws4fetch (tiny, no AWS SDK). Path-style
// addressing (`<endpoint>/<bucket>/<key>`) for max compatibility (MinIO/R2/B2).
// Credentials = access key + secret (no OAuth) → no broker needed; the driver is
// always "available", the user supplies creds + bucket at create time.
function s3Client(creds: Record<string, unknown>, region: string): AwsClient {
  return new AwsClient({
    accessKeyId: String(creds.access_key_id ?? ""),
    secretAccessKey: String(creds.secret_access_key ?? ""),
    region,
    service: "s3",
  });
}
/** Sign with aws4fetch and send through the egress guard: the endpoint is typed
 *  by a workspace admin, so a hosted instance refuses an internal address (a
 *  self-hosted one, in lan mode, may reach a bucket on its own network). */
async function s3Send(
  orgId: string,
  creds: Record<string, unknown>,
  region: string,
  url: string,
  init: { method?: string; body?: Buffer; headers?: Record<string, string> } = {},
): Promise<Response> {
  const signed = await s3Client(creds, region).sign(url, init as RequestInit);
  const headers = Object.fromEntries(signed.headers.entries());
  delete headers.host; // HOST-OK: the bucket host a signed S3 request must name; no link is built from it
  return connectedServiceFetch(signed.url, { method: signed.method, headers, ...(init.body ? { body: init.body as unknown as RequestInit["body"] } : {}), signal: AbortSignal.timeout(init.body ? 120_000 : 30_000) }, (address, options) => guardedFetch(orgId, address, options));
}
/** What a caller is told of a refused call: the status and a fixed sentence,
 *  never what the far end said. */
function s3Refused(what: string, res: Response): Error {
  return new BackupAnswer(`${what} (${res.status}). Check the endpoint, bucket and keys.`);
}
function s3Endpoint(config: Record<string, unknown>, region: string): string {
  const ep = typeof config.endpoint === "string" && config.endpoint ? config.endpoint : `https://s3.${region}.amazonaws.com`;
  return ep.replace(/\/+$/, "");
}
function s3Prefix(config: Record<string, unknown>): string {
  const p = typeof config.prefix === "string" ? config.prefix.replace(/^\/+/, "") : "";
  return p && !p.endsWith("/") ? p + "/" : p;
}
registerBackupDriver({
  id: "s3",
  label: "S3 / R2 / Backblaze / MinIO",
  available: () => true,
  configFields: () => [
    { key: "bucket", label: "Bucket", required: true, placeholder: "my-cobblr-backups" },
    { key: "region", label: "Region", required: false, placeholder: "us-east-1" },
    { key: "endpoint", label: "Endpoint URL", required: false, placeholder: "blank for AWS; e.g. https://<acct>.r2.cloudflarestorage.com" },
    { key: "prefix", label: "Key prefix", required: false, placeholder: "optional folder, e.g. backups/" },
    { key: "access_key_id", label: "Access key ID", required: true, secret: true },
    { key: "secret_access_key", label: "Secret access key", required: true, secret: true },
  ],
  async put({ orgId, filename, bytes, config, credentials }) {
    // Creds may be supplied as config fields (the generic create form) or as the
    // encrypted credentials blob — accept either, prefer the encrypted ones.
    const creds = {
      access_key_id: credentials.access_key_id ?? config.access_key_id,
      secret_access_key: credentials.secret_access_key ?? config.secret_access_key,
    };
    const region = String(config.region || "us-east-1");
    const bucket = String(config.bucket || "");
    if (!bucket) throw new BackupAnswer("S3 destination missing a bucket");
    const key = s3Prefix(config) + filename;
    const res = await s3Send(orgId, creds, region, `${s3Endpoint(config, region)}/${bucket}/${encodeURI(key)}`, {
      method: "PUT",
      body: bytes,
      headers: { "content-type": "application/zip" },
    });
    if (!res.ok) throw s3Refused("S3 upload failed", res);
    return { ref: `${bucket}/${key}` };
  },
  async remove({ orgId, config, credentials, ref }) {
    const creds = {
      access_key_id: credentials.access_key_id ?? config.access_key_id,
      secret_access_key: credentials.secret_access_key ?? config.secret_access_key,
    };
    const region = String(config.region || "us-east-1");
    const bucket = String(config.bucket || "");
    if (!bucket || !ref.startsWith(`${bucket}/`)) throw new BackupAnswer("backup is not in this destination's bucket");
    const key = ref.slice(bucket.length + 1);
    const res = await s3Send(orgId, creds, region, `${s3Endpoint(config, region)}/${bucket}/${encodeURI(key)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw s3Refused("S3 delete failed", res);
  },
  async list({ orgId, config, credentials, namePrefix }) {
    const creds = {
      access_key_id: credentials.access_key_id ?? config.access_key_id,
      secret_access_key: credentials.secret_access_key ?? config.secret_access_key,
    };
    const region = String(config.region || "us-east-1");
    const bucket = String(config.bucket || "");
    const prefix = s3Prefix(config);
    if (!bucket) return [];
    const base = `${s3Endpoint(config, region)}/${bucket}`;
    const listRes = await s3Send(orgId, creds, region, `${base}?list-type=2&prefix=${encodeURIComponent(prefix)}`);
    if (!listRes.ok) throw s3Refused("S3 list failed", listRes);
    const xml = await listRes.text();
    const out: BackupEntry[] = [];
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const b = m[1]!;
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(b)?.[1];
      const size = /<Size>([\s\S]*?)<\/Size>/.exec(b)?.[1];
      const lm = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(b)?.[1];
      if (key && key.endsWith(".zip") && (key.split("/").pop() ?? key).startsWith(namePrefix))
        out.push({ name: key.split("/").pop() ?? key, size: size ? Number(size) : null, created_at: lm ?? null, ref: `${bucket}/${key}` });
    }
    out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return out;
  },
});

/** What a backup of this workspace is called, up to its timestamp. */
export function backupNamePrefix(slug: string): string {
  return `backup-${slug}-`;
}

// ── retention: delete only what this destination uploaded ────────────
/** Of the backups a destination recorded (newest first), the ones past the
 *  newest `retention` (never fewer than one kept). Pure: only recorded refs go in. */
export function refsPastRetention<T>(newestFirst: readonly T[], retention: number): T[] {
  return newestFirst.slice(Math.max(1, retention));
}

/** Keep the newest `retention` backups this destination recorded and delete the
 *  rest by ref. Anything not in backup_runs (another workspace's backup, a
 *  person's own zip) is never looked at. A delete that fails keeps its row, so
 *  the next run tries again. */
export async function pruneOwnedBackups(destId: string, retention: number): Promise<number> {
  const dest = await meta.selectFrom("backup_destinations").selectAll().where("id", "=", destId).executeTakeFirst();
  if (!dest) return 0;
  const driver = getBackupDriver(dest.driver);
  if (!driver?.remove) return 0;
  const owned = await meta
    .selectFrom("backup_runs")
    .select(["id", "ref"])
    .where("destination_id", "=", destId)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();
  const old = refsPastRetention(owned, retention);
  if (old.length === 0) return 0;
  const credentials = dest.credentials_enc ? await decryptCredentials(dest.org_id, dest.credentials_enc) : {};
  let removed = 0;
  for (const o of old) {
    try {
      await backupDriverAnswer(() => driver.remove!({ orgId: dest.org_id, config: dest.config, credentials, ref: o.ref }));
      await meta.deleteFrom("backup_runs").where("id", "=", o.id).execute();
      removed++;
    } catch (e) {
      console.warn(`[backup] could not delete ${o.ref} for ${destId}: ${(e as Error).message}`);
    }
  }
  return removed;
}

/** Delete one older backup (made before uploads were recorded) by a person's
 *  say-so. Only an entry this workspace's own listing shows and retention does
 *  not manage can go: never a ref typed in from outside. */
export async function deleteOlderBackup(destId: string, orgId: string, ref: string): Promise<void> {
  const listed = await listDestinationBackups(destId, orgId);
  const entry = listed.find((e) => e.ref === ref);
  if (!entry) throw new Error("That backup is not in this destination's list.");
  if (entry.managed) throw new Error("That backup is cleaned up automatically; it is not deleted by hand.");
  const dest = await meta.selectFrom("backup_destinations").selectAll().where("id", "=", destId).where("org_id", "=", orgId).executeTakeFirstOrThrow();
  const driver = getBackupDriver(dest.driver);
  if (!driver?.remove) throw new Error("This destination cannot delete backups.");
  const credentials = dest.credentials_enc ? await decryptCredentials(dest.org_id, dest.credentials_enc) : {};
  await backupDriverAnswer(() => driver.remove!({ orgId: dest.org_id, config: dest.config, credentials, ref }));
}

// ── list the backups that actually exist in a destination ────────────
export async function listDestinationBackups(destId: string, orgId: string): Promise<BackupEntry[]> {
  const dest = await meta
    .selectFrom("backup_destinations")
    .selectAll()
    .where("id", "=", destId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!dest) throw new Error("destination not found");
  const driver = getBackupDriver(dest.driver);
  if (!driver?.list) return [];
  const org = await meta.selectFrom("orgs").select("slug").where("id", "=", dest.org_id).executeTakeFirstOrThrow();
  const credentials = dest.credentials_enc ? await decryptCredentials(dest.org_id, dest.credentials_enc) : {};
  // Only this workspace's own: a shared folder or bucket holds other people's.
  const listed = await backupDriverAnswer(() => driver.list!({ orgId: dest.org_id, config: dest.config, credentials, namePrefix: backupNamePrefix(org.slug) }));
  const owned = new Set(
    (await meta.selectFrom("backup_runs").select("ref").where("destination_id", "=", destId).execute()).map((r) => r.ref),
  );
  return listed.map((e) => ({ ...e, managed: owned.has(e.ref) }));
}

// ── schedule helpers ─────────────────────────────────────────────────
export function nextRunFrom(schedule: string, from: Date): Date | null {
  if (schedule === "daily") return new Date(from.getTime() + 24 * 3600 * 1000);
  if (schedule === "weekly") return new Date(from.getTime() + 7 * 24 * 3600 * 1000);
  return null;
}

// ── run one destination (build → push → record → prune) ──────────────
export interface DestinationRun {
  ok: boolean;
  ref?: string;
  error?: string;
  /** Files the backup could not include (the store said they are not there). */
  missing?: number;
}

/** What a run leaves on the destination's row. Pure: the sweep and "Back up
 *  now" both go through it, so a failure is counted wherever it happens. */
export function runOutcomeFields(
  d: { schedule: string; enabled: boolean; consecutive_failures: number },
  outcome: { ok: true; missing: number } | { ok: false; error: string },
  now: Date,
): Updateable<BackupDestinationsTable> {
  const scheduled = d.enabled && d.schedule !== "off";
  if (outcome.ok) {
    return {
      last_run_at: now,
      last_success_at: now,
      last_status: outcome.missing ? `${countOf(outcome.missing, "file")} missing from this backup; older backups were kept` : "ok",
      consecutive_failures: 0,
      late_notified_at: null,
      updated_at: now,
      ...(scheduled ? { next_run_at: nextRunFrom(d.schedule, now) } : {}),
    };
  }
  const failures = d.consecutive_failures + 1;
  return {
    last_run_at: now,
    last_status: outcome.error.slice(0, 300),
    consecutive_failures: failures,
    updated_at: now,
    ...(scheduled ? { next_run_at: new Date(now.getTime() + retryDelayMs(failures, d.schedule)) } : {}),
  };
}

export async function runDestination(destId: string, now: Date): Promise<DestinationRun> {
  const dest = await meta.selectFrom("backup_destinations").selectAll().where("id", "=", destId).executeTakeFirst();
  if (!dest) return { ok: false, error: "destination not found" };
  return runSerialised(`workspace-backup:${dest.org_id}`, () => runDestinationLocked(destId, now));
}

export async function changeBackupDestination<T>(orgId: string, work: () => Promise<T>): Promise<T> {
  return runSerialised(`workspace-backup:${orgId}`, async () => {
    const org = await meta.selectFrom("orgs").select("id").where("id", "=", orgId).where("dropping_at", "is", null).executeTakeFirst();
    if (!org) throw new WorkspaceDeletingError(orgId);
    return work();
  });
}

async function runDestinationLocked(destId: string, now: Date): Promise<DestinationRun> {
  const dest = await meta.selectFrom("backup_destinations").selectAll().where("id", "=", destId).executeTakeFirst();
  if (!dest) return { ok: false, error: "destination not found" };
  const org = await meta.selectFrom("orgs").select(["id", "slug"]).where("id", "=", dest.org_id).where("dropping_at", "is", null).executeTakeFirst();
  if (!org) return { ok: false, error: "workspace unavailable" };
  const driver = getBackupDriver(dest.driver);
  if (!driver || !driver.available()) {
    return { ok: false, error: driver?.unavailableReason?.() ?? `driver '${dest.driver}' unavailable` };
  }
  try {
    const credentials = dest.credentials_enc ? await decryptCredentials(dest.org_id, dest.credentials_enc) : {};
    const { buffer, filename, missing } = await buildBackupZip(org.id, org.slug);
    const { ref } = await backupDriverAnswer(() => driver.put({ orgId: org.id, filename, bytes: buffer, config: dest.config, credentials }));
    await meta
      .insertInto("backup_runs")
      .values({ destination_id: destId, org_id: org.id, ref, name: filename, size_bytes: buffer.length })
      .execute();
    // Record success the moment the backup is safely uploaded: pruning is
    // cleanup and must NOT gate the run record (a long prune cut off by a
    // restart used to lose the whole run).
    await meta
      .updateTable("backup_destinations")
      .set(runOutcomeFields(dest, { ok: true, missing: missing.length }, now))
      .where("id", "=", destId)
      .execute();
    // An incomplete backup never makes room by deleting a complete older one.
    if (missing.length === 0)
      await pruneOwnedBackups(destId, dest.retention).catch((e) => console.warn(`[backup] prune failed for ${destId}:`, (e as Error).message));
    return { ok: true, ref, missing: missing.length };
  } catch (err) {
    const error = (err as Error).message;
    const [updated] = await meta
      .updateTable("backup_destinations")
      .set(runOutcomeFields(dest, { ok: false, error }, now))
      .where("id", "=", destId)
      .returning("consecutive_failures")
      .execute();
    // Told on the second failure in a row, once per streak.
    if (updated?.consecutive_failures === 2) await tellOwnersBackupFailing(dest.org_id, dest.label, error).catch(() => {});
    return { ok: false, error };
  }
}

async function tellOwnersBackupFailing(orgId: string, label: string, error: string): Promise<void> {
  const { notifyOwnersOfBackup } = await import("./backup-sweep.js");
  await notifyOwnersOfBackup(orgId, "platform.backup.failing", `Backups to ${label} have failed twice in a row: ${error.slice(0, 200)}. Open Backups to see why.`);
}

export async function encryptDestCredentials(orgId: string, creds: Record<string, unknown>): Promise<string> {
  return encryptCredentials(orgId, creds);
}
