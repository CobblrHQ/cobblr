// Featured bundle catalog — manifests embedded in the web app so
// users can one-click install without copy-pasting JSON. Until we
// have a hosted registry, this is the curated list.
//
// ⚠️ THIS FILE IS THE SINGLE SOURCE OF TRUTH for bundle manifests.
// `bundles/*.json` at the repo root are GENERATED from here by
// `scripts/sync-bundles.ts` (the server's capture-first menu + quickstart
// install read those). Do NOT hand-edit `bundles/*.json` — edit the entry
// here, then run `npx tsx scripts/sync-bundles.ts` and commit both. CI's
// `lint:bundles-synced` fails the build if they drift.
//
// VOCAB-ENUMERATION OK: these are bundle MANIFESTS, so naming a field_role is
// declaring what one particular field means, not branching on the vocabulary.
// A bundle that ships an expiry date has to say `expiry`; that is the point.
// Each entry is the raw manifest we'd send to /bundles/install.
// Adding a bundle: add a FeaturedBundle entry here, then run the sync.

import { NOTION_NAMES } from "@cobblr/platform-contract";
import type { PlatformBundleManifest, PlatformBundleFeature } from "./api";
import { OUTFIT_PLANNER_HTML } from "./outfit-planner-app";
import { CATALOGING_BENCH_HTML } from "./bench-app";
import { pluralise } from "@cobblr/platform-contract/plural";
import { withArticle } from "@cobblr/platform-contract/plural";

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
import { machineWordsFor } from "./machine-words";
import { DISCORD_REMINDER_STEP } from "./discord-connect";

/** A post-install guided step — the "you can now add some yarn" prompt
 *  that shows after a bundle installs, so the user isn't left staring at
 *  a closed modal wondering what changed. */
export interface BundleNextStep {
  /** Button label, e.g. "Add your first yarn". */
  label: string;
  /** Module to navigate to (route segment under /w/<handle>), e.g. "inventory". */
  module: string;
  /** Explicit destination route (wins over `module`) — for landing in a module
   *  INSTANCE rather than the bare module, e.g. "/instances/yarn/items". */
  path?: string;
  /** One-line hint under the label. */
  hint?: string;
}

/** An opt-in capability of a bundle, toggled by a checkbox in the install
 *  modal. Phase 2: features live IN the manifest (manifest.features) so the
 *  backend stores them and they can be toggled later. The manifest's own
 *  arrays are the always-on BASE (the "thing"); features add the "what can
 *  I do with it". Naming rule: the bundle title is the noun; capabilities
 *  live here. */
export type BundleFeature = PlatformBundleFeature;

export interface FeaturedBundle {
  /** Includes the optional `features` array (opt-in capabilities). */
  manifest: PlatformBundleManifest;
  /** Short blurb shown on the catalog card. */
  blurb: string;
  /** Emoji or single-char glyph for the card. */
  glyph: string;
  /** Post-install guided next steps. When omitted, a generic "go to the
   *  modules this set up" list is derived from the manifest's requires. */
  next_steps?: BundleNextStep[];
  /** Onboarding example for the "add your first item" prompt when this recipe is
   *  picked on the homepage funnel — e.g. "a spool of PLA". When omitted it's
   *  derived as "your first <item_noun>" from the bundle's first provided
   *  instance. Set this when the noun alone is weak (a multi-instance bundle
   *  whose first noun is a sub-type). See docs/design-decisions/what-to-do-funnel.md. */
  item_example?: string;
}

/** Merge a manifest's BASE arrays with its selected features into one
 *  resolved manifest — used by the modal's live preview. The install sends
 *  the FULL manifest + the enabled feature keys and the backend resolves;
 *  this is display-only. requires are dedup-unioned by module. */
export function resolveBundleManifest(
  manifest: PlatformBundleManifest,
  selected: ReadonlySet<string>,
): PlatformBundleManifest {
  const on = (manifest.features ?? []).filter((f) => selected.has(f.key));
  if (on.length === 0) return manifest;
  const seen = new Set<string>();
  const requires = [...(manifest.requires ?? []), ...on.flatMap((f) => f.requires ?? [])].filter((r) =>
    seen.has(r.module) ? false : (seen.add(r.module), true),
  );
  return {
    ...manifest,
    requires,
    field_defs: [...(manifest.field_defs ?? []), ...on.flatMap((f) => f.field_defs ?? [])],
    wires: [...(manifest.wires ?? []), ...on.flatMap((f) => f.wires ?? [])],
    field_overrides: [...(manifest.field_overrides ?? []), ...on.flatMap((f) => f.field_overrides ?? [])],
    saved_views: [...(manifest.saved_views ?? []), ...on.flatMap((f) => f.saved_views ?? [])],
    provides_instances: [...(manifest.provides_instances ?? []), ...on.flatMap((f) => f.provides_instances ?? [])],
    catalogs: [...(manifest.catalogs ?? []), ...on.flatMap((f) => f.catalogs ?? [])],
  };
}

/** Base next-steps plus the next-steps of any selected features. */
export function resolveNextSteps(
  base: BundleNextStep[] | undefined,
  features: BundleFeature[] | undefined,
  selected: ReadonlySet<string>,
): BundleNextStep[] {
  const on = (features ?? []).filter((f) => selected.has(f.key));
  return [...(base ?? []), ...on.flatMap((f) => f.next_steps ?? [])];
}

/** The post-install "where to start" steps for a bundle: the bundle's declared
 *  next_steps (base + selected features), else a fallback of one "go to" link
 *  per required DOMAIN module (`core-*` plumbing is filtered out — never a
 *  place a user "goes"). Shared by the install modal's landing panel and the
 *  persisted dashboard setup card so they always agree. */
export function deriveNextSteps(
  manifest: PlatformBundleManifest,
  baseNextSteps: BundleNextStep[] | undefined,
  selected: ReadonlySet<string>,
): BundleNextStep[] {
  const steps = stepsToStart(manifest, baseNextSteps, selected);
  // A collection whose things go off or come due is what a reminder is for,
  // so getting started says where reminders come from. Read off the
  // collection's faces, never its name.
  const dated = (resolveBundleManifest(manifest, selected).provides_instances ?? []).some((i) => i.faces?.perishable || i.faces?.maintained);
  return dated && !steps.some((s) => s.path === DISCORD_REMINDER_STEP.path) ? [...steps, { ...DISCORD_REMINDER_STEP }] : steps;
}

function stepsToStart(
  manifest: PlatformBundleManifest,
  baseNextSteps: BundleNextStep[] | undefined,
  selected: ReadonlySet<string>,
): BundleNextStep[] {
  const declared = resolveNextSteps(baseNextSteps, manifest.features, selected);
  if (declared.length) return declared;
  const resolved = resolveBundleManifest(manifest, selected);
  // A bundle that PROVISIONS instances (e.g. "3D Printers" of machines) lands the
  // user in the INSTANCE it just created — the thing they made — not the bare
  // host module. ("Go to 3D Printers" → /3d-printers, never "Go to Machines".)
  const instances = resolved.provides_instances ?? [];
  if (instances.length) {
    return instances.map((i) => ({
      label: `Go to ${i.display_name}`,
      module: i.module,
      path: `/${i.instance_name}`,
      ...(i.item_noun ? { hint: `Add your first ${i.item_noun}` } : {}),
    }));
  }
  return [...new Set((resolved.requires ?? []).map((r) => r.module))]
    .filter((m) => !m.startsWith("core-"))
    .map((m) => ({ label: `Go to ${m.charAt(0).toUpperCase() + m.slice(1)}`, module: m }));
}

/** The "send files to your machines" capability, shared by every machine-type
 *  bundle (3D Printers / Laser Cutters / CNC Machines) so it's DRY + identical.
 *  Checked by DEFAULT — most people setting up a printer want to send jobs to
 *  it — but a plain checkbox the user can uncheck if they only want to catalog
 *  the machine. Enabling it brings the digifab module under the bundle's roof;
 *  the machine's detail page then links straight to its manager. The words
 *  come from the machine's kind (machine-words.ts), so a laser bundle offers
 *  jobs and a job manager, never prints. */
function connectMachinesFeature(instance: string): BundleFeature {
  const w = machineWordsFor(instance);
  return {
    key: "digifab",
    name: `Connect to your ${pluralise(w.device)}`,
    question: `Want to send files to your ${pluralise(w.device)} and track the job?`,
    description: `Adds the ${w.Manager}: map each machine to the software that runs it (${w.managerExamples}), send a file to be made, and track the job to completion. Talks to the manager's API; it never drives the hardware. You can link a machine to its manager right from the machine's page.`,
    default: true,
    requires: [{ module: "digifab" }],
  };
}

/** The "what's new" line shown in the bundle modal after an update, so a
 *  one-click inline update still lets you review what changed. DRY across the
 *  three machine bundles; varies by kind, tab name, and field examples. */
function machineBundleChangelog(instance: string, tab: string, fields: string): string {
  const w = machineWordsFor(instance);
  return `Your ${pluralise(w.device)} open the full machine page: set every field (${fields}), edit in place, attach files, and link the machine straight to its ${w.manager} right from its own page. Installing offers a checked-by-default “Connect to your ${pluralise(w.device)}” option that brings the ${w.Manager} along (send a file to be made and track the job), which you can uncheck for catalog-only use. Existing installs auto-upgrade: your ${pluralise(w.device)} move into the ${tab} tab automatically, no reinstall.`;
}

/** Release metadata for the three machine bundles: every version's notes,
 *  newest first, so an update lists all of them. 0.3.2 is where each kind got
 *  its own words; 0.3.1 is where the full machine page arrived. */
/** A newer release on top of a bundle's release notes. */
function withRelease(
  base: Pick<PlatformBundleManifest, "released_at" | "changelog" | "releases">,
  next: { version: string; released_at: string; notes: string },
): Pick<PlatformBundleManifest, "released_at" | "changelog" | "releases"> {
  return { released_at: next.released_at, changelog: next.notes, releases: [next, ...(base.releases ?? [])] };
}

function machineBundleRelease(
  version: string,
  instance: string,
  tab: string,
  fields: string,
): Pick<PlatformBundleManifest, "released_at" | "changelog" | "releases"> {
  const w = machineWordsFor(instance);
  const latest =
    w.kind === "3d-printer"
      ? `Connecting your 3D printers now names every ${w.manager} it can send to: ${w.managerExamples}.`
      : `${capitalise(withArticle(w.device))}'s page now uses its own words: it sends ${w.jobs} to ${withArticle(w.manager)} (${w.managerExamples}), and asks only what fits ${withArticle(w.device)}.`;
  const service = w.kind === "3d-printer" ? " Setting a service schedule offers the usual jobs (nozzle swap, bed level, belt tension and more) beside the ones you have logged." : "";
  const releases = [
    { version, released_at: "2026-10-02", notes: `A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a board, a firmware, a controller) offer what you typed before.${service}` },
    { version: "0.3.2", released_at: "2026-09-28", notes: latest },
    { version: "0.3.1", released_at: "2026-06-19", notes: machineBundleChangelog(instance, tab, fields) },
  ];
  return { released_at: releases[0]!.released_at, changelog: releases[0]!.notes, releases };
}

/** The dated list of what changed on each printer (#10141): records about a
 *  printer, shown by date on its page (link-entries.ts). A printer reporting a
 *  new version writes its own. */
const PRINTER_CHANGES: BundleFeature = {
  key: "changes",
  name: "Changes",
  question: "Want a dated list of what changed on each printer?",
  description: "Adds Printer changes: firmware, configuration and parts, each with its date, what it was, what it is now and why. Every printer's page shows its own, newest first. A new version a printer reports is written there by itself.",
  default: true,
  requires: [{ module: "records" }],
  provides_instances: [
    {
      module: "records",
      instance_name: "printer-changes",
      display_name: "Printer changes",
      item_noun: "change",
      glyph: "📋",
      hint: "firmware, configuration and parts changed on your printers, by date",
      links: [
        { kind: "changed-on", label: "changed", inverse: "changes", to: ["3d-printers"], entries: { title: "Changes", add: "Record a change", date: "changed_on", type: "change_type", show: ["was", "now", "why", "tested", "source_link"] } },
      ],
      field_defs: [
        { entity_kind: "records:record", name: "changed_on", display_label: "Date", type: "date", position: 1 },
        { entity_kind: "records:record", name: "change_type", display_label: "Type", type: "text", position: 2, learns: false, choices: ["Firmware", "Configuration", "Part fitted", "Part removed", "Other"] },
        { entity_kind: "records:record", name: "was", display_label: "Was", type: "text", position: 3 },
        { entity_kind: "records:record", name: "now", display_label: "Now", type: "text", position: 4 },
        { entity_kind: "records:record", name: "why", display_label: "Why", type: "text", position: 5 },
        { entity_kind: "records:record", name: "tested", display_label: "Tested", type: "boolean", position: 6 },
        { entity_kind: "records:record", name: "source_link", display_label: "File or commit", type: "url", position: 7 },
      ],
      saved_views: [],
    },
  ],
  wires: [
    {
      source_kind: "machines:machine",
      action_id: "records:add-entry",
      trigger_type: "event",
      trigger_event: "machines.machine.version_changed",
      args: { list: "printer-changes", name: "New {{event.field}} version", change_type: "Firmware", was: "{{event.from}}", now: "{{event.to}}" },
      says: "A new version a printer reports is written in its changes.",
    },
  ],
};

