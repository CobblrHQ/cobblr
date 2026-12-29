// One-shot heal: a lookup's picture that was set aside only because the
// lookup's OWN name states a colour gets put back, and so does the record
// filed from the row while that record still has no picture.
//
// DONE WHEN: /healthz reports 0 for this shim on prod, staging and dev, i.e.
// no tenant DB has a core_scan_inbox_items row with a
// suggested_metadata->'catalog_image_withheld' whose url is one of its
// lookup's own images, no catalog_image_file_id and no
// suggested_metadata->'catalog_image_name_rejudged'. Then delete this file and
// its boot call. Nothing re-creates the shape: picture-agrees.ts no longer
// reads a listing's own name against the listing's own picture.
//
// BORN WITH: name_from_listing on the row (written with the lookup's hit), so
// a scan made today is never withheld on that ground.
//
// WHY IT EXISTS (#9925): "Extra Virgin Olive Oil" counted as a green item
// ("olive"), the golden bottle the same lookup gave it counted as yellow, and
// the picture was set aside; the record filed from it had no picture at all.
//
// It never touches a picture a person chose, and it puts a picture on a
// record only while the record's own picture is empty (putPictureOn).

import type { Kysely } from "kysely";
import { sql } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { explainRepair, registerHealPass } from "@cobblr/platform-contract/heal-pass";
import { mergeMeta } from "./services/metadata.js";
import { looksOfRow, statedColoursOf } from "./services/picture-agrees.js";
import { colourContradiction, pictureColour } from "./services/picture-colour.js";
import { putPictureOn } from "./services/record-photos.js";

interface HealDB {
  core_scan_inbox_items: {
    id: string;
    status: string;
    suggested_name: string | null;
    suggested_candidates: unknown;
    suggested_metadata: unknown;
    catalog_image_file_id: string | null;
    catalog_image_url: string | null;
    target_entity_id: string | null;
    created_at: Date;
    updated_at: Date;
  };
}

const PER_VISIT = 100;

const imagesOf = (raw: unknown): string[] =>
  raw && typeof raw === "object" && Array.isArray((raw as { images?: unknown }).images)
    ? ((raw as { images: unknown[] }).images.filter((u): u is string => typeof u === "string" && u.length > 0))
    : [];

/** Heal one workspace; answers how many rows it looked at. */
export async function healNameColourWithheldPicturesIn(orgId: string, db: Kysely<HealDB>, since: Date): Promise<number> {
  const rows = await db
    .selectFrom("core_scan_inbox_items")
    .select(["id", "suggested_name", "suggested_candidates", "suggested_metadata", "target_entity_id"])
    .where("created_at", "<", since)
    .where("catalog_image_file_id", "is", null)
    .where(sql<boolean>`suggested_metadata ? 'catalog_image_withheld'`)
    .where(sql<boolean>`not (suggested_metadata ? 'catalog_image_name_rejudged')`)
    .where(sql<boolean>`coalesce((suggested_metadata->>'catalog_image_user_set')::boolean, false) = false`)
    .limit(PER_VISIT)
    .execute();
  for (const r of rows) {
    try {
      await rejudge(orgId, db, r);
    } catch (err) {
      platform().health.notePassFailure("core-scan.heal-name-colour-withheld-pictures", orgId, err);
      console.error(`[core-scan] org ${orgId} row ${r.id}: could not re-judge its set-aside picture:`, (err as Error).message);
    }
  }
  return rows.length;
}

async function rejudge(
  orgId: string,
  db: Kysely<HealDB>,
  r: { id: string; suggested_name: string | null; suggested_candidates: unknown; suggested_metadata: unknown; target_entity_id: string | null },
): Promise<void> {
  const meta = (r.suggested_metadata ?? {}) as Record<string, unknown>;
  const w = meta.catalog_image_withheld as { file_id?: string | null; url?: string | null } | undefined;
  const settle = () => db.updateTable("core_scan_inbox_items").set({ suggested_metadata: mergeMeta({ catalog_image_name_rejudged: true }) as never }).where("id", "=", r.id).execute();
  const images = imagesOf(meta.raw);
  // Only a picture of the lookup's own listing, with a stored file to judge.
  if (!w?.file_id || !w.url || !r.suggested_name || !images.includes(w.url)) return void (await settle());
  const looks = looksOfRow({ ...r, suggested_metadata: { ...meta, name_from_listing: { name: r.suggested_name, images } } }, null, w.url);
  const file = await platform().files.read(orgId, w.file_id, "original").catch(() => null);
  const colour = file ? await pictureColour(new Uint8Array(file.bytes)) : null;
  if (!colour || colourContradiction(statedColoursOf(looks), colour)) return void (await settle());
  const back = await db
    .updateTable("core_scan_inbox_items")
    .set({
      catalog_image_file_id: w.file_id,
      catalog_image_url: w.url,
      suggested_metadata: mergeMeta(
        {
          catalog_image_name_rejudged: true,
          catalog_image_from: w.url,
          catalog_colour: { ...colour, file_id: w.file_id },
          name_from_listing: { name: r.suggested_name, images },
          listing_images_tried: [w.url],
        },
        ["catalog_image_withheld"],
      ) as never,
      updated_at: new Date(),
    })
    .where("id", "=", r.id)
    .where("catalog_image_file_id", "is", null)
    .where(sql<boolean>`coalesce((suggested_metadata->>'catalog_image_user_set')::boolean, false) = false`)
    .executeTakeFirst();
  if (!Number(back.numUpdatedRows)) return;
  await explainRepair(orgId, "core-scan:item", r.id, "The withheld catalog picture agrees with the listing's colour evidence, so it was restored.", null, { picture_restored: true });
  const filedKind = (meta.filed_into as { kind?: unknown } | undefined)?.kind;
  if (r.target_entity_id && typeof filedKind === "string") {
    const slug = (await platform().orgs.get(orgId).catch(() => null))?.slug;
    if (slug) await putPictureOn(orgId, slug, filedKind, r.target_entity_id, w.file_id);
  }
}

/** Call from onBoot. A registered pass (heal-pass.ts). */
export function registerNameColourWithheldPicturesHeal(): void {
  // SAYS-WHY: explainRepair records each restored picture after the guarded update; a changed or still unsuitable picture is left alone.
  registerHealPass({
    name: "core-scan.heal-name-colour-withheld-pictures",
    since: "2026-12-18T00:00:00Z",
    shim: "modules/core-scan/src/heal-name-colour-withheld-pictures.ts",
    module: "core-scan",
    visit: ({ orgId, db, since }) => healNameColourWithheldPicturesIn(orgId, db as Kysely<HealDB>, since),
  });
}
