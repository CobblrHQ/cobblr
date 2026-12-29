import type { UploadedFile } from "@cobblr/platform-contract/upload";
import { validateBackupIndex, type ParsedBackup } from "../routes/backup-archive.js";

export interface FreshRestoreDeps {
  parse(path: string): Promise<ParsedBackup>;
  provision(userId: string, name: string): Promise<{ orgId: string; slug: string }>;
  restore(orgId: string, userId: string, parsed: ParsedBackup): Promise<unknown>;
}

export async function restoreFreshBackup(userId: string, name: string, file: UploadedFile, deps: FreshRestoreDeps): Promise<{ slug: string }> {
  const parsed = await deps.parse(file.path);
  validateBackupIndex(parsed);
  const fresh = await deps.provision(userId, name);
  await deps.restore(fresh.orgId, userId, parsed);
  return { slug: fresh.slug };
}
