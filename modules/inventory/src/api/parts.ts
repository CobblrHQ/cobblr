import { deliverKeptEvents, keepEvent } from "@cobblr/platform-contract/event-outbox";
import { LOAN_KEY, loanActionRefusal } from "@cobblr/platform-contract/loan";
import { stockViews } from "./stock-shapes.js";
import { recordName } from "@cobblr/platform-contract/record-name";
import { logPartCreated } from "./part-created.js";
import { stockUnitRefusal } from "../stock-unit.js";
import { fieldCurrency, moneyCurrencyPaths } from "@cobblr/platform-contract/money";
// /parts — full CRUD plus the stock-adjust endpoint.
//
// Computed reads (assigned_qty, available_qty, low_stock) come from
// joining inventory_allocations + inventory_parts.min_qty at SELECT
// time. We do not denormalise stock totals; one source of truth is
// the row, and aggregations live in the read query.

import { heldInLines, placeNames, placePaths } from "@cobblr/platform-contract";
import { Router, type Request } from "express";
import { z } from "zod";
import { sql, type Kysely, type RawBuilder } from "kysely";
import { csvCell } from "@cobblr/platform-contract/csv";
import { ActionRefusal, daysUntilField, platform, stockDisclosureFromConfig, unreadableFieldsOf, type FilterPredicate } from "@cobblr/platform-contract";
import { asMeasure } from "@cobblr/platform-contract/measure";
import { moneyCellText, moneyStorageOf, roundMoneyAmount } from "@cobblr/platform-contract/money";
import { quantityNumber } from "@cobblr/platform-contract/quantity-number";
import { readsValues, refreshMeasureReadings } from "../measure-readings.js";
import { floorDelta } from "../stock-floor.js";
import { assetNumberSearch, exactNumberFirst, applyPartFilters, applyPartSearch, applyPartSort } from "./part-query.js";
import { suggestKindsFromPhoto } from "./suggest-kinds.js";
import { instanceOf, instanceQtyUnit, partKindOf, sessionUser, tenantContext, tenantDb, type InventoryDB } from "../db.js";
import { asyncHandler, badBody, requireCapability, requireRole } from "./util.js";
import { whileFiling } from "../type-turn.js";
import { routeUnknownToMetadata, refuseUnknownFields, coerceMetadata, FIT_PATTERNS } from "@cobblr/platform-contract/entity-metadata";
import { applyJsonbMerge } from "@cobblr/platform-contract/jsonb-merge";
import { castFieldValues } from "@cobblr/platform-contract/field-values";
import { disclosureHandler, fieldsShowStockSignal, latchInstanceStock } from "./disclosure.js";
import { computeReconcile } from "../reconcile.js";
import { type BatchRun, finishBatches, goneStockRefusal, isGone, arrivingLots, prepareBatches, withBatches, withBatchesIn } from "./action-handlers.js";
import { isLowStock, isOutOfStock, onHandCount, openUnitsFor, openUnitsSummary } from "../on-hand.js";
import { consumptionUnitOf } from "../consumption-unit.js";
import { costOnOwned, ownerOf } from "../owner.js";
import { attachHoldings, holdingsCtx, liftHoldingsToCards, releaseForDelete, spreadIdentity } from "./holdings.js";
import { annotateInstalled } from "./installed.js";
import { byName, nameAfter } from "@cobblr/platform-contract/name-order";
import { PartCreate, PartUpdate } from "./part-fields.js";

/** The count typed with an edit was refused, so none of the edit is saved. */
class CountRefused extends Error {}

export const partsRouter = Router({ mergeParams: true });

/** The pairing relationship that makes a record a UNIT of a model: the unit row
 *  is the source, the model is the target, both in the same instance. Distinct
 *  from "instance-of" (the CROSS-instance types→items link ParentConfig drives)
 *  on purpose — "how many spools of this filament type" and "how many serials of
 *  this laptop" are different questions and must not share a link.
 *  See docs/design-decisions/serialized-rollup-and-stock-adjust.md. */
const UNIT_OF = "unit-of";

/** The unit the kind's per-unit consumption is measured in, from its own
 *  field defs; null when it declares none. One rule with the detail panel
 *  that mints an open unit (consumption-unit.ts). */
async function consumptionUnitFor(req: Request): Promise<string | null> {
  const ctx = tenantContext(req);
  try {
    return consumptionUnitOf(await platform().entities.fieldsFor(ctx.org.id, partKindOf(req)));
  } catch {
    return null;
  }
}

/** The custom-field bag with each declared field in its declared type. A
 *  form's number input hands over text, and a bag stored as it arrived held
 *  "10" where the lot rule expected 10, so a restock from the shopping list
 *  dated nothing while the row promised a date (2026-09-13). The kind's own
 *  defs decide (@cobblr/platform-contract/field-values); a value that does
 *  not parse is kept as typed. */
async function typedFields(req: Request, bag: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!Object.keys(bag).length) return bag;
  const ctx = tenantContext(req);
  try {
    return castFieldValues(await platform().entities.fieldsFor(ctx.org.id, partKindOf(req)), bag);
  } catch {
    return bag;
  }
}

/** How many units each of these models has on file, and when the newest was
 *  paired. ONE query for the whole page (countByTargets aggregates), so this is
 *  safe to call from the list. A model with no units is absent from the map and
 *  reads as zero. */
async function unitCountsFor(
  req: Request,
  orgId: string,
  partIds: string[],
): Promise<Map<string, { count: number; latestCreatedAt: string }>> {
  if (partIds.length === 0) return new Map();
  try {
    const rows = await platform().pairings.countByTargets({
      orgId,
      targetKind: partKindOf(req),
      targetIds: partIds,
      relationshipKind: UNIT_OF,
    });
    return new Map(rows.map((r) => [r.targetId, { count: r.count, latestCreatedAt: r.latestCreatedAt }]));
  } catch (err) {
    // Advisory data. A model's units failing to count must never take the list
    // or the detail down with it — the page renders as it did before this
    // existed.
    console.error("[inventory] unit count failed:", (err as Error).message);
    return new Map();
  }
}

/** Sticky-stock latch guard, shared by every qty-bearing write path (create,
 *  PATCH, stock-adjust): the first time a NAMED instance takes a stock-shaped
 *  write, latch it to stock meta-side — so combine/scan see the fungible traits
 *  and the list shows the stock face even before anyone opens it. Skipped when
 *  the user has pinned the instance either way (override present) or it is
 *  already latched — both read for free off req.instanceConfig, so the happy
 *  path is one comparison and no write. The default "inventory" instance is
 *  always stock, never a latch target. */
async function maybeLatchStock(
  req: Request,
  orgId: string,
  fields: Parameters<typeof fieldsShowStockSignal>[0],
): Promise<void> {
  const instance = instanceOf(req);
  if (instance === "inventory") return;
  const cfg = (req as unknown as { instanceConfig?: Record<string, unknown> }).instanceConfig;
  // Nothing to latch when meta-side already answers: a person's toggle, the
  // bundle's declared faces, or an earlier latch.
  if (stockDisclosureFromConfig(cfg) !== null) return;
  if (fieldsShowStockSignal(fields)) await latchInstanceStock(orgId, instance);
}

// Stock-vs-catalog disclosure for this instance. Registered BEFORE the "/:id"
// routes so it isn't swallowed as a part id. Instance-scoped, so req.instance +
// req.instanceConfig (which carries the sticky override) are populated. See
// disclosure.ts + docs/design-decisions/one-record-substrate.md.
partsRouter.get("/disclosure", disclosureHandler);

// Which of the list's filters this table's records can use. A filter over a
// field no record fills (warranty, insured, a lifecycle) narrows nothing and
// reads as a question the person should have an answer to; seven of them
// stood above an empty shop at phone width. One aggregate, instance-scoped,
// before "/:id" so it is not read as a part id.
// AI-REACH: exempt — describes which list filters apply; the list itself is the read Cobb uses.
partsRouter.get(
  "/facets",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const row = await db
      .selectFrom("inventory_parts as p")
      .where("p.instance", "=", instanceOf(req))
      .select([
        sql<number>`count(*) filter (where not p.archived)::int`.as("total"),
        sql<boolean>`coalesce(bool_or(p.category_id is not null), false)`.as("category"),
        sql<boolean>`coalesce(bool_or(p.location_id is not null), false)`.as("location"),
        sql<boolean>`coalesce(bool_or(p.state <> 'active'), false)`.as("state"),
        sql<boolean>`coalesce(bool_or(coalesce(p.metadata->>'lifecycle', p.metadata->>'state') in ('sealed', 'built', 'parted-out')), false)`.as("lifecycle"),
        sql<boolean>`coalesce(bool_or(p.min_qty is not null and p.min_qty > 0), false)`.as("low_stock"),
        sql<boolean>`coalesce(bool_or(p.archived), false)`.as("archived"),
        sql<boolean>`coalesce(bool_or(p.warranty_expires is not null), false)`.as("warranty"),
        sql<boolean>`coalesce(bool_or(p.insured), false)`.as("insured"),
      ])
      .executeTakeFirstOrThrow();
    res.json(row);
  }),
);

/** The body of PATCH /:id/metadata — a partial custom-field bag to MERGE.
 *  Every key is a field name (same convention as the top-level hoisting on
 *  PATCH /:id), so there are no reserved words to collide with. */
const MetadataMerge = z.record(z.unknown());

const StockAdjust = z.object({
  delta: z.number(),
  reason: z.string().max(500).optional(),
  // Optional provenance for the consumption ledger — e.g. the per-unit panel
  // attributing a bound skein's withdrawal to a project ("allocation" + the
  // allocation id). Omitted for a plain +/- stepper tap.
  source_kind: z.string().max(80).optional(),
  source_id: z.string().max(120).optional(),
});

/** The required custom fields of the kind this request lists. */
async function requiredFieldsOf(req: Request): Promise<Array<{ name: string; label: string }>> {
  const inst = instanceOf(req);
  const kind = inst === "inventory" ? "inventory:part" : `${inst}:item`;
  return (await platform().entities.fieldsFor(tenantContext(req).org.id, kind))
    .filter((f) => f.required && f.type !== "computed")
    .map((f) => ({ name: f.name, label: f.display_label }));
}

