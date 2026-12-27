// The files of a Models record a printer can take: its model parts, as Print
// this takes them from a file's own page.
import { platform } from "@cobblr/platform-contract";
import { MODEL_MODULE, MODEL_TYPE } from "./keep-model.js";

export interface PrintableFile {
  file_id: string;
  filename: string;
}

/** A file Print this can take: a model to slice, or G-code already sliced. */
export const isPrintable = (filename: string): boolean => /\.(stl|step|stp|3mf|gcode|bgcode|gco)$/i.test(filename);

export async function printableFilesOf(orgId: string, recordId: string): Promise<PrintableFile[]> {
  const attached = (await platform().files.listAttachments(orgId, { source_module: MODEL_MODULE, source_type: MODEL_TYPE, source_id: recordId })) ?? [];
  const seen = new Set<string>();
  return attached
    .filter((a) => a.role === "model" && isPrintable(a.filename) && !seen.has(a.fileId) && !!seen.add(a.fileId))
    .map((a) => ({ file_id: a.fileId, filename: a.filename }));
}
