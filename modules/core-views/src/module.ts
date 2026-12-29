// core-views — saved views (filters, sort, layout) over any entity
// kind. The platform contract calls for kanban / calendar / gantt /
// table / list / hierarchy renderers; v0.1 ships the storage + a
// generic list-type renderer. Other view types land as the registry
// of supported types grows in the web bundle.
//
// Band: stock. Default-installed; users can disable to drop the
// /views endpoints (any module that handled its own list pages still
// works without core-views — this module is additive).
//
// Module-owned data: one tenant table, core_views_views, holding
// saved view configs. The "what data does this view show?" question
// is delegated to the kernel's list resolver (platform().entities
// .list()) — modules opt their kinds in by registering a list
// resolver alongside their existing single-entity resolver.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "core-views",
  version: "0.7.2",
  displayName: "Views",
  description:
    "Save the ways you like to see a list (filtered, sorted, as a board or a calendar) and come back to them.",
  icon: "layout-list",
  band: "stock",
  autoEnable: true, // ambient capability — on for every workspace

  // Browse-not-configure: this is a page you VISIT, so it owns a nav entry
  // and one canonical URL rather than living under /configuration.
  nav: {
    label: "Views",
    route: "/views",
    icon: "layout-list",
  },

  schema: {
    tablePrefix: "core_views_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],

  // No entityKinds — views are an infrastructure concept, not a
  // domain entity end-users would attach files / actions to.
  // AI-REACH: no kinds by design. A saved view is READ through the shared
  // registry's get_workspace_setup (part: "views") and CREATED through the
  // workspace action below — declaring a kind to make it agent-reachable would
  // put views in nav and on the pairing/label surfaces, which they are not.
  provides: { entityKinds: [] },

  exposes: {
    events: [
      "core-views.view.created",
      "core-views.view.updated",
      "core-views.view.deleted",
    ],
    notifications: [
      { eventType: "core-views.report.sent", label: "Scheduled reports", description: "A view you asked to have sent to you: its rows, as you may read them." },
    ],
    actions: [
      {
        // WORKSPACE-scoped, and also the way back for save-view (by view_id).
        group: "organise",
        // UI-SCREEN: /views
        id: "core-views:delete-view",
        changes: "records",
        runBy: "member",
        examples: ["delete the Idle machines board", "get rid of the old orders view"],
        undoable: true,
        label: "Remove a saved view",
        description:
          "Remove a saved view by its name. Only a view this person can see: one shared with the workspace, or their own. The records it showed are not touched, and Undo puts the view back.",
        icon: "trash-2",
        scope: "workspace" as const,
        invokeHandler: "core-views.delete-view",
        argsSchema: {
          view: { label: "Which view (its name)", type: "text", oneOf: "which-view" },
          view_id: { label: "The view's id, when it is known", type: "text", oneOf: "which-view" },
        },
      },
      {
        // WORKSPACE-scoped: it configures the workspace, it does not run on a
        // record. Rides invoke_action, so it inherits the confirm gate, the
        // permission check and the change ledger (labels:set-code precedent).
        // UI-SCREEN: /views
        group: "organise",
        id: "core-views:save-view",
        changes: "records",
        runBy: "member",
        examples: ["save this as a board", "make me a kanban of tasks"],
        undoable: true,
        label: "Save a view",
        description:
          "Save a new view of one kind of record (a table, a list, a kanban board, a calendar or a gantt timeline), optionally pinned to the dashboard. Runs on the workspace, not a record. The view is shared with the whole workspace. Check what already exists with get_workspace_setup before adding another. 'Save this as a board' means the screen the person is on (CURRENT VIEW: its kind, its filter): run it with a name taken from that screen ('Idle machines') rather than asking what to call it; they can rename it after.",
        icon: "layout-dashboard",
        scope: "workspace",
        invokeHandler: "core-views.save-view",
        argsSchema: {
          config: { label: "The view's configuration: columns, grouping, filters", type: "json" },
          entity_kind: { label: "Which kind of record (e.g. inventory:part)", type: "text", required: true },
          name: { label: "What to call the view", type: "text", required: true },
          view_type: { label: "table, list, kanban, calendar or gantt", type: "text", required: true },
          pinned: { label: "Pin it to the dashboard", type: "boolean" },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /views
        id: "core-views:edit-view",
        changes: "records",
        runBy: "member",
        examples: ["rename the Idle machines board to Free machines", "unpin the orders table"],
        undoable: true,
        label: "Change a saved view",
        description:
          "Rename a saved view, change its layout (table, list, kanban, calendar or gantt) or its columns and filters, or pin or unpin it on the dashboard. Only a view this person can see; a shared view stays shared.",
        icon: "layout-dashboard",
        scope: "workspace",
        invokeHandler: "core-views.edit-view",
        userInvokable: true,
        argsSchema: {
          view: { label: "Which view (its name)", type: "text", required: true },
          name: { label: "Its new name", type: "text" },
          view_type: { label: "table, list, kanban, calendar or gantt", type: "text" },
          config: { label: "Its configuration: columns, grouping, filters", type: "json" },
          pinned: { label: "Pin it to the dashboard (false to unpin)", type: "boolean" },
        },
      },
      {
        // NO-PHRASING: the way back for delete-view, run only from Undo
        group: "organise",
        id: "core-views:restore-view",
        changes: "records",
        runBy: "member",
        internal: true,
        examples: ["put the view back"],
        label: "Put a removed view back",
        description: "Internal, the inverse of removing a saved view: puts it back as it was, for whoever it belonged to. Runs from Undo on the card; not for direct use.",
        icon: "undo",
        scope: "workspace" as const,
        userInvokable: false,
        invokeHandler: "core-views.restore-view",
        argsSchema: {
          view: { label: "The removed view, as it was", type: "json" },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /views (a view's Edit sheet: "Put back as the bundle made it")
        id: "core-views:reset-view",
        changes: "records",
        runBy: "member",
        examples: ["put the Groceries pinned view back the way it came", "reset the Low stock view to the bundle's version"],
        label: "Put a view back as its bundle made it",
        description: "Undo a person's changes to a view that came with a bundle (its columns, sort, filters, name, layout), putting it back exactly as the bundle's current version has it. Only a view that came with a bundle; a view made by hand has nothing to go back to.",
        scope: "workspace",
        invokeHandler: "core-views.reset-view",
        userInvokable: true,
        undoable: true,
        argsSchema: {
          view: { label: "Which view (its name)", type: "text", required: true },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /views (a view's Report sheet)
        id: "core-views:share-view",
        changes: "records",
        // ADMIN-ONLY: choosing who a shared view is for is curating it, as the route refuses anyone else
        runBy: "admin",
        undoable: true,
        examples: ["share the late orders view with admins and editors only", "let everyone see the Idle machines board"],
        label: "Choose who a saved view is for",
        description: "Say who may open a saved view: everyone, only me, or some roles (owner, admin, editor, operator, member, guest). Owners and admins always see a shared view. Who may read the records themselves does not change. Args: { view, with }.",
        icon: "users",
        scope: "workspace",
        invokeHandler: "core-views.share-view",
        argsSchema: {
          view: { label: "Which view (its name)", type: "text", required: true },
          expected: { label: "The version being undone (Undo only)", type: "text" },
          with: { label: "everyone, only me, or role names separated by commas", type: "text", required: true },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /views (a view's Report sheet)
        id: "core-views:schedule-view",
        changes: "records",
        runBy: "member",
        undoable: true,
        examples: ["send me the Open orders view every monday at 7", "stop sending me the stock report"],
        label: "Send me a view on a schedule",
        description: "Have a saved view sent to the person asking, as a report, every day, week or month, or stop it (every: off). It goes by the channels they chose for Scheduled reports and holds only what they may read. Args: { view, every: day|week|month|off, on_day?: weekday name, or 1-31 for month, hour?: 0-23, time_zone?: such as America/Chicago }.",
        icon: "calendar-clock",
        scope: "workspace",
        invokeHandler: "core-views.schedule-view",
        argsSchema: {
          view: { label: "Which view (its name)", type: "text", required: true },
          expected: { label: "The schedule being undone (Undo only)", type: "text" },
          restore_off: { label: "Restore a paused schedule (Undo only)", type: "boolean" },
          every: { label: "day, week, month or off", type: "text", required: true },
          on_day: { label: "Which weekday, or day of the month", type: "text" },
          hour: { label: "Hour, 0 to 23 (default 8)", type: "number" },
          time_zone: { label: "Time zone (default UTC)", type: "text" },
        },
      },
      {
        group: "organise",
        // UI-SCREEN: /views (a view's Report sheet)
        id: "core-views:send-view",
        changes: "records",
        runBy: "member",
        examples: ["send me the Open orders report now"],
        label: "Send me a view now",
        description: "Send a saved view to the person asking, now, as a report. It goes by the channels they chose for Scheduled reports. Args: { view }.",
        icon: "send",
        scope: "workspace",
        invokeHandler: "core-views.send-view",
        argsSchema: {
          view: { label: "Which view (its name)", type: "text", required: true },
        },
      },
    ],
  },

  subscribes: [],
  lifecycle: {
    onBoot: async () => {
      // What it shows on the dashboard, read in its one request (#6563).
      const { registerViewsDashboardReads } = await import("./dashboard-reads.js");
      registerViewsDashboardReads();
      // BORN WITH: nothing; a workspace has no schedule until a person makes one.
      const { registerReportSends } = await import("./send-sweep.js");
      registerReportSends();
    },
  },
});
