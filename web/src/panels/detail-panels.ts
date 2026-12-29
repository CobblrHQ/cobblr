// Every record detail panel, and the toolbars a module puts on a saved view or
// a tag's page, registered from the moment the app starts: mount.tsx imports
// this file first (#5954), and pages wait until it has run (#6881). A panel registered anywhere else did not
// exist until some page that imported it had loaded, so a module's own detail
// page opened first had no History, Links, Photos and files or Tags. The
// components stay lazy; only these lines are in the first load.
import { lazy } from "react";
import { panelRegistrationsDone, registerDetailPanel, registerTagToolbar, registerViewToolbar } from "@cobblr/platform-web";

registerDetailPanel(
  "builds:board-revisions",
  lazy(() => import("../features/builds/boardRevisions").then(m => ({ default: m.BoardProjectPanel }))),
);

registerDetailPanel("builds:part-revisions", lazy(() => import("../features/builds/partRevisions").then((m) => ({ default: m.PartRevisionsPanel }))));

registerDetailPanel("digifab:kiln", lazy(() => import("../features/digifab/kiln").then(m => ({ default: m.KilnPanel }))));
registerDetailPanel("digifab:arm", lazy(() => import("../features/digifab/robotArm").then(m => ({ default: m.ArmPanel }))));
registerDetailPanel("digifab:care", lazy(() => import("../features/digifab/MachineCare").then(m => ({ default: m.MachineCarePanel }))));
registerDetailPanel("digifab:cell", lazy(() => import("../features/digifab/robotCell").then(m => ({ default: m.CellPanel }))));

registerDetailPanel(
  "digifab:cockpit",
  lazy(() => import("../features/digifab/fleet").then((m) => ({ default: m.MachineCockpitPanel }))),
);

registerDetailPanel(
  "digifab:loaded",
  lazy(() => import("../features/digifab/loaded").then((m) => ({ default: m.LoadedSpoolsPanel }))),
);

registerDetailPanel(
  "digifab:printing-profile",
  lazy(() => import("../features/digifab/printingProfile").then((m) => ({ default: m.PrintingProfilePanel }))),
);

registerDetailPanel(
  "digifab:model",
  lazy(() => import("../features/digifab/ModelPanel").then((m) => ({ default: m.ModelPanel }))),
);

registerDetailPanel(
  "digifab:slicer-connect",
  lazy(() => import("../features/digifab/slicerConnect").then((m) => ({ default: m.SlicerConnectPanel }))),
);

registerDetailPanel(
  "digifab:print-this",
  lazy(() => import("../features/digifab/printThis").then((m) => ({ default: m.PrintThisFilePanel }))),
);

registerDetailPanel(
  "inventory:material-cost",
  lazy(() => import("../features/inventory/materialCost").then((m) => ({ default: m.MaterialCostPanel }))),
);

registerDetailPanel(
  "inventory:stock-here",
  lazy(() => import("../features/inventory/stockHere").then((m) => ({ default: m.StockHerePanel }))),
);

registerDetailPanel(
  "inventory:when-it-runs-out",
  lazy(() => import("../features/inventory/whenItRunsOut").then((m) => ({ default: m.WhenItRunsOutPanel }))),
);

registerDetailPanel(
  "purchases:price-history",
  lazy(() => import("../features/purchases/priceHistory").then((m) => ({ default: m.PriceHistoryPanel }))),
);

registerDetailPanel(
  "purchases:on-its-way",
  lazy(() => import("../features/purchases/onItsWay").then((m) => ({ default: m.OnItsWayPanel }))),
);

registerDetailPanel(
  "purchases:receipt-lines",
  lazy(() => import("../features/purchases/receiptLines").then((m) => ({ default: m.ReceiptLinesPanel }))),
);

registerDetailPanel("quality:checks", lazy(() => import("../features/quality/panel").then((m) => ({ default: m.QualityChecksPanel }))));

