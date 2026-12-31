// core-apps — custom worker apps (H1, Tier A). A WorkspaceApp is a
// structured, declarative composition (pages → blocks) that a member
// opens in the portal to do their job. The App Player (web) renders
// it; every block resolves through the kernel's capability +
// field-read-scope (H2) boundary, so it's safe by construction — the
// app can never show or do anything the member's capabilities don't
// already allow.
//
// Band: stock. Default-installed; disable it and the worker-app
// surface simply isn't there (the portal still renders pinned views).
// "Stay structured" — this is NOT a freeform drag-drop builder; the
// view system + actions + custom fields ARE the customization layer.
// See docs/modules/custom-app-layer.md +
// docs/modules/member-portal-and-permissions.md.
//
// Module-owned data: one tenant table, core_apps_apps, holding app
// definitions. Blocks reference views (core-views), actions, and
// entity kinds — the player orchestrates those existing endpoints; this
// module just stores definitions + enforces who may open which app.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "core-apps",
  version: "0.3.0",
  displayName: "Apps",
  description:
    "Simple screens for the people who work with your things: the lists, buttons and forms they need, and nothing more.",
  icon: "layout-dashboard",
  band: "stock",
  autoEnable: true, // ambient capability — on for every workspace

  schema: {
    tablePrefix: "core_apps_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],

  // No entityKinds — an app is an infrastructure/presentation concept,
  // not a domain entity end-users attach files / actions to.
  // AI-REACH: no kinds by design. A user-built app's RECORDS are reachable as
  // ordinary kinds (that is the point of the app), and the apps themselves are
  // read through get_workspace_setup (part: "apps", whole) and built, changed,
  // checked and removed by the workspace actions below, the same save the
  // editor's routes make.
  provides: { entityKinds: [] },

  exposes: {
    events: [
      "core-apps.app.created",
      "core-apps.app.updated",
      "core-apps.app.deleted",
    ],
    actions: [
      { // ACTION-TEMPLATE: handlers share app-store.ts with the editor's routes and are registered together in api/app-actions.ts; api/tests/an-assistant-builds-an-app-the-owner-sees-without-touching-it.test.ts runs them
        // UI-SCREEN: /configuration/apps
        group: "organise",
        id: "core-apps:create-app",
        changes: "workspace",
        // ADMIN-ONLY: POST /apps gates on this action's own id (requireCapability), so the page and the assistant answer to one grant; the admin tier holds it
        runBy: "admin",
        examples: ["build me a dashboard app of my printers", "make an app for the farm"],
        undoable: true,
        label: "Build an app",
        description:
          "Build a new app from a definition: pages of blocks (view, stat, markdown, form, action, record, scan, or a custom block of HTML and JS) and an optional theme. A custom block's height is pixels, or \"fill\" for all the room the screen has; ?display=full on an app's address shows it alone on a wall screen. A view or stat block names a saved view by its id (get_workspace_setup, part views, lists them), and a stat's field must be one of that view's records' fields; check a definition first with validate-app. An app whose custom block an assistant wrote runs only for the workspace owner until they allow it for everyone, in one tap on the app. Undo takes the app away again.",
        icon: "layout-dashboard",
        scope: "workspace",
        invokeHandler: "core-apps.create-app",
        argsSchema: {
          slug: { label: "The app's address: lower-case words joined by hyphens", type: "text", required: true },
          name: { label: "What to call the app", type: "text", required: true },
          icon: { label: "An icon name", type: "text" },
          visible_capability: { label: "The action a member must be allowed to see it; empty for every member", type: "text" },
          pages: { label: "The pages, each with a slug, a title and its blocks", type: "json" },
          theme: { label: "Its colours, font and logo", type: "json" },
        },
      },
      { // ACTION-TEMPLATE: handlers share app-store.ts with the editor's routes and are registered together in api/app-actions.ts; api/tests/an-assistant-builds-an-app-the-owner-sees-without-touching-it.test.ts runs them
        // UI-SCREEN: /configuration/apps
        group: "organise",
        id: "core-apps:update-app",
        changes: "workspace",
        // ADMIN-ONLY: PATCH /apps/:slug gates on this action's own id (requireCapability), so the page and the assistant answer to one grant; the admin tier holds it
        runBy: "admin",
        examples: ["change the stat block on the farm app", "rename the print farm app"],
        undoable: true,
        label: "Change an app",
        description:
          "Change an app: its name, icon, who sees it, its pages (send them whole; a custom block's height is pixels or \"fill\") or its theme; what is not sent stays. Read the app first (read-app) and send its pages back changed. New references are checked as in build-an-app. A change an assistant makes to a custom block holds that code for the owner again until they allow it. Undo puts the app back as it was, unless it has been changed since.",
        icon: "layout-dashboard",
        scope: "workspace",
        invokeHandler: "core-apps.update-app",
        argsSchema: {
          app: { label: "Which app (its slug)", type: "text", required: true },
          name: { label: "Its new name", type: "text" },
          icon: { label: "An icon name", type: "text" },
          visible_capability: { label: "The action a member must be allowed to see it; empty for every member", type: "text" },
          pages: { label: "All of its pages, changed", type: "json" },
          theme: { label: "Its colours, font and logo", type: "json" },
        },
      },
      { // ACTION-TEMPLATE: handlers share app-store.ts with the editor's routes and are registered together in api/app-actions.ts; api/tests/an-assistant-builds-an-app-the-owner-sees-without-touching-it.test.ts runs them
        // UI-SCREEN: /configuration/apps
        group: "organise",
        id: "core-apps:read-app",
        changes: "workspace",
        // ADMIN-ONLY: reading an app whole includes code the editor would otherwise hide from members; the admin tier reads it
        runBy: "admin",
        examples: ["show me the farm app's blocks", "what is in the print farm app"],
        label: "Read an app",
        description:
          "Read an app whole: its pages and blocks, theme, who wrote it, whether its custom code runs for everyone yet, and what in it would not validate. Without an app, every app in the workspace. Changes nothing.",
        icon: "layout-dashboard",
        scope: "workspace",
        invokeHandler: "core-apps.read-app",
        userInvokable: false,
        effect: "none",
        argsSchema: {
          app: { label: "Which app (its slug); empty for all of them", type: "text" },
        },
      },
      { // ACTION-TEMPLATE: handlers share app-store.ts with the editor's routes and are registered together in api/app-actions.ts; api/tests/an-assistant-builds-an-app-the-owner-sees-without-touching-it.test.ts runs them
        // UI-REACH: a dry run for the assistant; the editor checks a definition as it saves it
        group: "organise",
        id: "core-apps:validate-app",
        changes: "records",
        // ADMIN-ONLY: POST /apps/validate gates on this action's own id (requireCapability); the admin tier holds it
        runBy: "admin",
        examples: ["check this app before you save it", "will these blocks work"],
        label: "Check an app",
        description:
          "Check an app definition without saving it: the structure, a record or form on a kind that does not exist, an action that does not fit its kind, a view or stat block whose view id this workspace does not have (unknown_view, naming the views there are) and a stat adding a field its records lack. Changes nothing.",
        icon: "layout-dashboard",
        scope: "workspace",
        invokeHandler: "core-apps.validate-app",
        userInvokable: false,
        effect: "none",
        argsSchema: {
          slug: { label: "The app's slug, when checking a change to an app that exists", type: "text" },
          name: { label: "The app's name", type: "text" },
          pages: { label: "The pages, each with a slug, a title and its blocks", type: "json", required: true },
          theme: { label: "Its colours, font and logo", type: "json" },
        },
      },
      { // ACTION-TEMPLATE: handlers share app-store.ts with the editor's routes and are registered together in api/app-actions.ts; api/tests/an-assistant-builds-an-app-the-owner-sees-without-touching-it.test.ts runs them
        // UI-SCREEN: /configuration/apps
        group: "organise",
        id: "core-apps:delete-app",
        changes: "workspace",
        // ADMIN-ONLY: DELETE /apps/:slug gates on this action's own id (requireCapability); the admin tier holds it
        runBy: "admin",
        examples: ["delete the farm app", "remove the old print farm app"],
        label: "Delete an app",
        description:
          "Remove an app for everyone: its pages go with it. It cannot be undone, so it waits for the person's confirm like every other assistant delete.",
        icon: "trash-2",
        scope: "workspace",
        invokeHandler: "core-apps.delete-app",
        argsSchema: {
          app: { label: "Which app (its slug)", type: "text", required: true },
        },
      },
      { // ACTION-TEMPLATE: handlers share app-store.ts with the editor's routes and are registered together in api/app-actions.ts; api/tests/an-assistant-builds-an-app-the-owner-sees-without-touching-it.test.ts runs them
        // NO-PHRASING: the way back for build-an-app and change-an-app, run only from Undo
        group: "organise",
        id: "core-apps:restore-app",
        changes: "workspace",
        // ADMIN-ONLY: only Undo runs it, for whoever could make the change it takes back
        runBy: "admin",
        internal: true,
        examples: ["put the app back"],
        label: "Put an app back as it was",
        description: "Internal, the inverse of building or changing an app: puts it back as it was, or takes away one a run made, unless it has been changed since. Runs from Undo on the card; not for direct use.",
        icon: "undo",
        scope: "workspace",
        userInvokable: false,
        invokeHandler: "core-apps.restore-app",
        argsSchema: {
          app: { label: "The app's slug", type: "text" },
          snapshot: { label: "The app as it was; empty to take it away", type: "json" },
          expect_updated_at: { label: "When the run left it", type: "text" },
        },
      },
    ],
  },

  subscribes: [],
});
