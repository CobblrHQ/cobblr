// "Migrate in from another app" — a section on the Integrations page for
// imports FROM other inventory systems (as opposed to the ongoing live-sync
// connectors above). This is APP-FIRST: you pick the app you're coming from
// (Homebox, Part-DB and Snipe-IT today; others slot in as more entries), and only THEN
// choose how (live connect vs CSV) in a second step. That keeps any one app
// from dominating the section and scales as more sources arrive.

import { productName } from "@cobblr/platform-web";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Download, ArrowRight, Zap, FileUp, Truck, type LucideIcon } from "lucide-react";
import { Modal } from "@cobblr/platform-web";
import { HomeboxImportModal } from "./HomeboxImportModal";
import { HomeboxLiveImportModal } from "./HomeboxLiveImportModal";
import { PartdbLiveImportModal } from "./PartdbLiveImportModal";
import { SnipeitLiveImportModal } from "./SnipeitLiveImportModal";
import { openSheetImport } from "../lib/sheet-import-door";
import { SettingsSection } from "./SettingsSection";

type Method = { id: string; label: string; desc: string; icon: LucideIcon };
export type Source = { id: string; name: string; blurb: string; methods: Method[] };

// One entry per app you can migrate FROM. A source declares its own methods;
// a single-method source skips the chooser and opens straight through.
export const SOURCES: Source[] = [
  {
    id: "business",
    name: "A whole business",
    blurb: "Customers, vendors, parts, stock and open orders from the system you run on now. Practise on a copy first.",
    methods: [{ id: "cutover", label: "Move a business here", desc: "", icon: Truck }],
  },
  {
    id: "spreadsheet",
    name: "A spreadsheet",
    blurb: "Excel, LibreOffice, CSV or a Google Sheets link. See where everything goes first; undo it whole.",
    methods: [{ id: "file", label: "Bring your spreadsheet", desc: "", icon: FileUp }],
  },
  {
    id: "homebox",
    name: "Homebox",
    blurb: `Bring your Homebox inventory into ${productName()}.`,
    methods: [
      {
        id: "live",
        label: "Live connect",
        desc: "Connect with your Homebox URL + API token. Items, locations, custom fields, and photos come across. Import once, or keep it synced.",
        icon: Zap,
      },
      {
        id: "csv",
        label: "CSV upload",
        desc: "No API access? Upload a Homebox CSV export instead: items, the location hierarchy, and labels come across (photos aren't in the CSV).",
        icon: FileUp,
      },
    ],
  },
  {
    id: "partdb",
    name: "Part-DB",
    blurb: `Bring your Part-DB components into ${productName()}.`,
    methods: [
      {
        id: "live",
        label: "Live connect",
        desc: "Connect with your Part-DB URL + API token. Parts, categories, and the storage-location tree come across. Import once, or keep it synced.",
        icon: Zap,
      },
    ],
  },
  {
    id: "snipeit",
    name: "Snipe-IT",
    blurb: `Bring your Snipe-IT assets into ${productName()}.`,
    methods: [
      {
        id: "live",
        label: "Live connect",
        desc: "Connect with your Snipe-IT URL + API token. Assets (serial, asset tag, model, price, picture) and the location tree come across. Import once, or keep it synced.",
        icon: Zap,
      },
    ],
  },
];

export function MigrateInSection() {
  // The app whose method chooser is open (null = none).
  const [picked, setPicked] = useState<Source | null>(null);
  const navigate = useNavigate();
  const [homeboxLive, setHomeboxLive] = useState(false);
  const [homeboxCsv, setHomeboxCsv] = useState(false);
  const [partdbLive, setPartdbLive] = useState(false);
  const [snipeitLive, setSnipeitLive] = useState(false);

  function runMethod(sourceId: string, methodId: string) {
    setPicked(null);
    if (sourceId === "homebox" && methodId === "live") setHomeboxLive(true);
    else if (sourceId === "homebox" && methodId === "csv") setHomeboxCsv(true);
    else if (sourceId === "partdb" && methodId === "live") setPartdbLive(true);
    else if (sourceId === "snipeit" && methodId === "live") setSnipeitLive(true);
    else if (sourceId === "spreadsheet") openSheetImport();
    else if (sourceId === "business") navigate("/configuration/cutover");
  }

  function openSource(s: Source) {
    // Single method → skip the chooser; multiple → open it.
    if (s.methods.length === 1) runMethod(s.id, s.methods[0]!.id);
    else setPicked(s);
  }

  return (
    <SettingsSection
      title="Migrate from another app"
      icon={Download}
      blurb="Bring an existing inventory across, once, from the app you use today."
    >
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {SOURCES.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => openSource(s)}
            className="text-left rounded-lg border border-line dark:border-slate-700 hover:border-cobble-400 bg-surface dark:bg-slate-900 p-3 transition group min-w-0"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-content dark:text-mortar-100 truncate">{s.name}</span>
              <ArrowRight className="h-4 w-4 shrink-0 text-faint group-hover:text-accent transition" />
            </div>
            <p className="text-xs text-muted dark:text-slate-400 mt-1">{s.blurb}</p>
          </button>
        ))}
      </div>

      {/* Second step: how to bring THIS app in. */}
      <Modal
        open={!!picked}
        onClose={() => setPicked(null)}
        title={picked ? `Bring ${picked.name} in` : ""}
        subtitle="Choose how you want to migrate"
        size="md"
      >
        {picked && (
          <div className="space-y-2">
            {picked.methods.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => runMethod(picked.id, m.id)}
                className="w-full text-left rounded-lg border border-line dark:border-slate-700 hover:border-cobble-400 bg-surface dark:bg-slate-900 p-3 transition group min-w-0"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-content dark:text-mortar-100 flex items-center gap-1.5 min-w-0">
                    <m.icon className="h-3.5 w-3.5 shrink-0 text-accent" /> <span className="truncate">{m.label}</span>
                  </span>
                  <ArrowRight className="h-4 w-4 shrink-0 text-faint group-hover:text-accent transition" />
                </div>
                <p className="text-xs text-muted dark:text-slate-400 mt-1">{m.desc}</p>
              </button>
            ))}
          </div>
        )}
      </Modal>

      <HomeboxLiveImportModal open={homeboxLive} onClose={() => setHomeboxLive(false)} />
      <HomeboxImportModal open={homeboxCsv} onClose={() => setHomeboxCsv(false)} />
      <PartdbLiveImportModal open={partdbLive} onClose={() => setPartdbLive(false)} />
      <SnipeitLiveImportModal open={snipeitLive} onClose={() => setSnipeitLive(false)} />
    </SettingsSection>
  );
}
