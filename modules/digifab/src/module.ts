// digifab — Digital Fabrication. Connect to the software that runs your
// machines (FDM Monster, OctoPrint, …), send a file to be made, and track
// the job to completion. Server-to-server over the machine manager's REST
// API. It sends files and a few guarded controls (stop, pause, home, heat); it holds no device handle (coordinate-not-control).
// The driver layer (MachineDriver interface + fdm-monster + mock) is in
// ./drivers; this is the connection registry + its HTTP surface.

import { defineModule } from "@cobblr/platform-contract";
import { DIGIFAB_APP_SOURCES } from "./app-sources.js";
import { FAMILY_ACTIONS, FAMILY_NOTIFICATIONS, FAMILY_PANELS, FAMILY_PARTS } from "./families/manifests.js";

export default defineModule({
  name: "digifab",
  version: "0.70.0",
  displayName: "Digital Fabrication",
  description:
    "Send a design to the software that runs your machine (FDM Monster, OctoPrint and others) and follow the job until it is done.",
  icon: "printer",
  band: "stock",
  // Beta: the printer side is what people install Cobblr for, so it loads on
  // every install, even where COBBLR_DISABLE_EXPERIMENTAL_MODULES is set. The
  // families still moving (arms, kilns, embroidery, production) say
  // "experimental" on their own part.
  maturity: "beta",
  // Strangers on a trial server could point it at machines.
  notOnPublicTrial: true,
  // An operator, not a trackable kind: digifab acts ON machines (sends
  // files to their managers) and on the files it sends (Print this on a
  // model file's page). Keeps it out of the funnel's "track a kind of
  // thing" column — what-to-do-funnel.md option (c).
  operatesOn: ["machines", "core-files", "projects"],

  // Families of machines a workspace has on or off on their own: robot arms
  // first (docs/modules/digifab-families.md).
  parts: FAMILY_PARTS,

  schema: {
    tablePrefix: "digifab_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  // Register the auto-poll worker once at boot — a core-queue worker
  // that walks a sent job to its terminal state, re-enqueuing itself
  // until done (no cron). Same dynamic-import shape as `api`.
  lifecycle: {
    onBoot: async () => {
      const { registerMangledLibraryNamesHeal } = await import("./heal-mangled-library-names.js");
      registerMangledLibraryNamesHeal();
      // What each machine runs, once an hour, handed to its machine record.
      const { registerVersionRead } = await import("./version-read.js");
      registerVersionRead();
      // Each family's own boot work (core/families.ts).
      (await import("./last-good-print.js")).registerLastGoodPrint();
      (await import("./core/utilisation.js")).registerUtilisation();
      (await import("./core/alarms.js")).registerAlarmEscalation();
      for (const family of (await import("./families/index.js")).FAMILIES) await family.onBoot?.();
      // What a printer's history also shows: its prints and its bed (printer-story.ts).
      (await import("./printer-story.js")).registerPrinterStory();
      const { registerPollWorker } = await import("./poll-worker.js");
      registerPollWorker();
      (await import("./pending-job-notices.js")).registerPendingJobNotices();
    (await import("./large-format/supplies.js")).registerSupplyPolling();
      const { registerLaserRunPoolsHeal } = await import("./heal-laser-run-pools.js");
      registerLaserRunPoolsHeal();
      // Every printer starts with a bed state its history says: Needs clearing, Printing or Clear (heal-bed-states.ts).
      const { registerBedStatesHeal } = await import("./heal-bed-states.js");
      registerBedStatesHeal();
      const { registerBedLaterPrintHeal } = await import("./heal-bed-later-print.js");
      registerBedLaterPrintHeal();
      const { registerAssignWorker } = await import("./assign-worker.js");
      registerAssignWorker();
      // Keeps jobs moving across a restart: revives dead poll/assign chains and
      // returns a job a stopped send left half way.
      const { registerFarmWatchdog } = await import("./farm-watchdog.js");
      registerFarmWatchdog();
      // A print started outside Cobblr, on any brand, is recorded and ended from the printer's own reading (outside-watch.ts).
      const { registerOutsideWatch } = await import("./outside-watch.js");
      registerOutsideWatch();
      (await import("./api/outside-watchers.js")).registerOutsideWatcherReceiver();
      // A good build output is stamped credited only on builds' word, and asked again until it is.
      const { registerOutputCredit } = await import("./output-credit.js");
      registerOutputCredit();
      (await import("./outcome-follow-ups.js")).registerOutcomeFollowUps();
      // Background warmer for the printer file cache — a self-perpetuating queue
      // loop that keeps each printer's file list + thumbnails warm in the DB, so
      // the UI reads warm data and the machine is never hit on a modal open.
      const { registerFileWarmer } = await import("./printer-file-cache.js");
      registerFileWarmer();
    },
  },

  dependencies: [],

  provides: {
    entityKinds: [
      {
        // AI-CRUD: immutable attempts are prepared and finished by production-test, never edited or deleted.
        id: "digifab:test-run", displayName: "Production test attempt", displayNamePlural: "Production test attempts", icon: "activity", profile: "work-item",
        fields: [{ name: "name", type: "text", role: "title" }, { name: "status", type: "text" }, { name: "plan_version", type: "number" }, { name: "plan_hash", type: "text" }, { name: "result", type: "object" }, { name: "unit_kind", type: "text" }, { name: "unit_id", type: "text" }, { name: "operator_id", type: "text" }, { name: "station", type: "text" }, { name: "jig_id", type: "text" }, { name: "jig_cycle", type: "number" }],
        exposableFields: ["name", "status", "plan_version", "plan_hash", "result", "unit_kind", "unit_id", "operator_id", "station", "jig_id", "jig_cycle"], detailRoute: "/digifab/production?run={id}",
      },
      {
        // AI-CRUD: no create/update/delete: creation and completion share the kiln-log action; firing recipes stay immutable.
        id: "digifab:firing", displayName: "Firing", displayNamePlural: "Firings", icon: "flame", profile: "work-item",
        fields: [{ name: "name", type: "text", role: "title", required: true }, { name: "status", type: "text" }, { name: "peak_c", type: "number" }, { name: "duration_hours", type: "number" }],
        exposableFields: ["name", "status", "peak_c", "duration_hours"],
      },
      {
        // AI-CRUD: no create/update/delete, immutable readings come from digifab:instrument and remain evidence.
        id: "digifab:instrument-reading",displayName:"Instrument reading",displayNamePlural:"Instrument readings",icon:"activity",profile:"work-item",
        fields:[{name:"identity",type:"text",role:"title"},{name:"measured_at",type:"text"},{name:"readings",type:"object"},{name:"screenshot_file_id",type:"text"},{name:"capture_file_id",type:"text"},{name:"decoded_frames",type:"text"}],
        exposableFields:["identity","measured_at","readings","screenshot_file_id","capture_file_id","decoded_frames"],
      },
      {
        // AI-CRUD: no create/update/delete: a pool is made, changed and removed with digifab:make-pool, remove-from-pool and remove-pool; it is a kind so a project task can be linked (prints-on) to a whole pool of printers.
        id: "digifab:pool", displayName: "Printer pool", displayNamePlural: "Printer pools", icon: "printer", profile: "digital-record",
        fields: [{ name: "name", type: "text", role: "title" }, { name: "printers", type: "number" }],
        exposableFields: ["name", "printers"],
      },
      {
        // AI-CRUD: no create/update/delete: files are added, renamed and deleted from the library (digifab:rename-print-file, digifab:delete-print-file); it is a kind so a project task can be linked (prints-file) to the file it prints.
        id: "digifab:print-file", displayName: "Print file", displayNamePlural: "Print files", icon: "file", profile: "digital-record",
        fields: [{ name: "name", type: "text", role: "title" }, { name: "kind", type: "text" }, { name: "estimated_sec", type: "number" }, { name: "filament_g", type: "number" }, { name: "material", type: "text" }],
        exposableFields: ["name", "kind", "estimated_sec", "filament_g", "material"],
      },
      {
        // AI-CRUD: no create — jobs are created by the send-to-machine flow
        // (file + machine + driver), not a generic POST.
        id: "digifab:job",
        updateEndpoint: "/jobs/{id}",
        deleteEndpoint: "/jobs/{id}",
        deleteBy: "digifab:delete-job",
        displayName: "Machine job",
        displayNamePlural: "Machine jobs",
        icon: "printer",
        // A unit of work that queues → prints → completes: digital,
        // unique, completable, durable. Registering it lets the wire
        // composer show digifab:job as a source (e.g. the seeded
        // print.confirmed → mark-task-done binding) and lets other
        // modules look a job up via platform.entities.
        profile: "work-item",
        fields: [
          { name: "file_ref", type: "text", role: "title", required: true },
          { name: "status", type: "text" },
          { name: "target_device", type: "text" },
          { name: "progress", type: "number" },
          { name: "remote_job_id", type: "text" },
          { name: "material_pending", type: "boolean" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["file_ref", "status", "target_device", "progress", "remote_job_id", "material_pending"],
        detailRoute: "/digifab?job={id}",
      },
      {
        // A Make: one fabrication run, from the request to the outcome, every
        // step kept with the files it made (services.md §13). Created by
        // asking for something to be made, or by bringing a model or G-code;
        // its steps are recorded by whatever does them.
        id: "digifab:make",
        createEndpoint: "/makes",
        updateEndpoint: "/makes/{id}",
        deleteEndpoint: "/makes/{id}",
        deleteBy: "admin",
        displayName: "Make",
        displayNamePlural: "Makes",
        icon: "sparkles",
        profile: "work-item",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "prompt", type: "text" },
          { name: "start_step", type: "text" },
          { name: "printer_name", type: "text" },
          { name: "material", type: "text" },
          { name: "outcome", type: "text" },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "prompt", "start_step", "printer_name", "material", "outcome", "metadata"],
        detailRoute: "/makes/{id}",
      },
    ],
  },

  contributes: {
    // UI presence on the module digifab OPERATES ON (gated by operatesOn —
    // the manifest schema rejects a panel targeting an undeclared module).
    // Components live in web/src/panels/registry.tsx under these ids; the
    // machines pages render them generically, never naming digifab.
    panels: [
      // Each machine panel names the collections it serves, and shows on any
      // other machine only where that machine already has its data
      // (panel-presence.ts): a kiln's firing logs on every 3D printer was the
      // growth the owner named (#6337).
      { id: "digifab:instrument", surface: "entity-detail-panel" as const, target: "machines:machine", title: "Bench instrument", presence: true },
      // "Just my 3D printers, live" — the scoped fleet floor as a page tab
      // on every machines collection (3D Printers, Laser Cutters, …).
      { id: "digifab:fleet-tab", surface: "module-page-tab" as const, target: "machines", title: "Fleet" },
      // The per-machine cockpit half: link THIS machine to its manager +
      // live status, inside the machine's own detail modal.
      { id: "digifab:cockpit", surface: "entity-detail-panel" as const, target: "machines:machine", title: "Job manager", collections: ["3d-printers", "laser-cutters", "cnc-machines"], presence: true },
      // The spools loaded on this printer, one per slot: a print draws its
      // grams from them (loaded-spools.ts).
      { id: "digifab:loaded", surface: "entity-detail-panel" as const, target: "machines:machine", title: "Loaded filament", collections: ["3d-printers"], presence: true },
      // What a slicer needs to know about this printer (Services §14.3): its
      // neutral model id, nozzle, build volume, default quality and a preset
      // per filament type. One per machine, read by every slicer.
      // Any machine Digital Fabrication follows (a linked device, or one it
      // has sampled): its alarms, its observed use, the tools in it and its
      // spare parts.
      { id: "digifab:care", surface: "entity-detail-panel" as const, target: "machines:machine", title: "Alarms, use and care", presence: true },
      ...FAMILY_PANELS,
    ],
  },

  // Running the machines without setting them up (#6672): the operator role
  // holds it, an admin can grant it to a member, and every run door asks it.
  capabilities: [
    {
      id: "digifab:operate",
      label: "Run machines",
      description: "Start and send jobs, resume them, start a machine's file, confirm the stock loaded at a station and record how a job came out. Setting up machines, connections and stations stays with admins; stopping and pausing are every member's.",
      heldBy: ["operator"],
    },
  ],

  exposes: {
    // What an app may read: the floor, a camera picture, the print history.
    appSources: DIGIFAB_APP_SOURCES,
    // What the print events carry for the stock wires: partId, delta and
    // reason only when the job named a material.
    eventPayloads: {
      "digifab.print.completed": ["jobId", "connectionId", "linkedMachineId", "linkedTaskId", "hours", "partId", "delta", "reason", "sourceKind", "sourceId"],
      "digifab.print.reversed": ["jobId", "linkedMachineId", "prints"],
      "digifab.print.consumed": ["jobId", "partId", "delta", "unit", "once", "slot", "reason", "sourceKind", "sourceId"],
    },
    events: [
      "digifab.device.versions_reported",
      "digifab.print-channels-ready",
      "digifab.connection.created",
      "digifab.connection.tested",
      "digifab.connection.updated",
      "digifab.connection.deleted",
      "digifab.job.sent",
      // A print's grams taken off (or, scrapped, put back on) a spool loaded
      // on its printer: { partId, delta, unit: "g", slot, sourceKind, sourceId }.
      // One per spool, so a multi-material print draws on each.
      "digifab.print.consumed",
      // Fired on send when the job is linked to a build (BoM). Carries
      // { buildId, qty, outputOnGood } so a seeded builds wire consumes the
      // components from inventory. Idempotent (once per job) — the
      // "job-in → subtract inventory → queue the machine" path.
      "digifab.job.build_committed",
      // The plate was judged good: { buildId, qty } is how many builds came out
      // good. The seeded builds wire credits the output part. Parts count as
      // made here, never at send (#4050).
      "digifab.job.build_output",
      // A job's outcome, once per job: { jobId, runId, buildId, outcome:
      // good|scrap, goodQty, scrapQty, source }. What a work order's yield reads.
      "digifab.job.outcome",
      // The reversal twin: a committed build whose job then failed / was
      // cancelled / was scrapped at the bed-clear verdict. Carries the same
      // { buildId, qty } (+ reason) so the seeded builds wire puts the
      // components back and removes the never-made output credit.
      "digifab.job.build_reversed",
      // Print-lifecycle notifications (the "post updates to Discord" flow): a
      // user routes these to a channel at /me/notification-channels.
      // (digifab.connection.synced / print.started / print.progress were
      //  declared but never emitted — removed so the wires UI doesn't offer
      //  dead triggers; re-add with the emit when the poll loop wires them.
      //  Audit 2026-06-26 follow-up.)
      "digifab.print.completed",
      "digifab.print.failed",
      // AI failure watch tripped: the print was auto-paused (or flagged) — routes
      // to the notification channels like the other print.* events.
      "digifab.print.failure_suspected",
      // F-13 — the human's bed-clear verdict. `completed` fires the cheap,
      // reversible effects (filament deduct, usage accrual) immediately; the
      // consequential one (closing the linked task) waits for `confirmed`.
      // `reversed` fires on a "scrapped" verdict to undo the optimistic effects.
      "digifab.print.confirmed",
      // A production run hit its target (all plates verdicted good). Carries
      // { runId, name, targetQty, completedQty, linkedBuildId } — wire it to
      // notifications ("the 250 brackets are done") or downstream stock moves.
      "digifab.run.completed",
      // A cell's job finished a cycle. Carries { cellId, jobId, cycle, parts,
      // outputPartId }; its parts are already added to the output part.
      "digifab.cell.cycle",
      // A Make was started (or run again from one of its steps). Carries
      // { makeId, rerunOf?, fromStep?, source? }.
      "digifab.make.created",
      // A Make's outcome is known, by a person or the bed check. Carries
      // { makeId, outcome: "pass" | "fail", source?: { kind, id } }, so what
      // it was made for (an order line, a work order) can count it made.
      "digifab.make.completed",
      "digifab.print.reversed",
      "digifab.driver.installed",
    ],
    // Who hears that a print is waiting for its one yes (Configuration > Who gets told).
    notifications: [
      { eventType: "digifab.print-channels-ready", label: "Printer channels are set up", description: "The result for every printer in an approved channel setup, with one press to switch updates off while keeping channels." },
      {eventType:"digifab.ink.low",label:"Printer ink is running low",description:"An IPP printer reports an ink or toner supply at 10 percent or less. One alert until a known refill."},
      { eventType: "digifab.filament.choose", label: "Which spool is on a printer", description: "A printer's tray changed to a filament Cobblr cannot tell which spool it is: one card, however many slots wait, opens a page where you scan the barcode, photograph the label or pick the spool, and say how much is left." },
      { eventType: "digifab.make.ready", label: "A print is ready to start", description: "Print this has sliced a model for a printer; the print waits on its Make for someone to start it." },
      { eventType: "digifab.camera.access", label: "Printers that can't be watched yet", description: "Printers whose camera needs their LAN address and access code, named in one request that opens one form. Asked once, when a printer joins and when a print starts unwatched." },
      { eventType: "digifab.print.started", label: "A print started", description: "A print began on a printer, from Cobblr or from the printer itself." },
      { eventType: "digifab.print.progress", label: "A print is part way", description: "A print passed another quarter of its way, at most once a minute." },
      { eventType: "digifab.print.completed", label: "A print finished", description: "A print finished on a printer." },
      { eventType: "digifab.print.failed", label: "A print failed", description: "A print stopped on a printer before it finished." },
      { eventType: "digifab.alarm", label: "A machine raised an alarm", description: "A machine or robot arm raised an alarm: its operators are told at once, its supervisors and then its integrators if no one acknowledges it." },
      // notification-sent-elsewhere: the slicer door, families/printers/slicer-host/door.ts tell()
      { eventType: "digifab.slicer.waiting", label: "A file from a slicer is waiting for a printer", description: "Upload and print from a slicer to the farm saved the file, but no single printer could be chosen: pick one." },
      // notification-sent-elsewhere: the slicer door, families/printers/slicer-host/door.ts tell()
      { eventType: "digifab.slicer.unknown", label: "A print from a slicer may not have started", description: "Upload and print from a slicer sent the file, but the printer never said whether it started. The notice opens the print." },
      ...FAMILY_NOTIFICATIONS,
    ],
    actions: [
      {
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        id:"digifab:large-format", changes: "records",label:"Prepare and account for a large-format print",scope:"workspace",group:"more",userInvokable:false,
        // ADMIN-ONLY: the page's large-format routes POST /plans, /refresh and /jobs/:id/outcome gate on this action, owner or admin (large-format.ts)
        runBy: "admin",
        description:"Plan PDF/image prints on loaded Roll stock; refresh IPP/SNMP supplies; record roll and Liquid ink use. Admin required; members Stop through digifab:stop. Plan fields: connection_id, device_id, library_id, roll_id, copies, margin_mm, media_type, image width_mm and height_mm. Outcome id is the job; fields: station_token, verdict, used_length_m, idle_confirmed:true, ink [{stock_id,kind,amount_ml,estimated:true}]. Start requires station review through digifab:send. Read via read_laser_batch large_format_station or large_format_jobs.",
        invokeHandler:"digifab.large-format",effect:"writes",undoable:false,
        argsSchema: {
          operation: {label:"Operation",type:"text",required:true,choices:["plan","refresh","outcome"].map(value=>({value,label:value}))},
          fields: {label:"Print fields",type:"json",required:true},
          id: {label:"Job id",type:"text"},
        },
      },
      {
        // UI-SCREEN: /machines/:id
        id: "digifab:instrument", changes: "records",label:"Read a bench instrument",scope:"workspace",group:"more",userInvokable:false,
        runBy: "member",
        description:"Identify or read a bench instrument, log fresh Riden readings, capture or import sigrok sessions with protocol decodes, or configure owner-enabled supply control. Log and capture need record_kind and record_id. Output on and set points require confirmed:true and control enabled by the owner. Output off uses instrument-stop without confirmation.",
        invokeHandler:"digifab.instrument",effect:"writes",undoable:false,
        argsSchema: {
          machine_id:{label:"Machine",type:"text",required:true},
          operation:{label:"Operation",type:"text",required:true,choices:["identify","read","log","capture","configure"].map(value=>({value,label:value.replaceAll("_"," ")}))},
          record_kind:{label:"Record kind",type:"text"},
          record_id:{label:"Record",type:"text"},
          capture:{label:"Capture settings",type:"json"},
          control_enabled:{label:"Allow control",type:"boolean"},
          confirmed:{label:"Confirmed change",type:"boolean"},
          value:{label:"Set point",type:"number"}
        },
      },
      {
        // UI-SCREEN: /configuration/devices
        id:"digifab:discover-esphome", changes: "records",label:"Find ESPHome bench devices",scope:"workspace",group:"more",userInvokable:false,
        // ADMIN-ONLY: the page's GET /bench/discover is owner or admin (bench.ts): finding devices on the network is setting up a station
        runBy: "admin",
        description:"Discover ESPHome devices through the selected bridge's mDNS without returning device credentials.",invokeHandler:"digifab.discover-esphome",effect:"none",undoable:false,
        argsSchema:{bridge:{label:"Bridge",type:"text"}},
      },
      {
        // UI-SCREEN: /machines/:id
        id:"digifab:instrument-control", changes: "records",label:"Change a bench supply",scope:"workspace",group:"more",userInvokable:false,
        runBy: "member",
        description:"Confirmed output-on or set-point change for a Riden supply whose owner enabled control. Every request and result is logged; require device read-back.",invokeHandler:"digifab.instrument-control",effect:"physical",undoable:false,
        argsSchema: {
          machine_id:{label:"Machine",type:"text",required:true},
          operation:{label:"Operation",type:"text",required:true,choices:["output_on","set_voltage","set_current"].map(value=>({value,label:value.replaceAll("_"," ")}))},
          confirmed:{label:"Confirmed",type:"boolean",required:true},
          value:{label:"Set point",type:"number"}
        },
      },
      {
        // UI-SCREEN: /machines/:id
        id:"digifab:instrument-stop", changes: "records",label:"Turn instrument output off",scope:"workspace",group:"more",userInvokable:false,
        runBy: "member",
        description:"Turn the supply output off and require read-back. Never waits for confirmation.",invokeHandler:"digifab.instrument-stop",effect:"stops",undoable:false,
        argsSchema:{machine_id:{label:"Machine",type:"text",required:true}},
      },
      {
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        // Stop is its own action, and it never waits for a yes (#5091).
        group: "more", id: "digifab:stop", changes: "records", label: "Stop a machine", scope: "workspace", userInvokable: false,
        runBy: "member",
        description: "Stop or pause what a machine is doing: the job it is running by job_id, or a laser, cutter, resin or large-format machine by connection_id and device_id. Runs at once, with no confirm: it only brings a machine toward stopped and never starts or resumes anything. Workspace members may stop a machine. Use the machine's physical Stop in an emergency too.",
        examples: ["stop the laser", "stop that print", "pause the resin printer"],
        invokeHandler: "digifab.stop", effect: "stops", undoable: false,
        argsSchema: {
          command: { label: "Stop or pause", type: "text", choices: [{ value: "stop", label: "Stop" }, { value: "pause", label: "Pause" }] },
          // Which one, always: a bare "stop" proposed a stop of nothing, a
          // card that could only fail, where the person needed to be asked
          // which machine (#9337). The handler's own rule (StopArgs).
          job_id: { label: "Job", type: "text", oneOf: "what-to-stop" },
          connection_id: { label: "Connection", type: "text", with: "device_id" },
          device_id: { label: "Machine", type: "text", oneOf: "what-to-stop", with: "connection_id" },
        },
      },
      {
        // UI-SCREEN: /digifab
        // Revoking only removes access, so it is not a security exception;
        // minting or showing a station credential stays the page's alone (#5091).
        group: "more", id: "digifab:revoke-station", changes: "workspace", label: "Take a station's Start away", scope: "workspace", userInvokable: false,
        // ADMIN-ONLY: the page's own routes gate on this action's own id, owner or admin (stations.ts, embroidery.ts)
        runBy: "admin",
        description: "Take a station screen's permission to start jobs away, by the station's name. The screen can no longer start a job; nothing already running is stopped. Requires an admin. Asks the person first.",
        examples: ["kick that tablet off the laser station", "the shop tablet should not start jobs any more"],
        invokeHandler: "digifab.revoke-station", effect: "writes", undoable: false,
        argsSchema: { station: { label: "Station", type: "text", required: true } },
      },
      {
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        id: "digifab:station-run", changes: "records", label: "Record a station job's run", group: "more", scope: "workspace", userInvokable: false,
        // ADMIN-ONLY: running a prepared job at its station consumes stock; the page's outcome routes (cutter.ts, large-format.ts) and the embroidery run's start, interrupt and outcome gate on this action's own id: the admin tier, or an operator (#6672)
        runBy: "admin",
        grantedAs: "digifab:operate",
        description: "At a machine's authorized station, record how a prepared job came out, or start and interrupt an embroidery run. Operations: cutter_outcome and large_format_outcome (id is the job; fields as the cutter or print report, with station_token), embroidery_start, embroidery_interrupt and embroidery_outcome (id is the embroidery job; fields as for digifab:embroidery-job). Requires an admin or an operator. Never plans, prepares or sets up a machine: those stay with digifab:cutter-batch, digifab:large-format and digifab:embroidery-job.",
        examples: ["the vinyl cut came out good, record it", "start the embroidery run on the hoop that's loaded"],
        invokeHandler: "digifab.station-run", effect: "writes", undoable: false,
        argsSchema: {
          operation: { label: "Operation", type: "text", required: true, choices: ["cutter_outcome", "large_format_outcome", "embroidery_start", "embroidery_interrupt", "embroidery_outcome"].map(value => ({ value, label: value.replaceAll("_", " ") })) },
          id: { label: "Job id", type: "text", required: true },
          fields: { label: "Report fields", type: "json" },
        },
      },
      {
        // The one door a job reaches a machine by: the page's Send button and
        // this action run the same send (api/jobs.ts sendAndWatch). It starts
        // a physical machine, so a person's yes stands in front of it from
        // every door, not only the page's dialog (Services §9, §14.3).
        group: "more",
        id: "digifab:send",
        changes: "records",
        // ADMIN-ONLY: sends a file to a printer; POST /jobs/:id/send gates on this action's own id: the admin tier, or an operator (#6672)
        runBy: "admin",
        grantedAs: "digifab:operate",
        label: "Send a job to its machine",
        description:
          "Sends a queued job's file to its machine and starts watching it. This physically starts the machine, so it always asks a person first.",
        appliesTo: { kinds: ["digifab:job"] },
        recordOptional: true,
        userInvokable: false,
        examples: ["send the bracket job to the printer"],
        invokeHandler: "digifab.send",
        effect: "physical",
        argsSchema: {
          job_id: { label: "Job", type: "text" },
          despite_problem: { label: "Start it knowing the machine has an open problem (who did is kept on the problem)", type: "boolean" },
        },
      },
      {
        // UI-SCREEN: /makes, whose New make form starts one; this is the same
        // act for another module (an order line, a work order) and the assistant.
        group: "more",
        id: "digifab:start-make",
        changes: "records",
        runBy: "member",
        label: "Start a make",
        description:
          "Start a Make (one print's whole history, from the request to the outcome) and say what it is for. Args: { name, prompt?, source_kind?, source_id? }. With a source (an order line, a work order) the Make and the source are linked both ways and digifab.make.completed carries it. Returns { makeId, detailUrl }.",
        examples: ["start a make for this order line", "make a round spacer"],
        scope: "workspace",
        invokeHandler: "digifab.start-make",
        argsSchema: {
          name: { label: "What is being made", type: "text", required: true },
          prompt: { label: "What to make, in words", type: "text" },
          source_kind: { label: "What it is for: the kind", type: "text", with: "source_id" },
          source_id: { label: "What it is for: the record", type: "text", with: "source_kind" },
        },
        userInvokable: false,
      },
      {
        // DEPRECATED ALIAS. The actuator moved to core-devices (general device
        // I/O, not fabrication). This thin alias delegates to
        // core-devices:run-command so wires in ALREADY-INSTALLED bundles keep
        // working; new bundles should use core-devices:run-command.
        // NO-PHRASING: a deprecated alias kept so installed wires keep working; phrasings here would compete with core-devices:run-command
        group: "more",
        id: "digifab:run-command",
        changes: "records",
        // ADMIN-ONLY: sends a command to a physical machine; no page route admits a member to do that
        runBy: "admin",
        label: "Run a device command (deprecated → core-devices:run-command)",
        description:
          "Deprecated alias of core-devices:run-command, kept so installed bundle wires keep working. Fires a parameterized command-and-forget at a connected actuator via platform().devices. New wires should target core-devices:run-command.",
        appliesTo: { traits: ["physical"] },
        invokeHandler: "digifab.run-command",
        userInvokable: false,
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:prioritize-job",
        changes: "records",
        // ADMIN-ONLY: the page's own route PATCH /jobs/:id is owner or admin
        runBy: "admin",
        undoable: true,
        examples: ["put the bracket job first", "let the spacer job retry three times"],
        label: "Move a job up or down the queue",
        description: "Change a queued job's priority (0 to 100, higher goes first) or how many times it may be tried. A pool job is re-sorted at once. Nothing is sent to a machine.",
        scope: "workspace",
        invokeHandler: "digifab.prioritize-job",
        userInvokable: true,
        argsSchema: {
          job: { label: "Which job (its file name or id)", type: "text", required: true },
          priority: { label: "Priority, 0 to 100 (higher goes first)", type: "number", oneOf: "change" },
          max_attempts: { label: "How many tries, 1 to 10", type: "number", oneOf: "change" },
        },
      },
      { // ACTION-TEMPLATE: job-filament-sources.ts shares validation for ordinary and pool choices.
        group: "make",
        // UI-SCREEN: /digifab, a queued job's filament sources beside Send
        id: "digifab:set-material-sources",
        changes: "records",
        // ADMIN-ONLY: the page gates source changes with digifab:operate, since they control a machine.
        runBy: "admin",
        grantedAs: "digifab:operate",
        label: "Choose a print's filament sources",
        description: "Read a Bambu job's file filaments and known loaded trays, or save a source for each file filament before it starts. Leave filament_sources out to read. Entries are {filament: zero-based file index, source: external} or {filament, source: ams, unit: zero-based AMS, tray: 0 to 3}. Never guess a tray. acknowledge_material explicitly accepts known empty or different material after checking it. This saves choices only; the existing Start approval is still required.",
        scope: "workspace",
        invokeHandler: "digifab.set-material-sources",
        userInvokable: true,
        examples: ["use AMS 1 tray 3 for the bracket's first filament", "what is loaded for this queued print?"],
        argsSchema: {
          job: { label: "Job file name or id", type: "text", required: true },
          filament_sources: { label: "One source per file filament, in file order", type: "json" },
          acknowledge_material: { label: "I checked the known empty or different material and accept it", type: "boolean" },
          acknowledged_contents: { label: "The review's acknowledgement value, required when accepting its material warnings; read again after changing sources", type: "text" },
        },
      },
      { // ACTION-TEMPLATE: job-filament-sources.ts shares validation for ordinary and pool choices.
        group: "make",
        // UI-SCREEN: /digifab, a pool job's filament sources
        id: "digifab:set-pool-material-sources",
        changes: "records",
        // ADMIN-ONLY: the page gates source changes with digifab:operate, since they control a machine.
        runBy: "admin",
        grantedAs: "digifab:operate",
        effect: "physical",
        label: "Choose sources for a print in an automatic pool",
        description: "Change the filament sources of a pool job. A pool job can start as soon as the sources fit, so this action always asks a person first. Pass one source per used file filament, with zero-based filament, unit and tray indices. Saving sources on an ordinary queued job uses digifab:set-material-sources instead.",
        scope: "workspace",
        invokeHandler: "digifab.set-pool-material-sources",
        userInvokable: true,
        examples: ["use AMS 1 tray 3 for this pool print"],
        argsSchema: {
          job: { label: "Job file name or id", type: "text", required: true },
          filament_sources: { label: "One source per used file filament, in file order", type: "json", required: true },
          acknowledge_material: { label: "I checked the loaded material and accept its warnings", type: "boolean" },
          acknowledged_contents: { label: "The review's acknowledgement value when accepting material warnings", type: "text" },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab (drag a planned print on the floor)
        id: "digifab:order-planned-prints",
        changes: "records",
        // The page's own route PUT /planned/order is a member's: the order is a shared list anyone on the farm may arrange.
        runBy: "member",
        undoable: true,
        examples: ["print the face plate before the spacer", "put the corner test first in what I print next"],
        label: "Put the planned prints in order",
        description: "Set the order of the planned prints (project tasks linked to a printer or pool), first to last, ahead of the order worked out from priority and due date. Pass the tasks by title or id in the order you want them. Nothing is sent to a machine.",
        scope: "workspace",
        invokeHandler: "digifab.order-planned-prints",
        userInvokable: true,
        argsSchema: {
          tasks: { label: "The planned prints, by task title or id, first to last", type: "json", required: true },
        },
      },
      {
        // UI-REACH: internal, the Undo of digifab:order-planned-prints; the card's Undo runs it, no screen offers it of its own
        group: "make",
        id: "digifab:restore-planned-order",
        changes: "records",
        runBy: "member",
        internal: true,
        examples: ["put the planned prints back in the order they were"],
        label: "Put the earlier print order back",
        description: "Internal, the inverse of putting the planned prints in order: puts the earlier order back. Runs from Undo on the card; not for direct use.",
        scope: "workspace",
        invokeHandler: "digifab.restore-planned-order",
        userInvokable: false,
        argsSchema: {
          tasks: { label: "The earlier order, by task id", type: "json" },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab (Queue it on a planned print)
        id: "digifab:queue-planned-print",
        changes: "records",
        // ADMIN-ONLY: the page's own route POST /planned/queue is the operator's, as a job's create is
        runBy: "admin",
        grantedAs: "digifab:operate",
        examples: ["queue the corner test", "queue the face plate on Larry"],
        label: "Queue a planned print",
        description: "Turn a planned print (a project task linked to a printer or pool and to a print file) into a queued job for one connected printer, with the task linked so finishing the print closes it. It only queues: nothing is sent to the printer until a person starts it.",
        scope: "workspace",
        invokeHandler: "digifab.queue-planned-print",
        userInvokable: true,
        argsSchema: {
          task: { label: "The planned print (its task title or id)", type: "text", required: true },
          printer: { label: "Which printer, when it could go on several (its name)", type: "text" },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:refresh-job",
        changes: "records",
        // ADMIN-ONLY: the page's own route POST /jobs/:id/poll is owner or admin
        runBy: "admin",
        examples: ["what is the Mk4 job doing now"],
        label: "Refresh a job's status",
        description: "Ask the printer for a sent job's state now instead of waiting for the next check. Reads only; it never starts or stops anything.",
        scope: "workspace",
        invokeHandler: "digifab.refresh-job", effect: "writes", // stores the state it was told, as the poller does
        userInvokable: true,
        argsSchema: {
          job: { label: "Which job (its file name or id)", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:answer-start",
        changes: "records",
        // ADMIN-ONLY: the page's own route POST /jobs/:id/start-answer is owner or admin
        runBy: "admin",
        examples: ["the Mk4 is printing the spacer after all", "the spacer never started on the Mk4"],
        label: "Say how an unanswered start turned out",
        description: "Cobblr sent a print, heard nothing back and is holding the printer's bed as printing. Say what you saw at the printer: it is printing, or it did not start (which frees the bed). Records what you saw; sends nothing to a machine.",
        scope: "workspace",
        invokeHandler: "digifab.answer-start", effect: "writes",
        userInvokable: true,
        argsSchema: {
          job: { label: "Which job (its file name or id)", type: "text", required: true },
          answer: { label: "What you saw: printing, or not_started", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:answer-end",
        changes: "records",
        // ADMIN-ONLY: the page's own route POST /jobs/:id/end-answer is owner or admin
        runBy: "admin",
        examples: ["the spacer on the Mk4 finished", "the Mk4 print failed", "I stopped the spacer at the printer"],
        label: "Say how a print ended",
        description: "The printer is idle but did not report how its print ended, so the job is still open. Say what you saw: it finished, it failed, or it was stopped. Material, cost and the bed follow what you say; nothing is sent to a machine.",
        scope: "workspace",
        invokeHandler: "digifab.answer-end", effect: "writes",
        userInvokable: true,
        argsSchema: {
          job: { label: "Which job (its file name or id)", type: "text", required: true },
          answer: { label: "How it ended: finished, failed, or stopped", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:delete-job",
        changes: "records",
        // ADMIN-ONLY: the page's own route DELETE /jobs/:id is owner or admin
        runBy: "admin",
        examples: ["clear the failed spacer job"],
        label: "Delete a job",
        description: "Remove a queued, finished, failed or cancelled job from the queue. A job that may still be on a printer has to be stopped first.",
        scope: "workspace",
        invokeHandler: "digifab.delete-job",
        userInvokable: true,
        argsSchema: {
          job: { label: "Which job (its file name or id)", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:rename-print-file",
        changes: "records",
        // ADMIN-ONLY: the page's own route PATCH /library/:id is owner or admin
        runBy: "admin",
        undoable: true,
        examples: ["rename bracket_v3.3mf to Shelf bracket"],
        label: "Rename a print file",
        description: "Rename a file in the print library or change its notes. A laser layout's material is changed in its plan, not here.",
        scope: "workspace",
        invokeHandler: "digifab.rename-print-file",
        userInvokable: true,
        argsSchema: {
          file: { label: "Which file (its name)", type: "text", required: true },
          name: { label: "Its new name", type: "text", oneOf: "change" },
          notes: { label: "Notes", type: "text", oneOf: "change" },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:delete-print-file",
        changes: "records",
        // ADMIN-ONLY: the page's own route DELETE /library/:id is owner or admin
        runBy: "admin",
        examples: ["delete the old bracket file from the library"],
        label: "Delete a print file",
        description: "Delete a file from the print library. A laser layout's generated project, or a drawing a saved layout uses, is kept.",
        scope: "workspace",
        invokeHandler: "digifab.delete-print-file",
        userInvokable: true,
        argsSchema: {
          file: { label: "Which file (its name)", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:make-pool",
        changes: "records",
        // ADMIN-ONLY: the page's own route POST /pools is owner or admin
        runBy: "admin",
        undoable: true,
        examples: ["make a pool called PLA farm"],
        label: "Make a printer pool",
        description: "Make an empty printer pool by name, to queue jobs onto later. Adding printers to it stays at the pool's page, because the queue then sends jobs to them by itself.",
        scope: "workspace",
        invokeHandler: "digifab.make-pool",
        userInvokable: true,
        argsSchema: {
          name: { label: "What to call the pool", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:remove-pool",
        changes: "records",
        // ADMIN-ONLY: the page's own route DELETE /pools/:id is owner or admin
        runBy: "admin",
        examples: ["remove the old PETG pool"],
        label: "Remove a printer pool",
        description: "Remove a printer pool. Its printers stay; jobs still queued on it wait until a person sends them elsewhere.",
        scope: "workspace",
        invokeHandler: "digifab.remove-pool",
        userInvokable: true,
        argsSchema: {
          pool: { label: "Which pool (its name)", type: "text", required: true },
          only_if_empty: { label: "Remove it only while it has no printers, production runs or jobs (the Undo of making it)", type: "boolean" },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:remove-from-pool",
        changes: "records",
        // ADMIN-ONLY: the page's own route DELETE /pools/:id/members/… is owner or admin
        runBy: "admin",
        examples: ["take the Mk4 out of the PLA farm pool"],
        label: "Take a printer out of a pool",
        description: "Take one printer out of a pool, so the queue stops sending that pool's jobs to it.",
        scope: "workspace",
        invokeHandler: "digifab.remove-from-pool",
        userInvokable: true,
        argsSchema: {
          pool: { label: "Which pool (its name)", type: "text", required: true },
          connection_id: { label: "Connection", type: "text", required: true },
          device_id: { label: "Device", type: "text", required: true },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:hold-run",
        changes: "records",
        // ADMIN-ONLY: the page's own route PATCH /runs/:id is owner or admin
        runBy: "admin",
        effect: "stops",
        examples: ["pause the bracket run", "cancel the spacer run"],
        label: "Pause or cancel a production run",
        description: "Pause a production run so no new plates go out, or cancel it and its queued plates. A plate already on a printer finishes. It never resumes a run.",
        scope: "workspace",
        invokeHandler: "digifab.hold-run",
        userInvokable: true,
        argsSchema: {
          run: { label: "Which run (its name)", type: "text", required: true },
          operation: { label: "Pause or cancel", type: "text", required: true, choices: ["pause", "cancel"].map((value) => ({ value, label: value })) },
        },
      },
      {
        group: "make",
        // UI-SCREEN: /digifab
        id: "digifab:arrange-floor",
        changes: "records",
        // ADMIN-ONLY: the page's own route PUT /fleet/layout is owner or admin
        runBy: "admin",
        undoable: true,
        examples: ["put the Bambus in the first row"],
        label: "Arrange the machine floor",
        description: "Set the order the machines show on the floor, and where each row starts. Only how the floor page lays them out; nothing is sent to a machine.",
        scope: "workspace",
        invokeHandler: "digifab.arrange-floor",
        userInvokable: true,
        argsSchema: {
          items: { label: "The machines in order: [{ connection_id, device_id, row_break }]", type: "json", required: true },
          reset: { label: "Clear the order instead (true), as Undo does for a floor that had none", type: "boolean" },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /digifab
        id: "digifab:test-connection",
        changes: "records",
        // ADMIN-ONLY: the page's own route POST /connections/:id/test is owner or admin (connections.ts)
        runBy: "admin",
        // Asks the manager whether it answers; sends nothing to a machine and stamps nothing (the page's Test does stamp when it was last tried).
        effect: "none",
        examples: ["is the OctoPrint connection still working", "check the Duet link"],
        label: "Test a machine connection",
        description: "Check that a machine manager (OctoPrint, Duet, Klipper, a Bambu account, a bridge) still answers with the credentials stored for it, and say what it found. The credentials are never shown; nothing is sent to a machine.",
        scope: "workspace",
        invokeHandler: "digifab.test-connection",
        userInvokable: true,
        argsSchema: {
          connection: { label: "Which connection (its name)", type: "text", required: true },
        },
      },
      ...FAMILY_ACTIONS,
      {
        // UI-SCREEN: /machines
        group: "service",
        id: "digifab:alarm-ack",
        changes: "records",
        runBy: "member",
        examples: ["I have the alarm on arm 2", "acknowledge the printer fault"],
        label: "Acknowledge a machine alarm",
        description: "Say you have a machine's alarm, so no one further is told: its supervisors and integrators are not called. Requires a member. It changes nothing on the machine. Args: alarm_id, note.",
        scope: "workspace",
        invokeHandler: "digifab.alarm-ack",
        userInvokable: false,
        effect: "writes",
        argsSchema: {
          alarm_id: { label: "Alarm id", type: "text", required: true },
          note: { label: "What you are doing about it", type: "text" },
        },
      },
      {
        // UI-SCREEN: /machines
        group: "service",
        id: "digifab:alarm-escalation",
        changes: "workspace",
        // ADMIN-ONLY: who is called about every machine's alarms is the admin tier's, on the page (POST /care/alarm-escalation) and here
        runBy: "admin",
        examples: ["tell Sam first when a machine alarms", "call the integrator after an hour"],
        label: "Set who is told about alarms",
        description: "Choose who hears about machine alarms: the operators at once, the supervisors if no one acknowledges within some minutes, then the integrators. Requires an admin. Args: operators, supervisors, integrators (people), supervisor_after_minutes, integrator_after_minutes.",
        scope: "workspace",
        invokeHandler: "digifab.alarm-escalation",
        userInvokable: false,
        effect: "writes",
        argsSchema: {
          operators: { label: "Operators, told at once (people)", type: "json", required: true },
          supervisors: { label: "Supervisors, told if no one acknowledges (people)", type: "json", required: true },
          integrators: { label: "Integrators, told last (people)", type: "json", required: true },
          supervisor_after_minutes: { label: "Minutes before the supervisors are told", type: "number", required: true },
          integrator_after_minutes: { label: "Minutes before the integrators are told", type: "number", required: true },
        },
      },
      {
        // UI-SCREEN: /digifab
        group: "make",
        id: "digifab:set-machine-hour-rate",
        changes: "workspace",
        // ADMIN-ONLY: an hour rate prices every print the printer makes from then on; it is the shop's costing, set like the printer's other settings by an owner or admin
        runBy: "admin",
        examples: ["Charge 1.50 an hour for the Prusa MK4", "Set the PLA farm pool to 2 dollars a machine hour", "Remove the hourly rate from the Voron"],
        label: "Set a machine-hour rate",
        description: "Sets what an hour of a printer, or of every printer in a pool, costs, so each finished print is priced with its machine time as well as its filament. An empty rate removes it.",
        scope: "workspace",
        invokeHandler: "digifab.set-machine-hour-rate",
        userInvokable: true,
        argsSchema: {
          printer: { label: "Printer", type: "text", oneOf: "target" },
          pool: { label: "Pool", type: "text", oneOf: "target" },
          rate: { label: "Cost of an hour (empty removes it)", type: "number" },
          currency: { label: "Currency", type: "text" },
        },
      },
      {
        // UI-SCREEN: /configuration/digifab
        group: "more",
        id: "digifab:sign-in-to-bambu-again",
        changes: "workspace",
        // ADMIN-ONLY: the page's POST /bambu/sign-in-again is owner or admin, the same tier that adds or edits a connection (families/printers/api/bambu.ts)
        runBy: "admin",
        examples: ["My Bambu sign-in expired, how do I sign in again", "Sign in to the Bambu connection again", "Bambu says the sign-in has expired"],
        label: "Sign in to Bambu again",
        description: "Answers with the link to the page that signs in to a Bambu connection again. The password and the emailed code are typed there, never to the assistant.",
        scope: "workspace",
        invokeHandler: "digifab.sign-in-to-bambu-again",
        userInvokable: true,
        effect: "none",
        undoable: false,
        argsSchema: { connection: { label: "Bambu connection", type: "text", required: true } },
      },
      {
        // UI-SCREEN: /configuration/digifab
        group: "more",
        id: "digifab:add-connection",
        changes: "workspace",
        // ADMIN-ONLY: the page's own route POST /connections is owner or admin (connections.ts)
        runBy: "admin",
        undoable: true,
        examples: ["Add the Duet at 192.0.2.85 to the farm", "Connect Larry to the farm"],
        label: "Add a machine connection",
        description: "Adds a printer on the shop network to the farm through a bridge: its kind (Duet or Klipper), a name and its address, and optionally the machine record it is, which it links. It takes no password, key or access code: a printer that needs one (PrusaLink, OctoPrint, Bambu) is refused with the link to the page that asks for it.",
        scope: "workspace",
        invokeHandler: "digifab.add-connection",
        userInvokable: true,
        argsSchema: {
          kind: { label: "Kind of machine: duet (RepRapFirmware), moonraker (Klipper), snapmaker-u1 or sdcp", type: "text", required: true },
          label: { label: "Name for the connection", type: "text", required: true },
          host: { label: "The printer's IP address or hostname", type: "text", required: true },
          port: { label: "Port, when it is not the usual one", type: "text" },
          bridge: { label: "Which bridge reaches it (its name), when the workspace has more than one", type: "text" },
          machine: { label: "The machine record it is (its name or id), to link it", type: "text" },
        },
      },
      {
        // UI-SCREEN: /configuration/digifab
        group: "more",
        id: "digifab:update-connection",
        changes: "workspace",
        // ADMIN-ONLY: the page's own route PATCH /connections/:id is owner or admin (connections.ts)
        runBy: "admin",
        undoable: true,
        examples: ["Move Delta - Silver's connection to 192.168.2.90", "Rename the Larry connection"],
        label: "Change a machine connection",
        description: "Changes a printer connection's name (label), address (host) or port, as the app's Edit does, keeping its link to the machine record and its history. It takes no password, key or access code: a connection that stores one needs it typed again in the app for a new address, so a secret never goes to another machine, and is refused here with the link to that page. Test the connection afterwards. Undo puts the earlier name, address and port back.",
        scope: "workspace",
        invokeHandler: "digifab.update-connection",
        userInvokable: true,
        argsSchema: {
          connection: { label: "Which connection (its name or id)", type: "text", required: true },
          label: { label: "A new name", type: "text" },
          host: { label: "The printer's new IP address or hostname", type: "text" },
          port: { label: "A new port", type: "text" },
        },
      },
      {
        // UI-SCREEN: /configuration/digifab
        group: "more",
        id: "digifab:remove-added-connection",
        changes: "workspace",
        // ADMIN-ONLY: the page's own route DELETE /connections/:id is owner or admin (connections.ts)
        runBy: "admin",
        examples: ["Undo adding the Duet connection"],
        label: "Take back an added connection",
        description: "The Undo of Add a machine connection: removes the connection that was just added, with its link. It only removes one that holds no secret and has run no job.",
        scope: "workspace",
        invokeHandler: "digifab.remove-added-connection",
        userInvokable: false,
        internal: true,
        effect: "writes",
        argsSchema: { connection: { label: "The connection that was added", type: "text", required: true } },
      },
      {
        // UI-SCREEN: /configuration/digifab
        group: "more",
        id: "digifab:refresh-connection-devices",
        changes: "records",
        // ADMIN-ONLY: the page's own route GET /connections/:id/printers lists a manager's printers for an owner or admin's setup
        runBy: "admin",
        // Asks the manager; stores nothing and sends nothing to a machine.
        effect: "none",
        examples: ["Refresh the devices on the Bambu connection", "What printers does the bridge see now"],
        label: "Refresh a connection's devices",
        description: "Asks a machine connection's manager (a bridge, a Duet, a Bambu account) which printers it has right now and says what it answered, or why it could not. Nothing is sent to a machine.",
        scope: "workspace",
        invokeHandler: "digifab.refresh-connection-devices",
        userInvokable: true,
        argsSchema: { connection: { label: "Which connection (its name)", type: "text", required: true } },
      },
      {
        // UI-SCREEN: /machines
        group: "more",
        id: "digifab:link-device",
        changes: "workspace",
        // ADMIN-ONLY: the page's own route POST /links is owner or admin (links.ts)
        runBy: "admin",
        undoable: true,
        examples: ["Link the P1P with serial 01S00C410300009 to its record", "Link Larry's Duet to the RailCore record"],
        label: "Link a device to a machine record",
        description: "Says that a printer a connection lists is a machine record, so jobs for the record go to that printer and the record shows on the farm. Name the device, or for a Bambu give its serial number; leave both out to match the record's own serial number.",
        scope: "workspace",
        invokeHandler: "digifab.link-device",
        userInvokable: true,
        argsSchema: {
          machine: { label: "The machine record (its name or id)", type: "text", required: true },
          connection: { label: "Which connection (its name); leave out to search them all", type: "text" },
          device: { label: "The device on that connection (its name or id)", type: "text" },
          serial: { label: "The printer's serial number, for a Bambu", type: "text" },
        },
      },
      {
        // UI-SCREEN: /machines
        group: "more",
        id: "digifab:unlink-device",
        changes: "workspace",
        // ADMIN-ONLY: the page's own route DELETE /links/:id is owner or admin (links.ts)
        runBy: "admin",
        examples: ["Undo linking the P1P to its record"],
        label: "Take back a device link",
        description: "The Undo of Link a device to a machine record: puts the printer back to the record it was linked to before, or to none.",
        scope: "workspace",
        invokeHandler: "digifab.unlink-device",
        userInvokable: false,
        internal: true,
        effect: "writes",
        argsSchema: {
          connection: { label: "The connection id", type: "text", required: true },
          device: { label: "The device id", type: "text", required: true },
          machine: { label: "The record it was linked to before (leave out for none)", type: "text" },
        },
      },
      {
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        group: "more",
        id: "digifab:print-from-card",
        changes: "records",
        // ADMIN-ONLY: sends a start to a physical printer; the page's POST /fleet/:connectionId/:deviceId/control gates the same act on the operator capability
        runBy: "admin",
        grantedAs: "digifab:operate",
        effect: "physical",
        ownerMayAllow: "start-a-print",
        undoable: false,
        examples: ["Print bracket.3mf from the card on the P1P", "Start the file on Bambi's card"],
        label: "Print a file from a Bambu printer's card",
        description: "Starts a file that is already on a Bambu printer's card, over the Bambu cloud. Only for a printer whose firmware is before Bambu's Authorization Control lock; refuses a printer that is printing, paused or busy, and one that just finished or failed a print unless bed_clear is true or a bed-clear verdict is recorded. This physically starts the machine, so it asks a person first, from every door but one: an assistant the workspace owner has switched on (May start prints when I tell it to) may run it with the owner's quoted go-ahead (authorization), device, file and bed_clear true in the call. Args: connection (the Bambu connection, when there is more than one), device (the printer's name or serial), file (the .3mf name as it is on the card).",
        scope: "workspace",
        invokeHandler: "digifab.print-from-card",
        userInvokable: true,
        argsSchema: {
          connection: { label: "The Bambu connection (its name)", type: "text" },
          device: { label: "The printer (its name or serial number)", type: "text", required: true },
          filament_sources: { label: "Each file filament: {filament, source: external} or {filament, source: ams, unit, tray}, zero-based; card contents cannot be checked from the cloud", type: "json" },
          file: { label: "The file on the card (a .3mf name)", type: "text", required: true },
          bed_clear: { label: "The bed is clear (required when the printer has just finished or failed a print, unless a bed-clear verdict is recorded)", type: "boolean" },
          despite_problem: { label: "Start it knowing the machine has an open problem (who did is kept on the problem)", type: "boolean" },
        },
      },
      { // ACTION-TEMPLATE: the five Bambu cloud actions share one handler module (api/bambu-cloud-command-actions.ts) and are held by families/printers/bambu/the-cloud-commands-send-bambus-exact-payloads.test.ts
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        group: "more",
        id: "digifab:set-nozzle-temperature",
        changes: "records",
        // ADMIN-ONLY: sends a command to a physical printer; the page's POST /fleet/:connectionId/:deviceId/control gates the same act on the operator capability
        runBy: "admin",
        grantedAs: "digifab:operate",
        effect: "physical",
        undoable: false,
        examples: ["Heat the P1P nozzle to 220", "Set Bambi's nozzle to 200 degrees"],
        label: "Set a Bambu printer's nozzle temperature",
        description: "Sets the nozzle target temperature of a Bambu printer on the Bambu cloud, bounded by the printer's model (0 turns it off). This physically moves or heats a machine, so it asks a person first, from every door including an assistant the owner has switched on for starting prints: that switch covers starting a print only. It sends nothing while a print is running.",
        scope: "workspace",
        invokeHandler: "digifab.set-nozzle-temperature",
        userInvokable: true,
        argsSchema: {
          connection: { label: "The Bambu connection (its name), when there is more than one", type: "text" },
          device: { label: "The printer (its name or serial number)", type: "text", required: true },
          temperature: { label: "Target in degrees C (0 is off; the printer's model sets the limit)", type: "number", required: true },
        },
      },
      { // ACTION-TEMPLATE: the five Bambu cloud actions share one handler module (api/bambu-cloud-command-actions.ts) and are held by families/printers/bambu/the-cloud-commands-send-bambus-exact-payloads.test.ts
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        group: "more",
        id: "digifab:set-bed-temperature",
        changes: "records",
        // ADMIN-ONLY: sends a command to a physical printer; the page's POST /fleet/:connectionId/:deviceId/control gates the same act on the operator capability
        runBy: "admin",
        grantedAs: "digifab:operate",
        effect: "physical",
        undoable: false,
        examples: ["Heat the P1P bed to 60", "Set Bambi's bed to 55 degrees"],
        label: "Set a Bambu printer's bed temperature",
        description: "Sets the heated bed target temperature of a Bambu printer on the Bambu cloud, bounded by the printer's model (0 turns it off). This physically moves or heats a machine, so it asks a person first, from every door including an assistant the owner has switched on for starting prints: that switch covers starting a print only. It sends nothing while a print is running.",
        scope: "workspace",
        invokeHandler: "digifab.set-bed-temperature",
        userInvokable: true,
        argsSchema: {
          connection: { label: "The Bambu connection (its name), when there is more than one", type: "text" },
          device: { label: "The printer (its name or serial number)", type: "text", required: true },
          temperature: { label: "Target in degrees C (0 is off; the printer's model sets the limit)", type: "number", required: true },
        },
      },
      { // ACTION-TEMPLATE: the five Bambu cloud actions share one handler module (api/bambu-cloud-command-actions.ts) and are held by families/printers/bambu/the-cloud-commands-send-bambus-exact-payloads.test.ts
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        group: "more",
        id: "digifab:load-material",
        changes: "records",
        // ADMIN-ONLY: sends a command to a physical printer; the page's POST /fleet/:connectionId/:deviceId/control gates the same act on the operator capability
        runBy: "admin",
        grantedAs: "digifab:operate",
        effect: "physical",
        undoable: false,
        examples: ["Load filament on the P1P", "Load the AMS tray 2 on Bambi"],
        label: "Load filament on a Bambu printer",
        description: "Heats the printer and loads filament over the Bambu cloud: from the external spool unless an AMS tray is named. On a printer whose filament change Cobblr guides (digifab:change-material) it goes step by step and asks which spool goes in. This physically moves or heats a machine, so it asks a person first, from every door including an assistant the owner has switched on for starting prints: that switch covers starting a print only. It sends nothing while a print is running.",
        scope: "workspace",
        invokeHandler: "digifab.load-material",
        userInvokable: true,
        argsSchema: {
          connection: { label: "The Bambu connection (its name), when there is more than one", type: "text" },
          device: { label: "The printer (its name or serial number)", type: "text", required: true },
          tray: { label: "AMS tray 0 to 15; leave out for the external spool", type: "number" },
          temperature: { label: "Load temperature in degrees C (150 up to the model's limit); left out, it comes from the spool, and an AMS tray heats to 220", type: "number" },
        },
      },
      { // ACTION-TEMPLATE: the five Bambu cloud actions share one handler module (api/bambu-cloud-command-actions.ts) and are held by families/printers/bambu/the-cloud-commands-send-bambus-exact-payloads.test.ts
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        group: "more",
        id: "digifab:unload-material",
        changes: "records",
        // ADMIN-ONLY: sends a command to a physical printer; the page's POST /fleet/:connectionId/:deviceId/control gates the same act on the operator capability
        runBy: "admin",
        grantedAs: "digifab:operate",
        effect: "physical",
        undoable: false,
        examples: ["Unload the filament on the P1P", "Pull the filament out of Bambi"],
        label: "Unload filament from a Bambu printer",
        description: "Heats the printer and retracts the loaded filament over the Bambu cloud. On a printer whose filament change Cobblr guides (digifab:change-material) it says when to pull it out and records that the spool is off. This physically moves or heats a machine, so it asks a person first, from every door including an assistant the owner has switched on for starting prints: that switch covers starting a print only. It sends nothing while a print is running.",
        scope: "workspace",
        invokeHandler: "digifab.unload-material",
        userInvokable: true,
        argsSchema: {
          connection: { label: "The Bambu connection (its name), when there is more than one", type: "text" },
          device: { label: "The printer (its name or serial number)", type: "text", required: true },
          temperature: { label: "Unload temperature in degrees C (150 up to the model's limit); left out, it comes from the spool on the printer, or is asked", type: "number" },
        },
      },
      { // ACTION-TEMPLATE: the five Bambu cloud actions share one handler module (api/bambu-cloud-command-actions.ts) and are held by families/printers/bambu/the-cloud-commands-send-bambus-exact-payloads.test.ts
        // UI-SCREEN: /station/machine/:connectionId/:deviceId
        group: "more",
        id: "digifab:material-change-answer",
        changes: "records",
        // ADMIN-ONLY: sends a command to a physical printer; the page's POST /fleet/:connectionId/:deviceId/control gates the same act on the operator capability
        runBy: "admin",
        grantedAs: "digifab:operate",
        effect: "physical",
        undoable: false,
        examples: ["The filament is loaded, tell the P1P it is done", "Retry the filament change on Bambi"],
        label: "Answer a Bambu printer's filament change (done or retry)",
        description: "Tells a Bambu printer that a filament change is done, or to try it again, over the Bambu cloud. While a guided change is open it answers that change's own question. Sent only when the print is waiting on the AMS (paused) or no print runs. This physically moves a machine, so it asks a person first, from every door.",
        scope: "workspace",
        invokeHandler: "digifab.material-change-answer",
        userInvokable: true,
        argsSchema: {
          connection: { label: "The Bambu connection (its name), when there is more than one", type: "text" },
          device: { label: "The printer (its name or serial number)", type: "text", required: true },
          answer: { label: "done (the filament is in) or retry (try the change again)", type: "text", required: true },
        },
      },
      // ACTION-TEMPLATE: its handler lives in the printers family (families/printers/load-on-printer-action.ts); the core may not import a family.
      {
        group: "more",
        id: "digifab:load-on-printer",
        changes: "records",
        runBy: "member",
        // Undo puts the spool back where it was, what it displaced back in its slot, and a recount back to the count before.
        undoable: true,
        examples: ["Put the green PETG spool on P1P 2", "Load spool 12 into slot 2 of Bambi", "Spool 159 is on Bambi slot 1, about half left"],
        label: "Load a spool on a printer",
        description: "Says which spool is in a slot of a printer's Loaded filament (the one in that slot goes back to its shelf), so the next prints draw from it, and optionally how much of it is left (full, three_quarters, half, a_quarter, or grams). That is a person's answer: the printer's colour setting, which is a setting and not a sensor, no longer unloads it. Nothing is sent to the printer. Undo puts everything back.",
        appliesTo: { kinds: ["machines:machine"] },
        invokeHandler: "digifab.load-on-printer",
        // UI-SCREEN: /station/printer/:machineId/slot/:slot (the page a "Which spool is on <printer> slot <n>?" card opens), and /machines/:id (the Loaded filament panel)
        argsSchema: {
          machine_id: { label: "The printer (its record id); left out when run from the printer's own page", type: "text" },
          part_id: { label: "The spool", type: "text", required: true },
          slot: { label: "The slot (1 on a plain printer; an AMS has four)", type: "text" },
          left: { label: "How much is left: full, three_quarters, half or a_quarter (written as a recount of the spool)", type: "text" },
          left_g: { label: "Or how many grams are left", type: "number" },
        },
      },
      // UI-SCREEN: /station/printer/:machineId/slot/:slot (the card's "Not now" sits beside the page it opens)
      // ACTION-TEMPLATE: its handler lives in the printers family (families/printers/slot-question-actions.ts); the core may not import a family.
      {
        group: "more",
        id: "digifab:leave-slot-question",
        changes: "records",
        runBy: "member",
        // Undo opens the question again, only if it is still the "Not now" that closed it (an answer given since stays).
        undoable: true,
        examples: ["not now, leave the slot question"],
        label: "Leave a slot's spool question for now",
        description: "Closes a \"Which spool is on this printer slot?\" question without an answer. Cobblr asks again only if the printer's reading of that slot changes. The button on that question's card.",
        invokeHandler: "digifab.leave-slot-question",
        scope: "workspace",
        userInvokable: true,
        argsSchema: {
          question_id: { label: "The question", type: "text", required: true },
          more: { label: "Other questions left at the same time", type: "text" },
          machine_id: { label: "The printer", type: "text" },
          slot: { label: "The slot", type: "text" },
        },
      },
      {
        // UI-REACH: internal, the Undo of digifab:leave-slot-question; the card's Undo runs it, no screen offers it of its own
        group: "more",
        id: "digifab:reopen-slot-question",
        changes: "records",
        runBy: "member",
        internal: true,
        examples: ["ask the slot question again"],
        label: "Ask a slot's spool question again",
        description: "Internal, the inverse of leaving a slot's spool question for now: opens it again if the Not now closed it. Runs from Undo on the card; not for direct use.",
        invokeHandler: "digifab.reopen-slot-question",
        scope: "workspace",
        userInvokable: false,
        argsSchema: {
          question_id: { label: "The question", type: "text", required: true },
          more: { label: "Other questions left at the same time", type: "text" },
        },
      },
    ],
  },

  subscribes: ["services.job.done", "services.job.failed", "builds.output.credited", "digifab.job.outcome"],
});
