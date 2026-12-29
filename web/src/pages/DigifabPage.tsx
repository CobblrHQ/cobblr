import type { FilamentSource } from "@cobblr/platform-contract/filament-sources";
import { JobFilamentSources, NewJobFilamentSources, FilamentSourceSummary } from "../features/digifab/FilamentSources";
import { withArticle } from "@cobblr/platform-contract/plural";
import { productName, useSentWords, editOf, QueryError, NumberInput, MutationError } from "@cobblr/platform-web";
import { jobDisplayName } from "../features/digifab/jobDisplayName";
import { useEnabledModules } from "../lib/useEnabledModules";
import { bridgeDisplayName } from "../lib/bridge-choice";
import { useJobStartReview } from "../features/digifab/startReview";
import { LaserLayoutPlanner } from "../features/digifab/LaserLayout";
import { LaserMaterialForm } from "../features/digifab/laserMaterial";
import { AnchoredPopover, ContributedDetailPanels, FieldPack, fieldNeed, RecordFormModal, changeWorkspaceShape, DragInput, Lightbox, Modal, useToast, useConfirm, usePageTitle, useImageSrc, SecretInput, EntityPhoto, FilePreview, AddressInput, SearchInput, CustomFieldsPanel, NumberField, OnceQuiet, SegmentedChoice } from "@cobblr/platform-web";
// /configuration/digifab — Digital Fabrication. Manage connections to the
// software that runs your machines (FDM Monster, OctoPrint, …): add one,
// test it, list its printers, link printers to machines, and run the job
// queue. Sending a file to be made is a deliberate action — the Send
// button is behind an explicit confirm. We send files, never drive hardware.

import { cancelOutcome, canCancelJob } from "../lib/digifab-cancel";
import { useState, useMemo, useEffect, useRef, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useInfiniteQuery, useQueryClient, useQueries } from "@tanstack/react-query";
import { Plus, Trash2, Wifi, Printer, RefreshCw, Send, ListChecks, Boxes, X, ListPlus, ChevronRight, Share2, Ban, Layers, Sliders } from "lucide-react";
import { api, type DigifabConnection, type DigifabJob, type DigifabFleet, type BambuMode, type DigifabLibraryItem, type DigifabHistory, type DigifabRun, type DigifabFailureConfig, type DigifabDetector, type DigifabDetectorCatalogEntry } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { useCan, useRoleAtLeast } from "../lib/can";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { PrintUpdatesPanel } from "./PrintUpdatesPanel";
import { Combobox } from "../components/Combobox";
import { BambuSignInAgainButton, BambuSignInAgainModal } from "../components/BambuSignInAgain";
import { bambuSignInExpired } from "../lib/bambu-sign-in";
import { TimelapsePanel, TIMELAPSE_QUERY } from "../features/digifab/TimelapsePanel";
import { PurgePanel } from "../features/digifab/PurgePanel";
import { SlicerConnect } from "../features/digifab/slicerConnect";
import { CreateConnectionModal, FleetView, PrintDetailModal, LIBRARY_DRAG_MIME, fetchAllMachines } from "../features/digifab/fleet";
import { useReprint } from "../features/digifab/useReprint";
import { AtAnotherAddress, ConnectPrinterModal, NotOnTheFloor, type ConnectPreset } from "../features/digifab/NotOnTheFloor";
import { dayLabel } from "@cobblr/platform-contract/day";
import { centsFromAmount, formatMoney } from "@cobblr/platform-contract/money";
import { HourRateEditor } from "../features/digifab/HourRate";
import { textHas } from "@cobblr/platform-contract/search-text";
import { errorSentence } from "@cobblr/platform-web";
import { serverAddressToSave } from "@cobblr/platform-contract/typed-link";
import { copySaying } from "@cobblr/platform-web/copy-text";

/** What a Start confirm says: that it starts a machine, and how to stop it. It said a print "can't be stopped
 *  from here" beside a job that offers Pause and Cancel (#6785). */
export function startPrintWarning(machine: string | null, count: number): string {
  const what = count === 1 ? "the print" : "the prints";
  const where = machine ? `This uploads the file and queues it on "${machine}".` : "This uploads each file and queues it on its machine.";
  return `${where} On a live farm it physically starts ${what}. To stop ${count === 1 ? "it" : "one"}, pause or cancel the job here, or stop it at the printer.`;
}