/** The custom fields a stored value can fail to fit: a number, a date, a
 *  yes/no, a dropdown. Capture keeps what it read; these are what a list
 *  counts as "don't fit their field" for a person to fix. */
async function fitFieldsOf(req: Request): Promise<Array<{ name: string; label: string; type: string; choices: string[] | null }>> {
  const inst = instanceOf(req);
  const kind = inst === "inventory" ? "inventory:part" : `${inst}:item`;
  return (await platform().entities.fieldsFor(tenantContext(req).org.id, kind))
    // A list that learns is open: a value off it fits (#4516).
    .filter((f) => f.type === "number" || f.type === "measure" || f.type === "date" || f.type === "boolean" || (f.type === "text" && (f.choices?.length ?? 0) > 0 && f.learns !== true))
    .map((f) => ({ name: f.name, label: f.display_label, type: f.type, choices: f.choices ?? null }));
}

/** True for a record whose stored value in this field does not fit it, read
 *  by the same patterns the contract's fieldValueProblem uses. A JSON number,
 *  boolean or list is judged by its type and always fits here. */
function misfitSql(f: { name: string; type: string; choices: string[] | null }): RawBuilder<boolean> {
  const v = sql`p.metadata->${f.name}`;
  const t = sql`(p.metadata->>${f.name})`;
  const present = sql`jsonb_typeof(${v}) = 'string' and btrim(${t}) <> ''`;
  if (f.type === "number") return sql<boolean>`(${present} and not (${t} ~ ${FIT_PATTERNS.number}))`;
  // A measured value fits as a number, a measure, or text that reads as one
  // (its reading is beside it in p.measures, read fresh by the caller).
  if (f.type === "measure") {
    return sql<boolean>`(${present} and not (${t} ~ ${FIT_PATTERNS.number}) and not exists (
      select 1 from jsonb_array_elements(coalesce(p.measures, '[]'::jsonb)) r where r ->> 'field' = ${f.name}))`;
  }
  if (f.type === "date") return sql<boolean>`(${present} and not (${t} ~ ${FIT_PATTERNS.date}))`;
  if (f.type === "boolean") return sql<boolean>`(${present} and lower(btrim(${t})) <> all(${[...FIT_PATTERNS.yesNo]}::text[]))`;
  const listed = (f.choices ?? []).map((c) => c.trim().toLowerCase());
  return sql<boolean>`(${present} and lower(btrim(${t})) <> all(${listed}::text[]))`;
}

function doesntFitSql(fields: ReadonlyArray<{ name: string; type: string; choices: string[] | null }>): RawBuilder<boolean> {
  if (fields.length === 0) return sql<boolean>`false`;
  return sql<boolean>`(${sql.join(fields.map(misfitSql), sql` or `)})`;
}

/** True for a record with any of these fields empty in its metadata. */
function needsValueSql(names: readonly string[]): RawBuilder<boolean> {
  if (names.length === 0) return sql<boolean>`false`;
  return sql<boolean>`(${sql.join(names.map((n) => sql`coalesce(p.metadata->>${n}, '') = ''`), sql` or `)})`;
}

const Truthy = z.union([z.literal("1"), z.literal("true"), z.literal("0"), z.literal("false")]);
const isTruthy = (v: string | undefined): boolean => v === "1" || v === "true";

const ListQuery = z.object({
  search: z.string().optional(),
  /** The search word under the name every other list and the workspace
   *  search take. Unknown keys are dropped silently, so a `?q=` here listed
   *  EVERY part: a walk's "count only my parts" counted the whole workspace,
   *  seeded nothing, and its search for a word it meant to hold found none. */
  q: z.string().optional(),
  category_id: z.string().uuid().optional(),
  location_id: z.string().uuid().optional(),
  state: z.enum(["active", "draft", "needs_review"]).optional(),
  low_stock: Truthy.optional(),
  out_of_stock: Truthy.optional(),
  /** Leave out what has nothing on hand: everything of it installed in an
   *  asset or machine, or none left. Off by default: an installed part's row
   *  still has value (what you own, what you paid, where it went). */
  hide_unavailable: Truthy.optional(),
  /** Show archived rows. Default false — archived parts are hidden
   *  from the list. */
  show_archived: Truthy.optional(),
  /** Only archived rows. Overrides show_archived. */
  archived_only: Truthy.optional(),
  insured_only: Truthy.optional(),
  /** Only records with a required custom field still empty. A create may
   *  leave one empty (capture first); this is where they are found again. */
  needs_value: Truthy.optional(),
  /** Only records holding a value that does not fit its field (a word in a
   *  number field, a value not among a dropdown's choices). */
  doesnt_fit: Truthy.optional(),
  /** Warranty expires within N days. */
  warranty_expires_within_days: z.coerce.number().int().positive().max(3650).optional(),
  /** Lego-style lifecycle filter (backed by metadata.state).
   *  - "bulk"        → loose individual parts (no kit relationship)
   *  - "kit"         → kits still sealed / built (not parted out)
   *  - "parted-out"  → kits that have been disassembled
   *  See the Lego bundle's `state` field for the full vocabulary.
   *  Workspaces that don't use the Lego bundle just don't pass this. */
  lifecycle: z.enum(["bulk", "kit", "parted-out"]).optional(),
  /** "flat": one line per place, the spreadsheet view. Default: one card per
   *  thing with its places nested (holdings-and-units.md). */
  rows: z.enum(["nested", "flat"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  // Opaque cursor — base64 of {name,id} of the last row on the
  // previous page. Absent = first page.
  cursor: z.string().optional(),
  // A saved view's query, in the generic dialect the entity resolver speaks
  // (filter: D7 tag / native / D8 metadata equality; where: D10 comparisons;
  // sort: `["-expires_on","name"]`). The list page renders a view through
  // THIS route, and for a long time only group_by and visible_fields reached
  // it, so "Use it or lose it" stayed alphabetical and a Built chip filtered
  // nothing (#2772, #2422). Compiled by the one shared part-query.ts.
  filter: z
    .string()
    .transform((s, ctx) => {
      try {
        const v: unknown = JSON.parse(s);
        if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
      } catch {
        /* fall through */
      }
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "filter must be a JSON object" });
      return z.NEVER;
    })
    .optional(),
  where: z
    .string()
    .transform((s, ctx) => {
      try {
        const v: unknown = JSON.parse(s);
        if (Array.isArray(v)) return v as FilterPredicate[];
      } catch {
        /* fall through */
      }
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "where must be a JSON array" });
      return z.NEVER;
    })
    .optional(),
  sort: z
    .string()
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean))
    .optional(),
}).transform((d) => ({ ...d, search: d.search ?? d.q }));

function encodeCursor(name: string, id: string): string {
  return Buffer.from(JSON.stringify({ name, id })).toString("base64url");
}
/** Under a view's own sort the page boundary is a row count, not a key. */
function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset })).toString("base64url");
}
function decodeCursor(c: string): { name?: string; id?: string; offset?: number } | null {
  try {
    // b64-lenient-ok: a list cursor only says where the next page starts; every spelling of it is the same place.
    const o = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (typeof o?.name === "string" && typeof o?.id === "string") return o;
    if (typeof o?.offset === "number" && o.offset >= 0) return { offset: o.offset };
  } catch {
    /* malformed cursor — treat as no cursor */
  }
  return null;
}

const listSelect = (db: ReturnType<typeof tenantDb>) =>
  db
    .selectFrom("inventory_parts as p")
    .leftJoin("inventory_categories as c", "c.id", "p.category_id")
    .select((eb) => [
      "p.id",
      "p.name",
      "p.description",
      "p.qty",
      "p.unit",
      "p.cost",
      "p.min_qty",
      "p.instance",
      "p.stock_revision",
      "p.manufacturer",
      "p.supplier_url",
      "p.image_path",
      "p.notes",
      "p.state",
      "p.metadata",
      // The assortment signal. A list is where "a full bin looks empty" does
      // the most damage, so the row needs to know the 0 in `qty` is not the
      // whole story. See docs/design-decisions/assorted-contents.md.
      "p.approximate_qty",
      "p.estimated_at",
      "p.created_at",
      "p.updated_at",
      "p.category_id",
      "c.name as category_name",
      "p.location_id",
      "p.asset_id",
      "p.serial_number",
      "p.model_number",
      "p.warranty_expires",
      "p.lifetime_warranty",
      "p.warranty_details",
      "p.insured",
      "p.archived",
      "p.owner_name",
      // Aggregated reserved quantity from active allocations.
      eb
        .selectFrom("inventory_allocations as a")
        .select(sql<string>`coalesce(sum(a.qty), 0)`.as("v"))
        .whereRef("a.part_id", "=", "p.id")
        .where("a.status", "=", "reserved")
        .as("assigned_qty"),
    ]);

async function matchingParts(req: Request, filter: z.output<typeof ListQuery>, today: string, unapplied: FilterPredicate[]) {
  let query = applyPartFilters(listSelect(tenantDb(req)), { filter: filter.filter, where: filter.where, today }, { table: "p", unapplied });
  query = applyPartSearch(query, filter.search, { table: "p", unreadable: unreadableFieldsOf(req) });
  if (isTruthy(filter.out_of_stock)) query = query.where("p.min_qty", "is", null).where("p.approximate_qty", "is", null);
  if (filter.category_id) query = query.where("p.category_id", "=", filter.category_id);
  if (filter.location_id) query = query.where("p.location_id", "=", filter.location_id);
  if (filter.state) query = query.where("p.state", "=", filter.state);
  if (filter.lifecycle === "bulk") {
    // Match either the new `lifecycle` field (Lego bundle v0.3+) or
    // a missing field (default = loose). The legacy `state` key is
    // accepted for backwards compat on workspaces that haven't
    // re-installed the bundle.
    query = query.where(
      sql<boolean>`coalesce(p.metadata->>'lifecycle', p.metadata->>'state', 'loose') in ('loose', 'bulk', 'spare')`,
    );
  } else if (filter.lifecycle === "kit") {
    query = query.where(
      sql<boolean>`coalesce(p.metadata->>'lifecycle', p.metadata->>'state') in ('sealed', 'built')`,
    );
  } else if (filter.lifecycle === "parted-out") {
    query = query.where(
      sql<boolean>`coalesce(p.metadata->>'lifecycle', p.metadata->>'state') = 'parted-out'`,
    );
  }

  // Archived defaults to hidden. archived_only takes precedence;
  // otherwise show_archived widens the result set.
  if (isTruthy(filter.archived_only)) {
    query = query.where("p.archived", "=", true);
  } else if (!isTruthy(filter.show_archived)) {
    query = query.where("p.archived", "=", false);
  }
  if (isTruthy(filter.insured_only)) {
    query = query.where("p.insured", "=", true);
  }
  if (isTruthy(filter.needs_value)) {
    query = query.where(needsValueSql((await requiredFieldsOf(req)).map((f) => f.name)));
  }
  if (isTruthy(filter.doesnt_fit)) {
    query = query.where(doesntFitSql(await fitFieldsOf(req)));
  }
  if (filter.warranty_expires_within_days) {
    const days = filter.warranty_expires_within_days;
    query = query.where(
      sql<boolean>`p.warranty_expires is not null and p.warranty_expires <= (current_date + ${days} * interval '1 day')`,
    );
  }

  return { query };
}

