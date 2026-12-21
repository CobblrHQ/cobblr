// Whose picture a record wears, for every kind's record read (#9971). The
// assistant read a web listing picture as the person's own photo because the
// read carried an address and nothing about where it came from. The file's own
// stored photo_source is the truth; a file with none says "unknown", never
// "yours".
import { photoSourceLabel, type PhotoSource } from "@cobblr/platform-contract/photo-source";

export interface RecordPictureSource {
  /** "yours": the person's own photo or upload. "catalog": a picture the
   *  platform or a person picked from the web or a catalog. "unknown": a file
   *  written before sources were stored. */
  whose: "yours" | "catalog" | "unknown";
  /** The address a catalog picture was fetched from, when known. */
  from: string | null;
  /** The site that address is on. */
  host: string | null;
}

const FILE_RAW = /\/core-files\/files\/([0-9a-f-]{36})\/raw/i;

/** The core-files file an image_path points at, or null for an outside address. */
export function fileIdOfImagePath(imagePath: string | null | undefined): string | null {
  return (imagePath ?? "").match(FILE_RAW)?.[1]?.toLowerCase() ?? null;
}

const hostOf = (url: string | null): string | null => {
  try {
    return url ? new URL(url).hostname : null;
  } catch {
    return null;
  }
};

/** `source` is the stored source of the file `imagePath` names (null when it
 *  has none or the path is no file). Pure. */
export function recordPictureSource(imagePath: string | null | undefined, source: PhotoSource | null | undefined): RecordPictureSource | null {
  const path = (imagePath ?? "").trim();
  if (!path) return null;
  if (source) {
    if (photoSourceLabel(source.kind) === "Your photo") return { whose: "yours", from: null, host: null };
    const from = source.original_url ?? null;
    return { whose: "catalog", from, host: hostOf(from) };
  }
  if (fileIdOfImagePath(path)) return { whose: "unknown", from: null, host: null };
  return /^https?:\/\//i.test(path) ? { whose: "catalog", from: path, host: hostOf(path) } : { whose: "unknown", from: null, host: null };
}
