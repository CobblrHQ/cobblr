import "../number-check.js";
import { registerAssemblyFinish } from "./assembly-finish.js";
import { registerPasteUseActions } from "./paste-use.js";
import { pasteRouter, registerPasteActions } from "./paste.js";
import { registerKitActions } from "./kits.js";
import { registerStocktakeActions, stocktakeRouter } from "./stocktake-actions.js";
import { recountRouter, registerRecountActions } from "./recount-actions.js";
// Default-exported Router. The platform mounts this at
// /api/v1/orgs/:slug/modules/inventory/ with requireAuth +
// withTenant pre-applied, so handlers can rely on req.session +
// req.tenant being populated.
//
// Side effects on import:
//   - Inventory's entity-kind resolvers register with the platform
//     so platform.entities.lookup("inventory:part", id) works.

import { registerPartIdentityFields } from "./identity-fields.js";
import { registerTargetLineHandlers } from "./target-lines.js";
import { Router } from "express";
import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { categoriesRouter } from "./categories.js";
import { lowStockAlertsRouter } from "./low-stock-alerts.js";
import { partsRouter } from "./parts.js";
import { holdingsRouter, registerHoldingActions } from "./holdings.js";
import { familiesRouter } from "./families.js";
import { stockRouter } from "./stock-views.js";
import { allocationsRouter } from "./allocations.js";
import { importRouter } from "./import.js";
import { registerListRestock } from "./list-restock.js";
import { filamentCatalogRouter } from "./filament-catalog.js";
import { nativeSpoolRouter } from "./spool-native.js";
import { shapedStockRouter, registerShapedStockActions } from "./stock-shapes.js";
import { storageRouter, registerStorageActions } from "./storage.js";
import { packageReceivingRouter, registerPackageReceiving } from "./package-receiving.js";
import { registerPlacementConsumption } from "./placement-consumption.js";
import { sheetRouter, sheetSearchRouter, registerSheetActions } from "./sheets.js";
import { materialRouter, materialCostRouter, registerMaterialActions } from "./material.js";
import { spoolmanRouter, registerSpoolmanWriteBack } from "./spoolman.js";
import { registerSpoolmanReading } from "./spoolman-reading.js";
import { registerInventoryResolvers } from "./resolvers.js";
import { registerInventoryActionHandlers } from "./action-handlers.js";
import { registerInventoryComputedContext } from "./computed-context.js";
import { registerInventoryWriter } from "./sync-writer.js";
import { registerCategoryWriter } from "./category-writer.js";
import { registerReplaceClock } from "./replace-clock.js";
import { registerInstalledParts } from "./installed.js";

// A part is found by its serial number (a lasered serial resolves to its part): a page locks it until a person unlocks it.
registerPartIdentityFields();
registerInventoryResolvers();
registerInventoryActionHandlers();
registerMaterialActions();
registerSheetActions();
registerShapedStockActions();
registerStorageActions();
registerPasteActions();
registerPasteUseActions();
registerKitActions();
registerAssemblyFinish();
registerPackageReceiving();
registerPlacementConsumption();
registerSpoolmanWriteBack();
registerSpoolmanReading();
registerListRestock();
registerHoldingActions();
// "What's still here?": take stock of a place, the rest marked gone, one Undo.
registerStocktakeActions();
// Recount a collection across every place: scan everything again (#6302).
registerRecountActions();
// Parts installed in things built from them: 2 of 4 sticks in a computer.
registerInstalledParts();
// A consumer's lines (a pattern's yarns) drawing on stock ball by ball.
registerTargetLineHandlers();
registerInventoryComputedContext();
registerInventoryWriter(); // silent cross-module writer (core-mobility et al.)
registerCategoryWriter(); // the category tree, for a sync source that mirrors one
registerReplaceClock(); // time-based replace-clock (furnace filter → replace-due)
// Declare inventory:part as a scan target so core-scan routes a scanned item
// here without hardcoding the endpoint/qty/noun. (Audit 2026-06-26 follow-up.)
platform().entities.registerScannable("inventory:part", {
  noun: "part",
  createEndpoint: "inventory/parts",
  qtyField: "qty",
  unitField: "unit",
  default: true, // the fallback scan target when no identify hint matches a noun
  // The quantity door: the floor (stock-floor.ts), the lots and the
  // consumption ledger all live at this action, so a scan's undone bump comes
  // back off through it rather than a bare write of the column.
  adjustAction: "inventory:adjust-stock",
  holdAction: "inventory:add-holding",
});
// Any type='date' custom field on inventory:part (or its instances) becomes an
// all-day calendar event — the owning module declares its kind+table; the
// kernel runs the generic field-def query. (Audit 2026-06-26 follow-up.)
platform().calendar.registerDateFieldSource({
  kind: "inventory:part",
  table: "inventory_parts",
  entityModule: "inventory",
  entityType: "part",
  dateColumns: [
    { column: "warranty_expires", label: "Warranty ends", source: "warranty", direction: "due", excludeWhen: "lifetime_warranty" },
  ],
  // A stock-face record with nothing on hand has nothing left to date.
  onHand: { column: "qty", instanceColumn: "instance" },
});

