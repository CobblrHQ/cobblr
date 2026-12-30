import type { RecordTemplate, ReceiptDraftConfig } from "@cobblr/platform-contract/record-creation";
// Inventory module's UI export. The web host imports this from
// "@cobblr/inventory/ui" and mounts <InventoryUI /> inside its
// React Router tree, wrapping it with InventoryProvider so the
// pages can pull api + orgSlug from context.
//
// The host also reads `navItems` to render the module's nav entries
// in the platform shell.

import type { ConnectorImportDecl } from "@cobblr/platform-contract";
import { Routes, Route, NavLink, useLocation, useSearchParams } from "react-router-dom";
import { Boxes } from "lucide-react";
import { CollectionHeader, stillAsking } from "@cobblr/platform-web";
// Side-effect: registers the inventory "at a glance" dashboard tile through
// platform-web's registerDashboardWidget seam when this UI bundle loads.
import "./DashboardWidget";
import { InventoryProvider, useInventory, type ParentConfig } from "./context";
import type { CountWords } from "@cobblr/platform-contract";
import { PartsListPage } from "./PartsListPage";
import { FamilyPage } from "./FamilyPage";
import { SheetSearch } from "./SheetSearch";
import { SettingsPage } from "./SettingsPage";
import { ExpiringPage } from "./ExpiringPage";
import { RecountPage } from "./RecountPage";
import { useQuery } from "@tanstack/react-query";

// Re-export the NewPartDialog + Provider so the portal shell can
// mount a per-view create button when the user has the
// inventory:create-part capability. Wraps the dialog with the same
// InventoryProvider the admin shell uses.
export { NewPartDialog } from "./NewPartDialog";
export { InventoryProvider } from "./context";
export { InventoryApi } from "./api";
export { WhatsStillHereButton, WhatsStillHereSheet } from "./WhatsStillHere";
export type { StockDetail } from "./api";
export { formatStockAmount } from "../stock-shapes";
export type { StockView } from "../api/stock-shapes";

export const navItems = [
  { label: "Inventory", path: "/inventory", icon: Boxes },
];

interface InventoryUIProps {
  orgSlug: string;
  getToken: () => string | null;
  /** When set, scopes every parts query to this module instance — the
   *  page renders that instance's items, isolated from the others. */
  instance?: string;
  /** Heading to show (the instance's display label). Default
   *  "inventory" = the default instance. */
  displayName?: string;
  /** Singular noun for the add button + create modal ("yarn" → "New yarn"). */
  itemNoun?: string;
  /** Plural noun for lists / search / counts ("Film" → "films"). */
  itemNounPlural?: string;
  /** Default unit for new items (e.g. "skein"). */
  qtyUnit?: string;
  /** The unit words the table declares, with plurals (see context). */
  countWords?: readonly CountWords[];
  /** When items belong to a parent "type" in another instance (Spool → Filament
   *  type), the forms show a parent picker + write an `instance-of` pairing. */
  parent?: ParentConfig;
  /** The table's "Import from <service>" button, when its bundle declares one. */
  recordTemplates?: RecordTemplate[];
  receiptDraft?: ReceiptDraftConfig;
  connectorImport?: ConnectorImportDecl;
  storageTracking?: boolean;
  pasteTracking?: boolean;
  /** One line under the title saying what goes in the table. */
  hint?: string | null;
  /** This is a TYPE collection with a collection of things of those types
   *  (Filament Types → Spools): the list page is one card per type with its
   *  things as rows. `childPath` is the things' own table, `tablePath` this
   *  collection as a plain table (`?as=table`). */
  family?: { childPath: string; tablePath: string };
}