// AI-REACH: exempt — dashboard-only aggregate; Cobb reads the stock records.
partsRouter.get("/dashboard", asyncHandler(async (req, res) => {
  const db = tenantDb(req);
  const instance = instanceOf(req);
  const total = await db.selectFrom("inventory_parts")
    .select(sql<number>`count(*)::int`.as("total"))
    .where("instance", "=", instance).where("archived", "=", false).executeTakeFirstOrThrow();
  const candidates = await listSelect(db).where("p.instance", "=", instance)
    .where("p.archived", "=", false).where("p.min_qty", "is not", null)
    .where("p.approximate_qty", "is", null).execute();
  const units = await openUnitsFor(db, candidates.map((p) => p.id));
  const low = candidates.filter((p) => isLowStock({
    onHand: onHandCount(Number(p.qty), units.get(p.id) ?? []),
    assigned: Number(p.assigned_qty ?? 0), minQty: Number(p.min_qty),
  })).length;
  // "Low" can only be said of a part that has a minimum: how many do, so the
  // dashboard never claims "all stocked" about parts it cannot judge.
  const withMinimum = await db.selectFrom("inventory_parts")
    .select(sql<number>`count(*)::int`.as("n"))
    .where("instance", "=", instance).where("archived", "=", false).where("min_qty", "is not", null).executeTakeFirstOrThrow();
  // Nothing on the shelf is not "stocked" whether or not a minimum was set.
  const empty = await listSelect(db).where("p.instance", "=", instance)
    .where("p.archived", "=", false).where("p.min_qty", "is", null)
    .where("p.approximate_qty", "is", null).execute();
  const emptyUnits = await openUnitsFor(db, empty.map((p) => p.id));
  const out = empty.filter((p) => isOutOfStock({ onHand: onHandCount(Number(p.qty), emptyUnits.get(p.id) ?? []), assigned: Number(p.assigned_qty ?? 0), minQty: null })).length;
  // What the stock cost: each part's cost times what is on hand, for the parts that have a cost (#8791).
  // One sum per currency, never one sum of all: 5,000 JPY beside 20 USD is not 5,020 of anything.
  const orgId = tenantContext(req).org.id;
  const currency = await platform().money.currency(orgId);
  const partCurrency = sql<string>`upper(coalesce(${sql.join(moneyCurrencyPaths("cost").map((path) => sql`nullif(metadata #>> ${path}::text[], '')`))}, ${currency}))`;
  const worth = await db.selectFrom("inventory_parts")
    .select([partCurrency.as("currency"), sql<string>`sum(cost * qty)::text`.as("sum")])
    .where("instance", "=", instance).where("archived", "=", false).where("cost", "is not", null).where("owner_name", "is", null).where(sql<boolean>`qty > 0`)
    // By position: the expression binds values, so a second copy of it would be other parameters and Postgres reads it as another expression.
    .groupBy(sql`1`).execute();
  const day = await platform().accounts.dayFor(sessionUser(req).id, { said: req.query.today });
  const stock = worth.length ? await platform().money.total(orgId, worth.map((w) => ({ value: { amount: Number(w.sum), currency: /^[A-Z]{3}$/.test(w.currency) ? w.currency : currency }, day })), currency) : null;
  res.json({ total: total.total, low, out, with_minimum: withMinimum.n, stock_value: stock === null ? null : roundMoneyAmount(stock.amount, currency), stock_value_excluded: stock?.excluded ?? {}, currency });
}));

partsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) return badBody(res, q.error);
    const filter = q.data;
    const db = tenantDb(req);

    // A search, sort or comparison that reads values reads them fresh: a part
    // edited since its values were last read is read again first (one index
    // probe when nothing is stale).
    if (readsValues(filter)) await refreshMeasureReadings(db, { instance: req.query.all_instances === "1" ? undefined : instanceOf(req) });
    // A view's own query, first, so its predicates AND with the page's.
    // The reader's day: what a view's "today" compares against (a "Ready to
    // drink" window), and the warranty countdown below. Their client's day
    // when it sent one, else what the platform knows of them.
    const today = await platform().accounts.dayFor(sessionUser(req).id, { said: req.query.today });
    const unapplied: FilterPredicate[] = [];
    let { query } = await matchingParts(req, filter, today, unapplied);
    // Ordering. A view's sort orders by whatever it names (a metadata date,
    // a native column) with id as the tiebreaker; without one the list keeps
    // its (name, id) keyset order, which the cursor below depends on.
    const viewSorted = (filter.sort?.length ?? 0) > 0;
    query = exactNumberFirst(query, filter.search, "p");
    query = viewSorted
      ? applyPartSort(query, filter.sort, { table: "p" }).orderBy("p.id")
      : query.orderBy(byName("p.name")).orderBy("p.id");
    // Scope to the request's instance (default "inventory" on legacy
    // /modules/inventory/parts; the instance slug on /instances/:n/items).
    // ?all_instances=1 reads the WHOLE stash across instances — the
    // cross-module consumers (a design's Materials picker, pattern→stash
    // matching) need yarn that lives in a "yarn" instance, hooks in
    // "hooks", etc. Read-only widening; writes stay instance-scoped.
    if (req.query.all_instances !== "1") {
      query = query.where("p.instance", "=", instanceOf(req));
    }

    // Cursor: keyset pagination on the (name, id) ordering; under a view's
    // own sort the keyset is meaningless, so the cursor carries an offset.
    let viewOffset = 0;
    if (filter.cursor) {
      const c = decodeCursor(filter.cursor);
      if (c && viewSorted) {
        viewOffset = c.offset ?? 0;
        query = query.offset(viewOffset);
      } else if (c && c.name !== undefined && c.id !== undefined) {
        const asset = assetNumberSearch(filter.search ?? "");
        query = query.where(asset?.leads
          ? sql<boolean>`p.asset_id is distinct from ${asset.n} and (exists (select 1 from inventory_parts previous where previous.id = ${String(c.id)} and previous.asset_id = ${asset.n}) or ${nameAfter("p.name", "p.id", String(c.name), String(c.id))})`
          : nameAfter("p.name", "p.id", String(c.name), String(c.id)));
      }
    }

    const lowStockOnly =
      filter.low_stock === "1" || filter.low_stock === "true";
    const outOnly = isTruthy(filter.out_of_stock);

    const hideUnavailable = filter.hide_unavailable === "1" || filter.hide_unavailable === "true";
    // How many records match, said on the first page: 12,200 parts read
    // "load more (100 shown)" and nobody could learn how many there were
    // (#8657). Only where the query is the whole answer: low stock and hide
    // unavailable are judged after it, so their pages carry no count.
    const matching = !filter.cursor && !lowStockOnly && !outOnly && !hideUnavailable
      ? Number((await query.clearSelect().clearOrderBy().select(sql<string>`count(*)`.as("n")).executeTakeFirst())?.n ?? 0)
      : undefined;
    for (;;) {
      const rows = await query.limit(filter.limit + 1).execute();
      const hasMore = rows.length > filter.limit;
      const pageRows = rows.slice(0, filter.limit);

      // A model tracked unit by unit keeps its opened skeins as child records;
      // the count face alone read "0 yarn" over 160 m on the needles (on-hand.ts).
      const openUnits = await openUnitsFor(db, pageRows.map((r) => r.id));
      // What is left in an open unit is measured in the kind's consumption
      // unit (metres off a skein), never the count's (consumption-unit.ts).
      const remainderUnit = openUnits.size ? await consumptionUnitFor(req) : null;
      const toItem = (r: (typeof rows)[number], openUnits: Awaited<ReturnType<typeof openUnitsFor>>, remainderUnit: string | null) => {
        const qty = Number(r.qty);
        const assigned = Number(r.assigned_qty ?? 0);
        const minQty = r.min_qty != null ? Number(r.min_qty) : null;
        const available = qty - assigned;
        const open = openUnitsSummary(openUnits.get(r.id), remainderUnit);
        const onHand = onHandCount(qty, open?.remaining ?? []);
        // Calendar days until the warranty ends, the one countdown (day.ts):
        // null when there is no warranty date. It took the ceiling of an
        // instant, so it changed its answer in the evening (#3641).
        const warranty_days_until = daysUntilField(r.warranty_expires, today);
        const approximate = r.approximate_qty == null ? null : Number(r.approximate_qty);
        return {
          ...r,
          qty,
          cost: r.cost == null ? null : Number(r.cost),
          min_qty: minQty,
          approximate_qty: approximate,
          assigned_qty: assigned,
          available_qty: available,
          on_hand: onHand,
          open_units: open,
          // An estimate is never low stock: its `qty` is 0 because nobody counted,
          // not because the bin is empty, so comparing it to a minimum would put a
          // reorder warning on a bin holding fifty of the thing. Compared on what
          // is on hand, so an open skein with plenty left is not "out".
          low_stock: isLowStock({ onHand, assigned, minQty, approximate }),
          warranty_days_until,
          location_name: null as string | null,
        };
      };
      const items = pageRows.map((r) => toItem(r, openUnits, remainderUnit));
      let filtered = lowStockOnly
        ? items.filter((p) => p.low_stock)
        : outOnly
          ? items.filter((p) => isOutOfStock({ onHand: p.on_hand, assigned: p.assigned_qty, minQty: p.min_qty, approximate: p.approximate_qty }))
          : items;
      const cursorRow = pageRows[pageRows.length - 1];

      // One card per thing (docs/design-decisions/holdings-and-units.md): a
      // place's row stands in for its card, so a search or a low filter that
      // catches one ambulance finds the card, and the card carries its rows
      // below. `rows=flat` (the spreadsheet view) and a one-location filter keep
      // a line per place, which is what those views are for.
      const nest = filter.rows !== "flat" && !filter.location_id;
      if (nest) {
        filtered = await liftHoldingsToCards(holdingsCtx(req), filtered, async (ids) => {
          const cards = await listSelect(db).where("p.id", "in", ids).where("p.instance", "=", instanceOf(req)).execute();
          const ou = await openUnitsFor(db, cards.map((c) => c.id));
          const ru = ou.size ? await consumptionUnitFor(req) : null;
          return cards.map((c) => toItem(c, ou, ru));
        });
      }

      // Cross-module read for the location name: go through the
      // resolver (no direct table read) per module-layers.md.
      const ctx = tenantContext(req);
      const locationIds = Array.from(
        new Set(
          filtered
            .map((p) => p.location_id)
            .filter((id): id is string => !!id),
        ),
      );
      if (locationIds.length > 0) {
        const resolved = await platform().entities.lookupMany(
          ctx.org.id,
          locationIds.map((id) => ({ kind: "core-locations:location", id })),
        );
        const byId = new Map(resolved.map((r) => [r.id, r.title]));
        for (const p of filtered) {
          if (p.location_id) p.location_name = byId.get(p.location_id) ?? null;
        }
      }
      // A thing inside another thing (a Backpack) has no place of its own: the
      // Location column says what it is in, and where that is.
      for (const [id, line] of await heldInLines(ctx.org.id, "inventory:part", filtered)) {
        const p = filtered.find((x) => x.id === id);
        if (p) p.location_name = line;
      }

      // Catalog-image fallback: for parts that don't carry their own
      // image_path, walk the `matches → core-catalogs:entry` pairing
      // and use the matched entry's image_path. One batched pairings
      // lookup + one batched lookupMany — no N+1.
      // Skip parts whose identity is a colour SWATCH (a valid colour hex, e.g. a
      // yarn's colourway): a generic catalog photo would suppress the swatch the
      // user wants (the thumbnail prefers a photo over a colour).
      const hasColorSwatch = (p: { metadata?: unknown }) =>
        /^#[0-9a-fA-F]{3,8}$/.test(String((p.metadata as Record<string, unknown> | null | undefined)?.color ?? "").trim());
      const partsNeedingImage = filtered
        .filter((p) => !p.image_path && !hasColorSwatch(p))
        .map((p) => p.id);
      if (partsNeedingImage.length > 0) {
        const pairs = await platform().pairings.findBySources({
          orgId: ctx.org.id,
          sourceKind: "inventory:part",
          sourceIds: partsNeedingImage,
          targetKind: "core-catalogs:entry",
          relationshipKind: "matches",
        });
        if (pairs.length > 0) {
          // Some parts may have multiple matches (e.g. matched in two
          // different catalogs). Keep the first one — order is undefined
          // but stable per call.
          const targetByPart = new Map<string, string>();
          for (const p of pairs) {
            if (!targetByPart.has(p.sourceId)) {
              targetByPart.set(p.sourceId, p.targetId);
            }
          }
          const entries = await platform().entities.lookupMany(
            ctx.org.id,
            Array.from(new Set(targetByPart.values())).map((id) => ({
              kind: "core-catalogs:entry",
              id,
            })),
          );
          const imageByEntryId = new Map<string, string>();
          for (const e of entries) {
            if (e.image_path) imageByEntryId.set(e.id, e.image_path);
          }
          for (const p of filtered) {
            if (p.image_path) continue;
            const targetId = targetByPart.get(p.id);
            if (!targetId) continue;
            const img = imageByEntryId.get(targetId);
            if (img) p.image_path = img;
          }
        }
      }

      // Units on file, for the whole page in ONE query — bolted onto the batched
      // enrichment above (location names, catalog images) rather than resolved per
      // row. `items` here is what the parts list renders, so a per-row count would
      // be an N+1 on the hottest read in the module.
      const stocks = await stockViews(db, filtered);
      const unitCounts = await unitCountsFor(req, ctx.org.id, filtered.map((p) => p.id));
      const withUnits = filtered.map((p) => ({ ...p, stock: stocks.get(p.id), stock_used: stocks.get(p.id)?.used ?? 0, units_count: unitCounts.get(p.id)?.count ?? 0 }));
      const withHoldings = nest ? await attachHoldings(holdingsCtx(req), withUnits) : withUnits;
      // What of each is installed in an asset or machine, and what is spare: the
      // row says "0 spare · 1 installed in Gaming PC" and Hide unavailable reads it.
      const annotated = await annotateInstalled(ctx.org.id, withHoldings);
      const withRows = hideUnavailable ? annotated.filter((p) => p.spare_qty > 0) : annotated;

      const last = cursorRow;
      const next_cursor = !hasMore || !last
        ? null
        : viewSorted
          ? encodeOffsetCursor(viewOffset + pageRows.length)
          : encodeCursor(last.name, last.id);

      // This route is a SECOND read path over the same rows the generic entity
      // resolver serves, and only that one post-processed. So a relation or
      // member field printed its raw uuid here while reading correctly through
      // /entities/:kind. One helper, applied at both, until the two queries are
      // collapsed into one.
      const labelled = await platform().entities.withFieldLabels(
        ctx.org.id,
        // Field defs are keyed by the kind the caller asked for: a non-default
        // instance carries its own defs under `<instance>:item`.
        instanceOf(req) === "inventory" ? "inventory:part" : `${instanceOf(req)}:item`,
        withRows,
      );

      // Computed stock filters may leave a whole raw page empty. Advance
      // by the raw boundary, so neither an empty page nor lifted holdings
      // can hide the rest of the inventory.
      if (labelled.length === 0 && next_cursor && last) {
        if (viewSorted) {
          viewOffset += pageRows.length;
          query = query.offset(viewOffset);
        } else {
          query = query.where(sql<boolean>`(p.name, p.id) > (${last.name}, ${last.id})`);
        }
        continue;
      }
      res.json({ items: labelled, next_cursor, ...(matching !== undefined ? { matching } : {}), ...(unapplied.length ? { unapplied } : {}) });
      return;
    }
  }),
);

