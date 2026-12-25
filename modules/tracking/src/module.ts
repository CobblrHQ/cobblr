// tracking — the LOG / GOAL / TREND primitive, first use = fitness.
//
// The shape inventory/lists can't express: a time series of MEASUREMENTS (a
// number at a timestamp for a named metric) plus a GOAL (target value) and a
// TREND you can see. Generalizes far past fitness — habits, budgets, mood,
// reading, plant-watering — anything "log a number over time toward a target".
//
// Two entity kinds: `metric` (the thing you track + its goal) and `measurement`
// (one logged data point). The trend chart is a new core-views renderer
// (view_type "trend") fed by the measurement list resolver.
// See docs/product/home-life-use-cases.md.

import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "tracking",
  version: "0.2.4",
  displayName: "Tracking",
  description:
    "Log a number over time toward a goal (weight, runs, a budget) and see the trend.",
  icon: "trending-up",
  band: "stock",
  autoEnable: false,

  schema: { tablePrefix: "tracking_", migrationsDir: "./migrations" },

  api: () => import("./api/index.js"),

  lifecycle: {
    onBoot: async () => {
      const { registerUnreadableMetricsHeal } = await import("./heal-unreadable-metrics.js");
      registerUnreadableMetricsHeal();
    },
  },

  dependencies: [],

  provides: {
    entityKinds: [
      {
        id: "tracking:metric",
        displayName: "Metric",
        displayNamePlural: "Metrics",
        icon: "target",
        profile: "digital-record",
        fields: [
          { name: "name", type: "text", role: "title", required: true },
          { name: "unit", type: "text", role: "unit" },
          { name: "goal_value", type: "number" },
          { name: "goal_direction", type: "text" }, // "down" | "up" | "hit"
          { name: "metadata", type: "object" },
        ],
        exposableFields: ["name", "unit", "goal_value", "goal_direction", "metadata"],
        detailRoute: "/tracking/{id}",
        getEndpoint: "/metrics/{id}",
        createEndpoint: "/metrics",
        updateEndpoint: "/metrics/{id}",
        deleteEndpoint: "/metrics/{id}",
        deleteBy: "admin",
      },
      {
        // AI-CRUD: none — measurements are append-only readings written via
        // the log-measurement action; generic edits would falsify history.
        id: "tracking:measurement",
        displayName: "Measurement",
        displayNamePlural: "Measurements",
        icon: "activity",
        profile: "auto-pruning-record",
        fields: [
          { name: "metric_id", type: "text", required: true },
          { name: "value", type: "number", required: true },
          { name: "measured_at", type: "date", role: "title" },
          { name: "note", type: "text", role: "summary" },
        ],
        exposableFields: ["metric_id", "value", "measured_at", "note"],
        getEndpoint: "/measurements/{id}",
      },
    ],
  },

  exposes: {
    // The KINDS of workspace notification this module sends, so the
    // workspace can say who each kind is for (Configuration > Who gets told).
    notifications: [
      { eventType: "tracking.goal-reached", label: "A tracked goal reached", description: "When a measurement crosses a goal you set." },
    ],
    events: [
      "tracking.metric.created",
      "tracking.metric.deleted",
      "tracking.measurement.logged",
      "tracking.goal.reached",
    ],
    actions: [
      {
        // WORKSPACE-scoped by the reading's id, and also the way back for log-measurement.
        group: "more",
        // UI-SCREEN: /tracking
        id: "tracking:remove-measurement",
        changes: "records",
        runBy: "member",
        examples: ["delete that last reading, I typed it wrong", "remove the 12.4 measurement"],
        label: "Remove a measurement",
        description: "Remove one reading logged by mistake, by its id (the metric's readings list it). A reading is history, so it always asks first.",
        icon: "trash-2",
        scope: "workspace" as const,
        invokeHandler: "tracking.remove-measurement",
        argsSchema: {
          measurement_id: { label: "The reading's id", type: "text", required: true },
        },
      },
      {
        group: "more",
        id: "tracking:log-measurement",
        changes: "records",
        runBy: "member",
        examples: ["weighed in at 82", "record 15 for today"],
        undoable: true,
        label: "Log a measurement",
        description:
          "Record a number against a metric (by id, or by name: created on miss). Wire it to an event to feed a metric automatically (e.g. an order arriving → a 'Grocery spend' trend). Value comes from a static arg, a named event-payload key, or the wire template.",
        // DELIBERATELY universal: feeding a metric from ANY event is the
        // module's whole point (order arrives → grocery-spend trend); the
        // value comes from args/payload, not the source entity's kind.
        appliesTo: { any: true },
        invokeHandler: "tracking.log-measurement",
        argsSchema: {
          value: { label: "The number to log", type: "number" },
          valueKey: { label: "Instead of value: which key to read from the event payload", type: "text" },
          metricId: { label: "Which metric, by id", type: "text" },
          metricName: { label: "Which metric, by name; created if it does not exist yet", type: "text" },
          unit: { label: "Unit, when a metric is being created", type: "text" },
          goalValue: { label: "Goal, when a metric is being created", type: "number" },
          goalDirection: { label: "Whether higher or lower is better, for a new metric", type: "text" },
          note: { label: "Optional note on the reading", type: "text" },
        },
        userInvokable: false,
      },
    ],
  },

  subscribes: [],
});