export function InventoryUI({ orgSlug, getToken, instance, displayName, itemNoun, itemNounPlural, qtyUnit, countWords, parent, connectorImport, recordTemplates, receiptDraft, storageTracking, pasteTracking, hint, family }: InventoryUIProps) {
  return (
    <InventoryProvider orgSlug={orgSlug} getToken={getToken} instance={instance} itemNoun={itemNoun} itemNounPlural={itemNounPlural} qtyUnit={qtyUnit} countWords={countWords} parent={parent} recordTemplates={recordTemplates} receiptDraft={receiptDraft} connectorImport={connectorImport} storageTracking={storageTracking} pasteTracking={pasteTracking}>
      <div className="space-y-4" data-touch-legible>
        <Header title={displayName ?? "inventory"} hint={hint} listLabel={family ? displayName : undefined} />
        <Routes>
          {/* Both render the list; parts/:id additionally opens the
              detail MODAL (D4) — the list stays mounted underneath,
              mirroring machines. */}
          <Route index element={family ? <FamilyOrTable family={family} /> : <PartsListPage />} />
          <Route path="parts/:id" element={<PartsListPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="expiring" element={<ExpiringPage />} />
          <Route path="recounts/:id" element={<RecountPage />} />
          {/* Bundle setup-cards / next-steps deep-link to
              /instances/<name>/items (mirroring the API path
              /orgs/:slug/instances/:name/items). That UI path had no
              matching route, so it rendered the Header + a blank below.
              Map it — and any other stray instance sub-path — to the
              list so a deep-link never dead-ends on a blank page. */}
          <Route path="items" element={<PartsListPage />} />
          <Route path="items/:id" element={<PartsListPage />} />
          <Route path="*" element={<PartsListPage />} />
        </Routes>
      </div>
    </InventoryProvider>
  );
}

/** A type collection opens on its family page; `?as=table` is the plain table. */
function FamilyOrTable({ family }: { family: { childPath: string; tablePath: string } }) {
  const [params] = useSearchParams();
  return params.get("as") === "table" ? <PartsListPage /> : <FamilyPage childPath={family.childPath} tablePath={family.tablePath} />;
}

function Header({ title, hint, listLabel: named }: { title: string; hint?: string | null; listLabel?: string }) {
  const { entityKind } = useInventory();
  return (
    // The default inventory page reads "// parts // settings". On a skinned
    // instance (Yarn) "parts" is the wrong noun, but settings still has to be
    // reachable — it's where you edit a list's dropdown options (otherwise
    // there's no findable "config area"). So keep a settings link either way.
    <CollectionHeader
      title={title}
      hint={hint} kind={entityKind} exportCsv={false}
      nav={<InventoryTabs listLabel={named} />}
    />
  );
}

/** The collection's own tabs (its list, Going off, Settings) for a page that
 *  draws its own header: a collection that opens on a saved view (Groceries'
 *  "What's on hand") would otherwise have no way to Going off or Settings,
 *  which only the module's own page showed. */
export function InventoryViewTabs(props: { orgSlug: string; getToken: () => string | null; instance?: string; itemNoun?: string; itemNounPlural?: string }) {
  return (
    <InventoryProvider orgSlug={props.orgSlug} getToken={props.getToken} instance={props.instance} itemNoun={props.itemNoun} itemNounPlural={props.itemNounPlural}>
      <InventoryTabs />
    </InventoryProvider>
  );
}

function InventoryTabs({ listLabel: named }: { listLabel?: string }) {
  // The list tab is named after WHAT IT HOLDS. The noun is already in context
  // (every instance declares it) and the tabs used to throw it away: a base
  // inventory hardcoded "Parts" and a skinned instance fell back to the generic
  // "List", so Yarn's tab read "List" instead of "Skeins" (reported 2026-08-01).
  const { itemNounPlural } = useInventory();
  const listLabel = named
    ? named
    : itemNounPlural
      ? itemNounPlural.charAt(0).toUpperCase() + itemNounPlural.slice(1)
      : "Items";
  // Underline TABS, not "// path" links. Prefixing each with "//" made a pair of
  // peers read as a breadcrumb - as though Settings lived under Parts.
  const cls = ({ isActive }: { isActive: boolean }) =>
    "h-9 inline-flex items-center border-b-2 transition " +
    (isActive
      ? "border-accent text-content dark:text-mortar-100 font-semibold"
      : "border-transparent text-faint dark:text-slate-500 hover:text-content dark:hover:text-mortar-200");
  // Link the tabs ABSOLUTELY off the instance/module base — everything up
  // through ".../instances/<name>" (or ".../inventory"). InventoryUI's inner
  // <Routes> mounts under a splat, so a RELATIVE `to="settings"` resolves
  // against the *current* path and re-clicking appended forever
  // (/settings/settings/settings…); `to="."` self-referenced so "list" did
  // nothing from the settings page. An absolute base fixes both and also
  // recovers from an already-broken URL.
  const { pathname } = useLocation();
  const base =
    pathname.match(/^.*\/instances\/[^/]+/)?.[0] ??
    pathname.match(/^.*\/inventory/)?.[0] ??
    pathname.replace(/\/(settings|items|parts|expiring)(\/.*)?$/, "");
  // "Going off" only where something is dated: a box of screws has no tab
  // for a question it cannot have.
  const { api } = useInventory();
  const dated = useQuery({ queryKey: ["inventory-expiring", 30], queryFn: () => api.stockExpiring(30), staleTime: 60_000, meta: { kinds: "*" } });
  const goingOff = (dated.data?.places ?? []).reduce((n, p) => n + p.lots.length, 0);
  const onExpiring = /\/expiring$/.test(pathname);
  // "Find a sheet" only where the workspace holds sheet stock: a set collection
  // has no question about laser sheets to ask.
  const sheets = useQuery({ queryKey: ["inventory-sheet-any"], queryFn: () => api.findSheets({}), staleTime: 60_000 });
  const hasSheets = (sheets.data?.total ?? 0) > 0;
  return (
    <>
      <NavLink to={base} end className={cls}>{listLabel}</NavLink>
      <NavLink to={`${base}/settings`} className={cls}>Settings</NavLink>
      {/* After Settings, and both at once when both have answered: arriving
          one by one before it, Find a sheet pushed Settings 117 px along the
          row under a finger (#7790). */}
      {!stillAsking(dated) && !stillAsking(sheets) && <>
      {(goingOff > 0 || onExpiring) && (
        <NavLink to={`${base}/expiring`} className={cls}>
          Going off{goingOff > 0 ? ` (${goingOff})` : ""}
        </NavLink>
      )}
      {hasSheets && <SheetSearch />}
      </>}
    </>
  );
}

export default InventoryUI;

// The figures a stock row derives from its count, for any screen that steps
// one (a saved view's row stepper redraws its row through the same rules).
export { availableOnHand, withCount, type CountedRow } from "../stock-derived";