// Per-instance item count — lets the nav hide an empty auto-created default
// instance once the workspace has named ones (parts are the primary entity).
platform().instances.registerItemCounter("inventory", async (orgId, instance) => {
  const db = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
  const r = await sql<{ c: number }>`select count(*)::int as c from inventory_parts where instance = ${instance}`.execute(db);
  return r.rows[0]?.c ?? 0;
}, async (orgId, instance) => {
  const db = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
  const r = await sql<{ c: number }>`select count(*)::int as c from inventory_parts where instance = ${instance} and archived = false`.execute(db);
  return r.rows[0]?.c ?? 0;
});

// Moving a part between instances is ONE column. The row stays, its uuid stays,
// so its printed QR label keeps resolving and nothing can be lost: both sides
// are the same table. The platform handles everything that referenced the old
// kind (see api/src/platform/instance-move.ts) and hands us its transaction, so
// this update must go through `db` rather than a fresh handle.
// Use of a tool or a roll is written beside the part, so a part's version is both.
const PART_VERSION = sql`(updated_at::text || '#' || coalesce((select s.revision::text from inventory_stock s where s.part_id = inventory_parts.id), ''))`;

platform().instances.registerMover("inventory", {
  kindFor: (instance) => (instance === "inventory" ? "inventory:part" : `${instance}:item`),
  async metadataFor(orgId, ids) {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
    const r = await sql<{ metadata: Record<string, unknown> | null }>`
      select metadata from inventory_parts where id::text in (${sql.join(ids.map((i) => sql`${i}`))})
    `.execute(db);
    return r.rows.map((x) => x.metadata ?? {});
  },
  async instancesOf(orgId, ids) {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
    const r = await sql<{ instance: string }>`
      select distinct instance from inventory_parts where id::text in (${sql.join(ids.map((i) => sql`${i}`))})
    `.execute(db);
    return r.rows.map((x) => x.instance);
  },
  async versionFor(orgId, id) {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
    const r = await sql<{ version: string }>`select ${PART_VERSION} as version from inventory_parts where id::text = ${id}`.execute(db);
    return r.rows[0]?.version ?? null;
  },
  async move(_orgId, ids, from, to, db, expectedUpdatedAt) {
    const trx = db as Kysely<unknown>;
    // `in (from, to)` rather than `= from`, so this is IDEMPOTENT. If the
    // platform's second (meta) transaction failed after this one committed,
    // the records are already in `to` and a re-run must still return them:
    // otherwise it reports nothing to do and the meta-side references stay on
    // the old kind forever. Rows already in `to` update to themselves.
    const r = await sql<{ id: string }>`
      update inventory_parts set instance = ${to},
             updated_at = case when instance = ${to} then updated_at else now() end
       where instance in (${from}, ${to})
         and id::text in (${sql.join(ids.map((i) => sql`${i}`))})
         and (${expectedUpdatedAt ?? null}::text is null or ${PART_VERSION} = ${expectedUpdatedAt ?? null})
       returning id
    `.execute(trx);
    return r.rows.map((x) => x.id);
  },
});

const router = Router({ mergeParams: true });

router.use("/categories", categoriesRouter);
router.use("/low-stock-alerts", lowStockAlertsRouter);
// The importer rides on the parts router so it reaches BOTH doors:
// /modules/inventory/parts/import (the base table) and
// /instances/<name>/items/import (a named collection), scoped by the same
// instanceOf the queries use. Mounted on the module router it only ever had
// the first door, so a Bookshelf's own import filed its books as parts.
partsRouter.use(importRouter);
// One thing kept in several places: its rows ride the same two doors.
partsRouter.use(holdingsRouter);
partsRouter.use(materialRouter);
partsRouter.use(sheetRouter);
partsRouter.use(storageRouter);
partsRouter.use(pasteRouter);
partsRouter.use(packageReceivingRouter);
// A type collection read with its things under each type (Filament).
partsRouter.use(familiesRouter);
router.use("/parts", partsRouter);
router.use("/allocations", allocationsRouter);
router.use(stocktakeRouter);
router.use(recountRouter);
// What one place carries, and what is going off soon, across every collection.
router.use("/stock/shapes", shapedStockRouter);
router.use("/stock", stockRouter);
router.use("/sheets", sheetSearchRouter);
router.use("/material-cost", materialCostRouter);
router.use("/filament-catalog", filamentCatalogRouter);
router.use("/spoolman/native/:collection", nativeSpoolRouter);
router.use("/spoolman", spoolmanRouter);

export default router;

// Primary-entity router for instance-scoped item CRUD. The platform
// mounts this at /orgs/:slug/instances/:name/items and dispatches with
// req.instance set; partsRouter reads instanceOf(req) on every query.
export { partsRouter as primaryRouter };

// Side-effect: the assistant's door to categories.
import { registerCategoryHandlers } from "./category-handlers.js";
import { registerPullConnectedStockAction } from "./pull-connected-stock-action.js";
import { registerAddUnitAction } from "./add-unit-action.js";
import { registerClearExpiredAction } from "./clear-expired-action.js";

registerClearExpiredAction();

registerAddUnitAction();

registerPullConnectedStockAction();
registerCategoryHandlers();
