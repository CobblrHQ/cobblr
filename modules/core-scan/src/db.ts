// Tenant-side DB types for core-scan.

import type { ColumnType, Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";
import type { WebFactSource } from "@cobblr/platform-contract/web-fact";

export type ScanStatus = "pending" | "enriching" | "resolved" | "discarded";
export type ScanSourceKind = "barcode" | "photo" | "url" | "receipt" | "note";

export interface CoreScanInboxItemsTable {
  id: Generated<string>;
  status: Generated<ScanStatus>;
  source_kind: ScanSourceKind;
  barcode_text: string | null;
  source_url: string | null;
  image_file_id: string | null;
  catalog_image_file_id: string | null;
  catalog_image_url: string | null;
  suggested_name: string | null;
  suggested_manufacturer: string | null;
  suggested_sku: string | null;
  suggested_metadata: Generated<Record<string, unknown>>;
  /** Ranked matchmaker routing candidates (services/matchmaker.ts). */
  suggested_candidates: Generated<unknown[]>;
  ai_notes: string | null;
  ai_confidence: string | null;
  ai_suggested_at: Date | null;
  target_module: string | null;
  target_kind: string | null;
  target_entity_id: string | null;
  target_location_id: string | null;
  /** Scan-into-container: the active bin can be any container (a server asset, a
   *  machine), not only a location. When set, confirm places the created entity
   *  INSIDE it (a placement row) instead of stamping location_id. */
  target_container_kind: string | null;
  target_container_id: string | null;
  /** Suggested home from where similar items live (services/suggest-location.ts).
   *  A hint for the review UI, never applied without the user accepting it. */
  suggested_location_id: string | null;
  suggested_location_note: string | null;
  scan_batch_id: string | null;
  scan_area: string | null;
  quantity: Generated<number>;
  created_by_user_id: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  resolved_at: Date | null;
  /** Physically put away, confirmed by a person in a put-away walk. Set on the
   *  item, not on the walk, so every plan and every session reads one truth. */
  placed_at: Date | null;
}

export interface CoreScanBatchesTable {
  id: Generated<string>;
  created_by_user_id: string | null;
  created_at: Generated<Date>;
  /** Human title for the session header. A receipt session sets e.g.
   *  "Receipt · Home Depot" (or "Receipt" when the vendor is unknown); a plain
   *  scan session leaves it null (the inbox shows the timestamp). */
  label: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** Where the session came from — "email" makes the inbox say "emailed <when>".
   *  Null for an ordinary in-app scan session. */
  /** The address an emailed receipt came from (origin "email"). */
  origin_from: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** "Scan the items": the order line this session's scans are units of
   *  (0041, #5734). */
  fills_line: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** The order email's line photos with their rows' words (#5350). */
  line_images: ColumnType<unknown | null, string | null | undefined, string | null | undefined>;
  origin: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** When this session was IMPORTED from another instance: the source batch id,
   *  which is the dedupe key for repeat syncs. Separate from `origin` so the
   *  provenance stamp cannot overwrite where the session actually came from. */
  import_source_id: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** The ORIGINAL source a receipt session was parsed from — the core-files id of
   *  the uploaded PDF/photo, or the emailed body captured as a file. Powers "View
   *  original" (rendered in an iframe, any type) + "Re-parse". Null for a plain
   *  scan session. */
  source_file_id: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** What code read from a personal document that was not kept (0040,
   *  #5331): the values, never the document. Null when the original was kept. */
  read_receipt: ColumnType<unknown | null, string | null | undefined, string | null | undefined>;
  /** A personal document's original, in the Vault of whoever brought it
   *  (0042): linked to the record on "It's this one". */
  vault_file_id: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** The receipt read as a STATE on the session (never an inbox item):
   *  in_flight | read | failed, with the last failure and its history in
   *  `read_failure` (platform-contract scan-session.ts). Null on a plain scan
   *  session and on receipt sessions from before the column, which the
   *  verdict judges by their lines. */
  read_state: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  read_failure: ColumnType<unknown, unknown, unknown>;
  read_started_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null | undefined>;
  read_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null | undefined>;
  /** Which way round the receipt's numeric date was read, and by what
   *  (services/receipt-date.ts, #2917): mdy | dmy; unambiguous | receipt |
   *  workspace | nearest-past | model; the date as printed. */
  date_convention: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  date_decided_by: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  date_printed: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** Receipt vendor + order/invoice number as their own fields, so the user can
   *  EDIT the order # and we recompute `label` = "Receipt · <vendor> #<ref>". */
  vendor: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  order_ref: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** The parcel's tracking number, when the receipt is for something still on
   *  its way. Its presence is what files the order as in-transit rather than
   *  arrived — see the receipt-confirm handler. */
  tracking_number: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  tracking_added_by_user_id: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  shipment_confirmed_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null | undefined>;
  expected_arrival: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** A receipt read while Purchases was off: the order it would have made,
   *  kept until Purchases is turned on and it is recorded (#3869). */
  pending_purchase: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null | undefined>;
  /** vendor|date|total|line-count fingerprint for receipts with no order
   *  number, so the same paper scanned twice is caught. Null when the parse
   *  established too little to fingerprint. */
  content_key: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** Where the parcel is, as last answered by core-shipments. Kept on the batch
   *  so a receipt still waiting in the inbox is followed too — filing it into an
   *  order is a bookkeeping decision, and the parcel moves either way. */
  shipment_state: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  shipment_description: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  shipment_location: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  shipment_checked_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  shipment_next_poll_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  shipment_notified_state: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** The purchases order this receipt became, created at PARSE time. Null means
   *  "parsed before that moved" — the confirm handler branches on exactly that,
   *  attaching when an order exists and creating when it does not. See
   *  docs/design-decisions/order-at-parse.md. */
  purchases_order_id: ColumnType<string | null, string | null | undefined, string | null | undefined>;
}

/** A stored Guided Organize plan (services/organize-plan.ts). Apply validates
 *  group ids + destinations against this payload, so what applies is exactly
 *  what was shown, and a reload mid-session can resume. */
export interface CoreScanOrganizePlansTable {
  id: Generated<string>;
  /** Monotonic insertion-order key (bigserial). Ordering by (created_at desc,
   *  seq desc) makes "newest plan wins" deterministic — created_at alone can
   *  tie for plans minted in the same clock tick (0010_organize_plan_seq). */
  seq: Generated<string>;
  payload: Record<string, unknown>;
  applied_group_ids: Generated<unknown[]>;
  /** Put-away-walk progress: { placed_item_ids: string[] }. Bookkeeping only —
   *  filing happened at apply; this is the resumable checklist. */
  walk_state: Generated<Record<string, unknown>>;
  created_by_user_id: string | null;
  created_at: Generated<Date>;
  expires_at: Date;
}

/** Put-away sessions (docs/product/put-away.md §2.2) — the one resumable
 *  execution engine under both tempos. mode='plan' = the Guided Organize walk
 *  (state = { placed_item_ids }); mode='live' = Live Sort (state = { entries,
 *  sticky }). Ephemeral working state, swept on expiry like plans. */
export interface CoreScanPutawaySessionsTable {
  id: Generated<string>;
  mode: "plan" | "live";
  plan_id: string | null;
  catch_all_location_id: string | null;
  state: Generated<Record<string, unknown>>;
  created_by_user_id: string | null;
  created_at: Generated<Date>;
  ended_at: Date | null;
  expires_at: Date;
}

export interface CoreScanBarcodeCacheTable {
  upc: string;
  found: boolean;
  source: string;
  title: string | null;
  brand: string | null;
  model: string | null;
  description: string | null;
  category: string | null;
  image_url: string | null;
  raw: Generated<Record<string, unknown>>;
  fetched_at: Generated<Date>;
}

/** The identifier-decoder registry's shared cache (migration 0011). Generic
 *  across decoders (keyed by decoder_id + code); the VIN decoder is the first
 *  customer. `unavailable` outcomes are never written here — only hit/partial
 *  (expires_at null) and durable miss (expires_at set). See
 *  services/identifier-registry.ts + docs/design-decisions/vin-decode.md §6. */
export interface CoreScanDecodeCacheTable {
  decoder_id: string;
  code: string;
  outcome: string;
  fields: Generated<Record<string, unknown>>;
  provenance: string | null;
  note: string | null;
  raw: Record<string, unknown> | null;
  fetched_at: Generated<Date>;
  expires_at: Date | null;
}

/** Captured eval cases — P2 of the matchmaker eval harness. A platform admin's
 *  corrected scan commit, recorded as a golden case (input + menu + expected). */
export interface CoreScanEvalCasesTable {
  id: Generated<string>;
  inbox_item_id: string | null;
  surface: Generated<string>;
  perceived_input: Record<string, unknown>;
  scan_menu: Generated<unknown[]>;
  candidates: Generated<unknown[]>;
  expected: Record<string, unknown>;
  note: string | null;
  created_by_user_id: string | null;
  created_at: Generated<Date>;
}

/** External QR resolver rules — the per-workspace redirect table. A scanned
 *  foreign QR payload is matched against these (ordered by position); the first
 *  match extracts a key + resolves it to a Cobblr entity. See
 *  services/qr-resolver.ts + docs/design-decisions/external-qr-resolver.md. */
export interface CoreScanQrRulesTable {
  id: Generated<string>;
  name: string;
  enabled: Generated<boolean>;
  position: Generated<number>;
  /** { type: 'url_prefix'|'regex'|'bare', value?: string } */
  match_spec: Record<string, unknown>;
  /** { source?, group?, type_from?, transform?: string[] } */
  extract_spec: Generated<Record<string, unknown>>;
  /** { target_kind?, type_map?, key_field } */
  resolve_spec: Record<string, unknown>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Always-on AI catalog-photo ranking: the per-workspace opt-in (singleton row).
 *  ABSENT row == off, so a workspace that never opts in spends nothing. */
/** A picture suggested for a record made without one (#3818). */
export interface CoreScanRecordPhotoSuggestionsTable {
  entity_kind: string;
  entity_id: string;
  name: string;
  status: Generated<"queued" | "suggested" | "none" | "applied" | "declined">;
  file_id: string | null;
  source_url: string | null;
  query: string | null;
  attempts: Generated<number>;
  user_id: string | null;
  /** The suggested picture's bytes, held here until Use it writes the file
   *  (#7447): a suggestion is never a row in Files. */
  held_bytes: Buffer | null;
  held_type: string | null;
  held_name: string | null;
  /** When the held picture was kept: it is dropped HELD_DAYS later
   *  (services/held-picture.ts, #8941). Null on a row from before 0047. */
  held_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** A record's last photo search, kept as links (#4515). */
export interface CoreScanRecordPhotoSearchesTable {
  entity_kind: string;
  entity_id: string;
  query: string | null;
  items: ColumnType<unknown[], string, string>;
  ai_url: string | null;
  ai_reason: string | null;
  used_url: string | null;
  used_file_id: string | null;
  updated_at: Generated<Date>;
}

export interface CoreScanPhotoSuggestConfigTable {
  id: Generated<boolean>;
  auto_apply: Generated<boolean>;
  /** Whether this workspace looks for pictures for its records at all
   *  (#7447): off until it turns it on, an update never opts it in. */
  suggest_on: Generated<boolean>;
  /** When the workspace's existing records were queued once (#3818). */
  backfilled_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null | undefined>;
  updated_at: Generated<Date>;
}

export interface CoreScanPhotoRankConfigTable {
  id: Generated<boolean>;
  enabled: Generated<boolean>;
  updated_at: Generated<Date>;
}

/** Hosted-identification units spent today, one row per UTC day. Durable and
 *  shared across api processes on purpose: the in-memory counter it replaces
 *  reset on restart and doubled under two processes (see migration 0025). */
export interface CoreScanIdentifyUsageTable {
  day: ColumnType<string, string, never>;
  n: ColumnType<number, number | undefined, number>;
}

/** A resolver rule's scans per day, and how many named more than one thing
 *  (0045, #6892). */
export interface CoreScanQrRuleTalliesTable {
  rule_id: string;
  day: ColumnType<string, string, never>;
  scans: ColumnType<number, number | undefined, number>;
  ambiguous: ColumnType<number, number | undefined, number>;
}

/** One empty field of a filed record: what may be filled in, or what must be
 *  remembered about it (services/missing-details.ts). */
export interface CoreScanMissingDetailsTable {
  entity_id: string;
  field: string;
  entity_kind: string;
  /** Null: nothing is offered now. */
  value: string | number | null;
  web: WebFactSource | null;
  /** The product code it was found by; null when looked up by name here. */
  code: string | null;
  /** Values a person said "Not now" to. */
  turned_down: Generated<Array<string | number>>;
  /** A person emptied this field themselves. */
  hands_off: Generated<boolean>;
  updated_at: Generated<Date>;
}

/** A filed record whose empty fields are still to be looked up. */
export interface CoreScanMissingLookupsTable {
  entity_id: string;
  entity_kind: string;
  item_id: string;
  due_at: Generated<Date>;
}

export interface CoreScanDB {
  core_scan_missing_details: CoreScanMissingDetailsTable;
  core_scan_missing_lookups: CoreScanMissingLookupsTable;
  core_scan_photo_rank_config: CoreScanPhotoRankConfigTable;
  core_scan_record_photo_suggestions: CoreScanRecordPhotoSuggestionsTable;
  core_scan_record_photo_searches: CoreScanRecordPhotoSearchesTable;
  core_scan_photo_suggest_config: CoreScanPhotoSuggestConfigTable;
  core_scan_glance_config: CoreScanPhotoRankConfigTable;
  core_scan_inbox_items: CoreScanInboxItemsTable;
  core_scan_batches: CoreScanBatchesTable;
  core_scan_pictures_taken_back: { file_id: string; taken_back_at: Generated<Date> };
  core_scan_organize_plans: CoreScanOrganizePlansTable;
  core_scan_putaway_sessions: CoreScanPutawaySessionsTable;
  core_scan_barcode_cache: CoreScanBarcodeCacheTable;
  core_scan_decode_cache: CoreScanDecodeCacheTable;
  core_scan_eval_cases: CoreScanEvalCasesTable;
  core_scan_qr_rules: CoreScanQrRulesTable;
  core_scan_qr_rule_tallies: CoreScanQrRuleTalliesTable;
  core_scan_import_runs: CoreScanImportRunsTable;
  core_scan_identify_usage: CoreScanIdentifyUsageTable;
  core_scan_station_screens: CoreScanStationScreensTable;
  core_scan_station_moves: CoreScanStationMovesTable;
  core_scan_station_scans: CoreScanStationScansTable;
  core_scan_station_actions: CoreScanStationActionsTable;
  core_scan_model_facts: CoreScanModelFactsTable;
  core_scan_item_revisions: CoreScanItemRevisionsTable;
}

/** A scan row's fields before a rewrite replaced them (#6100, migrations/0044). */
export interface CoreScanItemRevisionsTable {
  id: Generated<string>;
  item_id: string;
  action: string;
  before: ColumnType<Record<string, unknown>, string, string>;
  created_at: Generated<Date>;
}

/** What the workspace learned about a model (#6013, migrations/0043). */
export interface CoreScanModelFactsTable {
  kind: string;
  model_key: string;
  field: string;
  value: ColumnType<unknown, string, string>;
  source: string;
  from_item_id: string | null;
  updated_at: ColumnType<Date, Date | undefined, Date | undefined>;
}

/** A Station's settings (#4640, migrations/0037). */
export interface CoreScanStationScreensTable {
  address: string;
  label: string;
  settings: ColumnType<unknown, string | undefined, string | undefined>;
  pin_hash: string | null;
  updated_at: ColumnType<Date, Date | undefined, Date | undefined>;
}

export interface CoreScanStationMovesTable {
  address: string;
  request_id: string;
  kind: string;
  entity_id: string;
  instance: string | null;
  op: string;
  delta: ColumnType<string, number, number>;
  qty: ColumnType<string | null, number | null, number | null>;
  note: string | null;
  undone_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  created_at: Generated<Date>;
}

/** A record action a Station ran, with its way back (#4640, migrations/0038). */
export interface CoreScanStationActionsTable {
  address: string;
  request_id: string;
  action_id: string;
  kind: string;
  entity_id: string;
  label: string;
  ok: boolean | null;
  undo: ColumnType<unknown, string | null, string | null>;
  undone_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  created_at: Generated<Date>;
}

export interface CoreScanStationScansTable {
  id: Generated<string>;
  address: string;
  code: string;
  created_at: Generated<Date>;
  taken_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
}

/** One bulk import, with everything needed to reverse it. An import can touch
 *  hundreds of rows at once and, with duplicate_policy=replace, OVERWRITE rows
 *  that were already there - so the before-state is recorded rather than lost,
 *  and "that import was wrong" has an answer that is not "restore a backup". */
export interface CoreScanImportRunsTable {
  id: Generated<string>;
  created_at: Generated<Date>;
  created_by_user_id: string | null;
  source_instance: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  source_label: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  item_count: ColumnType<number, number | undefined, number | undefined>;
  created_count: ColumnType<number, number | undefined, number | undefined>;
  replaced_count: ColumnType<number, number | undefined, number | undefined>;
  /** { created_item_ids, created_batch_ids, replaced: [{ id, before }] } */
  undo: ColumnType<
    Record<string, unknown>,
    Record<string, unknown> | undefined,
    Record<string, unknown> | undefined
  >;
  undone_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
}

/** Re-exported from the contract so this module cannot fall behind the
 *  vocabulary. It already had: this line used to omit "editor". */
export type OrgRole = OrgRoleName;

interface RequestWithTenant {
  tenant?: {
    org: { id: string; name: string; slug: string };
    role: OrgRole;
    db: unknown;
  };
  session?: { id: string; email: string; display_name: string; is_platform_admin?: boolean; title_pref?: string | null };
}

export function tenantDb(req: Request): Kysely<CoreScanDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-scan called without tenant context");
  return t.db as Kysely<CoreScanDB>;
}

export function tenantContext(req: Request) {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-scan called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(req: Request) {
  const s = (req as unknown as RequestWithTenant).session;
  if (!s) throw new Error("core-scan called without session");
  return s;
}

export function bearer(req: Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice("Bearer ".length);
  }
  return null;
}