// Universal side-cars (target "*"): every entity detail view that renders
// <ContributedDetailPanels> gets these, including module-owned pages that
// cannot import the web app's EntityAttachments.
//
// Registration order IS render order, and it matches EntityAttachments (tags,
// then discussion) so a record does not rearrange itself depending on which
// half of the app drew the page.
registerDetailPanel(
  "core-scan:suggested-photo",
  lazy(() => import("../features/core-scan/suggestedPhoto").then((m) => ({ default: m.SuggestedPhotoPanel }))),
);

registerDetailPanel(
  "core-tags:tags",
  lazy(() => import("../features/core-tags/panel").then((m) => ({ default: m.TagsPanel }))),
);

registerDetailPanel(
  "core-discussion:conversation",
  lazy(() => import("../features/core-discussion/panel").then((m) => ({ default: m.DiscussionPanel }))),
);

registerDetailPanel(
  "core-record-access:access",
  lazy(() => import("../features/core-record-access/panel").then((m) => ({ default: m.RecordAccessPanel }))),
);

registerDetailPanel(
  "core-files:files",
  lazy(() => import("../features/core-files/panel").then((m) => ({ default: m.FilesPanel }))),
);

registerDetailPanel(
  "knowledge:documents",
  lazy(() => import("../features/knowledge/panel").then((m) => ({ default: m.KnowledgeDocumentsPanel }))),
);

registerDetailPanel(
  "core-documents:documents",
  lazy(() => import("../features/core-documents/panel").then((m) => ({ default: m.DocumentsPanel }))),
);

// Links are the kernel's own (pairings), so platform-web declares this panel
// (KERNEL_PANELS) rather than a module.
registerDetailPanel(
  "platform:entries",
  lazy(() => import("../features/entries/EntriesPanel").then((m) => ({ default: m.EntriesPanel }))),
);

registerDetailPanel(
  "platform:links",
  lazy(() => import("../features/links/panel").then((m) => ({ default: m.LinksPanel }))),
);

registerDetailPanel(
  "platform:vault-documents",
  lazy(() => import("../features/vault/RecordVaultDocuments").then((m) => ({ default: m.RecordVaultDocuments }))),
);

registerDetailPanel(
  "core-activity-log:history",
  lazy(() => import("../features/core-activity-log/history").then((m) => ({ default: m.HistoryPanel }))),
);

registerDetailPanel(
  "core-maintenance:renewals",
  lazy(() => import("../features/core-maintenance/renewals").then((m) => ({ default: m.MaintenanceRenewalsPanel }))),
);

registerDetailPanel(
  "core-maintenance:schedules",
  lazy(() => import("../features/core-maintenance/schedules").then((m) => ({ default: m.MaintenanceSchedulesPanel }))),
);

registerDetailPanel(
  "core-shipments:shipment",
  lazy(() => import("../features/core-shipments/shipment").then((m) => ({ default: m.ShipmentPanel }))),
);

registerDetailPanel(
  "core-devices:readings",
  lazy(() => import("../features/core-devices/readings").then(m => ({ default: m.ReadingsPanel }))),
);

registerDetailPanel("digifab:instrument",lazy(()=>import("../features/digifab/bench").then(m=>({default:m.BenchPanel}))));

// What the module owning a saved view's records, or a tag's things, puts in
// its header. They registered in panels/registry.tsx, which only some pages
// import, so a view opened first drew its Export and then What's still here?
// arrived beside it whenever another page's code happened to load (#6881).
registerViewToolbar(
  "inventory:stocktake-view",
  lazy(() => import("../features/inventory/stocktakeView").then((m) => ({ default: m.StocktakeViewControl }))),
);

registerTagToolbar(
  "inventory:recount-tag",
  lazy(() => import("../features/inventory/recountTag").then((m) => ({ default: m.RecountTagControl }))),
);

// Last: what is registered is all there will be.
panelRegistrationsDone();