// CSV export — same shape as the list query (search + filters), but
// returns every matching row (no pagination) as text/csv. Headers
// match the importer's synonyms so the export round-trips.
// How many of this list's records still need a value in a required field,
// and which fields those are: the count beside the list's filter.
partsRouter.get(
  "/needs-value",
  asyncHandler(async (req, res) => {
    const required = await requiredFieldsOf(req);
    if (required.length === 0) {
      res.json({ count: 0, fields: [] });
      return;
    }
    const row = await tenantDb(req)
      .selectFrom("inventory_parts as p")
      .select(sql<number>`count(*)::int`.as("n"))
      .where("p.instance", "=", instanceOf(req))
      .where("p.archived", "=", false)
      .where(needsValueSql(required.map((f) => f.name)))
      .executeTakeFirst();
    res.json({ count: row?.n ?? 0, fields: required.map((f) => f.label) });
  }),
);

// How many of this list's records hold a value that does not fit its field,
// field by field: the count beside the list's filter.
partsRouter.get(
  "/doesnt-fit",
  asyncHandler(async (req, res) => {
    const fields = await fitFieldsOf(req);
    if (fields.length === 0) {
      res.json({ count: 0, fields: [] });
      return;
    }
    const db = tenantDb(req);
    if (fields.some((f) => f.type === "measure")) await refreshMeasureReadings(db, { instance: instanceOf(req) });
    const base = () => db.selectFrom("inventory_parts as p").select(sql<number>`count(*)::int`.as("n")).where("p.instance", "=", instanceOf(req)).where("p.archived", "=", false);
    const total = await base().where(doesntFitSql(fields)).executeTakeFirst();
    const perField: Array<{ label: string; count: number }> = [];
    for (const f of fields) {
      const r = await base().where(misfitSql(f)).executeTakeFirst();
      if ((r?.n ?? 0) > 0) perField.push({ label: f.label, count: r!.n });
    }
    res.json({ count: total?.n ?? 0, fields: perField });
  }),
);