export function DigifabPage({
  setupOnly = false,
  embedded = false,
}: { setupOnly?: boolean; embedded?: boolean } = {}) {
  usePageTitle("Digital Fabrication");
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [createOpen, setCreateOpen] = useState(false);
  const [driversOpen, setDriversOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [editConn, setEditConn] = useState<DigifabConnection | null>(null);
  // Setting machines up (connections, drivers, a farm import, sharing) is the
  // admin tier's, as its routes say; testing a connection and turning the
  // module on are their own actions (#7892).
  const setsUp = useRoleAtLeast(ADMIN_TIER);
  const canTest = useCan("digifab:test-connection");
  const canEnable = useCan("platform:enable-module");
  // IA (the author: "a bit much to have it all there"): the page distinguishes OPERATE
  // (floor + queue + library + history — daily) from SETUP (connections, pools,
  // print-update rules — set-once). Floor is the page; Setup is one click away.
  // setupOnly (settings route /configuration/digifab): the FLOOR is an
  // operate surface and doesn't belong in Configuration — settings shows the
  // set-once plumbing only; the floor lives at /digifab (the author, 2026-07-03).
  // A link to one job (?job=, the job's detail route) opens on the floor,
  // where its queue is, whatever tab was last open (#7903).
  const [params] = useSearchParams();
  // ?bambu_sign_in=<connection id>: the link the assistant's sign-in-again action
  // answers with opens Sign in again on that connection.
  const [signInAgainId, setSignInAgainId] = useState<string | null>(() => params.get("bambu_sign_in"));
  // ?connect=<kind>&name=&host=&machine=: the link the assistant's Add a machine
  // connection answers with for a printer that needs a key or code typed here,
  // and the link behind Connect on a printer that is not on the floor yet.
  const [connectPreset, setConnectPreset] = useState<ConnectPreset | null>(() => params.has("connect")
    ? { kind: params.get("connect") || null, name: params.get("name") ?? "", host: params.get("host") ?? "", machineId: params.get("machine") || null, bridge: params.get("bridge") }
    : null);
  const [tab, setTab] = useState<"floor" | "setup">(() =>
    setupOnly ? "setup" : !params.get("job") && !params.get("print") && localStorage.getItem("cobblr.digifab.tab") === "setup" ? "setup" : "floor");
  const pickTab = (t: "floor" | "setup") => {
    localStorage.setItem("cobblr.digifab.tab", t);
    setTab(t);
    // A tab switch is a natural "what changed?" moment — refresh the connection
    // list so setup-side additions show on the floor immediately (and vice versa).
    void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
  };
  // Inline-expand a connection's printers as a children list (no modal) — fewer clicks, fewer overlays.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggleExpanded = (id: string) => setExpanded((prev) => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });

  // Is digifab actually enabled here? If not, the whole page is inert — every
  // action fails at submit with a toast — so gate it behind an enable prompt
  // instead of rendering a fully-interactive dead page (audit B2.6).
  const modules = useQuery({
    queryKey: ["org-modules", activeSlug],
    queryFn: () => api.orgModules(activeSlug),
    enabled: !!activeSlug,
  });
  const digifabEnabled = modules.data?.items.find((m) => m.name === "digifab")?.enabled;
  const enableDigifab = useMutation({
    mutationFn: () => changeWorkspaceShape(qc, activeSlug, () => api.enableModule(activeSlug, "digifab")),
    onSuccess: () => {
      toast.success("Digital Fabrication enabled");
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const list = useQuery({
    queryKey: ["digifab-connections", activeSlug],
    queryFn: () => api.listDigifabConnections(activeSlug),
    // On, not "not known to be off": while the module list loads, a read
    // here is refused (409) in every workspace without Digital Fabrication.
    enabled: !!activeSlug && digifabEnabled === true,
  });

  const test = useMutation({
    mutationFn: (id: string) => api.testDigifabConnection(activeSlug, id),
    onSuccess: (r) => {
      toast[r.ok ? "success" : "error"](
        r.ok ? `Connected${r.capabilities?.routing ? " · routing supported" : ""}` : `Failed: ${r.detail ?? "unknown"}`,
      );
      void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const del = useMutation({
    mutationFn: (id: string) => api.deleteDigifabConnection(activeSlug, id),
    onSuccess: () => {
      toast.success("Connection removed");
      void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const bridges = useQuery({ queryKey: ["edge-bridges", activeSlug], queryFn: () => api.listEdgeBridges(activeSlug), enabled: !!activeSlug && digifabEnabled === true, refetchInterval: 8000 });
  const bridgeName = (id: unknown) => bridgeDisplayName(bridges.data?.bridges.find(b => b.bridge === (typeof id === "string" ? id : null)) || { bridge: typeof id === "string" ? id : null, name: null });
  const items = list.data?.items ?? [];
  // Per-mode capability table (cloud/lan/hybrid) so each Bambu connection can show
  // what it can do — monitor vs control — instead of leaving it a mystery.
  const bambuCaps = useQuery({
    queryKey: ["bambu-capabilities", activeSlug],
    queryFn: () => api.getBambuCapabilities(activeSlug),
    enabled: !!activeSlug && items.some((c) => c.type === "bambu"),
    staleTime: 60 * 60 * 1000,
  });

  if (digifabEnabled === false) {
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-baseline gap-3 border-b border-line dark:border-slate-700 pb-3">
          <h1 className="text-2xl font-semibold text-content dark:text-mortar-100">Digital Fabrication</h1>
        </div>
        <div className="max-w-lg rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-6 text-center">
          <Printer size={28} className="mx-auto text-faint mb-3" />
          <p className="text-sm text-content dark:text-mortar-100 font-medium mb-1">Digital Fabrication isn't enabled yet</p>
          <p className="text-sm text-muted dark:text-slate-400 mb-4">
            Connect to the software that runs your machines (FDM Monster, OctoPrint, Bambu, a LAN bridge…), send files to be
            made, and track jobs to completion.
          </p>
          {canEnable ? (
            <button
              onClick={() => enableDigifab.mutate()}
              disabled={enableDigifab.isPending}
              className="inline-flex items-center gap-2 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-4 py-2 text-sm transition disabled:opacity-50"
            >
              <Plus size={15} /> {enableDigifab.isPending ? "Enabling…" : "Enable Digital Fabrication"}
            </button>
          ) : (
            <p className="text-sm text-muted dark:text-slate-400">An owner, an admin or an editor of this workspace turns it on.</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="digifab-page">
      <div className={"flex flex-wrap items-center gap-2 sm:gap-3 " + (embedded ? "" : "border-b border-line dark:border-slate-700 pb-3")}>
        {!embedded && (
          <h1 className="text-2xl font-semibold text-content dark:text-mortar-100">Digital Fabrication</h1>
        )}
        <span className="text-sm text-muted dark:text-slate-400">{items.length} connection{items.length === 1 ? "" : "s"}</span>
        <div className="flex-1" />
        {!setupOnly && (
          <Link to="/makes" className="text-sm text-accent hover:underline">
            Makes
          </Link>
        )}
        {setupOnly ? (
          <Link to="/digifab" className="text-sm text-accent hover:underline">
            Open the shop floor →
          </Link>
        ) : (
        <SegmentedChoice
          label="Floor or setup"
          value={tab}
          onChange={pickTab}
          options={[
            { value: "floor", label: "Floor" },
            { value: "setup", label: "Setup" },
          ]}
        />
        )}
      </div>

      {/* ── FLOOR — the operate surface: what runs, what's queued, what to print. ── */}
      {!setupOnly && tab === "floor" && (
        <>
          <Link to="/digifab/production" className="inline-flex min-h-11 items-center rounded border border-line px-4 py-2">Production test</Link>
          <Link to="/digifab/embroidery" className="inline-flex min-h-11 items-center rounded border border-line px-4 py-2">Embroidery</Link>
          <Link to="/digifab/manager" className="inline-flex min-h-11 items-center rounded border border-line px-4 py-2">Floor manager</Link>
          {list.isError && <QueryError what="machines" onRetry={() => void list.refetch()} />}
          {items.length === 0 && list.isSuccess && (
            <div className="max-w-lg rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-6 text-center">
              <Printer size={26} className="mx-auto text-faint mb-3" />
              <p className="text-sm text-content dark:text-mortar-100 font-medium mb-1">No machines connected yet</p>
              <p className="text-sm text-muted dark:text-slate-400 mb-4">
                Point {productName()} at the software that runs your machines - FDM Monster, OctoPrint, Bambu, a LAN bridge.
              </p>
              {setsUp ? (
                <button onClick={() => pickTab("setup")} className="inline-flex items-center gap-2 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-4 py-2 text-sm transition">
                  <Plus size={15} /> Open Setup
                </button>
              ) : (
                <p className="text-sm text-muted dark:text-slate-400">An owner, an admin or an editor of this workspace connects them.</p>
              )}
            </div>
          )}
          {/* The fleet, the queue and the library each fill in from their own
              answers, and each one arriving pushed the buttons below it
              (#7794): drawn together once the floor has stopped asking. */}
          <OnceQuiet className="space-y-4">
            {digifabEnabled === true && <NotOnTheFloor slug={activeSlug} />}
            {digifabEnabled === true && <AtAnotherAddress slug={activeSlug} />}
            {(list.isLoading || items.length > 0) && <FleetView slug={activeSlug} />}
            {items.length > 0 && <ProductionRunsSection slug={activeSlug} />}
            {items.length > 0 && <PrintQueueSection connections={items} />}
            {items.length > 0 && <LibrarySection slug={activeSlug} />}
            {items.length > 0 && <PrintHistorySection slug={activeSlug} />}
          </OnceQuiet>
        </>
      )}

      {/* ── SETUP — set-once plumbing: connections, pools, notification rules. ── */}
      {tab === "setup" && (
        <>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-muted dark:text-slate-400 flex-1 min-w-[min(100%,16rem)]">
          Connect to the software that runs your machines - FDM Monster, OctoPrint, and friends - then group them into pools
          and wire up print updates.
        </p>
        {setsUp && (
          <>
        <button
          onClick={() => setBulkOpen(true)}
          className="inline-flex items-center gap-2 rounded border border-line dark:border-slate-600 hover:border-accent text-content dark:text-mortar-200 px-3 py-1.5 text-sm transition"
          title="Add several printers at once (paste a list of URLs)"
        >
          <ListPlus size={14} /> Add several
        </button>
        <button
          onClick={() => setImportOpen(true)}
          className="inline-flex items-center gap-2 rounded border border-line dark:border-slate-600 hover:border-accent text-content dark:text-mortar-200 px-3 py-1.5 text-sm transition"
          title={`Migrate an FDM Monster farm into ${productName()}`}
        >
          <Boxes size={14} /> Import farm
        </button>
        <button
          onClick={() => setDriversOpen(true)}
          className="inline-flex items-center gap-2 rounded border border-line dark:border-slate-600 hover:border-accent text-content dark:text-mortar-200 px-3 py-1.5 text-sm transition"
        >
          <Boxes size={14} /> Drivers
        </button>
        {items.some((c) => c.type === "edge_adapter") && (
          <button
            onClick={() => setShareOpen(true)}
            className="inline-flex items-center gap-2 rounded border border-line dark:border-slate-600 hover:border-accent text-content dark:text-mortar-200 px-3 py-1.5 text-sm transition"
          >
            <Share2 size={14} /> Share machines
          </button>
        )}
        <button
          onClick={() => setCreateOpen(true)}
          className="inline-flex items-center gap-2 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-3 py-1.5 text-sm transition"
        >
          <Plus size={14} /> Add connection
        </button>
          </>
        )}
      </div>

      <OnceQuiet className="space-y-4">
      <h2 className="text-sm font-semibold text-content dark:text-mortar-100 pt-2">Connections</h2>
      {list.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {list.isError && <QueryError what="this list" onRetry={() => void list.refetch()} />}
      {items.length === 0 && list.isSuccess && (
        <div className="text-sm text-muted dark:text-slate-400 italic">
          No connections yet. Add one to point {productName()} at your machine manager.
        </div>
      )}

      <ul className="border border-line dark:border-slate-700 rounded divide-y divide-line dark:divide-slate-800">
        {items.map((c) => {
          const isOpen = expanded.has(c.id);
          return (
          <li key={c.id} className="px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                aria-label={isOpen ? "Hide printers" : "Show printers"}
                onClick={() => toggleExpanded(c.id)}
                title={isOpen ? "Hide printers" : "Show printers"}
                className="text-faint hover:text-accent transition p-0.5 shrink-0"
              >
                <ChevronRight size={15} className={"transition-transform " + (isOpen ? "rotate-90" : "")} />
              </button>
              <Printer size={16} className="text-faint shrink-0" />
              <div className="flex-1 min-w-0 basis-16 cursor-pointer" onClick={() => toggleExpanded(c.id)}>
                <div className="text-sm font-medium text-content dark:text-mortar-100 truncate flex items-center gap-2">
                  <span>{c.label}</span>
                  <span className="text-[10px] uppercase tracking-wider text-faint">{c.type === "edge_adapter" ? "Your bridge" : c.type === "bambu" ? "Bambu" : c.type}</span>
                  {c.capabilities?.routing && (
                    <span className="text-[10px] font-mono text-moss-600 dark:text-moss-400">routing</span>
                  )}
                  {c.type === "bambu" && (() => {
                    const mode = (typeof c.config?.mode === "string" ? c.config.mode : "cloud") as BambuMode;
                    const caps = bambuCaps.data?.modes[mode];
                    if (!caps) return null;
                    // Cloud has only PARTIAL control (light/pause/stop) — full
                    // control comes over LAN (lan/hybrid). Say so honestly rather
                    // than a blanket "control".
                    const summary = mode === "cloud" ? "monitor + light/pause" : "full control";
                    const full = mode !== "cloud";
                    return (
                      <span title={caps.note} className={"text-[10px] font-mono px-1 rounded cursor-help " + (full ? "text-moss-600 dark:text-moss-400" : "text-amber-600 dark:text-amber-400")}>
                        {mode} · {summary}
                      </span>
                    );
                  })()}
                </div>
                {c.type === "edge_adapter" ? <div className="text-xs text-muted">{c.config?.driver === "lightburn" ? "Laser" : "Machine"} on {bridgeName(c.config?.bridge)}</div> : <div className="text-[11px] text-faint truncate">{c.base_url}</div>}
                {c.type === "edge_adapter" && <details className="text-xs text-faint" onClick={event => event.stopPropagation()}><summary>Connection details</summary><p>{c.type} · {c.base_url}</p><p>Bridge id: {typeof c.config?.bridge === "string" ? c.config.bridge : "main"}</p></details>}
                {c.last_sync_status && (
                  <div className={"text-[11px] " + (c.last_sync_status === "ok" ? "text-moss-600 dark:text-moss-400" : "text-ember-500")}>
                    {c.last_sync_status === "ok" ? "✓ reachable" : c.last_sync_status}
                  </div>
                )}
                {setsUp && c.type === "bambu" && bambuSignInExpired(c.last_sync_status) && (
                  <div><BambuSignInAgainButton connectionId={c.id} label={c.label} className="min-h-11 inline-flex items-center rounded bg-cobble-600 px-3 text-sm font-medium text-white hover:bg-cobble-700" /></div>
                )}
                {setsUp && c.type === "bambu" && !bambuSignInExpired(c.last_sync_status) && (
                  <div><BambuSignInAgainButton connectionId={c.id} label={c.label} className="min-h-11 inline-flex items-center rounded border border-line px-3 text-sm text-accent hover:bg-subtle dark:border-slate-600" /></div>
                )}
              </div>
              {/* Together, so larger text moves all three under the name, never one of them. */}
              <div className="ml-auto flex shrink-0 items-center gap-2">
              {canTest && <button
                aria-label="Test connection"
                onClick={() => test.mutate(c.id)}
                disabled={test.isPending}
                title="Test connection"
                className="text-faint hover:text-accent transition p-1.5 disabled:opacity-50"
              >
                {test.isPending && test.variables === c.id ? <RefreshCw size={15} className="animate-spin" /> : <Wifi size={15} />}
              </button>}
              {setsUp && <>
              <button
                aria-label="Edit connection (rename / host / credentials / enable)"
                onClick={() => setEditConn(c)}
                title="Edit connection (rename / host / credentials / enable)"
                className="text-faint hover:text-accent transition p-1.5"
              >
                <Sliders size={15} />
              </button>
              <button disabled={del.isPending}
                aria-label="Remove"
                onClick={async () => {
                  const ok = await confirm({
                    title: `Remove "${c.label}"?`,
                    message: "Deletes the connection + its stored credentials, and cancels/unlinks any jobs, pool members and links that depended on it. Job history isn't sent anywhere.",
                    confirmLabel: "Remove",
                    destructive: true,
                  });
                  if (ok) del.mutate(c.id);
                }}
                title="Remove"
                className="text-faint hover:text-ember-500 transition p-1.5"
              >
                <Trash2 size={15} />
              </button>
              </>}
              </div>
            </div>
            {isOpen && (
              <div className="mt-2 ml-7 border-l-2 border-line dark:border-slate-700 pl-3">
                <ConnectionPrinters connection={c} />
              </div>
            )}
          </li>
          );
        })}
      </ul>

      {items.length > 0 && <SetupPanels slug={activeSlug} />}
      </OnceQuiet>
        </>
      )}

      {setsUp && connectPreset && <ConnectPrinterModal slug={activeSlug} preset={connectPreset} onClose={() => setConnectPreset(null)} />}
      {setsUp && signInAgainId && (() => {
        const target = items.find((c) => c.id === signInAgainId && c.type === "bambu");
        return target ? <BambuSignInAgainModal connectionId={target.id} label={target.label} onClose={() => setSignInAgainId(null)} /> : null;
      })()}
      {editConn && (
        <ConnectionEditModal
          connection={editConn}
          onClose={() => setEditConn(null)}
          onSaved={() => {
            void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
            setEditConn(null);
          }}
        />
      )}
      {createOpen && (
        <CreateConnectionModal
          types={list.data?.types ?? ["fdm_monster", "mock"]}
          typeNames={list.data?.type_names}
          onClose={() => setCreateOpen(false)}
          onCreated={() => {
            void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
            setCreateOpen(false);
          }}
        />
      )}
      {driversOpen && <DriversModal onClose={() => setDriversOpen(false)} />}
      {shareOpen && <ShareMachinesModal slug={activeSlug} edgeConns={items.filter((c) => c.type === "edge_adapter")} onClose={() => setShareOpen(false)} />}
      {importOpen && (
        <FdmmImportModal
          slug={activeSlug}
          onClose={() => setImportOpen(false)}
          onDone={() => {
            void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
            void qc.invalidateQueries({ queryKey: ["digifab-pools", activeSlug] });
            void qc.invalidateQueries({ queryKey: ["digifab-fleet", activeSlug] });
          }}
        />
      )}
      {bulkOpen && (
        <BulkAddModal
          slug={activeSlug}
          onClose={() => setBulkOpen(false)}
          onDone={() => {
            void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
            void qc.invalidateQueries({ queryKey: ["digifab-pools", activeSlug] });
            void qc.invalidateQueries({ queryKey: ["digifab-fleet", activeSlug] });
          }}
        />
      )}
    </div>
  );
}

// Install / list / remove machine-manager drivers. Built-ins ship in code;
// Share a checklist of your edge-bridge machines with another Cobblr workspace.
// Pick which machines, choose read (monitor) vs write (control), generate a
// one-time link. The friend's workspace never gets your machine's credentials —
// it's a scoped, revocable pointer through your bridge. Existing grants list with
// live status + a one-click revoke.
function ShareMachinesModal({ slug, edgeConns, onClose }: { slug: string; edgeConns: DigifabConnection[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<"read" | "write">("read");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [expiry, setExpiry] = useState<"7" | "30">("7");
  const [link, setLink] = useState<string | null>(null);
  const shares = useQuery({ queryKey: ["edge-shares", slug], queryFn: () => api.listEdgeShares(slug) });
  const create = useMutation({
    // GATED-BY: ShareMachinesModal: DigifabPage opens this only from its Setup buttons drawn when useRoleAtLeast(ADMIN_TIER) (setsUp)
    mutationFn: () => api.createEdgeShare(slug, { label: label.trim(), scope, instance_ids: [...picked], expires_in_days: Number(expiry) }),
    onSuccess: (r) => {
      setLink(`${window.location.origin}/join-machines/${r.owner_org}/${r.token}`);
      setLabel(""); setPicked(new Set());
      void qc.invalidateQueries({ queryKey: ["edge-shares", slug] });
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't create the share")),
  });
  const revoke = useMutation({
    // GATED-BY: ShareMachinesModal: DigifabPage opens this only from its Setup buttons drawn when useRoleAtLeast(ADMIN_TIER) (setsUp)
    mutationFn: (id: string) => api.revokeEdgeShare(slug, id),
    onSuccess: () => { toast.success("Access revoked"); void qc.invalidateQueries({ queryKey: ["edge-shares", slug] }); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't revoke")),
  });
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const field = "w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const lbl = "block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1";
  const shares_ = shares.data?.items ?? [];
  return (
    <Modal open onClose={onClose} title="Share machines" size="md">
      <div className="space-y-3">
        <p className="text-[13px] text-muted dark:text-slate-400">
          Invite someone to machines on your bridge. You send a link; they choose which of their own
          workspace(s) to add the machines to. Your printer's credentials never leave your workspace,
          and one revoke cuts off every workspace that joined.
        </p>
        <label className="block">
          <span className={lbl}>Name this share</span>
          <input value={label} onChange={(e) => { setLabel(e.target.value); setLink(null); }} placeholder="e.g. your club" className={field} autoFocus />
        </label>
        <div>
          <span className={lbl}>Machines to share</span>
          <div className="border border-line dark:border-slate-700 rounded divide-y divide-line dark:divide-slate-800 max-h-44 overflow-y-auto">
            {edgeConns.map((c) => (
              <label key={c.id} className="flex items-center gap-2 px-2.5 py-1.5 cursor-pointer hover:bg-subtle dark:hover:bg-slate-800/50">
                <input type="checkbox" checked={picked.has(c.id)} onChange={() => { toggle(c.id); setLink(null); }} className="accent-cobble-600" />
                <span className="text-sm text-content dark:text-mortar-100">{c.label}</span>
              </label>
            ))}
          </div>
        </div>
        <div>
          <span className={lbl}>Permission</span>
          <div className="grid grid-cols-2 gap-2">
            {([
              { id: "read", title: "Read only", note: "Watch status, temps & progress. Can't send or stop prints." },
              { id: "write", title: "Read + write", note: "Full control: send, pause, cancel prints on your machines." },
            ] as const).map((o) => (
              <button key={o.id} type="button" onClick={() => { setScope(o.id); setLink(null); }}
                className={"text-left rounded border p-2 transition " + (scope === o.id ? "border-cobble-500 bg-cobble-50/40 dark:bg-cobble-900/20" : "border-line dark:border-slate-600 hover:border-accent")}>
                <div className="text-xs font-medium text-content dark:text-mortar-100">{o.title}</div>
                <div className="text-[10px] text-muted dark:text-slate-400 mt-0.5 leading-snug">{o.note}</div>
              </button>
            ))}
          </div>
        </div>
        <label className="block">
          <span className={lbl}>Link expires</span>
          <select value={expiry} onChange={(e) => { setExpiry(e.target.value as "7" | "30"); setLink(null); }} className={field + " !w-auto"}>
            <option value="7">In 7 days</option>
            <option value="30">In 30 days</option>
          </select>
        </label>
        {link ? (
          <div className="rounded border border-moss-300 dark:border-moss-800 bg-moss-50/50 dark:bg-moss-900/20 p-2 space-y-1">
            <div className="text-[10px] uppercase tracking-widest text-moss-700 dark:text-moss-400">Share link - copy it now, shown once</div>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-[11px] break-all text-content dark:text-mortar-200">{link}</code>
              <button type="button" onClick={() => { void copySaying(toast, link, "Copied"); }} className="text-[10px] text-accent hover:underline shrink-0">Copy</button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={() => create.mutate()} disabled={create.isPending || !label.trim() || picked.size === 0}
            className="rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white text-sm px-3 py-1.5">
            {create.isPending ? "Generating…" : `Generate link${picked.size ? ` (${picked.size} machine${picked.size > 1 ? "s" : ""})` : ""}`}
          </button>
        )}
        {shares_.length > 0 && (
          <div className="pt-2 border-t border-line dark:border-slate-700">
            <span className={lbl}>Existing shares</span>
            <ul className="space-y-1">
              {shares_.map((s) => (
                <li key={s.id} className="flex items-center gap-2 text-xs">
                  <span className="flex-1 min-w-0">
                    <span className="text-content dark:text-mortar-100">{s.label}</span>
                    <span className="text-faint"> · {s.scope === "write" ? "control" : "read"} · {s.machines.length} machine{s.machines.length > 1 ? "s" : ""}{s.grantees.length ? ` · in ${s.grantees.length} workspace${s.grantees.length > 1 ? "s" : ""}` : ""}</span>
                  </span>
                  <span className={"font-mono text-[10px] " + (s.status === "active" ? "text-moss-600 dark:text-moss-400" : s.status === "pending" ? "text-amber-600 dark:text-amber-400" : "text-faint")}>{s.status}</span>
                  {s.status !== "revoked" && s.status !== "expired" && (
                    <button type="button" onClick={() => revoke.mutate(s.id)} disabled={revoke.isPending} className="text-[10px] text-ember-500 hover:underline disabled:opacity-50">revoke</button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}

// a user installs a declarative-HTTP driver by pasting a manifest — no
// deploy. Installed drivers then appear in the Add-connection dropdown.
function DriversModal({ onClose }: { onClose: () => void }) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [manifest, setManifest] = useState("");

  const list = useQuery({
    queryKey: ["digifab-drivers", activeSlug],
    queryFn: () => api.listDigifabDrivers(activeSlug),
    enabled: !!activeSlug,
  });
  const catalog = useQuery({
    queryKey: ["digifab-driver-catalog", activeSlug],
    queryFn: () => api.getDigifabDriverCatalog(activeSlug),
    enabled: !!activeSlug,
  });
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["digifab-drivers", activeSlug] });
    void qc.invalidateQueries({ queryKey: ["digifab-connections", activeSlug] });
  };
  // Generic install — used by both the one-click catalog and the paste box.
  const manifestSent = useSentWords(manifest);
  const installManifest = useMutation({
    // GATED-BY: DriversModal: DigifabPage opens this only from its Setup buttons drawn when useRoleAtLeast(ADMIN_TIER) (setsUp)
    mutationFn: (m: unknown) => api.installDigifabDriver(activeSlug, m),
    onSuccess: (d) => {
      toast.success(`Installed "${d.name}"`);
      // A one-click catalog install never marked the paste box, so it keeps it.
      if (manifestSent.landed()) setManifest("");
      invalidate();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const installPasted = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifest);
    } catch {
      toast.error("Manifest isn't valid JSON");
      return;
    }
    manifestSent.sending();
    installManifest.mutate(parsed);
  };
  const remove = useMutation({
    // GATED-BY: DriversModal: DigifabPage opens this only from its Setup buttons drawn when useRoleAtLeast(ADMIN_TIER) (setsUp)
    mutationFn: (key: string) => api.deleteDigifabDriver(activeSlug, key),
    onSuccess: () => { toast.success("Driver removed"); invalidate(); },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const builtins = list.data?.builtins ?? [];
  const installed = list.data?.installed ?? [];
  const field = "w-full px-2 py-1.5 text-xs font-mono border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";

  return (
    <Modal open onClose={onClose} title="Drivers" size="lg">
      <p className="text-sm text-muted dark:text-slate-400 mb-3">
        A driver connects digifab to the software that runs a machine. Built-ins ship with {productName()};
        install a common one in a click from the catalog below, or paste a custom manifest - no
        deploy. Installed drivers appear in the <span className="font-medium">Add connection</span> dropdown.
      </p>

      <div className="text-[10px] uppercase tracking-widest text-faint mb-1">Built-in</div>
      <ul className="flex flex-wrap gap-2 mb-4">
        {builtins.map((b) => (
          <li key={b.key} className="text-xs px-2 py-1 rounded border border-line dark:border-slate-700 text-content dark:text-mortar-200">
            {b.name} <span className="text-faint font-mono">{b.key}</span>
          </li>
        ))}
      </ul>

      <div className="text-[10px] uppercase tracking-widest text-faint mb-1">Installed</div>
      {installed.length === 0 ? (
        <div className="text-[13px] text-muted italic mb-4">None yet - paste a manifest below.</div>
      ) : (
        <ul className="divide-y divide-line dark:divide-slate-800 mb-4">
          {installed.map((d) => (
            <li key={d.id} className="py-2 flex items-center gap-2 text-sm">
              <Boxes size={14} className="text-faint" />
              <span className="flex-1 text-content dark:text-mortar-100">{d.name} <span className="text-[11px] font-mono text-faint">{d.key}</span></span>
              <span className="text-[10px] font-mono text-faint">{d.kind}</span>
              <button disabled={remove.isPending}
                onClick={async () => {
                  if (await confirm({ title: `Remove "${d.name}"?`, message: "Connections using it will stop resolving.", confirmLabel: "Remove", destructive: true })) remove.mutate(d.key);
                }}
                aria-label={`Remove ${d.name}`}
                title={`Remove ${d.name}`}
                className="text-faint hover:text-ember-500 transition p-1"
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* One-click catalog — the common managers (Duet/OctoPrint/Klipper/…)
          install without pasting any JSON. */}
      <div className="text-[10px] uppercase tracking-widest text-faint mb-1">Available to install</div>
      {(() => {
        const have = new Set([...builtins.map((b) => b.key), ...installed.map((d) => d.key)]);
        const shelf = (catalog.data?.drivers ?? []).filter((c) => !have.has(c.id));
        if (catalog.isLoading) return <div className="text-[13px] text-muted italic mb-4">Loading catalog…</div>;
        if (shelf.length === 0) return <div className="text-[13px] text-muted italic mb-4">All catalog drivers are installed.</div>;
        return (
          <ul className="space-y-1.5 mb-4">
            {shelf.map((c) => (
              <li key={c.id} className="flex items-start gap-3 p-2 rounded border border-line dark:border-slate-700">
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-content dark:text-mortar-100">{c.name} <span className="text-[11px] font-mono text-faint">{c.id}</span></div>
                  <div className="text-[12px] text-muted dark:text-slate-400">{c.summary}</div>
                  <div className="text-[11px] text-faint mt-0.5">Needs: {c.credentialHint}</div>
                </div>
                <button
                  onClick={() => installManifest.mutate(c.manifest)}
                  disabled={installManifest.isPending}
                  className="shrink-0 px-2.5 py-1.5 text-xs rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white"
                >
                  Install
                </button>
              </li>
            ))}
          </ul>
        );
      })()}

      <div className="text-[10px] uppercase tracking-widest text-faint mb-1">Install a custom driver (paste a manifest)</div>
      <textarea
        value={manifest}
        onChange={(e) => setManifest(e.target.value)}
        rows={6}
        placeholder={'{\n  "id": "octoprint",\n  "name": "OctoPrint",\n  "auth": { "kind": "header", "header": "X-Api-Key", "from": "apiKey" },\n  "test": { "method": "GET", "path": "/api/version" },\n  ...\n}'}
        className={field}
      />
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={onClose} className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800">Close</button>
        <button
          onClick={installPasted}
          disabled={installManifest.isPending || !manifest.trim()}
          className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white"
        >
          {installManifest.isPending ? "Installing…" : "Install driver"}
        </button>
      </div>
    </Modal>
  );
}

// ── status pill + which jobs can be sent / polled ──────────────────────
const JOB_STATUS_STYLE: Record<string, string> = {
  queued: "text-muted bg-subtle dark:bg-slate-800",
  "awaiting-assignment": "text-amber-600 bg-amber-50 dark:bg-amber-950/40",
  sent: "text-accent bg-cobble-50 dark:bg-cobble-950/40",
  printing: "text-accent bg-cobble-50 dark:bg-cobble-950/40",
  completed: "text-moss-600 bg-moss-50 dark:bg-moss-950/40",
  failed: "text-ember-600 dark:text-ember-400 bg-ember-50 dark:bg-ember-950/40",
  cancelled: "text-faint bg-subtle dark:bg-slate-800",
};
// A pool job is auto-assigned by the worker (it has no connection to send to),
// so it's not manually sendable.
const TERMINAL_JOB = (s: string) => s === "completed" || s === "failed" || s === "cancelled";
const canSend = (j: DigifabJob) => !j.sending && !j.embroidery_run && j.status === "queued" && !j.remote_job_id && !j.target_pool && !j.external;
const canPoll = (j: DigifabJob) => (!!j.remote_job_id || (!!j.target_device && !j.start_unknown && ["printing", "paused"].includes(j.status))) && !TERMINAL_JOB(j.status) && !j.external;
// An external ("on printer") row is an observed print with no Cobblr job behind
// it — offering Cancel just 404s. Read-only.
const canCancel = canCancelJob;
// Safe to delete from the queue only when it's not physically on a printer.
const canDelete = (j: DigifabJob) => !j.sending && !j.needs_bed_verdict && !j.embroidery_run && (TERMINAL_JOB(j.status) || j.status === "queued" || j.status === "awaiting-assignment") && !j.external;
// F-14: a job that matched 0 or many printers can be re-pointed at a specific one.
const canAssign = (j: DigifabJob) => j.status === "awaiting-assignment" && !!j.connection_id;
// A terminal failed/cancelled job (not an observed external print) can be retried.
const canRetry = (j: DigifabJob) => !j.embroidery_run && (j.status === "failed" || j.status === "cancelled") && !j.external;
// A history row backed by a Cobblr job (plain uuid id) can be reprinted; Bambu
// cloud-task rows ("task:…") have no job to clone.

// F-14 — re-pick a printer for an awaiting-assignment job, inline in the queue
// row. Lazy-loads the connection's printers when opened; assigns via the
// already-uploaded file (no re-upload, no delete-and-recreate).
function ReassignControl({ job, slug, onDone }: { job: DigifabJob; slug: string; onDone: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [deviceId, setDeviceId] = useState("");
  const devices = useQuery({
    queryKey: ["digifab-printers", slug, job.connection_id],
    queryFn: () => api.listDigifabDevices(slug, job.connection_id!),
    enabled: open && !!job.connection_id,
  });
  const assign = useMutation({
    // GATED-BY: PrintQueueSection draws ReassignControl only when useCan("digifab:operate") (may.operate)
    mutationFn: () => api.assignDigifabJob(slug, job.id, deviceId),
    onSuccess: (r) => {
      toast[r.status === "sent" ? "success" : "info"](
        r.status === "sent" ? "Assigned and sent to the printer" : "That printer didn't take it, so it is still unassigned",
      );
      setOpen(false);
      onDone();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        title="Pick a printer for this job"
        className="inline-flex items-center gap-1 rounded border border-line dark:border-slate-600 hover:border-accent text-content dark:text-mortar-200 px-2 py-1 text-xs transition"
      >
        <Printer size={12} /> Pick printer
      </button>
    );
  }
  const opts = (devices.data?.items ?? []).map((d) => ({ value: d.id, label: d.name, hint: d.state ?? undefined }));
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
      <div className="w-44 max-w-full">
        <Combobox value={deviceId} onChange={setDeviceId} options={opts} placeholder={devices.isLoading ? "Loading…" : "Pick a printer"} />
      </div>
      <button
        onClick={() => assign.mutate()}
        disabled={!deviceId || assign.isPending}
        className="rounded bg-cobble-600 hover:bg-cobble-700 text-white px-2 py-1 text-xs disabled:opacity-50"
      >
        Assign
      </button>
      <button onClick={() => setOpen(false)} className="text-faint hover:text-content px-1.5 py-1 text-xs" title="Cancel">✕</button>
    </div>
  );
}

// Prints-per-day trend — a compact stacked bar (completed on the baseline,
// failed stacked above). Status colors used for their meaning (moss=good,
// ember=fail); identity is never color-alone — the legend labels both, the
// stack order is fixed, and the caption reads the hovered day. One axis (count);
// filament lives in the stat tiles, so no dual-scale.
const printMoney = (amount: number, currency?: string | null) => formatMoney(centsFromAmount(amount), { currency: currency || undefined });

/** What the priced prints cost each day, beside the prints-per-day trend. */
function CostTrendChart({ series, currency }: { series: NonNullable<DigifabHistory["series"]>; currency?: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(0, ...series.map((d) => d.cost ?? 0));
  if (max <= 0) return null;
  const H = 48;
  const h = hover != null ? series[hover] : null;
  return (
    <div>
      <div className="flex items-baseline justify-between mb-1">
        <div className="text-[10px] uppercase tracking-widest text-faint">Cost per day</div>
        <div className="text-[10px] text-faint tabular-nums">{h ? `${dayLabel(h.date, { month: "short", day: "numeric" })} · ${printMoney(h.cost ?? 0, currency)}` : null}</div>
      </div>
      <div className="flex items-end gap-[2px]" style={{ height: H }} onMouseLeave={() => setHover(null)}>
        {series.map((d, i) => {
          const barH = Math.round(((d.cost ?? 0) / max) * H);
          return (
            <div key={d.date} className="flex-1 min-w-[2px] h-full flex flex-col justify-end" onMouseEnter={() => setHover(i)} title={`${dayLabel(d.date, { month: "short", day: "numeric" })}: ${printMoney(d.cost ?? 0, currency)}`}>
              {barH > 0 ? <div className="rounded-t-[3px] bg-cobble-500" style={{ height: barH, opacity: hover == null || hover === i ? 1 : 0.4 }} /> : <div className="h-[2px] rounded-full bg-line dark:bg-slate-700" />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PrintTrendChart({ series }: { series: NonNullable<DigifabHistory["series"]> }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...series.map((d) => d.completed + d.failed));
  const total = series.reduce((s, d) => s + d.completed + d.failed, 0);
  const H = 64; // plot height in px
  const fmtDay = (iso: string) => dayLabel(iso, { month: "short", day: "numeric" });
  const h = hover != null ? series[hover] : null;
  if (total === 0) return <div className="text-xs text-muted italic">No prints in this window.</div>;
  return (
    <div>
      <div className="flex items-baseline justify-between mb-1">
        <div className="text-[10px] uppercase tracking-widest text-faint">Prints per day</div>
        <div className="text-[10px] text-faint tabular-nums">
          {h ? (
            <span className="text-content dark:text-mortar-100">
              {fmtDay(h.date)} · <span className="text-moss-600">{h.completed - (h.scrapped ?? 0)} done</span>
              {h.scrapped ? <> · <span className="text-amber-600">{h.scrapped} scrapped</span></> : null}
              {h.failed ? <> · <span className="text-ember-600 dark:text-ember-400">{h.failed} failed</span></> : null}
              {h.filament_g ? ` · ${h.filament_g}g` : ""}
            </span>
          ) : (
            <span className="inline-flex items-center gap-2">
              <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-[2px] bg-moss-500" /> Completed</span>
              <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-[2px] bg-amber-500" /> Scrapped</span>
              <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-[2px] bg-ember-500" /> Failed</span>
            </span>
          )}
        </div>
      </div>
      <div className="flex items-end gap-[2px]" style={{ height: H }} onMouseLeave={() => setHover(null)}>
        {series.map((d, i) => {
          const n = d.completed + d.failed;
          const scrapped = d.scrapped ?? 0;
          const okH = Math.round(((d.completed - scrapped) / max) * H);
          const scrapH = Math.round((scrapped / max) * H);
          const failH = Math.round((d.failed / max) * H);
          return (
            <div
              key={d.date}
              className="flex-1 min-w-[2px] h-full flex flex-col justify-end cursor-default"
              onMouseEnter={() => setHover(i)}
              title={`${fmtDay(d.date)}: ${d.completed} completed${scrapped ? `, ${scrapped} of them scrapped` : ""}${d.failed ? `, ${d.failed} failed` : ""}${d.filament_g ? `, ${d.filament_g}g` : ""}`}
            >
              {failH > 0 && <div className="rounded-t-[3px] bg-ember-500" style={{ height: failH, opacity: hover == null || hover === i ? 1 : 0.4 }} />}
              {scrapH > 0 && <div className={"bg-amber-500 " + (failH > 0 ? "mt-[2px]" : "rounded-t-[3px]")} style={{ height: scrapH, opacity: hover == null || hover === i ? 1 : 0.4 }} />}
              {okH > 0 && (
                <div
                  className={"bg-moss-500 " + (failH > 0 || scrapH > 0 ? "mt-[2px]" : "rounded-t-[3px]")}
                  style={{ height: okH, opacity: hover == null || hover === i ? 1 : 0.4 }}
                />
              )}
              {n === 0 && <div className="h-[2px] rounded-full bg-line dark:bg-slate-700" />}
            </div>
          );
        })}
      </div>
      <div className="flex justify-between mt-1 text-[9px] text-faint tabular-nums">
        <span>{fmtDay(series[0]!.date)}</span>
        <span>{fmtDay(series[series.length - 1]!.date)}</span>
      </div>
    </div>
  );
}

// The set-once panels under the connections draw together, once the reads that
// size them have answered: drawn one by one, a panel answering late pushed the
// ones below it down after they showed (#8007).
function SetupPanels({ slug }: { slug: string }) {
  const reads = useQueries({ queries: [
    { queryKey: ["digifab-pools", slug], queryFn: () => api.listDigifabPools(slug) },
    { queryKey: ["digifab-channels", slug], queryFn: () => api.listDigifabChannels(slug) },
    { queryKey: ["digifab-rules", slug], queryFn: () => api.listDigifabRules(slug) },
    TIMELAPSE_QUERY(slug),
  ] });
  if (reads.some((r) => r.isPending)) return <div className="text-sm text-muted">Loading pools and print updates…</div>;
  return <>
    <PoolsSection slug={slug} />
    <PrintUpdatesPanel slug={slug} />
    <FailureDetectionPanel slug={slug} />
    <TimelapsePanel slug={slug} />
    <PurgePanel slug={slug} />
    <SlicerConnect slug={slug} target="farm" />
  </>;
}

// AI print-failure detection config — enable the camera watch that folds a
// rolling failure score and auto-pauses a print that's turning into spaghetti.
function FailureDetectionPanel({ slug }: { slug: string }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const cfg = useQuery({ queryKey: ["digifab-failure-config", slug], queryFn: () => api.getDigifabFailureConfig(slug), enabled: open });
  const save = useMutation({
    mutationFn: (patch: Partial<DigifabFailureConfig>) => api.setDigifabFailureConfig(slug, patch),
    onSuccess: (d) => { qc.setQueryData(["digifab-failure-config", slug], d); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save")),
  });
  const c = cfg.data;
  // The threshold the slider is on while it is dragged; it saves on release.
  const [dragged, setDragged] = useState<number | null>(null);
  const threshold = dragged ?? c?.threshold ?? 0;
  const lbl = "text-[10px] uppercase tracking-widest text-faint";
  return (
    <div className="pt-2">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-sm font-semibold text-content dark:text-mortar-100">
        <ChevronRight size={15} className={"transition-transform " + (open ? "rotate-90" : "")} /> AI failure detection
      </button>
      {open && (
        <div className="mt-2 space-y-3 text-xs">
          {cfg.isLoading || !c ? (
            <div className="text-muted">Loading…</div>
          ) : (
            <>
              <p className="text-faint leading-relaxed">
                Watches each printing machine's camera and folds a rolling <b>failure score</b>; when it crosses your threshold it can auto-pause the print and alert you.
                Uses the <b>local model on your bridge</b> when available (the frame never leaves your network, no AI cost) and falls back to your workspace's vision AI.
              </p>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={c.enabled} onChange={(e) => save.mutate({ enabled: e.target.checked })} />
                <span className="text-content dark:text-mortar-100 font-medium">Watch prints for failures</span>
              </label>
              {c.enabled && (
                <div className="space-y-3 pl-6">
                  <div>
                    <div className={lbl + " mb-1"}>Sensitivity - trip at score {threshold.toFixed(2)}</div>
                    <DragInput
                      control="range"
                      min={0.3}
                      max={0.9}
                      step={0.05}
                      value={c.threshold}
                      onPreview={(v) => setDragged(Number(v))}
                      onCommit={(v) => {
                        setDragged(null);
                        save.mutate({ threshold: Number(v) });
                      }}
                      aria-label="Failure sensitivity"
                      className="w-full max-w-xs accent-cobble-600"
                    />
                    <div className="flex justify-between max-w-xs text-[9px] text-faint"><span>catches more (0.30)</span><span>fewer false alarms (0.90)</span></div>
                  </div>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={c.auto_pause} onChange={(e) => save.mutate({ auto_pause: e.target.checked })} />
                    <span>Auto-pause the print when it trips <span className="text-faint">(off = alert only)</span></span>
                  </label>
                  <div className="flex items-center gap-2">
                    <span className={lbl}>Detector</span>
                    <select aria-label="Detector" value={c.backend} onChange={(e) => save.mutate({ backend: e.target.value as DigifabFailureConfig["backend"] })} className="input !py-0.5 text-xs !w-auto">
                      <option value="auto">Auto - local model when available, else vision AI</option>
                      {/* "Local model only" is not offered until a bridge-side
                          model actually ships - edge-only mode would sit and
                          detect nothing. A workspace already set to it still
                          sees its setting, labeled honestly. */}
                      {c.backend === "edge" && (
                        <option value="edge">Local model only (no bridge model yet - detects nothing)</option>
                      )}
                      <option value="llm">Vision AI only</option>
                      <option value="detector">External detector (self-hosted)</option>
                    </select>
                  </div>
                  {c.backend === "detector" && (
                    <div className="pl-1">
                      <p className="text-faint mb-1.5 leading-relaxed">
                        Score prints with a detection service you run anywhere - <b>Obico ML API</b>, <b>PrintGuard</b>, or any HTTP model on your LAN. {productName()} talks to it over the network (or via your edge bridge from the cloud).
                      </p>
                      <ExternalDetectorConfig slug={slug} cfg={c} save={(patch) => save.mutate(patch)} />
                    </div>
                  )}
                  <div className="flex items-center gap-2">
                    <span className={lbl}>Check every</span>
                    <select aria-label="Check every" value={c.sample_interval_sec} onChange={(e) => save.mutate({ sample_interval_sec: Number(e.target.value) })} className="input !py-0.5 text-xs !w-auto">
                      <option value={15}>15s</option><option value={30}>30s</option><option value={60}>60s</option><option value={120}>2 min</option>
                    </select>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

const detLbl = "text-[10px] uppercase tracking-widest text-faint";

// Backend='detector' config: pick a configured external detector + open the
// manager to add/edit/test them.
function ExternalDetectorConfig({ slug, cfg, save }: { slug: string; cfg: DigifabFailureConfig; save: (patch: Partial<DigifabFailureConfig>) => void }) {
  const [manage, setManage] = useState(false);
  const list = useQuery({ queryKey: ["digifab-detectors", slug], queryFn: () => api.listDigifabDetectors(slug) });
  const detectors = list.data?.detectors ?? [];
  const missing = !!cfg.detector_id && !detectors.some((d) => d.id === cfg.detector_id);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 flex-wrap">
        <span className={detLbl}>Service</span>
        <select aria-label="Service" value={cfg.detector_id ?? ""} onChange={(e) => save({ detector_id: e.target.value || null })} className="input !py-0.5 text-xs !w-auto">
          <option value=""> - pick a detector - </option>
          {detectors.map((d) => (
            <option key={d.id} value={d.id}>{d.label} · {d.key}{d.enabled ? "" : " (off)"}</option>
          ))}
        </select>
        <button type="button" onClick={() => setManage(true)} className="text-xs text-cobble-600 dark:text-cobble-400 hover:underline">Manage…</button>
      </div>
      {missing && <p className="text-[10px] text-ember-600 dark:text-ember-500">The selected detector was removed - pick another.</p>}
      {list.isError && <QueryError what="detectors" onRetry={() => void list.refetch()} />}
      {detectors.length === 0 && list.isSuccess && <p className="text-[10px] text-faint">No detectors yet - click Manage to add one.</p>}
      {manage && <DetectorsModal slug={slug} onClose={() => setManage(false)} />}
    </div>
  );
}

// Add / edit / test / remove the workspace's external detectors.
function DetectorsModal({ slug, onClose }: { slug: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const catalog = useQuery({ queryKey: ["digifab-detector-catalog", slug], queryFn: () => api.getDigifabDetectorCatalog(slug) });
  const list = useQuery({ queryKey: ["digifab-detectors", slug], queryFn: () => api.listDigifabDetectors(slug) });
  const invalidate = () => qc.invalidateQueries({ queryKey: ["digifab-detectors", slug] });
  const cat = catalog.data?.detectors ?? [];
  const detectors = list.data?.detectors ?? [];

  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const selectedCat = cat.find((c) => c.key === key);
  const create = useMutation({
    mutationFn: () => api.createDigifabDetector(slug, { key, label, base_url: serverAddressToSave(baseUrl), api_key: apiKey || undefined }),
    onSuccess: () => { toast.success("Detector added"); setKey(""); setLabel(""); setBaseUrl(""); setApiKey(""); invalidate(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't add detector")),
  });

  const input = "input !py-1 !text-xs w-full";
  return (
    <Modal open onClose={onClose} title="External detectors" subtitle={`Point ${productName()} at a self-hosted detection service`} size="lg">
      <div className="space-y-4 text-xs">
        {detectors.length > 0 && (
          <div className="space-y-2">
            {detectors.map((d) => <DetectorCard key={d.id} slug={slug} det={d} cat={cat} onChanged={invalidate} />)}
          </div>
        )}
        <div className="rounded-lg border border-line/70 dark:border-slate-700 p-3 space-y-2">
          <div className={detLbl}>Add a detector</div>
          <select aria-label="Detector service" value={key} onChange={(e) => { setKey(e.target.value); const c = cat.find((x) => x.key === e.target.value); if (c) setLabel((l) => l || c.name); }} className={input}>
            <option value=""> - choose a service - </option>
            {cat.map((c) => <option key={c.key} value={c.key}>{c.name} · {c.shape}</option>)}
          </select>
          {selectedCat?.summary && <p className="text-[10px] text-faint">{selectedCat.summary}</p>}
          {key && (
            <>
              <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label - e.g. Obico on the NAS" className={input} />
              <AddressInput value={baseUrl} onValue={setBaseUrl} placeholder="Base URL - http://nas.lan:3333 (or cobblr-edge://<instance> from the cloud)" className={input} />
              <SecretInput secret what="API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="API token (only if the service needs one)" className={input} />
              {selectedCat?.shape === "camera-watcher" && (
                <p className="text-[10px] text-faint">This service watches its own cameras - after adding, map each printer to its camera id on the detector's row below.</p>
              )}
              <p className="text-[10px] text-faint">Reached directly on your LAN; from the cloud use <code className="font-mono">cobblr-edge://…</code> via your bridge. Loopback (127.0.0.1) is blocked - use the host/service name or LAN IP.</p>
              <button type="button" disabled={!label || !baseUrl || create.isPending} onClick={() => create.mutate()} className="rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white text-xs px-3 py-1.5">Add detector</button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

// One configured detector — enable/test/delete, plus an expandable edit form
// (label / URL / token, and a camera→id map for camera-watcher services).
function DetectorCard({ slug, det, cat, onChanged }: { slug: string; det: DigifabDetector; cat: DigifabDetectorCatalogEntry[]; onChanged: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(det.label);
  const [baseUrl, setBaseUrl] = useState(det.base_url ?? "");
  // Moved to its connection: the address and key are edited under Connections.
  const onConnection = !!det.service_connection_id;
  const [apiKey, setApiKey] = useState("");
  const [rows, setRows] = useState<Array<{ ref: string; cam: string }>>(
    Object.entries((det.config?.camera_map ?? {}) as Record<string, string>).map(([ref, cam]) => ({ ref, cam })),
  );
  const shape = cat.find((c) => c.key === det.key)?.shape;
  const isWatcher = shape === "camera-watcher";
  // Import lists for the link picker (only while editing a camera-watcher).
  const fleet = useQuery({ queryKey: ["digifab-fleet", slug], queryFn: () => api.getDigifabFleet(slug), enabled: editing && isWatcher });
  // Invalidated, never refetched by hand: both lists are a watcher's, and a refetch runs past that gate (#7509).
  const qc = useQueryClient();
  const refreshDetector = (key: "cameras" | "printers") => void qc.invalidateQueries({ queryKey: [`digifab-detector-${key}`, slug, det.id] });
  const camsQuery = useQuery({ queryKey: ["digifab-detector-cameras", slug, det.id], queryFn: () => api.listDigifabDetectorCameras(slug, det.id), enabled: editing && isWatcher, retry: false });
  const deviceOpts = (fleet.data?.connections ?? []).flatMap((c) => c.devices.map((d) => ({ value: `${c.connection_id}:${d.id}`, label: `${c.label} — ${d.name}` })));
  const cams = camsQuery.data?.cameras ?? [];
  // Owner flag (B1 follow-up): when the detector owns its printers, Cobblr shows
  // their live state and shouldn't also poll them.
  const [owns, setOwns] = useState(!!(det.config as { owns?: boolean })?.owns);
  const printers = useQuery({ queryKey: ["digifab-detector-printers", slug, det.id], queryFn: () => api.listDigifabDetectorPrinters(slug, det.id), enabled: editing && isWatcher && owns, retry: false });

  const save = useMutation({
    mutationFn: () => {
      const camera_map: Record<string, string> = {};
      for (const r of rows) if (r.ref.trim() && r.cam.trim()) camera_map[r.ref.trim()] = r.cam.trim();
      return api.updateDigifabDetector(slug, det.id, {
        label,
        ...(onConnection ? {} : { base_url: serverAddressToSave(baseUrl) }),
        ...(!onConnection && apiKey ? { api_key: apiKey } : {}),
        ...(isWatcher ? { config: { camera_map, owns } } : {}),
      });
    },
    onSuccess: () => { toast.success("Saved"); setApiKey(""); setEditing(false); onChanged(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't save")),
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.updateDigifabDetector(slug, det.id, { enabled }),
    onSuccess: onChanged,
    onError: (e) => toast.error(errorSentence(e, "Couldn't update")),
  });
  const test = useMutation({
    mutationFn: () => api.testDigifabDetector(slug, det.id),
    onSuccess: (r) => r.ok ? toast.success("Reachable ✓" + (r.version ? ` · v${r.version}` : "")) : toast.error(r.detail ?? "Unreachable: no response"),
    onError: (e) => toast.error(errorSentence(e, "Test failed")),
  });
  const del = useMutation({
    mutationFn: () => api.deleteDigifabDetector(slug, det.id),
    onSuccess: () => { toast.success("Removed"); onChanged(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't remove")),
  });

  const input = "input !py-1 !text-xs w-full";
  return (
    <div className="rounded-lg border border-line/70 dark:border-slate-700 p-3">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium text-content dark:text-mortar-100">{det.label}</span>
        <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-mortar-100 dark:bg-slate-800 text-faint">{det.key}</span>
        {!det.enabled && <span className="text-[9px] text-faint">(disabled)</span>}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => test.mutate()} disabled={test.isPending} className="text-cobble-600 dark:text-cobble-400 hover:underline">Test</button>
          <button type="button" onClick={() => setEditing((v) => !v)} className="text-faint hover:underline">{editing ? "Close" : "Edit"}</button>
          <button disabled={del.isPending} type="button" onClick={async () => { if (await confirm({ title: `Remove "${det.label}"?`, message: "The failure watch will stop using it.", confirmLabel: "Remove", destructive: true })) del.mutate(); }} className="text-ember-600 dark:text-ember-500 hover:underline">Remove</button>
        </div>
      </div>
      <div className="mt-1 text-[10px] text-faint break-all">
        {onConnection ? (
          <>
            Address and key on its connection ·{" "}
            <Link to="/me/connections" className="text-cobble-600 dark:text-cobble-400 hover:underline">Connections</Link>
          </>
        ) : (
          <>
            {det.base_url}
            {det.has_credentials ? " · token set" : ""}
          </>
        )}
      </div>
      <label className="mt-1.5 flex items-center gap-1.5 text-[10px]">
        <input type="checkbox" checked={det.enabled} onChange={(e) => toggle.mutate(e.target.checked)} /> Enabled
      </label>
      {editing && (
        <div className="mt-2 space-y-2 border-t border-line/60 dark:border-slate-700 pt-2">
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label" className={input} />
          {!onConnection && (
            <>
              <AddressInput value={baseUrl} onValue={setBaseUrl} placeholder="Base URL - http://nas.lan:3333" className={input} />
              <SecretInput secret what="API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={det.has_credentials ? "API token (leave blank to keep)" : "API token (optional)"} className={input} />
            </>
          )}
          {isWatcher && (
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <div className={detLbl}>Linked cameras - a machine → its camera in the detector</div>
                <button type="button" onClick={() => refreshDetector("cameras")} className="text-[10px] text-cobble-600 dark:text-cobble-400 hover:underline" title="Refresh the camera list">
                  {camsQuery.isFetching ? "…" : "↻"}
                </button>
              </div>
              {camsQuery.isError && (
                <div className="text-[10px] text-ember-600 dark:text-ember-500">Couldn't list cameras - check the URL/token (Test), or type the id.</div>
              )}
              {rows.map((r, i) => {
                const refMissing = !!r.ref && !deviceOpts.some((o) => o.value === r.ref);
                const camMissing = !!r.cam && !cams.some((c) => c.id === r.cam);
                return (
                  <div key={i} className="flex items-center gap-1.5">
                    <select aria-label="Machine" value={r.ref} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, ref: e.target.value } : x)))} className="input !py-1 text-xs flex-1">
                      <option value=""> - pick a machine - </option>
                      {refMissing && <option value={r.ref}>{r.ref}</option>}
                      {deviceOpts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                    <span className="text-faint">→</span>
                    {cams.length > 0 || r.cam ? (
                      <select aria-label="Camera" value={r.cam} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, cam: e.target.value } : x)))} className="input !py-1 text-xs flex-1">
                        <option value=""> - pick a camera - </option>
                        {camMissing && <option value={r.cam}>{r.cam}</option>}
                        {cams.map((c) => <option key={c.id} value={c.id}>{(c.name ? `${c.name} (${c.id})` : c.id) + (c.online === false ? " · offline" : "")}</option>)}
                      </select>
                    ) : (
                      <input value={r.cam} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, cam: e.target.value } : x)))} placeholder="camera id" className="input !py-1 text-xs flex-1" />
                    )}
                    <button type="button" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} aria-label="Remove this camera link" title="Remove this camera link" className="text-ember-600 dark:text-ember-500"><X size={13} /></button>
                  </div>
                );
              })}
              <button type="button" onClick={() => setRows((rs) => [...rs, { ref: "", cam: "" }])} className="text-[10px] text-cobble-600 dark:text-cobble-400 hover:underline">+ link a camera</button>
            </div>
          )}
          {isWatcher && (
            <label className="flex items-start gap-1.5 text-[10px]">
              <input type="checkbox" checked={owns} onChange={(e) => setOwns(e.target.checked)} className="mt-0.5" />
              <span>The detector <b>owns</b> these printers - show their live print state here, and don't also poll them in {productName()} <span className="text-faint">(avoids double-load on the printer)</span>.</span>
            </label>
          )}
          {isWatcher && owns && (printers.data?.printers.length ?? 0) > 0 && (
            <div className="rounded border border-line/60 dark:border-slate-700 p-2 space-y-0.5">
              <div className={detLbl}>PrintGuard print state</div>
              {printers.data!.printers.map((p) => (
                <div key={p.id} className="text-[10px] flex items-center gap-1.5">
                  <span className="text-content dark:text-mortar-200">{p.name ?? p.id}</span>
                  <span className="text-faint">{p.status ?? "—"}{p.progress != null && p.status === "printing" ? ` · ${Math.round(p.progress)}%` : ""}</span>
                </div>
              ))}
            </div>
          )}
          <button type="button" onClick={() => save.mutate()} disabled={save.isPending} className="rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white text-xs px-3 py-1.5">Save</button>
          {isWatcher && <PrinterRegister slug={slug} detId={det.id} fleet={fleet.data} onDone={() => { refreshDetector("cameras"); refreshDetector("printers"); }} />}
        </div>
      )}
    </div>
  );
}

// B2 — "Add a printer to the detector": mirror an existing Cobblr machine
// (credentials stay server-side) or fill the provider's config form by hand.
// Registering auto-registers the printer's webcam and binds a monitor so it watches.
function PrinterRegister({ slug, detId, fleet, onDone }: { slug: string; detId: string; fleet: DigifabFleet | undefined; onDone: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const providers = useQuery({ queryKey: ["digifab-detector-providers", slug, detId], queryFn: () => api.getDigifabDetectorProviders(slug, detId), enabled: open, retry: false });
  const provs = providers.data?.providers ?? [];
  // Mirrorable connections come from the detector's manifest mappings — any
  // digifab type the detector declares a mapping for (nothing hardcoded here).
  const mappings = providers.data?.mappings ?? [];
  const mappable = (fleet?.connections ?? []).filter((c) => mappings.some((m) => m.from === c.type));

  const [connId, setConnId] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [disableSource, setDisableSource] = useState(true);
  const selectedConn = mappable.find((c) => c.connection_id === connId);
  const needsDevice = !!mappings.find((m) => m.from === selectedConn?.type)?.perDevice;
  const mirror = useMutation({
    mutationFn: () => api.mirrorDigifabDetectorPrinter(slug, detId, { connection_id: connId, device_id: needsDevice ? deviceId : undefined, watch: true, disable_source: needsDevice ? false : disableSource }),
    onSuccess: (r) => { toast.success((r.monitor ? "Added + watching" : "Printer added") + (r.source_disabled ? ` · ${productName()} poll stopped ✓` : " ✓")); setConnId(""); setDeviceId(""); onDone(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't add")),
  });

  const [provider, setProvider] = useState("");
  const [name, setName] = useState("");
  const [config, setConfig] = useState<Record<string, string>>({});
  const props = provs.find((p) => p.id === provider)?.schema?.properties ?? {};
  const register = useMutation({
    mutationFn: () => api.registerDigifabDetectorPrinter(slug, detId, { name, provider, config, watch: true }),
    onSuccess: (r) => { toast.success(r.monitor ? "Registered + watching ✓" : "Registered ✓"); setName(""); setConfig({}); setProvider(""); onDone(); },
    onError: (e) => toast.error(errorSentence(e, "Couldn't register")),
  });

  const input = "input !py-1 !text-xs w-full";
  return (
    <div className="border-t border-line/60 dark:border-slate-700 pt-2">
      <button type="button" onClick={() => setOpen((v) => !v)} className="text-[10px] text-cobble-600 dark:text-cobble-400 hover:underline">
        {open ? "− Add a printer to the detector" : "+ Add a printer to the detector"}
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {mappable.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5">
                <span className={detLbl}>From a machine</span>
                <select aria-label="From a machine" value={connId} onChange={(e) => { setConnId(e.target.value); setDeviceId(""); }} className="input !py-1 text-xs flex-1">
                  <option value=""> - {withArticle(productName())} machine to mirror - </option>
                  {mappable.map((c) => <option key={c.connection_id} value={c.connection_id}>{c.label} ({c.type})</option>)}
                </select>
                {!needsDevice && <button type="button" disabled={!connId || mirror.isPending} onClick={() => mirror.mutate()} className="rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white text-xs px-2 py-1">Add</button>}
              </div>
              {connId && !needsDevice && (
                <label className="flex items-center gap-1.5 text-[10px] text-faint pl-1">
                  <input type="checkbox" checked={disableSource} onChange={(e) => setDisableSource(e.target.checked)} />
                  Stop polling it in {productName()} after adding (the detector owns it)
                </label>
              )}
              {needsDevice && (
                <div className="flex items-center gap-1.5">
                  <span className={detLbl}>Machine</span>
                  <select aria-label="Printer" value={deviceId} onChange={(e) => setDeviceId(e.target.value)} className="input !py-1 text-xs flex-1">
                    <option value=""> - which printer (needs stored LAN creds) - </option>
                    {(selectedConn?.devices ?? []).map((dv) => <option key={dv.id} value={dv.id}>{dv.name} ({dv.id})</option>)}
                  </select>
                  <button type="button" disabled={!deviceId || mirror.isPending} onClick={() => mirror.mutate()} className="rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white text-xs px-2 py-1">Add</button>
                </div>
              )}
            </div>
          )}
          <div className="text-[10px] text-faint">or register one by hand:</div>
          {providers.isError && <div className="text-[10px] text-ember-600 dark:text-ember-500">Couldn't load providers - needs a manage-scope token on this detector.</div>}
          <select aria-label="Provider" value={provider} onChange={(e) => { setProvider(e.target.value); setConfig({}); }} className={input}>
            <option value=""> - provider - </option>
            {provs.map((p) => <option key={p.id} value={p.id}>{p.label ?? p.id}</option>)}
          </select>
          {provider && (
            <>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name in the detector" className={input} />
              {Object.entries(props).map(([key, p]) => (
                <SecretInput key={key} value={config[key] ?? ""} secret={p.secret} placeholder={p.title ?? p.placeholder ?? key}
                  onChange={(e) => setConfig((c) => ({ ...c, [key]: e.target.value }))} className={input} />
              ))}
              <button type="button" disabled={!name || register.isPending} onClick={() => register.mutate()} className="rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white text-xs px-3 py-1.5">Register + watch</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// Job history + at-a-glance stats — a read model over the jobs Cobblr sent +
// tracked to completion. Collapsed by default; loads on open.
function PrintHistorySection({ slug }: { slug: string }) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(30);
  const [printOpen, setPrintOpen] = useState<DigifabHistory["recent"][number] | null>(null);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const hist = useQuery({ queryKey: ["digifab-history", slug, days], queryFn: () => api.getDigifabHistory(slug, days), enabled: open });
  // "Print again" from a history row — same clone-and-send as the cockpit.
  const askReprint = useReprint(slug, [["digifab-jobs", slug]]);
  const s = hist.data?.summary;
  // Success is the bed-clear verdict, never the machine finishing (#7891).
  const rate = s?.success ?? null;
  const stat = (label: string, value: string, note?: string | null) => (
    <div className="rounded border border-line dark:border-slate-700 px-2.5 py-1.5">
      <div className="text-[10px] uppercase tracking-widest text-faint">{label}</div>
      <div className="text-lg font-semibold text-content dark:text-mortar-100">{value}</div>
      {note && <div className="text-[10px] text-faint">{note}</div>}
    </div>
  );
  const verdictNote = (c: { scrapped?: number; unjudged?: number }) =>
    [c.scrapped ? `${c.scrapped} scrapped` : null, c.unjudged ? `${c.unjudged} not judged` : null].filter(Boolean).join(" · ") || null;
  return (
    <div className="pt-2">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-sm font-semibold text-content dark:text-mortar-100">
        <ChevronRight size={15} className={"transition-transform " + (open ? "rotate-90" : "")} /> Job history
      </button>
      {open && (
        <div className="mt-2 space-y-3">
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-faint">Last</span>
            <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))} className="input !py-0.5 text-xs !w-auto">
              <option value={7}>7 days</option><option value={30}>30 days</option><option value={90}>90 days</option>
            </select>
          </div>
          {hist.isLoading ? <div className="text-xs text-muted">Loading…</div> : s && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {stat("Jobs", String(s.total))}
                {stat("Success", rate == null ? "—" : `${rate}%`, verdictNote(s))}
                {stat("Filament", s.filament_g ? `${Math.round(s.filament_g)} g` : "—")}
                {stat("Run time", s.hours ? `${s.hours} h` : "—")}
                <div className="rounded border border-line dark:border-slate-700 px-2.5 py-1.5">
                  <div className="text-[10px] uppercase tracking-widest text-faint">Cost</div>
                  <div className="text-lg font-semibold text-content dark:text-mortar-100">{s.cost != null ? printMoney(s.cost, hist.data?.currency) : "—"}</div>
                  {!!s.unpriced && <div className="text-[10px] text-faint">{s.unpriced} not priced</div>}
                </div>
              </div>
              {hist.data?.series && hist.data.series.length > 0 && <PrintTrendChart series={hist.data.series} />}
              {hist.data?.series && hist.data.series.length > 0 && <CostTrendChart series={hist.data.series} currency={hist.data.currency} />}
              {(hist.data?.by_device.length ?? 0) > 0 && (
                <div>
                  <div className="text-[10px] uppercase tracking-widest text-faint mb-1">By machine</div>
                  <ul className="text-xs space-y-0.5">
                    {[...hist.data!.by_device]
                      .sort((a, b) => b.total - a.total)
                      .map((d, _i, rows) => {
                        const dr = d.success ?? null;
                        // Two managers can each call a printer "p1": a shared name says whose it is.
                        const shared = !!d.connection && rows.some((o) => o !== d && o.name === d.name);
                        return (
                          <li key={`${d.connection_id}:${d.device_id}:${d.name}`} data-testid="history-machine" className="flex gap-2">
                            <span className="flex-1 min-w-0 truncate text-content dark:text-mortar-100">{d.name}{shared && <span className="text-faint"> · {d.connection}</span>}</span>
                            {dr != null && (
                              <span className={"shrink-0 tabular-nums " + (dr >= 90 ? "text-moss-600" : dr >= 70 ? "text-amber-600" : "text-ember-600 dark:text-ember-400")}>{dr}%</span>
                            )}
                            <span className="text-faint shrink-0">{d.good ?? 0} good of {d.total}{d.scrapped ? ` · ${d.scrapped} scrapped` : ""}{d.failed ? ` · ${d.failed} failed` : ""}{d.unjudged ? ` · ${d.unjudged} not judged` : ""}{d.filament_g ? ` · ${Math.round(d.filament_g)}g` : ""}{d.cost != null ? ` · ${printMoney(d.cost, hist.data?.currency)}` : d.completed ? " · not priced" : ""}</span>
                          </li>
                        );
                      })}
                  </ul>
                </div>
              )}
              <div>
                <div className="text-[10px] uppercase tracking-widest text-faint mb-1">Recent jobs</div>
                {hist.data!.recent.length === 0 ? (
                  <div className="text-xs text-muted italic">No finished jobs in this window.</div>
                ) : (
                  <ul className="divide-y divide-line dark:divide-slate-800 border border-line dark:border-slate-700 rounded">
                    {hist.data!.recent.map((r) => {
                      const durMin = r.duration_s ? Math.round(r.duration_s / 60) : 0;
                      const dur = durMin >= 60 ? `${Math.floor(durMin / 60)}h ${durMin % 60}m` : durMin > 0 ? `${durMin}m` : null;
                      return (
                        <li key={r.id}>
                        <button type="button" onClick={() => setPrintOpen(r)} className="w-full flex items-start gap-2 px-2 py-1.5 text-xs text-left hover:bg-subtle dark:hover:bg-slate-800">
                          {r.cover ? (
                            // EXTERNAL-IMAGE-OK: the vendor task cover URL from the printer's own API.
                            <EntityPhoto src={r.cover} alt="" size={36} className="rounded" placeholder={null} />
                          ) : (
                            <span className={"w-9 h-9 rounded shrink-0 flex items-center justify-center " + (r.outcome === "scrap" ? "bg-amber-500/15" : r.status === "completed" ? "bg-moss-500/15" : r.status === "failed" ? "bg-ember-500/15" : "bg-subtle")}>
                              <span className={"w-1.5 h-1.5 rounded-full " + (r.outcome === "scrap" ? "bg-amber-500" : r.status === "completed" ? "bg-moss-500" : r.status === "failed" ? "bg-ember-500" : "bg-faint")} />
                            </span>
                          )}
                          <span className="flex-1 min-w-0 [overflow-wrap:anywhere]">
                            <span className="block text-content dark:text-mortar-100" title={jobDisplayName(r)}>{jobDisplayName(r)}</span>
                            {r.sub_label && r.sub_label !== jobDisplayName(r) && <span className="block text-faint text-[10px]" title={r.sub_label}>{r.sub_label}</span>}
                            <span className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-faint">
                              {r.outcome === "scrap" && <span className="text-amber-600 dark:text-amber-400">scrapped</span>}
                              <span className="min-w-0 max-w-full" title={r.device}>{r.device}</span>
                              {dur && <span>{dur}</span>}
                              {r.filament_g != null && <span>{Math.round(r.filament_g)}g</span>}
                              {r.status === "completed" && <span className="tabular-nums">{r.cost != null ? printMoney(r.cost, r.cost_currency) : "not priced"}</span>}
                              <span>{new Date(r.at).toLocaleDateString()}</span>
                            </span>
                          </span>
                        </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </>
          )}
          {printOpen && <PrintDetailModal item={printOpen} onClose={() => setPrintOpen(null)} onZoom={setLightbox} onReprint={(r) => { setPrintOpen(null); void askReprint(r); }} />}
          {lightbox && <Lightbox items={[{ key: lightbox, caption: "Job", src: lightbox }]} index={0} onClose={() => setLightbox(null)} />}
        </div>
      )}
    </div>
  );
}

export function PrintQueueSection({ connections }: { connections: DigifabConnection[] }) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [newOpen, setNewOpen] = useState(false);
  // What this viewer may do to a job, by the action each route checks: a
  // member watches the queue and may stop a print; starting, sending and
  // tidying it are an operator's or the admin tier's (#7892).
  const may = {
    send: useCan("digifab:send"),
    operate: useCan("digifab:operate"),
    poll: useCan("digifab:refresh-job"),
    answerStart: useCan("digifab:answer-start"),
    answerEnd: useCan("digifab:answer-end"),
    remove: useCan("digifab:delete-job"),
  };
  const [sel, setSel] = useState<Set<string>>(new Set()); // F-10: bulk selection
  // The open job lives in the address (?job=<id>): the job's detail route,
  // so a link from Cobb, a notification or another page opens it (#7903).
  const [params, setParams] = useSearchParams();
  const detailId = params.get("job");
  const setDetailId = (id: string | null) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (id) next.set("job", id);
      else next.delete("job");
      return next;
    }, { replace: true });
  // ⑥ SimplyPrint-style "queue timeline": one row per printer — what's running
  // (with its finish clock) and what's lined up behind it.
  const [view, setView] = useState<"list" | "timeline">("list");
  // Status filter — the queue accretes terminal history; default to the active
  // slice so queued/printing jobs aren't buried (audit B2.7). "all" shows everything.
  const [filter, setFilter] = useState<"active" | "failed" | "completed" | "all">("active");
  const statusParam = filter === "failed" ? "failed" : filter === "completed" ? "completed" : undefined;

  // F-5: paginated (no silent 200-cap) + F-8: live — refetch every 5s while any
  // job is non-terminal, so pool auto-assignment and print progress update on
  // their own (the server worker advances them; the UI just needs to re-read).
  const jobs = useInfiniteQuery({
    queryKey: ["digifab-jobs", activeSlug, statusParam ?? "all"],
    queryFn: ({ pageParam }) => api.listDigifabJobs(activeSlug, { limit: 50, cursor: pageParam, status: statusParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: !!activeSlug,
    refetchInterval: (q) => {
      const its = q.state.data?.pages.flatMap((p) => p.items) ?? [];
      return its.some((j) => j.material_pending || j.needs_bed_verdict || !TERMINAL_JOB(j.status)) ? 5000 : false;
    },
  });
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["digifab-jobs", activeSlug] });
    void qc.invalidateQueries({ queryKey: ["digifab-fleet", activeSlug] }); // F-8: reflect the device's active job too
  };
  const startReview = useJobStartReview(invalidate);
  const connById = new Map(connections.map((c) => [c.id, c]));
  const fleet = useQuery({ queryKey: ["digifab-fleet", activeSlug], queryFn: () => api.getDigifabFleet(activeSlug), enabled: !!activeSlug, refetchInterval: 12_000 });

  const send = useMutation({
    mutationFn: (id: string) => api.sendDigifabJob(activeSlug, id),
    onSuccess: (r) => {
      const kb = r.uploaded_bytes ? ` (${(r.uploaded_bytes / 1024).toFixed(1)} KB uploaded)` : "";
      toast[r.status === "awaiting-assignment" ? "info" : "success"](
        r.status === "awaiting-assignment"
          ? "Uploaded, but it needs a printer assignment (target matched 0 or many)"
          : `Sent to the farm, tracking to completion${kb}`,
      );
      if (r.unwatched) toast.info(r.unwatched, { duration: 12_000 });
      invalidate();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const poll = useMutation({
    mutationFn: (id: string) => api.pollDigifabJob(activeSlug, id),
    onSuccess: () => invalidate(),
    onError: (e) => toast.error(errorSentence(e)),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.cancelDigifabJob(activeSlug, id),
    onSuccess: (r) => {
      const o = cancelOutcome(r);
      toast[o.tone](o.text);
      invalidate();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const answerStart = useMutation({
    mutationFn: (v: { id: string; answer: "printing" | "not_started" }) => api.answerDigifabStart(activeSlug, v.id, v.answer),
    onSuccess: () => invalidate(),
    onError: (e) => toast.error(errorSentence(e)),
  });
  const answerEnd = useMutation({
    mutationFn: (v: { id: string; answer: "finished" | "failed" | "stopped" }) => api.answerDigifabEnd(activeSlug, v.id, v.answer),
    onSuccess: () => invalidate(),
    onError: (e) => toast.error(errorSentence(e)),
  });
  const del = useMutation({
    mutationFn: (id: string) => api.deleteDigifabJob(activeSlug, id),
    onSuccess: () => { toast.success("Removed from the queue"); invalidate(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const retry = useMutation({
    mutationFn: (id: string) => api.retryDigifabJob(activeSlug, id),
    onSuccess: (r) => {
      toast[r.sent === false && !r.pooled ? "info" : "success"](
        r.pooled ? "Re-queued to the pool" : r.sent ? "Re-sent to the printer" : `Re-queued. Send it when ready${r.reason ? ` (${r.reason})` : ""}`,
      );
      invalidate();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const askSend = async (j: DigifabJob) => startReview.beforeStart(j.id, async () => {
    const conn = j.connection_id ? connById.get(j.connection_id) : undefined;
    const isMock = conn?.type === "mock";
    const ok = await confirm({
      title: "Start this print?",
      message: isMock
        ? `Mock connection "${conn?.label}": no hardware is touched. Uploads + places the job through the mock driver.`
        : startPrintWarning(conn?.label ?? "the farm", 1),
      confirmLabel: isMock ? "Send (mock)" : "Start print",
      destructive: !isMock,
    });
    if (ok) send.mutate(j.id);
  });
  const askCancel = async (j: DigifabJob) => {
    const ok = await confirm({
      title: "Cancel this print?",
      message:
        j.status === "queued" || j.status === "awaiting-assignment"
          ? "Removes it from the queue before it starts."
          : `${productName()} tells the printer to stop. The print reads cancelled once the printer says it has stopped.`,
      confirmLabel: "Cancel print",
      destructive: true,
    });
    if (ok) cancel.mutate(j.id);
  };

  const rawItems = jobs.data?.pages.flatMap((p) => p.items) ?? [];
  // "active" = non-terminal (queued/awaiting/sent/printing/paused + external
  // observed prints); failed/completed are fetched server-side by status.
  const items = filter === "active" ? rawItems.filter((j) => !TERMINAL_JOB(j.status)) : rawItems;
  const totalForFilter = jobs.data?.pages[0]?.total;

  // F-10 — bulk actions over the checked rows. Each batch is one confirm, then
  // fans out the existing per-job mutation (eligibility filtered per action, so
  // a mixed selection only sends the sendable, cancels the cancellable, etc.).
  const selItems = items.filter((j) => sel.has(j.id));
  const toggleSel = (id: string) =>
    setSel((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const clearSel = () => setSel(new Set());
  const bulkSendable = may.send ? selItems.filter(canSend) : [];
  const bulkCancelable = selItems.filter(canCancel);
  const bulkDeletable = may.remove ? selItems.filter(canDelete) : [];
  const allChecked = items.length > 0 && items.every((j) => sel.has(j.id));
  const toggleAll = () => setSel(allChecked ? new Set() : new Set(items.map((j) => j.id)));
  const bulkSend = async () => {
    if (!bulkSendable.length) return;
    const ok = await confirm({
      title: `Start ${bulkSendable.length} print${bulkSendable.length === 1 ? "" : "s"}?`,
      message: startPrintWarning(null, bulkSendable.length),
      confirmLabel: `Start ${bulkSendable.length}`,
      destructive: true,
    });
    if (ok) { bulkSendable.forEach((j) => send.mutate(j.id)); clearSel(); }
  };
  const bulkCancel = async () => {
    if (!bulkCancelable.length) return;
    const ok = await confirm({
      title: `Cancel ${bulkCancelable.length} print${bulkCancelable.length === 1 ? "" : "s"}?`,
      message: "Removes the queued ones and tells running ones to stop where supported. On a live farm a printer may keep going. Stop it at the machine.",
      confirmLabel: `Cancel ${bulkCancelable.length}`,
      destructive: true,
    });
    if (ok) { bulkCancelable.forEach((j) => cancel.mutate(j.id)); clearSel(); }
  };
  const bulkRemove = async () => {
    if (!bulkDeletable.length) return;
    const ok = await confirm({
      title: `Remove ${bulkDeletable.length} job${bulkDeletable.length === 1 ? "" : "s"}?`,
      message: "Deletes them from the queue.",
      confirmLabel: `Remove ${bulkDeletable.length}`,
      destructive: true,
    });
    if (ok) { bulkDeletable.forEach((j) => del.mutate(j.id)); clearSel(); }
  };

  return (
    <section className="space-y-2 pt-2">
      {startReview.sheet}
      <div className="flex flex-wrap items-center gap-2 sm:gap-3 border-b border-line dark:border-slate-700 pb-2">
        {items.length > 0 && (
          <input type="checkbox" checked={allChecked} onChange={toggleAll} title="Select all" className="shrink-0" />
        )}
        <ListChecks size={16} className="text-accent" />
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100">Job queue</h2>
        <span className="text-[11px] text-faint">
          {items.length}
          {totalForFilter != null && totalForFilter > items.length ? ` of ${totalForFilter}` : ""} job{items.length === 1 ? "" : "s"}
        </span>
        <div className="flex-1" />
        <SegmentedChoice
          label="Which jobs"
          value={filter}
          onChange={(f) => { setFilter(f); clearSel(); }}
          options={[
            { value: "active", label: "Active" },
            { value: "failed", label: "Failed" },
            { value: "completed", label: "Done" },
            { value: "all", label: "All" },
          ]}
        />
        <SegmentedChoice
          label="List or timeline"
          value={view}
          onChange={setView}
          options={[
            { value: "list", label: "List" },
            { value: "timeline", label: "Timeline" },
          ]}
        />
        {may.operate && (
          <button
            onClick={() => setNewOpen(true)}
            className="inline-flex items-center gap-1.5 rounded border border-line dark:border-slate-600 hover:border-accent text-content dark:text-mortar-200 px-2.5 py-1 text-xs transition"
          >
            <Plus size={13} /> New job
          </button>
        )}
      </div>

      {sel.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded bg-subtle dark:bg-slate-800 px-2.5 py-1.5 text-xs">
          <span className="text-content dark:text-mortar-200 font-medium">{sel.size} selected</span>
          <div className="flex-1" />
          {may.send && bulkSendable.length > 0 && (
            <button onClick={bulkSend} disabled={send.isPending || startReview.busy} className="inline-flex items-center gap-1 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-2 py-0.5 disabled:opacity-50">
              <Send size={11} /> Send {bulkSendable.length}
            </button>
          )}
          {bulkCancelable.length > 0 && (
            <button onClick={bulkCancel} disabled={cancel.isPending} className="inline-flex items-center gap-1 rounded border border-line dark:border-slate-600 hover:border-ember-500 hover:text-ember-500 px-2 py-0.5 disabled:opacity-50">
              <Ban size={11} /> Cancel {bulkCancelable.length}
            </button>
          )}
          {bulkDeletable.length > 0 && (
            <button onClick={bulkRemove} disabled={del.isPending} className="inline-flex items-center gap-1 rounded border border-line dark:border-slate-600 hover:border-ember-500 hover:text-ember-500 px-2 py-0.5 disabled:opacity-50">
              <Trash2 size={11} /> Remove {bulkDeletable.length}
            </button>
          )}
          <button onClick={clearSel} className="text-faint hover:text-content px-1.5 py-0.5">Clear</button>
        </div>
      )}

      {view === "timeline" && <QueueTimeline slug={activeSlug} jobs={rawItems} onOpenJob={setDetailId} />}
      {view === "list" && jobs.isLoading && <div className="text-sm text-muted">Loading queue…</div>}
      {jobs.isError && <QueryError what="jobs" onRetry={() => void jobs.refetch()} />}
      {view === "list" && items.length === 0 && jobs.isSuccess && (
        <div className="text-[13px] text-muted dark:text-slate-400 italic">
          {filter === "active"
            ? "No active jobs. Create one, then Send it to the farm when you're ready."
            : filter === "failed"
              ? "No failed jobs. 🎉"
              : filter === "completed"
                ? "No finished jobs yet."
                : "No jobs. Create one to get started."}
        </div>
      )}

      {view === "list" && items.length > 0 && (
      <ul className="border border-line dark:border-slate-700 rounded divide-y divide-line dark:divide-slate-800">
        {items.map((jb) => {
          const conn = jb.connection_id ? connById.get(jb.connection_id) : undefined;
          const manager = fleet.data?.connections.find(c => c.connection_id === jb.connection_id);
          const device = manager?.devices.find(d => d.id === jb.target_device);
          const target =
            jb.target_pool && !jb.target_device
              ? "⟳ pool: waiting for a free printer"
              : jb.target_device
                ? device?.linked_machine?.name || (manager?.devices.length === 1 ? conn?.label || manager.label : device?.name) || conn?.label || "Assigned machine"
                : jb.target_tag
                  ? `#${jb.target_tag}`
                  : jb.linked_machine_id
                    ? "→ linked machine"
                    : "file routing";
          return (
            <li key={jb.id} className="px-2.5 py-2.5 flex flex-wrap items-center gap-3 text-sm">
              <input
                type="checkbox"
                checked={sel.has(jb.id)}
                onChange={() => toggleSel(jb.id)}
                className="shrink-0"
                title="Select"
              />
              {/* The row body is a button → opens the full job detail (error, timeline,
                  build/material/priority) instead of squeezing it into the row. */}
              <button type="button" onClick={() => setDetailId(jb.id)} className="flex-1 basis-20 min-w-0 text-left group">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[13px] text-content dark:text-mortar-100 truncate group-hover:text-accent transition">{jobDisplayName(jb)}</span>
                  <span className={"text-[10px] px-1.5 py-0.5 rounded font-medium " + (JOB_STATUS_STYLE[jb.status] ?? "text-muted bg-subtle")}>
                    {jb.sending ? "Sending" : jb.status === "printing" ? "Running" : jb.status}
                  </span>
                  {jb.external && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded font-medium text-amber-700 bg-amber-100 dark:text-amber-300 dark:bg-amber-900/40" title={`Started at the machine, outside ${productName()}`}>
                      on machine
                    </span>
                  )}
                  {jb.linked_build_id && (
                    <span
                      className={"text-[10px] px-1.5 py-0.5 rounded font-medium inline-flex items-center gap-0.5 " + (jb.build_reversed_at ? "text-faint bg-subtle line-through" : "text-moss-600 bg-moss-50 dark:text-moss-400 dark:bg-moss-950/40")}
                      title={jb.build_reversed_at ? "Build consumption was reversed" : jb.build_consumed_at ? "Build materials consumed from inventory" : "Produces a build on send"}
                    >
                      <Boxes size={10} /> build{jb.build_qty > 1 ? ` ×${jb.build_qty}` : ""}
                    </span>
                  )}
                  {jb.status === "printing" && jb.progress != null && (
                    <span className="text-[11px] text-accent">{Math.round(jb.progress * 100)}%</span>
                  )}
                </div>
                <div className="text-[11px] text-faint truncate">
                  {jb.target_device ? target : <>{conn?.label ?? "—"} · {target}</>}
                  {jb.error && <span className="text-ember-500"> · {jb.error}</span>}
                </div>
                {jb.needs_bed_verdict && <p className="text-xs text-muted mt-1">Record good or scrap at the machine before removing this job.</p>}
              </button>
              {may.poll && canPoll(jb) && (
                <button
                  aria-label="Refresh status"
                  onClick={() => poll.mutate(jb.id)}
                  disabled={poll.isPending}
                  title="Refresh status"
                  className="text-faint hover:text-accent transition p-1.5 disabled:opacity-50"
                >
                  <RefreshCw size={14} className={poll.isPending && poll.variables === jb.id ? "animate-spin" : ""} />
                </button>
              )}
              {(conn?.type === "bambu" || !!jb.filament_sources?.length) && <FilamentSourceSummary sources={jb.filament_sources} />}
              {may.send && canSend(jb) && (
                <button
                  onClick={() => askSend(jb)}
                  disabled={send.isPending || startReview.busy}
                  className="inline-flex items-center gap-1.5 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-2.5 py-1 text-xs transition disabled:opacity-50"
                >
                  <Send size={12} /> Send
                </button>
              )}
              {may.operate && canRetry(jb) && (
                <button
                  onClick={() => retry.mutate(jb.id)}
                  disabled={retry.isPending}
                  title="Retry - re-queue and send again"
                  className="inline-flex items-center gap-1.5 rounded border border-line dark:border-slate-600 hover:border-accent hover:text-accent text-content dark:text-mortar-200 px-2.5 py-1 text-xs transition disabled:opacity-50"
                >
                  <RefreshCw size={12} className={retry.isPending && retry.variables === jb.id ? "animate-spin" : ""} /> Retry
                </button>
              )}
              {may.operate && canAssign(jb) && <ReassignControl job={jb} slug={activeSlug} onDone={invalidate} />}
              {may.answerStart && jb.start_unknown && (
                <span className="inline-flex flex-wrap items-center gap-1.5 rounded border border-amber-400 bg-amber-50 dark:bg-amber-950/40 px-2 py-1 text-xs text-amber-700 dark:text-amber-300" title={`${productName()} sent this print and heard nothing back. Look at the printer.`}>
                  Check the printer
                  <button onClick={() => answerStart.mutate({ id: jb.id, answer: "printing" })} disabled={answerStart.isPending} className="underline underline-offset-2 hover:text-accent disabled:opacity-50">It is printing</button>
                  <button onClick={() => answerStart.mutate({ id: jb.id, answer: "not_started" })} disabled={answerStart.isPending} className="underline underline-offset-2 hover:text-accent disabled:opacity-50">It did not start</button>
                </span>
              )}
              {may.answerEnd && jb.end_unknown && (
                <span className="inline-flex flex-wrap items-center gap-1.5 rounded border border-amber-400 bg-amber-50 dark:bg-amber-950/40 px-2 py-1 text-xs text-amber-700 dark:text-amber-300" title="The printer is idle but did not report how this print ended. Look at it.">
                  How did it end?
                  {([["finished", "It finished"], ["failed", "It failed"], ["stopped", "It was stopped"]] as const).map(([answer, text]) => (
                    <button key={answer} onClick={() => answerEnd.mutate({ id: jb.id, answer })} disabled={answerEnd.isPending} className="underline underline-offset-2 hover:text-accent disabled:opacity-50">{text}</button>
                  ))}
                </span>
              )}
              {canCancel(jb) && (
                <button aria-label="Cancel" onClick={() => askCancel(jb)} disabled={cancel.isPending} title="Cancel" className="text-faint hover:text-ember-500 transition p-1.5 disabled:opacity-50">
                  <Ban size={14} />
                </button>
              )}
              {jb.target_device === "lightburn" && jb.remote_job_id && !TERMINAL_JOB(jb.status) && <span className="text-xs text-muted max-w-40">{jb.status === "sent" ? "Start sent, waiting for LightBurn to report running. " : ""}Stop in LightBurn or at the machine</span>}
              {may.remove && canDelete(jb) && (
                <button
                  aria-label="Remove from queue"
                  onClick={async () => { if (await confirm({ title: "Remove this job?", message: "Deletes it from the queue.", confirmLabel: "Remove", destructive: true })) del.mutate(jb.id); }}
                  disabled={del.isPending}
                  title="Remove from queue"
                  className="text-faint hover:text-ember-500 transition p-1.5 disabled:opacity-50"
                >
                  <Trash2 size={14} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      )}
      {jobs.hasNextPage && (
        <button
          onClick={() => void jobs.fetchNextPage()}
          disabled={jobs.isFetchingNextPage}
          className="w-full text-xs text-accent hover:underline py-1.5 disabled:opacity-50"
        >
          {jobs.isFetchingNextPage ? "Loading…" : "Load older jobs →"}
        </button>
      )}

      {newOpen && (
        <NewJobModal
          connections={connections}
          onClose={() => setNewOpen(false)}
          onCreated={() => {
            invalidate();
            setNewOpen(false);
          }}
        />
      )}
      {detailId && (
        <JobDetailModal
          jobId={detailId}
          connections={connections}
          onClose={() => setDetailId(null)}
          onChanged={invalidate}
        />
      )}
    </section>
  );
}

// Full job detail — the one place to read a job's whole story: full (untruncated)
// error, timestamps, routing, the build/material it draws, priority + attempts,
// and the same actions the row offers (send / retry / cancel) plus an inline
// priority edit. Row click opens this (audit: "no job detail view").
function JobDetailModal({
  jobId,
  connections,
  onClose,
  onChanged,
}: {
  jobId: string;
  connections: DigifabConnection[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const { activeSlug } = useActiveOrg();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useQuery({
    queryKey: ["digifab-job", activeSlug, jobId],
    queryFn: () => api.getDigifabJob(activeSlug, jobId),
    enabled: !!activeSlug,
    refetchInterval: (query) => (query.state.data && (query.state.data.material_pending || !TERMINAL_JOB(query.state.data.status)) ? 5000 : false),
  });
  const j = q.data;
  const conn = j?.connection_id ? connections.find((c) => c.id === j.connection_id) : undefined;
  const refresh = () => { void q.refetch(); onChanged(); };
  const act = (fn: () => Promise<unknown>, ok: string) =>
    fn().then(() => { toast.success(ok); refresh(); }).catch((e) => toast.error(errorSentence(e)));
  const [sourcesReady, setSourcesReady] = useState(false);
  const startReview = useJobStartReview(refresh);
  const may = { send: useCan("digifab:send"), operate: useCan("digifab:operate"), edit: useCan("digifab:prioritize-job") };
  const send = useMutation({ mutationFn: () => api.sendDigifabJob(activeSlug, jobId), onSuccess: () => { toast.success("Sent"); refresh(); }, onError: (e) => toast.error(errorSentence(e)) });
  const setField = useMutation({
    mutationFn: (metadata: Record<string, unknown>) => api.updateDigifabJob(activeSlug, jobId, editOf(j, { metadata })),
    onSuccess: refresh,
    onError: (e) => toast.error(errorSentence(e)),
  });
  const setPriority = useMutation({
    mutationFn: (p: number) => api.updateDigifabJob(activeSlug, jobId, editOf(j, { priority: p })),
    onSuccess: () => { toast.success("Priority updated"); refresh(); },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const row = (label: string, value: ReactNode) => (
    <div className="flex gap-3 py-1.5 border-b border-line/60 dark:border-slate-800 last:border-0">
      <span className="w-[min(8rem,40%)] shrink-0 text-[11px] uppercase tracking-wider text-faint pt-0.5">{label}</span>
      <span className="flex-1 min-w-0 text-sm text-content dark:text-mortar-100 break-words">{value}</span>
    </div>
  );
  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

  return (
    <RecordFormModal open onClose={onClose} title="Job">
      {startReview.sheet}
      {!j ? (
        <div className="text-sm text-muted py-6 text-center">{q.isLoading ? "Loading…" : "Job not found."}</div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-sm text-content dark:text-mortar-100 break-all">{jobDisplayName(j)}</span>
            <span className={"text-[10px] px-1.5 py-0.5 rounded font-medium " + (JOB_STATUS_STYLE[j.status] ?? "text-muted bg-subtle")}>{j.status === "printing" ? "Running" : j.status}</span>
            {j.status === "printing" && j.progress != null && <span className="text-[11px] text-accent">{Math.round(j.progress * 100)}%</span>}
          </div>
          {j.error && (
            <div className="rounded border border-ember-500/40 bg-ember-50 dark:bg-ember-950/30 px-3 py-2 text-[13px] text-ember-700 dark:text-ember-300 whitespace-pre-wrap break-words">
              {j.error}
            </div>
          )}
          <div>
            {row("Connection", conn?.label ?? (j.connection_id ? j.connection_id : "—"))}
            {row("Target", j.target_device ? `machine ${j.target_device}` : j.target_pool ? "pool (auto-assign)" : j.target_tag ? `#${j.target_tag}` : j.linked_machine_id ? "linked machine" : "file routing")}
            {j.linked_build_id ? row("Produces build", <span className={j.build_reversed_at ? "line-through text-faint" : ""}>{`×${j.build_qty}${j.build_reversed_at ? " (reversed)" : j.outcome ? "" : j.build_consumed_at ? " (materials used, counts when judged good)" : " (on send)"}`}</span>) : null}
            {j.outcome ? row("Came out", (
              <span className={j.outcome === "good" ? "text-moss-700 dark:text-moss-300" : "text-ember-700 dark:text-ember-300"}>
                {[
                  j.outcome_good_qty ? `${j.outcome_good_qty} good` : null,
                  j.outcome_scrap_qty ? `${j.outcome_scrap_qty} scrap` : null,
                ].filter(Boolean).join(" · ") || j.outcome}
              </span>
            )) : null}
            {j.material_part_id ? row("Filament", `${j.material_grams ?? "?"} g`) : null}
            {j.material_pending ? row("Filament accounting", "Pending. Stock use will be retried automatically.") : null}
            {row("Priority", (
              <select aria-label="Priority"
                value={j.priority}
                onChange={(e) => setPriority.mutate(Number(e.target.value))}
                disabled={!may.edit || setPriority.isPending || TERMINAL_JOB(j.status)}
                className="px-1.5 py-0.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900 disabled:opacity-50"
              >
                <option value={0}>Normal</option>
                <option value={10}>High</option>
                <option value={20}>Urgent</option>
              </select>
            ))}
            {row("Attempts", `${j.attempts} / ${j.max_attempts}`)}
            {row("Created", when(j.created_at))}
            {row("Updated", when(j.updated_at))}
            {row("Last polled", when(j.last_polled_at))}
          </div>
          <JobFilamentSources slug={activeSlug} jobId={j.id} readOnly={!canSend(j)} onSaved={refresh} onReadyChange={setSourcesReady} />
          {/* The job's own fields, as a bundle or a person defines them. */}
          <CustomFieldsPanel entityKind="digifab:job" entityId={j.id} values={j.metadata ?? {}} readOnly={!may.edit} onCommit={(name, value) => setField.mutate({ [name]: value })} />
          <ContributedDetailPanels target="digifab:job" ctx={{ slug: activeSlug, entityId: j.id, entityTitle: jobDisplayName(j) }} />
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            {j.embroidery_run && <Link to="/digifab/embroidery" className="inline-flex min-h-11 items-center rounded border border-line px-4 py-2">Open embroidery run</Link>}
            {may.send && canSend(j) && (
              <button onClick={() => void startReview.beforeStart(jobId, async () => {
                if (await confirm({ title: "Start this job?", message: "This physically starts the machine. Check it is ready before continuing.", confirmLabel: "Start job", destructive: true })) send.mutate();
              })} disabled={send.isPending || startReview.busy || !sourcesReady} className="inline-flex items-center gap-1.5 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-3 py-1.5 text-sm disabled:opacity-50">
                <Send size={13} /> Send
              </button>
            )}
            {may.operate && canRetry(j) && (
              <button onClick={() => act(() => api.retryDigifabJob(activeSlug, jobId), "Retrying")} className="inline-flex items-center gap-1.5 rounded border border-line dark:border-slate-600 hover:border-accent hover:text-accent px-3 py-1.5 text-sm">
                <RefreshCw size={13} /> Retry
              </button>
            )}
            {canCancel(j) && (
              <button
                onClick={async () => {
                  if (!(await confirm({ title: "Cancel this print?", message: `${productName()} asks the printer to stop. It shows as cancelled once the printer confirms; if the printer can't be stopped from here, you'll be told to stop it at the machine.`, confirmLabel: "Cancel print", destructive: true }))) return;
                  api.cancelDigifabJob(activeSlug, jobId).then((r) => { const o = cancelOutcome(r); toast[o.tone](o.text); refresh(); }).catch((e) => toast.error(errorSentence(e)));
                }}
                className="inline-flex items-center gap-1.5 rounded border border-line dark:border-slate-600 hover:border-ember-500 hover:text-ember-500 px-3 py-1.5 text-sm"
              >
                <Ban size={13} /> Cancel
              </button>
            )}
          </div>
        </div>
      )}
    </RecordFormModal>
  );
}

// Edit a connection — rename, move it to a new host, rotate its credentials, or
// disable it — instead of delete-and-recreate (which cascades away its machine
// links). Wires up PATCH /connections/:id (audit: "no connection edit").
function ConnectionEditModal({ connection, onClose, onSaved }: { connection: DigifabConnection; onClose: () => void; onSaved: () => void }) {
  const { activeSlug } = useActiveOrg();
  const toast = useToast();
  const [label, setLabel] = useState(connection.label);
  const [baseUrl, setBaseUrl] = useState(connection.base_url);
  const [enabled, setEnabled] = useState(connection.enabled);
  const [apiKey, setApiKey] = useState(""); // blank = leave unchanged
  const isMock = connection.type === "mock";
  // A bridge machine's address lives in its settings, not in base_url (which is only the bridge's name for it).
  const isBridge = connection.type === "edge_adapter";
  const edge = (connection.config ?? {}) as { host?: string | null; port?: string | null; holds_secret?: boolean };
  const [host, setHost] = useState(edge.host ?? "");
  const [port, setPort] = useState(edge.port ?? "");
  const [secretAgain, setSecretAgain] = useState("");
  const addressMoved = isBridge && (host.trim() !== (edge.host ?? "") || port.trim() !== (edge.port ?? ""));
  const needsSecret = addressMoved && !!edge.holds_secret;
  const save = useMutation({
    mutationFn: () =>
      // GATED-BY: ConnectionEditModal: DigifabPage sets editConn only from the Edit button drawn when useRoleAtLeast(ADMIN_TIER) (setsUp)
      api.updateDigifabConnection(activeSlug, connection.id, {
        label: label.trim(),
        ...(isBridge ? {} : { base_url: serverAddressToSave(baseUrl) }),
        enabled,
        ...(isBridge && addressMoved ? { host: host.trim(), ...(port.trim() ? { port: port.trim() } : {}), ...(needsSecret ? { secret_again: secretAgain.trim() } : {}) } : {}),
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      }),
    onSuccess: () => { toast.success("Connection updated"); onSaved(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const field = "w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const lbl = "block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1";
  return (
    <Modal open onClose={onClose} title={`Edit "${connection.label}"`} size="md">
      <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="space-y-3">
        <label className="block">
          <span className={lbl}>Label</span>
          <input value={label} onChange={(e) => setLabel(e.target.value)} className={field} autoFocus />
        </label>
        {isBridge ? (
          <>
            <div className="grid grid-cols-3 gap-2">
              <label className="block col-span-2">
                <span className={lbl}>Printer address</span>
                {/* raw-password-ok: a bridge host is a bare name or IP kept as typed beside its own port field; AddressInput would rewrite it to http://… */}
                <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="192.168.1.50" className={field} data-testid="connection-host" />
              </label>
              <label className="block">
                <span className={lbl}>Port</span>
                <input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" className={field} data-testid="connection-port" />
              </label>
            </div>
            {needsSecret && (
              <label className="block" data-testid="connection-secret-again">
                <span className={lbl}>Type its password, key or code again</span>
                <SecretInput secret what="password, key or code" value={secretAgain} onChange={(e) => setSecretAgain(e.target.value)} placeholder="needed for the new address" className={field} />
                <span className="block mt-1 text-xs text-faint dark:text-slate-500">The one stored was typed for the old address, so it is not sent to the new one.</span>
              </label>
            )}
          </>
        ) : (
          <label className="block">
            <span className={lbl}>Base URL</span>
            <AddressInput value={baseUrl} onValue={setBaseUrl} placeholder="http://printer.local" className={field} />
          </label>
        )}
        {!isMock && !isBridge && (
          <label className="block">
            <span className={lbl}>Rotate API key (optional)</span>
            <SecretInput secret what="API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="leave blank to keep the current key" className={field} />
          </label>
        )}
        <label className="flex items-center gap-2 text-sm text-content dark:text-mortar-100">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Enabled (uncheck to pause without deleting)
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800">Cancel</button>
          <button type="submit" disabled={save.isPending || !label.trim() || (isBridge ? !host.trim() || (needsSecret && !secretAgain.trim()) : !baseUrl.trim())} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white">
            {save.isPending ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}


/** ⑥ Queue timeline — one row per machine: the running job (progress + finish
 *  clock) and the jobs lined up behind it, in assignment order. Pool jobs that
 *  haven't been assigned yet get a row per pool. The honest version of
 *  SimplyPrint's Gantt: queued jobs have no reliable duration, so they render as
 *  ordered chips, not time-scaled bars. */
function QueueTimeline({ slug, jobs, onOpenJob }: { slug: string; jobs: DigifabJob[]; onOpenJob: (id: string) => void }) {
  const fleet = useQuery({
    queryKey: ["digifab-fleet", slug],
    queryFn: () => api.getDigifabFleet(slug),
    enabled: !!slug,
    refetchInterval: 12_000,
    placeholderData: (prev) => prev,
  });
  const devices = (fleet.data?.connections ?? []).filter((c) => !c.error).flatMap((c) => c.devices.map((d) => ({ ...d, connId: c.connection_id, connLabel: c.label })));
  // Assignment order: priority first, then oldest — the order the worker/send
  // path will actually run them (the jobs list arrives newest-first).
  const queued = jobs
    .filter((j) => j.status === "queued" && !j.external)
    .sort((a, b) => b.priority - a.priority || new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  const rows = devices
    .map((d) => {
      const nextIds = new Set<string>();
      const lineup = queued.filter((j) => {
        if (j.connection_id === d.connId && j.target_device === d.id) { nextIds.add(j.id); return true; }
        if (j.target_pool && j.target_pool === d.pool_id) { nextIds.add(j.id); return true; }
        return false;
      });
      return { d, lineup };
    })
    .filter((r) => r.d.active_job || r.lineup.length > 0);
  const unassignedPoolJobs = queued.filter((j) => j.target_pool && !devices.some((d) => d.pool_id === j.target_pool));
  const awaiting = jobs.filter((j) => j.status === "awaiting-assignment" && !j.external);
  const doneClock = (etaSec: number | null | undefined) =>
    etaSec != null && etaSec > 0 ? new Date(Date.now() + etaSec * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
  if (fleet.isLoading && !fleet.data) return <div className="text-sm text-muted">Loading timeline…</div>;
  if (rows.length === 0 && unassignedPoolJobs.length === 0 && awaiting.length === 0) {
    return <div className="text-[13px] text-muted dark:text-slate-400 italic">Nothing running or queued - the timeline fills in as you queue jobs.</div>;
  }
  return (
    <div className="border border-line dark:border-slate-700 rounded divide-y divide-line dark:divide-slate-800">
      {rows.map(({ d, lineup }) => {
        const job = d.active_job;
        const pct = job?.progress != null ? Math.round(job.progress * 100) : null;
        const done = doneClock(job?.eta_sec);
        return (
          <div key={`${d.connId}:${d.id}`} className="flex items-center gap-3 px-2.5 py-2">
            <div className="w-[min(10rem,50%)] shrink-0 min-w-0">
              <div className="text-xs font-medium text-content dark:text-mortar-100 truncate">{d.name}</div>
              {d.pool_name && <div className="text-[10px] text-faint truncate">{d.pool_name}</div>}
            </div>
            <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto">
              {job ? (
                <button
                  type="button"
                  onClick={() => onOpenJob(job.id)}
                  className="relative shrink-0 w-56 rounded border border-cobble-300 dark:border-cobble-700 bg-cobble-50/60 dark:bg-cobble-950/40 px-2 py-1 text-left overflow-hidden"
                  title={jobDisplayName(job)}
                >
                  {pct != null && <div className="absolute inset-y-0 left-0 bg-cobble-500/20" style={{ width: `${pct}%` }} />}
                  <div className="relative text-[11px] text-content dark:text-mortar-100 truncate">{jobDisplayName(job)}</div>
                  <div className="relative text-[10px] font-mono text-faint">
                    {job.status}{pct != null ? ` · ${pct}%` : ""}{done ? ` · ~done ${done}` : ""}
                  </div>
                </button>
              ) : (
                <span className="shrink-0 text-[11px] text-faint italic px-1">free</span>
              )}
              {lineup.map((j, i) => (
                <button
                  key={j.id}
                  type="button"
                  onClick={() => onOpenJob(j.id)}
                  className="shrink-0 max-w-44 rounded border border-line dark:border-slate-600 bg-subtle dark:bg-slate-800/60 px-2 py-1 text-left"
                  title={jobDisplayName(j)}
                >
                  <div className="text-[11px] text-content dark:text-mortar-100 truncate">{i + 1}. {jobDisplayName(j)}</div>
                  <div className="text-[10px] font-mono text-faint">queued{j.target_pool ? " · pool" : ""}</div>
                </button>
              ))}
            </div>
          </div>
        );
      })}
      {unassignedPoolJobs.length > 0 && (
        <div className="flex items-center gap-3 px-2.5 py-2">
          <div className="w-[min(10rem,50%)] shrink-0 text-xs text-faint italic">pool (no free printer)</div>
          <div className="flex-1 flex items-center gap-1.5 overflow-x-auto">
            {unassignedPoolJobs.map((j) => (
              <button key={j.id} type="button" onClick={() => onOpenJob(j.id)} className="shrink-0 max-w-44 rounded border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-2 py-1 text-left" title={jobDisplayName(j)}>
                <div className="text-[11px] text-content dark:text-mortar-100 truncate">{jobDisplayName(j)}</div>
                <div className="text-[10px] font-mono text-amber-600">waiting</div>
              </button>
            ))}
          </div>
        </div>
      )}
      {awaiting.length > 0 && (
        <div className="flex items-center gap-3 px-2.5 py-2">
          <div className="w-[min(10rem,50%)] shrink-0 text-xs text-amber-600 dark:text-amber-400">needs a printer pick</div>
          <div className="flex-1 flex items-center gap-1.5 overflow-x-auto">
            {awaiting.map((j) => (
              <button key={j.id} type="button" onClick={() => onOpenJob(j.id)} className="shrink-0 max-w-44 rounded border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-2 py-1 text-left" title={jobDisplayName(j)}>
                <div className="text-[11px] text-content dark:text-mortar-100 truncate">{jobDisplayName(j)}</div>
                <div className="text-[10px] font-mono text-amber-600">awaiting assignment</div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** The New-job spool choice that means "whatever is loaded on the printer":
 *  no spool on the job, each filament's grams off the spool in its slot. */
const FROM_LOADED = "__loaded";

function NewJobModal({
  connections,
  onClose,
  onCreated,
}: {
  connections: DigifabConnection[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const { activeSlug } = useActiveOrg();
  const toast = useToast();
  const [connectionId, setConnectionId] = useState(connections[0]?.id ?? "");
  const [fileRef, setFileRef] = useState("");
  const [routeBy, setRouteBy] = useState<"file" | "machine" | "printer" | "tag" | "pool">("file");
  const [machineId, setMachineId] = useState("");
  const [printerId, setPrinterId] = useState("");
  const [tag, setTag] = useState("");
  const [poolId, setPoolId] = useState("");
  const [fileId, setFileId] = useState("");
  const [materialPartId, setMaterialPartId] = useState("");
  const [materialGrams, setMaterialGrams] = useState("");
  const [materialType, setMaterialType] = useState("");
  const [filamentSources, setFilamentSources] = useState<FilamentSource[] | undefined>();
  useEffect(() => { setFilamentSources(undefined); }, [connectionId, printerId, fileId, routeBy, machineId]);
  const [slicerMeta, setSlicerMeta] = useState<{ material: string | null; filament_g: number | null; filament_g_by_tool?: number[] | null } | null>(null);
  const [buildId, setBuildId] = useState("");
  const [buildQty, setBuildQty] = useState("1");
  const [priority, setPriority] = useState(0);
  const [maxAttempts, setMaxAttempts] = useState(1);

  const pools = useQuery({
    queryKey: ["digifab-pools", activeSlug],
    queryFn: () => api.listDigifabPools(activeSlug),
    enabled: !!activeSlug,
  });
  // Inventory and Builds are asked only where they are on: a module that is
  // off answers 409, and the form asked anyway on every open (#7519).
  const modulesOn = useEnabledModules(activeSlug);
  const inventoryOn = !!modulesOn?.has("inventory");
  // Filament parts to deduct from on completion (any inventory part).
  const parts = useQuery({
    queryKey: ["inventory-parts-flat", activeSlug],
    queryFn: () => api.listInventoryParts(activeSlug),
    enabled: !!activeSlug && inventoryOn,
  });
  // Builds (bills-of-materials) this job can produce, drawn from inventory on
  // send; with Builds off the field is absent.
  const builds = useQuery({
    queryKey: ["digifab-builds-flat", activeSlug],
    queryFn: () => api.listDigifabBuilds(activeSlug),
    enabled: !!activeSlug && !!modulesOn?.has("builds"),
    retry: false,
  });

  const machines = useQuery({
    queryKey: ["digifab-all-machines", activeSlug],
    queryFn: () => fetchAllMachines(activeSlug),
    enabled: !!activeSlug && routeBy === "machine",
  });
  const printers = useQuery({
    queryKey: ["digifab-printers", activeSlug, connectionId],
    queryFn: () => api.listDigifabDevices(activeSlug, connectionId),
    enabled: !!connectionId && routeBy === "printer",
  });
  // Spools loaded on the chosen machine: a print there pays from them.
  const loaded = useQuery({
    queryKey: ["digifab-loaded", activeSlug, machineId],
    queryFn: () => api.digifabLoaded(activeSlug, machineId),
    enabled: !!activeSlug && routeBy === "machine" && !!machineId,
  });
  const loadedOnMachine = routeBy === "machine" ? (loaded.data?.loaded.length ?? 0) : 0;
  // Stored files to optionally upload as the real print bytes.
  const files = useQuery({
    queryKey: ["files", activeSlug],
    queryFn: () => api.listFiles(activeSlug),
    enabled: !!activeSlug,
  });

  // Auto-fill filament from the picked file's slicer metadata — the material +
  // grams the slicer already computed, so the operator doesn't retype them.
  useEffect(() => {
    if (!fileId || !activeSlug) { setSlicerMeta(null); return; }
    let cancelled = false;
    api.getDigifabSlicerMeta(activeSlug, fileId).then((m) => { if (!cancelled) setSlicerMeta(m); }).catch(() => {});
    return () => { cancelled = true; };
  }, [fileId, activeSlug]);
  // Apply the parsed meta to the still-empty fields (never clobber manual input),
  // and match a spool by material name (PLA → "PolyTerra PLA …").
  useEffect(() => {
    const m = slicerMeta;
    if (!m) return;
    if (m.material && !materialType) setMaterialType(m.material);
    if (m.filament_g != null && !materialGrams) setMaterialGrams(String(m.filament_g));
    // A printer with spools loaded pays from them, each filament from its own
    // slot: no spool to guess by name.
    if (loadedOnMachine > 0 && !materialPartId) {
      setMaterialPartId(FROM_LOADED);
      return;
    }
    if (m.material && !materialPartId) {
      const mat = m.material.toUpperCase();
      const hit = (parts.data?.items ?? []).find((p) => (p.name ?? "").toUpperCase().includes(mat));
      if (hit) setMaterialPartId(hit.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slicerMeta, parts.data, loadedOnMachine]);

  const save = useMutation({
    mutationFn: () =>
      // GATED-BY: PrintQueueSection opens NewJobModal only from New job, drawn when useCan("digifab:operate") (may.operate)
      api.createDigifabJob(activeSlug, {
        // A pool job is unassigned — no connection; the worker picks a free member.
        connection_id: routeBy === "pool" ? undefined : connectionId,
        file_ref: fileRef.trim(),
        target_device: routeBy === "printer" ? printerId || null : null,
        target_tag: routeBy === "tag" ? tag.trim() || null : null,
        target_pool: routeBy === "pool" ? poolId || null : null,
        material_part_id: materialPartId && materialPartId !== FROM_LOADED ? materialPartId : null,
        material_grams: materialPartId && materialGrams ? Number(materialGrams) : null,
        // Each filament's grams, so a multi-material print draws on the spool
        // in each slot. Only while the total is the file's own.
        material_grams_by_tool:
          materialPartId === FROM_LOADED && slicerMeta?.filament_g_by_tool?.length && Number(materialGrams) === slicerMeta.filament_g
            ? slicerMeta.filament_g_by_tool
            : null,
        material_type: materialType || null,
        filament_sources: filamentSources,
        linked_build_id: buildId || null,
        build_qty: buildId ? Math.max(1, Math.floor(Number(buildQty)) || 1) : undefined,
        file_id: fileId || null,
        linked_machine_id: routeBy === "machine" ? machineId || null : null,
        priority,
        max_attempts: maxAttempts,
      }),
    onSuccess: () => {
      toast.success(routeBy === "pool" ? "Queued to the pool. It auto-assigns to a free printer" : "Job queued");
      onCreated();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const field = "w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const lbl = "block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1";
  const machineList = machines.data?.items ?? [];
  const printerList = printers.data?.items ?? [];
  const fileList = files.data?.items ?? [];
  const poolList = pools.data?.items ?? [];
  const partList = parts.data?.items ?? [];
  const buildList = builds.data?.items ?? [];
  const routeValid =
    routeBy === "file" ||
    (routeBy === "machine" && !!machineId) ||
    (routeBy === "printer" && !!printerId) ||
    (routeBy === "tag" && !!tag.trim()) ||
    (routeBy === "pool" && !!poolId);
  // A pool job is unassigned, so it needs no connection; every other mode does.
  const connOk = routeBy === "pool" || !!connectionId;
  const queueReason = !connOk ? "Choose a connection to queue this job."
    : !fileRef.trim() ? "Add a file or routing reference to queue this job."
    : !routeValid ? ({ machine: "Choose a linked machine to queue this job.", printer: "Choose a printer to queue this job.", tag: "Enter a printer group tag to queue this job.", pool: "Choose a pool to queue this job.", file: "" })[routeBy]
    : null;

  // draft-not-kept: a print job is a chosen file and machine; nothing long is typed.
  return (
    <RecordFormModal open onClose={onClose} title="New print job">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
        className="space-y-3"
      >
        {/* Route-by first: it decides which target field (and whether a connection)
            you need, so it leads instead of hiding at the bottom. */}
        <FieldPack items={[
          {
            need: fieldNeed("routeBy", { control: "choice", label: "Where should it print?", choices: ["A specific printer", "A pool (auto-assign to a free printer)", "A linked machine", "A tag (printer group)", "By the filename (advanced routing)"] }),
            node: (
              <label className="block">
                <span className={lbl}>Where should it print?</span>
                <select value={routeBy} onChange={(e) => setRouteBy(e.target.value as typeof routeBy)} className={field}>
                  <option value="printer">A specific printer</option>
                  <option value="pool">A pool (auto-assign to a free printer)</option>
                  <option value="machine">A linked machine</option>
                  <option value="tag">A tag (printer group)</option>
                  <option value="file">By the filename (advanced routing)</option>
                </select>
              </label>
            ),
          },
          (routeBy !== "pool") ? {
            need: fieldNeed("connectionId", { control: "picker", label: "Connection" }),
            node: (
              <label className="block">
                <span className={lbl}>Connection</span>
                <Combobox
                  value={connectionId}
                  onChange={setConnectionId}
                  options={connections.map((c) => ({ value: c.id, label: c.label, hint: c.type }))}
                  placeholder="Search connections…"
                />
              </label>
            ),
          } : null,
          (routeBy === "pool") ? {
            need: fieldNeed("poolId", { control: "picker", label: "Pool" }),
            node: (
              <label className="block">
                <span className={lbl}>Pool</span>
                <Combobox
                  value={poolId}
                  onChange={setPoolId}
                  options={poolList.map((p) => ({ value: p.id, label: p.name, hint: `${p.members.length} machine${p.members.length === 1 ? "" : "s"}` }))}
                  placeholder=" - pick a pool - "
                />
                <span className="text-[11px] text-faint">Queues unassigned - {productName()} drips it onto the next free machine in the pool.</span>
              </label>
            ),
          } : null,
          (routeBy === "machine") ? {
            need: fieldNeed("machineId", { control: "picker", label: "Machine" }),
            node: (
              <label className="block">
                <span className={lbl}>Machine</span>
                <Combobox
                  value={machineId}
                  onChange={setMachineId}
                  options={machineList.map((m) => ({ value: m.id, label: m.instLabel ? `${m.name} · ${m.instLabel}` : m.name }))}
                  placeholder=" - pick a machine - "
                />
                <span className="text-[11px] text-faint">Routes to the farm printer that machine is linked to.</span>
              </label>
            ),
          } : null,
          (routeBy === "printer") ? {
            need: fieldNeed("printerId", { control: "picker", label: "Printer" }),
            node: (
              <label className="block">
                <span className={lbl}>Machine</span>
                <Combobox
                  value={printerId}
                  onChange={setPrinterId}
                  options={printerList.map((p) => ({ value: p.id, label: p.name, hint: p.state ?? undefined }))}
                  placeholder=" - pick a printer - "
                />
              </label>
            ),
          } : null,
          (routeBy === "tag") ? {
            need: fieldNeed("tag", { control: "text", label: "Tag" }),
            node: (
              <label className="block">
                <span className={lbl}>Tag</span>
                <input value={tag} onChange={(e) => setTag(e.target.value)} placeholder="pla" className={field} />
              </label>
            ),
          } : null,
          {
            need: fieldNeed("fileRef", { control: "text", label: "File / routing ref" }),
            node: (
              <label className="block">
                <span className={lbl}>File / routing ref</span>
                <input value={fileRef} onChange={(e) => setFileRef(e.target.value)} placeholder="bracket.gcode" className={field} autoFocus />
              </label>
            ),
          },
          {
            need: fieldNeed("fileId", { control: "picker", label: "Printable file (optional)" }),
            node: (
              <label className="block">
                <span className={lbl}>Printable file (optional)</span>
                <Combobox
                  value={fileId}
                  onChange={(id) => {
                    setFileId(id);
                    // Convenience: name the routing ref after the file if blank.
                    const f = fileList.find((x) => x.id === id);
                    if (f && !fileRef.trim()) setFileRef(f.filename);
                  }}
                  options={fileList.map((f) => ({ value: f.id, label: f.filename }))}
                  placeholder=" - routing-only (no upload) - "
                  allowClear
                />
                <span className="text-[11px] text-faint">
                  Pick a stored file to upload its real bytes on send. Leave blank to send routing only.
                </span>
              </label>
            ),
          },
          {
            need: fieldNeed("materialPartId", { control: "number", label: "Filament (optional)" }),
            node: modulesOn && !inventoryOn ? (
              <div className="block">
                <span className={lbl}>Filament (optional)</span>
                <span className="block text-[11px] text-faint">Turn on Inventory to track the filament a print uses.</span>
              </div>
            ) : (
              <label className="block">
                <span className={lbl}>Filament (optional)</span>
                <div className="flex gap-2">
                  <Combobox
                    value={materialPartId}
                    onChange={setMaterialPartId}
                    options={[{ value: FROM_LOADED, label: "The spools loaded on the printer" }, ...partList.map((p) => ({ value: p.id, label: p.name }))]}
                    placeholder=" - don't track material - "
                    allowClear
                    className="flex-1"
                  />
                  <NumberInput
                    min="0"
                    step="any"
                    value={materialGrams}
                    onChange={(e) => setMaterialGrams(e.target.value)}
                    placeholder="grams"
                    disabled={!materialPartId}
                    className={field + " w-28 disabled:opacity-50"}
                  />
                </div>
                {slicerMeta && (slicerMeta.material || slicerMeta.filament_g != null) ? (
                  <span className="text-[11px] text-moss-600 dark:text-moss-400">
                    ↳ from the file:{" "}
                    {[slicerMeta.material, slicerMeta.filament_g != null ? `${slicerMeta.filament_g} g` : null].filter(Boolean).join(" · ")}
                    {" "} - auto-filled from the slicer, edit if needed.
                  </span>
                ) : (
                  <span className="text-[11px] text-faint">Pick a file above and {productName()} reads the filament + grams from its slicer metadata. When the print completes, the grams are deducted from that spool's stock.</span>
                )}
              </label>
            ),
          },
        ]} />
        {routeBy === "printer" && <NewJobFilamentSources slug={activeSlug} connectionId={connectionId} deviceId={printerId} fileId={fileId} sources={filamentSources} onChange={setFilamentSources} />}
        {buildList.length === 0 && !builds.isLoading && builds.isSuccess && (
          <div className="text-[11px] text-faint italic">Tip: define a build (bill-of-materials) to have this job draw its parts from inventory automatically.</div>
        )}
        {buildList.length > 0 && (
          <div className="block">
            <label className="block">
              <span className={lbl}>Produces a build (optional)</span>
              <Combobox
                value={buildId}
                onChange={setBuildId}
                options={buildList.map((b) => ({ value: b.id, label: b.name }))}
                placeholder=" - don't make a build - "
                allowClear
              />
            </label>
            {buildId && (
              <label className="mt-1.5 flex flex-wrap items-center gap-2 text-[13px] text-content dark:text-mortar-200">
                <span>How many builds?</span>
                <NumberInput
                  min="1"
                  step="1"
                  value={buildQty}
                  onChange={(e) => setBuildQty(e.target.value)}
                  className={field + " w-20"}
                />
              </label>
            )}
            <span className="block text-[11px] text-faint mt-1">When this job is sent to the machine, the build's components are drawn from inventory and the finished part is added (× qty). A scrapped, cancelled or failed print puts them back.</span>
          </div>
        )}
        <FieldPack items={[
          {
            need: fieldNeed("priority", { control: "choice", label: "Priority" }),
            node: (
              <label className="block">
                <span className={lbl}>Priority</span>
                <select value={priority} onChange={(e) => setPriority(Number(e.target.value))} className={field}>
                  <option value={0}>Normal</option>
                  <option value={10}>High</option>
                  <option value={20}>Urgent</option>
                </select>
                <span className="text-[11px] text-faint">Higher-priority queued jobs assign to a free printer first.</span>
              </label>
            ),
          },
          {
            need: fieldNeed("maxAttempts", { control: "choice", label: "Auto-retry on fail" }),
            node: (
              <label className="block">
                <span className={lbl}>Auto-retry on fail</span>
                <select value={maxAttempts} onChange={(e) => setMaxAttempts(Number(e.target.value))} className={field}>
                  <option value={1}>No retry</option>
                  <option value={2}>1 retry</option>
                  <option value={3}>2 retries</option>
                  <option value={4}>3 retries</option>
                </select>
                <span className="text-[11px] text-faint">A failed print re-queues and re-sends up to this many times.</span>
              </label>
            ),
          },
        ]} />
        {queueReason && <p id="queue-job-reason" role="status" className="text-xs text-muted">{queueReason}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800">Cancel</button>
          <button type="submit" aria-describedby={queueReason ? "queue-job-reason" : undefined} disabled={save.isPending || !!queueReason} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white">
            {save.isPending ? "Queuing…" : "Queue job"}
          </button>
        </div>
      </form>
    </RecordFormModal>
  );
}



function ConnectionPrinters({ connection }: { connection: DigifabConnection }) {
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const printers = useQuery({
    queryKey: ["digifab-printers", activeSlug, connection.id],
    queryFn: () => api.listDigifabDevices(activeSlug, connection.id),
  });
  const machines = useQuery({
    queryKey: ["digifab-all-machines", activeSlug],
    queryFn: () => fetchAllMachines(activeSlug),
    enabled: !!activeSlug,
  });
  const links = useQuery({
    queryKey: ["digifab-links", activeSlug],
    queryFn: () => api.listDigifabLinks(activeSlug),
    enabled: !!activeSlug,
  });

  const invalidate = () => void qc.invalidateQueries({ queryKey: ["digifab-links", activeSlug] });
  const setsUp = useRoleAtLeast(ADMIN_TIER);
  const link = useMutation({
    mutationFn: (v: { remote_device_id: string; remote_device_name: string | null; machine_id: string; machine_label: string | null }) =>
      api.createDigifabLink(activeSlug, { connection_id: connection.id, ...v }),
    onSuccess: () => { toast.success("Linked to machine"); invalidate(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const unlink = useMutation({
    mutationFn: (id: string) => api.deleteDigifabLink(activeSlug, id),
    onSuccess: () => { toast.success("Unlinked"); invalidate(); },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const items = printers.data?.items ?? [];
  const machineList = machines.data?.items ?? [];
  // Links for THIS connection, indexed by farm printer id.
  const linkByPrinter = new Map(
    (links.data?.items ?? []).filter((l) => l.connection_id === connection.id).map((l) => [l.remote_device_id, l]),
  );

  return (
    <div>
      {printers.isLoading && <div className="text-xs text-muted py-1">Loading printers…</div>}
      {printers.isError && <div className="text-xs text-ember-500 py-1">Couldn't reach the farm - test the connection.</div>}
      {!printers.isLoading && !printers.isError && items.length === 0 && (
        <div className="text-xs text-muted italic py-1">No printers reported.</div>
      )}
      <ul className="divide-y divide-line dark:divide-slate-800">
        {items.map((p) => {
          const linked = linkByPrinter.get(p.id);
          return (
            <li key={p.id} className="py-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-sm">
              <Printer size={14} className="text-faint shrink-0" />
              <div className="flex-1 min-w-0 basis-24">
                <div data-testid="farm-printer-name" className="text-content dark:text-mortar-100 truncate">{p.name}</div>
                <div className="flex flex-wrap items-center gap-x-2">
                  {p.state && <span className="text-[11px] text-faint">{p.state}</span>}
                  <span className={"text-[11px] " + (p.enabled ? "text-moss-600 dark:text-moss-400" : "text-faint")}>
                    {p.enabled ? "enabled" : "disabled"}
                  </span>
                </div>
                {linked && (
                  <div className="text-[11px] text-accent dark:text-cobble-400 mt-0.5">
                    → {linked.machine_label ?? "linked machine"}
                  </div>
                )}
              </div>
              {setsUp && <Combobox
                className="w-full sm:w-56"
                disabled={link.isPending || unlink.isPending || machines.isLoading}
                value={linked?.machine_id ?? ""}
                allowClear
                placeholder=" - link to machine - "
                options={machineList.map((m) => ({ value: m.id, label: m.instLabel ? `${m.name} · ${m.instLabel}` : m.name }))}
                onChange={(machineId) => {
                  if (!machineId) {
                    if (linked) unlink.mutate(linked.id);
                    return;
                  }
                  const m = machineList.find((mm) => mm.id === machineId);
                  link.mutate({
                    remote_device_id: p.id,
                    remote_device_name: p.name,
                    machine_id: machineId,
                    machine_label: m?.name ?? null,
                  });
                }}
              />}
            </li>
          );
        })}
      </ul>
      {setsUp && <p className="mt-2 text-[11px] text-faint">
        Link a farm printer to one of your machines - a job linked to that machine then routes to its printer automatically.
      </p>}
    </div>
  );
}

// ── Fleet view ────────────────────────────────────────────────────────────
// The live floor: every connection's machines + their state, with Cobblr's
// in-flight jobs overlaid. Polls every 12s. Coordinate-not-control — this only
// reads what each manager reports; it never drives hardware.

// ── File library — stored 3MF/gcode with slicer thumbnails, send to a machine ──
function LibrarySection({ slug }: { slug: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [materialItem, setMaterialItem] = useState<DigifabLibraryItem | null>(null);
  const canRename = useCan("digifab:rename-print-file");
  const lib = useQuery({ queryKey: ["digifab-library", slug], queryFn: () => api.listDigifabLibrary(slug), enabled: !!slug });
  const upload = useMutation({
    mutationFn: (file: File) => api.uploadDigifabLibrary(slug, file),
    onSuccess: (item) => { toast.success("Added to library"); if (item.kind === "lbrn2" && canRename) setMaterialItem(item); void qc.invalidateQueries({ queryKey: ["digifab-library", slug] }); },
    onError: (e) => toast.error(errorSentence(e, "Upload failed")),
  });
  const itemsL = lib.data?.items ?? [];
  const confirm = useConfirm();
  const mayRemove = useCan("digifab:delete-print-file");
  const sent = (lib.data?.items ?? []).filter((it) => it.metadata?.sent_from);
  const clearSent = useMutation({
    // One delete each, so a file a saved plan still needs is kept and said.
    mutationFn: async () => {
      const results = await Promise.allSettled(sent.map((it) => api.deleteDigifabLibrary(slug, it.id)));
      return results.filter((r) => r.status === "rejected").length;
    },
    onSuccess: (kept) => { if (kept) toast.error(`${kept} could not be deleted and ${kept === 1 ? "was" : "were"} kept.`); },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["digifab-library", slug] }),
  });
  return (
    <section className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100">Library</h2>
        <span className="text-xs text-faint">{itemsL.length} file{itemsL.length === 1 ? "" : "s"}</span>
        <div className="flex-1" />
        {mayRemove && sent.length > 0 && (
          <button
            disabled={clearSent.isPending}
            onClick={async () => { if (await confirm({ title: `Delete the ${sent.length} file${sent.length === 1 ? "" : "s"} sent from a slicer?`, message: "Removes them from the library. Prints already made from them are not touched.", confirmLabel: "Delete", destructive: true })) clearSent.mutate(); }}
            className="min-h-11 rounded border border-line px-2.5 py-1 text-xs disabled:opacity-50"
          >
            {clearSent.isPending ? "Deleting…" : `Delete files from slicers (${sent.length})`}
          </button>
        )}
        <MutationError mutation={clearSent} />
        <input ref={fileRef} type="file" accept=".3mf,.gcode,.gco,.g,.goo,.nc,.tap,.svg,.dxf,.ai,.pdf,.lbrn2" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload.mutate(f); e.target.value = ""; }} />
        <button onClick={() => fileRef.current?.click()} disabled={upload.isPending} className="inline-flex items-center gap-1.5 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-2.5 py-1 text-xs disabled:opacity-50">
          <Plus size={13} /> {upload.isPending ? "Uploading…" : "Upload file"}
        </button>
      </div>
      {itemsL.length === 0 ? (
        <div className="text-xs text-muted dark:text-slate-400 italic">No files yet. Upload a drawing or prepared machine file: SVG, DXF, AI, PDF, .lbrn2, .3mf, .gcode, .goo, .nc or .tap.</div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
          {itemsL.map((it) => <LibraryCard key={it.id} item={it} slug={slug} />)}
        </div>
      )}
      {materialItem && <Modal open title="What material does this file need?" onClose={() => setMaterialItem(null)}><p className="mb-4">Save the thickness and minimum sheet size once for this prepared file. You can edit it later.</p><LaserMaterialForm onSave={async tag => { try { await api.renameDigifabLibrary(slug, materialItem.id, { laser_material: tag }); setMaterialItem(null); void qc.invalidateQueries({ queryKey: ["digifab-library", slug] }); } catch (e) { toast.error(errorSentence(e, "Material could not be saved")); } }} /></Modal>}
    </section>
  );
}

export function LibraryCard({ item, slug }: { item: DigifabLibraryItem; slug: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  // ?print=<id>: a notice about a file a slicer sent opens this file's Send (#10068).
  const [linked, setLinked] = useSearchParams();
  const [sendOpen, setSendOpen] = useState(() => linked.get("print") === item.id);
  const closeSend = () => {
    setSendOpen(false);
    if (linked.has("print")) setLinked((p) => { const next = new URLSearchParams(p); next.delete("print"); return next; }, { replace: true });
  };
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [materialOpen, setMaterialOpen] = useState(false);
  const may = { send: useCan("digifab:operate"), remove: useCan("digifab:delete-print-file"), rename: useCan("digifab:rename-print-file") };
  const thumb = useImageSrc(item.thumbnail_file_id ? api.fileRawUrl(slug, item.thumbnail_file_id) : null);
  const del = useMutation({
    mutationFn: () => api.deleteDigifabLibrary(slug, item.id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["digifab-library", slug] }),
    onError: (e) => toast.error(errorSentence(e, "Delete failed")),
  });
  const size = item.size_bytes > 1_048_576 ? `${(item.size_bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(item.size_bytes / 1024))} KB`;
  return (
    // Draggable: drop it on a fleet tile to print it THERE (confirm-gated) —
    // the FDMM drag-a-gcode-onto-a-printer interaction.
    <div
      className="rounded-lg border border-line dark:border-slate-700 overflow-hidden flex flex-col cursor-grab active:cursor-grabbing"
      draggable={!!may.send && !(item.metadata?.laser_layout || item.metadata?.cutter_plan) && !["svg", "dxf"].includes(item.kind)}
      onDragStart={(e) => {
        e.dataTransfer.setData(LIBRARY_DRAG_MIME, JSON.stringify({ name: item.name, file_id: item.file_id }));
        e.dataTransfer.effectAllowed = "copy";
      }}
      title={(item.metadata?.laser_layout || item.metadata?.cutter_plan) ? "Use the queued job at its machine station" : "Drag onto a fleet machine to send it there"}
    >
      {item.kind === "svg" && !item.thumbnail_file_id ? <FilePreview src={api.fileRawUrl(slug, item.file_id, "original")} filename={/\.svg$/i.test(item.name) ? item.name : `${item.name}.svg`} className="aspect-square bg-subtle overflow-hidden" /> : <EntityPhoto src={thumb} alt={item.name} aspect="square" fit="contain" placeholder={<Boxes size={26} className="text-faint" />} />}
      <div className="p-2 space-y-1 flex-1 flex flex-col">
        <div className="text-xs text-content dark:text-mortar-100 truncate" title={item.name}>{item.name}</div>
        <div className="flex items-center gap-1 text-[10px] text-faint flex-wrap">
          <span className="uppercase">{item.kind}</span>
          {item.plate_count > 1 && <span>· {item.plate_count} plates</span>}
          <span>· {size}</span>
          {item.metadata?.material && <span>· {item.metadata.material}</span>}
          {item.metadata?.sent_from && <span>· from a slicer{item.metadata.sent_from.by_name ? `, ${item.metadata.sent_from.by_name}` : ""}</span>}
          {item.metadata?.estimated_sec && (
            <span>· ~{Math.floor(item.metadata.estimated_sec / 3600)}h{Math.round((item.metadata.estimated_sec % 3600) / 60)}m</span>
          )}
          {item.metadata?.resin_ml != null && <span>· {item.metadata.resin_ml} ml resin</span>}
          {item.metadata?.layers != null && <span>· {item.metadata.layers} layers</span>}
          {item.metadata?.parts_per_plate && <span>· {item.metadata.parts_per_plate}{item.metadata.laser_layout ? " parts/sheet" : "×/plate"}</span>}
        </div>
        <div className="flex items-center gap-1.5 pt-1 mt-auto">
          {may.send && !(item.metadata?.laser_layout || item.metadata?.cutter_plan) && !["svg", "dxf"].includes(item.kind) && <button onClick={() => setSendOpen(true)} className="flex-1 inline-flex items-center justify-center gap-1 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-2 py-1 text-[11px]"><Send size={11} /> Send</button>}
          {(item.metadata?.laser_layout || item.metadata?.cutter_plan) && <span className="text-xs text-muted">Use the queued job at its station.</span>}
          {may.remove && <button
            aria-label="Delete"
            onClick={async () => { if (await confirm({ title: `Delete "${item.name}"?`, message: "Removes it from the library (doesn't touch any machine).", confirmLabel: "Delete", destructive: true })) del.mutate(); }}
            disabled={del.isPending || !!(item.metadata?.laser_layout || item.metadata?.cutter_plan)}
            className="text-faint hover:text-ember-500 p-1 disabled:opacity-50"
            title="Delete"
          ><Trash2 size={13} /></button>}
        </div>
        {["svg", "dxf"].includes(item.kind) && <button className="min-h-11 text-xs underline" onClick={() => setLayoutOpen(true)}>Prepare laser batch</button>}
        {may.rename && item.kind === "lbrn2" && !(item.metadata?.laser_layout || item.metadata?.cutter_plan) && <button className="min-h-11 text-xs underline" onClick={() => setMaterialOpen(true)}>{item.metadata?.laser_material ? `${item.metadata.laser_material.thickness_mm} mm ${item.metadata.laser_material.material} · Edit material` : "Set file material"}</button>}
      </div>
      {layoutOpen && <LaserLayoutPlanner slug={slug} item={item} onClose={() => setLayoutOpen(false)} />}
      {sendOpen && may.send && <LibrarySendModal item={item} slug={slug} onClose={closeSend} />}
      {materialOpen && <Modal open title="File material" onClose={() => setMaterialOpen(false)}><LaserMaterialForm initial={item.metadata?.laser_material} onSave={async tag => { try { await api.renameDigifabLibrary(slug, item.id, { laser_material: tag }); setMaterialOpen(false); void qc.invalidateQueries({ queryKey: ["digifab-library", slug] }); } catch (e) { toast.error(errorSentence(e, "Material could not be saved")); } }} /></Modal>}
    </div>
  );
}

export function LibrarySendModal({ item, slug, onClose }: { item: DigifabLibraryItem; slug: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [mode, setMode] = useState<"printer" | "pool">("printer");
  const [connectionId, setConnectionId] = useState("");
  const [deviceId, setDeviceId] = useState("");
  const [poolId, setPoolId] = useState("");
  const conns = useQuery({ queryKey: ["digifab-connections", slug], queryFn: () => api.listDigifabConnections(slug), enabled: !!slug });
  const pools = useQuery({ queryKey: ["digifab-pools", slug], queryFn: () => api.listDigifabPools(slug), enabled: !!slug });
  const devices = useQuery({ queryKey: ["digifab-printers", slug, connectionId], queryFn: () => api.listDigifabDevices(slug, connectionId), enabled: !!connectionId && mode === "printer" });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["digifab-jobs", slug] });
    void qc.invalidateQueries({ queryKey: ["digifab-fleet", slug] });
  };
  const sent = () => { refresh(); onClose(); };
  const startReview = useJobStartReview(sent);
  const send = useMutation({
    mutationFn: async () => {
      // GATED-BY: LibraryCard opens LibrarySendModal only from Send, drawn when useCan("digifab:operate") (may.send)
      if (mode === "pool") return api.sendDigifabLibrary(slug, item.id, { target_pool: poolId });
      const job = await api.createDigifabJob(slug, { connection_id: connectionId, target_device: deviceId, file_ref: item.name, file_id: item.file_id });
      refresh();
      await startReview.beforeStart(job.id, async () => { await api.sendDigifabJob(slug, job.id); sent(); });
      return { job_id: job.id, status: "queued" };
    },
    onSuccess: () => { if (mode === "pool") { toast.success("Queued to the pool. It auto-assigns to a free machine"); sent(); } },
    onError: (e) => toast.error(errorSentence(e, "Send failed")),
  });
  const connList = conns.data?.items ?? [];
  const poolList = pools.data?.items ?? [];
  const deviceList = devices.data?.items ?? [];
  const field = "w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const lbl = "block text-[10px] uppercase tracking-widest text-faint mb-1";
  const ready = mode === "pool" ? !!poolId : !!connectionId && !!deviceId;
  return (
    <RecordFormModal open onClose={onClose} title={`Send "${item.name}"`}>
      {startReview.sheet}
      <div className="space-y-3">
        <div className="flex gap-1.5">
          <button type="button" onClick={() => setMode("printer")} className={"flex-1 text-xs px-2 py-1 rounded border " + (mode === "printer" ? "border-accent text-accent" : "border-line dark:border-slate-600 text-muted")}>A machine</button>
          <button type="button" onClick={() => setMode("pool")} className={"flex-1 text-xs px-2 py-1 rounded border " + (mode === "pool" ? "border-accent text-accent" : "border-line dark:border-slate-600 text-muted")}>A pool</button>
        </div>
        {mode === "printer" ? (
          <>
            <label className="block">
              <span className={lbl}>Connection</span>
              <select value={connectionId} onChange={(e) => { setConnectionId(e.target.value); setDeviceId(""); }} className={field}>
                <option value=""> - pick - </option>
                {connList.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
            </label>
            <label className="block">
              <span className={lbl}>Machine</span>
              <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)} disabled={!connectionId} className={field + " disabled:opacity-50"}>
                <option value="">{devices.isLoading ? "Loading…" : "Pick one"}</option>
                {deviceList.map((d) => <option key={d.id} value={d.id}>{d.name || d.id}</option>)}
              </select>
            </label>
          </>
        ) : (
          <label className="block">
            <span className={lbl}>Pool</span>
            <select value={poolId} onChange={(e) => setPoolId(e.target.value)} className={field}>
              <option value=""> - pick - </option>
              {poolList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <span className="text-[11px] text-faint">Goes to the next free machine in the pool.</span>
          </label>
        )}
        <p className="text-[11px] text-faint">Bambu over the cloud can't accept an arbitrary file - send works on FDM Monster / OctoPrint / Klipper / edge-bridge machines (Bambu LAN later).</p>
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onClose} className="px-3 py-1.5 text-sm rounded border border-line dark:border-slate-600">Cancel</button>
          <button onClick={() => send.mutate()} disabled={!ready || send.isPending || startReview.busy} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 text-white disabled:opacity-50">{send.isPending ? "Sending…" : "Send"}</button>
        </div>
      </div>
    </RecordFormModal>
  );
}


/** Batch bar for selected fleet tiles — pause/resume/stop the selected running
 *  jobs, clear the selected finished beds. Each action shows only when at least
 *  one selected machine is eligible; one confirm per batch. */
// dropdown-click at a time was the pain). A searchable checklist popover.
function PoolMemberAdder({
  available,
  onAdd,
}: {
  available: { name: string; connLabel: string; connId: string; deviceId: string }[];
  onAdd: (keys: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<Set<string>>(new Set());
  const trigger = useRef<HTMLButtonElement>(null);

  const filtered = available.filter((d) => {
    const s = q.trim().toLowerCase();
    return !s || textHas(d.name, s) || textHas(d.connLabel, s);
  });
  const toggle = (key: string) =>
    setSel((prev) => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const commit = () => { if (sel.size) onAdd([...sel]); setSel(new Set()); setQ(""); setOpen(false); };

  return (
    <div className="inline-block">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="text-[11px] border border-dashed border-line dark:border-slate-600 rounded bg-transparent px-1.5 py-0.5 text-faint hover:text-accent hover:border-accent"
      >
        + add machines…
      </button>
      {open && (
        <AnchoredPopover anchor={trigger} kind="dialog" onClose={() => setOpen(false)} aria-label="Add machines" data-testid="pool-add-machines" className="w-64 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 shadow-lg p-2">
          <SearchInput autoFocus value={q} onChange={setQ} placeholder="Search machines…" aria-label="Search machines" size="sm" wrapperClassName="mb-1.5" />
          <ul className="max-h-48 overflow-auto space-y-0.5">
            {filtered.length === 0 && <li className="text-[11px] text-faint italic px-1 py-1">No machines</li>}
            {filtered.map((d) => {
              const key = `${d.connId}:${d.deviceId}`;
              return (
                <li key={key}>
                  <label className="flex items-center gap-2 px-1 py-1 text-xs text-content dark:text-mortar-100 cursor-pointer hover:bg-subtle dark:hover:bg-slate-800 rounded">
                    <input type="checkbox" checked={sel.has(key)} onChange={() => toggle(key)} className="shrink-0" />
                    {/* The printer NAME gets priority; the connection it's on is
                        secondary — capped + truncated first so the name reads. */}
                    <span className="flex-1 min-w-0 truncate">{d.name}</span>
                    <span className="text-[10px] text-faint truncate shrink-0 max-w-[38%]" title={d.connLabel}>{d.connLabel}</span>
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center justify-between pt-1.5 mt-1 border-t border-line dark:border-slate-700">
            <span className="text-[10px] text-faint">{sel.size} selected</span>
            <button
              type="button"
              onClick={commit}
              disabled={!sel.size}
              className="text-[11px] rounded bg-cobble-600 hover:bg-cobble-700 text-white px-2 py-0.5 disabled:opacity-50"
            >
              Add{sel.size ? ` ${sel.size}` : ""}
            </button>
          </div>
        </AnchoredPopover>
      )}
    </div>
  );
}

function PoolsSection({ slug }: { slug: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [name, setName] = useState("");

  const pools = useQuery({ queryKey: ["digifab-pools", slug], queryFn: () => api.listDigifabPools(slug), enabled: !!slug });
  const fleet = useQuery({ queryKey: ["digifab-fleet", slug], queryFn: () => api.getDigifabFleet(slug), enabled: !!slug });
  const invalidate = () => void qc.invalidateQueries({ queryKey: ["digifab-pools", slug] });

  // (connection:device) → { name, connLabel } for naming members + the picker.
  const deviceIndex = new Map<string, { name: string; connLabel: string; connId: string; deviceId: string }>();
  for (const c of fleet.data?.connections ?? []) {
    for (const d of c.devices) deviceIndex.set(`${c.connection_id}:${d.id}`, { name: d.name, connLabel: c.label, connId: c.connection_id, deviceId: d.id });
  }

  const create = useMutation({
    mutationFn: () => api.createDigifabPool(slug, name.trim()),
    onSuccess: () => { setName(""); toast.success("Pool created"); invalidate(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const addMember = useMutation({
    mutationFn: (v: { poolId: string; connId: string; deviceId: string }) =>
      api.addDigifabPoolMember(slug, v.poolId, v.connId, v.deviceId),
    onSuccess: invalidate,
    onError: (e) => toast.error(errorSentence(e)),
  });
  const removeMember = useMutation({
    mutationFn: (v: { poolId: string; connId: string; deviceId: string }) =>
      api.removeDigifabPoolMember(slug, v.poolId, v.connId, v.deviceId),
    onSuccess: invalidate,
    onError: (e) => toast.error(errorSentence(e)),
  });
  const del = useMutation({
    mutationFn: (id: string) => api.deleteDigifabPool(slug, id),
    onSuccess: () => { toast.success("Pool removed"); invalidate(); },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const poolList = pools.data?.items ?? [];
  const may = { make: useCan("digifab:make-pool"), remove: useCan("digifab:remove-pool"), takeOut: useCan("digifab:remove-from-pool"), add: useRoleAtLeast(ADMIN_TIER) };

  return (
    <section className="space-y-2 pt-2">
      <div className="flex flex-wrap items-center gap-2 sm:gap-3 border-b border-line dark:border-slate-700 pb-2">
        <Layers size={16} className="text-accent" />
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100">Pools</h2>
        <span className="text-[11px] text-faint">{poolList.length}</span>
        <div className="flex-1" />
        {may.make && <form
          onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}
          className="flex min-w-0 max-w-full items-center gap-1.5"
        >
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="New pool name"
            className="px-2 py-1 text-xs border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900 min-w-0 w-32 sm:w-40"
          />
          <button type="submit" disabled={!name.trim() || create.isPending} className="inline-flex items-center gap-1 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-2 py-1 text-xs disabled:opacity-50">
            <Plus size={12} /> Add
          </button>
        </form>}
      </div>

      {poolList.length === 0 ? (
        <div className="text-[13px] text-muted dark:text-slate-400 italic">
          No pools. A pool is a set of machines you queue jobs onto - {productName()} drips each job onto the next free one. Great for running many printers as one farm.
        </div>
      ) : (
        <div className="space-y-2">
          {poolList.map((p) => {
            const memberKeys = new Set(p.members.map((m) => `${m.connection_id}:${m.remote_device_id}`));
            const available = [...deviceIndex.values()].filter((d) => !memberKeys.has(`${d.connId}:${d.deviceId}`));
            return (
              <div key={p.id} className="rounded-lg border border-line dark:border-slate-700 p-2.5">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-content dark:text-mortar-100">{p.name}</span>
                  <span className="text-[11px] text-faint">{p.members.length} machine{p.members.length === 1 ? "" : "s"}</span>
                  {typeof p.config.hour_rate === "number" && <span className="text-[11px] text-faint">· {formatMoney(centsFromAmount(p.config.hour_rate), { currency: String(p.config.hour_rate_currency ?? "") || undefined })} an hour</span>}
                  <div className="flex-1" />
                  {may.remove && <button disabled={del.isPending}
                    aria-label="Remove pool"
                    onClick={async () => {
                      const ok = await confirm({ title: `Remove pool "${p.name}"?`, message: "Jobs already assigned keep running; nothing is sent anywhere.", confirmLabel: "Remove", destructive: true });
                      if (ok) del.mutate(p.id);
                    }}
                    title="Remove pool"
                    className="text-faint hover:text-ember-500 transition p-1"
                  >
                    <Trash2 size={14} />
                  </button>}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {p.members.map((m) => {
                    const info = deviceIndex.get(`${m.connection_id}:${m.remote_device_id}`);
                    return (
                      <span key={`${m.connection_id}:${m.remote_device_id}`} className="inline-flex items-center gap-1 rounded bg-subtle dark:bg-slate-800 px-2 py-0.5 text-[11px] text-content dark:text-mortar-200">
                        {info?.name ?? m.remote_device_id}
                        {may.takeOut && <button disabled={removeMember.isPending}
                          aria-label="Remove from pool"
                          onClick={() => removeMember.mutate({ poolId: p.id, connId: m.connection_id, deviceId: m.remote_device_id })}
                          className="text-faint hover:text-ember-500"
                          title="Remove from pool"
                        >
                          <X size={11} />
                        </button>}
                      </span>
                    );
                  })}
                  {may.add && available.length > 0 && (
                    <PoolMemberAdder
                      available={available}
                      onAdd={(keys) => {
                        for (const key of keys) {
                          const info = deviceIndex.get(key);
                          if (info) addMember.mutate({ poolId: p.id, connId: info.connId, deviceId: info.deviceId });
                        }
                      }}
                    />
                  )}
                </div>
                <HourRateEditor slug={slug} target={{ pool: p.id }} current={typeof p.config.hour_rate === "number" ? { amount: p.config.hour_rate, currency: String(p.config.hour_rate_currency ?? "USD") } : null} />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

// Migrate an FDM Monster farm in. "Direct" recreates each printer as its own
// Cobblr connection (matching driver type per printer) and drops FDMM from the
// path; "mirror" keeps FDMM and just pools its printers.
function FdmmImportModal({ slug, onClose, onDone }: { slug: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [mode, setMode] = useState<"direct" | "mirror">("direct");
  const [poolName, setPoolName] = useState("Imported farm");

  const run = useMutation({
    mutationFn: () =>
      // GATED-BY: FdmmImportModal: DigifabPage opens this only from its Setup buttons drawn when useRoleAtLeast(ADMIN_TIER) (setsUp)
      api.importDigifabFdmMonster(slug, { base_url: serverAddressToSave(baseUrl), api_key: apiKey.trim() || undefined, mode, pool_name: poolName.trim() || "Imported farm" }),
    onSuccess: (r) => {
      toast.success(
        r.mode === "direct"
          ? `Imported ${r.created ?? 0} printer${r.created === 1 ? "" : "s"} as direct connections${r.skipped ? ` (${r.skipped} had no URL)` : ""} → pool "${r.pool_name}"`
          : `Mirrored ${r.mirrored ?? 0} printer${r.mirrored === 1 ? "" : "s"} → pool "${r.pool_name}" (FDM Monster kept)`,
      );
      onDone();
      onClose();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const field = "w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const lbl = "block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1";
  return (
    <Modal open onClose={onClose} title="Import from FDM Monster" size="md">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (baseUrl.trim()) run.mutate();
        }}
        className="space-y-3"
      >
        <p className="text-[13px] text-muted dark:text-slate-400">
          Point {productName()} at your FDM Monster and bring its printers in.
        </p>
        <label className="block">
          <span className={lbl}>FDM Monster URL</span>
          <AddressInput value={baseUrl} onValue={setBaseUrl} placeholder="http://fdm-monster.local:4000" className={field} autoFocus />
        </label>
        <label className="block">
          <span className={lbl}>API key (optional)</span>
          <input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="fdmm_api_…" className={field} />
        </label>
        <div className="space-y-1.5">
          <span className={lbl}>How</span>
          <SegmentedChoice
            stack
            label="How"
            value={mode}
            onChange={setMode}
            options={[
              {
                value: "direct",
                label: "Connect to each printer directly",
                hint: `Recreate every printer as its own ${productName()} connection (OctoPrint, Klipper, … matched per printer) and pool them. Drops FDM Monster from the path.`,
              },
              {
                value: "mirror",
                label: "Keep FDM Monster, mirror its printers",
                hint: `Add one FDM Monster connection and ${withArticle(productName())} pool over its printers. FDM Monster still does the comms.`,
              },
            ]}
          />
        </div>
        <label className="block">
          <span className={lbl}>Pool name</span>
          <input value={poolName} onChange={(e) => setPoolName(e.target.value)} className={field} />
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800">
            Cancel
          </button>
          <button type="submit" disabled={run.isPending || !baseUrl.trim()} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white">
            {run.isPending ? "Importing…" : "Import"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// The five printer/CNC firmwares digifab ships declarative drivers for (the
// catalog ids are stable). FDM Monster / mock are connection-managers, not a
// single printer's firmware, so they're not bulk-add targets.
const FIRMWARE_TYPES: { id: string; label: string }[] = [
  { id: "klipper-moonraker", label: "Klipper · Moonraker (Mainsail/Fluidd)" },
  { id: "octoprint", label: "OctoPrint" },
  { id: "prusalink", label: "PrusaLink" },
  { id: "duet-rrf", label: "Duet · RepRapFirmware" },
  { id: "fluidnc", label: "FluidNC (GRBL)" },
];
const firmwareLabel = (id: string) => FIRMWARE_TYPES.find((t) => t.id === id)?.label ?? id;

type BulkRow = { name?: string; url: string; apiKey?: string };

// Parse the paste box: one printer per line, `url` | `name, url` | `name, url, apikey`.
// Blank lines and `#` comments are skipped.
function parseBulk(text: string): BulkRow[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((line) => {
      const parts = line.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length <= 1) return { url: parts[0] ?? line };
      return { name: parts[0], url: parts[1]!, apiKey: parts[2] };
    });
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

// Best-effort per-row firmware from the URL/port + printer name. A sensible
// starting guess when a printer can't be probed (offline, or a firmware with no
// network API to detect) — so three differently-named printers don't all inherit
// one wrong default. Always overridable via the per-row picker. `:7125` is
// Moonraker's default; the rest are name hints (Voron→Klipper, Prusa→PrusaLink…).
function guessFirmware(row: BulkRow): string | null {
  try { if (new URL(row.url).port === "7125") return "klipper-moonraker"; } catch { /* not a URL */ }
  const hay = `${row.name ?? ""} ${row.url}`.toLowerCase();
  if (/moonraker|mainsail|fluidd|klipper|voron|ratrig|trident/.test(hay)) return "klipper-moonraker";
  if (/prusalink|prusa|\bmk[234]s?\b|\bxl\b|\bmini\b/.test(hay)) return "prusalink";
  if (/octoprint|ender|creality|marlin/.test(hay)) return "octoprint";
  if (/duet|reprap|\brrf\b/.test(hay)) return "duet-rrf";
  if (/fluidnc|grbl/.test(hay)) return "fluidnc";
  return null;
}

// Stand up a NEW farm by pasting a list of printer URLs. One direct connection
// per printer (driver auto-installed), optional pool, optional per-row firmware
// auto-detect, optional reach test. Backed by POST …/digifab/bulk/connections.
function BulkAddModal({ slug, onClose, onDone }: { slug: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [defaultType, setDefaultType] = useState(FIRMWARE_TYPES[0]!.id);
  const [text, setText] = useState("");
  const [poolName, setPoolName] = useState("");
  const [testEach, setTestEach] = useState(true);
  const [detected, setDetected] = useState<Record<string, string | null>>({});
  const [detecting, setDetecting] = useState(false);
  // Explicit per-row firmware overrides, index-keyed (two rows can share a blank
  // URL). Effective firmware = user override › probe result › URL/name guess › default.
  const [rowTypes, setRowTypes] = useState<Record<number, string>>({});

  const rows = useMemo(() => parseBulk(text), [text]);
  const effectiveType = (r: BulkRow, i: number) => rowTypes[i] ?? detected[r.url] ?? guessFirmware(r) ?? defaultType;

  const detect = async () => {
    setDetecting(true);
    const next: Record<string, string | null> = {};
    for (const r of rows) {
      try {
        // GATED-BY: BulkAddModal: DigifabPage opens this only from its Setup buttons drawn when useRoleAtLeast(ADMIN_TIER) (setsUp)
        const res = await api.detectDigifabType(slug, { url: r.url, api_key: r.apiKey });
        next[r.url] = res.type;
      } catch {
        next[r.url] = null;
      }
    }
    setDetected(next);
    setDetecting(false);
    const hits = Object.values(next).filter(Boolean).length;
    toast[hits ? "success" : "info"](hits ? `Detected ${hits} of ${rows.length}` : "Couldn't detect any, so using the default type");
  };

  const run = useMutation({
    mutationFn: () =>
      // GATED-BY: BulkAddModal: DigifabPage opens this only from its Setup buttons drawn when useRoleAtLeast(ADMIN_TIER) (setsUp)
      api.bulkAddDigifabConnections(slug, {
        default_type: defaultType,
        pool_name: poolName.trim() || undefined,
        test: testEach,
        printers: rows.map((r, i) => ({ name: r.name, url: r.url, api_key: r.apiKey, type: rowTypes[i] ?? detected[r.url] ?? guessFirmware(r) ?? undefined })),
      }),
    onSuccess: (r) => {
      const reach = r.results.filter((x) => x.reachable).length;
      toast[r.failed ? "info" : "success"](
        `Added ${r.created} printer${r.created === 1 ? "" : "s"}` +
          (testEach ? ` · ${reach} reachable` : "") +
          (r.pool_name ? ` → pool "${r.pool_name}"` : "") +
          (r.failed ? ` · ${r.failed} failed` : ""),
      );
      onDone();
      onClose();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const field = "w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const lbl = "block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1";
  return (
    <Modal open onClose={onClose} title="Add several printers" size="lg">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (rows.length) run.mutate();
        }}
        className="space-y-3"
      >
        <p className="text-[13px] text-muted dark:text-slate-400">
          Paste a list of printer URLs - {productName()} makes one direct connection per line and (optionally) groups them into a pool.
          For migrating an existing FDM Monster farm, use <b>Import farm</b> instead.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className={lbl}>Default firmware</span>
            <select value={defaultType} onChange={(e) => setDefaultType(e.target.value)} className={field}>
              {FIRMWARE_TYPES.map((t) => (
                <option key={t.id} value={t.id}>{t.label}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className={lbl}>Pool name (optional)</span>
            <input value={poolName} onChange={(e) => setPoolName(e.target.value)} placeholder="Print farm" className={field} />
          </label>
        </div>
        <label className="block">
          <span className={lbl}>Printers - one per line</span>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={6}
            spellCheck={false}
            placeholder={"http://voron.local:7125\nMK4, http://192.168.1.40, prusa_api_key\n# url  |  name, url  |  name, url, apikey"}
            className={field + " font-mono text-xs"}
            autoFocus
          />
        </label>

        {rows.length > 0 && (
          <div className="border border-line dark:border-slate-700 rounded">
            <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-line dark:border-slate-800">
              <span className="text-[11px] uppercase tracking-widest text-faint">{rows.length} printer{rows.length === 1 ? "" : "s"}</span>
              <button
                type="button"
                onClick={detect}
                disabled={detecting}
                className="inline-flex items-center gap-1.5 text-xs text-accent hover:underline disabled:opacity-50"
                title="Probe each URL to guess its firmware"
              >
                {detecting ? <RefreshCw size={12} className="animate-spin" /> : <Wifi size={12} />} Detect firmware
              </button>
            </div>
            <ul className="max-h-44 overflow-auto divide-y divide-line dark:divide-slate-800">
              {rows.map((r, i) => {
                const det = detected[r.url];
                return (
                  <li key={i} className="px-2.5 py-1.5 flex items-center gap-2 text-[13px]">
                    <Printer size={13} className="text-faint shrink-0" />
                    <span className="font-medium text-content dark:text-mortar-100 truncate">{(r.name || hostOf(r.url)).trim()}</span>
                    <span className="text-[11px] font-mono text-faint truncate flex-1">{r.url}</span>
                    {det ? <span className="text-[11px] text-moss-600 dark:text-moss-400 shrink-0" title="firmware detected by probe">✓</span> : null}
                    <select
                      value={effectiveType(r, i)}
                      onChange={(e) => setRowTypes((m) => ({ ...m, [i]: e.target.value }))}
                      className="text-[11px] py-0.5 pl-1.5 pr-5 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 shrink-0 max-w-[200px]"
                      title={det ? "detected by probe (change to override)" : rowTypes[i] ? "your choice" : "guessed from the name/URL (change if wrong)"}
                    >
                      {FIRMWARE_TYPES.map((t) => (
                        <option key={t.id} value={t.id}>{firmwareLabel(t.id)}</option>
                      ))}
                    </select>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <label className="flex items-center gap-2 text-[13px] cursor-pointer">
          <input type="checkbox" checked={testEach} onChange={(e) => setTestEach(e.target.checked)} />
          <span>Test each printer after adding</span>
        </label>

        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="px-3 py-1.5 text-sm rounded text-content hover:bg-subtle dark:hover:bg-slate-800">
            Cancel
          </button>
          <button type="submit" disabled={run.isPending || rows.length === 0} className="px-3 py-1.5 text-sm rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white">
            {run.isPending ? "Adding…" : `Add ${rows.length || ""} printer${rows.length === 1 ? "" : "s"}`.trim()}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ── Production runs — "make N of these, stop when done" on a pool. The run
// mints ordinary pool jobs to the over-dispatch ceiling; the bed-clear verdict
// is what counts a plate (good counts, scrapped auto-replaces). ──
export function ProductionRunsSection({ slug }: { slug: string }) {
  const fleet = useQuery({ queryKey: ["digifab-fleet", slug], queryFn: () => api.getDigifabFleet(slug), enabled: !!slug, refetchInterval: 12_000 });
  const printingPool = fleet.data?.connections.some(c => c.devices.some(d => d.pool_id && !d.lightburn_readiness && d.id !== "lightburn"));
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [poolId, setPoolId] = useState("");
  const [fileId, setFileId] = useState("");
  const [target, setTarget] = useState(10);
  const [ppp, setPpp] = useState(1);

  const runs = useQuery({
    queryKey: ["digifab-runs", slug],
    queryFn: () => api.listDigifabRuns(slug),
    enabled: !!slug,
    refetchInterval: 10_000,
  });
  const pools = useQuery({
    queryKey: ["digifab-pools", slug],
    queryFn: () => api.listDigifabPools(slug),
    enabled: !!slug && open,
  });
  const library = useQuery({
    queryKey: ["digifab-library", slug],
    queryFn: () => api.listDigifabLibrary(slug),
    enabled: !!slug && open,
  });

  const refresh = () => void qc.invalidateQueries({ queryKey: ["digifab-runs", slug] });
  const create = useMutation({
    mutationFn: () =>
      api.createDigifabRun(slug, {
        name: name.trim(),
        pool_id: poolId,
        file_id: fileId,
        parts_per_plate: ppp,
        target_qty: target,
      }),
    onSuccess: () => {
      toast.success("Run started - plates are queueing onto the pool.");
      setOpen(false);
      setName("");
      refresh();
    },
    onError: (e) => toast.error(errorSentence(e, "Couldn't create the run")),
  });
  const patch = useMutation({
    mutationFn: (v: { id: string; body: { status?: "active" | "paused" | "cancelled" } }) => api.patchDigifabRun(slug, v.id, v.body),
    onSuccess: refresh,
    onError: (e) => toast.error(errorSentence(e, "Couldn't update the run")),
  });

  const items = runs.data?.items ?? [];
  // Starting a run is the admin tier's; holding or cancelling one is its own action.
  const mayStart = useRoleAtLeast(ADMIN_TIER);
  const mayHold = !!useCan("digifab:hold-run");
  const active = items.filter((r) => r.status === "active" || r.status === "paused");
  const done = items.filter((r) => r.status === "completed" || r.status === "cancelled").slice(0, 5);
  if (!items.length && !open) {
    return (
      <div className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-[16px] flex flex-wrap items-center gap-[12px]">
        <Layers size={16} className="text-accent shrink-0" />
        <div className="flex-1 min-w-[min(100%,240px)] text-sm text-muted dark:text-slate-400">
          <span className="font-medium text-content dark:text-mortar-100">Production runs</span>  - "make 250 of these,
          stop when done." {printingPool ? "Pick a pool, a plate file, and a target; the farm does the rest." : "Track good parts as jobs finish. Prepare a laser batch from the Library."}
        </div>
        {mayStart && <button onClick={() => setOpen(true)} className="shrink-0 rounded bg-cobble-600 hover:bg-cobble-700 text-white px-3 py-1.5 text-sm transition">
          New run
        </button>}
      </div>
    );
  }

  return (
    <section className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Layers size={16} className="text-accent shrink-0" />
        <h2 className="text-sm font-semibold text-content dark:text-mortar-100 flex-1">Production runs</h2>
        {mayStart && <button onClick={() => setOpen(true)} className="rounded bg-cobble-600 hover:bg-cobble-700 text-white px-3 py-1.5 text-xs transition">
          New run
        </button>}
      </div>

      {active.length === 0 && <p className="text-sm text-faint dark:text-slate-400">No active runs.</p>}
      <ul className="space-y-2">
        {active.map((r) => (
          <RunRow key={r.id} run={r} mayHold={mayHold} onPatch={(body) => patch.mutate({ id: r.id, body })} confirm={confirm} />
        ))}
      </ul>
      {done.length > 0 && (
        <details className="text-xs text-muted dark:text-slate-400">
          <summary className="cursor-pointer">Recently finished ({done.length})</summary>
          <ul className="mt-2 space-y-1">
            {done.map((r) => (
              <li key={r.id} className="flex items-center gap-2">
                <span className="font-medium text-content dark:text-mortar-200">{r.name}</span>
                <span>{r.completed_qty}/{r.target_qty}</span>
                <span className="uppercase text-[10px]">{r.status}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <RecordFormModal open={open} onClose={() => setOpen(false)} title="New production run">
        <div className="space-y-3 text-sm">
          <FieldPack items={[
            {
              need: fieldNeed("name", { control: "text", label: "Name" }),
              node: (
                <label className="block">
                  <span className="text-xs text-muted dark:text-slate-400">Name</span>
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Bracket run - July"
                    className="mt-1 w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1.5" />
                </label>
              ),
            },
            {
              need: fieldNeed("poolId", { control: "choice", label: "Pool" }),
              node: (
                <label className="block">
                  <span className="text-xs text-muted dark:text-slate-400">Pool</span>
                  <select value={poolId} onChange={(e) => setPoolId(e.target.value)}
                    className="mt-1 w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1.5">
                    <option value="">Pick a pool…</option>
                    {(pools.data?.items ?? []).map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </label>
              ),
            },
            {
              need: fieldNeed("fileId", { control: "choice", label: "Plate file (library)" }),
              node: (
                <label className="block">
                  <span className="text-xs text-muted dark:text-slate-400">Plate file (library)</span>
                  <select
                    value={fileId}
                    onChange={(e) => {
                      setFileId(e.target.value);
                      // Prefill parts-per-plate from the file's slicer metadata (the
                      // `Nx …` filename convention) — editable, just a head start.
                      const item = (library.data?.items ?? []).find((f) => f.file_id === e.target.value);
                      if (item?.metadata?.parts_per_plate) setPpp(item.metadata.parts_per_plate);
                    }}
                    className="mt-1 w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1.5">
                    <option value="">Pick a file…</option>
                    {(library.data?.items ?? []).filter((f) => !(f.metadata?.laser_layout || f.metadata?.cutter_plan)).map((f) => (
                      <option key={f.id} value={f.file_id}>{f.name}</option>
                    ))}
                  </select>
                  {(() => {
                    const item = (library.data?.items ?? []).find((f) => f.file_id === fileId);
                    const md = item?.metadata;
                    if (!md || (!md.material && !md.estimated_sec)) return null;
                    const t = md.estimated_sec ? `${Math.floor(md.estimated_sec / 3600)}h ${Math.round((md.estimated_sec % 3600) / 60)}m` : null;
                    return (
                      <span className="mt-1 block text-[11px] text-faint dark:text-slate-500">
                        {[md.material, t ? `~${t}/plate` : null, md.parts_per_plate ? `${md.parts_per_plate} parts/plate` : null].filter(Boolean).join(" · ")}
                      </span>
                    );
                  })()}
                </label>
              ),
            },
          ]} />
          <div className="flex gap-3">
            <FieldPack items={[
              {
                need: fieldNeed("target", { control: "number", label: "Target quantity" }),
                node: (
                  <label className="block flex-1">
                    <span className="text-xs text-muted dark:text-slate-400">Target quantity</span>
                    <NumberField min={1} value={target} onChange={(n) => setTarget(Math.max(1, n))}
                      className="mt-1 w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1.5" />
                  </label>
                ),
              },
              {
                need: fieldNeed("ppp", { control: "number", label: "Parts per plate" }),
                node: (
                  <label className="block flex-1">
                    <span className="text-xs text-muted dark:text-slate-400">Parts per plate</span>
                    <NumberField min={1} value={ppp} onChange={(n) => setPpp(Math.max(1, n))}
                      className="mt-1 w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1.5" />
                  </label>
                ),
              },
            ]} />
          </div>
          <p className="text-xs text-faint dark:text-slate-500">
            {Math.ceil(target / Math.max(1, ppp))} plate{Math.ceil(target / Math.max(1, ppp)) === 1 ? "" : "s"} will be
            printed. A plate only counts when you clear the bed with a <em>good</em> verdict - scrapped plates are
            reprinted automatically.
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setOpen(false)} className="rounded border border-line dark:border-slate-600 px-3 py-1.5 text-sm">Cancel</button>
            <button
              disabled={!name.trim() || !poolId || !fileId || create.isPending}
              onClick={() => create.mutate()}
              className="rounded bg-cobble-600 hover:bg-cobble-700 disabled:opacity-50 text-white px-3 py-1.5 text-sm transition"
            >
              {create.isPending ? "Starting…" : "Start run"}
            </button>
          </div>
        </div>
      </RecordFormModal>
    </section>
  );
}

function RunRow({
  run,
  mayHold,
  onPatch,
  confirm,
}: {
  run: DigifabRun;
  mayHold: boolean;
  onPatch: (body: { status?: "active" | "paused" | "cancelled" }) => void;
  confirm: ReturnType<typeof useConfirm>;
}) {
  const pct = Math.min(100, Math.round((run.completed_qty / Math.max(1, run.target_qty)) * 100));
  return (
    <li className="rounded-lg border border-line dark:border-slate-800 px-3 py-2">
      <div className="flex items-center gap-2 text-sm">
        <span className="font-medium text-content dark:text-mortar-100">{run.name}</span>
        {run.status === "paused" && (
          <span className="text-[10px] uppercase rounded-full px-1.5 py-0.5 bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">paused</span>
        )}
        <span className="text-xs text-muted dark:text-slate-400 flex-1 truncate">{jobDisplayName(run)}</span>
        <span className="text-xs font-mono text-content dark:text-mortar-200">{run.completed_qty}/{run.target_qty}</span>
      </div>
      <div className="mt-1.5 h-1.5 rounded bg-subtle dark:bg-slate-800 overflow-hidden">
        <div className="h-full bg-cobble-600 transition-all" style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint dark:text-slate-500">
        <span>{run.jobs_printing} {run.laser_plan_id ? "running" : "printing"}</span>
        <span>{run.jobs_queued} queued</span>
        {run.jobs_awaiting_verdict > 0 && <span className="text-amber-600 dark:text-amber-400">{run.jobs_awaiting_verdict} awaiting verdict</span>}
        {run.jobs_scrapped > 0 && <span>{run.jobs_scrapped} scrapped</span>}
        <span className="flex-1" />
        {mayHold && (run.status === "active" ? (
          <button onClick={() => onPatch({ status: "paused" })} className="text-muted hover:text-accent">Pause</button>
        ) : (
          <button onClick={() => onPatch({ status: "active" })} className="text-muted hover:text-accent">Resume</button>
        ))}
        {mayHold && <button
          onClick={() => {
            void confirm({
              title: "Cancel this run?",
              message: run.laser_plan_id ? `"${run.name}" is at ${run.completed_qty}/${run.target_qty}. Queued sheets are cancelled; anything running finishes normally.` : `"${run.name}" is at ${run.completed_qty}/${run.target_qty}. Queued plates are cancelled; anything printing finishes normally.`,
              confirmLabel: "Cancel run",
              destructive: true,
            }).then((ok) => ok && onPatch({ status: "cancelled" }));
          }}
          className="text-muted hover:text-red-500"
        >
          Cancel
        </button>}
      </div>
    </li>
  );
}
