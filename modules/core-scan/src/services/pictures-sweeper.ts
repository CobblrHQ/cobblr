// A row with no picture is a queue, not a dead end.
//
// This began as a sweep for rows the engine had REFUSED (2026-09-06: the
// staging host was refused for over ninety minutes after one twelve-line
// receipt, and every line sat on the card as "Picture search busy" until
// somebody pressed retry twelve times). It re-asked only those. A row whose
// first ask came back genuinely empty, or a row from before the status
// existed, stayed blank for good: a bunch of bananas sat with no tile under a
// strip of seven perfect banana photos, "updated 1 d ago" (2026-09-07).
// Something is better than nothing, and finding it is the system's job.
//
// So: every twenty minutes, a few of the oldest PENDING rows per workspace
// that have no picture and no hand-picked one are asked again, through the
// same ladder every surface climbs. A refused row waits for the engine's
// backoff; an honestly-empty row is asked again no more than once every six
// hours (it may be that the shop's photos were not indexed yet, or the
// engine was in a mood and answered with nothing rather than a refusal). A
// row older than a week is left alone - by then the person has filed it or
// moved on. Spaced through the ladder's own gate, so the sweep cannot itself
// be the burst; bounded per tick so a workspace with a stuck receipt costs
// eighteen asks an hour, which the engine tolerates and which clears a
// receipt in under an hour once the wall lifts.
//
// The walk is the kernel's (platform().sweeps, #3036): this file registers
// the per-workspace visit and its cadence and owns no timer, so the pictures
// pass shares one walk and one connection budget with every other pass.

import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { personNameOf } from "@cobblr/platform-contract/display-identity";
import { SCAN_REVIEW_CONFIDENCE } from "@cobblr/platform-contract/scan-triage";
import { refreshCatalogImageByName } from "./enrich-photo.js";
import { pictureSearchAfterMatch, rowShape } from "./intake.js";
import { pictureAfterMatchAllowed } from "./line-is-food.js";
import { startRetrimSweeper } from "./retrim-stored-pictures.js";
import { startSplitSeriesHealer } from "./split-series-heal.js";
import { startRerouteSweeper } from "./reroute-keyword-rows.js";

const TICK_MS = 20 * 60 * 1000;
export const PICTURES_PASS = "core-scan.throttled-pictures-sweep";
/** After the engine refuses, leave it alone for this long. A refused ask
 *  every twenty minutes is the trickle that keeps a block in place. */
export const BACKOFF_MS = 60 * 60 * 1000;
let backoffUntil = 0;

/** Pure: is the engine still being given room? */
export function inBackoff(now: Date, until: number): boolean {
  return now.getTime() < until;
}
/** Rows per workspace per tick. */
export const PER_TICK = 6;
/** Older than this and the person has moved on. */
export const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** An honestly-empty answer is asked again no sooner than this. */
export const ASK_AGAIN_MS = 6 * 60 * 60 * 1000;

export interface UnpicturedRow {
  id: string;
  suggested_name: string | null;
  suggested_manufacturer: string | null;
  status: string;
  created_at: Date | string;
  catalog_image_file_id: string | null;
  catalog_image_url: string | null;
  suggested_metadata: Record<string, unknown> | null;
  suggested_candidates: Array<{ category?: string; fields?: Record<string, unknown> }> | null;
  ai_confidence?: string | number | null;
  source_kind?: string | null;
  barcode_text?: string | null;
  source_url?: string | null;
  image_file_id?: string | null;
}

/** A name below the floor is a guess, and the match never searches a picture
 *  for a guess (pictureAfterMatchAllowed, #9270). The sweep is that search's
 *  retry, so it holds the same line: otherwise a picture set aside for a guess
 *  ("Assorted Thin" as sewing needles) comes back within twenty minutes. A name
 *  a person gave is not a guess. */
export function nameIsAGuess(r: UnpicturedRow): boolean {
  if (r.ai_confidence === null || r.ai_confidence === undefined || r.ai_confidence === "") return false;
  if (personNameOf(r.suggested_metadata)) return false;
  const shape = rowShape({
    source_kind: (r.source_kind ?? "photo") as Parameters<typeof rowShape>[0]["source_kind"],
    barcode_text: r.barcode_text ?? null,
    source_url: r.source_url ?? null,
    image_file_id: r.image_file_id ?? null,
    suggested_name: r.suggested_name,
    suggested_metadata: r.suggested_metadata,
  });
  if (!pictureSearchAfterMatch(shape)) return false;
  return !pictureAfterMatchAllowed(r.ai_confidence, SCAN_REVIEW_CONFIDENCE);
}

