import { defineModule } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { CoreCadenceDB } from "./db.js";

export default defineModule({
  name: "core-cadence",
  version: "0.2.14",
  maturity: "beta",
  displayName: "Cadence",
  description:
    "Learns how fast you use something up and tells you before it runs out, so you can reorder in time.",
  icon: "repeat",
  band: "stock",
  // Opt-in, not ambient: a workspace that doesn't track consumables shouldn't
  // pay for an event ledger it never writes to.
  autoEnable: false,

  schema: {
    tablePrefix: "core_cadence_",
    migrationsDir: "./migrations",
  },

  api: () => import("./api/index.js"),

  dependencies: [],

  exposes: {
    // The KINDS of workspace notification this module sends, so the
    // workspace can say who each kind is for (Configuration > Who gets told).
    notifications: [
      { eventType: "core-cadence.buy-less", label: "Buy less of this", description: "A thing you keep buying faster than you use it." },
    ],
    // Consumers wire off these rather than importing the module (isolation).
    events: [
      "core-cadence.reorder.due",
      "core-cadence.buy-less.suggested",
    ],
    actions: [
      {
        // NO-PHRASING: the way back for another action, run only from Undo
        group: "service",
        id: "core-cadence:remove-event",
        changes: "records",
        runBy: "member",
        internal: true,
        label: "Remove a recorded event",
        description:
          "Internal, the inverse of recording an event: removes it again, by the event's id or by the source_ref the announcer filed it under (every row carrying that reference). Runs from Undo on the card and from a scan attach's undo; not for direct use.",
        icon: "undo",
        scope: "workspace" as const,
        userInvokable: false,
        invokeHandler: "core-cadence.remove-event",
        argsSchema: {
          event_id: { label: "The event's id", type: "text" },
          source_ref: { label: "The announcer's reference to what caused the event(s), e.g. core-scan:inbox:<id>", type: "text" },
        },
      },
      {
        // Wire/AI-invokable so a receipt import or a list check-off can record a
        // purchase without knowing this module's HTTP shape. NOT userInvokable:
        // people record consumption by using the app, not by filing ledger rows.
        group: "service",
        id: "core-cadence:record-event",
        changes: "records",
        runBy: "member",
        examples: ["bought two more today", "used one of those"],
        undoable: true,
        label: "Record a stock event",
        description:
          "Append a quantity change (purchase / consume / adjust / discard) for a record, so its consumption cadence stays current. Args: { event_type, qty_delta, context?, source?, unit_price?, occurred_at? }.",
        // THE genericity guarantee, enforced by the platform rather than by
        // convention: cadence applies to anything that declares a quantity, so
        // groceries, filament, coffee and medications all qualify and nothing
        // here ever names a use case.
        appliesTo: { hasFieldRole: "quantity" },
        invokeHandler: "core-cadence.record-event",
        argsSchema: {
          event_type: { label: "What happened: purchase, consume, adjust or discard", type: "text", required: true },
          qty_delta: { label: "How much the quantity changed, negative for a decrease", type: "number" },
          context: { label: "Optional note about where this came from", type: "text" },
          source: { label: "Optional id of whatever triggered it", type: "text" },
          unit_price: { label: "Optional price per unit", type: "number" },
          occurred_at: { label: "When it happened, ISO date, defaults to now", type: "text" },
          source_ref: { label: "Optional reference to what caused it, so that thing's undo can void it", type: "text" },
        },
        userInvokable: false,
      },
    ],
  },

  subscribes: ["core-scan.stock.observed", "core-scan.stock.retracted", "inventory.stock.observed", "lists.item.unchecked"],

  lifecycle: {
    onBoot: async () => {
      const { startCadenceSweeper } = await import("./sweeper.js");
      startCadenceSweeper();
      const { registerDeletedCadence } = await import("./deletion-participant.js");
      registerDeletedCadence();
      // Someone observed stock moving. We keep the ledger, so we care - and the
      // observer does not need to know that. This is the same write the HTTP
      // route and the record-event action use, so a fact recorded this way is
      // indistinguishable from one filed the other two ways.
      const { platform } = await import("@cobblr/platform-contract");
      const { recordCadenceEvent, RecordBody, cadenceEnabledFor } = await import("./record.js");
      // Two announcers, one shape, one subscriber: a scan committing a purchase
      // (core-scan) and a person's one-tap mark on an item (inventory: Use one,
      // Used up, Finished it, Threw it out, Restock one, Replaced with a fresh
      // one). The taps used to change the count and tell the ledger nothing, so
      // finishing a box of tea and restocking an identical one never taught the
      // interval (2026-09-08).
      const observed = async (payload: unknown, delivery?: import("@cobblr/platform-contract").EventDelivery) => {
        const p = (payload ?? {}) as Record<string, unknown>;
        const orgId = typeof p.orgId === "string" ? p.orgId : null;
        if (!orgId) return;
        // The bus has no notion of "enabled for this workspace"; the HTTP door
        // gets that from requireModuleEnabled. Cadence is opt-in, so without
        // this check a scan in a workspace that never wanted a ledger would
        // still try to write one - and one that switched Cadence OFF would keep
        // being written to, because disable keeps the tables.
        if (!(await cadenceEnabledFor(orgId))) return;
        // Same schema as the HTTP door, so a malformed announcement is rejected
        // up front with a reason, not discovered as a Postgres error.
        const parsed = RecordBody.safeParse(p);
        if (!parsed.success) {
          console.warn("[core-cadence] stock.observed ignored:", parsed.error.issues[0]?.message ?? "invalid");
          return;
        }
        const userId = typeof p.userId === "string" ? p.userId : null;
        // A bad write is the announcer's bug, not a reason to take the ledger
        // down: log it and keep the subscriber alive for the next one.
        try {
          await platform().tenants.withDb(orgId, (raw) =>
            recordCadenceEvent(raw as Kysely<CoreCadenceDB>, orgId, userId, parsed.data, delivery?.id),
          );
        } catch (err) {
          console.warn("[core-cadence] stock.observed not recorded:", (err as Error)?.message ?? err);
          if (delivery) throw err;
        }
      };
      // SAYS-WHY: Maintains the observation ledger for the model; sweeper.ts explains reorder and buy-less decisions on their records.
      platform().events.on("core-scan.stock.observed", "core-cadence", observed);
      // SAYS-WHY: Maintains the observation ledger for the model; sweeper.ts explains reorder and buy-less decisions on their records.
      platform().events.on("inventory.stock.observed", "core-cadence", observed);
      // SAYS-WHY: The ordered producer queue retains the undo behind its observation; removing the saved source is idempotent.
      platform().events.on("core-scan.stock.retracted", "core-cadence", async (payload) => {
        const p = payload as { orgId?: unknown; source_ref?: unknown };
        if (typeof p.orgId !== "string" || typeof p.source_ref !== "string" || !(await cadenceEnabledFor(p.orgId))) return;
        const source = p.source_ref;
        await platform().tenants.withDb(p.orgId, raw => (raw as Kysely<CoreCadenceDB>).deleteFrom("core_cadence_events").where("source_ref", "=", source).execute());
      });
      // A shopping line unticked: the purchase its tick filed was never made.
      // SAYS-WHY: Maintains the observation ledger for the model; sweeper.ts explains reorder and buy-less decisions on their records.
      platform().events.on("lists.item.unchecked", "core-cadence", async (payload, delivery) => {
        const p = (payload ?? {}) as { orgId?: unknown; itemId?: unknown };
        if (typeof p.orgId !== "string" || typeof p.itemId !== "string") return;
        if (!(await cadenceEnabledFor(p.orgId))) return;
        try {
          await platform().tenants.withDb(p.orgId, (raw) =>
            (raw as Kysely<CoreCadenceDB>).deleteFrom("core_cadence_events").where("source_ref", "=", `lists:item:${p.itemId}`).execute(),
          );
        } catch (err) {
          console.warn("[core-cadence] an unticked purchase was not taken back:", (err as Error)?.message ?? err);
          if (delivery) throw err;
        }
      });
      // The signals as computed fields. Registered on boot rather than from the
      // api router so a workspace gets them whether or not anything has hit the
      // module's HTTP surface yet.
      const { registerCadenceComputedContext } = await import("./computed.js");
      registerCadenceComputedContext();
    },
  },
});
