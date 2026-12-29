// core-record-access: who may open one record, and the sensitivity labels a
// workspace defines (CUI, export-controlled, proprietary).
//
// This module holds the rules and the screens for them. It enforces nothing:
// the kernel puts row policies on the workspace's own tables that read these
// rules (api/src/platform/record-access.ts), so every module's lists, counts,
// searches and exports lose a restricted record without knowing it exists.
//
// Spec: docs/modules/core-record-access.md
import { defineModule } from "@cobblr/platform-contract";

export default defineModule({
  name: "core-record-access",
  version: "0.2.4",
  maturity: "beta",
  displayName: "Record access",
  description: "Keep a record to the people cleared for it, and label records whose handling is controlled.",
  icon: "shield",
  band: "stock",
  // Ambient: it costs a workspace nothing until someone restricts or labels a record.
  autoEnable: true,
  schema: { tablePrefix: "core_record_access_", migrationsDir: "./migrations" },
  api: () => import("./api/index.js"),
  dependencies: [],
  exposes: {
    events: ["core-record-access.record.restricted", "core-record-access.record.labelled"],
    actions: [
      {
        group: "more",
        id: "core-record-access:restrict-record",
        changes: "workspace",
        // ADMIN-ONLY: it takes a record away from everyone not named, a member's own colleagues included
        runBy: "admin",
        examples: ["only the engineering role may see this drawing", "keep this job to the engineering lead and the inspectors", "make this list private to the engineering role"],
        label: "Restrict who can open it",
        description:
          "Keep this record, or list (kind platform:instance and its list id), to the roles and people named; the workspace's owner always sees it. Pass `audience`, a list of names or principals (`r:member`, `c:<role id>`, `u:<user id>`). For everyone else the record is absent from every list, search, count, report and export. Opening it up again is a person's own step.",
        icon: "lock",
        // DELIBERATELY universal: any record can be one that only some may open.
        appliesTo: { any: true },
        invokeHandler: "core-record-access.restrict-record",
        undoable: false,
        argsSchema: {
          audience: { label: "Who may open it (names of roles or people, comma-separated)", type: "text", required: true },
          note: { label: "Why (optional)", type: "text" },
        },
        userInvokable: false,
      },
      {
        group: "more",
        id: "core-record-access:label-record",
        changes: "records",
        runBy: "member",
        examples: ["mark this drawing CUI", "label it export-controlled"],
        label: "Add a sensitivity label",
        description:
          "Put one of the workspace's sensitivity labels on this record. Pass `label`, its name. The label decides who can open the record, puts its banner on every screen and print, logs every export, and keeps the record off public pages and away from outside AI unless the label allows it. Taking a label off is a person's own step.",
        icon: "shield",
        // DELIBERATELY universal: any record can hold controlled information.
        appliesTo: { any: true },
        invokeHandler: "core-record-access.label-record",
        undoable: false,
        argsSchema: { label: { label: "The label's name", type: "text", required: true } },
        userInvokable: false,
      },
    ],
  },
  contributes: {
    panels: [
      {
        // DELIBERATELY universal: who may open a record is a question about any record.
        id: "core-record-access:access",
        surface: "entity-detail-panel" as const,
        target: "*",
        title: "Access and labels",
      },
    ],
  },
  subscribes: [],
});
