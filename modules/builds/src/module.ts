// builds — light bill-of-materials / assembly for the maker track.
//
// A Build is a recipe: a parent + component lines, each pointing at an inventory
// part + a per-build quantity. The distinctive features: "how many can I build
// right now, and what's the limiting component?" + "build one" consumes the
// components from stock. Consumes inventory ONLY through the inventory API
// (the inventory:adjust-stock action), never a join — cross-module isolation.
//
// Tier 2 = nested sub-assemblies: a component line can be another build, and the
// engine explodes the BoM down to leaf inventory parts. Plus routing: an ordered
// list of operations (steps) per build. A "Maker Workshop" bundle pre-wires
// builds + inventory + purchasing + projects. Strategy: business-models/docs/15
// (operations) + 22 (manufacturing depth ladder — rungs 4+5). Yardsticks:
// docs/design-decisions/pcb-assembly-use-case.md + the maker flagship.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "builds",
  version: "0.6.10",
  displayName: "Builds",
  description:
    "Describe what you make as a recipe of parts, see how many you could build right now and what runs out first, and take the parts from stock when you build one. A part can be kept by revision, changed only through a change somebody approves.",
  icon: "hammer",
  band: "stock",
  autoEnable: false,

  schema: {
    tablePrefix: "builds_",
    migrationsDir: "./migrations",
  },

  lifecycle: {
    onBoot: async () => {
      const { registerBuildLoopsCount } = await import("./heal-build-loops.js");
      registerBuildLoopsCount();
      const { registerJobCostSweep } = await import("./job-cost.js");
      registerJobCostSweep();
      const { registerChangeSweep } = await import("./release-changes.js");
      registerChangeSweep();
      const { registerRunRecovery } = await import("./run-receipts.js");
      registerRunRecovery();
      const { registerAssemblyRecovery } = await import("./api/assembly-recovery.js");
      registerAssemblyRecovery();
    },
  },

  api: () => import("./api/index.js"),

  dependencies: [],
  operatesOn: ["projects", "inventory", "purchases"],

  provides: {
    entityKinds: [
      {
        // AI-CRUD: inspection evidence is created and revised through inspect-board at an authorized station; deletion would remove trace evidence.
        id: "builds:inspection", displayName: "Board inspection", displayNamePlural: "Board inspections", icon: "clipboard-check", profile: "digital-record", detailRoute: "/builds/inspections/{id}", getEndpoint: "/assembly-inspections/{id}",
        fields: [{ name: "name", type: "text", role: "title", required: true }, { name: "status", type: "text" }, { name: "serial_code", type: "text", fieldRole: "identifier" }, { name: "ordinal", type: "number" }, { name: "order_id", type: "text" }, { name: "metadata", type: "object" }], exposableFields: ["name", "status", "serial_code", "ordinal", "order_id", "metadata"],
      },
      {
        // AI-CRUD: native assembly actions create and advance these planned work orders; generic edits cannot replace their workflow.
        id: "builds:work-order", displayName: "Assembly work order", displayNamePlural: "Assembly work orders", icon: "clipboard-list", profile: "digital-record", getEndpoint: "/assembly-orders/{id}",
        fields: [{ name: "name", type: "text", role: "title", required: true }, { name: "state", type: "text" }, { name: "assembly_finish_proof", type: "object", readOnly: true }, { name: "assembly_kit_proof", type: "object", readOnly: true }], exposableFields: ["name", "state", "assembly_finish_proof", "assembly_kit_proof"],
      },
      {
        // AI-CRUD: a job is made by create-job or release-job and keeps its floor history, so it is cancelled or closed, never deleted
        id: "builds:job",
        updateEndpoint: "/jobs/{id}",
        displayName: "Job",
        displayNamePlural: "Jobs",
        icon: "clipboard-list",
        profile: "digital-record",
        detailRoute: "/builds/jobs/{id}",
        getEndpoint: "/jobs/{id}",
        fields: [
          { name: "job_no", type: "text", role: "title", required: true, readOnly: true, fieldRole: "identifier" },
          { name: "part", type: "text", role: "summary", readOnly: true },
          { name: "item_rev", label: "Revision", type: "text", readOnly: true },
          { name: "customer", type: "text" },
          { name: "customer_po", type: "text" },
          { name: "qty", type: "number" },
          { name: "made", type: "number", readOnly: true },
          { name: "scrap", type: "number", readOnly: true },
          { name: "status", type: "text", readOnly: true },
          { name: "due_date", type: "date" },
          { name: "spec", type: "text" },
          { name: "notes", type: "text" },
        ],
        exposableFields: ["job_no", "part", "item_rev", "customer", "customer_po", "qty", "made", "scrap", "status", "due_date", "spec", "notes"],
      },
      {
        id: "builds:build",
        createEndpoint: "/builds",
        updateEndpoint: "/builds/{id}",
        deleteEndpoint: "/builds/{id}",
        deleteBy: "member",
        displayName: "Build",
        displayNamePlural: "Builds",
        icon: "hammer",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "description", type: "text", role: "summary" },
          { name: "notes", type: "text" },
          { name: "metadata", type: "object" },
          { name: "rev", type: "text", label: "Revision", readOnly: true },
          { name: "rev_status", type: "text", label: "Revision status", readOnly: true },
        ],
        // A bundle's own fields ride in `metadata`, readable like a part's,
        // so a view or a label naming one prints its value.
        exposableFields: ["name", "description", "notes", "metadata", "rev", "rev_status"],
        detailRoute: "/builds/{id}",
        getEndpoint: "/builds/{id}",
      },
      {
        // AI-CRUD: created by builds:request-change, which files it on a part; decided by its own actions, and kept once decided.
        id: "builds:change",
        displayName: "Change order",
        displayNamePlural: "Change orders",
        icon: "file-diff",
        profile: "digital-record",
        fields: [
          { name: "title", type: "text", role: "title", required: true },
          { name: "number", type: "number", readOnly: true },
          { name: "reason", type: "text", role: "summary" },
          { name: "status", type: "text", role: "subtitle", readOnly: true },
          { name: "effective_date", type: "date" },
          { name: "open_jobs", type: "text", label: "Jobs already planned" },
          { name: "stock_note", type: "text", label: "What happens to stock already made" },
          { name: "released_at", type: "date", readOnly: true },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["title", "number", "reason", "status", "effective_date", "open_jobs", "stock_note", "released_at", "metadata"],
        detailRoute: "/builds/changes/{id}",
        getEndpoint: "/changes/{id}",
        listEndpoint: "/changes",
        updateEndpoint: "/changes/{id}",
      },
      {
        // AI-CRUD: drafted by builds:accept-change with a copy of the recipe in use, thrown away by taking its part out of the change; edited here only while it is a draft.
        id: "builds:item-revision",
        displayName: "Part revision",
        displayNamePlural: "Part revisions",
        icon: "git-branch",
        profile: "digital-record",
        fields: [
          { name: "part_name", type: "text", role: "title", required: true, readOnly: true },
          { name: "rev", type: "text", label: "Revision", role: "subtitle" },
          { name: "status", type: "text", readOnly: true },
          { name: "notes", type: "text", role: "summary" },
          { name: "links", type: "object", label: "Design files" },
          { name: "effective_date", type: "date", readOnly: true },
          { name: "part_id", type: "text", readOnly: true },
          { name: "change_id", type: "text", readOnly: true },
          { name: "released_at", type: "date", readOnly: true },
          { name: "obsoleted_at", type: "date", readOnly: true },
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["part_name", "rev", "status", "notes", "links", "effective_date", "part_id", "change_id", "released_at", "obsoleted_at", "metadata"],
        detailRoute: "/builds/revisions/{id}",
        getEndpoint: "/item-revisions/{id}",
        listEndpoint: "/item-revisions",
        updateEndpoint: "/item-revisions/{id}",
      },
    ],
  },

  exposes: {
    notifications: [{ eventType: "builds.change-review-asked", label: "Changes to approve", description: "A change order is waiting for approval." }],
    eventPayloads: {
      "builds.change.requested": ["changeId", "change", "title"],
      "builds.item_revision.released": ["partId", "partName", "revisionId", "rev", "replaces", "effectiveDate", "changeId", "change"],
      "builds.planned.moved": ["plannedId", "buildId", "rev", "from"],
    },
    appSources: [{ id: "material-outlook", label: "Material outlook", description: "Materials needed by open jobs, their first shortage and incoming deliveries.", route: "/material-outlook", method: "materialOutlook", block: { renderer: "material-outlook", label: "Material outlook", description: "Which material runs out, when, and which job waits." } }],
    events: [
      "builds.build.created",
      // A person stopped a job, or lifted the stop: { orgId, buildId, stopId, why? }.
      "builds.job.stopped",
      "builds.job.stop_lifted",
      // Fired when a build is recorded (components consumed). Carries build_id +
      // qty_built so a wire can react (e.g. mark a linked task done).
      "builds.build.completed",
      // The undo: a recorded build was reversed (components returned, output
      // credit removed) — a scrapped/failed fabrication run.
      "builds.build.reversed",
      // A fabrication job's good output is in stock (applied now, or found
      // applied before): { jobId, buildId, made }. What marks the job credited.
      "builds.output.credited",
      // Fired when a target build count can't be met — carries the per-component
      // shortfall. Wire it to a purchasing shopping list to auto-restock.
      "builds.shortfall.detected",
      // An operation (routing step) was added to a build.
      "builds.operation.created",
      // An operation crossed into 'done'. Carries build_id + operation_id + name
      // so a wire can react (e.g. mark a linked task done, notify on last step).
      "builds.operation.completed",
      // Shop-floor execution (rung 6): time logged against an operation.
      "builds.operation.time_logged",
      // Scrap recorded at an operation — carries quantity + reason. Wire it to a
      // notification or (later) a quality log.
      "builds.operation.scrapped",
      // Scheduling (rung 7): a planned production order was added.
      "builds.planned.created",
      // A planned order crossed into 'done' — wire to mark a task done / notify.
      "builds.planned.completed",
      // A planned build went to the floor as a job: { jobId, jobNo, buildId, qty, sourceKind, sourceId }.
      "builds.job.released",
      // A portion left a job to go ahead, or back for rework: { jobId, portionId, portionNo, qty, rework }.
      "builds.job.split",
      // A job is through, or closed short: { jobId, jobNo, parentId, qty, made, scrap, minutes,
      // short, reason, sourceKind, sourceId, operations[] }. parentId is set for a portion,
      // whose figures its parent's own closing repeats: book the one with parentId null.
      "builds.job.closed",
      // A count was taken back from a closed job, so it is open again.
      "builds.job.reopened",
      "builds.operation.started",
      // Pieces counted at a job's operation: { jobId, operationId, good, scrap, rework, workerId }.
      "builds.operation.reported",
      "builds.operation.blocked",
      // A planned job moved from a replaced revision to the one in use.
      "builds.planned.moved",
      // Somebody asked for a change to a part.
      "builds.change.requested",
      // A revision of a part came into use, and the one it replaces went out.
      "builds.item_revision.released",
    ],
    actions: [
      { // ACTION-TEMPLATE: cost-actions.ts shares the dated-rate and job-cost handlers and their validation.
        // UI-SCREEN: /estimates/work-centres, Dated rates.
        id: "builds:cost-rates",
        group: "make",
        changes: "records",
        runBy: "member",
        effect: "none",
        label: "Read dated work centre rates",
        description: "Rate history in the workspace currency. Costs hidden from a member stay hidden here.",
        examples: ["show the rate history for the booth"],
        scope: "workspace",
        invokeHandler: "builds.cost-rates",
        argsSchema: { work_centre: { label: "Work centre (empty: all)", type: "text" } },
      },
      { // ACTION-TEMPLATE: cost-actions.ts shares the dated-rate and job-cost handlers and their validation.
        // UI-SCREEN: /estimates/work-centres, Dated rates.
        id: "builds:set-cost-rate",
        group: "make",
        changes: "workspace",
        // ADMIN-ONLY: rates decide what every job and estimate costs.
        runBy: "admin",
        undoable: true,
        label: "Set a dated work centre rate",
        description: "Set labour and machine overhead per hour from a date. Released jobs keep their saved rates. Undo is refused once a floor job uses this rate.",
        examples: ["set the booth labour rate to 60 an hour from today"],
        scope: "workspace",
        invokeHandler: "builds.set-cost-rate",
        argsSchema: {
          work_centre: { label: "Work centre", type: "text", required: true }, effective_on: { label: "From day, YYYY-MM-DD", type: "text", required: true },
          labour_rate: { label: "Labour an hour", type: "number", money: true, required: true }, machine_rate: { label: "Machine and overhead an hour", type: "number", money: true, required: true },
          setup_rate: { label: "Setup an hour (empty: labour)", type: "number", money: true },
        },
      },
      { // ACTION-TEMPLATE: only the Undo of a saved rate calls this.
        // NO-PHRASING: the way back from setting a rate.
        // UI-SCREEN: the saved rate's Undo.
        id: "builds:undo-cost-rate",
        group: "make",
        changes: "workspace",
        // ADMIN-ONLY: rates bind the whole shop.
        runBy: "admin",
        grantedAs: "builds:set-cost-rate",
        internal: true,
        userInvokable: false,
        examples: ["take back the dated rate I just saved"],
        label: "Take back a dated rate",
        description: "Remove a rate saved by mistake, unless a released job uses it.",
        scope: "workspace",
        invokeHandler: "builds.undo-cost-rate",
        argsSchema: { rate: { label: "Saved rate", type: "text", required: true } },
      },
      { // ACTION-TEMPLATE: cost-actions.ts shares the dated-rate and job-cost handlers and their validation.
        // UI-SCREEN: /builds/jobs/:id, Job cost.
        id: "builds:set-job-outside-cost",
        group: "make",
        changes: "records",
        runBy: "member",
        undoable: true,
        label: "Record outside work cost",
        description: "Record the total outside work used by this job in the workspace currency. Undo refuses a cost somebody changed since.",
        examples: ["the outside grinding on this job cost 50"],
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.set-job-outside-cost",
        argsSchema: { cost: { label: "Outside work total", type: "number", money: true, required: true }, expected: { label: "Previous total", type: "number", money: true } },
      },
      { // ACTION-TEMPLATE: cost-actions.ts shares the dated-rate and job-cost handlers and their validation.
        // UI-SCREEN: /builds/jobs/:id, Job cost.
        id: "builds:job-cost",
        group: "make",
        changes: "records",
        runBy: "member",
        effect: "none",
        label: "Read a job's cost",
        description: "Material, labour, machine overhead, outside work and scrap in the workspace currency. Names work without a rate as not costed.",
        examples: ["what did this job cost"],
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.job-cost",
        argsSchema: {},
      },
      {
        // UI-SCREEN: /estimates/<id> saves the shop's usual markup beside the profit fields.
        id: "builds:set-estimate-markup",
        examples: ["start new estimates with 35 percent on top of cost"],
        group: "make",
        changes: "workspace",
        // ADMIN-ONLY: the default binds new estimates for the whole shop.
        runBy: "admin",
        label: "Save usual estimate markup",
        description: "Save the markup on cost that new estimates start with. Existing estimates keep their prices.",
        scope: "workspace" as const,
        invokeHandler: "builds.set-estimate-markup",
        userInvokable: true,
        argsSchema: { markup_pct: { label: "Markup on cost, percent", type: "number", required: true } },
      },
      {
        // UI-SCREEN: /estimates uses this default when creating an estimate.
        id: "builds:estimate-markup",
        examples: ["what profit do new estimates start with"],
        group: "make",
        changes: "records",
        // ADMIN-ONLY: disclosing the shop default exposes a pricing decision; estimate creation reads it internally.
        runBy: "admin",
        label: "Read usual estimate markup",
        description: "Read the shop markup on cost for a new estimate. Changes nothing.",
        scope: "workspace" as const,
        effect: "none" as const,
        invokeHandler: "builds.estimate-markup",
        userInvokable: true,
        argsSchema: {},
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:start-revisions",
        changes: "records",
        // ADMIN-ONLY: from then on the part's recipe changes only through an approved change; grant it to whoever keeps the drawings
        runBy: "admin",
        examples: ["put this bracket under revision control", "this part is at rev C, start controlling it"],
        label: "Put under revision control",
        description: "Keep this part's recipe and routing by revision: as it is made today becomes the first released revision, and from then on it changes through a change order somebody approves. Jobs say which revision they were made to.",
        icon: "git-branch",
        appliesTo: { kinds: ["inventory:part"] },
        invokeHandler: "builds.start-revisions",
        argsSchema: {
          rev: { label: "What today's revision is called (A unless you say)", type: "text", ask: true },
          effective_date: { label: "In use since (optional)", type: "date" },
        },
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:request-change",
        changes: "records",
        runBy: "member",
        examples: ["ask to change this bracket to 6061", "raise a change request, the hole is too tight"],
        label: "Ask for a change",
        description: "Ask for a change to this part. Nothing about it changes until somebody takes the request on, drafts the next revision and has it approved. More parts can be added to the same change.",
        icon: "message-square-plus",
        appliesTo: { kinds: ["inventory:part"] },
        invokeHandler: "builds.request-change",
        argsSchema: {
          title: { label: "What should change", type: "text", required: true },
          reason: { label: "Why (optional)", type: "text", ask: true },
        },
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:accept-change",
        changes: "records",
        runBy: "member",
        examples: ["take on change 12"],
        label: "Take it on",
        description: "Start working on a requested change. Every part in it gets its next revision as a draft, with a copy of its recipe and routing to edit. What is in use stays in use.",
        icon: "play",
        appliesTo: { kinds: ["builds:change"] },
        invokeHandler: "builds.accept-change",
        argsSchema: {},
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:add-to-change",
        changes: "records",
        runBy: "member",
        examples: ["the bracket's drill jig changes too, add it to change 12"],
        label: "Add a part",
        description: "Add another part to a change, so its next revision is approved and released with the others. part is its name or id.",
        icon: "plus",
        appliesTo: { kinds: ["builds:change"] },
        invokeHandler: "builds.add-to-change",
        argsSchema: { part: { label: "Which part", type: "text", required: true } },
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:remove-from-change",
        changes: "records",
        runBy: "member",
        examples: ["take the drill jig out of change 12"],
        label: "Take a part out",
        description: "Take a part out of a change. The draft revision made for it, with its recipe, is thrown away. part is its name or id.",
        icon: "minus",
        appliesTo: { kinds: ["builds:change"] },
        invokeHandler: "builds.remove-from-change",
        argsSchema: { part: { label: "Which part", type: "text", required: true } },
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:submit-change",
        changes: "records",
        runBy: "member",
        examples: ["send change 12 for approval", "ask Dana to approve this change"],
        label: "Send for approval",
        description: "Send a change for approval. The draft revisions and their recipes are locked from then on, so what is approved is what was reviewed. approver names one person from the People list; without it, everyone set to hear about approvals is told.",
        icon: "send",
        appliesTo: { kinds: ["builds:change"] },
        invokeHandler: "builds.submit-change",
        argsSchema: { approver: { label: "Who should approve it (optional)", type: "text", choicesFrom: "people", ask: true } },
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:return-change",
        changes: "records",
        runBy: "member",
        examples: ["send change 12 back, the torque is missing", "take the change back, I'm not done"],
        label: "Take back to work on",
        description: "Turn a change that is waiting for approval, or approved for a later day, back into one being worked on. Nothing in use changes.",
        icon: "undo-2",
        appliesTo: { kinds: ["builds:change"] },
        invokeHandler: "builds.return-change",
        argsSchema: { note: { label: "What needs changing (optional)", type: "text", ask: true } },
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:decline-change",
        changes: "records",
        // ADMIN-ONLY: it throws the draft revisions away; grant it to whoever approves changes
        runBy: "admin",
        examples: ["decline this change request, it would break the fixture"],
        label: "Decline",
        description: "Say no to a change. The draft revisions made for it are thrown away; the request and the reason are kept, and it can be taken on again later.",
        icon: "ban",
        appliesTo: { kinds: ["builds:change"] },
        invokeHandler: "builds.decline-change",
        argsSchema: { note: { label: "Why (optional)", type: "text", ask: true } },
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        group: "make",
        id: "builds:approve-change",
        changes: "records",
        // ADMIN-ONLY: it decides what every later job is made to; grant it to whoever approves changes
        runBy: "admin",
        examples: ["approve this change", "approve change 12 from January 15, and move the open jobs to it"],
        label: "Approve and release",
        description: "Approve a change. Its revisions replace the ones in use today, or on effective_date when that is later, all together. open_jobs says what happens to jobs already planned: finish them on the old revision, or move the ones nothing was made for yet.",
        icon: "badge-check",
        appliesTo: { kinds: ["builds:change"] },
        invokeHandler: "builds.approve-change",
        argsSchema: {
          effective_date: { label: "In use from (today unless you say)", type: "date", ask: true },
          open_jobs: { label: "Jobs already planned (as the change says unless you choose)", type: "text", ask: true, choices: [{ value: "finish", label: "Finish on the old revision" }, { value: "move", label: "Move the ones not started" }] },
          note: { label: "Note (optional)", type: "text" },
        },
      },
      { // ACTION-TEMPLATE: one life of a change, so its steps share changes.ts and are registered together in api/change-actions.ts; api/tests/a-part-goes-to-its-next-revision-only-through-an-approved-change.test.ts runs them
        // UI-SCREEN: /builds
        group: "make",
        id: "builds:use-released-revision",
        changes: "records",
        runBy: "member",
        examples: ["make that job to the new revision"],
        label: "Move a job to the new revision",
        description: "Move one job planned to a replaced revision to the revision in use. Refused once anything was made for it. Runs on the build the job is planned to; plan is the planned run's id, when it has more than one.",
        icon: "arrow-up-right",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.use-released-revision",
        userInvokable: false,
        argsSchema: { plan: { label: "Which planned run (empty: the only open one)", type: "text" } },
      },
      // NO-PHRASING: Sales checks the accepted order before asking Builds to plan its lines.
      // UI-REACH: Start work on the order creates these jobs.
      {
        id: "builds:launch-order-work", examples: ["plan jobs for these order lines"], changes: "records", runBy: "member", group: "make", label: "Plan an order's lines", description: "Plan each source line once, without reserving stock. Return reasons for lines without a recipe.", scope: "workspace", invokeHandler: "builds.launch-order-work", userInvokable: false,
        argsSchema: {
          source_kind: { label: "Kind of the record this work is for", type: "text", required: true },
          source_id: { label: "Id of the record this work is for", type: "text", required: true },
          lines: { label: "Order lines with id, part_id, description and remaining qty", type: "json", required: true },
          due_date: { label: "Due date for these jobs, when known", type: "text" },
        },
      },
      // NO-PHRASING: the issued start-work Undo is the only human door.
      // UI-REACH: the order's Start work Undo takes back this receipt only.
      {
        id: "builds:undo-order-work", examples: ["take back the jobs from this start"], changes: "records", runBy: "member", group: "make", label: "Take back jobs from one start", description: "Cancel only jobs created by the launch receipt. Refuse all cancellation when work was recorded.", scope: "workspace", invokeHandler: "builds.undo-order-work", userInvokable: false, internal: true,
        argsSchema: {
          source_kind: { label: "Kind of the record this work is for", type: "text", required: true },
          source_id: { label: "Id of the record this work is for", type: "text", required: true },
          receipt: { label: "Receipt issued by the start being taken back", type: "text", required: true },
        },
      },
      {
        id: "builds:material-outlook",
        changes: "records",
        runBy: "member",
        group: "make",
        label: "Which material runs out?",
        description: "Project open work orders and recipes against stock and dated incoming purchases. Names the first stopped job and day for each material, and lists undated work without guessing.",
        examples: ["which material runs out this week"],
        scope: "workspace",
        invokeHandler: "builds.material-outlook",
        effect: "none",
        userInvokable: true,
      },
      // UI-SCREEN: /builds/inspections/:id displays and edits its additional fields.
      {
        id: "builds:update-inspection-metadata",
        changes: "records",
        runBy: "member",
        examples: ["change this board inspection field"],
        group: "make", label: "Edit board inspection fields", description: "Edit additional fields while preserving the captured inspection evidence.", scope: "workspace", invokeHandler: "builds.update-inspection-metadata", userInvokable: true, argsSchema: { inspection_id: { label: "Inspection id", type: "text", required: true }, metadata: { label: "Additional fields", type: "json", required: true } },
      },
      // UI-SCREEN: /station/inspection/<machineId>/<orderId> records board evidence and the tested-stock handoff.
      {
        id: "builds:inspection-resources",
        changes: "records",
        runBy: "member",
        examples: ["inspection resources"],
        group: "make", label: "Read board inspections", description: "Read the native inspection bench, per-board evidence and full batch counts.", scope: "workspace", invokeHandler: "builds.inspection-resources", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, ordinal: {label: "Board number", type: "number"}}},
      // UI-SCREEN: /station/inspection/<machineId>/<orderId> records board evidence and the tested-stock handoff.
      {
        id: "builds:inspection",
        changes: "records",
        runBy: "member",
        examples: ["inspection"],
        group: "make", label: "Read a board inspection", description: "Read the front and back photos, decisions, rework history and batch material trace.", scope: "workspace", invokeHandler: "builds.inspection", userInvokable: true, argsSchema: {inspection_id: {label: "Inspection id", type: "text", required: true}}},
      // UI-SCREEN: /station/inspection/<machineId>/<orderId> records board evidence and the tested-stock handoff.
      {
        id: "builds:assembly-recall",
        changes: "records",
        runBy: "member",
        examples: ["assembly recall"],
        group: "make", label: "Find boards by reel or paste lot", description: "Find finished board batches by an exact captured reel id or material lot code.", scope: "workspace", invokeHandler: "builds.assembly-recall", userInvokable: true, argsSchema: {code: {label: "Reel id or lot code", type: "text", required: true}}},
      // UI-SCREEN: /station/inspection/<machineId>/<orderId> records board evidence and the tested-stock handoff.
      {
        id: "builds:prepare-inspection",
        changes: "records",
        runBy: "member",
        examples: ["prepare inspection"],
        group: "make", label: "Prepare board inspection", description: "Choose an available native inspection bench for a reflowed batch.", scope: "workspace", invokeHandler: "builds.prepare-inspection", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, machine_kind: {label: "Bench collection kind", type: "text", required: true}, machine_id: {label: "Bench id", type: "text", required: true}}},
      // UI-SCREEN: /station/inspection/<machineId>/<orderId> records board evidence and the tested-stock handoff.
      {
        id: "builds:inspect-board",
        changes: "records",
        runBy: "member",
        examples: ["inspect board"],
        group: "make", label: "Record a board inspection", description: "At the authorized bench, keep front and back photos, pass or fail, defect tags, optional serial and rework notes. Earlier evidence is retained.", scope: "workspace", invokeHandler: "builds.inspect-board", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, station_token: {label: "Authorized station credential", type: "text", required: true}, ordinal: {label: "Board number", type: "number", required: true}, revision: {label: "Current inspection revision or zero", type: "number", required: true}, status: {label: "pass or fail", type: "text", required: true}, front_file_id: {label: "Front photo file id", type: "text", required: true}, back_file_id: {label: "Back photo file id", type: "text", required: true}, defects: {label: "bridge, tombstone, missing, polarity or other", type: "json", required: true}, notes: {label: "Inspection and rework notes", type: "text"}, serial_code: {label: "Optional board serial", type: "text"}, confirmed_tested: {label: "The board was inspected and tested", type: "boolean", required: true}}},
      // UI-SCREEN: /station/inspection/<machineId>/<orderId> records board evidence and the tested-stock handoff.
      {
        id: "builds:finish-assembly",
        changes: "records",
        runBy: "member",
        examples: ["finish assembly"],
        group: "make", label: "Finish the inspected batch", description: "Confirm every board was inspected. Only passed boards become tested count stock, once, with their captured material and process trace.", scope: "workspace", invokeHandler: "builds.finish-assembly", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, station_token: {label: "Authorized station credential", type: "text", required: true}, confirmed_all_boards: {label: "Every board has an inspection decision", type: "boolean", required: true}}},
      // UI-SCREEN: /station/reflow/<machineId>/<orderId> and its work order prepare and record this oven run.
      {runBy: "member", id: "builds:reflow-resources", changes: "records", group: "make", label: "Read ovens and paste profiles", description: "Read native ovens, bridge connections and immutable profiles for the paste used on this work order.", scope: "workspace", invokeHandler: "builds.reflow-resources", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}}},
      // UI-SCREEN: /station/reflow/<machineId>/<orderId> and its work order prepare and record this oven run.
      {runBy: "member", id: "builds:prepare-reflow", changes: "records", group: "make", label: "Prepare a paste reflow run", description: "Bind this placed board batch to its paste profile and native oven. A started run cannot change.", scope: "workspace", invokeHandler: "builds.prepare-reflow", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, profile_id: {label: "Paste profile id", type: "text", required: true}, machine_kind: {label: "Machine kind", type: "text", required: true}, machine_id: {label: "Oven id", type: "text", required: true}, model: {label: "manual, controleo3, t962-ue or yarc", type: "text", required: true}, connection_id: {label: "Bridge connection id", type: "text"}, slot: {label: "Verified firmware profile slot", type: "number"}, controller_name: {label: "Exact firmware profile name", type: "text"}, confirmed_profile_matches: {label: "The oven profile matches the paste profile", type: "boolean", required: true}}},
      // UI-SCREEN: /station/reflow/<machineId>/<orderId> and its work order prepare and record this oven run.
      {runBy: "member", id: "builds:send-reflow-profile", changes: "records", group: "make", label: "Send or confirm the oven profile", description: "At the authorized oven station, select the verified T-962 slot, upload YARC data or confirm the local oven profile.", scope: "workspace", invokeHandler: "builds.send-reflow-profile", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, station_token: {label: "Authorized station credential", type: "text", required: true}}},
      // UI-SCREEN: /station/reflow/<machineId>/<orderId> and its work order prepare and record this oven run.
      {runBy: "member", id: "builds:start-reflow", changes: "records", group: "make", label: "Start reflow at its station", description: "Record Start once at the authorized oven screen. T-962 receives one heat command; YARC starts physically at the oven with bridge monitoring.", scope: "workspace", invokeHandler: "builds.start-reflow", userInvokable: false, effect: "physical", argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, station_token: {label: "Authorized station credential", type: "text", required: true}, confirmed_all_boards: {label: "Every board is loaded or completed at this oven", type: "boolean", required: true}, despite_problem: {label: "Start knowing the oven has an open problem (who did is kept on the problem)", type: "boolean"}}},
      // UI-SCREEN: /station/reflow/<machineId>/<orderId> and its work order prepare and record this oven run.
      {runBy: "member", id: "builds:sample-reflow", changes: "records", group: "make", label: "Record the oven temperature curve", description: "Read the bridge temperature samples for this run and preserve every earlier observation.", scope: "workspace", invokeHandler: "builds.sample-reflow", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, station_token: {label: "Authorized station credential", type: "text", required: true}}},
      // UI-SCREEN: /station/reflow/<machineId>/<orderId> and its work order prepare and record this oven run.
      {runBy: "member", id: "builds:finish-reflow", changes: "records", group: "make", label: "Record completed reflow", description: "Record the actual temperature curve or manual peak, duration and time above liquidus. Manufacturer limit violations stay flagged for inspection.", scope: "workspace", invokeHandler: "builds.finish-reflow", userInvokable: true, argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, station_token: {label: "Authorized station credential", type: "text", required: true}, confirmed_all_boards: {label: "Every board is loaded or completed at this oven", type: "boolean", required: true}, source: {label: "controller, manual or manual-recovery", type: "text", required: true}, peak_c: {label: "Measured peak Celsius", type: "number"}, duration_s: {label: "Measured total seconds", type: "number"}, above_liquidus_s: {label: "Measured seconds above liquidus", type: "number"}, notes: {label: "Run notes or controller recovery explanation", type: "text"}}},
      // UI-SCREEN: /station/reflow/<machineId>/<orderId> and its work order prepare and record this oven run.
      {runBy: "member", id: "builds:stop-reflow", changes: "records", group: "make", label: "Stop reflow at its station", description: "Stop the open T-962 controller or confirm the oven was stopped locally. Keep its interrupted run and temperature history.", scope: "workspace", invokeHandler: "builds.stop-reflow", userInvokable: false, effect: "physical", argsSchema: {order_id: {label: "Work order id", type: "text", required: true}, station_token: {label: "Authorized station credential", type: "text", required: true}, confirmed_all_boards: {label: "Every board is loaded or completed at this oven", type: "boolean", required: true}}},
      {
        // UI-SCREEN: /builds/<revision> lists machines and paste jars for assembly.
        id: "builds:placement-resources", changes: "records", group: "make", label: "Read assembly machines", description: "List native Machines records with their package calibrations and available paste jars.", scope: "workspace" as const, invokeHandler: "builds.placement-resources", userInvokable: true,
        runBy: "member",
      },
      {
        // UI-SCREEN: /builds/<revision> exports its prepared placement program.
        id: "builds:placement-program", changes: "records", group: "make", label: "Export a placement program", description: "Read the immutable placement files and feeder map prepared for an assembly work order. Vendor files are loaded and run at the machine.", scope: "workspace" as const, invokeHandler: "builds.placement-program", userInvokable: true,
        runBy: "member",
        argsSchema: { order_id: { label: "Work order id", type: "text", required: true } },
      },
      {
        // UI-SCREEN: /builds/<revision> saves verified package settings on a native machine.
        id: "builds:configure-placement-machine", changes: "records", group: "make", label: "Save placement calibration", description: "Save the operator-verified rotation, offsets, height and nozzle settings for each package on a native machine, with its measured work area.", scope: "workspace" as const, invokeHandler: "builds.configure-placement-machine", userInvokable: true,
        // ADMIN-ONLY: calibration is machine setup; a wrong rotation or offset misplaces every later board, and a member has no say over configuration
        runBy: "admin",
        argsSchema: { machine_kind: { label: "Machine kind", type: "text", required: true }, machine_id: { label: "Machine id", type: "text", required: true }, model: { label: "openpnp, neoden4, neoden-yy1, neoden-k1830, charmhigh-t48vb or charmhigh-t36va", type: "text", required: true }, packages: { label: "Verified package calibrations", type: "json", required: true }, work_area_width_mm: { label: "Work area width mm", type: "number", required: true }, work_area_height_mm: { label: "Work area height mm", type: "number", required: true } },
      },
      {
        // UI-SCREEN: /builds/<revision> records a reviewed paste application against the linked stencil.
        id: "builds:apply-assembly-paste", changes: "records", group: "make", label: "Record paste application", description: "Consume usable liquid paste once for a released work order and capture its jar, lot, amount and linked stencil. A lost reply recovers the original application.", scope: "workspace" as const, invokeHandler: "builds.apply-assembly-paste", userInvokable: true,
        runBy: "member",
        argsSchema: { order_id: { label: "Work order id", type: "text", required: true }, part_id: { label: "Paste jar id", type: "text", required: true }, kind: { label: "Paste collection kind", type: "text", required: true }, amount_ml: { label: "Paste applied in ml", type: "number", required: true }, confirmed_applied: { label: "The linked stencil and this jar were used for every board", type: "boolean", required: true } },
      },
      {
        // UI-SCREEN: /builds/<revision> binds calibrated placements and feeder slots to its kit.
        id: "builds:prepare-placement", changes: "records", group: "make", label: "Prepare a placement job", description: "Snapshot a machine's verified calibration, board geometry and exact reel-to-slot map against a released kit. A started program cannot be replaced.", scope: "workspace" as const, invokeHandler: "builds.prepare-placement", userInvokable: true,
        runBy: "member",
        argsSchema: { order_id: { label: "Work order id", type: "text", required: true }, machine_kind: { label: "Machine kind", type: "text", required: true }, machine_id: { label: "Machine id", type: "text", required: true }, geometry: { label: "PCB dimensions, origins and panel layout in mm", type: "json", required: true }, slots: { label: "Reel id to feeder slot map", type: "json", required: true } },
      },
      {
        // UI-SCREEN: /station/assembly/<machineId>/<orderId> scans a reel at its exact feeder slot.
        id: "builds:verify-feeder", changes: "records", group: "make", label: "Verify a feeder reel", description: "An authorized station scans the exact Cobblr reel QR at a slot in the prepared job. A wrong reel, expired MSL or revoked station is refused.", scope: "workspace" as const, invokeHandler: "builds.verify-feeder", userInvokable: true,
        runBy: "member",
        argsSchema: { order_id: { label: "Work order id", type: "text", required: true }, station_token: { label: "Authorized station credential", type: "text", required: true }, slot: { label: "Feeder slot", type: "text", required: true }, code: { label: "Scanned reel QR", type: "text", required: true } },
      },
      {
        // UI-SCREEN: /station/assembly/<machineId>/<orderId> starts a reviewed side at its authorized station.
        id: "builds:start-placement", changes: "records", group: "make", label: "Start placement", description: "Record the start of a prepared side after station authorization, every feeder scan, fresh MSL and paste readiness. Physically load and run vendor files at the machine; OpenPnP events can report the same start.", scope: "workspace" as const, invokeHandler: "builds.start-placement", userInvokable: false, effect: "physical",
        runBy: "member",
        argsSchema: { order_id: { label: "Work order id", type: "text", required: true }, station_token: { label: "Authorized station credential", type: "text", required: true }, side: { label: "top or bottom", type: "text", required: true }, source: { label: "manual or openpnp", type: "text", required: true }, coverage_hash: { label: "OpenPnP observed placement and board layout hash", type: "text" }, confirmed_all_boards: { label: "Every board is loaded and the machine is clear", type: "boolean", required: true } },
      },
      {
        // UI-SCREEN: /station/assembly/<machineId>/<orderId> records complete sides and the final physical stock draw.
        id: "builds:finish-placement", changes: "records", group: "make", label: "Finish placement", description: "Confirm every board completed this side. Once all required sides finish, consume the native kit including attrition and create placed-board stock atomically. OpenPnP completion must match every exported placement.", scope: "workspace" as const, invokeHandler: "builds.finish-placement", userInvokable: true,
        runBy: "member",
        argsSchema: { order_id: { label: "Work order id", type: "text", required: true }, station_token: { label: "Authorized station credential", type: "text", required: true }, side: { label: "top or bottom", type: "text", required: true }, source: { label: "manual or openpnp", type: "text", required: true }, coverage_hash: { label: "OpenPnP observed completed placement and board layout hash", type: "text" }, confirmed_all_boards: { label: "Every board completed this side", type: "boolean", required: true } },
      },
      {
        // UI-SCREEN: /instances/board-projects/:id reads through GET board-project to avoid refreshing its own query.
        id: "builds:board-project", changes: "records", group: "make", label: "Board revisions", description: "Read the board revisions belonging to a project. Changes nothing.",
        runBy: "member",
        examples: ["show this board\u2019s revisions"], scope: "workspace" as const, invokeHandler: "builds.board-project", effect: "none", userInvokable: true,
        argsSchema: {
          project_id: { label: "Project id", type: "text", required: true },
          project_kind: { label: "Project collection kind", type: "text", required: true },
        },
      },
      {
        id: "builds:save-board-revision", changes: "records", group: "make", label: "Import a board revision", description: "Import populated BOM and centroid CSV or KiCad position data as an immutable board revision. Units and bottom mirroring are confirmed explicitly. A changed file needs a new revision name.",
        runBy: "member",
        examples: ["import this KiCad board", "add rev B to this board"], scope: "workspace" as const, invokeHandler: "builds.save-board-revision", userInvokable: true,
        argsSchema: {
          project_id: { label: "Project id", type: "text", required: true },
          project_kind: { label: "Project collection kind", type: "text", required: true },
          revision: { label: "Revision name", type: "text", required: true },
          bom: { label: "BOM CSV text", type: "text", required: true },
          positions: { label: "Centroid text", type: "text", required: true },
          format: { label: "kicad, altium or eagle", type: "text", required: true },
          units: { label: "mm or in", type: "text", required: true },
          bottom_x_mirrored: { label: "The exported bottom X coordinates are mirrored", type: "boolean", required: true },
          mapping: { label: "Confirmed column headings by ref, value, package, mpn, manufacturer, x, y, rotation, side", type: "json" },
          notes: { label: "Revision notes", type: "text" },
        },
      },
      {
        id: "builds:create-assembly-order", changes: "records", group: "make", label: "Create assembly work order", description: "Plan a whole board quantity for an immutable revision. A request key makes retries safe. Reserve its kit and check fresh stock and moisture before release.",
        runBy: "member",
        scope: "workspace" as const, invokeHandler: "builds.create-assembly-order", userInvokable: true,
        argsSchema: {
          build_id: { label: "Board revision id", type: "text", required: true },
          boards: { label: "Whole board quantity", type: "number", required: true },
          request_key: { label: "Stable request key", type: "text", required: true },
          notes: { label: "Order notes", type: "text" },
        },
      },
      {
        // UI-SCREEN: /builds/<revision> lists work orders through the shared GET assembly-orders reader.
        id: "builds:assembly-orders", changes: "records", group: "make", label: "List assembly work orders", description: "List a board revision's native assembly work orders, quantities and current kit states. Changes nothing.",
        runBy: "member",
        scope: "workspace" as const, invokeHandler: "builds.assembly-orders", effect: "none", userInvokable: true,
        argsSchema: { build_id: { label: "Board revision id", type: "text", required: true } },
      },
      {
        // UI-SCREEN: /builds/<revision> reads this order and its kit through GET assembly-orders/:id.
        id: "builds:assembly-order", changes: "records", group: "make", label: "Read assembly kit", description: "Read a work order and its kit sorted by location, with fresh quantity and moisture readiness. Changes nothing.",
        runBy: "member",
        scope: "workspace" as const, invokeHandler: "builds.assembly-order", effect: "none", userInvokable: true,
        argsSchema: { order_id: { label: "Assembly work order id", type: "text", required: true } },
      },
      {
        id: "builds:change-assembly-order", changes: "records", group: "make", label: "Kit or release assembly order", description: "Reserve the entire component and blank-board kit, recheck stock and moisture before release, or cancel an unused order and return all reservations. Release does not start a machine.",
        runBy: "member",
        scope: "workspace" as const, invokeHandler: "builds.change-assembly-order", userInvokable: true,
        argsSchema: {
          order_id: { label: "Assembly work order id", type: "text", required: true },
          operation: { label: "kit, release or cancel", type: "text", required: true },
        },
      },
      {
        id: "builds:check-board-stock", changes: "records", group: "make", label: "Check board stock", description: "Check N boards against usable package stock, reservations, moisture clocks and placement attrition. Return a shortage and picks by location. Changes nothing.",
        runBy: "member",
        examples: ["do we have parts for fifty boards"], scope: "workspace" as const, invokeHandler: "builds.check-board-stock", effect: "none", userInvokable: true,
        argsSchema: {
          build_id: { label: "Board revision id", type: "text", required: true },
          boards: { label: "How many boards", type: "number", required: true },
        },
      },
      {
        id: "builds:board-cart", changes: "records", group: "make", label: "Export shortage cart", description: "Export the current component shortage as a distributor BOM-upload CSV. Upload and confirm the column mapping at the distributor. No order is submitted.",
        runBy: "member",
        examples: ["export these shortages for Mouser"], scope: "workspace" as const, invokeHandler: "builds.board-cart", effect: "none", userInvokable: true,
        argsSchema: {
          build_id: { label: "Board revision id", type: "text", required: true },
          boards: { label: "How many boards", type: "number", required: true },
          distributor: { label: "digikey, mouser or lcsc", type: "text", required: true },
        },
      },
      {
        id: "builds:order-blank-boards", changes: "records", group: "make", label: "Track a fabrication order", description: "Record a planned JLCPCB, PCBWay or OSH Park purchase, attached fab zip, expected date and tracking. On arrival the blank board count increases through normal purchase receiving. Place the order on the fab\u2019s site.",
        grantedAs: "inventory:create-part",
        examples: ["track this blank PCB order"], scope: "workspace" as const, invokeHandler: "builds.order-blank-boards", userInvokable: true,
        argsSchema: {
          build_id: { label: "Board revision id", type: "text", required: true },
          vendor: { label: "JLCPCB, PCBWay or OSH Park", type: "text", required: true },
          qty: { label: "Blank boards ordered", type: "number", required: true },
          request_key: { label: "Stable order request key", type: "text", required: true },
          source_file_id: { label: "Uploaded fabrication zip", type: "text", required: true },
          expected_arrival: { label: "Expected date", type: "text" },
          tracking_number: { label: "Tracking number", type: "text" },
        },
      },
      {
        id: "builds:link-board-stencil", changes: "records", group: "make", label: "Record revision stencil", description: "Link stock of a framed or frameless stencil to a board revision, or create its stock record. Keep its received count on the stock page.",
        grantedAs: "inventory:create-part",
        examples: ["link this framed stencil to rev B"], scope: "workspace" as const, invokeHandler: "builds.link-board-stencil", userInvokable: true,
        argsSchema: {
          build_id: { label: "Board revision id", type: "text", required: true },
          style: { label: "framed or frameless", type: "text", required: true },
          part_id: { label: "Existing stencil stock id", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:build-one",
        changes: "records",
        runBy: "member",
        examples: ["built one of those", "make two of these"],
        undoable: true,
        label: "Build one",
        description:
          "Record building N of a build: decrement each component from inventory stock (via inventory:adjust-stock), log a build run, and (if the build has an output part) increment that. Generic capability; a bundle/app composes it. Args: { build_id, qty? }.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.build-one",
        userInvokable: true,
        argsSchema: {
          planned_id: { label: "Floor job for these materials", type: "text" },
          build_id: { label: "Build id", type: "text" },
          qty: { label: "How many to build", type: "number" },
        },
      },
      {
        // NO-PHRASING: a wire target the good print verdict fires; nobody asks for it by name
        group: "make",
        id: "builds:credit-output",
        changes: "records",
        runBy: "member",
        label: "Count a build's output as made",
        description:
          "Add a build's output part to stock for N builds that came out good. The second half of builds:build-one when a fabrication job defers its output to the good verdict (a failed or scrapped print adds nothing). Args: { build_id, qty? }.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.credit-output",
        argsSchema: {
          build_id: { label: "Which build made the output, defaults to the record this ran on", type: "text" },
          qty: { label: "How many builds came out good, defaults to 1", type: "number" },
        },
        userInvokable: false,
      },
      {
        // NO-PHRASING: a wire target the print verdict fires; nobody asks for it by name
        group: "make",
        id: "builds:record-yield",
        changes: "records",
        runBy: "member",
        label: "Record a print's good and scrap",
        description:
          "Write a judged print's counts (good, scrap) into the build's quantity log, so the build and its work orders read one yield. Fired by digifab.job.outcome; counts once per job. Args: none (reads the event).",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.record-yield",
        argsSchema: {},
        userInvokable: false,
        wireOnly: true,
      },
      {
        // NO-PHRASING: the door behind an order line's "Make this"; people ask the order, not builds
        // UI-REACH: a sales order line's "Make this" button plans it (sales POST /orders/:id/items/:itemId/make)
        group: "make",
        id: "builds:plan-for",
        changes: "records",
        runBy: "member",
        label: "Plan a work order for a part",
        description:
          "Plan the build that makes a part, for a record in another module (a sales order): a work order of qty, which closes by itself when that many good ones have been counted. Refuses when no build makes the part. Asking again for the same record sets the qty. Args: { part_id, qty, source_kind?, source_id?, due_date? }.",
        scope: "workspace" as const,
        invokeHandler: "builds.plan-for",
        argsSchema: {
          part_id: { label: "The part to make", type: "text", required: true },
          qty: { label: "How many", type: "number", required: true },
          source_kind: { label: "The kind of record it is made for", type: "text" },
          source_id: { label: "The record it is made for", type: "text" },
          due_date: { label: "When it is due, ISO date", type: "text" },
        },
        userInvokable: false,
      },
      {
        // NO-PHRASING: a read another module makes of its own work orders; nobody asks for it by name
        // UI-REACH: a sales order's lines show what is being made for them and how many are made (sales GET /orders/:id)
        group: "make",
        id: "builds:work-orders-for",
        changes: "records",
        runBy: "member",
        label: "Work orders made for a record",
        description:
          "The work orders planned for one record, each with its build, qty, how many are made (good parts, handed out oldest order first) and whether it is done. Changes nothing. Args: { source_kind, source_id }.",
        scope: "workspace" as const,
        invokeHandler: "builds.work-orders-for", effect: "none",
        argsSchema: {
          source_kind: { label: "The kind of record", type: "text", required: true },
          source_id: { label: "The record", type: "text", required: true },
        },
        userInvokable: false,
      },
      {
        // UI-REACH: making a job in Estimates and jobs plans its routing here (estimates POST /jobs)
        group: "make",
        id: "builds:plan-routing",
        changes: "records",
        runBy: "member",
        examples: ["plan the routing for that job"],
        label: "Plan a routing for a record",
        description:
          "Make a build with these steps and materials for a record in another module (a shop job) and plan one run of it. Asking again for the same record answers the routing it already has. A part kept by revision is made to the revision in use: its recipe is not touched, and these steps are kept on the run to compare. Args: { name, qty, due_date?, source_kind, source_id, made_for_kind?, made_for_id?, job_no?, customer_id?, customer_name?, customer_po?, notes?, output_part_id?, steps: [{ ref, name, description?, minutes, plan? }], materials?: [{ part_id, quantity, notes? }] }. A step's minutes are for the whole run, setup included; a material's quantity is per piece.",
        scope: "workspace" as const,
        invokeHandler: "builds.plan-routing",
        argsSchema: {
          name: { label: "What the routing is called", type: "text", required: true },
          qty: { label: "How many", type: "number", required: true },
          due_date: { label: "When it is due, ISO date", type: "text" },
          source_kind: { label: "The kind of record it is made for", type: "text", required: true },
          source_id: { label: "The record it is made for", type: "text", required: true },
          made_for_kind: { label: "The kind of record it is kept under, when not the one it is made for", type: "text" },
          made_for_id: { label: "The record it is kept under", type: "text" },
          job_no: { label: "The job number people already use for it", type: "text" },
          customer_id: { label: "The customer's id", type: "text" },
          customer_name: { label: "The customer's name", type: "text" },
          customer_po: { label: "The customer's purchase order number", type: "text" },
          notes: { label: "Notes", type: "text" },
          output_part_id: { label: "The stocked part it makes, when there is one", type: "text" },
          steps: { label: "The steps, in order", type: "json", required: true },
          materials: { label: "Stocked parts each piece uses", type: "json" },
        },
        userInvokable: false,
      },
      {
        // UI-REACH: a job shows its steps' progress and its actual times (estimates GET /jobs/:id)
        group: "make",
        id: "builds:routing-actuals",
        changes: "records",
        runBy: "member",
        examples: ["what was logged against that job's routing"],
        label: "What was logged against a record's routing",
        description:
          "Each step of the routing made for one record with its status, minutes logged (labor, machine, setup) and good, scrap and rework counts, and the stock its runs used; for a part kept by revision, the steps it was estimated at beside the revision's (own_plan); also whether it is on the floor yet, who may release it, and what stops it. Changes nothing. Args: { source_kind, source_id }.",
        scope: "workspace" as const,
        invokeHandler: "builds.routing-actuals", effect: "none",
        argsSchema: {
          source_kind: { label: "The kind of record", type: "text", required: true },
          source_id: { label: "The record", type: "text", required: true },
        },
        userInvokable: false,
      },
      {
        group: "make",
        id: "builds:reverse-one",
        changes: "records",
        runBy: "member",
        examples: ["that build failed", "undo the last build"],
        undoable: true,
        label: "Reverse a build",
        description:
          "Undo a recorded build of N: put each component back into inventory stock and (if the build has an output part) decrement that. The failure leg of builds:build-one (a scrapped/failed fabrication run). Args: { build_id, qty? }.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.reverse-one",
        argsSchema: {
          build_id: { label: "Which build to reverse, defaults to the record this ran on", type: "text" },
          qty: { label: "How many to reverse, defaults to 1", type: "number" },
          run_id: { label: "Which run of the build to take back, defaults to the newest not yet taken back", type: "text" },
        },
        userInvokable: false,
      },
      {
        group: "make",
        id: "builds:add-component",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["the shelf also takes four M4 screws"],
        label: "Add a component",
        description: "Add a part, or another build as a sub-assembly, to what this build is made of, with how many each build uses.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.add-component",
        argsSchema: {
          part_id: { label: "The part's id", type: "text" },
          sub_assembly_build_id: { label: "Or another build used as a sub-assembly", type: "text" },
          quantity: { label: "How many each build uses", type: "number", required: true },
          optional: { label: "Optional component", type: "boolean" },
          use_stock: { label: "For a sub-assembly, take it from stock first", type: "boolean" },
          recoverable: { label: "For a part, back to stock if the print is scrapped", type: "boolean" },
          notes: { label: "Notes", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:remove-component",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["the shelf no longer uses the brackets"],
        label: "Remove a component",
        description: "Take a part or sub-assembly off what this build is made of.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.remove-component",
        argsSchema: {
          component: { label: "Which component (its id, or the part's id)", type: "text", required: true },
        },
      },
      {
        group: "make",
        id: "builds:add-step",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["add a sanding step of 15 minutes"],
        label: "Add a step",
        description: "Add a step to the end of this build's routing, with how long it should take.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.add-step",
        argsSchema: {
          name: { label: "What the step is called", type: "text", required: true },
          est_minutes: { label: "How long it should take, in minutes", type: "number" },
          setup_minutes: { label: "Minutes to set it up once", type: "number" },
          work_centre: { label: "Where it is done", type: "text" },
          required_skill: { label: "A skill whoever does it must hold", type: "text" },
          description: { label: "What is done", type: "text" },
          job: { label: "The job a quality decision sends for rework (its number)", type: "text" },
          resolve_disposition: { label: "Only name the job the rework is for", type: "boolean" },
        },
      },
      {
        group: "make",
        id: "builds:change-step",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["mark the gluing step done"],
        label: "Change a step",
        description: "Change one of this build's steps: mark it doing, done or skipped, rename it, move it, or change its time or notes.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.change-step",
        argsSchema: {
          step: { label: "Which step (its name)", type: "text", required: true },
          status: { label: "todo, doing, done or skipped", type: "text" },
          name: { label: "Its new name", type: "text" },
          position: { label: "Its place in the routing (1 is first)", type: "number" },
          est_minutes: { label: "How long it should take, in minutes", type: "number" },
          setup_minutes: { label: "Minutes to set it up once", type: "number" },
          work_centre: { label: "Where it is done", type: "text" },
          required_skill: { label: "A skill whoever does it must hold", type: "text" },
          notes: { label: "Notes", type: "text" },
          despite_problem: { label: "Start the step knowing its machine has an open problem (who did is kept on the problem)", type: "boolean" },
        },
      },
      // ACTION-TEMPLATE: its handler sits in the one file of this module's problem or stop actions, beside the siblings it undoes; the consequence is tested in a-stopped-job-cannot-be-started-from-any-path.test.ts (the service and the gate) and api/tests/a-machine-problem-and-a-stopped-job-hold-work-back-in-the-real-stack.test.ts (the routes) (#10037)
      {
        group: "make",
        // UI-SCREEN: /builds
        id: "builds:stop-job",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["stop this job, the customer asked us to wait", "put the Smith job on hold until Monday", "don't start the bracket job: the drawing changed"],
        label: "Stop this job",
        description:
          "Stop this job so no work can be started on it, from any screen, the assistant or an automation, until the stop is lifted or its day comes. Say why, optionally until what day (YYYY-MM-DD), and who may lift it: anyone (the default), admin, or stopper (only the person who stopped it, and an admin). The reason is shown wherever the job is. This is not the stock a draft order keeps aside (Stock kept until). Args: { why, until?, who_may_lift? }.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.stop-job",
        userInvokable: true,
        argsSchema: {
          why: { label: "Why it is stopped", type: "text", required: true },
          until: { label: "The day it lets go by itself (optional, 2026-12-28)", type: "text" },
          who_may_lift: { label: "Who may lift it: anyone, admin or stopper", type: "text" },
        },
      },
      // ACTION-TEMPLATE: its handler sits in the one file of this module's problem or stop actions, beside the siblings it undoes; the consequence is tested in a-stopped-job-cannot-be-started-from-any-path.test.ts (the service and the gate) and api/tests/a-machine-problem-and-a-stopped-job-hold-work-back-in-the-real-stack.test.ts (the routes) (#10037)
      {
        group: "make",
        // UI-SCREEN: /builds
        id: "builds:lift-stop",
        changes: "records",
        runBy: "member",
        examples: ["start the Smith job again", "lift the stop on the bracket job", "the customer says go ahead"],
        label: "Lift the stop on this job",
        description:
          "Lift the stop on this job so work can start on it again. Who may lift it is what the stop said (anyone, an admin, or the person who stopped it); an admin always may. Args: { note? }.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.lift-stop",
        userInvokable: true,
        argsSchema: { stop_id: { label: "The stop being lifted", type: "text" }, note: { label: "A note on why it is lifted (optional)", type: "text" } },
      },
      {
        group: "make",
        id: "builds:remove-step",
        changes: "records",
        runBy: "member",
        examples: ["drop the painting step"],
        label: "Remove a step",
        description: "Remove a step from this build's routing, with the time and counts logged against it.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.remove-step",
        argsSchema: {
          step: { label: "Which step (its name)", type: "text", required: true },
        },
      },
      {
        group: "make",
        id: "builds:log-step-time",
        changes: "records",
        runBy: "member",
        examples: ["I spent 20 minutes sanding"],
        label: "Log time on a step",
        description: "Record minutes of labour, machine or setup time spent on one of this build's steps.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.log-step-time",
        argsSchema: {
          step: { label: "Which step (its name)", type: "text", required: true },
          minutes: { label: "Minutes spent", type: "number", required: true },
          kind: { label: "labor, machine or setup", type: "text" },
          notes: { label: "Notes", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:log-step-count",
        changes: "records",
        runBy: "member",
        examples: ["two were scrap at the drilling step"],
        label: "Count good or scrap at a step",
        description: "Record how many came out good, scrap or needing rework at one of this build's steps.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.log-step-count",
        argsSchema: {
          step: { label: "Which step (its name)", type: "text", required: true },
          kind: { label: "good, scrap or rework", type: "text", required: true },
          quantity: { label: "How many", type: "number", required: true },
          reason: { label: "Why (for scrap or rework)", type: "text" },
          disposition: { label: "This count carries out a saved quality decision", type: "boolean" },
          job: { label: "The job a quality decision scraps from (its number)", type: "text" },
          resolve_disposition: { label: "Only name the job operation the step stands for", type: "boolean" },
        },
      },
      {
        group: "make",
        id: "builds:plan-build",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["plan ten of these for Friday"],
        label: "Plan this build",
        description: "Plan making this build: how many, by when, and how urgent. It shows on the schedule.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.plan-build",
        argsSchema: {
          qty: { label: "How many", type: "number" },
          due_date: { label: "When it is due, a day like 2026-10-23", type: "text" },
          priority: { label: "How urgent (higher first)", type: "number" },
          notes: { label: "Notes", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:change-plan",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["push the shelf run to next week"],
        label: "Change a planned build",
        description: "Change a planned run of this build: how many, when it is due, how urgent, or mark it done or cancelled.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.change-plan",
        argsSchema: {
          plan: { label: "Which planned run (empty: the only open one)", type: "text" },
          qty: { label: "How many", type: "number" },
          due_date: { label: "When it is due, a day like 2026-10-23", type: "text" },
          priority: { label: "How urgent (higher first)", type: "number" },
          status: { label: "planned, done or cancelled", type: "text" },
          notes: { label: "Notes", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:remove-plan",
        changes: "records",
        runBy: "member",
        examples: ["take the shelf run off the schedule"],
        label: "Remove a planned build",
        description: "Remove a planned run of this build from the schedule.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.remove-plan",
        argsSchema: {
          plan: { label: "Which planned run (empty: the only open one)", type: "text" },
        },
      },
      {
        // UI-SCREEN: /builds/jobs starts a job from its New job form.
        group: "make",
        id: "builds:create-job",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["start a job for 200 brackets due Friday"],
        label: "Start a job",
        description: "Put a quantity of something on the floor as a job: it takes a number and its own copy of the routing. Name the part, and give its operations when it has no routing yet. Asked twice for the same source record it answers with the job there is.",
        scope: "workspace" as const,
        invokeHandler: "builds.create-job",
        userInvokable: true,
        argsSchema: {
          part: { label: "What is being made", type: "text", oneOf: "what" },
          build_id: { label: "Or the build it is made from", type: "text", oneOf: "what" },
          qty: { label: "How many", type: "number", required: true },
          due_date: { label: "When it is due, a day like 2026-10-23", type: "text" },
          priority: { label: "How urgent (higher first)", type: "number" },
          operations: { label: "Its operations in order, each with name, work_centre, setup_minutes, est_minutes for each piece, required_skill", type: "json" },
          part_label: { label: "What the customer calls it", type: "text" },
          source_kind: { label: "The kind of record it is made for", type: "text" },
          source_id: { label: "The record it is made for", type: "text" },
          job_no: { label: "Job number (empty: the next one)", type: "text" },
          customer: { label: "Customer", type: "text" },
          customer_po: { label: "Customer's order number", type: "text" },
          spec: { label: "Specification", type: "text" },
          notes: { label: "Notes for the floor", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:release-job",
        changes: "records",
        runBy: "member",
        examples: ["send the shelf run to the floor"],
        label: "Release to the floor",
        description: "Turn a planned run of this build into a job on the floor, with a number and its own copy of the routing. From then on each operation has its own state and counts.",
        appliesTo: { kinds: ["builds:build"] },
        invokeHandler: "builds.release-job",
        argsSchema: {
          plan: { label: "Which planned run (empty: the only open one)", type: "text" },
          job_no: { label: "Job number (empty: the next one)", type: "text" },
          customer: { label: "Customer", type: "text" },
          customer_po: { label: "Customer's order number", type: "text" },
          spec: { label: "Specification", type: "text" },
          notes: { label: "Notes for the floor", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:start-operation",
        changes: "records",
        runBy: "member",
        primary: true,
        examples: ["start blasting on J-1002"],
        label: "Start an operation",
        description: "Start working on one of this job's operations. The time runs until it is stopped or the operation is done.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.start-operation",
        argsSchema: {
          operation: { label: "Which operation (its name)", type: "text", required: true },
          worker_id: { label: "The worker, when it is not you", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
          kind: { label: "labor or setup", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:pause-operation",
        changes: "records",
        runBy: "member",
        examples: ["pause coating, the powder ran out"],
        label: "Stop working on an operation",
        description: "Stop the time on one of this job's operations, with a reason. It is paused once nobody is left on it.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.pause-operation",
        argsSchema: {
          operation: { label: "Which operation (its name)", type: "text", required: true },
          reason: { label: "Why it stopped", type: "text" },
          worker_id: { label: "The worker, when it is not you", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
        },
      },
      {
        group: "make",
        // UI-REACH: workforce:clock-out calls it, so the clock screen is its screen
        id: "builds:stop-worker-timers",
        changes: "records",
        runBy: "member",
        examples: ["Sam went home, stop his timers"],
        label: "Stop a person's timers",
        description: "Stop every operation timer one worker has running, at the time they went off the clock, and say which they were. Clocking out does this by itself.",
        scope: "workspace" as const,
        invokeHandler: "builds.stop-worker-timers",
        argsSchema: {
          worker_id: { label: "The worker", type: "text", required: true },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
          at: { label: "When they stopped (empty: now)", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:report-operation",
        changes: "records",
        runBy: "member",
        undoable: true,
        primary: true,
        examples: ["20 good and 1 scrap at coating on J-1002"],
        label: "Report pieces",
        description: "Count pieces good, scrap or to rework at one of this job's operations. Good ones go on to the next operation. Report as often as pieces are finished.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.report-operation",
        argsSchema: {
          operation: { label: "Which operation (its name)", type: "text", required: true },
          good: { label: "Good", type: "number", oneOf: "count" },
          scrap: { label: "Scrap", type: "number", oneOf: "count" },
          rework: { label: "To rework here", type: "number", oneOf: "count" },
          reason: { label: "Why (for scrap or rework)", type: "text", ask: true },
          worker_id: { label: "The worker, when it is not you", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
          request_key: { label: "A key that makes asking again safe", type: "text" },
        },
      },
      { // ACTION-TEMPLATE: run only from Undo, so no sentence asks for it
        // NO-PHRASING: the way back for a job started by mistake, run only from its Undo
        // UI-SCREEN: the answer to Start a job offers it as Undo.
        group: "make",
        id: "builds:take-back-job",
        changes: "records",
        runBy: "member",
        internal: true,
        label: "Take a new job back",
        description: "Cancel a job started by mistake. Refused once anybody has worked on it.",
        scope: "workspace" as const,
        invokeHandler: "builds.take-back-job",
        userInvokable: false,
        argsSchema: { job: { label: "The job", type: "text", required: true } },
      },
      { // ACTION-TEMPLATE: run only from Undo, so no sentence asks for it
        // NO-PHRASING: the way back for a count, run only from its Undo
        // UI-SCREEN: /builds/jobs/:id offers Undo after every report.
        group: "make",
        id: "builds:take-back-report",
        changes: "records",
        runBy: "member",
        internal: true,
        label: "Take a count back",
        description: "Take back a count reported by mistake. Refused once the next operation has worked on those pieces.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.take-back-report",
        userInvokable: false,
        argsSchema: {
          report: { label: "The report's ids", type: "list", required: true },
          worker_id: { label: "The worker, when it is not you", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:change-operation",
        changes: "records",
        runBy: "member",
        examples: ["block curing, the oven is down", "skip the masking step"],
        label: "Block, clear, skip or reopen",
        description: "Block one of this job's operations with a reason, clear it again, skip it so its pieces go straight on, or bring a skipped one back.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.change-operation",
        argsSchema: {
          operation: { label: "Which operation (its name)", type: "text", required: true },
          change: { label: "What to do", type: "text", required: true, choices: [{ value: "block", label: "Block" }, { value: "unblock", label: "Clear" }, { value: "skip", label: "Skip" }, { value: "reopen", label: "Reopen" }] },
          reason: { label: "Why", type: "text", ask: true },
          worker_id: { label: "The worker, when it is not you", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
        },
      },
      { // ACTION-TEMPLATE: no sentence asks for it, another module does
        // NO-PHRASING: the seam another module's hold uses; a person blocks an operation instead
        // UI-REACH: placed and lifted by the module that owns the hold
        group: "make",
        id: "builds:hold-operation",
        changes: "records",
        // ADMIN-ONLY: a hold outranks the people doing the work, who must not lift it
        runBy: "admin",
        undoable: true,
        label: "Hold an operation",
        description: "Stop work on a job for another record, such as a quality hold. Only the same record lifts it. With no operation named, the one the work has reached is held.",
        scope: "workspace" as const,
        invokeHandler: "builds.hold-operation",
        userInvokable: false,
        argsSchema: {
          job: { label: "The job", type: "text", required: true },
          operation: { label: "Which operation (empty: where the work is)", type: "text" },
          held_by: { label: "The record that holds it, as kind:id", type: "text", required: true },
          reason: { label: "Why", type: "text", required: true },
        },
      },
      { // ACTION-TEMPLATE: no sentence asks for it, another module does
        // NO-PHRASING: the seam another module's hold uses; a person clears a block instead
        // UI-REACH: placed and lifted by the module that owns the hold
        group: "make",
        id: "builds:release-operation-hold",
        changes: "records",
        // ADMIN-ONLY: a hold outranks the people doing the work, who must not lift it
        runBy: "admin",
        internal: true,
        label: "Lift a hold on an operation",
        description: "Let work go on after the record that held it lets go.",
        scope: "workspace" as const,
        invokeHandler: "builds.release-operation-hold",
        userInvokable: false,
        argsSchema: {
          job: { label: "The job", type: "text", required: true },
          held_by: { label: "The record that held it, as kind:id", type: "text", required: true },
          operation: { label: "Only this operation (empty: all it holds)", type: "text" },
          reason: { label: "Why", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:split-job",
        changes: "records",
        runBy: "member",
        examples: ["send 15 of J-1002 ahead", "strip and recoat 4 of J-1002"],
        label: "Split a job",
        description: "Send some of the pieces in front of an operation on as a job of their own: ahead of the rest, or back to an earlier operation for rework, with an extra step first when they need one.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.split-job",
        argsSchema: {
          operation: { label: "The operation the pieces are at", type: "text", required: true },
          qty: { label: "How many", type: "number", required: true },
          back_to: { label: "Send them back to this operation", type: "text", ask: true },
          rework_step: { label: "Extra step to do on them first", type: "text", ask: true },
          reason: { label: "Why", type: "text", ask: true },
          worker_id: { label: "The worker, when it is not you", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:close-job-short",
        changes: "records",
        runBy: "member",
        examples: ["close J-1002 short, the customer took what we had"],
        label: "Close short",
        description: "Close a job that will not make them all, with the reason. What was made stays counted.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.close-job-short",
        argsSchema: {
          reason: { label: "Why it closes with fewer", type: "text", required: true },
          worker_id: { label: "The worker, when it is not you", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:print-traveler",
        changes: "records",
        runBy: "member",
        examples: ["print the traveler for J-1002"],
        label: "Print the traveler",
        description: "Print the sheet that goes with this job: its routing, a code for every operation and boxes to sign.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.print-traveler",
        argsSchema: {
          printer: { label: "Which printer (empty: the default one)", type: "text" },
        },
      },
      {
        group: "make",
        id: "builds:read-job",
        changes: "records",
        runBy: "member",
        effect: "none",
        examples: ["how far is J-1002"],
        label: "Read a job",
        description: "This job's operations with their states, counts, time and who is working on them. Changes nothing.",
        appliesTo: { kinds: ["builds:job"] },
        invokeHandler: "builds.read-job",
        argsSchema: {},
      },
      {
        // UI-SCREEN: /builds/floor shows the queue.
        group: "make",
        id: "builds:floor-queue",
        changes: "records",
        runBy: "member",
        effect: "none",
        examples: ["what is next at the coat booth"],
        label: "What is next on the floor",
        description: "The operations ready to work on, in due-date order, for the whole shop or one work centre. Changes nothing.",
        scope: "workspace" as const,
        invokeHandler: "builds.floor-queue",
        userInvokable: true,
        argsSchema: {
          work_centre: { label: "Work centre", type: "text" },
          include_waiting: { label: "Also those still waiting for pieces", type: "boolean" },
          mine: { label: "Only what I can do", type: "boolean" },
          worker_id: { label: "Only what this worker can do", type: "text" },
          worker_session: { label: "Worker session returned by badge or PIN sign-in", type: "text" },
        },
      },
      {
        // UI-SCREEN: /workforce (Today tab, who is in)
        group: "make",
        id: "builds:running-steps",
        changes: "records",
        runBy: "member",
        effect: "none",
        examples: ["who is working on what right now"],
        label: "What is running now",
        description: "The operations somebody has a timer running on right now, and who. Changes nothing.",
        scope: "workspace" as const,
        invokeHandler: "builds.running-steps",
        userInvokable: true,
        argsSchema: {},
      },
      {
        // UI-SCREEN: /builds/floor has them under Floor rules.
        group: "make",
        id: "builds:set-floor-rules",
        changes: "workspace",
        // ADMIN-ONLY: the rules bind everybody on the floor, so whoever works under them does not set them
        runBy: "admin",
        examples: ["stop an operation when scrap passes 5 percent"],
        label: "Set the floor rules",
        description: "Whether operations may start out of order, how far past what arrived they may report, and the scrap share that stops one.",
        scope: "workspace" as const,
        invokeHandler: "builds.set-floor-rules",
        userInvokable: true,
        argsSchema: {
          allow_out_of_sequence: { label: "Operations may start out of order", type: "boolean" },
          over_report_pct: { label: "May report over what arrived, in percent", type: "number" },
          scrap_limit_pct: { label: "Stop an operation past this scrap, in percent (none: no limit)", type: "text" },
        },
      },
      {
        // UI-SCREEN: /builds the build's sub-assembly line toggles Use stock first / Always make.
        group: "make",
        id: "builds:set-sub-assembly-source",
        changes: "records",
        runBy: "member",
        examples: ["Always make the controller boards for the printer build", "Use the stocked harnesses first when building the loom"],
        label: "Use stock first or always make",
        description: "Sets whether a build takes a sub-assembly from stock before making more, or always makes it from its parts.",
        scope: "workspace",
        invokeHandler: "builds.set-sub-assembly-source",
        userInvokable: true,
        argsSchema: {
          build: { label: "Build", type: "text", required: true },
          sub_assembly: { label: "Sub-assembly", type: "text", required: true },
          use_stock: { label: "Take it from stock first", type: "boolean", required: true },
        },
      },
      {
        // UI-SCREEN: /builds the build's part line toggles Comes back if scrapped.
        group: "make",
        id: "builds:set-line-recoverable",
        changes: "records",
        runBy: "member",
        examples: ["Put the brass inserts back if a bracket print is scrapped"],
        label: "Comes back if a print is scrapped",
        description: "Sets whether a build's part line goes back to stock when a fabrication job is scrapped or cancelled after it ran, or stays used up like filament it melted.",
        scope: "workspace",
        invokeHandler: "builds.set-line-recoverable",
        userInvokable: true,
        argsSchema: {
          build: { label: "Build", type: "text", required: true },
          part: { label: "Part", type: "text", required: true },
          recoverable: { label: "Back to stock if the print is scrapped", type: "boolean", required: true },
        },
      },
    ],
  },

  // A fabrication job that produces this build consumes its components on send
  // (digifab.job.build_committed { buildId, qty }, read by build-one) and
  // counts its output when the plate is judged good (digifab.job.build_output). Belongs to builds: it owns the action. Inert for a
  // workspace without digifab (the event never fires) and for a job with no
  // linked build (the event never fires).
  subscribes: ["digifab.job.build_committed", "digifab.job.build_output", "digifab.job.build_reversed", "digifab.job.outcome"],

  contributes: {
    panels: [{ id: "builds:board-revisions", surface: "entity-detail-panel" as const, target: "projects:project", title: "Board revisions" }, { id: "builds:part-revisions", surface: "entity-detail-panel" as const, target: "inventory:part", title: "Revisions", appliesTo: { traits: ["physical"] } }],
    wires: [
      {
        source_kind: "digifab:job",
        action_id: "builds:build-one",
        trigger_type: "event",
        trigger_event: "digifab.job.build_committed",
      },
      // The output leg: the plate was judged good, so its output counts as made
      // (#4050). Payload { buildId, qty } is the good count.
      {
        source_kind: "digifab:job",
        action_id: "builds:credit-output",
        trigger_type: "event",
        trigger_event: "digifab.job.build_output",
      },
      // The quality leg: every judged print that produced a build writes its
      // good and scrap into the build's quantity log (#4053), so the plate
      // verdict and the build's own yield are one record, not two.
      {
        source_kind: "digifab:job",
        action_id: "builds:record-yield",
        trigger_type: "event",
        trigger_event: "digifab.job.outcome",
      },
      // The failure leg: a committed build whose job then failed / was cancelled
      // / was scrapped never produced its output — put the components back and
      // remove the output credit. Same payload shape ({ buildId, qty }).
      {
        source_kind: "digifab:job",
        action_id: "builds:reverse-one",
        trigger_type: "event",
        trigger_event: "digifab.job.build_reversed",
      },
    ],
  },
});