function askedAt(r: UnpicturedRow): number | null {
  const v = r.suggested_metadata?.catalog_image_asked_at;
  if (typeof v !== "string") return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Which rows to ask for again, and in what order. Pure, so the rule is a test:
 * pending only; no picture and none chosen by hand; a name to ask with;
 * younger than a week; a refused row whenever the engine is not in backoff,
 * any other unpictured row when it has not been asked in six hours; oldest
 * first, at most PER_TICK - the ones that have waited longest are the ones
 * somebody is most likely looking at.
 */
export function pickUnpictured(rows: readonly UnpicturedRow[], now: Date, engineBackedOff = false): UnpicturedRow[] {
  const cutoff = now.getTime() - MAX_AGE_MS;
  const askAgainBefore = now.getTime() - ASK_AGAIN_MS;
  return rows
    .filter((r) => r.status === "pending")
    .filter((r) => !r.catalog_image_file_id && !r.catalog_image_url)
    .filter((r) => !r.suggested_metadata?.catalog_image_user_set)
    .filter((r) => !!r.suggested_name?.trim())
    .filter((r) => new Date(r.created_at).getTime() >= cutoff)
    .filter((r) => !nameIsAGuess(r))
    .filter((r) => {
      const status = r.suggested_metadata?.catalog_image_status ?? null;
      if (status === "throttled") return !engineBackedOff;
      const last = askedAt(r);
      return last === null || last <= askAgainBefore;
    })
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
    .slice(0, PER_TICK);
}

export function startPicturesSweeper(): void {
  platform().sweeps.register(picturesPass());
  console.log(`[core-scan] pictures sweeper registered — every ${TICK_MS / 60_000} min`);
  // The pictures already stored: any that reached the store untrimmed are
  // trimmed where they sit, on their own cadence (a page a minute while
  // there is a backlog, so an inbox of a hundred heals in minutes), never
  // on the engine-asking tick above (retrim-stored-pictures.ts).
  startRetrimSweeper();
  // The split children that carry the group photo's series heal on their
  // own cadence too (split-series-heal.ts, #3013).
  startSplitSeriesHealer();
  // The rows the keyword tier routed before its rule changed heal too
  // (reroute-keyword-rows.ts, #3019).
  startRerouteSweeper();
}

/** The pass, narrowed to the workspaces with work (#9048). */
export function picturesPass(read?: Parameters<typeof narrowSweep>[2]) {
  return narrowSweep({
    name: PICTURES_PASS,
    everyMs: TICK_MS,
    module: "core-scan",
    visit: ({ orgId, db, now }) => visitWorkspace(orgId, db as Kysely<unknown>, now),
  }, hasUnpicturedRow, read);
}

/** A row the sweep could ask for, now or later: visitWorkspace's filter,
 *  without pickUnpictured's six-hour wait or the engine's backoff. A row
 *  asked an hour ago comes due with nothing written, so it keeps the
 *  workspace a candidate until it is pictured, answered or a week old. */
export async function hasUnpicturedRow({ db }: { db: unknown }): Promise<boolean> {
  const tdb = db as Kysely<unknown>;
  const { rows } = await tdb.executeQuery(sql`
      select 1 from core_scan_inbox_items
      where status = 'pending'
        and catalog_image_file_id is null
        and catalog_image_url is null
        and coalesce(suggested_metadata->>'catalog_image_user_set', 'false') <> 'true'
        and coalesce(suggested_name, '') <> ''
        and created_at > now() - interval '7 days'
      limit 1
    `.compile(tdb));
  return rows.length > 0;
}

/** One workspace: the next few unpictured rows are asked for again. A
 *  refusal from the engine stops the pass for this round (`stop`) and
 *  backs it off for an hour. */
async function visitWorkspace(orgId: string, tdb: Kysely<unknown>, now: Date): Promise<{ asked: number; refused: boolean; stop?: boolean }> {
  const backedOff = inBackoff(now, backoffUntil);
  if (backedOff) console.log(`[core-scan] pictures sweep: engine backing off until ${new Date(backoffUntil).toISOString()}; refused rows wait`);
  // The filter is in SQL so a workspace with a big inbox pays for its
  // unpictured rows, not for all of them; the six-hour rule is applied
  // in pickUnpictured on the rows that come back.
  const q = sql<UnpicturedRow>`
    select id, suggested_name, suggested_manufacturer, status, created_at,
           catalog_image_file_id, catalog_image_url,
           suggested_metadata, suggested_candidates,
           ai_confidence, source_kind, barcode_text, source_url, image_file_id
    from core_scan_inbox_items
    where status = 'pending'
      and catalog_image_file_id is null
      and catalog_image_url is null
      and coalesce(suggested_metadata->>'catalog_image_user_set', 'false') <> 'true'
      and coalesce(suggested_name, '') <> ''
      and created_at > now() - interval '7 days'
    order by created_at asc
    limit ${PER_TICK * 4}
  `.compile(tdb);
  const rows = (await tdb.executeQuery(q)).rows;
  const picked = pickUnpictured(rows, now, backedOff);
  let asked = 0;
  let refused = false;
  for (const r of picked) {
    const meta = r.suggested_metadata ?? {};
    const cand = r.suggested_candidates?.[0];
    const category = cand?.category ?? (cand?.fields?.food_category as string | undefined) ?? null;
    const soldBy = typeof meta.receipt_vendor === "string" ? meta.receipt_vendor : null;
    try {
      // `retrying: true` - the sweep is the retry; the function must not
      // schedule another of its own on top of it.
      const outcome = await refreshCatalogImageByName(orgId, r.id, r.suggested_name!, r.suggested_manufacturer, soldBy, category, true);
      await platform().activity.explain({ orgId, ref: { module: "core-scan", entityType: "item", entityId: r.id }, said: outcome === "throttled" ? "The picture search is waiting." : "The picture search was retried.", because: { rule: "An unpictured pending scan has supported facts and its retry interval passed. A refused engine pauses the remaining searches.", subject: `picture-search:${r.id}`, saw: { after: { outcome } } } });
      asked++;
      if (outcome === "throttled") {
        // The engine said no. The rest of this round would be the burst all
        // over again; stop here and give it an hour.
        refused = true;
        backoffUntil = now.getTime() + BACKOFF_MS;
        break;
      }
    } catch (err) {
      platform().health.notePassFailure("core-scan.pictures", orgId, err);
      console.warn(`[core-scan] pictures sweep retry failed for ${r.id}:`, (err as Error).message);
    }
  }
  return { asked, refused, stop: refused };
}