partsRouter.get(
  "/export.csv",
  asyncHandler(async (req, res) => {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) return badBody(res, q.error);
    const filter = q.data;
    const db = tenantDb(req);

    if (readsValues(filter)) await refreshMeasureReadings(db, { instance: instanceOf(req) });
    const today = await platform().accounts.dayFor(sessionUser(req).id, { said: req.query.today });
    const unapplied: FilterPredicate[] = [];
    const { query: matching } = await matchingParts(req, filter, today, unapplied);
    const query = matching
      .select("p.assigned_to")
      .where("p.instance", "=", instanceOf(req));
    if (unapplied.length) {
      res.status(422).json({ error: { code: "unapplied_filter", message: "Some filters could not be applied. Change them before exporting." } });
      return;
    }
    let rows = await applyPartSort(query, filter.sort ?? ["asset_id"], { table: "p" }).orderBy("p.id").execute();
    if (isTruthy(filter.low_stock)) {
      const openUnits = await openUnitsFor(db, rows.map(row => row.id));
      rows = rows.filter(row => isLowStock({
        onHand: onHandCount(Number(row.qty), openUnits.get(row.id) ?? []),
        assigned: Number(row.assigned_qty ?? 0),
        minQty: row.min_qty == null ? null : Number(row.min_qty),
        approximate: row.approximate_qty == null ? null : Number(row.approximate_qty),
      }));
    }
    if (isTruthy(filter.hide_unavailable)) {
      const annotated = await annotateInstalled(tenantContext(req).org.id, rows.map(row => ({
        id: row.id, qty: Number(row.qty),
        approximate_qty: row.approximate_qty == null ? null : Number(row.approximate_qty),
      })));
      const available = new Set(annotated.filter(row => row.spare_qty > 0).map(row => row.id));
      rows = rows.filter(row => available.has(row.id));
    }

    // Where each row is, by name: its place, or what it is inside ("Backpack,
    // in Desk drawer"), the same line the list and the record show.
    const where = await placeNames(tenantContext(req).org.id, "inventory:part", rows);
    // A place is written whole, so the file can come back to the right cabinet's Drawer 21.
    const paths = rows.some((r) => r.location_id) ? await placePaths(tenantContext(req).org.id) : new Map<string, string>();
    const whereWhole = (r: { id: string; location_id: string | null }) => {
      const line = where.get(r.id) ?? "";
      const path = r.location_id ? paths.get(r.location_id) : undefined;
      return path && (path === line || path.endsWith(` / ${line}`)) ? path : line;
    };

    // The table's OWN columns come after the module's. A bundle's fields
    // (author, isbn, reading status on a bookshelf; expiry and storage on a
    // groceries list) live in metadata, and an export that stopped at the
    // native columns shipped a bookshelf without its authors (2026-09-12).
    // Headers are the field names, which is what the importer maps back, so
    // the file round-trips. Relation and member fields print their label,
    // the same way the table does, through the one helper both read paths
    // share.
    const exportCtx = tenantContext(req);
    const exportKind = instanceOf(req) === "inventory" ? "inventory:part" : `${instanceOf(req)}:item`;
    const ownFields = await platform().entities.fieldsFor(exportCtx.org.id, exportKind);
    const labelled = await platform().entities.withFieldLabels(exportCtx.org.id, exportKind, rows);
    const ownCell = (row: Record<string, unknown>, f: { name: string; type: string; unit?: string | null; field_role?: string | null }): string => {
      if (f.type === "relation" || f.type === "member") {
        const label = row[`${f.name}_label`];
        if (typeof label === "string") return label;
      }
      const v = (row.metadata as Record<string, unknown> | null)?.[f.name];
      if (v == null) return "";
      // Money as a spreadsheet keeps it ("4300.00", "12 EUR"), which imports back the same.
      const money = moneyStorageOf(f);
      if (money) {
        const text = moneyCellText(v, money);
        if (text !== null) return text;
      }
      // A measured value exports as it was typed ("4k7"), which imports back
      // to the same value.
      if (f.type === "measure") {
        const m = asMeasure(v);
        if (m) return m.text;
      }
      if (Array.isArray(v)) return v.map((x) => String(x)).join("; ");
      if (typeof v === "object") return JSON.stringify(v);
      return String(v);
    };

    const headers = [
      "asset_id",
      "name",
      "description",
      "qty",
      "approximate_qty",
      "unit",
      "cost",
      "min_qty",
      "manufacturer",
      "serial_number",
      "model_number",
      "assigned_to",
      "supplier_url",
      // Where a scan looks for the product's code, written back by the
      // importer's barcode column. A table with its own barcode field writes
      // it once, as that field.
      ...(ownFields.some((f) => f.name === "barcode") ? [] : ["barcode"]),
      "warranty_expires",
      "lifetime_warranty",
      "warranty_details",
      "insured",
      "archived",
      "state",
      "category",
      "location",
      "notes",
      "created_at",
      ...ownFields.map((f) => f.name),
    ];

    // A field this reader may not read (a field read scope) is neither a
    // column nor a value: a download leaves the product and cannot be taken
    // back. The table and the list already drop it; this writer reads the
    // rows itself, so it asks the platform which to drop.
    const hidden = await platform().entities.hiddenFields(exportCtx.org.id, exportKind, { userId: sessionUser(req).id, role: exportCtx.role });
    const COLUMN_FIELD: Record<string, string> = { category: "category_id", location: "location_id" };
    const keep = headers.map((h) => !hidden.has(h) && !hidden.has(COLUMN_FIELD[h] ?? h));
    const kept = <T,>(cells: T[]) => cells.filter((_, i) => keep[i]);

    await platform().recordAccess.logExport(exportCtx.org.id, rows.map((r) => ({ kind: exportKind, id: r.id })), { how: "Spreadsheet" });
    const lines: string[] = [kept(headers).map(csvCell).join(",")];
    for (const r of labelled) {
      const cells = [
        r.asset_id != null ? String(r.asset_id) : "",
        r.name,
        r.description ?? "",
        // A count as a number, not the column's nine decimals: "36", not "36.000000000" (#8791).
        quantityNumber(Number(r.qty)),
        r.approximate_qty ?? "",
        r.unit,
        r.cost ?? "",
        r.min_qty ?? "",
        r.manufacturer ?? "",
        r.serial_number ?? "",
        r.model_number ?? "",
        r.assigned_to ?? "",
        r.supplier_url ?? "",
        ...(ownFields.some((f) => f.name === "barcode") ? [] : [String((r.metadata as Record<string, unknown> | null)?.barcode ?? "")]),
        r.warranty_expires ?? "",
        r.lifetime_warranty ? "true" : "false",
        r.warranty_details ?? "",
        r.insured ? "true" : "false",
        r.archived ? "true" : "false",
        r.state,
        r.category_name ?? "",
        whereWhole(r),
        r.notes ?? "",
        new Date(r.created_at).toISOString(),
        ...ownFields.map((f) => ownCell(r as Record<string, unknown>, f)),
      ];
      lines.push(kept(cells).map(csvCell).join(","));
    }
    // UTC-DAY OK: the CSV filename's stamp, not a claim about anybody's calendar.
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="inventory-${date}.csv"`,
    );
    res.send(lines.join("\n") + "\n");
  }),
);

partsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const row = await db
      .selectFrom("inventory_parts")
      .selectAll()
      .where("id", "=", id)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "part not found" } });
      return;
    }
    // The individual face's number. `units_count` is DERIVED (count of unit-of
    // pairings), never stored — the model's own qty stays the count face's
    // number, and the two disagreeing is information the client surfaces rather
    // than a drift to reconcile silently. See one-record-substrate.md.
    const units = await unitCountsFor(req, tenantContext(req).org.id, [row.id]);
    const u = units.get(row.id);
    const unitsCount = u?.count ?? 0;
    const unitsLatestAt = u?.latestCreatedAt ?? null;
    // Derived from the SAME numbers the response carries — never re-queried, or
    // the card could disagree with the figures printed beside it. Null for the
    // common cases (no units, or the numbers agree), so a plain part pays one
    // comparison. Detail only: the list shows the passive chip, which it can
    // compute from qty + units_count itself, and a question belongs where you
    // can answer it.
    const meta = coerceMetadata((row as { metadata?: unknown }).metadata);
    const reconcile = computeReconcile({
      qty: Number(row.qty),
      unitsCount,
      unitsLatestAt,
      dismissedRaw: meta.reconcile_dismissed,
    });
    const openRows = (await openUnitsFor(db, [row.id])).get(row.id);
    const open = openUnitsSummary(openRows, openRows?.length ? await consumptionUnitFor(req) : null);
    // The one helper both read paths share (withFieldLabels): the labels a
    // relation or member field prints, and the served title of a titled
    // work beside its stored name (#3061), the same as the list and the
    // generic door. A person opening a book saw the stored name where the
    // table beside it showed their format.
    const [labelledRow] = await platform().entities.withFieldLabels(
      tenantContext(req).org.id,
      instanceOf(req) === "inventory" ? "inventory:part" : `${instanceOf(req)}:item`,
      [row as unknown as Record<string, unknown>],
    );
    res.json({
      ...(labelledRow ?? row),
      units_count: unitsCount,
      units_latest_at: unitsLatestAt,
      reconcile,
      on_hand: onHandCount(Number(row.qty), open?.remaining ?? []),
      open_units: open,
    });
  }),
);

// The UNITS of a model — the individual records paired to it via unit-of. A unit
// IS a part (same instance), so each is returned with the fields the units panel
// shows and links to its own detail. Newest first, so a just-added serial is at
// the top. See docs/design-decisions/within-instance-units.md.
partsRouter.get(
  "/:id/units",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const kind = partKindOf(req);
    const pairs = await platform().pairings.findByTargets({
      orgId: tenantContext(req).org.id,
      sourceKind: kind,
      targetKind: kind,
      targetIds: [id],
      relationshipKind: UNIT_OF,
    });
    const unitIds = pairs.map((p) => p.sourceId);
    if (unitIds.length === 0) {
      res.json({ items: [] });
      return;
    }
    const rows = await tenantDb(req)
      .selectFrom("inventory_parts")
      .select(["id", "name", "qty", "serial_number", "assigned_to", "location_id", "image_path", "created_at"])
      .where("id", "in", unitIds)
      .where("instance", "=", instanceOf(req))
      .orderBy("created_at", "desc")
      .execute();
    res.json({ items: rows });
  }),
);

/** Mint a UNIT of a model: a child part in the SAME instance, paired unit-of,
 *  qty 1. The route's POST /:id/units and inventory:add-unit. */
export async function mintUnit(
  db: Kysely<InventoryDB>,
  orgId: string,
  userId: string | null,
  model: { id: string; name: string; instance: string; kind: string; qtyUnit: string | null },
  input: { serial_number?: string; name?: string },
) {
    const serial = input.serial_number?.trim() || null;
    // Default a unit's name from its model + serial, so a bare "add a serial"
    // yields "ThinkPad X1 · SN-014" rather than an untitled row.
    const name = input.name?.trim() || (serial ? `${model.name} · ${serial}` : model.name);

    // check-then-insert: the only key is the spoolman link, which this insert never sets
    const unit = await platform().activity.transaction(orgId, db, async (trx, log) => {
      const made = await trx
        .insertInto("inventory_parts")
        .values({
          instance: model.instance,
          name,
          qty: "1",
          unit: model.qtyUnit ?? "each",
          serial_number: serial,
          ...(await ownerOf(trx, model.id)),
          metadata: {},
        })
        .returning(["id", "name", "qty", "serial_number", "created_at"])
        .executeTakeFirstOrThrow();
      await log({
        orgId: orgId,
        userId: userId,
        action: "unit_added",
        ref: { module: "inventory", entityType: "part", entityId: model.id },
        diff: { unit_id: made.id, serial },
      });
      await keepEvent(trx, `inventory:${made.id}`, "inventory.part.created", { orgId, partId: made.id });
      return made;
    });

    await platform().pairings.create({
      orgId: orgId,
      sourceKind: model.kind,
      sourceId: unit.id,
      targetKind: model.kind,
      targetId: model.id,
      relationshipKind: UNIT_OF,
      createdBy: userId,
    });

  await deliverKeptEvents(orgId, db, [`inventory:${unit.id}`]);
  return unit;
}

const MintUnit = z.object({
  serial_number: z.string().max(160).optional(),
  name: z.string().min(1).max(160).optional(),
});

// Mint a UNIT of this model: a child part in the SAME instance, paired unit-of.
// It does NOT touch the model's qty — qty is what you counted, units_count is
// what's on file, and them disagreeing is the reconciliation prompt's whole job
// (one-record-substrate.md / within-instance-units.md). A unit is one physical
// thing → qty 1, and a leaf.
// AI-ACTION: inventory:add-unit
partsRouter.post(
  "/:id/units",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "inventory:add-unit"))) return;
    const modelId = req.params.id;
    if (!modelId) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const parsed = MintUnit.safeParse(req.body ?? {});
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);
    const inst = instanceOf(req);

    const model = await db
      .selectFrom("inventory_parts")
      .select(["id", "name"])
      .where("id", "=", modelId)
      .where("instance", "=", inst)
      .executeTakeFirst();
    if (!model) {
      res.status(404).json({ error: { code: "not_found", message: "model not found" } });
      return;
    }

    const unit = await mintUnit(db, ctx.org.id, session.id, { id: modelId, name: model.name, instance: inst, kind: partKindOf(req), qtyUnit: instanceQtyUnit(req) }, parsed.data);
    res.status(201).json(unit);
  }),
);

// The consumption ledger for a part — what drew it down and how much, newest
// first. For a consumable (a spool) this is its print/usage history; with
// metadata.capacity + qty (remaining) it tells the whole "1kg → these prints →
// this much left" story.
partsRouter.get(
  "/:id/consumption",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const rows = await db
      .selectFrom("inventory_consumption")
      .select(["id", "delta", "unit", "reason", "source_kind", "source_id", "kind", "by_user", "at"])
      .where("part_id", "=", id)
      .orderBy("at", "desc")
      .limit(200)
      .execute();
    // Who did it, by the name they go by now (#3801): "Sam took 1". A person
    // who has since left the workspace has no name here and reads as such.
    const people = await platform().accounts.displayNames(
      tenantContext(req).org.id,
      rows.map((r) => r.by_user).filter((u): u is string => !!u),
    );
    const items = rows.map((r) => ({ ...r, by_name: r.by_user ? (people[r.by_user] ?? null) : null }));
    res.json({ items });
  }),
);

// D6: top-level keys the PartCreate / PartUpdate schemas know about.
// Derived from the zod schema's shape so they stay in sync. Anything
// not in here that the caller sends gets hoisted into metadata by
// routeUnknownToMetadata().
const NATIVE_PART_KEYS = new Set(Object.keys(PartCreate.shape));

// POST /:id/suggest-kinds — one vision read over this record's photo, returning
// proposed kinds for the user to accept or drop. Suggestion only: nothing is
// written here, because a model's guess about somebody's bin is a starting
// point and not a fact.
//
// AI-REACH: exempt — reads a photo and returns suggestions; writes nothing, so
// there is no state for an agent to reach. An agent that wants to break a bin
// into kinds creates the parts directly (that path IS reachable) rather than
// asking this endpoint to think for it. Mutating only in the POST sense.
partsRouter.post(
  "/:id/suggest-kinds",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "inventory:create-part"))) return;
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const row = await db
      .selectFrom("inventory_parts")
      .select(["image_path"])
      .where("id", "=", req.params.id as string)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "part not found" } });
      return;
    }
    if (!row.image_path) {
      res.status(400).json({
        error: { code: "no_photo", message: "Photograph the bin first, then ask." },
      });
      return;
    }
    const kinds = await suggestKindsFromPhoto(ctx.org.id, row.image_path, sessionUser(req).id);
    res.json({ kinds });
  }),
);

/** The names a part write may carry: its own columns, plus, on a collection
 *  whose items lift to a parent type, the parent's key and copy fields. A
 *  scanned spool brings its material and colour so its type can be found or
 *  made (auto-lift below); the bundle declares them as that collection's lift
 *  keys, so they are not undeclared names (#3855). */
function partWriteNames(req: unknown): ReadonlySet<string> {
  const parent = (req as { instanceConfig?: { parent?: { key_fields?: unknown; copy_fields?: unknown } } }).instanceConfig?.parent;
  const extra = [parent?.key_fields, parent?.copy_fields].flatMap((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []));
  return extra.length ? new Set([...NATIVE_PART_KEYS, ...extra]) : NATIVE_PART_KEYS;
}

// AI-REACH: crud
partsRouter.post(
  "/",
  // Marked as being filed until its type is found, so a page read meanwhile
  // does not take it for a thing with none (type-turn.ts).
  asyncHandler((req, res) => whileFiling(tenantContext(req).org.id, instanceOf(req), async () => {
    if (!(await requireCapability(req, res, "inventory:create-part"))) return;
    await refuseUnknownFields(req, req.body, partWriteNames(req), "inventory:part");
    const routed = routeUnknownToMetadata(req.body, NATIVE_PART_KEYS);
    const parsed = PartCreate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);
    if (parsed.data.metadata) parsed.data.metadata = await typedFields(req, parsed.data.metadata as Record<string, unknown>);
    // A name of real values only (record-name.ts, #6283).
    const builtName = recordName(parsed.data.name);
    if (!builtName) return void res.status(400).json({ error: { code: "invalid_body", message: "Say what it is called." } });
    parsed.data.name = builtName;

    const currency = parsed.data.cost == null ? null : await platform().money.currency(ctx.org.id);
    const inserted = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const inserted = await trx
        .insertInto("inventory_parts")
        .values({
          instance: instanceOf(req),
          name: parsed.data.name,
          description: parsed.data.description ?? null,
          category_id: parsed.data.category_id ?? null,
          qty: String(parsed.data.qty ?? 0),
          // Creating something already described as "roughly 50" is the common
          // path (a photo of a bin becomes an assortment), so the stamp is set
          // here too rather than only on a later edit.
          approximate_qty:
            parsed.data.approximate_qty == null ? null : String(parsed.data.approximate_qty),
          estimated_at: parsed.data.approximate_qty == null ? null : new Date(),
          // The instance's qty_unit (a yarn instance tracks skeins) beats the
          // generic "each" when the caller doesn't say — so API creates (scan
          // confirm, CSV import) match what the New-<noun> modal would do.
          unit: parsed.data.unit ?? instanceQtyUnit(req) ?? "each",
          cost: parsed.data.cost != null ? String(parsed.data.cost) : null,
          min_qty: parsed.data.min_qty != null ? String(parsed.data.min_qty) : null,
          manufacturer: parsed.data.manufacturer ?? null,
          supplier_url: parsed.data.supplier_url ?? null,
          image_path: parsed.data.image_path ?? null,
          notes: parsed.data.notes ?? null,
          state: parsed.data.state ?? "active",
          metadata: { ...parsed.data.metadata, ...(parsed.data.cost == null ? {} : { money_currencies: { ...((parsed.data.metadata?.money_currencies as Record<string, string>) || {}), cost: fieldCurrency(parsed.data.metadata, "cost", currency!) } }) },
          serial_number: parsed.data.serial_number ?? null,
          model_number: parsed.data.model_number ?? null,
          assigned_to: parsed.data.assigned_to ?? null,
          warranty_expires: parsed.data.warranty_expires ?? null,
          lifetime_warranty: parsed.data.lifetime_warranty ?? false,
          warranty_details: parsed.data.warranty_details ?? null,
          insured: parsed.data.insured ?? false,
          archived: parsed.data.archived ?? false,
        })
        .returning(["id", "name", "qty", "state", "metadata", "asset_id", "created_at"])
        .executeTakeFirstOrThrow();
      await logPartCreated(ctx.org.id, inserted.id, { name: inserted.name, qty: inserted.qty, instance: instanceOf(req) }, session.id, log);
      await keepEvent(trx, `inventory:${inserted.id}`, "inventory.part.created", { orgId: ctx.org.id, partId: inserted.id });
      return inserted;
    });

    // Create-then-place: the location rides the placement seam
    // (placement-cutover-plan step 1); place() keeps the legacy column
    // mirrored. Fall back to the direct column write if placement refuses.
    if (parsed.data.location_id) {
      try {
        await platform().placement.place({
          orgId: ctx.org.id,
          containee: { kind: "inventory:part", id: inserted.id },
          container: { kind: "core-locations:location", id: parsed.data.location_id },
        });
      } catch {
        await db
          .updateTable("inventory_parts")
          .set({ location_id: parsed.data.location_id })
          .where("id", "=", inserted.id)
          .execute();
      }
    }

    await deliverKeptEvents(ctx.org.id, db, [`inventory:${inserted.id}`]);
    await maybeLatchStock(req, ctx.org.id, {
      qty: parsed.data.qty,
      min_qty: parsed.data.min_qty,
      unit: parsed.data.unit ?? instanceQtyUnit(req) ?? "each",
    });

    // Auto-lift to a parent type. If this instance's items belong to a parent
    // TYPE derived from the item's OWN fields (the instance's parent config
    // carries `key_fields`) and this create carried those fields — a scan /
    // import that filled e.g. material/colour/diameter, NOT a manual create
    // that picks the parent via the picker (which leaves them empty and links
    // its own parent) — find-or-create the type and link this item, so a
    // scanned spool lands in the type→spool model instead of as a flat row.
    // Best-effort; a failure never blocks the create.
    const parentCfg = (req as unknown as { instanceConfig?: Record<string, unknown> }).instanceConfig
      ?.parent as
      | { instance?: string; relationship_kind?: string; key_fields?: string[]; line_key_fields?: string[]; copy_fields?: string[] }
      | undefined;
    // A bundle that names a looser line key files a spool under its line's type
    // when its brand, material and diameter are known, whatever its colour.
    const lineKeys = Array.isArray(parentCfg?.line_key_fields) ? parentCfg!.line_key_fields.filter((f) => !["name", "manufacturer", "qty", "unit"].includes(f)) : [];
    const liftKeys = lineKeys.length > 0
      ? lineKeys
      : Array.isArray(parentCfg?.key_fields)
        ? parentCfg!.key_fields.filter((f) => !["name", "manufacturer", "qty", "unit"].includes(f))
        : [];
    let underType: { id: string; name: string; created: boolean; instance: string; noun?: string } | null = null;
    if (parentCfg?.instance && liftKeys.length > 0) {
      const md = (parsed.data.metadata ?? {}) as Record<string, unknown>;
      // Only when the (metadata) key fields are actually present — a manual
      // parent-picker create leaves them empty and links its own parent.
      const hasKeys = liftKeys.every((f) => md[f] != null && String(md[f]).trim() !== "");
      if (hasKeys) {
        const lift = await platform()
          .actions.invoke("inventory:lift-to-type", {
            orgId: ctx.org.id,
            userId: session.id,
            entity: { kind: "inventory:part", id: inserted.id },
            event: {
              name: "inventory.part.created",
              payload: {},
              actor: { user_id: session.id, display_name: null, auth_method: "session" },
              timestamp: new Date().toISOString(),
              trigger_type: "on-create",
            },
            args: {
              source_instance: instanceOf(req),
              type_instance: parentCfg.instance,
              key_fields: parentCfg.key_fields,
              line_key_fields: parentCfg.line_key_fields ?? [],
              copy_fields: parentCfg.copy_fields ?? [],
              relationship_kind: parentCfg.relationship_kind ?? "instance-of",
              source_ids: [inserted.id],
            },
          })
          .catch((err) => {
            console.error("[inventory] auto-lift to type failed:", (err as Error).message);
            return null;
          });
        const p = (lift as { placed?: Array<{ source_id: string; type_id: string; type_name: string; type_created: boolean }> } | null)?.placed?.find(
          (x) => x.source_id === inserted.id,
        );
        // `noun`: what one record of THIS table is called ("spool"), so the
        // door can say "added 1 spool of …".
        const noun = (req as unknown as { instanceConfig?: { item_noun?: unknown } }).instanceConfig?.item_noun;
        if (p)
          underType = {
            id: p.type_id,
            name: p.type_name,
            created: p.type_created,
            instance: parentCfg.instance,
            ...(typeof noun === "string" && noun.trim() ? { noun: noun.trim() } : {}),
          };
      }
    }

    // `under_type`: the type the item was filed under by the lift, for the
    // door that made it to say so. Absent when there is no parent type.
    res.status(201).json(underType ? { ...inserted, under_type: underType } : inserted);
  })),
);

// Change SOME custom fields, leaving the rest of the bag alone.
//
// An explicit `metadata` on PATCH /:id REPLACES the bag, so a caller changing
// one field that way must read the row, spread it, and write it back — and that
// read-spread-write drops anything another writer committed in between. The bag
// has many writers (wires, the scan pipeline, another tab, another person), and
// a LIST row can be minutes stale. Same class as scripts/lint-jsonb-merge.ts,
// which enforces the merge DB-side; it just can't see a CLIENT-side spread.
// This route is the merge surface: send only the fields to change, null to
// clear one, and the merge happens in Postgres with no snapshot to go stale.
//
// Why a sub-resource and not a `metadata_patch` field on PATCH /:id: unknown
// top-level keys on that route are hoisted into metadata as CUSTOM FIELD NAMES
// (routeUnknownToMetadata), so a new top-level parameter is indistinguishable
// from a user's field of the same name — an API that predates the parameter
// stores it as data instead of honouring it. A separate ROUTE fails safe in
// that deploy skew: an api without it 404s, the client shows "couldn't save",
// and nothing is destroyed.
//
// AI-REACH: crud — a partial update of the inventory:part kind's custom fields
// (a merge variant of the PATCH /:id update); Cobb changes part fields through
// the part kind's update surface, not this transport-level sub-resource.
partsRouter.patch(
  "/:id/metadata",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "inventory:update-part"))) return;
    const parsed = MetadataMerge.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    const before = await db
      .selectFrom("inventory_parts")
      .selectAll()
      .where("id", "=", id)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!before) {
      res.status(404).json({ error: { code: "not_found", message: "part not found" } });
      return;
    }

    // Server-managed keys are dropped rather than merged: the client never owns
    // those, and merging one would be a write the server has to undo.
    const smNames = await platform().entities.serverManagedFields(ctx.org.id, "inventory:part");
    const own = await typedFields(
      req,
      Object.fromEntries(Object.entries(parsed.data).filter(([k]) => !smNames.includes(k))),
    );

    const updated = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const row = await trx
        .updateTable("inventory_parts")
        .set({
          // Merge in Postgres, so a concurrent writer's key survives. There is no
          // in-memory snapshot here to go stale.
          metadata: platform().db.mergeJsonb("metadata", own) as never,
          updated_at: new Date(),
        })
        .where("id", "=", id)
        .where("instance", "=", instanceOf(req))
        .returning(["id", "name", "qty", "state", "updated_at"])
        .executeTakeFirst();
      if (row) {
        await log({
          orgId: ctx.org.id,
          userId: session.id,
          action: "part_updated",
          ref: { module: "inventory", entityType: "part", entityId: row.id },
          diff: { metadata: own },
          before,
        });
        const beforeMeta = coerceMetadata((before as { metadata?: unknown }).metadata);
        await keepEvent(trx, `inventory:${row.id}`, "inventory.part.updated", { orgId: ctx.org.id, partId: row.id, before: { ...before, ...beforeMeta }, after: { ...before, ...applyJsonbMerge(beforeMeta, own) } });
      }
      return row;
    });
    if (!updated) {
      res.status(404).json({ error: { code: "not_found", message: "part not found" } });
      return;
    }
    await deliverKeptEvents(ctx.org.id, db, [`inventory:${updated.id}`]);

    // The row after a save carries its served title too, so a page that
    // keeps the response does not fall back to the stored name until a
    // refetch (#3061).
    res.json((await platform().entities.withFieldLabels(ctx.org.id, instanceOf(req) === "inventory" ? "inventory:part" : `${instanceOf(req)}:item`, [updated as unknown as Record<string, unknown>]))[0] ?? updated);
  }),
);

// AI-REACH: crud
partsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "inventory:update-part"))) return;
    await refuseUnknownFields(req, req.body, partWriteNames(req), "inventory:part");
    const routed = routeUnknownToMetadata(req.body, NATIVE_PART_KEYS);
    const parsed = PartUpdate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    // Read the current row FIRST — it's the before-image for the change event
    // AND the source of truth for any server-managed field the client tried to
    // overwrite (metadata is written wholesale, so a stale client value would
    // otherwise clobber a server-stamped one).
    const before = await db
      .selectFrom("inventory_parts")
      .selectAll()
      .where("id", "=", id)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!before) {
      res.status(404).json({ error: { code: "not_found", message: "part not found" } });
      return;
    }

    const moving = parsed.data.location_id !== undefined && parsed.data.location_id !== before.location_id;
    if (moving) {
      const refusal = loanActionRefusal("core-placement:place", before);
      if (refusal) return void res.status(409).json({ error: { code: "record_lent", message: refusal } });
    }

    // A record marked gone has nothing on hand: its kept count is history for
    // Undo, not a number to edit, unless this same edit brings it back (#6153).
    if (isGone(before.metadata) && parsed.data.qty != null && parsed.data.archived !== false && Number(parsed.data.qty) !== Number(before.qty)) {
      return void res.status(409).json({ error: { code: "record_gone", message: goneStockRefusal(before.name) } });
    }

    if (parsed.data.unit != null) {
      const refusal = await stockUnitRefusal(db, id, parsed.data.unit);
      if (refusal) return void res.status(409).json({ error: { code: "stock_unit_fixed", message: refusal } });
    }

    const smNames = await platform().entities.serverManagedFields(ctx.org.id, "inventory:part");
    // The custom fields MERGE into the live row, whether they arrived as
    // `metadata` or hoisted from the top level: the keys sent are set, a null
    // removes its key, every other key stays (#3625). `metadata` used to
    // REPLACE the bag, so three quick edits to one item (each the bag as the
    // page had rendered it, plus one field) kept only the last.
    let hoistedMerge: Record<string, unknown> | null = null;
    if (parsed.data.metadata !== undefined) {
      const typed = await typedFields(req, parsed.data.metadata as Record<string, unknown>);
      hoistedMerge = Object.fromEntries(Object.entries(typed).filter(([k]) => !smNames.includes(k)));
      delete (parsed.data as Record<string, unknown>).metadata;
    }

    if (parsed.data.cost != null && before.owner_name) {
      return void res.status(409).json({ error: { code: "not_ours", message: costOnOwned(before.owner_name) } });
    }

    // A count typed into the record goes through the one stock path, with
    // the rest of the edit: read under the row lock, the lots set with it,
    // and its history line the real difference (it used to write the count
    // beside the edit from a read made before, and the line outside the transaction).
    const typedCount = parsed.data.qty != null ? Number(parsed.data.qty) : null;
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed.data)) {
      if (v === undefined) continue;
      if (k === "qty") continue;
      if (k === "cost" || k === "min_qty" || k === "approximate_qty") {
        patch[k] = v == null ? null : String(v);
      } else if (k === "warranty_expires") {
        patch[k] = v == null ? null : new Date(v as string);
      } else {
        patch[k] = v;
      }
    }
    if (hoistedMerge && Object.keys(hoistedMerge).length > 0) {
      patch.metadata = platform().db.mergeJsonb("metadata", hoistedMerge);
    }
    // An estimate dates itself. The caller never sets estimated_at: it is the
    // moment the guess was made, and a client that could backdate it would make
    // "how old is this guess" unanswerable.
    if ("approximate_qty" in patch) {
      patch.estimated_at = patch.approximate_qty == null ? null : new Date();
    }
    patch.updated_at = new Date();

    if (typedCount !== null && typedCount < 0) return void res.status(400).json({ error: { code: "invalid_qty", message: "A count cannot go below zero." } });
    const counting = typedCount !== null && typedCount !== Number(before.qty) ? { userId: session.id, setTo: typedCount, correction: true } : null;
    const countPrep = counting ? await prepareBatches(ctx.org.id, id, counting) : null;
    let countRun: BatchRun | undefined;
    const updated = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      let write = trx
        .updateTable("inventory_parts")
        .set(patch)
        .where("id", "=", id)
        .where("instance", "=", instanceOf(req));
      // A checkout can land after the read above; the UPDATE must see the same loan.
      if (moving) write = write.where(sql<boolean>`coalesce(metadata -> ${LOAN_KEY}, 'null'::jsonb) = ${JSON.stringify(coerceMetadata(before.metadata)[LOAN_KEY] ?? null)}::jsonb`);
      const row = await write
        .returning(["id", "name", "qty", "state", "updated_at"])
        .executeTakeFirst();
      if (row && counting && countPrep) {
        // On this transaction, before the history line: a refused count takes the
        // rest of the edit with it, and the line says both.
        countRun = await withBatchesIn(trx, ctx.org.id, row.id, "count edited", 0, (batches) => batches, counting, countPrep);
        if (countRun.out.ok === false) throw new CountRefused(String(countRun.out.error ?? "The count could not be changed."));
        row.qty = (await trx.selectFrom("inventory_parts").select("qty").where("id", "=", row.id).executeTakeFirstOrThrow()).qty;
      }
      if (row) {
        await log({
          orgId: ctx.org.id,
          userId: session.id,
          action: "part_updated",
          ref: { module: "inventory", entityType: "part", entityId: row.id },
          // The custom fields this edit wrote ride along: they left parsed.data
          // for the merge, and the history is the one place a value a later
          // write replaced can be read back (#3625).
          diff: hoistedMerge ? { ...parsed.data, metadata: hoistedMerge } : parsed.data,
          before,
        });
        const beforeMeta = coerceMetadata((before as { metadata?: unknown }).metadata);
        const nativeChanges: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(patch)) if (k !== "metadata" && k !== "updated_at") nativeChanges[k] = v;
        if (typedCount !== null) nativeChanges.qty = String(row.qty);
        const afterMeta = hoistedMerge ? applyJsonbMerge(beforeMeta, hoistedMerge) : beforeMeta;
        await keepEvent(trx, `inventory:${row.id}`, "inventory.part.updated", { orgId: ctx.org.id, partId: row.id, before: { ...before, ...beforeMeta }, after: { ...before, ...nativeChanges, ...afterMeta } });
      }
      return row;
    }).catch((err: unknown) => {
      if (err instanceof CountRefused) return err;
      throw err;
    });
    if (updated instanceof CountRefused) return void res.status(409).json({ error: { code: "stock_refused", message: updated.message } });
    if (!updated) {
      if (moving) return void res.status(409).json({ error: { code: "changed_since", message: "The item or its loan changed before the move was saved. Look at it again before moving it." } });
      res.status(404).json({ error: { code: "not_found", message: "part not found" } });
      return;
    }
    if (countRun) await finishBatches(db, ctx.org.id, countRun);

    // One thing, one identity: a rename (or a new photo, category...) on any
    // row of a card reaches the card and every place it is kept.
    await spreadIdentity(holdingsCtx(req), updated.id, patch);
    await deliverKeptEvents(ctx.org.id, db, [`inventory:${updated.id}`]);

    // A stock-shaped EDIT is signal too — a user adding a real qty / reorder
    // point / measured unit to an existing catalog record must latch the
    // instance the same as a create, or traits lag until someone opens the list.
    // Only the fields THIS patch touched count (an untouched qty of 0 isn't a
    // signal, and unrelated edits must not probe).
    await maybeLatchStock(req, ctx.org.id, {
      qty: parsed.data.qty,
      min_qty: parsed.data.min_qty,
      unit: parsed.data.unit,
    });

    // The row after a save carries its served title too, so a page that
    // keeps the response does not fall back to the stored name until a
    // refetch (#3061).
    res.json((await platform().entities.withFieldLabels(ctx.org.id, instanceOf(req) === "inventory" ? "inventory:part" : `${instanceOf(req)}:item`, [updated as unknown as Record<string, unknown>]))[0] ?? updated);
  }),
);

// AI-REACH: crud
partsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    const deleted = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      // Taking the row takes its reservations with it, and a kit that loses a
      // reel still reads ready and goes on to build without it. A kit's
      // reservation locks this row first, so the two cannot cross.
      await trx.selectFrom("inventory_parts").select("id").where("id", "=", id).where("instance", "=", instanceOf(req)).forUpdate().executeTakeFirst();
      const held = await trx.selectFrom("inventory_allocations").select(["target_line"]).where("part_id", "=", id).where("status", "=", "reserved").execute();
      if (held.length) throw new ActionRefusal(held.some((r) => r.target_line === "assembly-kit") ? "An assembly work order has this reserved. Cancel that order first, then delete it." : "This is reserved. Release its reservation first, then delete it.");
      const row = await trx
        .deleteFrom("inventory_parts")
        .where("id", "=", id)
        .where("instance", "=", instanceOf(req))
        .returning(["id", "name"])
        .executeTakeFirst();
      if (row) {
        await log({
          orgId: ctx.org.id,
          userId: session.id,
          action: "part_deleted",
          ref: { module: "inventory", entityType: "part", entityId: row.id },
          diff: { name: row.name },
        });
        await keepEvent(trx, `inventory:${row.id}`, "inventory.part.deleted", { orgId: ctx.org.id, partId: row.id });
      }
      return row;
    });
    if (!deleted) {
      res.status(404).json({ error: { code: "not_found", message: "part not found" } });
      return;
    }
    // A card's holdings outlive it (stock in an ambulance is not deleted with
    // the closet's record), and a deleted holding leaves no link behind. Only
    // once the row is gone: a delete that fails keeps every link (#7905).
    await releaseForDelete(holdingsCtx(req), id);
    await deliverKeptEvents(ctx.org.id, db, [`inventory:${deleted.id}`]);

    res.status(204).end();
  }),
);

// AI-ACTION: inventory:adjust-stock
partsRouter.post(
  "/:id/stock-adjust",
  asyncHandler(async (req, res) => {
    // Gated on "Edit parts", the capability a person can hold. The action
    // this route backs (inventory:adjust-stock) is wire-fired and deliberately
    // not a button, so it is not grantable; gating the ROUTE on it meant a
    // member could be refused here and nobody could say yes
    // (lint:capability-gates-grantable). Changing a count is "Take and put
    // back stock", which a plain member holds by default; "Edit parts" still
    // covers it for anyone granted that instead.
    const who = { orgId: tenantContext(req).org.id, userId: sessionUser(req).id, role: tenantContext(req).role };
    const mayCount =
      (await platform().auth.userHasCapability({ ...who, actionId: "inventory:count-stock" })) ||
      (await platform().auth.userHasCapability({ ...who, actionId: "inventory:update-part" }));
    if (!mayCount && !(await requireCapability(req, res, "inventory:adjust-stock"))) return;
    const parsed = StockAdjust.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const id = req.params.id;
    if (!id) {
      res.status(400).json({ error: { code: "missing_id", message: "id required" } });
      return;
    }
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);

    // The floor (stock-floor.ts): the row's own stepper is one more decrement
    // path, and it inherits the same rule and sentence as every action.
    const before = await db
      .selectFrom("inventory_parts")
      .select(["qty"])
      .where("id", "=", id)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!before) {
      res.status(404).json({ error: { code: "not_found", message: "part not found" } });
      return;
    }
    const verdict = floorDelta(Number(before.qty), parsed.data.delta);
    if (verdict.kind === "refuse") {
      res.status(409).json({ error: { code: "nothing_on_hand", message: verdict.error } });
      return;
    }
    const delta = verdict.applied;

    // Through the lots, the same as the adjust-stock action: + on an empty
    // record is stock arriving, a lot dated today and good until its shelf
    // life, where the stepper used to add a bare count with no date at all
    // (so milk put back from zero never went off). Then the one sequence
    // every count change runs (stock-moved.ts): the statement line,
    // stock.changed, low stock on a decrease. Awaited so a wire (a task
    // waiting on this part) has run before the client re-reads.
    const applied = await withBatches(ctx.org.id, id, parsed.data.reason ?? "adjusted", delta, arrivingLots(delta, false), {
      userId: session.id,
      sourceKind: parsed.data.source_kind ?? null,
      sourceId: parsed.data.source_id ?? null,
      history: async (trx, log) => {
        const updated = await trx.selectFrom("inventory_parts").select(["id", "qty"]).where("id", "=", id).executeTakeFirstOrThrow();
        await log({
          orgId: ctx.org.id,
          userId: session.id,
          action: "stock_adjusted",
          ref: { module: "inventory", entityType: "part", entityId: updated.id },
          diff: { delta, reason: parsed.data.reason ?? null, new_qty: updated.qty },
        });
      },
    });
    if (applied.ok !== true) {
      res.status(409).json({ error: { code: "nothing_on_hand", message: String(applied.error ?? "nothing to take") } });
      return;
    }
    if (applied.skipped && typeof applied.reason === "string" && applied.reason.startsWith("externally tracked")) {
      res.status(409).json({ error: { code: "tracked_elsewhere", message: `This count is kept by another tool (${applied.reason.replace("externally tracked by ", "")}); change it there.` } });
      return;
    }
    const updated = await db
      .selectFrom("inventory_parts")
      .select(["id", "name", "qty", "min_qty"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const newQty = Number(updated.qty);

    // Deliberately counting copies IS stock signal — a stock-adjust on a lean
    // catalog item ("I have another one") latches the instance like any other
    // stock-shaped write.
    await maybeLatchStock(req, ctx.org.id, { qty: updated.qty });

    res.json({ ...updated, qty: newQty });
  }),
);
