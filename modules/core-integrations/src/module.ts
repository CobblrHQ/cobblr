// core-integrations — outbound + inbound external connectors.
//
// Two halves:
//   - Outbound: Slack/Discord/webhook/email (more to come) — fired by
//     wires that match an entity event to a connector + action.
//   - Inbound: workspace gets a stable webhook URL per connector;
//     incoming POSTs are validated, dispatched to a registered
//     handler, and emitted as platform events that the rest of the
//     module surface can subscribe to.
//
// See docs/modules/core-integrations.md.
//
// Stock band. Built-in connectors register at module load — the
// registry lives in the platform layer, so additional connectors can
// be added from other modules without modifying this one.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "core-integrations",
  version: "0.4.0",
  displayName: "Integrations",
  description:
    "Connect your workspace to Slack, Discord, email and other services, sending and receiving updates as things happen.",
  icon: "plug",
  band: "stock",
  autoEnable: true, // ambient capability — on for every workspace

  schema: {
    tablePrefix: "core_integrations_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],

  // AI-REACH: no kinds by design. A connector holds CREDENTIALS for an outside
  // service, so creating or editing one is deliberately not agent-writable.
  // What a person does to one that carries no secret (sync now, switch a
  // section, archive, test) is an action below. Sending through a connector is
  // a service (services.ts, invoke_service). The wires built on top are read
  // through get_workspace_setup (part: "automations").

  provides: {
    entityKinds: [],
  },

  exposes: {
    events: [
      "core-integrations.connector.created",
      "core-integrations.connector.updated",
      "core-integrations.connector.deleted",
      "core-integrations.connector.invoked",
      "core-integrations.connector.failed",
      "core-integrations.inbound.token.created",
      "core-integrations.inbound.token.revoked",
      "core-integrations.inbound.received",
      "core-integrations.sync.received",
    ],
    actions: [
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:sync-now",
        changes: "records",
        runBy: "member",
        examples: ["sync my shop now", "pull the latest orders from the store"],
        label: "Sync now",
        description:
          "Run a connected source's sync for one section right away instead of waiting for its next turn, after its first import has been approved. Says what changed.",
        scope: "workspace",
        invokeHandler: "core-integrations.sync-now",
        userInvokable: true,
        argsSchema: {
          connection: { label: "Which connection (its name)", type: "text", required: true },
          section: { label: "Which section it syncs (products, orders, …)", type: "text", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:set-sync",
        // ADMIN-ONLY: the page's own route PUT /sync/connections/:id/syncs/:entityType is owner or admin (sync.ts)
        runBy: "admin",
        examples: ["stop syncing the shop's products", "sync the orders every 15 minutes"],
        // Not undoable: switching a sync on starts writes from outside that an Undo could not take back, so it always asks first.
        label: "Turn a sync on or off",
        changes: "workspace",
        description:
          "Turn live sync for one section of a connected source on or off, and how often it runs. Live sync starts only after the section's first import has been approved.",
        scope: "workspace",
        invokeHandler: "core-integrations.set-sync",
        userInvokable: true,
        argsSchema: {
          connection: { label: "Which connection (its name)", type: "text", required: true },
          section: { label: "Which section it syncs (products, orders, …)", type: "text", required: true },
          enabled: { label: "true to sync it, false to stop", type: "boolean", required: true },
          cadence_min: { label: "Every how many minutes (1 to 1440; empty keeps the default)", type: "number" },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:archive-sync-connection",
        changes: "workspace",
        // ADMIN-ONLY: the page's own route POST /sync/connections/:id/archive is owner or admin (sync.ts)
        runBy: "admin",
        examples: ["archive the old shop connection"],
        undoable: true,
        label: "Archive a connection",
        description:
          "Move a connected source to the history list and stop its syncing. Nothing is deleted: its settings and what it brought in stay, and it can be brought back.",
        scope: "workspace",
        invokeHandler: "core-integrations.archive-sync-connection",
        userInvokable: true,
        argsSchema: {
          connection: { label: "Which connection (its name)", type: "text", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:unarchive-sync-connection",
        changes: "workspace",
        // ADMIN-ONLY: the page's own route POST /sync/connections/:id/unarchive is owner or admin (sync.ts)
        runBy: "admin",
        examples: ["bring the old shop connection back"],
        undoable: true,
        label: "Bring a connection back",
        description: "Bring an archived connected source back to the list. Its syncing stays off until someone turns it on again.",
        scope: "workspace",
        invokeHandler: "core-integrations.unarchive-sync-connection",
        userInvokable: true,
        argsSchema: {
          connection: { label: "Which connection (its name)", type: "text", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:test-sync-connection",
        changes: "records",
        // ADMIN-ONLY: the page's own route POST /sync/connections/:id/test is owner or admin (sync.ts)
        runBy: "admin",
        examples: ["is the shop connection still working"],
        label: "Test a sync connection",
        description:
          "Check that a connected source still answers with the credentials stored for it, and say what it said. The credentials themselves are never shown.",
        scope: "workspace",
        invokeHandler: "core-integrations.test-sync-connection",
        userInvokable: true,
        argsSchema: {
          connection: { label: "Which connection (its name)", type: "text", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:test-connection",
        changes: "records",
        runBy: "member",
        examples: ["check the Slack connection works"],
        label: "Test a connector",
        description:
          "Check that an outgoing connector (Slack, Discord, a webhook) still accepts the credentials stored for it, and say what it said. The credentials themselves are never shown.",
        scope: "workspace",
        invokeHandler: "core-integrations.test-connection",
        userInvokable: true,
        argsSchema: {
          connector: { label: "Which connector (its name)", type: "text", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:show-discord-servers", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "records",
        runBy: "member",
        examples: ["which discord channels does cobblr manage"],
        label: "Show linked Discord servers",
        description:
          "List the Discord servers linked to this workspace with their categories and channels, which ones Cobblr manages, and which were made for a print-update rule.",
        scope: "workspace",
        invokeHandler: "core-integrations.show-discord-servers",
        userInvokable: true,
        effect: "none",
        undoable: false,
        argsSchema: {},
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:sync-discord-server", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "workspace",
        // ADMIN-ONLY: reading a server rewrites what Setup shows about it, which only an owner or admin manages; the page's route POST /discord/servers/:id/sync gates on this action's own id
        runBy: "admin",
        examples: ["refresh the discord channels"],
        label: "Read a Discord server again",
        description:
          "Read a linked server's categories and channels from Discord, so a channel made by hand shows up in Setup. Changes nothing in Discord.",
        scope: "workspace",
        invokeHandler: "core-integrations.sync-discord-server",
        userInvokable: true,
        argsSchema: {
          server: { label: "Which server (its name; optional when only one is linked)", type: "text" },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:create-discord-category", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "workspace",
        // ADMIN-ONLY: makes a category in a server the workspace manages; the page's route gates on this action's own id, owner or admin
        runBy: "admin",
        examples: ["make a Printers category in discord"],
        label: "Make a Discord category",
        description:
          "Make a category in a linked Discord server, as the Cobblr bot. Cobblr will manage it afterwards.",
        scope: "workspace",
        invokeHandler: "core-integrations.create-discord-category",
        userInvokable: true,
        argsSchema: {
          server: { label: "Which server (its name; optional when only one is linked)", type: "text" },
          name: { label: "The category's name", type: "text", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:create-discord-channel", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "workspace",
        // ADMIN-ONLY: makes a channel in a server the workspace manages; the page's route gates on this action's own id, owner or admin
        runBy: "admin",
        examples: ["make a discord channel for the new printer"],
        label: "Make a Discord channel",
        description:
          "Make a text channel in a linked Discord server, optionally inside a category. Undo moves it to Archived; Cobblr never deletes a channel.",
        scope: "workspace",
        invokeHandler: "core-integrations.create-discord-channel",
        userInvokable: true,
        argsSchema: {
          server: { label: "Which server (its name; optional when only one is linked)", type: "text" },
          name: { label: "The channel's name", type: "text", required: true },
          category: { label: "Which category it goes in (its name)", type: "text" },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:rename-discord-channel", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "workspace",
        // ADMIN-ONLY: renames a channel others read; the page's route gates on this action's own id, owner or admin
        runBy: "admin",
        examples: ["rename the bambi channel"],
        label: "Rename a Discord channel",
        description:
          "Rename a channel Cobblr manages (one it made, or one handed over). A channel Cobblr does not manage is never changed.",
        scope: "workspace",
        invokeHandler: "core-integrations.rename-discord-channel",
        userInvokable: true,
        argsSchema: {
          server: { label: "Which server (its name; optional when only one is linked)", type: "text" },
          channel: { label: "Which channel (its name)", type: "text", required: true },
          name: { label: "The new name", type: "text", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:move-discord-channel", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "workspace",
        // ADMIN-ONLY: moves a channel between categories; the page's route gates on this action's own id, owner or admin
        runBy: "admin",
        examples: ["move the thumper channel into Printers"],
        label: "Move a Discord channel",
        description:
          "Move a channel Cobblr manages into another category, or out of its category when none is named.",
        scope: "workspace",
        invokeHandler: "core-integrations.move-discord-channel",
        userInvokable: true,
        argsSchema: {
          server: { label: "Which server (its name; optional when only one is linked)", type: "text" },
          channel: { label: "Which channel (its name)", type: "text", required: true },
          category: { label: "Which category to move it to (its name; empty for none)", type: "text" },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:archive-discord-channel", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "workspace",
        // ADMIN-ONLY: takes a channel out of use for everyone in the server; the page's route gates on this action's own id, owner or admin
        runBy: "admin",
        examples: ["archive the retired printer's channel"],
        label: "Archive a Discord channel",
        description:
          "Move a channel Cobblr manages to the server's Archived category and stop posting to it. Nothing is deleted: deleting is done in Discord. It acts outside the workspace, so it is confirmed first.",
        scope: "workspace",
        invokeHandler: "core-integrations.archive-discord-channel",
        userInvokable: true,
        argsSchema: {
          server: { label: "Which server (its name; optional when only one is linked)", type: "text" },
          channel: { label: "Which channel (its name)", type: "text", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:hand-over-discord-channel", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "workspace",
        // ADMIN-ONLY: decides which channels Cobblr may change; the page's route gates on this action's own id, owner or admin
        runBy: "admin",
        examples: ["let cobblr manage the general channel"],
        label: "Hand a Discord channel to Cobblr",
        description:
          "Let Cobblr rename, move and archive a channel someone made in Discord (handed true), or take it back (handed false).",
        scope: "workspace",
        invokeHandler: "core-integrations.hand-over-discord-channel",
        userInvokable: true,
        argsSchema: {
          server: { label: "Which server (its name; optional when only one is linked)", type: "text" },
          channel: { label: "Which channel (its name)", type: "text", required: true },
          handed: { label: "true to hand it over, false to take it back", type: "boolean", required: true },
        },
      },
      {
        group: "more",
        // UI-SCREEN: /configuration/integrations
        id: "core-integrations:unlink-discord-server", // ACTION-TEMPLATE: the Discord actions share one handler file, api/discord-actions.ts, as their routes share api/discord-servers.ts; a test names each id
        changes: "workspace",
        // ADMIN-ONLY: stops Cobblr managing a whole server; the page's route gates on this action's own id, owner or admin
        runBy: "admin",
        examples: ["unlink the discord server"],
        label: "Unlink a Discord server",
        description:
          "Stop managing a linked Discord server. Its channels stay in Discord exactly as they are; the server can then be linked again, to this or another workspace.",
        scope: "workspace",
        invokeHandler: "core-integrations.unlink-discord-server",
        userInvokable: true,
        argsSchema: {
          server: { label: "Which server (its name; optional when only one is linked)", type: "text" },
        },
      },
    ],
  },

  subscribes: [],
});
