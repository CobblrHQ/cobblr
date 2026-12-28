import type { Client } from "pg";
import type { DataIndexFile, ParsedBackup } from "./backup-archive.js";

/** Resolve references against the archive before any file or workspace write.
 *  A target's pre-existing folder is not a folder carried by this backup. */
export function prepareFileDetails(parsed: ParsedBackup): Array<{ index: DataIndexFile; missingFolder: boolean }> {
  const folders = new Set((parsed.tables.get("core_files_folders") ?? []).map((row) => row.id));
  return (parsed.manifest.data_index?.files ?? []).map((index) => {
    const missingFolder = !!index.folder_id && !folders.has(index.folder_id);
    return { index: missingFolder ? { ...index, folder_id: null } : index, missingFolder };
  });
}

/** The caller passes the tenant restore connection, never a pool: details
 *  roll back with the records if any later tenant write fails. Membership
 *  was read before BEGIN, so no second connection is awaited here. */
export async function restoreFileDetails(client: Pick<Client, "query">, newId: string, index: DataIndexFile, members: Set<string>): Promise<void> {
  const columns: string[] = [];
  const values: unknown[] = [];
  const set = (column: string, value: unknown, cast: string = ""): void => {
    values.push(value);
    columns.push(`${column} = $${values.length}${cast}`);
  };
  if (index.folder_id !== undefined) set("folder_id", index.folder_id);
  if (index.metadata !== undefined) set("metadata", index.metadata === null ? null : JSON.stringify(index.metadata), "::jsonb");
  if (index.created_at && !Number.isNaN(Date.parse(index.created_at))) set("created_at", new Date(index.created_at));
  if (index.owner_user_id && members.has(index.owner_user_id)) set("owner_user_id", index.owner_user_id);
  if (columns.length === 0) return;
  values.push(newId);
  await client.query(`UPDATE core_files_files SET ${columns.join(", ")} WHERE id = $${values.length}`, values);
}
