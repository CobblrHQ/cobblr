// A PDF Cobblr draws from a record of the workspace (DrawnPdf in
// platform-contract/files): drawn here, as it is stored, and marked with the
// record it shows so it can be found again.
import { sql, type Kysely } from "kysely";
import { platform, type DrawnFrom, type DrawnPdf } from "@cobblr/platform-contract";
import type { CoreFilesDB } from "../db.js";

export async function drawHere(orgId: string, pdf: DrawnPdf): Promise<Uint8Array> {
  const { source_module, source_type, source_id } = pdf.from;
  const kind = `${source_module}:${source_type}`;
  if (!(await platform().entities.lookup(orgId, kind, source_id))) throw new Error(`This workspace does not have the ${kind} that a drawn PDF names.`);
  const bytes = await pdf.draw();
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") throw new Error(`What was drawn for ${kind} is not a PDF.`);
  return bytes;
}

/** `metadata.made_by`: Cobblr made this file, and from which record. */
export async function noteDrawnFrom(db: Kysely<CoreFilesDB>, fileId: string, from: DrawnFrom): Promise<void> {
  const { source_module, source_type, source_id } = from;
  await db
    .updateTable("core_files_files")
    .set({ metadata: sql`metadata || ${JSON.stringify({ made_by: { by: "cobblr", source_module, source_type, source_id } })}::jsonb` })
    .where("id", "=", fileId)
    .where(sql<boolean>`not (metadata ? 'made_by')`)
    .execute();
}
