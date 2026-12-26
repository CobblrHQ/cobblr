// core-devices — the device substrate. A *capability* (ambient plumbing, no nav
// noun): connections, the driver registry, egress, the actuator + inbound
// ingest, and the device → entity links live here so every device-touching
// consumer (digifab fabrication, core-print, the smart-shelf / irrigation
// bundles) sits on ONE substrate instead of overreaching `digifab`.
// See docs/architecture/core-devices-extraction.md.
//
// PR 1 ships only the device → entity LINK; connections/drivers/actuator/ingest
// migrate here in subsequent PRs.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "core-devices",
  version: "0.2.10",
  displayName: "Devices",
  description:
    "Connect a scale, a reader or another device to the thing it measures, in one place.",
  icon: "cpu",
  band: "stock",
  autoEnable: true, // ambient capability — on for every workspace, no nav noun

  schema: {
    tablePrefix: "core_devices_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],

  contributes: { panels: [{
    // DELIBERATELY universal: a sensor can measure any record; its kind does not restrict the attachment.
    id: "core-devices:readings", surface: "entity-detail-panel", target: "*", title: "Sensor readings",
  }] },

  provides: {
    entityKinds: [],
  },

  exposes: {
    // Inbound device events (chip → Cobblr; moved here from digifab). A wire — or
    // the ingest path's link resolution — turns these into entity actions.
    events: [
      "core-devices.device.reading",
      "core-devices.record.reading",
      "core-devices.device.scanned",
      "core-devices.device.counted",
      // The actuator ack (moved here from digifab.command.sent).
      "core-devices.command.sent",
      // A connection created, changed or removed: what a consumer that
      // watches connections keeps its watch-list from (#3034).
      "core-devices.connection.changed",
    ],
    eventPayloads: { "core-devices.record.reading": ["orgId", "connection", "device", "entityKind", "entityId", "value", "unit", "at"] },
    actions: [
      {
        // NO-PHRASING: fires on a DEVICE reading and self-locates the entity; nobody asks for it, they ask for what it does to the thing
        group: "more",
        id: "core-devices:apply-to-linked-entity",
        changes: "records",
        runBy: "member",
        label: "Apply a device event to its linked entity",
        description:
          "Resolve a device's (connection, device) link to a Cobblr entity and perform the link's mode by invoking the entity-owning module's action (e.g. a scale reading → inventory:set-stock). Wire-driven; the ingest path applies it automatically when a link exists. Reads the device payload from the event.",
        // DELIBERATELY universal: fires on DEVICE events (inbound ingest) where
        // the wire's source kind is irrelevant — the handler self-locates the
        // linked entity. Scoping by kind/trait here would be false precision.
        appliesTo: { any: true },
        invokeHandler: "core-devices.apply-to-linked-entity",
        wireOnly: true,
        userInvokable: false,
      },
      {
        group: "more",
        id: "core-devices:run-command",
        changes: "records",
        // ADMIN-ONLY: sends a command to a physical device; no page route sends one, so a person does it at the device
        runBy: "admin",
        examples: ["open the valve for 30 seconds", "send that command to the controller"],
        label: "Run a device command",
        description:
          "Fire a parameterized command-and-forget at a connected actuator/controller (open a valve for N seconds, call a Home Assistant service, flip a relay. Wire-invokable: an entity's schedule (e.g. each plant's water_rrule) commands a device with THAT entity's own params. `connection` + `command` are fixed wire args; the rest pass through as the command's params. Reaches the device via platform().devices.getDriver) works for any connection kind (digifab fabrication drivers, edge-adapter, etc.).",
        // Physical things command devices (a plant waters, a part reorders
        // ink). Trait-scoped so "Run a device command" stops offering itself
        // on subscriptions and tasks; a workspace can broaden it per-axis on
        // /actions if their use genuinely differs (that page exists for this).
        appliesTo: { traits: ["physical"] },
        invokeHandler: "core-devices.run-command",
        argsSchema: {
          // Those two are fixed; any further args pass through to the device as the
          // command's own params, so they cannot be enumerated here.
          connection: { label: "Which connection to send through, its id or name", type: "text" },
          command: { label: "The command to run on the device", type: "text" },
        },
        userInvokable: false,
      },
    ],
  },
});
