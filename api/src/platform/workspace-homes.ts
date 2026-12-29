// Where a workspace lives. One answer for deletion and for backup (#9991), so a
// new place a workspace keeps something is added once and both read it.
//
// A workspace is in four places:
//   tenant_database   its own Postgres database and the roles that open it;
//                     dumped whole by a backup, dropped by a delete
//   files             its stored files, one folder per workspace in the file
//                     store (platform().files); copied by a backup, erased by
//                     a delete
//   backup_folder     the server's own backup folder, under
//                     BACKUP_FS_ROOT/<org id>; never in a backup, erased by a
//                     delete; copies in owner-connected storage stay theirs
//   server_rows       rows in the shared platform database keyed by org_id;
//                     what a backup does with each table is in
//                     workspace-shared-tables.ts, what a delete does is here
//
// Keep this file free of imports: a lint loads it directly.

export type WorkspaceHomeId = "tenant_database" | "files" | "backup_folder" | "server_rows";

export interface WorkspaceHome {
  id: WorkspaceHomeId;
  where: string;
  /** What a delete does to it. */
  onDelete: string;
}

export const WORKSPACE_HOMES: readonly WorkspaceHome[] = [
  { id: "tenant_database", where: "the workspace's own database (orgs.db_name) and its roles", onDelete: "dropped, with force; a drop that fails stops the delete and the reaper tries again" },
  { id: "files", where: "platform().files, one folder per workspace id", onDelete: "erased before the database; a failure stops the delete and the reaper tries again" },
  { id: "backup_folder", where: "the backup folder (backupFolderRoot: BACKUP_FS_ROOT, else <files root>/backups) and the older /files/backups, each <workspace id>; its backup_runs and destinations go by foreign key", onDelete: "erased after the final export is taken; a failure stops the delete" },
  { id: "server_rows", where: "tables of the shared database keyed by org_id", onDelete: "erased by name below, or by the foreign key's ON DELETE CASCADE, or kept for the reason given" },
];

/** A shared-database table a workspace delete clears by name, because no
 *  foreign key does. */
export interface ErasedRows {
  table: string;
  column: "org_id" | "user_id";
}

/** Cleared when a WORKSPACE is deleted, inside the one transaction that
 *  removes its row. Add a table that carries an org_id and has no cascade. */
export const ROWS_ERASED_WITH_A_WORKSPACE: readonly ErasedRows[] = [
  { table: "activity_log", column: "org_id" },
  { table: "notifications", column: "org_id" },
  { table: "notification_subscriptions", column: "org_id" },
  // Every email sent to the workspace's address, whole (#DATA-04): no foreign
  // key holds it, and it sat in the shared database and every dump for good.
  { table: "inbound_emails", column: "org_id" },
];

/** Cleared when an ACCOUNT is deleted, for tables with no foreign key to users. */
export const ROWS_ERASED_WITH_AN_ACCOUNT: readonly ErasedRows[] = [
  { table: "inbound_emails", column: "user_id" },
];

/** Where the filesystem destination keeps one workspace's backups, or null
 *  for an id that is not a workspace id (a path is never built from one). */
export function backupFolderOf(root: string | undefined, orgId: string): string | null {
  // No root is no folder: a missing root once fell back to a default that the
  // backup side no longer used, so a delete looked in the wrong place.
  if (!root || !root.trim()) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orgId)) return null;
  return `${root.replace(/\/+$/, "")}/${orgId.toLowerCase()}`;
}