export const FEATURED_BUNDLES: FeaturedBundle[] = [
  {
    glyph:"🧵", blurb:"Sewing machines, their service history, thread spools, wearing needles and pattern PDFs.", item_example:"a sewing machine",
    next_steps:[{label:"Add your sewing machine",module:"assets",path:"/instances/sewing-machines",hint:"Attach its manual and set oiling and cleaning schedules in Maintenance."},{label:"Add thread spools",module:"inventory",path:"/instances/sewing-threads",hint:"Set stock shape to Spool, measured in metres, or grams with grams per metre."},{label:"Add your needle",module:"inventory",path:"/instances/sewing-needles",hint:"Set Wearing tool, count hours or uses for projects, and give its replacement limit. Record use after sewing."},{label:"Import pattern PDFs",module:"projects",path:"/instances/sewing-patterns",hint:"Read the pattern's supplies and sizes, then choose your size and check the fabric amount."}],
    manifest:{
      id:"cobblr.flagship.sewing",version:"0.1.2",name:"Sewing",author:"Cobblr",released_at:"2026-10-07",
      description:"Maintain sewing machines, keep manuals and linked accessories, track thread and needle wear, and read sewing pattern supplies and sizes from PDFs.",
      changelog:"Keep sewing machines, thread spools, wearing needles and pattern PDFs together, with optional USB embroidery run tracking.",
      releases:[{version:"0.1.2",released_at:"2026-10-07",notes:"A group of sewing machines totals its hours sewn and projects sewn."},{version:"0.1.1",released_at:"2026-10-07",notes:"Keep sewing machines, thread spools, wearing needles and pattern PDFs together, with optional USB embroidery run tracking."}],
      requires:[{module:"assets"},{module:"core-maintenance"},{module:"inventory"},{module:"projects"}],
      provides_instances:[
        {module:"assets",instance_name:"sewing-machines",display_name:"Sewing machines",item_noun:"sewing machine",glyph:"🧵",faces:{maintained:true},service_tasks:["Change needle","Oil machine","Clean lint","Check tension","Service"],
         links:[{kind:"uses-foot",label:"uses foot or accessory",inverse:"used on",to:["sewing-accessories:item"]},{kind:"uses-needle",label:"uses needle",inverse:"used on",to:["sewing-needles:item"]}],
         field_defs:[{entity_kind:"assets:asset",name:"sewing_type",display_label:"Machine type",type:"text",position:1,learns:false,choices:["Sewing","Overlocker","Coverstitch","Embroidery"]},{entity_kind:"assets:asset",name:"hours_run",display_label:"Hours sewn",type:"number",aggregate:"sum",field_role:"usage",position:2,help:"Keep the cumulative hours here. Maintenance can schedule service by this counter."},{entity_kind:"assets:asset",name:"projects_sewn",display_label:"Projects sewn",type:"number",aggregate:"sum",field_role:"usage",position:3,help:"Cumulative finished projects. Record needle use separately on its wearing tool stock record."}],
         saved_views:[{entity_kind:"assets:asset",name:"My sewing machines",view_type:"table",pinned:true,config:{visible_fields:["title","sewing_type","hours_run","projects_sewn"]}}]},
        {module:"inventory",instance_name:"sewing-threads",display_name:"Thread",item_noun:"thread spool",glyph:"🧵",faces:{stock:true},
         field_defs:[{entity_kind:"inventory:part",name:"thread_brand",display_label:"Brand chart",type:"text",position:1,learns:true,choices:["Brother","Madeira Polyneon","Madeira Rayon","Isacord Polyester","Robison-Anton Polyester"]},{entity_kind:"inventory:part",name:"thread_code",display_label:"Chart code",type:"text",position:2,field_role:"identifier",help:"Copy the thread's catalogue number. The embroidery screen can look up its approximate chart colour."},{entity_kind:"inventory:part",name:"thread_color",display_label:"Thread colour",type:"text",renderer:"color-hex",position:3,help:"Optional screen colour. Confirm the physical thread before sewing."}],
         saved_views:[{entity_kind:"inventory:part",name:"Thread by brand",view_type:"table",pinned:true,config:{group_by:"thread_brand",visible_fields:["title","thread_code","thread_color","qty","unit"]}}]},
        {module:"inventory",instance_name:"sewing-needles",display_name:"Needles",item_noun:"sewing needle",glyph:"🪡",faces:{stock:true},scan_keywords:["sewing needle","machine needle"],
         links:[{kind:"installed-on",label:"installed on",inverse:"has needle",to:["sewing-machines:item"]}],
         field_defs:[{entity_kind:"inventory:part",name:"needle_type",display_label:"Needle type",type:"text",position:1,learns:true,choices:["Universal","Ballpoint","Stretch","Jeans","Embroidery","Leather"]},{entity_kind:"inventory:part",name:"needle_size",display_label:"Size",type:"text",position:2,help:"For example 80/12. Set Wearing tool stock in hours or uses for projects and a replacement limit. Each replacement gets a new stock record."}],saved_views:[]},
        {module:"inventory",instance_name:"sewing-accessories",display_name:"Feet and accessories",item_noun:"sewing accessory",glyph:"🧰",faces:{stock:true},
         links:[{kind:"fits-machine",label:"fits machine",inverse:"has accessory",to:["sewing-machines:item"]}],
         field_defs:[{entity_kind:"inventory:part",name:"accessory_type",display_label:"Accessory type",type:"text",position:1,learns:true,choices:["Presser foot","Bobbin","Plate","Hoop","Guide","Other"]},{entity_kind:"inventory:part",name:"compatibility",display_label:"Compatibility",type:"text",position:2}],saved_views:[]},
        {module:"projects",instance_name:"sewing-patterns",display_name:"Sewing patterns",item_noun:"sewing pattern",glyph:"📐",scan_keywords:["sewing pattern","dress pattern","bag pattern"],
         file_intake:{accept:["application/pdf"],role:"pattern",folder:"Sewing patterns",folder_field:"pattern_category",ask:["pattern_source"],label:"Import sewing patterns"},
         field_defs:[{entity_kind:"projects:project",name:"pattern_category",display_label:"Category",type:"text",position:1,learns:true,choices:["Clothing","Bags","Home","Quilting"]},{entity_kind:"projects:project",name:"pattern_source",display_label:"Source",type:"text",position:2,learns:true,choices:["Designer","Book","Magazine","My own"]},{entity_kind:"projects:project",name:"chosen_size",display_label:"Chosen size",type:"text",position:3},{entity_kind:"projects:project",name:"supply_notes",display_label:"Supply notes",type:"text",position:4,help:"Keep corrections and the fabric amount for your chosen size here. Check the PDF before cutting."}],saved_views:[]}
      ],
      features:[{key:"embroidery",name:"Embroidery",question:"Track USB embroidery runs too?",description:"Preview PES, DST, EXP, JEF and VP3 designs, check hoops and owned threads, and record measured thread use at an authorized screen.",default:false,requires:[{module:"digifab"}],next_steps:[{label:"Set up embroidery",module:"digifab",path:"/digifab/embroidery",hint:"Save the machine's hoops and formats, then authorize its station screen."}]}]
    }
  },

  {
    glyph: "🔌",
    blurb: "Receive components by distributor label, keep their moisture clocks and counts, and import board revisions to check parts and track fabrication orders.",
    item_example: "a reel of components",
    next_steps: [{ label: "Receive components", module: "inventory", path: "/instances/component-parts", hint: "Scan a distributor's package label, review its count and queue its reel QR label." }, { label: "Add a board project", module: "projects", path: "/instances/board-projects", hint: "Import a revision’s BOM and centroid, check components and track blank board orders." }],
    manifest: {
      id: "cobblr.flagship.electronics-assembly", version: "0.1.11", name: "Electronics assembly", author: "Cobblr",
      description: "Component packages and board revisions, with stock checks, fabrication purchases, assembly kits, solder paste handling, placement stations and reflow logs.",
      released_at: "2026-10-08", changelog: "Inspect each board, preserve its evidence and trace tested batches back to their reel lots.",
      releases: [{ version: "0.1.11", released_at: "2026-10-08", notes: "Inspect each board, preserve its evidence and trace tested batches back to their reel lots." }, { version: "0.1.10", released_at: "2026-10-08", notes: "Save paste profiles and record reflow at authorized ovens with temperature limit checks." }, { version: "0.1.9", released_at: "2026-10-08", notes: "Export calibrated placement files, verify feeder reels and record runs at an authorized station." }, { version: "0.1.6", released_at: "2026-10-08", notes: "Reserve assembly kits and track refrigerated paste handling against its label limits." }, { version: "0.1.5", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.1.4", released_at: "2026-10-06", notes: "Import board revisions to check component stock and track fabrication purchases and stencils." }, { version: "0.1.1", released_at: "2026-10-05", notes: "Receive component packages by their distributor labels and track moisture exposure and counts." }],
      requires: [{ module: "inventory" }, { module: "core-scan" }, { module: "labels" }, { module: "projects" }, { module: "builds" }, { module: "purchases" }, { module: "machines" }, { module: "digifab" }],
      wires: [], field_defs: [], saved_views: [],
      provides_instances: [
        { module: "inventory", instance_name: "tested-boards", scan_keywords: ["tested PCB", "assembled tested board"], display_name: "Tested Boards", glyph: "▱", item_noun: "tested board", qty_unit: "each", faces: { stock: true }, field_defs: [{ entity_kind: "inventory:part", name: "board_revision_id", display_label: "Board revision", type: "text", position: 1 }], saved_views: [] },
        { module: "inventory", instance_name: "placed-boards", scan_keywords: ["placed PCB", "placed circuit board"], display_name: "Placed Boards", glyph: "▱", item_noun: "placed board", qty_unit: "each", faces: { stock: true }, field_defs: [{ entity_kind: "inventory:part", name: "board_revision_id", display_label: "Board revision", type: "text", position: 1 }], saved_views: [] },
        { module: "machines", instance_name: "assembly-machines", scan_keywords: ["pick and place", "SMT machine", "reflow oven", "inspection bench"], display_name: "Assembly Machines", glyph: "⚙", item_noun: "assembly machine", field_defs: [{ entity_kind: "machines:machine", name: "calibration_notes", display_label: "Calibration notes", type: "text", position: 1 }], saved_views: [] },
        {
          module: "inventory", instance_name: "solder-paste", display_name: "Solder Paste", glyph: "🫙", item_noun: "paste jar", qty_unit: "ml",
          faces: { stock: true }, paste_tracking: true,
          field_defs: [{ entity_kind: "inventory:part", name: "lot_code", display_label: "Paste lot", type: "text", position: 1 }, { entity_kind: "inventory:part", name: "alloy", display_label: "Alloy", type: "text", position: 2, learns: true, choices: ["SAC305", "Sn63/Pb37", "Sn42/Bi58"] }], saved_views: [],
        },
        {
          module: "projects", instance_name: "board-projects", display_name: "Board Projects", glyph: "🔌", item_noun: "board project",
          board_revisions: { package_kind: "component-packages:item", blank_kind: "blank-boards:item", stencil_kind: "board-stencils:item", placed_kind: "placed-boards:item", tested_kind: "tested-boards:item" },
          scan_keywords: ["PCB project", "board project", "electronics project"],
          field_defs: [{ entity_kind: "projects:project", name: "board_notes", display_label: "Board notes", type: "text", position: 1 }], saved_views: [],
        },
        {
          module: "inventory", instance_name: "blank-boards", display_name: "Blank Boards", glyph: "▱", item_noun: "blank board", qty_unit: "each",
          faces: { stock: true }, scan_keywords: ["blank PCB", "bare circuit board", "fabricated PCB"], field_defs: [
            { entity_kind: "inventory:part", name: "board_revision_id", display_label: "Board revision", type: "text", position: 1 },
          ], saved_views: [],
        },
        {
          module: "inventory", instance_name: "board-stencils", display_name: "Board Stencils", glyph: "▱", item_noun: "stencil", qty_unit: "each",
          faces: { stock: true }, field_defs: [
            { entity_kind: "inventory:part", name: "board_revision_id", display_label: "Board revision", type: "text", position: 1 },
            { entity_kind: "inventory:part", name: "stencil_style", display_label: "Style", type: "text", position: 2, learns: false, choices: ["framed", "frameless"] },
          ], saved_views: [],
        },
        {
          module: "inventory", instance_name: "component-parts", display_name: "Component Parts", glyph: "🔌", item_noun: "part", qty_unit: "each",
          faces: { stock: false }, nav_group: { key: "electronics-assembly", label: "Components" },
          field_defs: [
            { entity_kind: "inventory:part", name: "mpn", display_label: "Manufacturer part number", type: "text", field_role: "identifier", position: 1 },
            { entity_kind: "inventory:part", name: "package", display_label: "Package", type: "text", position: 2, learns: true },
            { entity_kind: "inventory:part", name: "value", display_label: "Value", type: "text", position: 3 },
            { entity_kind: "inventory:part", name: "msl", display_label: "Moisture sensitivity level", type: "text", position: 4, learns: false, choices: ["1", "2", "2a", "3", "4", "5", "5a", "6"], help: "Use the manufacturer's level. An unknown level blocks tracked packages from use." },
          ],
          field_overrides: [{ entity_kind: "inventory:part", name: "qty", hidden: true }], saved_views: [],
        },
        {
          module: "inventory", instance_name: "component-packages", display_name: "Component Packages", glyph: "📦", item_noun: "package", qty_unit: "each",
          faces: { stock: true }, nav_group: { key: "electronics-assembly", label: "Components" },
          parent: { instance: "component-parts", label: "Part", key_fields: ["manufacturer", "mpn"], copy_fields: ["package", "value", "msl"] },
          package_receiving: { identity_field: "mpn", storage_tracking: true },
          field_defs: [
            { entity_kind: "inventory:part", name: "mpn", display_label: "Manufacturer part number", type: "text", field_role: "identifier", position: 1 },
            { entity_kind: "inventory:part", name: "packaging", display_label: "Packaging", type: "text", position: 2, learns: false, choices: ["reel", "cut tape", "tray", "tube"] },
            { entity_kind: "inventory:part", name: "lot_code", display_label: "Lot code", type: "text", position: 3 },
            { entity_kind: "inventory:part", name: "date_code", display_label: "Date code", type: "text", position: 4 },
            { entity_kind: "inventory:part", name: "attrition_pct", display_label: "Attrition (%)", type: "number", aggregate: "none", position: 5, help: "Extra components consumed for setup and placement loss, rounded up to whole components." },
            { entity_kind: "inventory:part", name: "msl_floor_hours", display_label: "MSL 6 label floor life (hours)", type: "number", aggregate: "none", position: 6, help: "For level 6, the label's deadline after a completed bake. Dry storage does not extend it." },
            { entity_kind: "inventory:part", name: "distributor", display_label: "Distributor", type: "text", position: 7 },
            { entity_kind: "inventory:part", name: "distributor_part_number", display_label: "Distributor stock code", type: "text", position: 8 },
            { entity_kind: "inventory:part", name: "purchase_order", display_label: "Customer purchase order", type: "text", position: 9 },
            { entity_kind: "inventory:part", name: "package_id", display_label: "Distributor package ID", type: "text", position: 10 },
          ],
          field_overrides: [{ entity_kind: "inventory:part", name: "qty", display_label: "Components left" }], saved_views: [],
        },
      ],
    },
  },

  {
    glyph: "▱",
    blurb: "Sheet stock with usable offcuts, cut outlines and QR labels.",
    next_steps: [{ label: "Add your first piece", module: "inventory", path: "/instances/sheets/items", hint: "Keep one record for each physical piece." }],
    manifest: {
      id: "cobblr.community.sheets", catalog: "extended", version: "0.1.3", name: "Sheets", author: "Cobblr", released_at: "2026-10-05",
      description: "Keep sheet material, its size, storage place and cost, and find room in the offcuts before opening new stock.",
      changelog: "Track each physical piece, record cuts without losing usable gaps, undo hand edits and find room in offcuts first.",
      releases: [{ version: "0.1.3", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.1.2", released_at: "2026-10-05", notes: "Track each physical piece, record cuts without losing usable gaps, undo hand edits and find room in offcuts first." }],
      requires: [{ module: "inventory" }, { module: "labels" }],
      provides_instances: [{
        module: "inventory", instance_name: "sheets", display_name: "Sheets", item_noun: "sheet", glyph: "▱", qty_unit: "each", faces: { stock: true },
        field_defs: [
          { entity_kind: "inventory:part", name: "material", display_label: "Material", type: "text", position: 1, required: true, learns: true, choices: ["Plywood", "MDF", "Acrylic", "Cardboard", "Aluminium"], help: "The material this piece is made from." },
          { entity_kind: "inventory:part", name: "thickness_mm", display_label: "Thickness", type: "number", aggregate: "none", unit: "mm", position: 2, required: true, help: "Measured thickness in millimetres." },
          { entity_kind: "inventory:part", name: "width_mm", display_label: "Width", type: "number", aggregate: "none", unit: "mm", position: 3, required: true, help: "Original width in the loaded orientation." },
          { entity_kind: "inventory:part", name: "height_mm", display_label: "Height", type: "number", aggregate: "none", unit: "mm", position: 4, required: true, help: "Original height in the loaded orientation." },
          { entity_kind: "inventory:part", name: "finish", display_label: "Colour or finish", type: "text", position: 5, learns: true, help: "Colour, coating or surface finish." },
          { entity_kind: "inventory:part", name: "minimum_usable_mm", display_label: "Smallest usable gap", type: "number", aggregate: "none", unit: "mm", position: 6, help: "Gaps narrower than this in either direction are left out. Defaults to 20 mm." },
          { entity_kind: "inventory:part", name: "offcut_percent", display_label: "Offcut below (%)", type: "number", aggregate: "none", position: 7, help: "Flag a piece as an offcut below this usable percentage. Defaults to 25%." },
        ],
        field_overrides: [
          { entity_kind: "inventory:part", name: "cost", display_label: "Paid" },
          { entity_kind: "inventory:part", name: "location", display_label: "Stored at" },
          ...["warranty", "min_qty", "supplier_url", "serial_number", "model_number", "category"].map(name => ({ entity_kind: "inventory:part", name, hidden: true })),
        ],
        saved_views: [{ entity_kind: "inventory:part", name: "By material", view_type: "table", pinned: true, config: { group_by: "material", visible_fields: ["title", "material", "thickness_mm", "width_mm", "height_mm", "finish", "location_name"] } }],
        wires: [{ source_kind: "sheets:item", action_id: "labels:print", trigger_type: "user-invoked", template: "{{name}}\n{{material}} {{thickness_mm}} mm\n{{width_mm}} × {{height_mm}} mm" }],
      }],
    },
  },

  {
    glyph: "🧂",
    blurb:
      "Your spice cabinet as its own table. Which jar is open, which are still sealed, and how often you actually re-buy each one.",
    manifest: {
          "id": "cobblr.flagship.spice-rack",
          "version": "0.2.6",
          "releases": [{ "version": "0.2.6", "released_at": "2026-10-07", "notes": "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { "version": "0.2.5", "released_at": "2026-10-02", "notes": "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
          "released_at": "2026-09-12",
          "name": "Spice Rack",
          "author": "Cobblr",
          "description": "Your spices and seasonings as their own table: what is on the rack, which jar is open, and how often you actually re-buy each one.",
          "changelog": "Checking an item off the shopping list dates the fresh stock: bought today, good until today plus its shelf life, instead of inheriting the last lot's dates. The saved views that promise an order (Re-buy soonest, How often you re-buy, Use it or lose it) now deliver it on the table itself, soonest first. Checking an item off the shopping list now adds exactly what you bought, once: the restock and purchase wires were declared twice and both fired. The shopping row says what checking it off will do. First release. Spices get their own table rather than rows in generic Inventory, with the fields a spice cabinet needs and none it does not. Each jar can be tracked open versus sealed, so \"four jars of paprika, one of them open\" is something the app can say. Two columns learn from ordinary shopping: how often you re-buy something, and how long the current stock will last.",
          "requires": [
                {
                      "module": "inventory"
                },
                {
                      "module": "lists"
                },
                {
                      "module": "core-cadence"
                }
          ],
          "wires": [
                {
                      "source_kind": "inventory:part",
                      "action_id": "lists:add-item",
                      "says": "A spice you will run out of soon goes on your Shopping list.",
                      "trigger_type": "event",
                      "trigger_event": "inventory.stock.predicted-low",
                      "args": {
                            "listTitle": "Shopping list"
                      }
                },
                {
                      "source_kind": "inventory:part",
                      "action_id": "lists:add-item",
                      "says": "A spice you usually buy again by now goes on your Shopping list.",
                      "trigger_type": "event",
                      "trigger_event": "core-cadence.reorder.due",
                      "args": {
                            "listTitle": "Shopping list"
                      }
                }
          ],
          "field_defs": [],
          "provides_instances": [
                {
                      "module": "inventory",
                      "instance_name": "spices",
                      "faces": { "stock": true, "perishable": true },
                      "nav_group": {
                            "key": "kitchen",
                            "label": "Kitchen"
                      },
                      "wires": [
                            {
                                  "source_kind": "spices:item",
                                  "action_id": "lists:add-item",
                                  "says": "A spice running low goes on your Shopping list.",
                                  "trigger_type": "event",
                                  "trigger_event": "inventory.stock.low",
                                  "args": {
                                        "listTitle": "Shopping list"
                                  }
                            },
                            {
                                  "source_kind": "spices:item",
                                  "action_id": "inventory:adjust-stock",
                                  "says": "Checking a spice off your Shopping list puts it back on the rack.",
                                  "trigger_type": "event",
                                  "trigger_event": "lists.item.checked",
                                  "args": {
                                        "delta": 1,
                                        "restock": true,
                                        "reason": "Restocked, checked off the shopping list"
                                  }
                            },
                            {
                                  "source_kind": "spices:item",
                                  "action_id": "core-cadence:record-event",
                                  "says": "Each spice you check off shows how often you buy it.",
                                  "trigger_type": "event",
                                  "trigger_event": "lists.item.checked",
                                  "args": {
                                        "event_type": "purchase",
                                        "qty_delta": 1,
                                        "source": "list"
                                  }
                            }
                      ],
                      "display_name": "Spices",
                      "item_noun": "spice",
                      "glyph": "🧂",
                      "qty_unit": "jar",
                      "scan_keywords": [
                            "spice",
                            "seasoning",
                            "herb",
                            "peppercorn",
                            "paprika",
                            "cumin",
                            "oregano",
                            "cinnamon",
                            "turmeric",
                            "chili powder",
                            "garlic powder",
                            "onion powder",
                            "curry",
                            "basil",
                            "thyme",
                            "rosemary",
                            "bay leaf",
                            "nutmeg",
                            "cardamom",
                            "coriander",
                            "vanilla extract",
                            "baking powder",
                            "baking soda",
                            "cocoa"
                      ],
                      "field_defs": [
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "form",
                                  "display_label": "Form",
                                  "type": "text",
                                  "position": 1,
                                  "learns": true, "choices": [
                                        "Ground",
                                        "Whole",
                                        "Blend",
                                        "Flake",
                                        "Salt",
                                        "Extract",
                                        "Leaf"
                                  ]
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "net_weight_g",
                                  "display_label": "Net weight (g)",
                                  "type": "number",
                                  "aggregate": "per_unit",
                                  "unit": "g",
                                  "position": 2,
                                  "help": "Grams in a full jar, off the label. Used to gauge how much is left in the open one, so you never type a capacity."
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "capacity",
                                  "display_label": "Full jar",
                                  "type": "computed",
                                  "template": "{{ net_weight_g }}",
                                  "position": 3,
                                  "help": "Grams in one full jar, from the weight above. Each opened jar's gauge is measured against this."
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "opened_on",
                                  "display_label": "Opened",
                                  "type": "date",
                                  "position": 5
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "expires_on",
                                  "display_label": "Best before",
                                  "type": "date",
                                  "position": 6,
                                  "field_role": "expiry"
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "replenish_every",
                                  "display_label": "You re-buy every (days)",
                                  "type": "computed",
                                  "template": "{{ cadence.replenish_every_days }}",
                                  "position": 7,
                                  "help": "Learned from how often you actually buy it. Blank until it has seen two shops."
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "runs_out_in",
                                  "display_label": "Runs out in (days)",
                                  "type": "computed",
                                  "template": "{{ cadence.days_until_runout }}",
                                  "position": 8,
                                  "help": "At the rate you have been going through it. Blank while it is still learning."
                            }
                      ],
                      "field_overrides": [
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "manufacturer",
                                  "display_label": "Brand"
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "consumable"
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "min_qty",
                                  "display_label": "Re-buy when down to"
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "warranty",
                                  "hidden": true
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "serial_number",
                                  "hidden": true
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "model_number",
                                  "hidden": true
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "maintenance",
                                  "hidden": true
                            }
                      ],
                      "saved_views": [
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "Where they live",
                                  "view_type": "table",
                                  "pinned": true,
                                  "config": {
                                        "group_by": "location",
                                        "visible_fields": [
                                              "title",
                                              "manufacturer",
                                              "form",
                                              "qty",
                                              "replenish_every",
                                              "runs_out_in"
                                        ]
                                  }
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "Re-buy soonest",
                                  "view_type": "table",
                                  "config": {
                                        "sort": ["runs_out_in"],
                                        "visible_fields": [
                                              "title",
                                              "qty",
                                              "runs_out_in",
                                              "replenish_every",
                                              "min_qty"
                                        ]
                                  }
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "How often you re-buy",
                                  "view_type": "table",
                                  "config": {
                                        "sort": ["replenish_every"],
                                        "visible_fields": [
                                              "title",
                                              "replenish_every",
                                              "runs_out_in",
                                              "qty"
                                        ]
                                  }
                            }
                      ]
                }
          ]
    } as unknown as PlatformBundleManifest,
  },
  {
    glyph: "🍷",
    blurb:
      "Your bottles as their own table. The vintage read off the label, what is ready to open tonight, and what the cellar is worth.",
    next_steps: [{ label: "Add your first bottle", module: "inventory", path: "/instances/wine/items", hint: "Scan the barcode and the vintage is read off the label" }],
    manifest: {
      "id": "cobblr.flagship.wine",
      "version": "0.1.7",
      "releases": [{ "version": "0.1.7", "released_at": "2026-12-30", "notes": "Grape and Region offer the well-known ones to pick from, and a value that is not on the list is still kept and offered next time. A scan can fill them from the listing it finds." }, { "version": "0.1.6", "released_at": "2026-10-07", "notes": "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { "version": "0.1.5", "released_at": "2026-10-02", "notes": "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      "released_at": "2026-09-28",
      "name": "Wine",
      "author": "Cobblr",
      "description": "Your bottles as their own table: producer, vintage, region and drink window, what is ready to open tonight, and what the cellar is worth.",
      "changelog": "First release. Wine gets its own table with the fields a cellar needs: producer, wine, vintage, grapes, region, style, size, where you bought it, and a drink window. Scanning a bottle reads the vintage off its label. Ready to drink and Past peak answer for today. Open a bottle takes one off and keeps your tasting note, dated; Buy again puts it on the shopping list, and checking it off adds a bottle back.",
      "requires": [
        {
          "module": "inventory"
        },
        {
          "module": "lists"
        },
        {
          "module": "core-apps"
        }
      ],
      "wires": [],
      "field_defs": [],
      "saved_views": [],
      "features": [
        {
          "key": "cellar-places",
          "name": "Set up your cellar",
          "question": "Shall we set up a Cellar with two racks and a Wine fridge you can file bottles into?",
          "description": "Adds a Cellar with Rack A and Rack B inside it, and a Wine fridge, so you can label each and scan bottles straight in. If you already have them these are reused, and nothing already in them is moved. Decline and everything else works the same.",
          "default": true,
          "provides_locations": [
            {
              "name": "Cellar",
              "kind": "area",
              "children": [
                {
                  "name": "Rack A",
                  "kind": "container"
                },
                {
                  "name": "Rack B",
                  "kind": "container"
                }
              ]
            },
            {
              "name": "Wine fridge",
              "kind": "container",
              "children": []
            }
          ]
        }
      ],
      "provides_instances": [
        {
          "module": "inventory",
          "instance_name": "wine",
          "faces": {
            "stock": true
          },
          "nav_group": {
            "key": "kitchen",
            "label": "Kitchen"
          },
          "display_name": "Wine",
          "item_noun": "bottle",
          "noun": {
            "of": "item",
            "singular": "bottle",
            "plural": "bottles"
          },
          "glyph": "🍷",
          "qty_unit": "bottle",
          "scan_keywords": [
            "rose wine",
            "cava",
            "port wine",
            "sherry"
          ],
          "field_defs": [
            {
              "entity_kind": "wine:item",
              "name": "cuvee",
              "display_label": "Wine",
              "type": "text",
              "position": 1,
              "help": "The wine's own name on the label (the cuvée), beside the producer: \"Reserva\", \"Les Clos\"."
            },
            {
              "entity_kind": "wine:item",
              "name": "vintage",
              "display_label": "Vintage",
              "type": "number",
              "aggregate": "none",
              "position": 2,
              "field_role": "year-made",
              "help": "The year on the label. Read off the {{noun}} when you scan it, and never shared as a fact about the barcode: one barcode covers every vintage."
            },
            {
              "entity_kind": "wine:item",
              "name": "grapes",
              "display_label": "Grape(s)",
              "type": "text",
              "position": 3,
              "learns": true,
              "choices": [
                "Cabernet Sauvignon",
                "Merlot",
                "Pinot Noir",
                "Syrah",
                "Shiraz",
                "Zinfandel",
                "Primitivo",
                "Malbec",
                "Cabernet Franc",
                "Petit Verdot",
                "Petite Sirah",
                "Carménère",
                "Grenache",
                "Garnacha",
                "Mourvèdre",
                "Carignan",
                "Cinsault",
                "Tempranillo",
                "Sangiovese",
                "Nebbiolo",
                "Barbera",
                "Dolcetto",
                "Montepulciano",
                "Nero d'Avola",
                "Aglianico",
                "Corvina",
                "Touriga Nacional",
                "Pinotage",
                "Gamay",
                "Chardonnay",
                "Sauvignon Blanc",
                "Riesling",
                "Pinot Grigio",
                "Pinot Gris",
                "Chenin Blanc",
                "Gewürztraminer",
                "Viognier",
                "Sémillon",
                "Moscato",
                "Muscat",
                "Albariño",
                "Verdejo",
                "Grüner Veltliner",
                "Glera"
              ]
            },
            {
              "entity_kind": "wine:item",
              "name": "region",
              "display_label": "Region",
              "type": "text",
              "position": 4,
              "help": "Region or appellation: Rioja, Napa Valley, Sauternes.",
              "learns": true,
              "choices": [
                "Bordeaux",
                "Burgundy",
                "Champagne",
                "Alsace",
                "Loire Valley",
                "Rhône Valley",
                "Châteauneuf-du-Pape",
                "Côtes du Rhône",
                "Provence",
                "Languedoc",
                "Beaujolais",
                "Chablis",
                "Sancerre",
                "Sauternes",
                "Tuscany",
                "Chianti",
                "Chianti Classico",
                "Brunello di Montalcino",
                "Piedmont",
                "Barolo",
                "Barbaresco",
                "Veneto",
                "Valpolicella",
                "Prosecco",
                "Sicily",
                "Puglia",
                "Abruzzo",
                "Rioja",
                "Ribera del Duero",
                "Priorat",
                "Rías Baixas",
                "Rueda",
                "Penedès",
                "Jerez",
                "Douro",
                "Alentejo",
                "Vinho Verde",
                "Dão",
                "Mosel",
                "Rheingau",
                "Pfalz",
                "Wachau",
                "Tokaj",
                "Napa Valley",
                "Sonoma County",
                "Sonoma Coast",
                "Russian River Valley",
                "Paso Robles",
                "Central Coast",
                "Santa Barbara County",
                "Lodi",
                "Willamette Valley",
                "Columbia Valley",
                "Walla Walla Valley",
                "Mendoza",
                "Maipo Valley",
                "Colchagua Valley",
                "Barossa Valley",
                "McLaren Vale",
                "Margaret River",
                "Hunter Valley",
                "Marlborough",
                "Central Otago",
                "Hawke's Bay",
                "Stellenbosch"
              ]
            },
            {
              "entity_kind": "wine:item",
              "name": "country",
              "display_label": "Country",
              "type": "text",
              "position": 5
            },
            {
              "entity_kind": "wine:item",
              "name": "style",
              "display_label": "Style",
              "type": "text",
              "position": 6,
              "learns": true, "choices": [
                "Red",
                "White",
                "Rosé",
                "Sparkling",
                "Dessert",
                "Fortified"
              ]
            },
            {
              "entity_kind": "wine:item",
              "name": "bottle_size",
              "display_label": "{{Noun}} size",
              "type": "text",
              "position": 7,
              "learns": false, "choices": [
                "187 ml",
                "375 ml",
                "500 ml",
                "750 ml",
                "1.5 l (magnum)",
                "3 l"
              ]
            },
            {
              "entity_kind": "wine:item",
              "name": "abv",
              "display_label": "ABV",
              "type": "number",
              "aggregate": "none",
              "position": 8,
              "unit": "%",
              "help": "Alcohol by volume, off the label: 13.5"
            },
            {
              "entity_kind": "wine:item",
              "name": "bought_from",
              "display_label": "Bought from",
              "type": "text",
              "position": 9,
              "field_role": "seller"
            },
            {
              "entity_kind": "wine:item",
              "name": "drink_from",
              "display_label": "Drink from",
              "type": "date",
              "position": 10,
              "field_role": "ready-from",
              "help": "When it is ready. Ready to drink lists it from this day."
            },
            {
              "entity_kind": "wine:item",
              "name": "drink_by",
              "display_label": "Drink by",
              "type": "date",
              "position": 11,
              "field_role": "ready-until",
              "help": "When it is at its best until. Past it, it shows in Past peak; nothing is thrown out."
            },
            {
              "entity_kind": "wine:item",
              "name": "rating",
              "display_label": "Rating",
              "type": "number",
              "aggregate": "none",
              "position": 12,
              "help": "Your score out of 100."
            },
            {
              "entity_kind": "wine:item",
              "name": "tasting_notes",
              "display_label": "Tasting notes",
              "type": "text",
              "position": 13,
              "help": "What you think of it overall. A note for one {{noun}} goes on Open a {{noun}} instead, dated in its history."
            },
            {
              "entity_kind": "wine:item",
              "name": "pairings",
              "display_label": "Goes with",
              "type": "text",
              "position": 14
            }
          ],
          "field_overrides": [
            {
              "entity_kind": "wine:item",
              "name": "manufacturer",
              "display_label": "Producer"
            },
            {
              "entity_kind": "wine:item",
              "name": "cost",
              "display_label": "Price paid"
            },
            {
              "entity_kind": "wine:item",
              "name": "min_qty",
              "display_label": "Buy more when down to"
            },
            {
              "entity_kind": "wine:item",
              "name": "warranty",
              "hidden": true
            },
            {
              "entity_kind": "wine:item",
              "name": "serial_number",
              "hidden": true
            },
            {
              "entity_kind": "wine:item",
              "name": "model_number",
              "hidden": true
            },
            {
              "entity_kind": "wine:item",
              "name": "maintenance",
              "hidden": true
            },
            {
              "entity_kind": "wine:item",
              "name": "supplier_url",
              "hidden": true
            },
            {
              "entity_kind": "wine:item",
              "name": "category",
              "hidden": true
            }
          ],
          "saved_views": [
            {
              "entity_kind": "wine:item",
              "name": "Cellar",
              "view_type": "gallery",
              "pinned": true,
              "config": {
                "sort": [
                  "region"
                ],
                "visible_fields": [
                  "title",
                  "manufacturer",
                  "vintage",
                  "qty",
                  "drink_by"
                ]
              }
            },
            {
              "entity_kind": "wine:item",
              "name": "Ready to drink",
              "view_type": "table",
              "pinned": true,
              "config": {
                "where": [
                  {
                    "col": "drink_from",
                    "op": "<=",
                    "value": "today"
                  },
                  {
                    "col": "drink_by",
                    "op": ">=",
                    "value": "today"
                  }
                ],
                "sort": [
                  "drink_by"
                ],
                "visible_fields": [
                  "title",
                  "manufacturer",
                  "vintage",
                  "qty",
                  "drink_by",
                  "location"
                ]
              }
            },
            {
              "entity_kind": "wine:item",
              "name": "Past peak",
              "view_type": "table",
              "config": {
                "where": [
                  {
                    "col": "drink_by",
                    "op": "<",
                    "value": "today"
                  }
                ],
                "sort": [
                  "drink_by"
                ],
                "visible_fields": [
                  "title",
                  "manufacturer",
                  "vintage",
                  "qty",
                  "drink_by",
                  "location"
                ]
              }
            },
            {
              "entity_kind": "wine:item",
              "name": "By region",
              "view_type": "table",
              "config": {
                "group_by": "region",
                "visible_fields": [
                  "title",
                  "manufacturer",
                  "vintage",
                  "style",
                  "qty"
                ]
              }
            }
          ],
          "wires": [
            {
              "source_kind": "wine:item",
              "action_id": "inventory:use-one",
              "trigger_type": "user-invoked",
              "label": "Open a bottle",
              "ask": [
                {
                  "arg": "note",
                  "label": "Tasting note",
                  "placeholder": "How it tasted, what it was for"
                }
              ]
            },
            {
              "source_kind": "wine:item",
              "action_id": "lists:add-item",
              "says": "Buy again on a bottle puts it on your Shopping list.",
              "trigger_type": "user-invoked",
              "label": "Buy again",
              "args": {
                "listTitle": "Shopping list"
              }
            },
            {
              "source_kind": "wine:item",
              "action_id": "inventory:adjust-stock",
              "says": "Checking a bottle off your Shopping list adds it back to the cellar.",
              "trigger_type": "event",
              "trigger_event": "lists.item.checked",
              "args": {
                "delta": 1,
                "restock": true,
                "reason": "Bought, checked off the shopping list"
              }
            },
            {
              "source_kind": "wine:item",
              "action_id": "lists:add-item",
              "says": "A wine you are about to run out of goes on your Shopping list.",
              "trigger_type": "event",
              "trigger_event": "inventory.stock.low",
              "args": {
                "listTitle": "Shopping list"
              }
            }
          ]
        }
      ],
      "provides_apps": [
        {
          "slug": "cellar",
          "name": "Cellar",
          "icon": "🍷",
          "pages": [
            {
              "slug": "tonight",
              "title": "Tonight",
              "blocks": [
                {
                  "type": "stat",
                  "view_name": "Cellar",
                  "view_kind": "wine:item",
                  "agg": "sum",
                  "field": "qty",
                  "label": "Bottles"
                },
                {
                  "type": "stat",
                  "view_name": "Cellar",
                  "view_kind": "wine:item",
                  "agg": "sum",
                  "field": "cost",
                  "times": "qty",
                  "label": "Cellar value"
                },
                {
                  "type": "view",
                  "view_name": "Ready to drink",
                  "view_kind": "wine:item",
                  "title": "Ready to drink"
                },
                {
                  "type": "markdown",
                  "body": "### Past its best\n\nStill good to open, just past the window you set. Nothing here is thrown out."
                },
                {
                  "type": "view",
                  "view_name": "Past peak",
                  "view_kind": "wine:item"
                }
              ]
            }
          ]
        }
      ]
    } as unknown as PlatformBundleManifest,
  },
  {
    glyph: "🍵",
    blurb:
      "Your tea cupboard as its own table. Which box is open, which are still sealed, and how often you actually re-buy each one.",
    manifest: {
          "id": "cobblr.flagship.tea",
          "version": "0.2.6",
          "releases": [{ "version": "0.2.6", "released_at": "2026-10-07", "notes": "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { "version": "0.2.5", "released_at": "2026-10-02", "notes": "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
          "released_at": "2026-09-12",
          "name": "Tea",
          "author": "Cobblr",
          "description": "Your teas as their own table: what is in the cupboard, which box is open, and how often you actually re-buy each one.",
          "changelog": "Checking an item off the shopping list dates the fresh stock: bought today, good until today plus its shelf life, instead of inheriting the last lot's dates. The saved views that promise an order (Re-buy soonest, How often you re-buy, Use it or lose it) now deliver it on the table itself, soonest first. Checking an item off the shopping list now adds exactly what you bought, once: the restock and purchase wires were declared twice and both fired. The shopping row says what checking it off will do. First release. Tea gets its own table rather than rows in generic Inventory, counted in boxes with the fields a tea cupboard needs. A box can be tracked open versus sealed, so \"three boxes of Earl Grey, one open\" is something the app can say. Two columns learn from ordinary shopping: how often you re-buy a tea, and how long the current stock will last.",
          "requires": [
                {
                      "module": "inventory"
                },
                {
                      "module": "lists"
                },
                {
                      "module": "core-cadence"
                }
          ],
          "wires": [
                {
                      "source_kind": "inventory:part",
                      "action_id": "lists:add-item",
                      "says": "A tea you will run out of soon goes on your Shopping list.",
                      "trigger_type": "event",
                      "trigger_event": "inventory.stock.predicted-low",
                      "args": {
                            "listTitle": "Shopping list"
                      }
                },
                {
                      "source_kind": "inventory:part",
                      "action_id": "lists:add-item",
                      "says": "A tea you usually buy again by now goes on your Shopping list.",
                      "trigger_type": "event",
                      "trigger_event": "core-cadence.reorder.due",
                      "args": {
                            "listTitle": "Shopping list"
                      }
                }
          ],
          "field_defs": [],
          "provides_instances": [
                {
                      "module": "inventory",
                      "instance_name": "tea",
                      "faces": { "stock": true, "perishable": true },
                      "nav_group": {
                            "key": "kitchen",
                            "label": "Kitchen"
                      },
                      "wires": [
                            {
                                  "source_kind": "tea:item",
                                  "action_id": "lists:add-item",
                                  "says": "A tea running low goes on your Shopping list.",
                                  "trigger_type": "event",
                                  "trigger_event": "inventory.stock.low",
                                  "args": {
                                        "listTitle": "Shopping list"
                                  }
                            },
                            {
                                  "source_kind": "tea:item",
                                  "action_id": "inventory:adjust-stock",
                                  "says": "Checking a tea off your Shopping list puts it back in the cupboard.",
                                  "trigger_type": "event",
                                  "trigger_event": "lists.item.checked",
                                  "args": {
                                        "delta": 1,
                                        "restock": true,
                                        "reason": "Restocked, checked off the shopping list"
                                  }
                            },
                            {
                                  "source_kind": "tea:item",
                                  "action_id": "core-cadence:record-event",
                                  "says": "Each tea you check off shows how often you buy it.",
                                  "trigger_type": "event",
                                  "trigger_event": "lists.item.checked",
                                  "args": {
                                        "event_type": "purchase",
                                        "qty_delta": 1,
                                        "source": "list"
                                  }
                            }
                      ],
                      "display_name": "Tea",
                      "item_noun": "tea",
                      "glyph": "🍵",
                      "qty_unit": "box",
                      "scan_keywords": [
                            "tea",
                            "tea bags",
                            "teabag",
                            "herbal tea",
                            "infusion",
                            "chamomile",
                            "peppermint",
                            "earl grey",
                            "english breakfast",
                            "green tea",
                            "black tea",
                            "white tea",
                            "oolong",
                            "pekoe",
                            "rooibos",
                            "chai",
                            "matcha",
                            "jasmine",
                            "hibiscus",
                            "zinger",
                            "loose leaf"
                      ],
                      "field_defs": [
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "tea_type",
                                  "display_label": "Type",
                                  "type": "text",
                                  "position": 1,
                                  "learns": true, "choices": [
                                        "Black",
                                        "Green",
                                        "White",
                                        "Oolong",
                                        "Herbal",
                                        "Rooibos",
                                        "Chai",
                                        "Matcha",
                                        "Fruit"
                                  ]
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "bags_per_box",
                                  "display_label": "Bags per box",
                                  "type": "number",
                                  "aggregate": "per_unit",
                                  "unit": "bags",
                                  "position": 2,
                                  "help": "Off the label. Used to gauge how much is left in the open box, so you never type a capacity."
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "capacity",
                                  "display_label": "Full box",
                                  "type": "computed",
                                  "template": "{{ bags_per_box }}",
                                  "position": 3,
                                  "help": "Bags in one full box, from the count above. The open box's gauge is measured against this."
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "caffeine",
                                  "display_label": "Caffeine",
                                  "type": "text",
                                  "position": 4,
                                  "learns": false, "choices": [
                                        "Caffeinated",
                                        "Decaf",
                                        "Naturally caffeine free"
                                  ]
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "opened_on",
                                  "display_label": "Opened",
                                  "type": "date",
                                  "position": 5
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "expires_on",
                                  "display_label": "Best before",
                                  "type": "date",
                                  "position": 6,
                                  "field_role": "expiry"
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "replenish_every",
                                  "display_label": "You re-buy every (days)",
                                  "type": "computed",
                                  "template": "{{ cadence.replenish_every_days }}",
                                  "position": 7,
                                  "help": "Learned from how often you actually buy it. Blank until it has seen two shops."
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "runs_out_in",
                                  "display_label": "Runs out in (days)",
                                  "type": "computed",
                                  "template": "{{ cadence.days_until_runout }}",
                                  "position": 8,
                                  "help": "At the rate you have been going through it. Blank while it is still learning."
                            }
                      ],
                      "field_overrides": [
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "manufacturer",
                                  "display_label": "Brand"
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "consumable"
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "min_qty",
                                  "display_label": "Re-buy when down to"
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "warranty",
                                  "hidden": true
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "serial_number",
                                  "hidden": true
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "model_number",
                                  "hidden": true
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "maintenance",
                                  "hidden": true
                            }
                      ],
                      "saved_views": [
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "The cupboard",
                                  "view_type": "table",
                                  "pinned": true,
                                  "config": {
                                        "group_by": "tea_type",
                                        "visible_fields": [
                                              "title",
                                              "manufacturer",
                                              "tea_type",
                                              "qty",
                                              "replenish_every",
                                              "runs_out_in"
                                        ]
                                  }
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "Re-buy soonest",
                                  "view_type": "table",
                                  "config": {
                                        "sort": ["runs_out_in"],
                                        "visible_fields": [
                                              "title",
                                              "qty",
                                              "runs_out_in",
                                              "replenish_every",
                                              "min_qty"
                                        ]
                                  }
                            },
                            {
                                  "entity_kind": "inventory:part",
                                  "name": "How often you re-buy",
                                  "view_type": "table",
                                  "config": {
                                        "sort": ["replenish_every"],
                                        "visible_fields": [
                                              "title",
                                              "replenish_every",
                                              "runs_out_in",
                                              "qty"
                                        ]
                                  }
                            }
                      ]
                }
          ]
    } as unknown as PlatformBundleManifest,
  },
  {
    glyph: "🥬",
    blurb:
      "Track the fridge/pantry with expiry + storage, and auto-build a shopping list when something runs low or is about to expire. Check an item off → it restocks.",
    manifest: {
      id: "cobblr.flagship.groceries",
      version: "0.15.0",
      releases: [{ version: "0.15.0", released_at: "2026-11-04", notes: "A scan of sugar, syrup, honey, flour, cornstarch, cacao or vinegar now reads as a grocery." }, { version: "0.13.8", released_at: "2026-10-17", notes: "A food scanned from Open Food Facts keeps the allergens and traces the catalog lists, shown as warning pills on the scan and on the pantry item, and a view can filter on a word in them." }, { version: "0.14.0", released_at: "2026-10-17", notes: "Food moved into the fridge or the freezer is re-dated by its cold shelf life, and by its warm one when it comes out; the record's history says why. Each item can state a fridge and a freezer number beside the existing two." }, { version: "0.13.7", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.13.5", released_at: "2026-10-03", notes: "A scanned bottle of water now goes to Groceries: the barcode catalog calls it water, and Groceries now knows the word." }, { version: "0.13.1", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      // What its items are actually CALLED. A bundle's suggestion has to be
      // corroborated by the capture's own text before it is trusted, and a
      // category whose members never share its name can never corroborate:
      // nothing called Tomatoes Roma or Croissant contains the word "grocery",
      // so every one of them was demoted to plain Inventory (reported
      // 2026-08-19). Head nouns a till or a package actually prints.
      //
      // Words with a strong non-food sense are deliberately absent — oil
      // (motor), cream (shaving), chip (silicon), bar, roll, paper, towel,
      // soap, water, salt, stock, mix, spread, wrap. A keyword scores as
      // routing evidence, so a false hit files a non-grocery in here.
      scan_keywords: [
        "chips",
        "snack",
        "spread",
        "condiment",
        "peanut butter",
        "olive oil",
        "frozen",
        "granola",
        "diapers",
        "paper towels",
        "toilet paper",
        "tomato",
        "tomatoes",
        "carrot",
        "carrots",
        "cucumber",
        "cucumbers",
        "lettuce",
        "spinach",
        "broccoli",
        "cauliflower",
        "potato",
        "potatoes",
        "onion",
        "onions",
        "garlic",
        "mushroom",
        "courgette",
        "zucchini",
        "aubergine",
        "celery",
        "cabbage",
        "kale",
        "avocado",
        "apple",
        "apples",
        "banana",
        "bananas",
        "orange",
        "oranges",
        "lemon",
        "lime",
        "grape",
        "grapes",
        "strawberry",
        "strawberries",
        "blueberry",
        "blueberries",
        "raspberry",
        "melon",
        "peach",
        "pear",
        "plum",
        "mango",
        "pineapple",
        "bread",
        "loaf",
        "baguette",
        "croissant",
        "bagel",
        "brioche",
        "tortilla",
        "pitta",
        "pita",
        "muffin",
        "scone",
        "pastry",
        "doughnut",
        "donut",
        "milk",
        "yogurt",
        "yoghurt",
        "cheese",
        "cheddar",
        "mozzarella",
        "parmesan",
        "feta",
        "butter",
        "margarine",
        "egg",
        "eggs",
        "hummus",
        "tofu",
        "chicken",
        "beef",
        "pork",
        "lamb",
        "bacon",
        "sausage",
        "sausages",
        "ham",
        "turkey",
        "mince",
        "steak",
        "salmon",
        "tuna",
        "prawn",
        "prawns",
        "shrimp",
        "pasta",
        "spaghetti",
        "penne",
        "noodle",
        "noodles",
        "rice",
        "cereal",
        "porridge",
        "oats",
        "flour",
        "sugar",
        "honey",
        "jam",
        "marmalade",
        "ketchup",
        "mustard",
        "mayonnaise",
        "vinegar",
        "soup",
        "sauce",
        "salsa",
        "pesto",
        "beans",
        "lentils",
        "chickpeas",
        "couscous",
        "quinoa",
        "biscuit",
        "biscuits",
        "cookie",
        "cookies",
        "cracker",
        "crackers",
        "crisps",
        "popcorn",
        "chocolate",
        "candy",
        "sweets",
        "coffee",
        "juice",
        "lemonade",
        "cola",
        "soda",
        // A catalog files bottled water under "Waters" (#4644). Never bare
        // "water": a filter, a pump and a bottle cage are not groceries.
        "waters",
        "bottled water",
        "spring water",
        "sparkling water",
        "mineral water",
        // What a food catalog calls the KIND ("Carbonated beverages"): the
        // category's head noun routes like the name's (2026-09-12).
        "beverages",
        "drinks",
        "beer",
        "cider",
        "pizza",
        "ice cream",
        "frozen peas",
        "ready meal",
        "seasoning",
        "seasonings",
        "herb",
        "herbs",
        "marinade",
        // Snack seeds and nuts, as PHRASES, never the bare word: "seeds" is
        // what a garden packet is called and Plants declares it, so a bag of
        // sunflower seeds off a grocery receipt went to Plants (the aisle
        // exception in orderFits, #3155). A phrase is what THIS thing is
        // called, covers more of the name than a single word, and shares no
        // term with another bundle (the Build page reads a shared term as no
        // signal). No bare "nuts": M6 hex nuts are hardware.
        "sunflower seeds",
        "pumpkin seeds",
        "chia seeds",
        "flax seeds",
        "sesame seeds",
        "trail mix",
        "mixed nuts",
        "almonds",
        "cashews",
        "peanuts",
        "sugar",
        "sugar cubes",
        "sweetener",
        "syrup",
        "honey",
        "flour",
        "cornstarch",
        "corn starch",
        "cacao",
        "cacao powder",
        "vinegar",
      ],
      released_at: "2026-09-28",
      changelog:
        "A scan of sugar, syrup, honey, flour, cornstarch, cacao or vinegar now reads as a grocery.",
      name: "Groceries",
      description:
        "Turn inventory + lists into a kitchen system: track food with expiry + storage fields, an auto grocery list on low-stock/expiry, restock on check-off.",
      author: "Cobblr",
      // core-cadence is opt-in platform-wide (autoEnable: false), but the two
      // cadence wires below are part of THIS bundle's promise, so installing
      // Groceries brings the capability with it. A workspace that never installs
      // Groceries still carries no ledger.
      features: [
        {
          key: "kitchen-places",
          name: "Set up your kitchen",
          question: "Shall we set up a Fridge and a Freezer you can file things into?",
          description:
            "Adds Kitchen with a Fridge, Freezer and Pantry inside it, so you can put a label on each and scan things straight in. If you already have a Kitchen these go inside the one you have, and nothing already in it is moved. Decline and grocery tracking works exactly the same.",
          default: true,
          provides_locations: [
            {
              name: "Kitchen",
              kind: "area",
              children: [
                { name: "Fridge", kind: "container" },
                { name: "Freezer", kind: "container" },
                { name: "Pantry", kind: "container" },
              ],
            },
          ],
        },
      ],
      requires: [{ module: "inventory" }, { module: "lists" }, { module: "core-cadence" }],
      // The wires live on the groceries INSTANCE below. They used to be declared
      // here too, on inventory:part; the engine resolves both to the same
      // record, so one check-off restocked twice and filed two purchases
      // (2026-09-12). lint:bundle-content refuses a twin at both scopes.
      wires: [],
      // The food fields live on the groceries INSTANCE below and nowhere else.
      // They used to be declared here too, on inventory:part, "for a workspace
      // whose food still lived in plain Inventory", and the twin cost twice:
      // its expiry role made every inventory instance perishable (#2849), and
      // a wire twin of the same shape restocked twice (#2787). A boot pass
      // moved the last food rows out of plain Inventory and dropped the twin
      // (#2860); lint:bundle-fields-on-own-kinds refuses a base-kind field.
      field_defs: [],
      saved_views: [
        // The vending-machine renderer: slots, a qty badge, one status dot. It
        // answers "what do we actually have" at a glance, which is the question
        // people open the fridge to ask.
        {
          entity_kind: "inventory:part",
          name: "What's on hand",
          view_type: "vending",
          // UNPINNED since the Groceries table shipped: the pinned pair lives
          // on groceries:item now, and pinning this one too put two cards named
          // "What's on hand" on every fresh dashboard - one of them empty
          // forever. This copy stays (findable under /views) for workspaces
          // whose food still lives in plain Inventory; the dashboard card
          // offering to move that food is how they converge.
          pinned: false,
          // No group_by: the vending renderer draws one flat wall of slots. Declaring a
          // key it ignores reads as a feature and behaves as nothing.
          config: { qty_field: "qty", expiry_field: "expires_on", min_qty_field: "min_qty" },
        },
        {
          entity_kind: "inventory:part",
          name: "Use it or lose it",
          view_type: "table",
          config: { sort: ["expires_on"], visible_fields: ["title", "expires_on", "location", "qty"] },
        },
      ],
      // Groceries is its own TABLE, not a set of extra columns on Inventory.
      //
      // It began as a lens: nine field defs bolted onto inventory:part. That is
      // why a scanned cucumber and a scanned bolt landed in the same list, and
      // why a workspace with Spices and Tea set up still had no Groceries to put
      // groceries in.
      //
      // It stays an INSTANCE OF INVENTORY rather than a record type, because
      // groceries are stock: you have three cucumbers, you use one, it runs low,
      // it goes on the shopping list, it gets re-bought on a cadence. Quantity,
      // the consumption ledger, use-one/restock-one, expiry batches and the
      // low-stock wire are all inventory's, and a records-based table would have
      // to reimplement every one of them.
      //
      // THE inventory:part FIELD DEFS BELOW STAY, deliberately. Removing them
      // would strip the columns off groceries somebody has ALREADY filed into
      // plain Inventory - the two-phase rule: add the new home now, move at
      // leisure, drop the old only once nothing reads it.
      provides_instances: [
              {
                      "module": "inventory",
                      "instance_name": "groceries",
                      "faces": { "stock": true, "perishable": true },
        "scan_keywords": [
                "tomato",
                "cucumber",
                "carrot",
                "lettuce",
                "spinach",
                "potato",
                "onion",
                "garlic",
                "mushroom",
                "pepper",
                "avocado",
                "apple",
                "banana",
                "orange",
                "lemon",
                "grape",
                "berry",
                "melon",
                "bread",
                "baguette",
                "croissant",
                "bagel",
                "tortilla",
                "pastry",
                "milk",
                "yogurt",
                "cheese",
                "butter",
                "egg",
                "chicken",
                "beef",
                "pork",
                "salmon",
                "tuna",
                "pasta",
                "rice",
                "cereal",
                "yoghurt",
                "pizza",
                "juice"
        ],
                      "display_name": "Groceries",
                      "item_noun": "item",
                       "noun": { "of": "item", "singular": "item", "plural": "items", "alternatives": [{ "singular": "grocery", "plural": "groceries" }, { "singular": "pantry item", "plural": "pantry items" }] },
                      "glyph": "\ud83e\udd6c",
                      "qty_unit": "unit",
                      "nav_group": {
                              "key": "kitchen",
                              "label": "Kitchen"
                      },
                      "field_defs": [
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "shelf_life_days",
                                      "display_label": "Good for (days)",
                                      "type": "number",
                                      "aggregate": "none",
                                      "position": 1,
                                      "help": "How long this keeps from the day it arrives. Used to date a new one when you add it, so you never type a use-by. Leave blank and nothing is dated for you."
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "shelf_life_opened_days",
                                      "display_label": "Once opened, good for (days)",
                                      "type": "number",
                                      "aggregate": "none",
                                      "position": 2,
                                      "help": "A lemon lasts weeks whole and days once cut. Opening one starts this shorter clock on that one only; the unopened ones keep their own dates."
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "shelf_life_refrigerated_days",
                                      "display_label": "In the fridge, good for (days)",
                                      "type": "number",
                                      "aggregate": "none",
                                      "position": 2,
                                      "help": "How long this keeps unopened in the fridge. Moving it into the fridge dates its lot by this, and moving it out puts the warm clock back. Leave blank and a move changes nothing."
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "shelf_life_frozen_days",
                                      "display_label": "In the freezer, good for (days)",
                                      "type": "number",
                                      "aggregate": "none",
                                      "position": 2,
                                      "help": "How long this keeps unopened in the freezer. Moving it into the freezer dates its lot by this; with none given the fridge number is used. Leave both blank and a move changes nothing."
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "grace_days",
                                      "display_label": "Still fine for (days past)",
                                      "type": "number",
                                      "aggregate": "none",
                                      "position": 3,
                                      "help": "Food does not go off at midnight. Inside this window past the use-by it is mentioned rather than alarming; beyond it you are asked whether you threw it out."
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "storage_requirement",
                                      "display_label": "Must be kept",
                                      "type": "text",
                                      "position": 0,
                                      "learns": false, "choices": [
                                              "frozen",
                                              "refrigerated",
                                              "ambient"
                                      ],
                                      "help": "How this has to be kept, which is not the same as where it currently is. Filled in from what the {{noun}} is when you scan it, and left blank when that is not clear enough to say. Anything you choose here is used instead."
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "expires_on",
                                      "display_label": "Expires",
                                      "type": "date",
                                      "position": 1,
                                      "field_role": "expiry"
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "acquired_on",
                                      "display_label": "Bought on",
                                      "type": "date",
                                      "position": 2,
                                      "field_role": "acquired-on"
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "opened_on",
                                      "display_label": "Opened",
                                      "type": "date",
                                      "position": 2
                              }, 
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "food_category",
                                      "display_label": "Category",
                                      "type": "text",
                                      "position": 4,
                                      "learns": true, "choices": [
                                              "Produce",
                                              "Dairy",
                                              "Meat",
                                              "Bakery",
                                              "Frozen",
                                              "Canned",
                                              "Dry goods",
                                              "Condiments",
                                              "Beverages",
                                              "Snacks"
                                      ]
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "allergens",
                                      "display_label": "Contains",
                                      "type": "text",
                                      "position": 5,
                                      "learns": false,
                                      "help": "What the food says it contains, as the catalog lists it (milk, nuts, soybeans). Filled in from Open Food Facts when you scan it, and left blank when the catalog lists none. Blank means not listed, not that there are none."
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "traces",
                                      "display_label": "May contain",
                                      "type": "text",
                                      "position": 6,
                                      "learns": false,
                                      "help": "What the food may carry traces of, as the catalog lists it. Filled in from Open Food Facts when you scan it. Blank means not listed."
                              }
                      ],
                      "saved_views": [
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "Re-buy soonest",
                                      "view_type": "table",
                                      "config": {
                                              "sort": ["runs_out_in"],
                                              "visible_fields": ["title", "qty", "runs_out_in", "replenish_every", "min_qty"]
                                      }
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "How often you re-buy",
                                      "view_type": "table",
                                      "config": {
                                              "sort": ["replenish_every"],
                                              "visible_fields": ["title", "replenish_every", "runs_out_in", "qty"]
                                      }
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "What's on hand",
                                      "view_type": "vending",
                                      "pinned": true,
                                      "is_default": true,
                                      "config": {
                                              "qty_field": "qty",
                                              "expiry_field": "expires_on",
                                              "min_qty_field": "min_qty"
                                      }
                              },
                              {
                                      "entity_kind": "groceries:item",
                                      "name": "Use it or lose it",
                                      "view_type": "table",
                                      "config": {
                                              "sort": ["expires_on"],
                                              "visible_fields": [
                                                      "title",
                                                      "expires_on",
                                                      "location",
                                                      "qty"
                                              ]
                                      }
                              }
                      ],
                      "wires": [
                              {
                                      "source_kind": "groceries:item",
                                      "action_id": "lists:add-item",
                                      "says": "Food running low goes on your Shopping list.",
                                      "trigger_type": "event",
                                      "trigger_event": "inventory.stock.low",
                                      "args": {
                                              "listTitle": "Shopping list"
                                      }
                              },
                              {
                                      "source_kind": "groceries:item",
                                      "action_id": "lists:add-item",
                                      "says": "Food about to go off goes on your Shopping list, so you can replace it.",
                                      "trigger_type": "event",
                                      "trigger_event": "lists.item.expiring",
                                      "args": {
                                              "listTitle": "Shopping list"
                                      }
                              },
                              {
                                      "source_kind": "groceries:item",
                                      "action_id": "inventory:adjust-stock",
                                      "says": "Checking food off your Shopping list restocks the pantry.",
                                      "trigger_type": "event",
                                      "trigger_event": "lists.item.checked",
                                      "args": {
                                              "delta": 1,
                                              "restock": true,
                                              "reason": "Restocked, checked off the shopping list"
                                      }
                              },
                              {
                                      "source_kind": "groceries:item",
                                      "action_id": "core-cadence:record-event",
                                      "says": "Each thing you check off shows how often you buy it.",
                                      "trigger_type": "event",
                                      "trigger_event": "lists.item.checked",
                                      "args": {
                                              "event_type": "purchase",
                                              "qty_delta": 1,
                                              "source": "list"
                                      }
                              },
                              {
                                      "source_kind": "groceries:item",
                                      "action_id": "lists:add-item",
                                      "says": "Food you usually buy again by now goes on your Shopping list.",
                                      "trigger_type": "event",
                                      "trigger_event": "core-cadence.reorder.due",
                                      "args": {
                                              "listTitle": "Shopping list"
                                      }
                              }
                      ],
                      "field_overrides": [
        {
                "entity_kind": "inventory:part",
                "name": "category",
                "hidden": true
        },
                              {
                                      "entity_kind": "inventory:part",
                                      "name": "manufacturer",
                                      "display_label": "Brand"
                              },
                              {
                                      "entity_kind": "inventory:part",
                                      "name": "min_qty",
                                      "display_label": "Re-buy when down to"
                              },
                              {
                                      "entity_kind": "inventory:part",
                                      "name": "warranty",
                                      "hidden": true
                              },
                              {
                                      "entity_kind": "inventory:part",
                                      "name": "serial_number",
                                      "hidden": true
                              },
                              {
                                      "entity_kind": "inventory:part",
                                      "name": "model_number",
                                      "hidden": true
                              },
                              {
                                      "entity_kind": "inventory:part",
                                      "name": "maintenance",
                                      "hidden": true
                              }
                      ]
              }
      ],
      provides_apps: [
        {
          slug: "whats-on-hand",
          name: "What's on hand",
          icon: "🥕",
          pages: [
            {
              slug: "on-hand",
              title: "On hand",
              blocks: [
                { type: "stat", view_name: "What's on hand", view_kind: "groceries:item", agg: "count", label: "Things in the kitchen" },
                { type: "view", view_name: "What's on hand", view_kind: "groceries:item", title: "Everything you have" },
                { type: "markdown", body: "### Eat these first\n\nClosest to its expiry date at the top. Anything that runs out or goes off lands on the shopping list by itself." },
                { type: "view", view_name: "Use it or lose it", view_kind: "groceries:item" },
              ],
            },
          ],
        },
      ],
      // Storage was a text field beside Location, so a grocery had two answers
      // to "where is it" and the one a shelf label reads stayed empty. On
      // upgrade each item's Storage moves into a real Location (the Pantry the
      // bundle made is reused by name), then the field is dropped.
      migrations: [
        { to_version: "0.13.0", action: "inventory:field-to-location", args: { field: "storage", instance: "groceries" } },
      ],
    },
  },
  {
    glyph: "🏭",
    blurb:
      "Run a small shop or maker business in one place: customer orders, the products you make and what goes into them, stock, the print farm, purchase orders and shipments, together in one Shop section of the sidebar.",
    next_steps: [
      { label: "Add your first customer order", module: "sales", path: "/sales", hint: "Who ordered, what, and how many." },
      { label: "Describe a product you make", module: "builds", path: "/builds", hint: "The parts one of it takes, so Cobblr knows how many you can make." },
      { label: "Connect your printers", module: "digifab", path: "/digifab", hint: "Send a job, and the parts count when the print comes out good." },
    ],
    manifest: {
      id: "cobblr.flagship.small-shop",
      base_kind_fields_reason: "A shop runs on the modules' own records (orders, parts, products), not a table of its own; the few fields it adds are what a selling business needs on those records.",
      version: "0.1.4",
      name: "Small shop",
      description:
        "For a small shop, maker business or manufacturer: customer orders, the products you make, stock, production, the print farm, purchase orders and shipments, turned on together and kept in one Shop section of the sidebar, each with a view to start from.",
      author: "Cobblr",
      released_at: "2026-10-02",
      releases: [
        { version: "0.1.4", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.1.3", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        {
          version: "0.1.2",
          released_at: "2026-10-02",
          notes: "Sells for is a money field: it shows as $1,200 and takes 1,200 or $1,200.00.",
        },
      ],
      changelog: "New: one install sets up a making business, from order to shipment, instead of seven modules enabled by hand from folded sections.",
      requires: [
        { module: "sales" },
        { module: "builds" },
        { module: "inventory" },
        { module: "purchases" },
        { module: "digifab" },
        { module: "core-shipments" },
      ],
      nav_headings: [
        {
          name: "Shop",
          icon: "store",
          members: [
            { target_kind: "module", target_id: "sales" },
            { target_kind: "module", target_id: "builds" },
            { target_kind: "module", target_id: "inventory" },
            { target_kind: "module", target_id: "digifab" },
            { target_kind: "module", target_id: "purchases" },
          ],
        },
      ],
      field_defs: [
        { entity_kind: "sales:order", name: "due_date", display_label: "Due date", type: "date", position: 1, help: "The day you promised it by." },
        { entity_kind: "sales:order", name: "channel", display_label: "Came in through", type: "text", position: 2, learns: true, choices: ["Website", "Etsy", "Email", "In person", "Wholesale", "Other"] },
        { entity_kind: "inventory:part", name: "sku", display_label: "SKU", type: "text", position: 1, field_role: "identifier" },
        { entity_kind: "inventory:part", name: "sourcing", display_label: "Made or bought", type: "text", position: 2, learns: false, choices: ["Made here", "Bought in"] },
        { entity_kind: "builds:build", name: "sell_price", display_label: "Sells for", type: "money", aggregate: "none", position: 1 },
      ],
      saved_views: [
        { entity_kind: "sales:order", name: "Orders by status", view_type: "kanban", config: { group_by: "status" }, pinned: true, is_default: true },
        { entity_kind: "inventory:part", name: "Stock", view_type: "table", config: { visible_fields: ["name", "sku", "qty", "min_qty", "unit", "sourcing"] }, pinned: true },
        { entity_kind: "builds:build", name: "Products", view_type: "table", config: { visible_fields: ["name", "description", "sell_price"] }, pinned: true },
        { entity_kind: "purchases:order", name: "Purchase orders by status", view_type: "kanban", config: { group_by: "status" }, pinned: true },
        { entity_kind: "digifab:job", name: "Print queue", view_type: "kanban", config: { group_by: "status" } },
      ],
    },
  },
  {
    glyph: "🔧",
    blurb:
      "Run a workshop: keep parts in inventory, define Builds (bills of materials) of those parts, see how many you can build right now, and auto-add anything that runs low to a parts shopping list you check off to restock.",
    manifest: {
      id: "cobblr.flagship.maker-workshop",
      base_kind_fields_reason: "Describes the parts already in plain Inventory (part type, package, value, datasheet) rather than a table of its own; written before instances existed, and its fields belong to the workshop's own stock.",
      catalog: "disabled",
      version: "0.1.4",
      releases: [{ version: "0.1.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Maker Workshop",
      description:
        "Inventory + Builds + a parts shopping list, pre-wired into the maker loop: define builds as recipes of tracked parts, build them (which consumes stock), and auto-restock low parts through a shopping list you check off. Showcases the Builds (light BOM) module.",
      author: "Cobblr",
      requires: [{ module: "inventory" }, { module: "builds" }, { module: "lists" }],
      wires: [
        // A part runs low (e.g. consumed by building something) → add it to the
        // parts shopping list. Same proven plumbing as the kitchen bundle.
        { source_kind: "inventory:part", action_id: "lists:add-item", trigger_type: "event", trigger_event: "inventory.stock.low", args: { listTitle: "Parts to buy" } },
        // Check the part off the shopping list → restock it by one.
        { source_kind: "inventory:part", action_id: "inventory:adjust-stock", trigger_type: "event", trigger_event: "lists.item.checked", args: { delta: 1, restock: true, reason: "Restocked, checked off the parts list" } },
      ],
      field_defs: [
        { entity_kind: "inventory:part", name: "part_type", display_label: "Part type", type: "text", position: 1, learns: true, choices: ["Mechanical", "Electronic", "Fastener", "Printed", "Raw material", "Consumable"] },
        { entity_kind: "inventory:part", name: "package", display_label: "Package / footprint", type: "text", position: 2 },
        { entity_kind: "inventory:part", name: "value", display_label: "Value / spec", type: "text", position: 3 },
        { entity_kind: "inventory:part", name: "datasheet_url", display_label: "Datasheet / source URL", type: "url", position: 4 },
      ],
    },
  },
  {
    glyph: "🥬➜📈",
    blurb:
      "Bridge: every grocery order you receive logs its cost as a 'Grocery spend' measurement: your spending trends like any metric. Set a monthly budget as the goal.",
    manifest: {
      id: "cobblr.flagship.grocery-spend",
      catalog: "disabled",
      version: "0.1.2",
      name: "Grocery Spend",
      description:
        "Connects the grocery flow to the Tracking module: order received → log spend into a metric. Neither module knows about the other.",
      author: "Cobblr",
      changelog:
        "Named for the thing it produces. The old title was a use-case sentence (and carried an em dash into user-facing copy); the bundle tracks one noun, so it is “Grocery Spend”.",
      requires: [{ module: "purchases" }, { module: "tracking" }],
      wires: [
        {
          source_kind: "purchases:order_item",
          action_id: "tracking:log-measurement",
          trigger_type: "event",
          trigger_event: "purchases.order_item.received",
          args: { metricName: "Grocery spend", unit: "$", goalDirection: "down", valueKey: "lineCost", note: "auto-logged on order arrival" },
        },
      ],
    },
  },
  {
    glyph: "🧱",
    blurb:
      "Lego as its own tables. Sets you own (sealed / built / disassembled), optional Bricks bins, a Rebrickable catalog link, and one-tap Disassemble that spawns the parts and opens the sorting planner.",
    next_steps: [
      { label: "Add your first set", module: "inventory", path: "/instances/sets", hint: "Sealed, built, or already taken apart." },
    ],
    manifest: {
      id: "cobblr.community.lego",
      version: "0.7.0",
      releases: [{ version: "0.7.0", released_at: "2026-10-09", notes: "Disassembling a set puts its bricks on your Bricks table, in workspaces that installed Lego before this too, instead of the general Parts table." }, { version: "0.6.5", released_at: "2026-10-08", notes: "The Bricks table's \"By part category\" view opens again: it grouped by a field the bricks do not have, so it showed an error instead of your bricks." }, { version: "0.6.4", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.6.3", released_at: "2026-10-03", notes: "Sets and Bricks share a navigation row that you can join or split on this device." }, { version: "0.6.2", released_at: "2026-10-03", notes: "Adding Sets offers BrickLink as an optional service instead of turning it on or adding a sidebar row." }, { version: "0.6.1", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Lego",
      description:
        "Lego as its own tables. Sets you own (sealed / built / disassembled) with optional Bricks bins, a Rebrickable catalog link, and a one-tap Disassemble that spawns the parts and opens the sorting planner.",
      author: "Cobblr community",
      released_at: "2026-07-11",
      changelog:
        "Call them sets or kits: pick the word when you install, or change it later in the table's settings, and every label says it. Earlier: Opens as a catalog of things you own, and stays one: a number typed into one item no longer turns the whole collection into stock tracking with Use one, Used up and a reorder point. Earlier: The set number is the set's identity: two scans with different set numbers are never offered as one product, and a scanned or typed set number finds the set you already have. Earlier changes below.: Lego is now its OWN tables, not a skin over generic inventory. Installing it gives you a Sets table (each set sealed, built, or disassembled) with set number, theme, year, piece count and minifig count: the generic warranty/serial/supplier clutter is hidden. Turn on the checkboxes you want: track individual Bricks in bins, link to the Rebrickable catalog so sets and parts match real data, disassemble a built set into its parts and sort them into bins, print QR labels, or add by scanning.",
      requires: [{ module: "inventory" }],
      // The always-on BASE: a Sets table (the noun everyone with Lego has). The
      // Service integrations require a choice, not a bundle default.
      provides_instances: [
        {
          module: "inventory",
          instance_name: "sets",
          // Disassembling a set makes its bricks on the Bricks table (#5434).
          parts_into: "bricks",
          nav_group: { key: "lego", label: "LEGO" },
          faces: { stock: false },
          display_name: "Sets",
          glyph: "🧱",
          item_noun: "set",
          // Set or kit: the person's word for one boxed build (#3650).
          noun: { of: "item", singular: "set", plural: "sets", alternatives: [{ singular: "kit", plural: "kits" }] },
          // "set" is a generic noun, so the table routes by these (a sheet set is not a Lego set).
          scan_keywords: ["lego", "legos", "lego set", "building set", "brick set", "minifigure", "minifig", "bricks"],
          qty_unit: "each",
          field_defs: [
            { entity_kind: "inventory:part", name: "lifecycle", display_label: "State", type: "text", position: 1, learns: false, choices: ["sealed", "built", "disassembled"], help: "Where this {{noun}} is: still sealed in the box, built, or taken apart into bricks." },
            { entity_kind: "inventory:part", name: "set_number", display_label: "{{Noun}} number", type: "text", position: 2, field_role: "identifier", help: "The number printed on the box (e.g. 75192)." },
            { entity_kind: "inventory:part", name: "theme", display_label: "Theme", type: "text", position: 3, help: "Star Wars, City, Technic, Botanicals…" },
            { entity_kind: "inventory:part", name: "year", display_label: "Release year", type: "number", aggregate: "none", position: 4, help: "The year the {{noun}} was released." },
            { entity_kind: "inventory:part", name: "piece_count", display_label: "Pieces", type: "number", aggregate: "per_unit", position: 5, help: "How many pieces the {{noun}} has, from the box." },
            { entity_kind: "inventory:part", name: "minifig_count", display_label: "Minifigs", type: "number", aggregate: "per_unit", position: 6, help: "How many minifigures come with the {{noun}}." },
            { entity_kind: "inventory:part", name: "instructions_url", display_label: "Instructions", type: "url", position: 7, renderer: "url-link", help: "Link to the build instructions (a PDF or Rebrickable page)." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By theme", view_type: "table", pinned: true, config: { group_by: "theme", visible_fields: ["title", "set_number", "theme", "year", "piece_count", "lifecycle"] } },
          ],
        },
      ],
      features: [
        {
          key: "bricks",
          name: "Bricks & bins",
          question: "Track individual bricks in bins too?",
          description: "A separate 'Bricks' table for loose parts: each brick by shape (part category) and colour, filed into a bin. This is where a disassembled set's parts land.",
          default: true,
          next_steps: [
            { label: "Open your Bricks table", module: "inventory", path: "/instances/bricks", hint: "Loose parts by shape + colour, filed into bins." },
          ],
          provides_instances: [
            {
              module: "inventory",
              instance_name: "bricks",
              nav_group: { key: "lego", label: "LEGO" },
              display_name: "Bricks",
              glyph: "🧱",
              item_noun: "brick",
              qty_unit: "each",
              field_defs: [
                { entity_kind: "inventory:part", name: "part_num", display_label: "Part number", type: "text", position: 2, help: "The Rebrickable/Lego element id (e.g. 3005 for a 1x1 brick)." },
                { entity_kind: "inventory:part", name: "color", display_label: "Colour", type: "text", position: 3, renderer: "color-hex", help: "The brick's colour. Pick a hex/colour for the swatch." },
                { entity_kind: "inventory:part", name: "color_id", display_label: "Colour id", type: "text", position: 4, help: "The Rebrickable colour id (set automatically when parts come from a disassemble)." },
                { entity_kind: "inventory:part", name: "condition", display_label: "Condition", type: "text", position: 5, learns: false, choices: ["new", "used", "damaged"], help: "The state of the brick." },
              ],
              field_overrides: [
                { entity_kind: "inventory:part", name: "category", display_label: "Part category" },
                { entity_kind: "inventory:part", name: "warranty", hidden: true },
                { entity_kind: "inventory:part", name: "min_qty", hidden: true },
                { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
                { entity_kind: "inventory:part", name: "serial_number", hidden: true },
                { entity_kind: "inventory:part", name: "model_number", hidden: true },
              ],
              saved_views: [
                { entity_kind: "inventory:part", name: "By part category", view_type: "table", pinned: true, config: { group_by: "category_name", visible_fields: ["title", "category", "color", "location", "qty"] } },
              ],
            },
          ],
        },
        {
          key: "rebrickable",
          name: "Rebrickable catalog",
          question: "Link to the Rebrickable catalog?",
          description: "Installs the Rebrickable reference catalogs (themes, part categories, colours, parts, sets, minifigs) so your sets and bricks match real data, and a set's bill of materials powers Disassemble. Import the rows in one tap from the catalog page.",
          default: true,
          requires: [{ module: "core-catalogs" }],
          next_steps: [
            { label: "Import Rebrickable data", module: "core-catalogs", path: "/configuration/catalogs", hint: "One tap pulls the catalog rows from Rebrickable." },
          ],
          catalogs: [
            { external_id: "rebrickable-themes", name: "Rebrickable themes", description: "Lego themes. Star Wars, City, Technic, etc.", source_url: "https://cdn.rebrickable.com/media/downloads/themes.csv.gz", puller_id: "rebrickable", schema: { id_column: "id", title_column: "name", bindable_to_kinds: [], semantic_type: "lego.theme" } },
            { external_id: "rebrickable-part-categories", name: "Rebrickable part categories", description: "Part categories: bricks, plates, slopes, tiles, wedges, etc. The bin taxonomy.", source_url: "https://cdn.rebrickable.com/media/downloads/part_categories.csv.gz", puller_id: "rebrickable", schema: { id_column: "id", title_column: "name", bindable_to_kinds: [], semantic_type: "lego.part-category" } },
            { external_id: "rebrickable-colors", name: "Rebrickable colors", description: "Every Lego colour, with a swatch.", source_url: "https://cdn.rebrickable.com/media/downloads/colors.csv.gz", puller_id: "rebrickable", schema: { id_column: "id", title_column: "name", hero_field: "rgb", hero_renderer: "color-hex", field_renderers: { is_trans: "boolean" }, field_labels: { is_trans: "Transparent" }, bindable_to_kinds: [], semantic_type: "lego.color" } },
            { external_id: "rebrickable-parts", name: "Rebrickable parts", description: "Individual Lego parts. Match a brick to identify it.", source_url: "https://cdn.rebrickable.com/media/downloads/parts.csv.gz", puller_id: "rebrickable", schema: { id_column: "part_num", title_column: "name", image_column: "img_url", field_labels: { part_num: "Part number", part_cat_id: "Category" }, field_map: { external_id: "part_num" }, bindable_to_kinds: ["inventory:part"], semantic_type: "lego.part" } },
            { external_id: "rebrickable-sets", name: "Rebrickable sets", description: "Lego sets. Match a set to pull its number, theme, year and pieces.", source_url: "https://cdn.rebrickable.com/media/downloads/sets.csv.gz", puller_id: "rebrickable", schema: { id_column: "set_num", title_column: "name", image_column: "img_url", field_renderers: { year: "year" }, field_labels: { set_num: "Set number", theme_id: "Theme", num_parts: "Pieces", year: "Year" }, field_map: { external_id: "set_number", category: "theme", year: "year", num_parts: "piece_count" }, bindable_to_kinds: ["inventory:part"], semantic_type: "lego.set" } },
            { external_id: "rebrickable-minifigs", name: "Rebrickable minifigs", description: "Minifigure catalog.", source_url: "https://cdn.rebrickable.com/media/downloads/minifigs.csv.gz", puller_id: "rebrickable", schema: { id_column: "fig_num", title_column: "name", image_column: "img_url", field_labels: { fig_num: "Figure number", num_parts: "Pieces" }, bindable_to_kinds: ["inventory:part"], semantic_type: "lego.minifig" } },
            { external_id: "rebrickable-inventory-parts", name: "Rebrickable set inventories", description: "The set bill of materials, which parts each set contains. Powers Disassemble. Large (~5M rows); import when you need it.", source_url: "https://cdn.rebrickable.com/media/downloads/inventory_parts.csv.gz", puller_id: "rebrickable", schema: { id_column: "row_id", title_column: "part_num", image_column: "img_url", field_renderers: { is_spare: "boolean" }, field_labels: { set_num: "Set number", part_num: "Part number", color_id: "Colour" }, exclude_from_global_search: true, bindable_to_kinds: [], semantic_type: "lego.bom" } },
          ],
        },
        {
          key: "disassemble",
          name: "BrickLink",
          kind: "integration",
          question: "Sets works with BrickLink. Turn it on?",
          description: "Bring in wanted lists and orders, see which parts you have, and disassemble a built set into bricks using the Rebrickable catalog. Available under your services, not as another sidebar app.",
          default: false,
          requires: [{ module: "bricklink-connector" }],
          next_steps: [
            { label: "Open a built set to disassemble it", module: "inventory", path: "/instances/sets", hint: "Open a set, then use Disassemble: its parts land in Bricks and the planner opens." },
          ],
        },
        {
          key: "labels",
          name: "Label printing",
          question: "Print QR labels for these?",
          description: "Adds the Labels module + a one-tap print action on each set or brick.",
          default: false,
          requires: [{ module: "labels" }],
          wires: [
            {
              source_kind: "inventory:part",
              action_id: "labels:print",
              trigger_type: "user-invoked",
              template:
                'LEGO {{theme | default: "misc"}} #{{set_number | default: "---"}} • {{name}} ({{year | default: "???"}})',
            },
          ],
        },
        {
          key: "scan",
          name: "Scan to add",
          question: "Add sets or bricks by scanning a barcode or box?",
          description: "Snap a set box barcode or a parts bag to stock Lego fast.",
          default: false,
          requires: [{ module: "core-scan" }],
        },
      ],
    },
  },
  {
    glyph: "🛠️",
    blurb:
      "Vintage hand tool collection: model, era, finish, condition. Prints labels with model + era so you can find them across a workshop.",
    manifest: {
      id: "cobblr.community.vintage-tools",
      base_kind_fields_reason: "Adds maker, model, era, finish and provenance to hand tools already kept in plain Inventory; written before instances existed, for a collector whose tools are their stock.",
      catalog: "disabled",
      version: "0.1.0",
      name: "Vintage Tools",
      description: "Custom fields + label wires for vintage hand tools.",
      author: "Cobblr community",
      requires: [{ module: "inventory" }],
      features: [
        {
          key: "labels",
          name: "Label printing",
          question: "Print QR labels for these?",
          description: "Adds the Labels module + a one-tap print action on each item.",
          requires: [{ module: "labels" }],
          wires: [
        {
          source_kind: "inventory:part",
          action_id: "labels:print",
          trigger_type: "user-invoked",
          template: '{{maker | default: "—"}} {{model | default: "?"}} · {{era | default: "??"}} · {{name}}',
        },
          ],
        },
      ],
      field_defs: [
        { entity_kind: "inventory:part", name: "maker", display_label: "Maker", type: "text", position: 1 },
        { entity_kind: "inventory:part", name: "model", display_label: "Model", type: "text", position: 2 },
        { entity_kind: "inventory:part", name: "era", display_label: "Era", type: "text", position: 3 },
        { entity_kind: "inventory:part", name: "finish", display_label: "Finish", type: "text", position: 4 },
        { entity_kind: "inventory:part", name: "provenance", display_label: "Provenance", type: "text", position: 5 },
      ],
    },
  },
  {
    glyph: "🎛️",
    blurb:
      "3D printer parts: track voltage, datasheet URL, footprint, and a print-label template tuned for narrow bin labels. Uses the native `manufacturer` field.",
    manifest: {
      id: "cobblr.community.printer-parts",
      base_kind_fields_reason: "Adds voltage, footprint and datasheet to the printer parts already kept in plain Inventory; a drawer skin on the workshop's own stock, not a table of its own, written before instances existed.",
      released_at: "2026-06-20",
      changelog: "First catalogued release: the printer-parts drawer skin on inventory.",
      catalog: "extended",
      version: "0.2.0",
      name: "3D Printer Parts",
      description:
        "Datasheet-aware part fields + a narrow-bin label template. Manufacturer is a native inventory:part field; this bundle adds the electronics-specific extras.",
      author: "Cobblr community",
      requires: [{ module: "inventory" }],
      features: [
        {
          key: "labels",
          name: "Label printing",
          question: "Print QR labels for these?",
          description: "Adds the Labels module + a one-tap print action on each item.",
          requires: [{ module: "labels" }],
          wires: [
        {
          source_kind: "inventory:part",
          action_id: "labels:print",
          trigger_type: "user-invoked",
          template: '{{name}}\n{{manufacturer | default: ""}} {{voltage | default: ""}}',
        },
          ],
        },
      ],
      field_defs: [
        { entity_kind: "inventory:part", name: "voltage", display_label: "Voltage", type: "text", position: 1 },
        { entity_kind: "inventory:part", name: "datasheet_url", display_label: "Datasheet URL", type: "url", position: 2 },
        { entity_kind: "inventory:part", name: "footprint", display_label: "Footprint / mount", type: "text", position: 3 },
      ],
    },
  },
  {
    glyph: "🌱",
    blurb:
      "Garden tracker: plants as assets with species, sun exposure, planted date, and a repeating watering schedule that the recurrence scanner picks up automatically.",
    manifest: {
      id: "cobblr.community.garden",
      base_kind_fields_reason: "Adds species, planting date, sun and a watering schedule to plants kept as plain Assets; written before instances existed, and a plant is an asset the workspace already has.",
      released_at: "2026-07-02",
      changelog: "First catalogued release: plants as assets with species, sun exposure, and a repeating watering schedule.",
      catalog: "extended",
      version: "0.1.1",
      name: "Garden",
      description:
        "Custom assets:asset fields for tracking plants: species, planted date, watering schedule, sun exposure.",
      author: "Cobblr community",
      requires: [{ module: "assets" }],
      wires: [],
      field_defs: [
        { entity_kind: "assets:asset", name: "species", display_label: "Species", type: "text", position: 1 },
        { entity_kind: "assets:asset", name: "planted_at", display_label: "Planted", type: "date", position: 2 },
        { entity_kind: "assets:asset", name: "water_rrule", display_label: "Watering schedule", type: "text", position: 3 },
        { entity_kind: "assets:asset", name: "sun", display_label: "Sun exposure", type: "text", position: 4 },
      ],
    },
  },
  {
    glyph: "💻",
    blurb:
      "Every computer in the house on its own shelf: what is in it, who uses it, and when the warranty runs out.",
    manifest: {
      id: "cobblr.community.computers",
      released_at: "2026-10-02",
      changelog: "A computer's Contents are called Parts: install what it is built from, and rename the word if you call them something else.",
      version: "0.2.3",
      releases: [
        { version: "0.2.3", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." },
        { version: "0.2.2", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.2.1", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        { version: "0.2.0", released_at: "2026-10-02", notes: "A computer's Contents are called Parts: install what it is built from, and rename the word if you call them something else." },
      ],
      name: "Computers",
      description:
        "Computers as their own top-level table rather than machines: CPU, memory, storage and OS beside the maker, model, serial and warranty Assets already keeps. Scans of a laptop land here.",
      author: "Cobblr community",
      requires: [{ module: "assets" }],
      // ASSETS, not Machines. A laptop is a thing you own one of and identify by
      // its serial, which is Assets' own definition ("things you own that aren't
      // fungible stock and aren't machines"). Machines calls itself "the base
      // layer" for machines you operate, so the identify read a laptop as a
      // computing device and filed it there; with a table that says computer, it
      // has somewhere truer to go (the operator, 2026-08-31).
      provides_instances: [
        {
          module: "assets",
          instance_name: "computers",
          display_name: "Computers",
          glyph: "💻",
          item_noun: "computer",
          contents_label: "Parts",
          qty_unit: "each",
          // WHOLE computers only. A monitor, a keyboard or a graphics card is a
          // part or an accessory, and pulling those in would make this table the
          // dumping ground for anything with a chip in it.
          scan_keywords: [
            "laptop",
            "notebook",
            "macbook",
            "chromebook",
            "ultrabook",
            "desktop pc",
            "imac",
            "mac mini",
            "mac studio",
            "workstation",
            "thinkpad",
            "all-in-one pc",
            "mini pc",
            "computer",
          ],
          // Assets already carries manufacturer, model, serial_number,
          // purchased_at and warranty_until natively, so these are only what a
          // computer ADDS. Duplicating the native ones would give every machine
          // two boxes for the same fact.
          field_defs: [
            {
              entity_kind: "assets:asset",
              name: "form_factor",
              display_label: "Form",
              type: "text",
              learns: true, choices: ["Laptop", "Desktop", "All-in-one", "Mini PC", "Workstation", "Server", "Tablet"],
              field_role: "category",
              position: 1,
              help: "What shape of computer. Your list is grouped by this.",
            },
            {
              entity_kind: "assets:asset",
              name: "cpu",
              display_label: "CPU",
              type: "text",
              position: 2,
              help: "The processor, as it is written on the spec sheet.",
            },
            {
              entity_kind: "assets:asset",
              name: "gpu",
              display_label: "Graphics",
              type: "text",
              position: 3,
              help: "Discrete graphics, when there are any.",
            },
            { entity_kind: "assets:asset", name: "ram_gb", display_label: "Memory", type: "number", aggregate: "none", unit: "GB", position: 4 },
            { entity_kind: "assets:asset", name: "storage_gb", display_label: "Storage", type: "number", aggregate: "none", unit: "GB", position: 5 },
            {
              entity_kind: "assets:asset",
              name: "operating_system",
              display_label: "OS",
              type: "text",
              learns: true, choices: ["Windows", "macOS", "Linux", "ChromeOS", "Other"],
              position: 6,
            },
            {
              entity_kind: "assets:asset",
              name: "used_by",
              display_label: "Used by",
              type: "text",
              field_role: "assignee",
              position: 7,
              help: "Whose machine this is, when more than one person uses them.",
            },
          ],
          saved_views: [
            {
              entity_kind: "assets:asset",
              name: "By form",
              view_type: "table",
              pinned: true,
              config: {
                visible_fields: ["name", "form_factor", "cpu", "ram_gb", "storage_gb", "used_by", "warranty_until"],
                group_by: "form_factor",
              },
            },
          ],
        },
      ],
    },
  },
  {
    glyph: "🔧",
    blurb:
      "Sockets, ratchets and wrenches by size and drive, so a drawer of them reads at a glance and a 10 mm is never a 13 mm.",
    manifest: {
      id: "cobblr.community.hand-tools",
      released_at: "2026-10-02",
      changelog: "Hand tools as their own table: each one's size and drive as real measurements and what kind of tool it is, filled from its name.",
      version: "0.1.3",
      releases: [
        { version: "0.1.3", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." },
        {
          version: "0.1.0",
          released_at: "2026-10-02",
          notes: "Hand tools as their own table: each one's size and drive as real measurements and what kind of tool it is, filled from its name.",
        },
      ],
      name: "Hand Tools",
      description:
        "Sockets, ratchets, wrenches and drivers as their own table, with each one's size and drive kept as measurements (10 mm, 3/8 in) rather than words, and its kind of tool. A name like \"10 mm deep socket, 3/8 in drive\" fills all three.",
      author: "Cobblr community",
      requires: [{ module: "inventory" }, { module: "core-scan" }],
      // INVENTORY: a drawer can hold two of the same socket, and a socket is
      // counted, not identified by a serial. The sizes are measurements so a
      // drawer can be grouped by drive and sorted by size, which text cannot.
      provides_instances: [
        {
          module: "inventory",
          instance_name: "hand-tools",
          display_name: "Hand Tools",
          glyph: "🔧",
          item_noun: "hand tool",
          qty_unit: "each",
          faces: { stock: true },
          scan_keywords: ["socket", "deep socket", "ratchet", "wrench", "spanner", "screwdriver", "hex key", "allen key", "breaker bar", "torque wrench", "nut driver"],
          wires: [
            {
              source_kind: "hand-tools:item",
              action_id: "core-scan:fill-known",
              says: "A new tool fills its empty size, drive and kind from its name.",
              trigger_type: "event",
              trigger_event: "inventory.part.created",
            },
            {
              source_kind: "hand-tools:item",
              action_id: "core-scan:fill-known",
              says: "Renaming a tool fills its size, drive and kind if they are still empty.",
              trigger_type: "event",
              trigger_event: "inventory.part.updated",
            },
          ],
          field_defs: [
            {
              entity_kind: "inventory:part",
              name: "tool_type",
              display_label: "Type",
              type: "text",
              learns: true,
              choices: ["Socket", "Deep socket", "Ratchet", "Extension", "Wrench", "Driver"],
              field_role: "category",
              position: 1,
              help: "What kind of tool. Your list is grouped by this, and a name that says it fills it.",
            },
            {
              entity_kind: "inventory:part",
              name: "size",
              display_label: "Size",
              type: "measure",
              position: 2,
              help: "The size it fits: 10 mm, 5/8 in. Read from the name when the name says it.",
            },
            {
              entity_kind: "inventory:part",
              name: "drive",
              display_label: "Drive",
              type: "measure",
              unit: "in",
              position: 3,
              help: "The square drive it takes or turns: 1/4, 3/8 or 1/2 in. A plan of a drawer can group its tools by this.",
            },
          ],
          saved_views: [
            {
              entity_kind: "inventory:part",
              name: "By type",
              view_type: "table",
              pinned: true,
              config: {
                visible_fields: ["name", "tool_type", "size", "drive", "qty", "location_name"],
                group_by: "tool_type",
              },
            },
          ],
        },
      ],
    },
  },
  {
    glyph: "📚",
    blurb:
      "Personal library: author, ISBN, year, read-status, on its own shelf that opens as a cover wall. Print spine labels with one wire.",
    manifest: {
      id: "cobblr.community.bookshelf",
      released_at: "2026-06-28",
      changelog: "Call them books or titles: pick the word when you install, or change it later in the table's settings, and every label says it. Earlier: The shelf opens on its covers rather than the table, and remembers the view you pick. A book is not stock: the shelf no longer offers Use one, Used up or a reorder point, and the parts-category picker is gone from the book form. An ISBN scan fills author, year and ISBN, and a book you already have is offered instead of a second copy.",
      version: "0.3.3",
      releases: [{ version: "0.3.3", released_at: "2026-11-17", notes: "Add a book asks what a book has: no quantity or unit to fill in, and the publisher where Brand was. Existing shelves keep what they have chosen." }, { version: "0.3.2", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.3.1", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Bookshelf",
      description:
        "Your books as their own shelf: author + ISBN + year + read status, on a lean catalog that opens as a cover wall. Spine-label wire bundled.",
      author: "Cobblr community",
      requires: [{ module: "inventory" }],
      features: [
        {
          key: "labels",
          name: "Label printing",
          question: "Print QR labels for these?",
          description: "Adds the Labels module + a one-tap print action on each item.",
          requires: [{ module: "labels" }],
          wires: [
            {
              source_kind: "bookshelf:item",
              action_id: "labels:print",
              trigger_type: "user-invoked",
              template:
                '{{author | default: "Unknown"}}\n{{name}}\n{{year | default: "?"}}',
            },
          ],
        },
      ],
      // Books live on their OWN shelf, not in the workspace's inventory. The
      // default inventory instance is always stock (it IS your inventory), so a
      // bookshelf built on it could never show the lean catalog face — it wore
      // qty/cost/warranty. Its own instance discloses lean (qty_unit "each", no
      // stock signal) and opens on the cover wall. See one-record-substrate.md.
      provides_instances: [
        {
          module: "inventory",
          instance_name: "bookshelf",
          display_name: "Bookshelf",
          glyph: "📚",
          item_noun: "book",
          // Book or title: the person's word for one thing on the shelf (#3650).
          noun: { of: "item", singular: "book", plural: "books", alternatives: [{ singular: "title", plural: "titles" }] },
          qty_unit: "each",
          // A shelf is a catalog of unique things. Saying so here is what keeps
          // a book from wearing Use one, Used up and a reorder point the moment
          // one arrives with qty 1 (every create sends that), and it outranks
          // the data latch on shelves already installed. The person can still
          // turn a face on in Presentation; the bundle only says the default.
          faces: { stock: false, perishable: false },
          // Parts categories (Components, Materials, Tools) are the
          // workspace's, not a book's; hide the picker rather than seed book
          // categories into a list every other collection shares. The same for
          // the parts words of the first form: nobody counts a book or gives it
          // a unit, and the maker of a book is its publisher.
          field_overrides: [
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "qty", hidden: true },
            { entity_kind: "inventory:part", name: "unit", hidden: true },
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Publisher" },
          ],
          field_defs: [
            // Roles, not names: the ISBN scan decodes { title, author, year, isbn }
            // and the fill lands by decode_role; the identifier role is what lets
            // "you already have" and the duplicate finder see this book by its
            // ISBN. Without them a scanned ISBN made a second, blank Hobbit.
            { entity_kind: "bookshelf:item", name: "author", display_label: "Author", type: "text", position: 1, decode_role: "decode:author" },
            { entity_kind: "bookshelf:item", name: "isbn", display_label: "ISBN", type: "text", position: 2, decode_role: "identifier:isbn", field_role: "identifier" },
            { entity_kind: "bookshelf:item", name: "year", display_label: "Year", type: "number", aggregate: "none", position: 3, decode_role: "decode:year" },
            { entity_kind: "bookshelf:item", name: "read_status", display_label: "Status", type: "text", learns: false, choices: ["To read", "Reading", "Read", "Abandoned"], position: 4 },
            { entity_kind: "bookshelf:item", name: "rating", display_label: "Rating (1-5)", type: "number", aggregate: "none", position: 5 },
          ],
          saved_views: [
            {
              entity_kind: "bookshelf:item",
              name: "Covers",
              view_type: "gallery",
              pinned: true,
              // The shelf opens on its covers, not the table: what a bookshelf
              // looks like is the first thing a visitor should see.
              is_default: true,
              config: { image_field: "image_path", caption_field: "author" },
            },
            {
              entity_kind: "bookshelf:item",
              name: "By status",
              view_type: "table",
              config: { visible_fields: ["title", "author", "year", "read_status", "rating"], group_by: "read_status" },
            },
          ],
        },
      ],
    },
  },
  {
    glyph: "📖",
    blurb:
      "Lending library: the shelf you lend FROM: count copies, see who has one and when it's due back.",
    manifest: {
      id: "cobblr.community.lending-library",
      released_at: "2026-06-28",
      changelog: "Says up front that it tracks stock, so counts and Use one or Used up are there from the first item rather than after one is counted. Earlier: An ISBN scan fills author, year and ISBN, and a title you already have is offered instead of a second copy.",
      catalog: "extended",
      version: "0.1.5",
      releases: [{ version: "0.1.5", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.1.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Lending Library",
      description:
        "A shelf you lend from: each title carries its copies, and lending one out reserves it against a borrower until it comes back.",
      author: "Cobblr community",
      requires: [{ module: "inventory" }],
      features: [
        {
          key: "labels",
          name: "Label printing",
          question: "Print QR labels for these?",
          description: "Adds the Labels module + a one-tap print action, so a copy can be scanned in and out.",
          requires: [{ module: "labels" }],
          wires: [
            {
              source_kind: "lending-library:item",
              action_id: "labels:print",
              trigger_type: "user-invoked",
              template: '{{author | default: "Unknown"}}\n{{name}}',
            },
          ],
        },
      ],
      // The deplete-and-lend twin of Bookshelf. Bookshelf is a CATALOG — one row
      // per title, no quantities — so it discloses lean. A lending library is the
      // same shelf with stock character: you hold COPIES and they go out and come
      // back. It says so the generic way, by declaring a measured unit ("copy",
      // not "each"), which is the signal that opens the stock face — quantities,
      // and the allocations panel that IS the lending. Nothing here is bespoke
      // lending code; it's inventory's own reserve/return seen through a library's
      // words. See one-record-substrate.md.
      provides_instances: [
        {
          module: "inventory",
          instance_name: "lending-library",
          faces: { stock: true },
          display_name: "Lending Library",
          glyph: "📖",
          item_noun: "book",
          qty_unit: "copy",
          field_defs: [
            { entity_kind: "lending-library:item", name: "author", display_label: "Author", type: "text", position: 1, decode_role: "decode:author" },
            { entity_kind: "lending-library:item", name: "isbn", display_label: "ISBN", type: "text", position: 2, decode_role: "identifier:isbn", field_role: "identifier" },
            { entity_kind: "lending-library:item", name: "year", display_label: "Year", type: "number", aggregate: "none", position: 3, decode_role: "decode:year" },
            // Choices are not decoration: they are the fingerprint the HEURISTIC
            // (no-AI) scan router matches a capture against, so this shelf is
            // reachable on a workspace with AI off. lint:bundle-quality enforces
            // that every instance carries choices or scan_keywords for exactly
            // that reason. Format also happens to be what you want to know
            // before you lend one out.
            { entity_kind: "lending-library:item", name: "format", display_label: "Format", type: "text", learns: true, choices: ["Hardback", "Paperback", "Large print", "Audiobook"], position: 4 },
          ],
          saved_views: [
            { entity_kind: "lending-library:item", name: "Shelf", view_type: "gallery", pinned: true, config: { image_field: "image_path", caption_field: "author" } },
            { entity_kind: "lending-library:item", name: "Out on loan", view_type: "table", config: { visible_fields: ["title", "author", "qty", "available_qty"] } },
          ],
        },
      ],
    },
  },
  {
    glyph: "🔧",
    blurb:
      "Tool library: lend tools out and take them back. Adds condition, deposit and category to machines; who has one and when it is due is the loan on the tool. Pair with the labels module to print barcoded check-out tags.",
    manifest: {
      id: "cobblr.community.tool-library",
      base_kind_fields_reason: "Adds condition, deposit and category fields to the machines already kept as Machines; who has a tool and until when is the platform loan (Lend... on the tool), not a field of its own.",
      catalog: "disabled",
      version: "0.2.0",
      releases: [{ version: "0.2.0", released_at: "2026-10-27", notes: "Who has a tool and when it is due back is the loan you make with Lend on the tool, so the Borrower and Due back fields are gone from new installs. A workspace where nobody typed into them has them hidden; one that did keeps them as they were." }, { version: "0.1.2", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }],
      name: "Tool Library",
      description:
        "Lend your tools out: who has one, when it is due back and its condition. Condition, deposit and category fields on your machines; lending itself is Lend... on the tool.",
      author: "Cobblr community",
      requires: [{ module: "machines" }],
      wires: [],
      field_defs: [
        { entity_kind: "machines:machine", name: "condition", display_label: "Condition (1-5)", type: "number", aggregate: "none", position: 1 },
        { entity_kind: "machines:machine", name: "deposit_paid", display_label: "Deposit paid?", type: "text", position: 2 },
        { entity_kind: "machines:machine", name: "tool_category", display_label: "Category", type: "text", position: 3 },
      ],
    },
  },
  // ── Lens specialisations ──────────────────────────────────────────
  //
  // These were Pillar-E specialisation MODULES before — pure field-
  // def packages with `dependencies: ["machines"]` that drove the
  // lens-popover nav. They had no schema, no api, no resolvers, no
  // events. The principle "every feature is a user-enableable module
  // — nothing hardcoded" reads better when even these very domain-
  // specific things are bundles a builder turns on.
  //
  // Mods on your printers, and the parts each uses: a collection plus two
  // declared links, nothing mod-specific in code (#3875). A mod is "installed
  // on" a printer (any machine) and "uses part" a part (any inventory part);
  // both show on the printer and the part as "has installed" / "used by".
  {
    glyph: "🔧",
    blurb:
      "The mods on your printers and the parts each one uses. Link a mod to the printer it is on and to its parts, and both show it.",
    manifest: {
      id: "cobblr.community.printer-mods",
      version: "0.1.1",
      releases: [{ version: "0.1.1", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Printer mods",
      description:
        "A Printer mods table: each upgrade or change you make to a printer, linked to the printer it is installed on and to the parts it uses. The printer lists what it has installed and each part what uses it.",
      author: "Cobblr community",
      released_at: "2026-09-28",
      changelog: "First release: a Printer mods table; each mod links to the printer it is installed on and the parts it uses, and both show the link.",
      requires: [{ module: "records" }],
      provides_instances: [
        {
          module: "records",
          instance_name: "printer-mods",
          display_name: "Printer mods",
          item_noun: "mod",
          glyph: "🔧",
          hint: "upgrades and changes to your printers, and the parts they use",
          links: [
            { kind: "installed-on", label: "installed on", inverse: "has installed", to: ["machines:machine"] },
            { kind: "uses-part", label: "uses part", inverse: "used by", to: ["inventory:part"] },
          ],
          field_defs: [
            {
              entity_kind: "records:record",
              name: "mod_status",
              display_label: "Status",
              type: "text",
              position: 1,
              learns: false, choices: ["Planned", "Ordered", "Installed", "Removed"],
            },
            {
              entity_kind: "records:record",
              name: "mod_source",
              display_label: "Source",
              type: "url",
              position: 2,
              help: "Where the design or instructions are: a model page, a forum thread.",
            },
          ],
        },
      ],
    },
  },
  // Machine specialisations are `provides_instances` of the multi-instance
  // `machines` module — a named top-level collection (3D Printers) whose items
  // are still `machines:machine` rows, so digifab / fleet / maintenance keep
  // working. (Was a `provides_lens` — a filtered view of the shared table —
  // which couldn't cleanly be its own top-level thing.)
  {
    glyph: "🖨️",
    blurb:
      "Track your 3D printers: hotend, extruder, board, firmware, bed size, local IP. Its own tab; still part of your machines (prints, fleet, maintenance).",
    manifest: {
      id: "cobblr.community.3d-printers",
      version: "0.5.1",
      name: "3D Printers",
      description:
        "A 3D Printers tracker: your printers with hotend, extruder, board, firmware, bed size, and local IP. It's a named view of your machines, so each printer still drives prints, fleet status, and maintenance.",
      author: "Cobblr community",
      // 0.3.5: a printer added by its name alone names this list (#5065).
      // 0.3.6: bed size is a model fact, the fitted parts are the unit's (#6013).
      // 0.4.0: the optional Changes list (#10141).
      // 0.5.0: a Models table beside the printers (#9879).
      // 0.5.1: Models can save a page from its link (#9880).
      ...withRelease(withRelease(withRelease(withRelease(
        withRelease(machineBundleRelease("0.3.4", "3d-printers", "3D Printers", "hotend, extruder, mainboard, firmware, bed size, local IP"), {
          version: "0.3.5",
          released_at: "2026-10-06",
          notes: "A printer added by name alone (a Bambu Lab P1P, a Prusa MK4) is recognised as a 3D printer and lands in 3D Printers, from its maker and model.",
        }),
        { version: "0.3.6", released_at: "2026-10-12", notes: "A printer's bed size is a fact about its model: once one printer of a model has it, every printer of that model waiting in your inbox gets it too. What was fitted to one printer (its hotend, extruder, mainboard, firmware) stays with that printer." },
      ), { version: "0.4.0", released_at: "2026-12-24", notes: "Turn on Changes for a dated list of what changed on each printer (firmware, configuration, parts fitted and removed), newest first on the printer's page. A new version a printer reports is written there by itself." }),
        { version: "0.5.0", released_at: "2026-12-25", notes: "Keep your 3D model files and their docs in a Models table, linked to your projects: drop a downloaded model zip and it becomes one model, with its 3MF, instructions and photos, named and credited from the 3MF." }),
        { version: "0.5.1", released_at: "2026-12-25", notes: "Models: Save from a link. Paste a model page address and keep it as a model with its name, credit, license, pictures and link; for MakerWorld, Printables, Thingiverse, Cults and Thangs it shows how to download the files by hand." }),
      requires: [{ module: "machines" }],
      features: [
        connectMachinesFeature("3d-printers"),
        PRINTER_CHANGES,
        {
          key: "models",
          name: "Models",
          question: "Want to keep your 3D model files and their docs here too?",
          description:
            "A 'Models' table (a projects instance): each model with its 3MF, STL or STEP parts, its instructions PDF and photos, its designer, source, license and link, and the filament it needs checked against your stash. Drop a downloaded model zip and it becomes one model, named and credited from its 3MF. Keep a MakerWorld model straight from a print you did on a Bambu.",
          default: false,
          requires: [{ module: "projects" }],
          next_steps: [
            { label: "Open your Models", module: "projects", path: "/instances/models", hint: "Import a downloaded model zip; it becomes one model with all its files." },
          ],
          provides_instances: [
            {
              module: "projects",
              instance_name: "models",
              display_name: "Models",
              glyph: "🧊",
              item_noun: "model",
              // One dropped zip is one model; its 3D files are the model, its
              // PDF the instructions, its pictures the photos
              // (platform/instance-file-intake.ts, group "zip").
              file_intake: {
                accept: ["model/3mf", "model/stl", "model/step", "model/obj"],
                role: "model",
                group: "zip",
                companions: [
                  { role: "instructions", accept: ["application/pdf"] },
                  { role: "photo", accept: ["image/*"] },
                ],
                folder: "Models",
                folder_field: "model_category",
                ask: ["model_source"],
                label: "Import models",
                // Save from a link: paste a page address; a plain request
                // reads its name, designer, license and pictures, and the
                // files the page itself links to. A site that answers an automated reader
                // with a refusal (and whose terms nobody here has read) is
                // never fetched for files: `never`, with
                // the guide for downloading by hand and dropping the zip.
                from_link: {
                  label: "Save from a link",
                  fields: { designer: "designer", license: "license", url: "model_url", site: "model_source", description: "description" },
                  sites: [
                    {
                      host: "makerworld.com",
                      files: "never",
                      reason: "MakerWorld gives its files to people in a browser, so Cobblr saves the name, pictures and link and leaves the files to you.",
                      guide: {
                        title: "Getting a model out of MakerWorld",
                        steps: [
                          "Open the model on MakerWorld, signed in.",
                          "Choose Download and pick the 3MF (or the whole model zip).",
                          "Drop the downloaded zip on Import models here. It joins this model's record when its files match, or makes the model if it is new.",
                        ],
                      },
                    },
                    {
                      host: "printables.com",
                      files: "never",
                      reason: "Printables gives its files to people in a browser, so Cobblr saves the name, pictures and link and leaves the files to you.",
                      guide: {
                        title: "Getting a model out of Printables",
                        steps: [
                          "Open the model on Printables.",
                          "Open its Files tab and choose Download all (a zip), or pick the 3MF.",
                          "Drop the downloaded zip on Import models here. It joins this model's record when its files match, or makes the model if it is new.",
                        ],
                      },
                    },
                    {
                      host: "thingiverse.com",
                      files: "never",
                      reason: "Thingiverse gives its files to people in a browser, so Cobblr saves the name, pictures and link and leaves the files to you.",
                      guide: {
                        title: "Getting a model out of Thingiverse",
                        steps: [
                          "Open the thing on Thingiverse.",
                          "Open its Thing Files tab and choose Download all files (a zip).",
                          "Drop the downloaded zip on Import models here. It joins this model's record when its files match, or makes the model if it is new.",
                        ],
                      },
                    },
                    {
                      host: "cults3d.com",
                      files: "never",
                      reason: "Cults gives its files to people in a browser, so Cobblr saves the name, pictures and link and leaves the files to you.",
                      guide: {
                        title: "Getting a model out of Cults",
                        steps: [
                          "Open the model on Cults.",
                          "Choose Download (free models) or buy it, then download the files.",
                          "Drop the downloaded zip on Import models here. It joins this model's record when its files match, or makes the model if it is new.",
                        ],
                      },
                    },
                    {
                      host: "thangs.com",
                      files: "never",
                      reason: "Thangs gives its files to people in a browser, so Cobblr saves the name, pictures and link and leaves the files to you.",
                      guide: {
                        title: "Getting a model out of Thangs",
                        steps: [
                          "Open the model on Thangs.",
                          "Choose Download and pick the model's zip or 3MF.",
                          "Drop the downloaded zip on Import models here. It joins this model's record when its files match, or makes the model if it is new.",
                        ],
                      },
                    },
                  ],
                },
              },
              field_defs: [
                { entity_kind: "projects:project", name: "model_url", display_label: "Model link", type: "url", position: 1, renderer: "url-link", help: "Where the model lives online (MakerWorld, Printables, Thingiverse). The files you import are kept on the model itself." },
                { entity_kind: "projects:project", name: "model_category", display_label: "Category", type: "text", position: 2, learns: true, choices: ["Functional", "Toys", "Home", "Tools", "Printer parts", "Art"], help: "What kind of model this is. Importing a zip, a top folder named like a category fills it in." },
                { entity_kind: "projects:project", name: "designer", display_label: "Designer", type: "text", position: 3, help: "Who made the model. Read from its 3MF when it says." },
                { entity_kind: "projects:project", name: "model_source", display_label: "Source", type: "text", position: 4, learns: true, choices: ["MakerWorld", "Printables", "Thingiverse", "Thangs", "Cults", "My own", "Other"], help: "Where you got it. Asked once when you import a batch." },
                { entity_kind: "projects:project", name: "license", display_label: "License", type: "text", position: 5, learns: true, choices: ["CC BY", "CC BY-SA", "CC BY-NC", "CC BY-NC-SA", "CC0", "Standard Digital File License", "Other"], help: "What the designer lets you do with it. Read from its 3MF when it says." },
                { entity_kind: "projects:project", name: "makerworld_id", display_label: "MakerWorld model", type: "text", position: 6, help: "The MakerWorld model number. Filled in when you keep a model from a print; it is what links every later print of the same model to this one." },
              ],
              saved_views: [
                { entity_kind: "projects:project", name: "By category", view_type: "table", pinned: true, config: { group_by: "model_category", visible_fields: ["title", "model_category", "designer", "model_source", "license", "status"] } },
              ],
            },
          ],
        },
      ],
      provides_instances: [
        {
          module: "machines",
          instance_name: "3d-printers",
          service_tasks: ["Nozzle swap", "Bed level", "Belt tension", "Lubricate rails", "Clean build plate"],
          display_name: "3D Printers",
          item_noun: "3D printer",
          // Maker and model, never a maker alone: "bambu lab" would claim
          // the same maker's filament and nozzles (#5065). Multi-word, so each
          // names a printer when it appears in the name.
          scan_keywords: ["3d printer", "fdm printer", "resin printer", "bambu lab p1p", "bambu lab p1s", "bambu lab x1", "bambu lab x1c", "bambu lab x1 carbon", "bambu lab a1", "bambu lab h2d", "prusa mk3", "prusa mk3s", "prusa mk4", "prusa mk4s", "prusa mini", "prusa xl", "prusa core one", "original prusa", "creality ender", "creality cr-10", "creality k1", "creality k2", "makergear m2", "makergear m3", "makermex mm1", "voron 2.4", "voron trident", "anycubic kobra", "anycubic vyper", "elegoo neptune", "sovol sv06", "flashforge adventurer", "qidi x-plus", "snapmaker 2.0", "ultimaker s5", "lulzbot taz", "raise3d pro2"],
          glyph: "🖨️",
          field_defs: [
            {
              entity_kind: "machines:machine",
              name: "hotend",
              fact_scope: "instance",
              display_label: "Hotend",
              type: "text",
              position: 10,
              learns: true, choices: [
                "Stock",
                "E3D V6",
                "E3D Volcano",
                "E3D Revo",
                "Phaetus Dragonfly",
                "Phaetus Rapido",
                "Mosquito",
                "Bondtech CHT",
              ],
            },
            {
              entity_kind: "machines:machine",
              name: "extruder",
              fact_scope: "instance",
              display_label: "Extruder",
              type: "text",
              position: 11,
              learns: true, choices: [
                "Stock",
                "Bondtech LGX",
                "Bondtech LGX Lite",
                "Bondtech DDX",
                "BMG (clone)",
                "Titan",
                "Orbiter v2",
                "Sherpa Mini",
              ],
            },
            {
              entity_kind: "machines:machine",
              name: "board",
              fact_scope: "instance",
              display_label: "Mainboard",
              type: "text",
              position: 12,
              learns: true, choices: [
                "Stock",
                "BTT SKR Mini E3",
                "BTT SKR 1.4 Turbo",
                "BTT Octopus",
                "Duet 3 6HC",
                "Duet 3 6XD",
                "MKS Robin Nano",
              ],
            },
            {
              entity_kind: "machines:machine",
              name: "firmware",
              fact_scope: "instance",
              display_label: "Firmware",
              type: "text",
              position: 13,
              learns: true, choices: ["Stock", "Marlin", "Klipper", "RepRapFirmware", "Prusa Buddy"],
            },
            {
              entity_kind: "machines:machine",
              name: "bed_size",
              fact_scope: "model",
              display_label: "Bed size (mm)",
              type: "text",
              position: 14,
              learns: true, choices: ["180×180", "200×200", "220×220", "235×235", "250×250", "300×300", "350×350", "400×400"],
            },
            {
              entity_kind: "machines:machine",
              name: "local_ip",
              display_label: "Local IP / hostname",
              type: "text",
              position: 15,
            },
          ],
          saved_views: [
            {
              entity_kind: "machines:machine",
              name: "Printer fleet by state",
              view_type: "kanban",
              config: { group_by: "state" },
              pinned: true,
            },
          ],
        },
      ],
    },
  },
  {
    glyph: "🔥",
    blurb:
      "Track your laser cutters: tube type, wattage, bed size, cooling, focal length. Its own tab; still part of your machines (jobs, fleet, maintenance).",
    manifest: {
      id: "cobblr.community.laser-cutters",
      catalog: "extended",
      version: "0.3.5",
      name: "Laser Cutters",
      description:
        "A Laser Cutters tracker: tube type, wattage, bed size, cooling, focal length. A named view of your machines, so each cutter still drives jobs, fleet status, and maintenance.",
      author: "Cobblr community",
      ...withRelease(
        withRelease(machineBundleRelease("0.3.3", "laser-cutters", "Laser Cutters", "tube type, wattage, bed size, cooling, focal length"), { version: "0.3.4", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }),
        { version: "0.3.5", released_at: "2026-10-12", notes: "A laser cutter's bed size is a fact about its model: once one cutter of a model has it, every cutter of that model waiting in your inbox gets it too." },
      ),
      requires: [{ module: "machines" }],
      features: [connectMachinesFeature("laser-cutters")],
      provides_instances: [
        {
          module: "machines",
          instance_name: "laser-cutters",
          display_name: "Laser Cutters",
          item_noun: "laser cutter",
          glyph: "🔥",
          field_defs: [
        {
          entity_kind: "machines:machine",
          name: "tube_type",
          display_label: "Tube type",
          type: "text",
          position: 20,
          learns: false, choices: ["CO2 (sealed)", "CO2 (DC-excited)", "CO2 (RF)", "Diode", "Fiber", "Nd:YAG"],
        },
        {
          entity_kind: "machines:machine",
          name: "wattage",
          display_label: "Wattage (W)",
          type: "number", aggregate: "none", unit: "W",
          position: 21,
        },
        {
          entity_kind: "machines:machine",
          name: "bed_size_laser",
          fact_scope: "model",
          display_label: "Bed size (mm)",
          type: "text",
          position: 22,
          learns: true, choices: ["200×300", "300×400", "400×600", "500×700", "600×900", "900×1200", "1200×1600"],
        },
        {
          entity_kind: "machines:machine",
          name: "cooling_type",
          display_label: "Cooling",
          type: "text",
          position: 23,
          learns: false, choices: ["Passive", "Water (open loop)", "Water (chiller)", "Air-cooled"],
        },
        {
          entity_kind: "machines:machine",
          name: "focal_length_mm",
          display_label: "Focal length (mm)",
          type: "number", aggregate: "none", unit: "mm",
          position: 24,
            },
          ],
          saved_views: [
            {
              entity_kind: "machines:machine",
              name: "Laser fleet by state",
              view_type: "kanban",
              config: { group_by: "state" },
              pinned: true,
            },
          ],
        },
      ],
    },
  },
  {
    glyph: "⚙️",
    blurb:
      "Track your CNC machines: spindle, axes, work area, controller, coolant. Its own tab; still part of your machines (jobs, fleet, maintenance).",
    manifest: {
      id: "cobblr.community.cnc-machines",
      catalog: "extended",
      version: "0.3.4",
      name: "CNC Machines",
      description:
        "A CNC Machines tracker: spindle, axes, work area, controller, coolant. A named view of your machines, so each mill still drives jobs, fleet status, and maintenance.",
      author: "Cobblr community",
      ...withRelease(machineBundleRelease("0.3.3", "cnc-machines", "CNC Machines", "spindle, axes, work area, controller, coolant"), { version: "0.3.4", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }),
      requires: [{ module: "machines" }],
      features: [connectMachinesFeature("cnc-machines")],
      provides_instances: [
        {
          module: "machines",
          instance_name: "cnc-machines",
          display_name: "CNC Machines",
          item_noun: "CNC machine",
          glyph: "⚙️",
          field_defs: [
        {
          entity_kind: "machines:machine",
          name: "spindle",
          display_label: "Spindle",
          type: "text",
          position: 30,
          learns: true, choices: [
            "Stock",
            "Makita RT0701C router",
            "DeWalt 611 router",
            "0.8kW VFD water-cooled",
            "1.5kW VFD water-cooled",
            "2.2kW VFD water-cooled",
            "ER11 air-cooled",
            "ER20 air-cooled",
          ],
        },
        {
          entity_kind: "machines:machine",
          name: "axis_count",
          display_label: "Axes",
          type: "number", aggregate: "none",
          position: 31,
        },
        {
          entity_kind: "machines:machine",
          name: "work_area",
          display_label: "Work area (mm)",
          type: "text",
          position: 32,
          learns: true, choices: ["200×200×80", "300×300×100", "400×400×120", "600×900×150", "1200×1200×200", "1200×2400×200"],
        },
        {
          entity_kind: "machines:machine",
          name: "controller",
          display_label: "Controller",
          type: "text",
          position: 33,
          learns: true, choices: ["GRBL", "Mach3", "Mach4", "LinuxCNC", "Buildbotics", "Acorn", "Centroid", "Fanuc"],
        },
        {
          entity_kind: "machines:machine",
          name: "coolant_type",
          display_label: "Coolant",
          type: "text",
          position: 34,
          learns: false, choices: ["None", "Air blast", "Mist", "Flood", "MQL"],
            },
          ],
          saved_views: [
            {
              entity_kind: "machines:machine",
              name: "CNC fleet by controller",
              view_type: "kanban",
              config: { group_by: "controller" },
              pinned: true,
            },
          ],
        },
      ],
    },
  },
  {
    // "Yarn" ships as module INSTANCES, not a skin over generic inventory:
    // a "Yarn" instance of inventory (own nav entry, only yarn fields, "New
    // yarn" button), plus opt-in Hooks (inventory instance) and Designs
    // (projects instance). The studio capabilities are the opt-in features.
    glyph: "🧶",
    blurb:
      "Your yarn as its own thing: brand, colorway, fibre, weight, counted in balls, skeins or hanks (your word), with only yarn fields and a grouped 'My yarn stash' view. Turn on extras: a Hooks table, a Patterns table for your pattern PDFs, an auto shopping list, and scan-to-add.",
    // Land in the Yarn TABLE (the inventory instance), not bare /inventory —
    // so "where to start" points at the thing the bundle just made.
    next_steps: [
      { label: "Add your yarn", module: "inventory", path: "/instances/yarn", hint: "Brand, colorway, fibre, weight, counted in the word you picked." },
    ],
    manifest: {
      id: "cobblr.flagship.yarn",
      version: "0.9.5",
      name: "Yarn",
      description:
        "Yarn as its own inventory instance: counted in balls, skeins or hanks, yarn-only fields, grouped by weight. Optional Hooks, Supplies and Patterns tables.",
      author: "Cobblr",
      released_at: "2026-09-29",
      changelog:
        "Importing patterns with Source: Ribblr now shows how to get them out of Ribblr: what can be downloaded, what cannot, and how to bring the downloads in.",
      releases: [
        { version: "0.9.5", released_at: "2026-10-07", notes: "By weight adds up only what adds up: length per ball is totalled as length times balls (Total length), and each row's count says it in your own word, 2 balls or 3 hanks." },
        { version: "0.9.3", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        {
          version: "0.9.2",
          released_at: "2026-09-29",
          notes: "Importing patterns with Source: Ribblr now shows how to get them out of Ribblr: what can be downloaded, what cannot, and how to bring the downloads in.",
        },
        {
          version: "0.9.0",
          released_at: "2026-07-15",
          notes:
            "Notions is now Supplies: the table for stitch markers, yarn needles, safety eyes, stuffing and buttons says what goes in it under its name, and you can still call it Notions (pick the word in its Settings); searching for notions finds it, and a pattern's notions are still checked against it. Your Notions table is renamed on this update, and everything in it stays. Earlier: a Notions table for stitch markers, yarn needles, safety eyes and stuffing; a pattern's notions are checked against it. Earlier: Import from Ravelry on the Yarn table brings your Ravelry stash in, and your projects into Patterns: connect once, then press it again any time to update. Earlier: A pattern now knows what it needs: its yarns and hooks are read from the PDF, matched against your stash, and what is missing goes on your shopping list in one tap. Finishing a pattern takes each yarn off its own balls. Earlier: The scanner fills Dye lot from the lot printed on a label, and a dye lot is never shared as a fact about the yarn. Earlier: Call your yarn what you call it: ball, skein or hank. Pick the word when you add Yarn, or change it in the Yarn table's settings, and every label, your yarn's counts and Cobb all say it. Earlier: Designs are now Patterns: a pattern keeps its PDF, photos and notes, its designer, where it came from and how hard it is, and the yarn it needs. Import patterns takes a pile of PDFs or a zipped folder: each PDF becomes a pattern with its file, a zip's folders fill in the category, and a PDF you already have is never added twice. Your Designs table is renamed on this update, and everything in it stays.",
        },
      ],
      requires: [{ module: "inventory" }],
      // The always-on base: a "Yarn" instance of inventory.
      provides_instances: [
        {
          module: "inventory",
          instance_name: "yarn",
          faces: { stock: true },
          // One button brings a Ravelry stash in (and its projects, into
          // Patterns when that table is on), through the Ravelry sync
          // connection, reachable in the Cobblr for Yarn app too.
          connector_import: { connector: "ravelry", label: "Import from Ravelry", sections: { stash: "yarn", projects: "designs" } },
          display_name: "Yarn",
          glyph: "🧶",
          item_noun: "yarn",
          qty_unit: "ball",
          // What the stash is counted in, the person's word (#3650): most
          // people say ball, some skein or hank. The labels below say
          // {{noun}}, filled with the choice; records follow a change.
          noun: {
            of: "unit",
            singular: "ball",
            plural: "balls",
            alternatives: [
              { singular: "skein", plural: "skeins" },
              { singular: "hank", plural: "hanks" },
            ],
          },
          field_defs: [
            { entity_kind: "inventory:part", name: "color", display_label: "Color", type: "text", position: 1, renderer: "color-hex", help: "The basic shade. Pick a hex/colour for the swatch." },
            { entity_kind: "inventory:part", name: "colorway", display_label: "Colorway", type: "text", position: 2, help: "The maker's named shade, e.g. “Peacock Heather” (printed on the yarn label)." },
            { entity_kind: "inventory:part", name: "fiber", display_label: "Fibre", type: "text", position: 3, learns: true, choices: ["Wool", "Merino", "Cotton", "Acrylic", "Nylon", "Chenille", "Alpaca", "Silk", "Linen", "Bamboo", "Cashmere", "Blend"], help: "What the yarn is made of." },
            { entity_kind: "inventory:part", name: "weight_class", display_label: "Weight", type: "text", position: 4, learns: false, choices: ["0 – Lace", "1 – Fingering", "2 – Sport", "3 – DK", "4 – Worsted", "4 – Aran", "5 – Bulky", "6 – Super Bulky"], help: "Craft Yarn Council standard weight. 0 (Lace, thinnest) to 6 (Super Bulky, thickest)." },
            { entity_kind: "inventory:part", name: "vendor", display_label: "Vendor", type: "text", position: 5, learns: true, choices: ["Michaels", "Hobby Lobby", "Walmart", "Joann", "Amazon", "Etsy", "Local yarn shop"], help: "Where you bought it." },
            { entity_kind: "inventory:part", name: "length_per_skein", display_label: "Length / {{noun}} (m)", type: "number", aggregate: "per_unit", unit: "m", position: 6, help: "Metres per {{noun}}, from the label, used to estimate if you have enough for a project." },
            { entity_kind: "inventory:part", name: "capacity", display_label: "Full {{noun}}", type: "computed", template: "{{ length_per_skein }}", position: 7, help: "Metres in one full {{noun}}, from the length above. When you track {{noun}} by {{noun}}, each opened {{noun}}'s gauge is measured against this: you never type it." },
            { entity_kind: "inventory:part", name: "dye_lot", display_label: "Dye lot", type: "text", position: 8, field_role: "lot", help: "The batch code on the label, buy the same lot so colours match across {{nouns}}." },
            { entity_kind: "inventory:part", name: "needle_size", display_label: "Suggested needle size", type: "text", position: 9, learns: false, choices: ["2.0 mm", "2.5 mm", "3.0 mm", "3.5 mm", "4.0 mm", "4.5 mm", "5.0 mm", "5.5 mm", "6.0 mm", "6.5 mm", "7.0 mm", "8.0 mm", "9.0 mm", "10.0 mm", "12.0 mm"], help: "The needle/hook size the label recommends for this yarn (in mm)." },
          ],
          field_overrides: [
            // Relabel the few natives that matter for yarn…
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Brand" },
            { entity_kind: "inventory:part", name: "cost", display_label: "Price / {{noun}}" },
            // …and hide all the generic inventory cruft a yarn user doesn't want.
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
            // Yarn is a consumable, not serviceable equipment. Which optional
            // detail sections show is declared here, per instance, so the part
            // render code stays generic (no yarn-special-case):
            //   • maintenance hidden — a maintenance log is for machines/assets.
            //   • consumable present (not hidden) — turns the "how much is left"
            //     tracker ON by default instead of burying it behind an opt-in.
            { entity_kind: "inventory:part", name: "maintenance", hidden: true },
            { entity_kind: "inventory:part", name: "consumable" },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By weight", view_type: "table", pinned: true, config: { group_by: "weight_class", visible_fields: ["title", "color", "colorway", "fiber", "vendor", "qty", "length_per_skein"] } },
          ],
        },
      ],
      features: [
      {
        key: "designs",
        name: "Patterns",
        question: "Want to keep your patterns here too?",
        description:
          "A 'Patterns' table (a projects instance): each pattern with its PDF, photos and notes, its category, designer and source, and the yarn and hooks it needs, read from the PDF and matched against your stash; finishing it takes each yarn off its own balls. Import a pile of PDFs or a zipped folder in one go.",
        default: false,
        requires: [{ module: "projects" }],
        next_steps: [
          { label: "Open your Patterns", module: "projects", path: "/instances/designs", hint: "Import your pattern PDFs; each becomes a pattern with its file." },
        ],
        provides_instances: [
          {
            module: "projects",
            // The stored name stays "designs": a label change, never a move.
            instance_name: "designs",
            display_name: "Patterns",
            glyph: "🧵",
            item_noun: "pattern",
            // Every PDF dropped on the table is a pattern with that PDF as its
            // pattern file (platform/instance-file-intake.ts).
            file_intake: {
              accept: ["application/pdf"],
              role: "pattern",
              folder: "Patterns",
              folder_field: "pattern_category",
              ask: ["pattern_source"],
              label: "Import patterns",
              // Ribblr has no export and its terms forbid automated
              // downloading, so the rescue is by hand, then one drop here.
              guides: [
                {
                  when: { field: "pattern_source", equals: "Ribblr" },
                  title: "Getting your patterns out of Ribblr",
                  steps: [
                    "On Ribblr, open your library and download every pattern that shows a download icon: the designer attached a PDF.",
                    "Download the PDFs you uploaded yourself too. They lock when a Ribblr+ membership lapses, and a month of Ribblr+ opens them again.",
                    "A Ribblr ePattern cannot be downloaded. Ask its designer for a PDF, which is Ribblr's own advice, or email Ribblr support for a copy of your data.",
                    "Zip your downloads folder, or pick the PDFs, and import them here. Each PDF becomes a pattern with its file.",
                  ],
                },
              ],
            },
            field_defs: [
              { entity_kind: "projects:project", name: "pattern_url", display_label: "Pattern link", type: "url", position: 1, renderer: "url-link", help: "Where the pattern lives online, if it does (Ravelry, a shop, a blog post). A PDF you import is kept on the pattern itself." },
              { entity_kind: "projects:project", name: "pattern_category", display_label: "Category", type: "text", position: 2, learns: true, choices: ["Wearables", "Toys", "Home-wear", "Blankets"], help: "What kind of make this is. Importing a zip, a top folder named like a category fills it in." },
              { entity_kind: "projects:project", name: "designer", display_label: "Designer", type: "text", position: 3, help: "Who wrote the pattern." },
              { entity_kind: "projects:project", name: "pattern_source", display_label: "Source", type: "text", position: 4, learns: true, choices: ["Ribblr", "Ravelry", "Etsy", "LoveCrafts", "A book or magazine", "Free online", "My own"], help: "Where you got it. Asked once when you import a batch." },
              { entity_kind: "projects:project", name: "difficulty", display_label: "Difficulty", type: "text", position: 5, learns: false, choices: ["Beginner", "Easy", "Intermediate", "Experienced"], help: "How hard the pattern says it is." },
            ],
            saved_views: [
              { entity_kind: "projects:project", name: "By category", view_type: "table", pinned: true, config: { group_by: "pattern_category", visible_fields: ["title", "pattern_category", "designer", "pattern_source", "status"] } },
            ],
          },
        ],
      },
      {
        key: "hooks",
        name: "Hooks & needles",
        question: "Keep track of your hooks & needles?",
        description: "A separate 'Hooks' table (an inventory instance): your crochet hooks / knitting needles by gauge + material.",
        default: false,
        next_steps: [
          { label: "Open your Hooks table", module: "inventory", path: "/instances/hooks", hint: "Crochet hooks / knitting needles by gauge + material." },
        ],
        provides_instances: [
          {
            module: "inventory",
            instance_name: "hooks",
            display_name: "Hooks",
            glyph: "🪡",
            item_noun: "hook",
            qty_unit: "each",
            field_defs: [
              { entity_kind: "inventory:part", name: "hook_gauge", display_label: "Hook gauge", type: "text", position: 1, learns: false, choices: ["1.0 mm", "1.5 mm", "2.0 mm", "2.5 mm", "3.0 mm", "3.5 mm", "4.0 mm", "4.5 mm", "5.0 mm", "5.5 mm", "6.0 mm", "6.5 mm", "7.0 mm", "8.0 mm", "9.0 mm", "10.0 mm"], help: "Hook/needle size in mm (the number stamped on it)." },
              { entity_kind: "inventory:part", name: "hook_material", display_label: "Hook material", type: "text", position: 2, learns: true, choices: ["All-metal", "Metal + silicone grip", "Wood", "Bamboo", "Plastic"], help: "What the hook is made of, affects grip + glide." },
            ],
            field_overrides: [
              { entity_kind: "inventory:part", name: "category", hidden: true },
              { entity_kind: "inventory:part", name: "location", hidden: true },
              { entity_kind: "inventory:part", name: "warranty", hidden: true },
              { entity_kind: "inventory:part", name: "min_qty", hidden: true },
              { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
              { entity_kind: "inventory:part", name: "serial_number", hidden: true },
              { entity_kind: "inventory:part", name: "model_number", hidden: true },
            ],
            saved_views: [
              { entity_kind: "inventory:part", name: "By material", view_type: "table", pinned: true, config: { group_by: "hook_material", visible_fields: ["title", "hook_gauge", "hook_material", "qty"] } },
            ],
          },
        ],
      },
      {
        key: "notions",
        name: "Supplies",
        question: "Keep track of your supplies (stitch markers, safety eyes, stuffing)?",
        description: "A 'Supplies' table (or 'Notions', if that is your word): stitch markers, yarn needles, safety eyes, stuffing, buttons. A pattern's notions are checked against it, and what is missing goes on your shopping list in one tap.",
        default: false,
        next_steps: [
          { label: "Open your Supplies", module: "inventory", path: "/instances/notions", hint: "Markers, needles, eyes, stuffing: what each pattern asks for beside its yarn." },
        ],
        provides_instances: [
          {
            module: "inventory",
            instance_name: "notions",
            // Supplies, or Notions for whoever calls them that: the word is
            // picked from the offer, and the other one still finds the table
            // (tableOtherNames). The instance keeps its name, so an install
            // from before the rename is the same table, relabelled.
            display_name: "{{Nouns}}",
            glyph: "📍",
            item_noun: "supply",
            hint: "markers, needles, safety eyes, stuffing, buttons",
            noun: { of: "item", singular: "supply", plural: "supplies", alternatives: [{ singular: "notion", plural: "notions" }] },
            qty_unit: "each",
            faces: { stock: true },
            field_defs: [
              // The same names a pattern's materials list is read into
              // (NOTION_NAMES), so "2 St markers" finds your stitch markers.
              { entity_kind: "inventory:part", name: "notion_type", display_label: "Type", type: "text", position: 1, learns: true, choices: [...NOTION_NAMES, "Other"], help: "What it is. What a pattern asks for is matched to your {{nouns}} by this." },
              { entity_kind: "inventory:part", name: "notion_size", display_label: "Size", type: "text", position: 2, help: "For safety eyes and buttons: the size in mm (e.g. 8 mm)." },
            ],
            field_overrides: [
              { entity_kind: "inventory:part", name: "category", hidden: true },
              { entity_kind: "inventory:part", name: "warranty", hidden: true },
              { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
              { entity_kind: "inventory:part", name: "serial_number", hidden: true },
              { entity_kind: "inventory:part", name: "model_number", hidden: true },
              { entity_kind: "inventory:part", name: "maintenance", hidden: true },
            ],
            saved_views: [
              { entity_kind: "inventory:part", name: "By type", view_type: "table", pinned: true, config: { group_by: "notion_type", visible_fields: ["title", "notion_type", "notion_size", "qty"] } },
            ],
          },
        ],
      },
      {
        key: "shopping-list",
        name: "Shopping list",
        question: "Auto-build a shopping list when yarn runs low?",
        description: "When yarn runs low it auto-lands on a 'Shopping list' so you know what to restock.",
        default: false,
        requires: [{ module: "lists" }],
        // Merge a wire into the existing Yarn instance (same instance_name →
        // install skips create + applies the wire scoped to yarn:item).
        provides_instances: [
          {
            module: "inventory",
            instance_name: "yarn",
            display_name: "Yarn",
            wires: [
              { source_kind: "inventory:part", action_id: "lists:add-item", trigger_type: "event", trigger_event: "inventory.stock.low", args: { listTitle: "Shopping list" } },
            ],
          },
        ],
      },
      {
        key: "scan",
        name: "Scan to add",
        question: "Add yarn by scanning a barcode or receipt?",
        description: "Snap a barcode, ball band, or receipt to stock yarn fast (and log the purchase).",
        default: false,
        requires: [{ module: "core-scan" }, { module: "purchases" }],
      },
      ],
    },
  },
  {
    glyph: "🖨️🧵",
    blurb:
      "Two tables that work together. A filament type (Royal Blue PLA) says everything about the filament once: material, colour, diameter, nozzle and bed temperatures, and whether it needs drying. Each spool picks its type and adds only what belongs to that spool: its size, the maker's batch code and how much is left. Each type adds up how many spools and how many kilograms you have.",
    item_example: "a spool of Royal Blue PLA", // first instance noun is "type"; a spool reads better
    // A type first (defines the filament), then spools of it.
    next_steps: [
      { label: "Add a filament type", module: "inventory", path: "/instances/filament-types", hint: "Define the filament once: brand, material, colour, diameter, temps." },
      { label: "Add a spool", module: "inventory", path: "/instances/filament", hint: "Pick its type, then just the spool size, batch code, and how much is left." },
    ],
    manifest: {
      id: "cobblr.flagship.filament",
      version: "0.8.8",
      name: "Filament",
      description: "A filament type (Royal Blue PLA) says the filament once: material, colour, diameter, temperatures, whether it needs drying. Each spool picks its type and adds its own size, batch code, how much is left and its state. Each type adds up its spools and kilograms.",
      author: "Cobblr",
      released_at: "2026-06-17",
      changelog:
        "Filament's description in the bundle list reads plainly, without capitals shouting TYPE and SPOOLS. Earlier: A filament type's fields sit under three headings, Identity, Printing and Spool, and each folds away, so a type's page reads in parts instead of one long list. A field you moved to another section stays where you put it when Filament updates. Earlier: A filament type has ONE colour field. It holds one colour, a blend or several, so a rainbow reads as a rainbow, and the separate colour swatch field is folded into it. Earlier: A scanned spool files as a spool: its type is found or made under it, and a scan never offers the table of types. The spools also know what filament is called (PLA, PETG, 1.75 mm), so a spool is not filed as generic inventory. Earlier: Scanning a spool's QR fills in everything its maker publishes: the exact colour swatch, the UPC, the nozzle and bed temperature ranges, the drying temperature, density, the empty spool weight, and the date the spool was made and its measured length. The UPC is the type's identifier, so scanning the box barcode finds the same type. Earlier: Opens as a catalog of things you own, and stays one: a number typed into one item no longer turns the whole collection into stock tracking with Use one, Used up and a reorder point. Earlier: Types and Spools now sit together in the navbar as one element, a quiet \"Filament\" stem with \"Types │ Spools\" links, so the two related tables read as one thing. (0.5.1: scanning a spool's QR find-or-creates its filament TYPE and links the spool automatically, a scan lands in the type→spool model instead of a flat row. 0.5.0: the TYPE defines the whole filament: colour, diameter, nozzle/bed temps and needs-drying live on the type, not re-entered per spool; a SPOOL just picks its type and carries the per-spool facts: size, batch code, remaining, state. Upgrading carries your existing temps + colour up onto the type automatically.)",
      releases: [
        { version: "0.8.8", released_at: "2026-12-18", notes: "A spool added with a brand, material and diameter goes under that line's one type (\"Jessie PLA\") however many colours it comes in, instead of making a type of its own named like the spool. A spool of a colour you already keep a type for still goes under that type." },
        { version: "0.8.7", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.8.6", released_at: "2026-10-04", notes: "Spools show use and length, accept scale and firmware reports, and can send Cobblr counts back to Spoolman. Import filament types and vendors from the public catalog."  },
        { version: "0.8.2", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        { version: "0.8.1", released_at: "2026-09-30", notes: "Filament's description in the bundle list reads plainly, without capitals shouting TYPE and SPOOLS." },
        { version: "0.8.0", released_at: "2026-09-29", notes: "A filament type's fields sit under three headings, Identity, Printing and Spool, and each folds away, so a type's page reads in parts instead of one long list. A field you moved to another section stays where you put it when Filament updates." },
        { version: "0.7.0", released_at: "2026-09-29", notes: "A filament type has ONE colour field. It holds one colour, a blend or several, so a rainbow reads as a rainbow, and the separate colour swatch field is folded into it." },
        { version: "0.6.1", released_at: "2026-09-28", notes: "A scanned spool files as a spool: its type is found or made under it, and a scan never offers the table of types. The spools also know what filament is called (PLA, PETG, 1.75 mm), so a spool is not filed as generic inventory. Earlier: Scanning a spool's QR fills in everything its maker publishes: the exact colour swatch, the UPC, the nozzle and bed temperature ranges, the drying temperature, density, the empty spool weight, and the date the spool was made and its measured length. The UPC is the type's identifier, so scanning the box barcode finds the same type. Earlier: Opens as a catalog of things you own, and stays one: a number typed into one item no longer turns the whole collection into stock tracking with Use one, Used up and a reorder point. Earlier: Types and Spools now sit together in the navbar as one element, a quiet \\\"Filament\\\" stem with \\\"Types │ Spools\\\" links, so the two related tables read as one thing. (0.5.1: scanning a spool's QR find-or-creates its filament TYPE and links the spool automatically, a scan lands in the type→spool model instead of a flat row. 0.5.0: the TYPE defines the whole filament: colour, diameter, nozzle/bed temps and needs-drying live on the type, not re-entered per spool; a SPOOL just picks its type and carries the per-spool facts: size, batch code, remaining, state. Upgrading carries your existing temps + colour up onto the type automatically.)" },
      ],
      requires: [{ module: "inventory" }],
      // The bundle OWNS its data migration: on upgrade from any earlier install,
      // lift the flat `filament` spools into `filament-types` (deduped by the type
      // key), COPY the defining fields (temps + needs-drying) up onto the type,
      // link them, and convert grams → kg. Idempotent + automatic — runs through
      // the generic inventory:lift-to-type action, no script.
      migrations: [
        {
          to_version: "0.4.1",
          action: "inventory:lift-to-type",
          args: {
            source_instance: "filament",
            type_instance: "filament-types",
            key_fields: ["manufacturer", "material", "color", "diameter"],
            copy_fields: ["nozzle_temp", "bed_temp", "needs_drying"],
            relationship_kind: "instance-of",
            convert_qty: { from_unit: "g", to_unit: "kg", factor: 0.001 },
          },
        },
      ],
      provides_instances: [
        {
          // The TYPE — one row per kind of filament. Defines EVERYTHING about the
          // filament; every spool of it inherits these. The dedup key.
          module: "inventory",
          instance_name: "filament-types",
          faces: { stock: false },
          display_name: "Filament Types",
          glyph: "🧵",
          item_noun: "type",
          // Group Types + Spools as one connected navbar element under a quiet
          // "Filament" stem (renders "Filament  Types │ Spools").
          nav_group: { key: "filament", label: "Filament" },
          field_defs: [
            { entity_kind: "inventory:part", name: "material", display_label: "Material", type: "text", position: 1, section: "Identity", learns: true, choices: ["PLA", "PLA+", "PETG", "ABS", "ASA", "TPU", "Nylon", "PC", "PVA", "Other"], help: "The plastic type. PLA is the easy default; PETG/ABS for tougher parts." },
            { entity_kind: "inventory:part", name: "color", display_label: "Colour", type: "text", position: 2, section: "Identity", renderer: "color-hex", help: "One colour, a blend or several: pick them, or type a colour's name." },
            { entity_kind: "inventory:part", name: "diameter", display_label: "Diameter", type: "text", position: 3, section: "Identity", learns: false, choices: ["1.75 mm", "2.85 mm"], help: "Filament thickness. 1.75 mm is by far the most common; 2.85 mm for some older/large printers." },
            { entity_kind: "inventory:part", name: "nozzle_temp", display_label: "Nozzle °C", type: "number", aggregate: "none", position: 4, section: "Printing", help: "The hot-end temperature that prints this filament cleanly, same for every spool of it." },
            { entity_kind: "inventory:part", name: "bed_temp", display_label: "Bed °C", type: "number", aggregate: "none", position: 5, section: "Printing", help: "The bed temperature that makes the first layer stick." },
            { entity_kind: "inventory:part", name: "needs_drying", display_label: "Needs drying", type: "boolean", position: 6, section: "Spool", choices: ["Stable", "Hygroscopic"], help: "Whether this filament tends to absorb moisture and should be kept dry / dried before use." },
            // Live rollups over the spools linked to this type (instance-of).
            { entity_kind: "inventory:part", name: "spool_count", display_label: "Spools", type: "computed", position: 7, template: "{{instances.count}}", help: "How many physical spools of this type you own." },
            { entity_kind: "inventory:part", name: "total_remaining", display_label: "In stock", type: "computed", position: 8, template: "{{instances.total_qty}} kg", help: "Total filament remaining across all your spools of this type." },
            { entity_kind: "inventory:part", name: "upc", display_label: "UPC", type: "text", position: 10, section: "Identity", field_role: "identifier", help: "The barcode on the spool's box, so a scan of it finds this type." },
            { entity_kind: "inventory:part", name: "nozzle_temp_min", display_label: "Nozzle min °C", type: "number", aggregate: "none", position: 11, section: "Printing", help: "The coolest nozzle temperature the maker lists." },
            { entity_kind: "inventory:part", name: "nozzle_temp_max", display_label: "Nozzle max °C", type: "number", aggregate: "none", position: 12, section: "Printing", help: "The hottest nozzle temperature the maker lists." },
            { entity_kind: "inventory:part", name: "bed_temp_min", display_label: "Bed min °C", type: "number", aggregate: "none", position: 13, section: "Printing", help: "The coolest bed temperature the maker lists." },
            { entity_kind: "inventory:part", name: "bed_temp_max", display_label: "Bed max °C", type: "number", aggregate: "none", position: 14, section: "Printing", help: "The hottest bed temperature the maker lists." },
            { entity_kind: "inventory:part", name: "dry_temp", display_label: "Dry °C", type: "number", aggregate: "none", position: 15, section: "Spool", help: "The highest temperature to dry this filament at." },
            { entity_kind: "inventory:part", name: "density", display_label: "Density g/cm³", type: "number", aggregate: "none", position: 16, section: "Spool", help: "Used to turn a weight into a length." },
            { entity_kind: "inventory:part", name: "empty_spool_g", display_label: "Empty spool g", type: "number", aggregate: "none", position: 17, section: "Spool", help: "What the empty spool weighs, to weigh what is left." },
            { entity_kind: "inventory:part", name: "vendor_id", display_label: "Vendor", type: "relation", ref_kind: "filament-vendors:item", position: 18, section: "Identity", help: "The maker's record and default empty spool weight." },
            { entity_kind: "inventory:part", name: "article_number", display_label: "Article number", type: "text", position: 19, section: "Identity" },
            { entity_kind: "inventory:part", name: "price_per_kg", display_label: "Price per kg", type: "money", aggregate: "none", position: 20, section: "Spool" },
            { entity_kind: "inventory:part", name: "spoolmandb_id", display_label: "Filament catalog id", type: "text", position: 21, section: "Identity" },

          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Brand" },
            { entity_kind: "inventory:part", name: "qty", hidden: true },
            { entity_kind: "inventory:part", name: "unit", hidden: true },
            { entity_kind: "inventory:part", name: "cost", hidden: true },
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By material", view_type: "table", pinned: true, config: { group_by: "material", visible_fields: ["title", "color", "diameter", "spool_count", "total_remaining"] } },
          ],
        },
        {
          // The SPOOL — one row per physical spool. Picks a TYPE (inherits its
          // colour/temps/etc.) and carries ONLY what's unique to the spool.
          module: "inventory",
          instance_name: "filament",
          faces: { stock: true },
          // Short within the group — the "Filament" stem supplies the context,
          // so the segment just reads "Spools". The full "Filament Spools" name
          // is reconstructed for page titles from stem + this where needed.
          display_name: "Spools",
          glyph: "🧵",
          item_noun: "spool",
          scan_keywords: ["filament", "3d printer filament", "pla", "pla+", "petg", "asa", "tpu", "1.75mm", "1.75 mm", "2.85mm", "2.85 mm"],
          qty_unit: "kg",
          nav_group: { key: "filament", label: "Filament" },
          // The parent picker on manual creates — AND the scan auto-lift: a
          // scanned spool that carries material/colour/diameter find-or-creates
          // its "Royal Blue PLA" type (deduped by these keys, temps copied up)
          // and links to it, instead of landing as a flat row.
          parent: {
            instance: "filament-types",
            label: "Type",
            key_fields: ["manufacturer", "material", "color", "diameter"],
            line_key_fields: ["manufacturer", "material", "diameter"],
            copy_fields: ["nozzle_temp", "bed_temp", "needs_drying", "upc", "nozzle_temp_min", "nozzle_temp_max", "bed_temp_min", "bed_temp_max", "dry_temp", "density", "empty_spool_g"],
          },
          field_defs: [
            { entity_kind: "inventory:part", name: "size", display_label: "Spool size", type: "text", position: 1, learns: true, choices: ["0.5 kg", "1 kg", "2 kg", "3 kg", "4 kg", "5 kg", "25 kg"], help: "The full-spool size you bought (the label weight), the remaining amount is tracked separately." },
            { entity_kind: "inventory:part", name: "batch_code", display_label: "Batch / lot code", type: "text", position: 2, help: "The batch or lot code from the maker's label (e.g. Polar's spool code), for traceability of this exact spool." },
            { entity_kind: "inventory:part", name: "state", display_label: "State", type: "text", position: 3, learns: false, choices: ["sealed", "open", "empty"], help: "Sealed = unopened; open = in use; empty = used up (keep it for the record or delete it)." },
            { entity_kind: "inventory:part", name: "mfg_date", display_label: "Made on", type: "date", position: 4, help: "The date the maker's tag says this spool was made." },
            { entity_kind: "inventory:part", name: "length_m", display_label: "Length (m)", type: "number", aggregate: "per_unit", position: 5, help: "The filament length the maker measured on this spool." },
            { entity_kind: "inventory:part", name: "initial_g", display_label: "Initial filament (g)", type: "number", aggregate: "none", position: 6, help: "The filament weight when this spool was new, without the empty spool." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "qty", display_label: "Remaining (kg)" },
            { entity_kind: "inventory:part", name: "manufacturer", hidden: true },
            { entity_kind: "inventory:part", name: "cost", display_label: "Price / spool" },
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By state", view_type: "table", pinned: true, config: { group_by: "state", visible_fields: ["title", "size", "batch_code", "qty", "unit", "state"] } },
          ],
        },
        {
          module: "inventory", instance_name: "filament-vendors", display_name: "Filament vendors",
          nav_group: { key: "filament", label: "Filament" },
          glyph: "🏷️", item_noun: "vendor", faces: { stock: false }, scan_keywords: ["filament vendor", "filament manufacturer"],
          field_defs: [{ entity_kind: "inventory:part", name: "empty_spool_g", display_label: "Empty spool g", type: "number", aggregate: "none", position: 1, help: "The maker's default empty spool weight; a type or spool can override it." }],
          field_overrides: ["qty", "unit", "cost", "min_qty", "location", "warranty", "category"].map((name) => ({ entity_kind: "inventory:part", name, hidden: true })),
        },
      ],
    },
  },
  {
    // Title is the noun ("Home Inventory"); the insurance angle is an opt-in
    // feature, not the headline. Base = catalog what you own, room by room.
    glyph: "🏠",
    blurb:
      "Catalog what you own, room by room (make/model, condition, photos) in a grouped 'By room' view. Turn on insurance valuation to add replacement value + purchase details for a claim.",
    // Land in the Home Inventory TABLE (its own instance), not bare /inventory.
    next_steps: [
      { label: "Add your first item", module: "inventory", path: "/instances/home-inventory", hint: "What it is, which room, make/model, condition." },
    ],
    manifest: {
      id: "cobblr.flagship.home-inventory",
      version: "0.6.4",
      name: "Home Inventory",
      description: "Your belongings as their own room-by-room catalog: make/model + condition, filed by room. Scan to add, print labels for boxes, optional insurance valuation.",
      author: "Cobblr",
      released_at: "2026-10-02",
      releases: [
        { version: "0.6.4", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.6.3", released_at: "2026-10-05", notes: "Bed linen scans stay with household belongings while material stock has its own table." },
        { version: "0.6.2", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        {
          version: "0.6.1",
          released_at: "2026-10-02",
          notes: "Replacement value is a money field: it shows as $1,200 and takes 1,200 or $1,200.00.",
        },
      ],
      changelog:
        "Call them items or belongings: pick the word when you install, or change it later in the table's settings, and every label says it. Earlier: A plush or soft toy you scan goes to Home Inventory, with the other things you own, instead of plain Inventory. Earlier: Opens as a catalog of things you own, and stays one: a number typed into one item no longer turns the whole collection into stock tracking with Use one, Used up and a reorder point. Earlier: The Labels option says what it gives without a printer: a Print label button queues a QR label, the Labels page prints the queue, and a label printer under Print prints as you go. Earlier: Three optional extras, each a checkbox: Scan to add (point your phone at a thing and it lands in the catalog with a photo and a name), Labels (print a QR label for a thing or a box on a Bluetooth label printer), and Starter rooms (Kitchen, Living room, Bedroom, Bathroom, Garage, Closet, ready on day one). Earlier: Rooms are now real Locations. The separate “Room” field is gone: items file into the workspace’s Location tree (rooms, and bins inside them) like everything else, so a thing has one place, not two. Your existing room values move over automatically on this update: each becomes a Location and its items are filed into it, nothing lost. The pinned “By room” view still groups your catalog by room (now off the real Location), and the claim-ready Insurance view too. Earlier: Home Inventory became its OWN table (an inventory instance) with only the fields a home catalog needs, plain-language hints, and optional Insurance valuation.",
      requires: [{ module: "inventory" }],
      // Always-on base: a "Home Inventory" instance of inventory.
      provides_instances: [
        {
          module: "inventory",
          instance_name: "home-inventory",
          faces: { stock: false },
          display_name: "Home Inventory",
          glyph: "🏠",
          item_noun: "item",
          // Item or belonging: the person's word for one thing they own (#3650).
          noun: { of: "item", singular: "item", plural: "items", alternatives: [{ singular: "belonging", plural: "belongings" }] },
          scan_keywords: ["bed sheets", "bedding", "linen", "towel", "pillow", "blanket", "comforter", "duvet", "curtain", "rug", "mattress", "furniture", "dresser", "sofa", "couch", "chair", "bookcase", "desk", "lamp", "mirror", "shelf", "cabinet", "appliance", "vacuum", "fan", "heater", "microwave", "toaster", "blender", "cookware", "utensil", "dishes", "monitor", "television", "speaker", "headphones", "toy", "plush", "stuffed animal", "teddy bear"],
          qty_unit: "each",
          field_defs: [
            // "Room" is deliberately NOT a field here — a home item's room is its
            // Location (an area in the workspace tree), the platform's canonical
            // "where". The migration below moves any pre-0.4 room values into real
            // Locations, and the "By room" view groups on Location.
            { entity_kind: "inventory:part", name: "condition", display_label: "Condition", type: "text", position: 2, learns: false, choices: ["New", "Excellent", "Good", "Fair", "Poor"], help: "Rough state, for resale or an insurance claim. New down to Poor." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "cost", display_label: "Paid" },
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Make / brand" },
            { entity_kind: "inventory:part", name: "model_number", display_label: "Model" },
            // Hide the generic inventory cruft a home catalog doesn't want.
            // NB: `location` is NOT hidden — it's the room now (was hidden while a
            // bespoke "Room" field stood in for it).
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By room", view_type: "table", pinned: true, config: { group_by: "location", visible_fields: ["title", "manufacturer", "model_number", "condition", "qty"] } },
          ],
        },
      ],
      features: [
      // The three that make "Cobblr for Home" an app rather than a table. The
      // managed app ships all three ON (api/src/platform/managed-apps.ts); a
      // plain install answers each question.
      {
        key: "scan",
        name: "Scan to add",
        question: "Add things by pointing your phone at them?",
        description: "Point your phone at a barcode or just the thing itself: it lands in your catalog with a photo and a name, filed in the room you are standing in.",
        default: false,
        requires: [{ module: "core-scan" }],
        next_steps: [
          { label: "Scan your first thing", module: "core-scan", path: "/scan/camera", hint: "A barcode or a photo. It files itself into the room you pick." },
        ],
      },
      {
        key: "print-labels",
        name: "Labels",
        question: "Print QR labels for things and boxes?",
        // What this gives WITHOUT a printer, first: the Print module is not
        // turned on here, and a press queues. Saying "one tap prints" made a
        // queued label read as a failure (#2884).
        description: "A Print label button on every thing and box queues a QR label; print the queue from the Labels page, or set up a label printer under Print and a tap prints it there and then. A scan of the label opens the record.",
        default: false,
        requires: [{ module: "labels" }],
      },
      {
        key: "rooms",
        name: "Starter rooms",
        question: "Start with the usual rooms?",
        description: "Kitchen, Living room, Bedroom, Bathroom, Garage and Closet, ready to file into on day one. Rename or add rooms any time; nothing here is fixed.",
        default: true,
        provides_locations: [
          { name: "Kitchen", kind: "area" },
          { name: "Living room", kind: "area" },
          { name: "Bedroom", kind: "area" },
          { name: "Bathroom", kind: "area" },
          { name: "Garage", kind: "area" },
          { name: "Closet", kind: "area" },
        ],
      },
      {
        key: "insurance",
        name: "Insurance valuation",
        question: "Add insurance valuation (for a claim)?",
        description:
          "Add replacement value + where/when you bought each item, plus an 'Insurance valuation' view to hand an insurer after a fire/theft/move.",
        default: false,
        next_steps: [
          { label: "Value your items for insurance", module: "inventory", path: "/instances/home-inventory", hint: "Replacement value + where/when you bought each item." },
        ],
        // Add the insurance fields to the SAME Home Inventory instance.
        provides_instances: [
          {
            module: "inventory",
            instance_name: "home-inventory",
            display_name: "Home Inventory",
            field_defs: [
              { entity_kind: "inventory:part", name: "replacement_value", display_label: "Replacement value", type: "money", aggregate: "sum", position: 3, help: "What it'd cost to buy new today, what an insurer pays out (not what you paid)." },
              { entity_kind: "inventory:part", name: "purchased_from", display_label: "Bought from", type: "text", position: 4, help: "Store or site, proof-of-purchase for a claim." },
              { entity_kind: "inventory:part", name: "purchase_date", display_label: "Purchased", type: "date", position: 5 },
            ],
            saved_views: [
              { entity_kind: "inventory:part", name: "Insurance valuation", view_type: "table", config: { group_by: "location", visible_fields: ["title", "replacement_value", "purchase_date", "condition"] } },
            ],
          },
        ],
      },
      ],
      // On upgrade from any pre-0.4 version, move each item's old "Room" text
      // value into a real Location (find-or-create the area, file the item in),
      // then drop the field. Runs once per workspace on update; idempotent.
      migrations: [
        { to_version: "0.4.0", action: "inventory:field-to-location", args: { field: "room", instance: "home-inventory" } },
      ],
    },
  },
  {
    glyph: "🧾",
    blurb:
      "Snap a receipt at purchase and never miss a warranty or return window. Tracks where/when you bought it, warranty + return-by dates, serial.",
    next_steps: [
      { label: "Add your first item", module: "inventory", path: "/instances/warranties", hint: "Make/model, where + when you bought it, the return-by date." },
    ],
    manifest: {
      id: "cobblr.flagship.warranties",
      catalog: "extended",
      version: "0.2.4",
      releases: [{ version: "0.2.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Warranties",
      description: "Your appliances/electronics as their own table: where/when you bought it + warranty and return-by dates, grouped by category.",
      author: "Cobblr",
      released_at: "2026-06-08",
      changelog:
        "Opens as a catalog of things you own, and stays one: a number typed into one item no longer turns the whole collection into stock tracking with Use one, Used up and a reorder point. Earlier: Now its OWN table (an inventory instance), not generic Inventory with extra columns: its own nav entry, a “New item” button, only the fields a receipt/warranty tracker needs (the parts/stock cruft is hidden). Plain-language hints + a pinned “By category” view.",
      requires: [{ module: "inventory" }],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "warranties",
          faces: { stock: false },
          display_name: "Warranties",
          glyph: "🧾",
          item_noun: "item",
          qty_unit: "each",
          field_defs: [
            { entity_kind: "inventory:part", name: "purchased_from", display_label: "Bought from", type: "text", position: 1, help: "Store or site, proof-of-purchase for a warranty/return." },
            { entity_kind: "inventory:part", name: "purchase_date", display_label: "Purchased", type: "date", position: 2 },
            { entity_kind: "inventory:part", name: "return_by", display_label: "Return by", type: "date", position: 3, help: "The last day you can return it for a refund." },
            { entity_kind: "inventory:part", name: "category", display_label: "Category", type: "text", position: 4, learns: true, choices: ["Appliance", "Electronics", "Tools", "Furniture", "Vehicle", "Other"] },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Make / brand" },
            { entity_kind: "inventory:part", name: "model_number", display_label: "Model" },
            { entity_kind: "inventory:part", name: "cost", display_label: "Paid" },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By category", view_type: "table", pinned: true, config: { group_by: "category", visible_fields: ["title", "purchase_date", "return_by"] } },
          ],
        },
      ],
    },
  },
  {
    glyph: "💊",
    blurb:
      "What to take, the dose and schedule, and how many refills are left before you call the pharmacy. Caregiver-friendly; a 'Current meds' view.",
    next_steps: [
      { label: "Add your first medication", module: "inventory", path: "/instances/medications", hint: "Dose, schedule, refills left, refill-by date." },
    ],
    manifest: {
      id: "cobblr.flagship.medications",
      catalog: "extended",
      version: "0.3.6",
      releases: [{ version: "0.3.6", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.3.5", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Medications",
      description: "Your medications as their own table: dose, schedule, instructions, prescriber/pharmacy, refills left + a refill-by date. Caregiver-friendly.",
      author: "Cobblr",
      released_at: "2026-06-08",
      changelog:
        "Says up front that it tracks stock, so counts and Use one or Used up are there from the first item rather than after one is counted. Earlier: Richer prescription fields: Instructions + Important information (how to take it, warnings), a Time of day field (Morning/Midday/Evening/Bedtime), interval schedules (Every 4/6/8/12 hours) with a First-dose-at time, and a unit picker on the quantity.: Its OWN table (an inventory instance), not generic Inventory with extra columns: its own nav entry, a “New medication” button, only med fields (parts/warranty/supplier cruft hidden), plain-language hints + a pinned “Current meds” view.",
      requires: [{ module: "inventory" }],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "medications",
          faces: { stock: true },
          display_name: "Medications",
          glyph: "💊",
          item_noun: "medication",
          scan_keywords: ["vitamin", "supplement", "ibuprofen", "acetaminophen", "aspirin", "bandage", "first aid", "ointment", "antacid", "allergy relief"],
          qty_unit: "each",
          field_defs: [
            { entity_kind: "inventory:part", name: "dose", display_label: "Dose", type: "text", position: 1, help: "How much per take, e.g. “10 mg”, “1 tablet”, “5 mL”." },
            { entity_kind: "inventory:part", name: "schedule", display_label: "Schedule", type: "text", position: 2, learns: true, choices: ["Once daily", "Twice daily", "Three times daily", "Every morning", "Every night", "As needed", "Weekly", "Every 4 hours", "Every 6 hours", "Every 8 hours", "Every 12 hours"] },
            { entity_kind: "inventory:part", name: "time_of_day", display_label: "Time of day", type: "text", position: 3, learns: false, choices: ["Morning", "Midday", "Evening", "Bedtime", "Other / see directions"], help: "When in the day to take it. Pick the closest, or type your own (e.g. “Morning, Evening”)." },
            { entity_kind: "inventory:part", name: "first_dose_at", display_label: "First dose at", type: "text", position: 4, help: "For interval schedules (e.g. every 8 hours), the time of the first dose, e.g. “8:00 AM”." },
            { entity_kind: "inventory:part", name: "instructions", display_label: "Instructions", type: "text", position: 5, help: "How to take it, e.g. “Take 1 capsule by mouth every 8 hours.”" },
            { entity_kind: "inventory:part", name: "important_information", display_label: "Important information", type: "text", position: 6, help: "Warnings or must-knows, e.g. “Take with food”, “Finish all of this medication.”" },
            { entity_kind: "inventory:part", name: "form", display_label: "Form", type: "text", position: 7, learns: true, choices: ["Tablet", "Capsule", "Liquid", "Injection", "Inhaler", "Topical", "Drops"] },
            { entity_kind: "inventory:part", name: "prescriber", display_label: "Prescriber", type: "text", position: 8 },
            { entity_kind: "inventory:part", name: "pharmacy", display_label: "Pharmacy", type: "text", position: 9 },
            { entity_kind: "inventory:part", name: "rx_number", display_label: "Rx number", type: "text", position: 10, help: "The prescription number on the label, quote it to the pharmacy for a refill." },
            { entity_kind: "inventory:part", name: "refills_left", display_label: "Refills left", type: "number", aggregate: "none", position: 11, help: "Refills remaining before you need a new prescription." },
            { entity_kind: "inventory:part", name: "refill_by", display_label: "Refill by", type: "date", position: 12, help: "Order a refill by this date so you don't run out." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Maker" },
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "Current meds", view_type: "table", pinned: true, config: { visible_fields: ["title", "dose", "schedule", "refills_left", "refill_by"] } },
          ],
        },
      ],
    },
  },
  {
    glyph: "🪴",
    blurb:
      "Stop killing your houseplants: light and watering needs per plant, grouped by light so the windowsill crowd sits apart from the shady corner.",
    next_steps: [
      { label: "Add your first plant", module: "assets", path: "/instances/plants", hint: "Species, light, how often to water." },
    ],
    manifest: {
      id: "cobblr.flagship.plants",
      version: "0.3.6",
      name: "Plants",
      description: "Your houseplants as their own table: species, light, watering interval + pot size, grouped by light.",
      author: "Cobblr",
      released_at: "2026-09-30",
      releases: [
        { version: "0.3.6", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." },
        { version: "0.3.5", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.3.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        {
          version: "0.3.3",
          released_at: "2026-09-30",
          notes: "The Smart irrigation setup step's “Connect your controller” link now opens the machines page, where the controller's connection is added.",
        },
      ],
      changelog:
        "Turn on Smart irrigation to let each plant water itself: its watering interval fires a Home Assistant service (or any controller) for that plant's zone + seconds, hands-free.. Now its OWN table (an assets instance), not generic Assets with extra columns: its own nav entry, a “New plant” button, only plant fields (the make/model/serial cruft is hidden). Plain-language hints + a pinned “By light” view.",
      requires: [{ module: "assets" }],
      provides_instances: [
        {
          module: "assets",
          instance_name: "plants",
          display_name: "Plants",
          glyph: "🪴",
          item_noun: "plant",
          scan_keywords: ["fertilizer", "potting soil", "planter", "seeds", "watering can"],
          field_defs: [
            { entity_kind: "assets:asset", name: "species", display_label: "Species", type: "text", position: 1, help: "The plant's name/type, e.g. “Monstera”, “Snake plant”." },
            { entity_kind: "assets:asset", name: "light", display_label: "Light", type: "text", position: 2, learns: false, choices: ["Low", "Medium", "Bright indirect", "Direct sun"], help: "How much light its spot gets; your list is grouped by this so similar plants sit together." },
            { entity_kind: "assets:asset", name: "water_every_days", display_label: "Water every (days)", type: "number", aggregate: "none", unit: "d", position: 3, help: "Days between waterings, e.g. 7 for weekly." },
            { entity_kind: "assets:asset", name: "last_watered", display_label: "Last watered", type: "date", position: 4 },
            { entity_kind: "assets:asset", name: "pot_size", display_label: "Pot size", type: "text", position: 5, help: "Pot diameter, e.g. “6 in”, “15 cm”." },
          ],
          field_overrides: [
            { entity_kind: "assets:asset", name: "manufacturer", hidden: true },
            { entity_kind: "assets:asset", name: "model", hidden: true },
            { entity_kind: "assets:asset", name: "serial_number", hidden: true },
            { entity_kind: "assets:asset", name: "short_name", hidden: true },
            { entity_kind: "assets:asset", name: "excitement", hidden: true },
          ],
          saved_views: [
            { entity_kind: "assets:asset", name: "By light", view_type: "table", pinned: true, config: { group_by: "light", visible_fields: ["title", "species", "water_every_days", "last_watered", "pot_size"] } },
          ],
        },
      ],
      features: [
        {
          // Opt-in: turning a passive log into an actuator. Off by default so the
          // base bundle stays a simple plant table; enabling it pulls in digifab
          // (the device-command path) and wires each plant's watering interval to
          // a controller. Coordinate-not-control: Cobblr calls a Home Assistant
          // service over HTTP, it never drives a valve directly.
          key: "irrigation",
          name: "Smart irrigation",
          question: "Let plants water themselves?",
          description:
            "Each plant's watering interval fires a command at your irrigation controller for THAT plant's zone + duration, hands-free. Ships pointed at a Home Assistant `script.water_zone` service; connect Home Assistant (label it “Irrigation”) and it just works. Works with any HTTP controller via a driver manifest.",
          default: false,
          requires: [{ module: "digifab" }],
          next_steps: [
            { label: "Connect your controller", module: "digifab", path: "/configuration/devices?tab=machines", hint: "Install the Home Assistant driver, add a connection labelled “Irrigation”, paste a long-lived token." },
            { label: "Set each plant's zone + seconds", module: "assets", path: "/instances/plants", hint: "Which valve/zone waters it, and for how long." },
          ],
          // Add the two actuator fields to the SAME plants instance.
          provides_instances: [
            {
              module: "assets",
              instance_name: "plants",
              display_name: "Plants",
              field_defs: [
                { entity_kind: "assets:asset", name: "zone", display_label: "Irrigation zone", type: "text", position: 7, help: "Which valve/zone waters this plant, passed to the controller (e.g. “3”)." },
                { entity_kind: "assets:asset", name: "water_seconds", display_label: "Water (seconds)", type: "number", aggregate: "none", position: 8, help: "How long to run the zone each watering, in seconds." },
              ],
            },
          ],
          // The actuator wire: each plant's watering interval (water_every_days,
          // synthesised into a recurrence by the assets scanner) fires
          // assets.asset.recurred → run-command at the “Irrigation” connection
          // with THIS plant's own zone + seconds.
          wires: [
            {
              source_kind: "assets:asset",
              action_id: "digifab:run-command",
              trigger_type: "event",
              trigger_event: "assets.asset.recurred",
              args: {
                connection: "Irrigation",
                command: "run-zone",
                zone: "{{metadata.zone}}",
                seconds: "{{metadata.water_seconds}}",
              },
            },
          ],
        },
      ],
    },
  },
  {
    glyph: "🔁",
    blurb:
      "Software licences, recurring bills, domains and warranties, with renewal costs and time to cancel.",
    next_steps: [
      { label: "Add your first subscription", module: "inventory", path: "/instances/subscriptions", hint: "Cost per cycle, billing cycle, renewal date." },
    ],
    manifest: {
      id: "cobblr.flagship.subscriptions",
      catalog: "extended",
      version: "0.3.3",
      name: "Licences & subscriptions",
      description: "Track licences, subscriptions, domains and warranties with paid renewal terms and cancellation reminders.",
      author: "Cobblr",
      released_at: "2026-10-06",
      releases: [
        { version: "0.3.3", released_at: "2026-10-08", notes: "Grouped licence costs and seats add up while billing intervals and notice periods remain per record." },
        { version: "0.3.2", released_at: "2026-10-06", notes: "Track licence keys, cancellation deadlines, paid renewals and vendors, or start from a receipt draft." },
        { version: "0.3.0", released_at: "2026-10-06", notes: "Linked vendors, protected licence keys, paid renewal terms, cancellation reminders and receipt drafts." },
        { version: "0.2.7", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.2.6", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        {
          version: "0.2.5",
          released_at: "2026-10-02",
          notes: "Cost / cycle is a money field: it shows as $12.99 and takes 12.99 or $12.99.",
        },
      ],
      changelog: "Linked vendors, protected licence keys, paid renewal terms, cancellation reminders and receipt drafts.",
      requires: [{ module: "inventory" }, { module: "core-maintenance" }, { module: "core-scan" }],
      base_kind_fields_reason: "Paid terms belong to Maintenance. The annual spend view filters them to this bundle's subscription collection.",
      saved_views: [{ entity_kind: "core-maintenance:term", name: "Spend by vendor this year", view_type: "table", pinned: true, config: { filter: { parent_kind: "subscriptions:item" }, where: [{ col: "performed_at", op: ">=", value: "year-start" }, { col: "performed_at", op: "<", value: "next-year-start" }], group_by: "publisher", visible_fields: ["name", "publisher", "cost_cents", "currency", "quantity", "performed_at"] } }],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "subscriptions",
          faces: { stock: false },
          display_name: "Licences & subscriptions",
          glyph: "🔁",
          item_noun: "licence or subscription",
          hint: "Licences, recurring bills and warranties. Keep the notice period so you have time to cancel.",
          renewal_fields: { expiry: "renewal_date", cycle: "billing_cycle", custom_months: "billing_months", auto_renews: "auto_renews", notice_days: "notice_period", cost: "cost_per_cycle", quantity: "seats", publisher: "publisher" },
          wires: [
  {
    "source_kind": "inventory:part",
    "action_id": "core-maintenance:ensure-renewal",
    "trigger_type": "on-create",
    "args": {
      "expiry": "renewal_date",
      "cycle": "billing_cycle",
      "custom_months": "billing_months",
      "auto_renews": "auto_renews",
      "notice_days": "notice_period",
      "cost": "cost_per_cycle",
      "quantity": "seats",
      "publisher": "publisher"
    }
  },
  {
    "source_kind": "inventory:part",
    "action_id": "core-maintenance:ensure-renewal",
    "trigger_type": "on-update",
    "args": {
      "expiry": "renewal_date",
      "cycle": "billing_cycle",
      "custom_months": "billing_months",
      "auto_renews": "auto_renews",
      "notice_days": "notice_period",
      "cost": "cost_per_cycle",
      "quantity": "seats",
      "publisher": "publisher"
    }
  }
],
          record_templates: [
  {
    "label": "Streaming",
    "fields": {
      "category": "Subscription",
      "billing_cycle": "Monthly",
      "auto_renews": true,
      "notice_period": 0
    }
  },
  {
    "label": "Cloud storage",
    "fields": {
      "category": "Subscription",
      "billing_cycle": "Yearly",
      "auto_renews": true,
      "notice_period": 30
    }
  },
  {
    "label": "Password manager",
    "fields": {
      "category": "Subscription",
      "billing_cycle": "Yearly",
      "auto_renews": true,
      "notice_period": 30
    }
  },
  {
    "label": "Domain or DNS",
    "fields": {
      "category": "Domain",
      "billing_cycle": "Yearly",
      "auto_renews": true,
      "notice_period": 30
    }
  },
  {
    "label": "Adobe-style software",
    "fields": {
      "category": "Software licence",
      "billing_cycle": "Monthly",
      "auto_renews": true,
      "notice_period": 30
    }
  },
  {
    "label": "Autodesk-style software",
    "fields": {
      "category": "Software licence",
      "billing_cycle": "Yearly",
      "auto_renews": true,
      "notice_period": 30
    }
  }
],
          links: [
  {
    "kind": "installed-on",
    "label": "installed on",
    "inverse": "has installed",
    "to": [
      "inventory:part",
      "assets:asset",
      "machines:machine",
      "records:record"
    ]
  },
  {
    "kind": "warranty-for",
    "date_summary": { "label": "Warranty until", "field": "renewal_date", "format": "month-year" },
    "label": "warranty for",
    "inverse": "has warranty",
    "to": [
      "inventory:part",
      "assets:asset",
      "machines:machine",
      "records:record"
    ]
  }
],
          receipt_draft: { vendor_kind: "licence-vendors:item", vendor_field: "publisher", cost_field: "cost_per_cycle", cycle_field: "billing_cycle", expiry_field: "renewal_date", quantity_field: "seats", custom_months_field: "billing_months" },
          field_defs: [
  {
    "entity_kind": "inventory:part",
    "name": "category",
    "display_label": "Kind",
    "type": "text",
    "position": 1,
    "learns": false,
    "choices": [
      "Software licence",
      "Subscription",
      "Domain",
      "Warranty",
      "Insurance",
      "Membership",
      "Other"
    ]
  },
  {
    "entity_kind": "inventory:part",
    "name": "publisher",
    "display_label": "Vendor or publisher",
    "type": "relation",
    "position": 2,
    "ref_kind": "licence-vendors:item"
  },
  {
    "entity_kind": "inventory:part",
    "name": "reseller",
    "display_label": "Supplier or reseller",
    "type": "relation",
    "position": 3,
    "ref_kind": "licence-vendors:item"
  },
  {
    "entity_kind": "inventory:part",
    "name": "plan",
    "display_label": "Plan or edition",
    "type": "text",
    "position": 4
  },
  {
    "entity_kind": "inventory:part",
    "name": "seats",
    "display_label": "Seats or quantity",
    "type": "number",
    "aggregate": "sum",
    "position": 5
  },
  {
    "entity_kind": "inventory:part",
    "name": "licence_key",
    "display_label": "Licence key",
    "type": "secret",
    "position": 6
  },
  {
    "entity_kind": "inventory:part",
    "name": "account_email",
    "display_label": "Account or login email",
    "type": "text",
    "position": 7
  },
  {
    "entity_kind": "inventory:part",
    "name": "cost_per_cycle",
    "display_label": "Cost per cycle",
    "type": "money",
    "aggregate": "sum",
    "position": 8,
    "help": "Amount and currency. Paid renewals keep their own terms and costs."
  },
  {
    "entity_kind": "inventory:part",
    "name": "billing_cycle",
    "display_label": "Billing cycle",
    "type": "text",
    "position": 9,
    "learns": false,
    "choices": [
      "Monthly",
      "Yearly",
      "Custom"
    ],
    "help": "Custom repeats after the number of months below."
  },
  {
    "entity_kind": "inventory:part",
    "name": "billing_months",
    "display_label": "Custom billing months",
    "type": "number",
    "aggregate": "none",
    "position": 10,
    "help": "For a custom cycle, enter a whole number from 1 to 1000."
  },
  {
    "entity_kind": "inventory:part",
    "name": "renewal_date",
    "display_label": "Renews or expires",
    "type": "date",
    "position": 11
  },
  {
    "entity_kind": "inventory:part",
    "name": "auto_renews",
    "display_label": "Auto-renews",
    "type": "boolean",
    "position": 12
  },
  {
    "entity_kind": "inventory:part",
    "name": "notice_period",
    "display_label": "Notice period in days",
    "type": "number",
    "aggregate": "none",
    "position": 13,
    "help": "Days before renewal that cancellation must arrive. Reminders come one day before that deadline."
  },
  {
    "entity_kind": "inventory:part",
    "name": "cancel_by",
    "display_label": "Cancel by",
    "type": "computed",
    "position": 14,
    "template": "{{renewal.cancel_by}}"
  },
  {
    "entity_kind": "inventory:part",
    "name": "payment_method",
    "display_label": "Payment method",
    "type": "text",
    "position": 15,
    "field_role": "payment-method",
    "help": "Card name and last four digits only, such as Visa ending 4242. Full card numbers are refused."
  },
  {
    "entity_kind": "inventory:part",
    "name": "assigned_to",
    "display_label": "Owner or assignee",
    "type": "member",
    "position": 16,
    "field_role": "belongs-to"
  }
],
          field_overrides: [
            { entity_kind: "inventory:part", name: "cost", hidden: true },
            { entity_kind: "inventory:part", name: "sku", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", display_label: "Manage URL" },
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Provider" },
            { entity_kind: "inventory:part", name: "qty", hidden: true },
            { entity_kind: "inventory:part", name: "unit", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
  {
    "entity_kind": "inventory:part",
    "view_type": "table",
    "name": "Renewing soon",
    "pinned": true,
    "config": {
      "where": [
        {
          "col": "renewal_date",
          "op": ">=",
          "value": "today"
        },
        {
          "col": "renewal_date",
          "op": "<=",
          "value": "today+60"
        }
      ],
      "sort": [
        "renewal_date"
      ],
      "visible_fields": [
        "title",
        "publisher",
        "cost_per_cycle",
        "renewal_date",
        "cancel_by"
      ]
    }
  },
  {
    "entity_kind": "inventory:part",
    "view_type": "table",
    "name": "Auto-renewing",
    "config": {
      "filter": {
        "auto_renews": true
      },
      "sort": [
        "renewal_date"
      ],
      "visible_fields": [
        "title",
        "publisher",
        "renewal_date",
        "cancel_by",
        "notice_period"
      ]
    }
  },
  {
    "entity_kind": "inventory:part",
    "view_type": "table",
    "name": "Lapsed",
    "config": {
      "where": [
        {
          "col": "renewal_date",
          "op": "<",
          "value": "today"
        }
      ],
      "sort": [
        "-renewal_date"
      ],
      "visible_fields": [
        "title",
        "publisher",
        "renewal_date"
      ]
    }
  },
  {
    "entity_kind": "inventory:part",
    "name": "Renewal calendar",
    "view_type": "calendar",
    "config": {
      "date_field": "renewal_date",
      "title_field": "title"
    }
  }
],

        },
        {
          module: "inventory", instance_name: "licence-vendors", display_name: "Licence vendors", glyph: "🏷️", item_noun: "vendor", scan_keywords: ["software publisher", "licence vendor"], faces: { stock: false },
          field_defs: [{ entity_kind: "inventory:part", name: "website", display_label: "Website", type: "url" }],
          field_overrides: ["qty", "unit", "location", "warranty", "min_qty", "serial_number", "model_number", "manufacturer", "cost", "category"].map(name => ({ entity_kind: "inventory:part", name, hidden: true })),
        },
      ],
    },
  },
  {
    glyph: "📚",
    blurb:
      "Catalog what you collect (books, wine, records, cards, coins) grouped by condition, with paid-vs-value, so you stop buying the dupe.",
    next_steps: [
      { label: "Add your first piece", module: "inventory", path: "/instances/collections", hint: "Condition, edition/year, what you paid + value today." },
    ],
    manifest: {
      id: "cobblr.flagship.collections",
      catalog: "disabled",
      version: "0.3.6",
      name: "Collections",
      description: "Your collection as its own cover wall: condition, edition, paid vs value today, so you stop buying the dupe.",
      author: "Cobblr",
      released_at: "2026-10-02",
      releases: [
        { version: "0.3.6", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." },
        { version: "0.3.5", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.3.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        {
          version: "0.3.3",
          released_at: "2026-10-02",
          notes: "Paid and Value today are money fields: they show as $1,200 and take 1,200 or $1,200.00.",
        },
      ],
      changelog:
        "Opens as a catalog of things you own, and stays one: a number typed into one item no longer turns the whole collection into stock tracking with Use one, Used up and a reorder point. Earlier: Now its OWN table (an inventory instance), not generic Inventory with extra columns: its own nav entry, a “New piece” button, only collector fields (parts/warranty/supplier cruft hidden). Plain-language hints + a pinned “By condition” view.",
      requires: [{ module: "inventory" }],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "collections",
          faces: { stock: false },
          display_name: "Collections",
          glyph: "📚",
          item_noun: "piece",
          qty_unit: "each",
          field_defs: [
            { entity_kind: "inventory:part", name: "condition", display_label: "Condition", type: "text", position: 1, learns: false, choices: ["Mint / Sealed", "Near Mint", "Excellent", "Good", "Fair", "Poor"], help: "Collector grade; your list is grouped by this; condition drives resale value." },
            { entity_kind: "inventory:part", name: "edition", display_label: "Edition / year", type: "text", position: 2, help: "Printing/pressing/edition or year: first editions, reissues, etc." },
            { entity_kind: "inventory:part", name: "acquired_date", display_label: "Acquired", type: "date", position: 3 },
            { entity_kind: "inventory:part", name: "acquired_price", display_label: "Paid", type: "money", aggregate: "sum", position: 4 },
            { entity_kind: "inventory:part", name: "current_value", display_label: "Value today", type: "money", aggregate: "sum", position: 5, help: "Roughly what it'd sell for now, for insurance or knowing your collection's worth." },
            { entity_kind: "inventory:part", name: "signed", display_label: "Signed / sealed", type: "boolean", position: 6, help: "Tick if signed, sealed, or otherwise special, usually a value bump." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Maker / label" },
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
          ],
          saved_views: [
            // A collection is photo-first — the wall of covers IS the point, so it
            // opens on the gallery; the grouped table stays a click away.
            { entity_kind: "inventory:part", name: "Gallery", view_type: "gallery", pinned: true, config: { image_field: "image_path", caption_field: "edition" } },
            { entity_kind: "inventory:part", name: "By condition", view_type: "table", config: { group_by: "condition", visible_fields: ["title", "edition", "current_value", "acquired_date"] } },
          ],
        },
      ],
    },
  },
  {
    glyph: "🔩",
    blurb:
      "Screws, bolts, nuts, washers: thread, length, head and drive as real columns, grouped by thread, so you find an M3×8 in seconds.",
    next_steps: [
      { label: "Add your first fastener", module: "inventory", path: "/instances/fasteners", hint: "Type, thread (M3, 1/4-20…), length, head + drive, and how many you've got." },
    ],
    item_example: "a bag of M3×8 socket head screws",
    manifest: {
      id: "cobblr.flagship.fasteners",
      changelog: "Says up front that it tracks stock, so counts and Use one or Used up are there from the first item rather than after one is counted. Earlier: First catalogued release: the fastener drawer skin (length, diameter, thread, head) on inventory.",
      version: "0.1.6",
      releases: [{ version: "0.1.6", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." }, { version: "0.1.5", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.1.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Fasteners",
      description:
        "Your fastener drawers as their own table: an inventory instance with thread, length, head, drive and material pre-shaped, quantities + reorder thresholds kept, grouped by thread.",
      author: "Cobblr",
      released_at: "2026-07-02",
      requires: [{ module: "inventory" }],
      features: [
        {
          key: "labels",
          name: "Label printing",
          question: "Print QR labels for the drawers?",
          description: "Adds the Labels module + a one-tap print action on each fastener.",
          requires: [{ module: "labels" }],
          wires: [
            {
              source_kind: "inventory:part",
              action_id: "labels:print",
              trigger_type: "user-invoked",
              template:
                '{{fastener_type | default: "Fastener"}} {{thread | default: "?"}}×{{length_mm | default: "?"}} {{head | default: ""}}',
            },
          ],
        },
      ],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "fasteners",
          faces: { stock: true },
          display_name: "Fasteners",
          glyph: "🔩",
          item_noun: "fastener",
          qty_unit: "each",
          // Disambiguation-only (lint-scan-keywords): the fields' choices/help
          // already carry screw/bolt/nut/washer/M3/torx… — list only capture
          // phrasings the fields don't.
          scan_keywords: ["heat set insert", "wood screw", "machine screw", "sheet metal screw", "hardware assortment"],
          field_defs: [
            { entity_kind: "inventory:part", name: "fastener_type", display_label: "Type", type: "text", position: 1, learns: true, choices: ["Screw", "Bolt", "Nut", "Washer", "Standoff", "Threaded insert", "Rivet", "Anchor"] },
            { entity_kind: "inventory:part", name: "thread", display_label: "Thread", type: "text", position: 2, help: "M3, M5, 1/4-20, #6-32…; your list is grouped by this." },
            { entity_kind: "inventory:part", name: "length_mm", display_label: "Length (mm)", type: "number", aggregate: "none", unit: "mm", position: 3, help: "Shaft length, not counting the head. Leave blank for nuts/washers." },
            { entity_kind: "inventory:part", name: "head", display_label: "Head", type: "text", position: 4, learns: true, choices: ["Socket cap", "Button", "Countersunk (flat)", "Pan", "Hex", "Flanged", "None"] },
            { entity_kind: "inventory:part", name: "drive", display_label: "Drive", type: "text", position: 5, learns: true, choices: ["Hex (Allen)", "Phillips", "Torx", "Slotted", "External hex", "None"] },
            { entity_kind: "inventory:part", name: "material", display_label: "Material", type: "text", position: 6, learns: true, choices: ["Steel (black oxide)", "Stainless", "Zinc-plated", "Brass", "Nylon", "Titanium"] },
          ],
          field_overrides: [
            // Quantity + reorder threshold are the POINT of a fastener
            // tracker — keep qty/min_qty/location; hide the product-catalog
            // cruft a drawer of M3s never needs.
            { entity_kind: "inventory:part", name: "supplier_url", display_label: "Reorder URL" },
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "manufacturer", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By thread", view_type: "table", pinned: true, config: { group_by: "thread", visible_fields: ["title", "fastener_type", "length_mm", "head", "qty"] } },
            { entity_kind: "inventory:part", name: "Running low", view_type: "table", config: { filter: { _low_stock: true }, visible_fields: ["title", "thread", "qty", "min_qty"] } },
          ],
        },
      ],
    },
  },
  {
    glyph: "🪪",
    blurb:
      "Passport, license, registration, insurance: every document that expires, with its number + issuer. Expiry dates land on your calendar automatically.",
    next_steps: [
      { label: "Add your first document", module: "assets", path: "/instances/documents", hint: "Type, number, issuer, and the expiry date." },
    ],
    manifest: {
      id: "cobblr.flagship.documents",
      catalog: "extended",
      version: "0.2.5",
      releases: [{ version: "0.2.5", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." }, { version: "0.2.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Documents",
      description: "Every document that expires as its own table: number/issuer/expiry, grouped by type, with expiry dates on your calendar.",
      author: "Cobblr",
      released_at: "2026-06-08",
      changelog:
        "Dropped the computed “Summary” line (clutter on the form). (Now its OWN table (an assets instance), not generic Assets with extra columns) its own nav entry, a “New document” button, only the fields a document tracker needs (make/model/serial cruft hidden). Plain-language hints + a pinned “Renewals” view.",
      requires: [{ module: "assets" }],
      provides_instances: [
        {
          module: "assets",
          instance_name: "documents",
          display_name: "Documents",
          glyph: "🪪",
          item_noun: "document",
          field_defs: [
            { entity_kind: "assets:asset", name: "doc_type", display_label: "Type", type: "text", position: 1, learns: true, choices: ["Passport", "Driver's license", "Vehicle registration", "Insurance policy", "Membership", "Certification", "Visa / permit", "Warranty", "Other"], help: "What kind of document; your list is grouped by this." },
            { entity_kind: "assets:asset", name: "document_number", display_label: "Number", type: "text", position: 2, help: "The document/policy/licence number printed on it." },
            { entity_kind: "assets:asset", name: "issuer", display_label: "Issued by", type: "text", position: 3, help: "Who issued it: passport office, DMV, insurer, etc." },
            { entity_kind: "assets:asset", name: "issued_date", display_label: "Issued", type: "date", position: 4 },
            { entity_kind: "assets:asset", name: "expires_date", display_label: "Expires", type: "date", position: 5, help: "Expiry date, renew before this; it lands on your calendar." },
          ],
          field_overrides: [
            { entity_kind: "assets:asset", name: "manufacturer", hidden: true },
            { entity_kind: "assets:asset", name: "model", hidden: true },
            { entity_kind: "assets:asset", name: "serial_number", hidden: true },
            { entity_kind: "assets:asset", name: "short_name", hidden: true },
            { entity_kind: "assets:asset", name: "excitement", hidden: true },
          ],
          saved_views: [
            { entity_kind: "assets:asset", name: "Renewals", view_type: "table", pinned: true, config: { group_by: "doc_type", visible_fields: ["title", "document_number", "issuer", "expires_date"] } },
          ],
        },
      ],
    },
  },
  {
    glyph: "🐾",
    blurb:
      "Each pet's vitals + schedule: species, breed, birthday, vet, microchip, weight, and next-vet / rabies-due dates that land on your calendar.",
    next_steps: [
      { label: "Add your first pet", module: "assets", path: "/instances/pets", hint: "Species, breed, birthday, vet + vaccination dates." },
    ],
    manifest: {
      id: "cobblr.flagship.pets",
      catalog: "extended",
      version: "0.2.4",
      releases: [{ version: "0.2.4", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." }, { version: "0.2.3", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Pets",
      description: "Your pets as their own table: vitals + vet/vaccination dates (calendar-reminded), grouped by species.",
      author: "Cobblr",
      released_at: "2026-06-08",
      changelog:
        "Now its OWN table (an assets instance), not generic Assets with extra columns: its own nav entry, a “New pet” button, only pet fields (make/model/serial cruft hidden). Plain-language hints + a pinned “By species” view.",
      requires: [{ module: "assets" }],
      provides_instances: [
        {
          module: "assets",
          instance_name: "pets",
          display_name: "Pets",
          glyph: "🐾",
          item_noun: "pet",
          scan_keywords: ["leash", "collar", "litter", "kibble", "dog food", "cat food", "treats", "aquarium", "pet bed"],
          field_defs: [
            { entity_kind: "assets:asset", name: "species", display_label: "Species", type: "text", position: 1, learns: true, choices: ["Dog", "Cat", "Rabbit", "Bird", "Reptile", "Fish", "Horse", "Other"], help: "The table groups pets by this." },
            { entity_kind: "assets:asset", name: "breed", display_label: "Breed", type: "text", position: 2 },
            { entity_kind: "assets:asset", name: "birthdate", display_label: "Birthday", type: "date", position: 3 },
            { entity_kind: "assets:asset", name: "weight_kg", display_label: "Weight (kg)", type: "number", aggregate: "none", unit: "kg", position: 4, help: "Current weight, handy for dosing meds + spotting changes." },
            { entity_kind: "assets:asset", name: "vet", display_label: "Vet", type: "text", position: 5 },
            { entity_kind: "assets:asset", name: "microchip", display_label: "Microchip", type: "text", position: 6, help: "The chip ID registered to you, vets/shelters scan it to find the owner." },
            { entity_kind: "assets:asset", name: "next_vet_visit", display_label: "Next vet visit", type: "date", position: 7, help: "Next check-up, lands on your calendar." },
            { entity_kind: "assets:asset", name: "rabies_due", display_label: "Rabies due", type: "date", position: 8, help: "When the rabies vaccination is next due." },
          ],
          field_overrides: [
            { entity_kind: "assets:asset", name: "manufacturer", hidden: true },
            { entity_kind: "assets:asset", name: "model", hidden: true },
            { entity_kind: "assets:asset", name: "serial_number", hidden: true },
            { entity_kind: "assets:asset", name: "short_name", hidden: true },
            { entity_kind: "assets:asset", name: "excitement", hidden: true },
          ],
          saved_views: [
            { entity_kind: "assets:asset", name: "By species", view_type: "table", pinned: true, config: { group_by: "species", visible_fields: ["title", "breed", "weight_kg", "next_vet_visit", "rabies_due"] } },
          ],
        },
      ],
    },
  },
  {
    glyph: "🎁",
    blurb:
      "Stash gift ideas year-round: who, what occasion + its date, a link, a budget, and the idea→bought→wrapped→given pipeline. Dates hit your calendar.",
    next_steps: [
      { label: "Add your first gift idea", module: "inventory", path: "/instances/gifts", hint: "Who it's for, the occasion + its date, a budget." },
    ],
    manifest: {
      id: "cobblr.flagship.gifts-occasions",
      catalog: "disabled",
      version: "0.2.6",
      name: "Gifts & Occasions",
      description: "Gift ideas as their own table: who, occasion + date (calendar-reminded), budget, and an idea→bought→wrapped→given pipeline.",
      author: "Cobblr",
      released_at: "2026-10-02",
      releases: [
        { version: "0.2.6", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." },
        { version: "0.2.5", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.2.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        {
          version: "0.2.3",
          released_at: "2026-10-02",
          notes: "Budget is a money field: it shows as $50 and takes 50 or $50.00.",
        },
      ],
      changelog:
        "Opens as a catalog of things you own, and stays one: a number typed into one item no longer turns the whole collection into stock tracking with Use one, Used up and a reorder point. Earlier: Now its OWN table (an inventory instance), not generic Inventory with extra columns: its own nav entry, a “New gift” button, only gift-list fields (stock/parts cruft hidden). Plain-language hints + a pinned “By recipient” view.",
      requires: [{ module: "inventory" }],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "gifts",
          faces: { stock: false },
          display_name: "Gifts & Occasions",
          glyph: "🎁",
          item_noun: "gift",
          field_defs: [
            { entity_kind: "inventory:part", name: "recipient", display_label: "For", type: "text", position: 1, help: "Who the gift is for; your list is grouped by this." },
            { entity_kind: "inventory:part", name: "occasion", display_label: "Occasion", type: "text", position: 2, learns: true, choices: ["Birthday", "Christmas", "Anniversary", "Wedding", "Graduation", "Holiday", "Just because", "Other"] },
            { entity_kind: "inventory:part", name: "occasion_date", display_label: "Occasion date", type: "date", position: 3, help: "When you need it by, lands on your calendar." },
            { entity_kind: "inventory:part", name: "budget", display_label: "Budget", type: "money", aggregate: "sum", position: 4 },
            { entity_kind: "inventory:part", name: "status", display_label: "Status", type: "text", position: 5, learns: false, choices: ["Idea", "Bought", "Wrapped", "Given"], help: "Where it is in the pipeline. Idea → Bought → Wrapped → Given." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "supplier_url", display_label: "Idea link" },
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Store" },
            { entity_kind: "inventory:part", name: "cost", display_label: "Spent" },
            { entity_kind: "inventory:part", name: "qty", hidden: true },
            { entity_kind: "inventory:part", name: "unit", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By recipient", view_type: "table", pinned: true, config: { group_by: "recipient", visible_fields: ["title", "occasion", "occasion_date", "budget", "status"] } },
          ],
        },
      ],
    },
  },
  {
    glyph: "🧻",
    blurb:
      "Toiletries / cleaning / batteries hit their reorder level → auto onto the shopping list; check off after shopping → it restocks. Grouped by area.",
    next_steps: [
      { label: "Add your first supply", module: "inventory", path: "/instances/supplies", hint: "Set a reorder level so it auto-adds to your shopping list when low." },
    ],
    manifest: {
      id: "cobblr.flagship.household-supplies",
      catalog: "disabled",
      version: "0.3.4",
      name: "Household Supplies",
      description: "Your household supplies as their own table, reorder level per supply auto-adds to a shopping list on low stock; check off → it restocks. Grouped by where they live.",
      author: "Cobblr",
      released_at: "2026-09-12",
      changelog:
        "Says up front that it tracks stock, so counts and Use one or Used up are there from the first item rather than after one is counted. Earlier: Checking an item off the shopping list dates the fresh stock: bought today, good until today plus its shelf life, instead of inheriting the last lot's dates. Named for the thing, not the trick it does: “Household Supplies auto-reorder” is now just “Household Supplies” (the auto-reorder is what it DOES, and the description already says so). Earlier: “Area” became a real Location, so a thing has one place, not two, and existing area values moved over automatically; before that, “Usual pack” became “Pack size”.",
      requires: [{ module: "inventory" }, { module: "lists" }],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "supplies",
          faces: { stock: true },
          display_name: "Household Supplies",
          glyph: "🧻",
          item_noun: "supply",
          scan_keywords: ["detergent", "cleaner", "soap", "shampoo", "toothpaste", "deodorant", "paper towel", "toilet paper", "tissue", "battery", "batteries", "trash bag", "garbage bag", "sponge", "bleach", "wipes", "laundry", "dish soap", "air freshener", "light bulb"],
          qty_unit: "each",
          // Low-stock → shopping list, and check-off → restock, scoped to this
          // instance (the installer rewrites source_kind to supplies:item).
          wires: [
            { source_kind: "inventory:part", action_id: "lists:add-item", trigger_type: "event", trigger_event: "inventory.stock.low", args: { listTitle: "Shopping list" } },
            { source_kind: "inventory:part", action_id: "inventory:adjust-stock", trigger_type: "event", trigger_event: "lists.item.checked", args: { delta: 1, restock: true, reason: "Restocked, checked off the shopping list" } },
          ],
          field_defs: [
            // "Area" is deliberately NOT a field — where a supply lives is its
            // Location (the platform's canonical "where"). The migration below
            // moves any pre-0.3 area values into real Locations.
            { entity_kind: "inventory:part", name: "typical_pack", display_label: "Pack size", type: "text", position: 2, field_role: "pack", help: "How many units are in the package you scanned, e.g. a single, or a 10-pack. The pack in front of you, not a reorder estimate." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "min_qty", display_label: "Reorder at" },
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Brand" },
            { entity_kind: "inventory:part", name: "category", hidden: true },
            // `location` is NOT hidden — it's where the supply lives now.
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By area", view_type: "table", pinned: true, config: { group_by: "location", visible_fields: ["title", "qty", "unit", "typical_pack"] } },
          ],
        },
      ],
      // On upgrade from any pre-0.3 version, move each supply's old "Area" text
      // value into a real Location (find-or-create the area, file it in), then
      // drop the field. Runs once per workspace on update; idempotent.
      migrations: [
        { to_version: "0.3.0", action: "inventory:field-to-location", args: { field: "area", instance: "supplies" } },
      ],
    },
  },
  {
    glyph: "🏡🔧",
    blurb:
      "The home version of Vehicle Maintenance (furnace, water heater, HVAC filters, detectors) with service logs + next-due dates on your calendar.",
    next_steps: [
      { label: "Add your first system", module: "assets", path: "/instances/maintenance", hint: "Furnace, water heater, HVAC filter, with its next-service date." },
    ],
    manifest: {
      id: "cobblr.flagship.home-maintenance",
      catalog: "disabled",
      version: "0.3.4",
      releases: [{ version: "0.3.4", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." }, { version: "0.3.3", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." }],
      name: "Home Maintenance",
      description: "Your home's systems as their own table (furnace, water heater, HVAC filters, detectors) with service logs + next-due dates on your calendar.",
      author: "Cobblr",
      released_at: "2026-07-15",
      changelog:
        "Named for the thing, not the artefact: “Home Maintenance Schedule” is now just “Home Maintenance” (a bundle title is the noun; the schedule is one of the things inside it). Earlier: each system's “Location” became a real Location so a thing has one place not two, with existing values moved over automatically; before that, Home Maintenance became its OWN table with only the fields a maintenance schedule needs.",
      requires: [{ module: "assets" }, { module: "core-maintenance" }],
      provides_instances: [
        {
          module: "assets",
          instance_name: "maintenance",
          display_name: "Home Maintenance",
          glyph: "🔧",
          item_noun: "system",
          field_defs: [
            // "Location" is deliberately NOT a field — where a system lives is
            // its Location (the platform's canonical "where", native on assets).
            // The migration below moves any pre-0.3 location values into real
            // Locations.
            { entity_kind: "assets:asset", name: "system_type", display_label: "System", type: "text", position: 1, learns: true, choices: ["Furnace", "Air conditioner", "Water heater", "HVAC filter", "Smoke / CO detector", "Gutters", "Sump pump", "Dishwasher", "Washer", "Dryer", "Refrigerator", "Garage door", "Other"], help: "Which home system; your list is grouped by this." },
            { entity_kind: "assets:asset", name: "installed_date", display_label: "Installed", type: "date", position: 3 },
            { entity_kind: "assets:asset", name: "filter_size", display_label: "Filter / part size", type: "text", position: 4, help: "The filter or replacement-part size to buy, e.g. “16×25×1” for a furnace filter." },
          ],
          field_overrides: [
            { entity_kind: "assets:asset", name: "manufacturer", display_label: "Brand" },
            { entity_kind: "assets:asset", name: "model", display_label: "Model" },
            { entity_kind: "assets:asset", name: "short_name", hidden: true },
            { entity_kind: "assets:asset", name: "type", hidden: true },
            { entity_kind: "assets:asset", name: "serial_number", hidden: true },
            { entity_kind: "assets:asset", name: "excitement", hidden: true },
          ],
          saved_views: [
            { entity_kind: "assets:asset", name: "By system", view_type: "table", pinned: true, config: { group_by: "system_type", visible_fields: ["title", "installed_date", "filter_size"] } },
          ],
        },
      ],
      // On upgrade from any pre-0.3 version, move each system's old "Location"
      // text value into a real Location (find-or-create the area, file it in),
      // then drop the field. Runs once per workspace on update; idempotent.
      migrations: [
        { to_version: "0.3.0", action: "assets:field-to-location", args: { field: "location", instance: "maintenance" } },
      ],
    },
  },
  {
    // Your closet as its own table; the visual outfit builder lives in the
    // companion Outfit Planner app (a Tier-B custom app that reads this
    // instance). Title is the noun ("Wardrobe"); planning is an opt-in feature.
    glyph: "👗",
    blurb:
      "Your closet as its own table: every garment by type, colour, season + a photo, grouped by type. Turn on Outfits to plan looks by occasion + date (and drag garments onto a figure in the Outfit Planner app).",
    next_steps: [
      { label: "Add your first garment", module: "inventory", path: "/instances/wardrobe", hint: "Type, colour, season, snap a photo so it shows in the closet." },
    ],
    manifest: {
      id: "cobblr.flagship.wardrobe",
      catalog: "extended",
      version: "0.1.8",
      name: "Wardrobe",
      description: "Catalog your clothing as its own table (type, colour, season, formality, a photo each) grouped by type. Optional Outfits table for planning looks.",
      author: "Cobblr",
      released_at: "2026-10-27",
      changelog:
        "The Outfit Planner reads in plain sentences. Earlier: Opens as a catalog of things you own, and stays one: a number typed into one item no longer turns the whole collection into stock tracking with Use one, Used up and a reorder point. Earlier: First release: your wardrobe as its own inventory table (a “New garment” button, only clothing fields, the parts/stock cruft hidden), with a pinned “By type” view + plain-language hints. Turn on Outfits to plan looks by occasion + the date you'll wear them (they land on your calendar); the Outfit Planner app drags garments onto a figure.",
      releases: [
        { version: "0.1.8", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." },
        { version: "0.1.7", released_at: "2026-10-27", notes: "Saving or deleting a look from an older Outfit Planner explains the conflict and keeps newer saved looks." },
        { version: "0.1.6", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        { version: "0.1.5", released_at: "2026-09-30", notes: "The Outfit Planner reads in plain sentences." },
      ],
      requires: [{ module: "inventory" }],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "wardrobe",
          faces: { stock: false },
          display_name: "Wardrobe",
          glyph: "👗",
          item_noun: "garment",
          scan_keywords: ["shirt", "pants", "jeans", "jacket", "coat", "sweater", "socks", "shoes", "sneakers", "boots", "dress", "skirt", "hat", "gloves", "belt", "hoodie", "scarf"],
          qty_unit: "each",
          field_defs: [
            { entity_kind: "inventory:part", name: "garment_type", display_label: "Type", type: "text", position: 1, learns: true, choices: ["Top", "Bottom", "Dress", "Outerwear", "Shoes", "Bag", "Accessory", "Jewelry", "Activewear", "Underwear", "Other"], help: "What kind of piece, the closet groups by this." },
            { entity_kind: "inventory:part", name: "color", display_label: "Colour", type: "text", position: 2, renderer: "color-hex", help: "Pick a swatch so the closet shows the colour at a glance." },
            { entity_kind: "inventory:part", name: "season", display_label: "Season", type: "text", position: 3, learns: false, choices: ["Spring", "Summer", "Fall", "Winter", "All-season"], help: "When you wear it, filter to the right season fast." },
            { entity_kind: "inventory:part", name: "formality", display_label: "Formality", type: "text", position: 4, learns: false, choices: ["Loungewear", "Casual", "Smart casual", "Work", "Formal", "Athletic"], help: "How dressed-up it is, for building work vs weekend looks." },
            { entity_kind: "inventory:part", name: "fabric", display_label: "Fabric", type: "text", position: 5, learns: true, choices: ["Cotton", "Wool", "Linen", "Denim", "Leather", "Silk", "Knit", "Synthetic", "Blend", "Other"], help: "Main material, handy for care + seasonality." },
            { entity_kind: "inventory:part", name: "size", display_label: "Size", type: "text", position: 6 },
            { entity_kind: "inventory:part", name: "last_worn", display_label: "Last worn", type: "date", position: 7, help: "Update when you wear it, surfaces the pieces you never reach for." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Brand" },
            { entity_kind: "inventory:part", name: "cost", display_label: "Paid" },
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By type", view_type: "table", pinned: true, config: { group_by: "garment_type", visible_fields: ["title", "color", "season", "formality", "manufacturer"] } },
            { entity_kind: "inventory:part", name: "By season", view_type: "table", config: { group_by: "season", visible_fields: ["title", "garment_type", "color", "formality"] } },
          ],
        },
      ],
      features: [
        {
          key: "outfits",
          name: "Outfit planning",
          question: "Plan outfits from your wardrobe?",
          description:
            "Adds an 'Outfits' table (each look by occasion + the date you'll wear it (so it lands on your calendar)) plus the Outfit Planner app, where you drag garments onto a figure to compose a look visually.",
          default: true,
          // The Outfit Planner app needs core-apps (the App Player) enabled.
          requires: [{ module: "projects" }, { module: "core-apps" }],
          next_steps: [
            { label: "Open the Outfit Planner", module: "core-apps", path: "/app/outfit-planner", hint: "Drag garments onto a figure and save the look." },
            { label: "Plan an outfit", module: "projects", path: "/instances/outfits", hint: "Name the look, set the occasion + when you'll wear it." },
          ],
          // Seed the Outfit Planner app (a Tier-B custom block reading the
          // Wardrobe instance). See web/src/lib/outfit-planner-app.ts.
          provides_apps: [
            {
              slug: "outfit-planner",
              name: "Outfit Planner",
              icon: "👗",
              pages: [
                { slug: "plan", title: "Plan an outfit", blocks: [{ type: "custom", html: OUTFIT_PLANNER_HTML, height: 760 }] },
              ],
            },
          ],
          provides_instances: [
            {
              module: "projects",
              instance_name: "outfits",
              display_name: "Outfits",
              glyph: "👚",
              item_noun: "outfit",
              field_defs: [
                { entity_kind: "projects:project", name: "occasion", display_label: "Occasion", type: "text", position: 1, learns: true, choices: ["Everyday", "Work", "Date", "Event", "Travel", "Workout", "Special"], help: "What the look is for; your list is grouped by this." },
                { entity_kind: "projects:project", name: "wear_date", display_label: "Wear on", type: "date", position: 2, help: "When you'll wear it, lands on your calendar as “what to wear”." },
                { entity_kind: "projects:project", name: "pieces", display_label: "Pieces", type: "text", position: 3, help: "The garments in this look: jot them here, or build it visually in the Outfit Planner app." },
              ],
              saved_views: [
                { entity_kind: "projects:project", name: "By occasion", view_type: "table", pinned: true, config: { group_by: "occasion", visible_fields: ["title", "occasion", "wear_date"] } },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    // The Cataloging Bench (Phase 1). Your CNC tooling as its own table, plus a
    // guided "Bench" Tier-B app that captures an unknown tool's measurements +
    // observations + bin and composes its spec — no manual data entry. See
    // docs/product/cataloging-bench.md. The bench app needs core-apps (the App
    // Player); the commit goes through inventory's `bench-commit` action.
    glyph: "🔧",
    blurb:
      "Organize your CNC tooling (end mills, drills, taps) without typing. The guided Bench app walks each unknown tool through measure → weigh → observe → photograph → bin, composes its spec, and files it. AI enriches the name when a provider is connected.",
    next_steps: [
      { label: "Open the Bench", module: "core-apps", path: "/app/cataloging-bench", hint: "Run an unknown tool through measure → weigh → observe → bin: no typing." },
      { label: "See your Tooling table", module: "inventory", path: "/instances/tooling", hint: "Every tool by type, with its spec + which bin it's in." },
    ],
    manifest: {
      id: "cobblr.flagship.cnc-tooling",
      catalog: "extended",
      version: "0.2.8",
      name: "CNC Tooling",
      description:
        "Your CNC tooling as its own table (end mills, drills, taps, reamers, inserts) by type/diameter/flutes/material, with the bin each lives in. Ships the guided Cataloging Bench app: capture an unknown tool's measurements + observations and it composes the spec for you (AI-enriched when a provider is connected).",
      author: "Cobblr",
      released_at: "2026-09-30",
      changelog:
        "The Cataloging Bench reads in plain sentences. Earlier: Says up front that it tracks stock, so counts and Use one or Used up are there from the first item rather than after one is counted. Earlier: The guided Cataloging Bench: measure (caliper) → weigh (scale) → observe → photograph → bin, hands-busy, no typing, with a live edge mode that streams real readings from an on-site agent. The structured spec is composed deterministically; a best-effort multimodal AI identify enriches the name/brand from the measurements when a provider is connected. Built on two GENERIC capabilities the bench app wires together, inventory:create-item + core-scan:identify, not a bench-specific module action. See docs/product/cataloging-bench.md.",
      releases: [
        { version: "0.2.8", released_at: "2026-11-19", notes: "Field help says your list is grouped by this, in plain words, instead of naming a table." },
        { version: "0.2.7", released_at: "2026-10-13", notes: "The Bench shows save failures and keeps captured measurements and photos for another attempt." },
        { version: "0.2.6", released_at: "2026-10-12", notes: "The Cataloging Bench keeps the photo it captures: the saved tool opens with it, in its picture and its Photos." },
        { version: "0.2.5", released_at: "2026-10-07", notes: "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { version: "0.2.4", released_at: "2026-10-02", notes: "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before." },
        { version: "0.2.3", released_at: "2026-09-30", notes: "The Cataloging Bench reads in plain sentences." },
      ],
      requires: [{ module: "inventory" }, { module: "core-apps" }, { module: "core-scan" }],
      provides_instances: [
        {
          module: "inventory",
          instance_name: "tooling",
          faces: { stock: true },
          display_name: "Tooling",
          glyph: "🔧",
          item_noun: "tool",
          qty_unit: "each",
          field_defs: [
            { entity_kind: "inventory:part", name: "tool_type", display_label: "Type", type: "text", position: 1, learns: true, choices: ["End mill", "Drill", "Tap", "Reamer", "Insert", "Collet", "Other"], help: "What kind of tool; your list is grouped by this." },
            { entity_kind: "inventory:part", name: "diameter_mm", display_label: "Diameter (mm)", type: "number", aggregate: "none", unit: "mm", position: 2, help: "Cutting diameter, from the calipers." },
            { entity_kind: "inventory:part", name: "shank_dia_mm", display_label: "Shank (mm)", type: "number", aggregate: "none", unit: "mm", position: 3, help: "Shank diameter, the size your collet/holder needs." },
            { entity_kind: "inventory:part", name: "overall_length_mm", display_label: "Overall length (mm)", type: "number", aggregate: "none", unit: "mm", position: 4, help: "Tip to end, for reach + holder clearance." },
            { entity_kind: "inventory:part", name: "flute_length_mm", display_label: "Flute length (mm)", type: "number", aggregate: "none", unit: "mm", position: 5, help: "Length of cut." },
            { entity_kind: "inventory:part", name: "flute_count", display_label: "Flutes", type: "number", aggregate: "none", position: 6, help: "Number of flutes / lands." },
            { entity_kind: "inventory:part", name: "end_type", display_label: "End", type: "text", position: 7, learns: false, choices: ["Square", "Ball", "Corner-radius", "Chamfer", "Drill point"], help: "Geometry of the cutting end." },
            { entity_kind: "inventory:part", name: "material", display_label: "Material", type: "text", position: 8, learns: true, choices: ["Carbide", "HSS", "Cobalt", "Other"], help: "What the tool is made of." },
            { entity_kind: "inventory:part", name: "coating", display_label: "Coating", type: "text", position: 9, learns: true, choices: ["Uncoated", "TiN", "TiCN", "TiAlN", "AlTiN", "DLC", "Other"], help: "Surface coating, if any." },
            { entity_kind: "inventory:part", name: "weight_g", display_label: "Weight (g)", type: "number", aggregate: "per_unit", unit: "g", position: 10, help: "From the scale, helps the AI tell carbide from HSS." },
            { entity_kind: "inventory:part", name: "bin", display_label: "Bin", type: "text", position: 11, help: "Where it physically lives. “Bin 1 / Comp 6”. Set at the bench." },
          ],
          field_overrides: [
            { entity_kind: "inventory:part", name: "manufacturer", display_label: "Brand" },
            { entity_kind: "inventory:part", name: "category", hidden: true },
            { entity_kind: "inventory:part", name: "location", hidden: true },
            { entity_kind: "inventory:part", name: "warranty", hidden: true },
            { entity_kind: "inventory:part", name: "min_qty", hidden: true },
            { entity_kind: "inventory:part", name: "supplier_url", hidden: true },
            { entity_kind: "inventory:part", name: "serial_number", hidden: true },
            { entity_kind: "inventory:part", name: "model_number", hidden: true },
          ],
          saved_views: [
            { entity_kind: "inventory:part", name: "By type", view_type: "table", pinned: true, config: { group_by: "tool_type", visible_fields: ["title", "diameter_mm", "flute_count", "end_type", "material", "bin"] } },
            { entity_kind: "inventory:part", name: "By bin", view_type: "table", config: { group_by: "bin", visible_fields: ["title", "tool_type", "diameter_mm", "material"] } },
          ],
        },
      ],
      // The guided capture app — a Tier-B custom block reading nothing and
      // committing via inventory:bench-commit. See web/src/lib/bench-app.ts.
      provides_apps: [
        {
          slug: "cataloging-bench",
          name: "Cataloging Bench",
          icon: "🔧",
          pages: [
            { slug: "bench", title: "The bench", blocks: [{ type: "custom", html: CATALOGING_BENCH_HTML, height: 720 }] },
          ],
        },
      ],
    },
  },
  {
    glyph: "🚗",
    blurb:
      "Vehicles as their own table - make/model/year, VIN, mileage, plate - with service logs and next-due dates on your calendar.",
    item_example: "your car (scan the VIN)",
    manifest: {
      "id": "cobblr.flagship.vehicles",
      "name": "Vehicles",
      "version": "0.4.10",
      "description": "Your vehicles as their own table - make/model/year, VIN, mileage, plate - with service logs (oil, tires, brakes) and next-due dates on your calendar. Replaces a glovebox folder of receipts and a sticky note on the windshield.",
      "author": "Cobblr",
      "released_at": "2026-12-21",
      "changelog": "Mileage counts as the vehicle's use, so a bill of sale's odometer reading fills it when it is empty, and a service schedule can fall due every so many miles. Earlier changes below.: The licence plate is a vehicle's identity, like its VIN: two scans with different plates are never taken for one car, and a typed plate finds the car you already have. Earlier changes below.: Renamed to Vehicles and given its OWN table (an assets instance), not generic Assets with extra columns - its own nav entry, a “New vehicle” button, and only the fields a vehicle needs (VIN, make, model, year, trim, mileage, fuel, color). Service logs come from core-maintenance; scan a VIN and it fills the whole record.",
      "releases": [
        { "version": "0.4.10", "released_at": "2026-12-21", "notes": "The word model no longer sends a scan to Vehicles: 3D Printers keeps it for the 3D models you save." },
        { "version": "0.4.9", "released_at": "2026-10-07", "notes": "A group's summary adds up only what adds up: a length or a weight per item is totalled as length or weight times how many you have, and a year, a size or a temperature is no longer summed." },
        { "version": "0.4.8", "released_at": "2026-10-05", "notes": "Track registration and inspection expiry dates, renew without losing time, and choose when reminders arrive." },
        { "version": "0.4.5", "released_at": "2026-10-02", "notes": "A vehicle fills its empty Model, Year and Trim from its VIN and its name (\"Yamaha YZF-R3, Blue\" says the model), never over what you typed, with an Undo. Bought from is who sold it, so the place you found it and the person you bought it from are kept as two things." },
        { "version": "0.4.4", "released_at": "2026-10-02", "notes": "A dropdown says whether a value you type is remembered as a choice for next time; the open ones (a brand, a vendor, a material) offer what you typed before. Setting a service schedule offers the usual jobs (oil change, tire rotation, brake pads and more) beside the ones you have logged." },
        {
          "version": "0.4.3",
          "released_at": "2026-10-02",
          "notes": "Mileage counts as the vehicle's use, so a bill of sale's odometer reading fills it when it is empty, and a service schedule can fall due every so many miles."
        }
      ],
      "requires": [
        {
          "module": "assets"
        },
        {
          "module": "core-maintenance"
        }
      ],
      "provides_instances": [
        {
          "module": "assets",
          "instance_name": "vehicles",
          "service_tasks": ["Oil change", "Oil filter", "Air filter", "Cabin air filter", "Tire rotation", "Tire pressure check", "Brake pads", "Brake fluid", "Coolant flush", "Spark plugs", "Transmission fluid", "Chain clean and lube", "Battery check", "Wiper blades", "Inspection / registration"],
          "display_name": "Vehicles",
          "wires": [
            {
              "source_kind": "vehicles:item",
              "action_id": "core-scan:fill-known",
              "says": "A new vehicle fills its empty Model, Year and Trim from its VIN and its name.",
              "trigger_type": "event",
              "trigger_event": "assets.asset.created"
            },
            {
              "source_kind": "vehicles:item",
              "action_id": "core-scan:fill-known",
              "says": "Entering a VIN fills the vehicle's empty Model, Year and Trim from it.",
              "trigger_type": "event",
              "trigger_event": "assets.asset.updated"
            }
          ],
          "glyph": "🚗",
          "item_noun": "vehicle",
          "scan_keywords": [
            "vin",
            "vehicle",
            "car",
            "truck",
            "suv",
            "van",
            "minivan",
            "sedan",
            "coupe",
            "hatchback",
            "motorcycle",
            "automobile",
            "odometer",
            "mileage",
            "license plate",
            "make",
            "engine"
          ],
          "field_defs": [
            {
              "entity_kind": "assets:asset",
              "name": "year",
              "display_label": "Year",
              "type": "number",
              "aggregate": "none",
              "position": 1,
              "decode_role": "decode:year"
            },
            {
              "entity_kind": "assets:asset",
              "name": "trim",
              "display_label": "Trim",
              "type": "text",
              "position": 2,
              "help": "The trim level - e.g. EX, Sport, Limited. Filled from a VIN decode when available.",
              "decode_role": "decode:trim"
            },
            {
              "entity_kind": "assets:asset",
              "name": "license_plate",
              "display_label": "License plate",
              "type": "text",
              "position": 3,
              "field_role": "identifier"
            },
            {
              "entity_kind": "assets:asset",
              "name": "mileage",
              "display_label": "Mileage",
              "type": "number",
              "aggregate": "none",
              "position": 4,
              "help": "Current odometer reading - service schedules count from this.",
              "field_role": "usage"
            },
            {
              "entity_kind": "assets:asset",
              "name": "fuel_type",
              "display_label": "Fuel",
              "type": "text",
              "position": 5,
              "learns": false, "choices": [
                "Gas",
                "Diesel",
                "Hybrid",
                "Electric"
              ],
              "decode_role": "decode:fuel_type"
            },
            {
              "entity_kind": "assets:asset",
              "name": "color",
              "display_label": "Color",
              "type": "text",
              "position": 6
            },
            {"entity_kind": "assets:asset", "name": "registration_expires", "display_label": "Registration expires", "type": "date", "position": 7},
            {"entity_kind": "assets:asset", "name": "registration_number", "display_label": "Registration number", "type": "text", "field_role": "identifier", "position": 8},
            {"entity_kind": "assets:asset", "name": "registration_state", "display_label": "Registration region", "type": "text", "position": 9},
            {"entity_kind": "assets:asset", "name": "inspection_expires", "display_label": "Inspection expires", "type": "date", "position": 10},
            {"entity_kind": "assets:asset", "name": "inspection_station", "display_label": "Inspection station", "type": "text", "position": 11}
          ],
          "field_overrides": [
            {
              "entity_kind": "assets:asset",
              "name": "manufacturer",
              "display_label": "Make",
              "decode_role": "decode:make"
            },
            {
              "entity_kind": "assets:asset",
              "name": "model",
              "display_label": "Model",
              "decode_role": "decode:model"
            },
            {
              "entity_kind": "assets:asset",
              "name": "serial_number",
              "display_label": "VIN",
              "decode_role": "identifier:vin"
            },
            {
              "entity_kind": "assets:asset",
              "name": "vendor",
              "field_role": "seller"
            },
            {
              "entity_kind": "assets:asset",
              "name": "short_name",
              "hidden": true
            },
            {
              "entity_kind": "assets:asset",
              "name": "type",
              "hidden": true
            },
            {
              "entity_kind": "assets:asset",
              "name": "quantity",
              "hidden": true
            },
            {
              "entity_kind": "assets:asset",
              "name": "excitement",
              "hidden": true
            },
            {
              "entity_kind": "assets:asset",
              "name": "last_service_at",
              "hidden": true
            }
          ],
          "saved_views": [
            {
              "entity_kind": "assets:asset",
              "name": "By make",
              "view_type": "table",
              "pinned": true,
              "config": {
                "group_by": "manufacturer",
                "visible_fields": [
                  "title",
                  "year",
                  "model",
                  "mileage",
                  "fuel_type"
                ]
              }
            }
          ]
        }
      ],
      "features": [
        {
          "key": "connected-car",
          "name": "Connected car (auto-mileage)",
          "question": "Does a device report your mileage?",
          "description": "Let the car update its own odometer. Point anything that can POST JSON - an OBD reader via a phone app, a WiFi OBD device through Home Assistant, or a telematics service webhook - at a Cobblr inbound webhook (Configuration → Integrations → Inbound tokens) with a body like {\"vehicle\": \"Honda Civic\", \"odometer\": 48650}. The shipped wire matches the vehicle by name and writes the mileage; service schedules and the calendar react to the new reading. Add more keys to the payload and the wire to sync other fields (fuel level, battery health, …).",
          "default": false,
          "wires": [
            {
              "source_kind": "assets:asset",
              "action_id": "assets:update-fields",
              "trigger_type": "event",
              "trigger_event": "core-integrations.inbound.received",
              "target": "none",
              "args": {
                "asset": "{{event.body.vehicle}}",
                "mileage": "{{event.body.odometer}}"
              }
            }
          ]
        }
      ]
    },
  },
  {
    glyph: "🧱",
    blurb:
      "The six Rebrickable reference catalogs (themes, colors, parts, sets, minifigs, part categories) with the right renderer per field - schema config; load rows via the CSV importer.",
    manifest: {
      "id": "cobblr.community.rebrickable-catalogs",
      "released_at": "2026-07-13",
      "changelog": "First catalogued release: the six Rebrickable reference catalogs with per-field renderers (schema config; rows load via the CSV importer).",
      "version": "0.5.0",
      "name": "Rebrickable Catalogs",
      "description": "Installs the six Rebrickable reference catalogs (themes, part categories, colors, parts, sets, minifigs) with pre-configured renderers: color swatches for the colors palette, image thumbs for sets + minifigs, year columns formatted as years. Row data is loaded separately via the CSV importer or scripts/seed-rebrickable.mjs.",
      "author": "Cobblr community",
      "readme_md": "# Rebrickable catalogs\n\nSix reference catalogs sourced from [Rebrickable's public CSV dumps](https://rebrickable.com/downloads/). The bundle ships the **schema config only** - id columns, title columns, image columns, hero swatch for the colors palette, and the right renderer per field.\n\n## Catalogs installed\n\n| Catalog | Rows | Notes |\n|---|---|---|\n| Themes | ~500 | Bionicle, Star Wars, City, etc. |\n| Part categories | ~75 | Bricks, plates, slopes, tiles, … |\n| Colors | ~280 | Big swatch on every card via `hero_field=rgb` + `hero_renderer=color-hex`. |\n| Parts | ~62,000 | Individual LEGO elements. Image enrichment via `inventory_parts.csv.gz` (see seeder). |\n| Sets | ~27,000 | Has `img_url` from Rebrickable's CDN. |\n| Minifigs | ~17,000 | Has `img_url`; broken URLs fall back to a placeholder. |\n\n## Loading the data\n\nThis bundle is the *configuration*, not the rows. To load rows:\n\n```bash\nnode scripts/seed-rebrickable.mjs\n```\n\nThe seeder logs in as the demo user, finds the workspace with this bundle installed, and CSV-imports each catalog from Rebrickable's CDN. It runs idempotently - re-running refreshes the rows.",
      "requires": [],
      "catalogs": [
        {
          "external_id": "rebrickable-themes",
          "name": "Rebrickable themes",
          "description": "LEGO themes - Bionicle, Star Wars, City, Town, Castle, etc. Reference taxonomy; not directly bindable to inventory items (sets reference themes).",
          "source_url": "https://cdn.rebrickable.com/media/downloads/themes.csv.gz",
          "schema": {
            "id_column": "id",
            "title_column": "name",
            "bindable_to_kinds": [],
            "semantic_type": "lego.theme"
          }
        },
        {
          "external_id": "rebrickable-part-categories",
          "name": "Rebrickable part categories",
          "description": "Part categories - bricks, plates, slopes, tiles, minifig parts, etc. Reference taxonomy; not directly bindable.",
          "source_url": "https://cdn.rebrickable.com/media/downloads/part_categories.csv.gz",
          "schema": {
            "id_column": "id",
            "title_column": "name",
            "bindable_to_kinds": [],
            "semantic_type": "lego.part-category"
          }
        },
        {
          "external_id": "rebrickable-colors",
          "name": "Rebrickable colors",
          "description": "Every LEGO color Rebrickable tracks. The card renders a big swatch in the image slot via hero_field=rgb + hero_renderer=color-hex.",
          "source_url": "https://cdn.rebrickable.com/media/downloads/colors.csv.gz",
          "schema": {
            "id_column": "id",
            "title_column": "name",
            "hero_field": "rgb",
            "hero_renderer": "color-hex",
            "field_renderers": {
              "is_trans": "boolean"
            },
            "field_labels": {
              "is_trans": "Transparent",
              "num_parts": "Used in parts",
              "num_sets": "Used in sets",
              "y1": "First seen",
              "y2": "Last seen"
            },
            "bindable_to_kinds": [],
            "semantic_type": "lego.color"
          }
        },
        {
          "external_id": "rebrickable-parts",
          "name": "Rebrickable parts",
          "description": "Individual LEGO parts (~62k rows). image_column points at img_url, populated by the seeder from inventory_parts.csv.gz.",
          "source_url": "https://cdn.rebrickable.com/media/downloads/parts.csv.gz",
          "schema": {
            "id_column": "part_num",
            "title_column": "name",
            "image_column": "img_url",
            "field_labels": {
              "part_num": "Part number",
              "part_cat_id": "Category",
              "part_material": "Material",
              "img_url": "Image"
            },
            "bindable_to_kinds": [
              "inventory:part"
            ],
            "semantic_type": "lego.part"
          }
        },
        {
          "external_id": "rebrickable-sets",
          "name": "Rebrickable sets",
          "description": "LEGO sets (~27k rows). Each has an img_url on Rebrickable's CDN.",
          "source_url": "https://cdn.rebrickable.com/media/downloads/sets.csv.gz",
          "schema": {
            "id_column": "set_num",
            "title_column": "name",
            "image_column": "img_url",
            "field_renderers": {
              "year": "year",
              "img_url": "url-link"
            },
            "field_labels": {
              "set_num": "Set number",
              "theme_id": "Theme",
              "num_parts": "Pieces",
              "year": "Year",
              "img_url": "Image"
            },
            "bindable_to_kinds": [
              "inventory:part"
            ],
            "semantic_type": "lego.set"
          }
        },
        {
          "external_id": "rebrickable-minifigs",
          "name": "Rebrickable minifigs",
          "description": "Minifigure catalog (~17k rows). Some img_urls 404 on the CDN - those degrade to a placeholder.",
          "source_url": "https://cdn.rebrickable.com/media/downloads/minifigs.csv.gz",
          "schema": {
            "id_column": "fig_num",
            "title_column": "name",
            "image_column": "img_url",
            "field_renderers": {
              "img_url": "url-link"
            },
            "field_labels": {
              "fig_num": "Figure number",
              "num_parts": "Pieces",
              "img_url": "Image"
            },
            "bindable_to_kinds": [
              "inventory:part"
            ],
            "semantic_type": "lego.minifig"
          }
        },
        {
          "external_id": "rebrickable-inventory-parts",
          "name": "Rebrickable set inventories",
          "description": "The set BOM: every (set_inventory, part_num, color_id) tuple with quantity + img_url. ~5M rows. Powers the 'what parts does set X contain' lookup and the 'what am I still missing' restoration workflow. Excluded from the global quick-add typeahead because the row count would drown out the real catalogs. The seeder synthesises a row_id = '<inventory_id>-<part_num>-<color_id>-<is_spare>' column on import so each tuple gets its own external_id.",
          "source_url": "https://cdn.rebrickable.com/media/downloads/inventory_parts.csv.gz",
          "schema": {
            "id_column": "row_id",
            "title_column": "part_num",
            "image_column": "img_url",
            "field_renderers": {
              "img_url": "url-link",
              "is_spare": "boolean"
            },
            "field_labels": {
              "row_id": "Row ID",
              "inventory_id": "Set inventory",
              "set_num": "Set number",
              "part_num": "Part number",
              "color_id": "Color",
              "is_spare": "Spare",
              "img_url": "Image"
            },
            "exclude_from_global_search": true,
            "bindable_to_kinds": [],
            "semantic_type": "lego.bom"
          }
        }
      ],
      "catalog": "extended"
    },
  },

  {
    glyph: "🦾",
    blurb: "Keep your robot arms: maker, reach and payload, the controller, its programs and what each arm is known to work with.",
    next_steps: [{ label: "Add your first robot arm", module: "machines", path: "/instances/robot-arms", hint: "Keep one record for each robot arm." }],
    manifest: {
      id: "cobblr.community.robot-arms", catalog: "extended", version: "0.1.0", name: "Robot Arms", author: "Cobblr", released_at: "2026-10-17",
      description: "Keep your robot arms: maker, reach and payload, the controller, its programs and what each arm is known to work with.",
      changelog: "Keep your robot arms: maker, reach and payload, the controller, its programs and what each arm is known to work with.",
      releases: [{ version: "0.1.0", released_at: "2026-10-17", notes: "Keep your robot arms: maker, reach and payload, the controller, its programs and what each arm is known to work with." }],
      requires: [{ module: "machines" }],
      features: [{
        key: "digifab", name: "Follow your arms' controllers", question: "Want to see each arm's state and programs from its controller?", default: true, requires: [{ module: "digifab" }],
        description: "Adds the arm's page panel and its station: connection, mode, program and safety state read from the controller through your shop's bridge, the programs it holds, and Load, Start and Stop at the cell. It never moves an arm or clears a stop.",
      }],
      provides_instances: [{
        module: "machines", instance_name: "robot-arms", display_name: "Robot Arms", item_noun: "robot arm", glyph: "🦾",
        scan_keywords: ["robot arm", "cobot", "industrial robot"],
        field_defs: [
          { entity_kind: "machines:machine", name: "reach_mm", display_label: "Reach (mm)", type: "number", aggregate: "none", position: 1 },
          { entity_kind: "machines:machine", name: "payload_kg", display_label: "Payload (kg)", type: "number", aggregate: "none", position: 2 },
          { entity_kind: "machines:machine", name: "controller", display_label: "Controller", type: "text", position: 3, learns: true, choices: ["UR CB3", "UR e-Series", "FANUC R-30iB Plus", "KUKA KR C4", "KUKA KR C5", "ABB IRC5", "ABB OmniCore", "Doosan", "Dobot", "Elite"] },
          { entity_kind: "machines:machine", name: "cell", display_label: "Cell", type: "text", position: 4, learns: true },
        ],
        saved_views: [{ entity_kind: "machines:machine", name: "My robot arms", view_type: "table", pinned: true, config: { visible_fields: ["title", "reach_mm", "payload_kg", "controller", "cell"] } }],
      }],
    },
  },
];

/** The CURRENT label a bundle declares for a next-step `path`. Setup cards are
 *  cached in localStorage at install time, so a copy change to a next_steps
 *  label wouldn't otherwise reach an existing card — the renderer prefers this
 *  live label over the cached one (matched by path). */
let _nextStepLabelByPath: Map<string, string> | null = null;
export function liveNextStepLabel(path: string | undefined): string | undefined {
  if (!path) return undefined;
  if (!_nextStepLabelByPath) {
    _nextStepLabelByPath = new Map();
    for (const b of FEATURED_BUNDLES) {
      for (const s of b.next_steps ?? []) if (s.path) _nextStepLabelByPath.set(s.path, s.label);
      for (const f of b.manifest.features ?? [])
        for (const s of f.next_steps ?? []) if (s.path) _nextStepLabelByPath.set(s.path, s.label);
    }
  }
  return _nextStepLabelByPath.get(path);
}
