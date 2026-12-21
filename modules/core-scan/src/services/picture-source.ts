// Whose picture a scan row wears, in the words an assistant can act on (#9971).
// The answer used to hand back one id or address under `picture`, and an
// assistant read a web listing picture as the person's own photo. The row
// already knows: its own photo is image_file_id; anything else is a catalog or
// web pick, with the address it was fetched from.

export interface PictureSource {
  /** "yours": the person's own photo. "catalog": a picture the platform found
   *  (the web, a barcode catalog, a pick), whoever chose it. */
  whose: "yours" | "catalog" | null;
  /** The address a catalog picture was fetched from, when known. */
  from: string | null;
  /** The site that address is on. */
  host: string | null;
  /** The person picked this catalog picture by hand. */
  chosen_by_person: boolean;
}

export function pictureSourceOf(row: {
  image_file_id?: string | null;
  catalog_image_file_id?: string | null;
  catalog_image_url?: string | null;
  suggested_metadata?: unknown;
}): PictureSource {
  const meta = (row.suggested_metadata ?? {}) as { catalog_image_from?: unknown; catalog_image_user_set?: unknown };
  if (row.image_file_id) return { whose: "yours", from: null, host: null, chosen_by_person: false };
  if (!row.catalog_image_file_id && !row.catalog_image_url) return { whose: null, from: null, host: null, chosen_by_person: false };
  const from = typeof meta.catalog_image_from === "string" ? meta.catalog_image_from : (row.catalog_image_url ?? null);
  let host: string | null = null;
  try {
    host = from ? new URL(from).hostname : null;
  } catch {
    /* an address that is not a URL names no site */
  }
  return { whose: "catalog", from, host, chosen_by_person: !!meta.catalog_image_user_set };
}
